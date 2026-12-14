import sharp from 'sharp';
import { editorReferenceCount } from '../../shared/image-capabilities';
import { guideEdges, outputCrop, type Outpaint } from '../../shared/outpaint';
import { z } from 'zod';
import { createCanvas } from '@napi-rs/canvas';
import { containsBox, drawMask, effectiveSize, noteInFrame, MAX_EDIT_PIXELS, MAX_EDIT_SIDE, overlap, pixelBox, pixelFrame, toImage,
  type Expansion, type ImageNote, type MaskStroke, type PixelSize, type PixelTransform } from '../../shared/image-edit';

const coordinate = z.number().int().nonnegative().max(16384);
const box = z.strictObject({
  x: coordinate,
  y: coordinate,
  width: coordinate.positive(),
  height: coordinate.positive()
});
const Edit = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local'), regions: z.array(box).min(1).max(32) }),
  z.strictObject({
    kind: z.literal('extend'),
    top: coordinate,
    left: coordinate,
    bottom: coordinate,
    right: coordinate
  })
]);
type RectangleEdit = z.infer<typeof Edit>;
type EditorCompile = { kind: 'editor'; root: PixelSize; transform: PixelTransform; selection: Selection;
  notes: ImageNote[]; expansion?: Expansion; outpaint?: Outpaint };
