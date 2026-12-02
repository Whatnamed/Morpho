import type { CanvasNodeProjection, CanvasPoint, Geometry, Viewport } from './projects';

export const DEFAULT_VIEWPORT = { x: 40, y: 40, zoom: 1 } as const;

export function canvasWorkPoint(viewport: Viewport = DEFAULT_VIEWPORT): CanvasPoint {
  return { x: Math.round((400 - viewport.x) / viewport.zoom), y: Math.round((260 - viewport.y) / viewport.zoom) };
}

export function nextOrder(nodes: readonly Pick<CanvasNodeProjection, 'geometry'>[]): number {
  return nodes.reduce((max, node) => Math.max(max, node.geometry.order), -1) + 1;
}

export function clearPlacement(start: Geometry, axis: 'x' | 'y', occupied: readonly Geometry[], gap: number): Geometry {
  const box = { ...start };
  for (;;) {
    const overlaps = occupied.filter(g =>
      box.x < g.x + g.width && box.x + box.width > g.x && box.y < g.y + g.height && box.y + box.height > g.y
    );
    if (!overlaps.length) return box;
    const extent = axis === 'x' ? 'width' : 'height';
    box[axis] = overlaps.reduce((edge, g) => Math.max(edge, g[axis] + g[extent] + gap), box[axis]);
  }
}
