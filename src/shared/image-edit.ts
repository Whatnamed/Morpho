import { z } from 'zod';

export const MAX_EDIT_PIXELS = 40_000_000;
export const MAX_EDIT_SIDE = 16_384;
export const MAX_EDIT_BYTES = 16 * 1024 * 1024;
const edge = z.int().min(0).max(MAX_EDIT_SIDE);
const side = edge.min(1);
const coordinate = z.number().min(0).max(MAX_EDIT_SIDE);
export const PixelPoint = z.strictObject({ x: coordinate, y: coordinate });
export type PixelPoint = z.infer<typeof PixelPoint>;
export const PixelSize = z.strictObject({ width: side, height: side });
export type PixelSize = z.infer<typeof PixelSize>;
export const PixelBox = PixelSize.extend({ x: edge, y: edge });
export type PixelBox = z.infer<typeof PixelBox>;
export const PixelTransform = z.strictObject({
  crop: PixelBox.nullable(),
  turn: z.int().min(0).max(3),
  mirror: z.boolean()
});
export type PixelTransform = z.infer<typeof PixelTransform>;
export const identityTransform: PixelTransform = { crop: null, turn: 0, mirror: false };
export const Expansion = z.strictObject({ left: edge, right: edge, top: edge, bottom: edge });
export type Expansion = z.infer<typeof Expansion>;
export const noExpansion: Expansion = { left: 0, right: 0, top: 0, bottom: 0 };
export const MaskStroke = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['brush', 'erase']), radius: z.number().min(0.5).max(512), points: z.array(PixelPoint).min(1).max(4096) }),
  z.strictObject({ kind: z.literal('lasso'), points: z.array(PixelPoint).min(3).max(4096) }),
  z.strictObject({ kind: z.literal('rectangle'), box: PixelBox }),
  z.strictObject({ kind: z.literal('invert') })
]);
export type MaskStroke = z.infer<typeof MaskStroke>;
export const MaskStrokes = z.array(MaskStroke).max(256).refine(
  strokes => strokes.reduce((total, stroke) => total + ('points' in stroke ? stroke.points.length : 1), 0) <= 32_768,
  '选区笔划过多，请清空后重新绘制。'
);
export const ImageNote = z.strictObject({
  id: z.uuid(), number: z.int().min(1).max(9999), at: PixelPoint, area: PixelBox.optional(),
  text: z.string().max(500)
});
export type ImageNote = z.infer<typeof ImageNote>;
export const ImageNotes = z.array(ImageNote).max(32).refine(
  notes => new Set(notes.map(note => note.id)).size === notes.length &&
    new Set(notes.map(note => note.number)).size === notes.length, '批注编号重复。'
);
export const ImageRevisionEdit = z.strictObject({
  root: PixelSize,
  transform: PixelTransform,
  notes: ImageNotes,
  extracted: PixelBox.optional()
});

export function pixelFrame(root: PixelSize, transform: PixelTransform): PixelBox {
  return transform.crop ?? { x: 0, y: 0, ...root };
}

export function effectiveSize(root: PixelSize, transform: PixelTransform): PixelSize {
  const { width, height } = pixelFrame(root, transform);
  return transform.turn % 2 ? { width: height, height: width } : { width, height };
}

// Continuous pixel edges; integer crop boxes are half-open. Rotation is clockwise, then mirroring is horizontal.
export function toImage(p: PixelPoint, root: PixelSize, t: PixelTransform): PixelPoint {
  const f = pixelFrame(root, t);
  const x = p.x - f.x, y = p.y - f.y;
  const rotated = [{ x, y }, { x: f.height - y, y: x }, { x: f.width - x, y: f.height - y }, { x: y, y: f.width - x }][t.turn];
  return { x: t.mirror ? effectiveSize(root, t).width - rotated.x : rotated.x, y: rotated.y };
}

export function toRoot(p: PixelPoint, root: PixelSize, t: PixelTransform): PixelPoint {
  const f = pixelFrame(root, t);
  const x = t.mirror ? effectiveSize(root, t).width - p.x : p.x, y = p.y;
  const local = [{ x, y }, { x: y, y: f.height - x }, { x: f.width - x, y: f.height - y }, { x: f.width - y, y: x }][t.turn];
  return { x: f.x + local.x, y: f.y + local.y };
}

export function containsBox(size: PixelSize, box: PixelBox) {
  return box.x + box.width <= size.width && box.y + box.height <= size.height;
}

export function clampPixel(p: PixelPoint, size: PixelSize): PixelPoint {
  return { x: Math.max(0, Math.min(size.width, p.x)), y: Math.max(0, Math.min(size.height, p.y)) };
}

export function pixelBox(a: PixelPoint, b: PixelPoint): PixelBox | undefined {
  const x = Math.floor(Math.min(a.x, b.x)), y = Math.floor(Math.min(a.y, b.y));
  const width = Math.ceil(Math.max(a.x, b.x)) - x, height = Math.ceil(Math.max(a.y, b.y)) - y;
  return width && height ? { x, y, width, height } : undefined;
}

export function overlap(a: PixelBox, b: PixelBox): PixelBox | undefined {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x, height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

export function noteInFrame(note: ImageNote, frame: PixelBox) {
  return note.area ? overlap(note.area, frame) !== undefined :
    note.at.x >= frame.x && note.at.y >= frame.y && note.at.x < frame.x + frame.width && note.at.y < frame.y + frame.height;
}

type MaskContext = {
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  fill(rule?: 'evenodd'): void;
  stroke(): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  arc(x: number, y: number, radius: number, start: number, end: number): void;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  globalCompositeOperation: string;
};

export function drawMask(ctx: MaskContext, size: PixelSize, strokes: MaskStroke[]) {
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const stroke of strokes) {
    ctx.globalCompositeOperation = stroke.kind === 'erase' ? 'destination-out' : 'source-over';
    if (stroke.kind === 'invert') {
      ctx.globalCompositeOperation = 'xor';
      ctx.fillRect(0, 0, size.width, size.height);
    } else if (stroke.kind === 'rectangle') {
      const { x, y, width, height } = stroke.box;
      ctx.fillRect(x, y, width, height);
    } else {
      const [first, ...rest] = stroke.points;
      ctx.beginPath();
      if (stroke.kind !== 'lasso' && !rest.length) {
        ctx.arc(first.x, first.y, stroke.radius, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      ctx.moveTo(first.x, first.y);
      for (const p of rest) ctx.lineTo(p.x, p.y);
      if (stroke.kind === 'lasso') {
        ctx.closePath();
        ctx.fill('evenodd');
      } else {
        ctx.lineWidth = 2 * stroke.radius;
        ctx.stroke();
      }
    }
  }
  ctx.globalCompositeOperation = 'source-over';
}