export function compileEdit(original: Buffer, edit: RectangleEdit, maxReferences: number, prompt: string): ReturnType<typeof compileRectangles>;
export function compileEdit(original: Buffer, edit: EditorCompile, maxReferences: number): ReturnType<typeof compileEditorEdit>;
export async function compileEdit(original: Buffer, edit: RectangleEdit | EditorCompile, maxReferences: number, prompt = '') {
  if (maxReferences < 1) throw new Error('模型不能传入编辑参考图。');
  if (edit.kind === 'editor')
    return compileEditorEdit(original, edit.root, edit.transform, edit.selection, edit.notes, edit.expansion, maxReferences, edit.outpaint);
  return compileRectangles(original, edit, maxReferences, prompt);
}
async function compileRectangles(original: Buffer, edit: RectangleEdit, maxReferences: number, prompt: string) {
  const e = Edit.parse(edit);
  const {
    data: clean,
    info: { width, height }
  } = await sharp(original, { limitInputPixels: 40000000 }).autoOrient().png().toBuffer({ resolveWithObject: true });
  if (e.kind === 'extend') {
    const { top, left, bottom, right } = e;
    if (!(top + left + bottom + right) || (width + left + right) * (height + top + bottom) > 40000000)
      throw new Error('扩图边界无效。');
    const expanded = await sharp(clean).extend({ top, left, bottom, right, background: '#ffffff' }).png().toBuffer();
    return {
      images: [expanded],
      prompt: prompt + '。仅补全四周新增留白，保留原主体、光照与尺度。',
      width: width + left + right,
      height: height + top + bottom
    };
  }
  const mask = Buffer.alloc(width * height);
  const marks = e.regions.map(({ x, y, width: w, height: h }, i) => {
    if (x + w > width || y + h > height) throw new Error('选区超出原图有效像素。');
    for (let line = y; line < y + h; line++) mask.fill(255, line * width + x, line * width + x + w);
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" stroke="#f22" fill="none" stroke-width="3"/><circle cx="${x + 8}" cy="${y + 8}" r="8" fill="red"/><text x="${x + 4}" y="${y + 12}" fill="white" font-size="12">${i + 1}</text>`;
  });
  const overlay = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${marks.join('')}</svg>`
  );
  const guide = await sharp(clean)
    .composite([{ input: overlay }])
    .png()
    .toBuffer();
  const images = maxReferences > 1 ? [guide, clean] : [guide];
  return {
    images,
    prompt:
      prompt + '。图1红框和编号标出编辑区域，不要在成图中保留标记。' + (images.length > 1 ? '图2为干净原图。' : ''),
    mask: await sharp(mask, { raw: { width, height, channels: 1 } })
      .png()
      .toBuffer(),
    width,
    height
  };
}

export async function normalizeEditorImage(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: MAX_EDIT_PIXELS });
  const meta = await image.metadata();
  if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif', 'avif'].includes(meta.format) ||
      (meta.pages ?? 1) > 1 || Math.max(meta.width, meta.height) > MAX_EDIT_SIDE)
    throw new Error('请使用单帧图像，最长边为 16384 像素，总像素不超过 4000 万。');
  const { data, info: { width, height } } = await image.autoOrient().toColourspace('srgb').png().toBuffer({ resolveWithObject: true });
  return { data, size: { width, height } };
}

export async function transformImage(bytes: Buffer, transform: PixelTransform) {
  if (transform.crop) bytes = await sharp(bytes).extract({
    left: transform.crop.x, top: transform.crop.y, width: transform.crop.width, height: transform.crop.height
  }).png().toBuffer();
  if (transform.turn) bytes = await sharp(bytes).rotate(transform.turn * 90).png().toBuffer();
  if (transform.mirror) bytes = await sharp(bytes).flop().png().toBuffer();
  return bytes;
}

export async function editorMask(root: PixelSize, transform: PixelTransform, strokes: MaskStroke[]) {
  if (!strokes.length) return undefined;
  const canvas = createCanvas(root.width, root.height), ctx = canvas.getContext('2d');
  drawMask(ctx, root, strokes);
  const { x, y, width, height } = pixelFrame(root, transform);
  const shape = ctx.getImageData(x, y, width, height).data;
  const clean = Buffer.allocUnsafe(width * height);
  let x0 = width, y0 = height, x1 = 0, y1 = 0, full = true;
  for (let yy = 0; yy < height; yy++) {
    for (let xx = 0; xx < width; xx++) {
      const index = yy * width + xx, coverage = shape[4 * index + 3];
      clean[index] = coverage;
      if (coverage !== 255) full = false;
      if (coverage) {
        x0 = Math.min(x0, xx); y0 = Math.min(y0, yy);
        x1 = Math.max(x1, xx + 1); y1 = Math.max(y1, yy + 1);
      }
    }
  }
  if (!x1) return undefined;
  const rootBounds = { x: x0 + x, y: y0 + y, width: x1 - x0, height: y1 - y0 };
  const bounds = pixelBox(toImage(rootBounds, root, transform),
    toImage({ x: rootBounds.x + rootBounds.width, y: rootBounds.y + rootBounds.height }, root, transform))!;
  const png = await sharp(clean, { raw: { width, height, channels: 1 } }).toColourspace('b-w').png().toBuffer();
  const transformed = await transformImage(png, { ...transform, crop: null });
  const mask = await sharp(transformed).toColourspace('b-w').png().toBuffer();
  const rootMask = transform.crop ? await sharp(png).extend({
    left: x, top: y, right: root.width - x - width, bottom: root.height - y - height, background: '#000'
  }).toColourspace('b-w').png().toBuffer() : png;
  return { mask, rootMask, bounds, rootBounds, full };
}

type Selection = Awaited<ReturnType<typeof editorMask>>;

export async function extractSelection(clean: Buffer, selection: NonNullable<Selection>) {
  const { x: left, y: top, width, height } = selection.bounds;
  const extract = { left, top, width, height };
  const [coverage, original] = await Promise.all([
    sharp(selection.mask).extract(extract).toColourspace('b-w').raw().toBuffer(),
    sharp(clean).extract(extract).ensureAlpha().raw().toBuffer()
  ]);
  for (let i = 0; i < coverage.length; i++) original[i * 4 + 3] = Math.round(original[i * 4 + 3] * coverage[i] / 255);
  return sharp(original, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function compileEditorEdit(clean: Buffer, root: PixelSize, transform: PixelTransform,
  selection: Selection, notes: ImageNote[], expansion: Expansion | undefined, capacity: number, outpaint?: Outpaint) {
  const frame = pixelFrame(root, transform);
  const { width, height } = effectiveSize(root, transform);
  const mapped = notes.filter(note => noteInFrame(note, frame)).map(note => {
    const area = note.area && overlap(note.area, frame);
    const a = toImage(area ?? note.at, root, transform);
    const box = area ? pixelBox(a, toImage({ x: area.x + area.width, y: area.y + area.height }, root, transform)) : undefined;
    return { ...note, at: box ?? a, area: box };
  });
  const constraints: string[] = [];
  let guide = clean;
  if (selection || mapped.length) {
    const overlay = createCanvas(width, height), ctx = overlay.getContext('2d');
    if (selection && !selection.full) {
      const coverage = await sharp(selection.mask).toColourspace('b-w').raw().toBuffer();
      const pixels = ctx.createImageData(width, height);
      for (let i = 0; i < coverage.length; i++) {
        pixels.data[i * 4] = 255;
        pixels.data[i * 4 + 2] = 104;
        pixels.data[i * 4 + 3] = Math.round(coverage[i] * 0.32);
      }
      ctx.putImageData(pixels, 0, 0);
      constraints.push('图1的洋红半透明选区标记编辑范围。尽量保持未指定区域、光照与构图。');
    }
    const marker = Math.max(6, Math.min(24, Math.round(Math.min(width, height) / 42)));
    for (const n of mapped) {
      if (n.area) {
        ctx.strokeStyle = '#ffcc24';
        ctx.lineWidth = Math.max(1, marker / 6);
        ctx.strokeRect(n.area.x, n.area.y, n.area.width, n.area.height);
      }
      const x = Math.max(marker, Math.min(width - marker, n.at.x));
      const y = Math.max(marker, Math.min(height - marker, n.at.y));
      ctx.fillStyle = '#141414';
      ctx.beginPath(); ctx.arc(x, y, marker, 0, 2 * Math.PI); ctx.fill();
      ctx.font = 'bold ' + Math.max(8, marker) + 'px sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#fff';
      ctx.fillText(String(n.number), x, y);
      constraints.push('批注 ' + n.number + '（原图 ' + Math.round(n.at.x) + ', ' + Math.round(n.at.y) + '）' +
        (n.text.trim() ? '：' + n.text.trim() : '。'));
    }
    if (mapped.length || !selection?.full) {
      guide = await sharp(clean).composite([{ input: overlay.toBuffer('image/png') }]).png().toBuffer();
      constraints.push('编号、描边与涂色是视觉引导，请在成图中移除。');
    }
  }
  if (expansion) {
    const { left, right, top, bottom } = expansion;
    const w = width + left + right, h = height + top + bottom;
    if (!(left + right + top + bottom) || w > MAX_EDIT_SIDE || h > MAX_EDIT_SIDE || w * h > MAX_EDIT_PIXELS)
      throw new Error('扩图边界无效或超出像素上限。');
    const margins = outpaint ? guideEdges(outpaint) : expansion;
    guide = await sharp(guide).extend({ ...margins, background: '#ffffff' }).png().toBuffer();
    constraints.push('图1为扩展底图。仅补全新增留白，目标内扩展（左 ' + left + '，上 ' + top + '，右 ' + right + '，下 ' + bottom +
      ' 像素），保留原主体的尺度与位置。');
    if (outpaint) {
      const { source, target, work } = outpaint;
      constraints.push('图1画幅 ' + work.width + '×' + work.height + '，原图左上角 (' + source.x + ',' + source.y +
        ')，尺寸 ' + width + '×' + height + '。目标区域左上角 (' + target.x + ',' + target.y + ')，尺寸 ' + w + '×' + h +
        '。目标外延续背景，不要移动、缩放或裁切原图。');
    }
  }
  const images = [guide];
  if (editorReferenceCount(capacity, guide !== clean) === 2) {
    images.push(clean);
    constraints.push('图2是同一编辑版本的干净原图，用于参照。');
  }
  if (!constraints.length) constraints.push('图1为当前编辑版本的主体，按指令修改。');
  return { images, constraints, notes: mapped };
}

export function validateEditorGeometry(root: PixelSize, transform: PixelTransform, strokes: MaskStroke[], notes: ImageNote[]) {
  const hasPoint = ({ x, y }: { x: number; y: number }) => x <= root.width && y <= root.height;
  if (transform.crop && !containsBox(root, transform.crop) ||
      strokes.some(s => 'points' in s ? !s.points.every(hasPoint) : 'box' in s && !containsBox(root, s.box)) ||
      notes.some(n => !hasPoint(n.at) || n.area && !containsBox(root, n.area)))
    throw new Error('选区、裁剪或批注超出原图像素。');
}
export async function preserveOutside(original: Buffer, result: Buffer, mask: Buffer, aligned: boolean, feather = 0) {
  if (!aligned || !Number.isFinite(feather) || feather < 0 || feather > 128)
    throw new Error('坐标未对齐或羽化半径无效。');
  const rgba = (b: Buffer) =>
    sharp(b, { limitInputPixels: 40000000 })
      .autoOrient()
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
  const [a, b] = await Promise.all([rgba(original), rgba(result)]);
  const coverage = sharp(mask, { limitInputPixels: MAX_EDIT_PIXELS }).toColourspace('b-w');
  if (feather) coverage.blur(Math.max(0.3, feather));
  const m = await coverage.raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = a.info;
  if ([b, m].some((v) => v.info.width !== width || v.info.height !== height) || m.info.channels !== 1)
    throw new Error('结果或选区尺寸不匹配。');
  for (let i = 0; i < m.data.length; i++) {
    if (!m.data[i]) continue;
    const offset = i * channels, weight = m.data[i] / 255;
    const baseAlpha = a.data[offset + 3] * (1 - weight), resultAlpha = b.data[offset + 3] * weight;
    const alpha = baseAlpha + resultAlpha;
    for (let channel = 0; channel < 3; channel++)
      a.data[offset + channel] = alpha ? Math.round((a.data[offset + channel] * baseAlpha + b.data[offset + channel] * resultAlpha) / alpha) : 0;
    a.data[offset + 3] = Math.round(alpha);
  }
  return sharp(a.data, { raw: { width, height, channels } }).png().toBuffer();
}

export async function finishOutpaint(bytes: Buffer, format: string, geometry: Outpaint) {
  const image = sharp(bytes, { limitInputPixels: MAX_EDIT_PIXELS, failOn: 'warning' });
  const { autoOrient: size } = await image.metadata();
  const crop = outputCrop(geometry, size);
  if (crop.width === size.width && crop.height === size.height) return { bytes, format };
  const result = await image.autoOrient().extract(crop).png().toBuffer();
  return { bytes: result, format: 'png' };
}
