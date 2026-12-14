import { z } from 'zod';
import { MAX_EDIT_PIXELS, MAX_EDIT_SIDE, PixelBox, PixelSize, type Expansion } from './image-edit';

export const Outpaint = z.strictObject({
  version: z.literal(1),
  work: PixelSize,
  // Both half-open boxes are in the guide's upright pixel grid.
  source: PixelBox,
  target: PixelBox
});
export type Outpaint = z.infer<typeof Outpaint>;
type Frame = { ratio: string; aspect: number };

export function expandedSize(base: PixelSize, edges: Expansion) {
  return { width: base.width + edges.left + edges.right, height: base.height + edges.top + edges.bottom };
}

const fits = ({ width, height }: PixelSize) =>
  width <= MAX_EDIT_SIDE && height <= MAX_EDIT_SIDE && width * height <= MAX_EDIT_PIXELS;

function cover({ width, height }: PixelSize, aspect: number) {
  if (Math.abs(width - height * aspect) <= Math.max(0.5, aspect / 2)) return { width, height };
  return { width: Math.max(width, Math.round(height * aspect)), height: Math.max(height, Math.round(width / aspect)) };
}

// During an edge drag keep the opposite edge anchored. Split the perpendicular
// change using the previous margins so that shrinking is reversible.
export function linkedExpansion(base: PixelSize, edges: Expansion, aspect: number, side?: keyof Expansion): Expansion {
  const horizontal = side === 'left' || side === 'right';
  const desired = expandedSize(base, edges);
  if (side) {
    if (horizontal) desired.height = base.height;
    else desired.width = base.width;
  }
  const { width, height } = cover(desired, aspect);
  const w = width - base.width, h = height - base.height;
  const split = (total: number, a: number, b: number) => a + b ? Math.round(total * a / (a + b)) : Math.floor(total / 2);
  const left = side === 'left' ? w - edges.right : side === 'right' ? edges.left : split(w, edges.left, edges.right);
  const top = side === 'top' ? h - edges.bottom : side === 'bottom' ? edges.top : split(h, edges.top, edges.bottom);
  return { left, right: w - left, top, bottom: h - top };
}

export function planOutpaint(base: PixelSize, edges: Expansion, frames: Frame[], preferred: string, mode: 'fixed' | 'free') {
  const target = expandedSize(base, edges);
  if (!Object.values(edges).some(Boolean) || !fits(target)) throw new Error('扩图边界无效或超出像素上限。');
  const candidates = frames.flatMap(({ ratio, aspect }) => {
    if (mode === 'fixed' && ratio !== preferred) return [];
    const work = cover(target, aspect);
    if (!fits(work) || mode === 'fixed' && (work.width !== target.width || work.height !== target.height)) return [];
    return [{ ratio, work, area: work.width * work.height }];
  }).sort((a, b) => a.area - b.area);
  if (!candidates.length) throw new Error('扩图边界与可用比例或像素上限不符，请调整边界或切换模型。');
  const { work, ratio } = candidates.find(c => c.ratio === preferred && c.area <= candidates[0].area * 1.1) ?? candidates[0];
  const x = Math.floor((work.width - target.width) / 2), y = Math.floor((work.height - target.height) / 2);
  const geometry: Outpaint = { version: 1, work, target: { ...target, x, y },
    source: { ...base, x: x + edges.left, y: y + edges.top } };
  return { geometry, ratio };
}

export function guideEdges({ work, source }: Outpaint): Expansion {
  return { left: source.x, top: source.y, right: work.width - source.x - source.width,
    bottom: work.height - source.y - source.height };
}

// Allow small provider grid rounding (e.g. 1376x768 for 16:9). Map the centre
// in normalized coordinates and inscribe the target without resampling pixels.
export function outputCrop({ work, target }: Outpaint, actual: PixelSize) {
  const sx = actual.width / work.width, sy = actual.height / work.height;
  if (Math.max(sx, sy) / Math.min(sx, sy) > 1.015 || !fits(actual))
    throw new Error('模型返回画幅与扩图计划不符，已保留原始结果供抢救导出。');
  const scale = Math.min(sx, sy);
  const width = Math.round(target.width * scale), height = Math.round(target.height * scale);
  if (!width || !height) throw new Error('模型返回的像素不足以裁出目标区域。');
  const left = Math.round((target.x + target.width / 2) * sx - width / 2);
  const top = Math.round((target.y + target.height / 2) * sy - height / 2);
  return { left, top, width, height };
}
