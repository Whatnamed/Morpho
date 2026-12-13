import type { CanvasNodeProjection, Geometry, WorkspaceContentSummary } from '../../../shared/projects';
import { materialSource, type Source } from '../../../shared/assets';

export const DEFAULT_TOPIC_SIZE = { width: 260, height: 150 } as const;
export const DEFAULT_DOC_SIZE = { width: 240, height: 180 } as const;
export const DEFAULT_LINK_SIZE = { width: 280, height: 112 } as const;
export { DEFAULT_VIEWPORT, nextOrder } from '../../../shared/canvas-placement';

export type { ExplicitAiRef } from '../../../shared/sessions';
import type { ExplicitAiRef } from '../../../shared/sessions';

export function imageInitialSize(width?: number, height?: number, maxSide = 320): { width: number; height: number } {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 280, height: 200 };
  }
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.max(80, Math.round(width * scale));
  const h = Math.max(80, Math.round(height * scale));
  return { width: w, height: h };
}

export function cascadeAnchor(
  anchor: { x: number; y: number },
  existing: CanvasNodeProjection[],
  step = 36
): { x: number; y: number } {
  let { x, y } = anchor;
  for (let attempt = 0; attempt < 12; attempt++) {
    const collides = existing.some(n => {
      const cx = n.geometry.x + n.geometry.width / 2;
      const cy = n.geometry.y + n.geometry.height / 2;
      return Math.abs(cx - x) < 48 && Math.abs(cy - y) < 48;
    });
    if (!collides) break;
    x += step;
    y += step;
  }
  return { x, y };
}

export function layoutPlacementGeometries(
  sizes: Array<{ width: number; height: number }>,
  anchor: { x: number; y: number },
  baseOrder: number,
  gap = 20
): Geometry[] {
  if (sizes.length === 0) return [];
  if (sizes.length === 1) {
    const s = sizes[0];
    return [{
      x: Math.round(anchor.x - s.width / 2),
      y: Math.round(anchor.y - s.height / 2),
      width: s.width,
      height: s.height,
      order: baseOrder
    }];
  }
  if (sizes.length === 2) {
    const totalW = sizes[0].width + gap + sizes[1].width;
    const startX = anchor.x - totalW / 2;
    const maxH = Math.max(sizes[0].height, sizes[1].height);
    const startY = anchor.y - maxH / 2;
    return [
      { x: Math.round(startX), y: Math.round(startY), width: sizes[0].width, height: sizes[0].height, order: baseOrder },
      { x: Math.round(startX + sizes[0].width + gap), y: Math.round(startY), width: sizes[1].width, height: sizes[1].height, order: baseOrder + 1 }
    ];
  }
  // >= 3 items: compact grid layout
  const cols = sizes.length <= 3 ? sizes.length : Math.min(4, Math.ceil(Math.sqrt(sizes.length)));
  const colWidths = Array.from({ length: cols }, () => 0);
  const rows = Math.ceil(sizes.length / cols);
  const rowHeights = Array.from({ length: rows }, () => 0);
  sizes.forEach((size, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    colWidths[col] = Math.max(colWidths[col], size.width);
    rowHeights[row] = Math.max(rowHeights[row], size.height);
  });
  const totalWidth = colWidths.reduce((sum, w) => sum + w, 0) + gap * (cols - 1);
  const totalHeight = rowHeights.reduce((sum, h) => sum + h, 0) + gap * (rows - 1);
  const originX = anchor.x - totalWidth / 2;
  const originY = anchor.y - totalHeight / 2;
  const colOffsets: number[] = [];
  let cursorX = originX;
  for (const w of colWidths) {
    colOffsets.push(cursorX);
    cursorX += w + gap;
  }
  const rowOffsets: number[] = [];
  let cursorY = originY;
  for (const h of rowHeights) {
    rowOffsets.push(cursorY);
    cursorY += h + gap;
  }
  return sizes.map((size, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    return {
      x: Math.round(colOffsets[col]),
      y: Math.round(rowOffsets[row]),
      width: size.width,
      height: size.height,
      order: baseOrder + index
    };
  });
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

export function projectedMaterial(node:Pick<CanvasNodeProjection,'primaryAsset'|'primaryFile'> & {fixedRevisionId?:string|null}) {
  return materialSource(node.primaryAsset,node.primaryFile?.id,!!node.fixedRevisionId);
}

export function hasMedia(item:Parameters<typeof projectedMaterial>[0]) {
  const source=projectedMaterial(item);
  return !!source && (source.kind!=='file' || item.primaryFile?.status!=='missing');
}

export function materialUrl(
  projectId: string,
  source: Source | null,
  variant: 'thumb' | 'original' | 'page',
  page = 1,
  mediaNonce?: number
): string | null {
  if (!source) return null;
  const host=source.kind==='asset'?variant:`${source.kind}-${variant}`;
  // Chromium can reuse an already decoded image even when its response used no-store.
  const version=source.kind==='file' && mediaNonce!==undefined?'?v='+mediaNonce:'';
  const numbered = variant==='page' || variant==='thumb' && page!==1;
  return `morpho-asset://${host}/${projectId}/${source.id}${numbered?'/'+page:''}${version}`;
}

export function resolveNodeMediaUrl(projectId:string,node:CanvasNodeProjection,variant:'thumb'|'original'|'page',page=1,mediaNonce?:number) {
  return materialUrl(projectId,projectedMaterial(node),variant,page,mediaNonce);
}

export function toExplicitAiRef(item: CanvasNodeProjection | WorkspaceContentSummary): ExplicitAiRef {
  const source=projectedMaterial(item);
  const placed='instanceId' in item;
  const revisionId=placed ? item.revisionId : item.headRevisionId;
  const content=placed ? item.content : item;
  return {
    key: `${item.objectId}:${revisionId}:${placed ? item.instanceId : 'object'}`,
    objectId: item.objectId,
    ...(placed ? { instanceId: item.instanceId } : {}),
    kind: item.kind,
    title: content.title || (placed && item.kind === 'link' ? content.url ?? '链接' : '未命名'),
    revisionId,
    isFixedRevision: placed && item.fixedRevisionId !== null,
    ...(source?.kind==='asset'?{assetId:source.id}:source?.kind==='file'?{fileId:source.id}:{})
  };
}
