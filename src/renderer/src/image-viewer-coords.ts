export interface Size {
  width: number;
  height: number;
}

export interface NormalizedPoint {
  u: number;
  v: number;
}

export interface SharedCamera {
  center: NormalizedPoint;
  zoom: number;
}

export interface PaneTransform {
  fitScale: number;
  scale: number;
  displayWidth: number;
  displayHeight: number;
  left: number;
  top: number;
  effectiveCenter: NormalizedPoint;
}

export const MIN_VIEWER_ZOOM = 0.25;
export const MAX_VIEWER_ZOOM = 16;
export const MAX_COMPARE_ITEMS = 4;
export const DEFAULT_CAMERA: SharedCamera = { center: { u: 0.5, v: 0.5 }, zoom: 1 };
export const ZERO_OFFSET: NormalizedPoint = { u: 0, v: 0 };

const CENTER_MIN = -0.75;
const CENTER_MAX = 1.75;
const OFFSET_LIMIT = 1.5;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return 1;
  return Math.max(MIN_VIEWER_ZOOM, Math.min(MAX_VIEWER_ZOOM, zoom));
}

export function clampCenter(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(CENTER_MIN, Math.min(CENTER_MAX, value));
}

export function clampOffset(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-OFFSET_LIMIT, Math.min(OFFSET_LIMIT, value));
}

export function computeFitScale(pane: Size, image: Size, padding = 16): number {
  if (!Number.isFinite(pane.width) || !Number.isFinite(pane.height) || pane.width <= 0 || pane.height <= 0) return 1;
  if (!Number.isFinite(image.width) || !Number.isFinite(image.height) || image.width <= 0 || image.height <= 0) return 1;
  const pad = Math.max(0, Number.isFinite(padding) ? padding : 0);
  const availW = pane.width > pad * 2 ? pane.width - pad * 2 : pane.width;
  const availH = pane.height > pad * 2 ? pane.height - pad * 2 : pane.height;
  const fit = Math.min(availW / image.width, availH / image.height);
  return Number.isFinite(fit) && fit > 0 ? fit : 1;
}

export function computePaneTransform(
  pane: Size,
  image: Size,
  camera: SharedCamera,
  offset: NormalizedPoint = ZERO_OFFSET,
  padding = 16
): PaneTransform {
  const fitScale = computeFitScale(pane, image, padding);
  const zoom = clampZoom(camera.zoom);
  const scale = fitScale * zoom;
  const displayWidth = Math.max(1e-6, image.width * scale);
  const displayHeight = Math.max(1e-6, image.height * scale);
  const effectiveCenter = {
    u: clampCenter(camera.center.u) + clampOffset(offset.u),
    v: clampCenter(camera.center.v) + clampOffset(offset.v)
  };
  return {
    fitScale,
    scale,
    displayWidth,
    displayHeight,
    left: pane.width / 2 - effectiveCenter.u * displayWidth,
    top: pane.height / 2 - effectiveCenter.v * displayHeight,
    effectiveCenter
  };
}

export function screenToNormalized(point: { x: number; y: number }, transform: PaneTransform): NormalizedPoint {
  return {
    u: (point.x - transform.left) / transform.displayWidth,
    v: (point.y - transform.top) / transform.displayHeight
  };
}

export function normalizedToScreen(point: NormalizedPoint, transform: PaneTransform): { x: number; y: number } {
  return {
    x: transform.left + point.u * transform.displayWidth,
    y: transform.top + point.v * transform.displayHeight
  };
}

export function visibleNormalizedRegion(pane: Size, transform: PaneTransform) {
  const topLeft = screenToNormalized({ x: 0, y: 0 }, transform);
  const bottomRight = screenToNormalized({ x: pane.width, y: pane.height }, transform);
  return {
    left: topLeft.u,
    top: topLeft.v,
    right: bottomRight.u,
    bottom: bottomRight.v,
    centerU: (topLeft.u + bottomRight.u) / 2,
    centerV: (topLeft.v + bottomRight.v) / 2
  };
}

export function panSharedCamera(
  camera: SharedCamera,
  delta: { dx: number; dy: number },
  transform: PaneTransform
): SharedCamera {
  if (!Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return camera;
  return {
    zoom: clampZoom(camera.zoom),
    center: {
      u: clampCenter(camera.center.u - delta.dx / transform.displayWidth),
      v: clampCenter(camera.center.v - delta.dy / transform.displayHeight)
    }
  };
}

export function panPaneOffset(
  offset: NormalizedPoint,
  delta: { dx: number; dy: number },
  transform: PaneTransform
): NormalizedPoint {
  if (!Number.isFinite(delta.dx) || !Number.isFinite(delta.dy)) return offset;
  return {
    u: clampOffset(offset.u - delta.dx / transform.displayWidth),
    v: clampOffset(offset.v - delta.dy / transform.displayHeight)
  };
}

export function zoomAtPointer(
  camera: SharedCamera,
  offset: NormalizedPoint,
  pane: Size,
  image: Size,
  pointer: { x: number; y: number },
  factor: number,
  padding = 16
): SharedCamera {
  if (!Number.isFinite(factor) || factor <= 0) return camera;
  const before = computePaneTransform(pane, image, camera, offset, padding);
  const nextZoom = clampZoom(clampZoom(camera.zoom) * factor);
  const anchor = screenToNormalized(pointer, before);
  const nextDisplayW = Math.max(1e-6, image.width * before.fitScale * nextZoom);
  const nextDisplayH = Math.max(1e-6, image.height * before.fitScale * nextZoom);
  return {
    zoom: nextZoom,
    center: {
      u: clampCenter(anchor.u - clampOffset(offset.u) - (pointer.x - pane.width / 2) / nextDisplayW),
      v: clampCenter(anchor.v - clampOffset(offset.v) - (pointer.y - pane.height / 2) / nextDisplayH)
    }
  };
}

export function validateCompareSelection(
  total: number,
  imageCount: number
): { ok: true } | { ok: false; kind: 'too-few' | 'mixed' | 'too-many'; message: string } {
  if (total < 2) return { ok: false, kind: 'too-few', message: '请至少选择 2 张图片进行同步看图。' };
  if (imageCount !== total) return { ok: false, kind: 'mixed', message: '同步看图仅支持纯图片，请取消选择非图片项。' };
  if (total > MAX_COMPARE_ITEMS) {
    return {
      ok: false,
      kind: 'too-many',
      message: `同步看图最多支持 ${MAX_COMPARE_ITEMS} 张图片，当前已选 ${total} 张，请缩小选择。`
    };
  }
  return { ok: true };
}
