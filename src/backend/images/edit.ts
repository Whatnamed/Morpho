import sharp from 'sharp';
import { z } from 'zod';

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
export async function compileEdit(original: Buffer, edit: z.infer<typeof Edit>, maxReferences: number, prompt: string) {
  if (maxReferences < 1) throw new Error('模型不能传入编辑参考图。');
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
  const coverage = sharp(mask).greyscale();
  if (feather) coverage.blur(Math.max(0.3, feather));
  const m = await coverage.raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = a.info;
  if ([b, m].some((v) => v.info.width !== width || v.info.height !== height) || m.info.channels !== 1)
    throw new Error('结果或选区尺寸不匹配。');
  for (let i = 0; i < a.data.length; i++) {
    const alpha = m.data[Math.floor(i / channels)] / 255;
    a.data[i] = Math.round(a.data[i] * (1 - alpha) + b.data[i] * alpha);
  }
  return sharp(a.data, { raw: { width, height, channels } }).png().toBuffer();
}
