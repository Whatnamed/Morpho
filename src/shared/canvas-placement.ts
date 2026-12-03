import type { CanvasProjection, CanvasNodeProjection, CanvasPoint, Geometry, Viewport } from './projects';

export const DEFAULT_VIEWPORT = { x: 40, y: 40, zoom: 1 } as const;

export function canvasWorkPoint(viewport: Viewport = DEFAULT_VIEWPORT): CanvasPoint {
  return { x: Math.round((400 - viewport.x) / viewport.zoom), y: Math.round((260 - viewport.y) / viewport.zoom) };
}

export function collapsedCanvasCards(canvas:Pick<CanvasProjection,'nodes'|'groups'>) {
  const groups=new Map(canvas.groups?.filter(g=>g.kind==='stack').map(g=>[g.id,g]));
  const covers=new Map<string,CanvasNodeProjection>();
  for(const n of canvas.nodes){
    if(n.hidden || !n.stackId)continue;
    if(!covers.has(n.stackId)||groups.get(n.stackId)?.coverId===n.instanceId)covers.set(n.stackId,n);
  }
  return canvas.nodes.flatMap(n=>{
    if(n.hidden)return [];
    const stack=n.stackId&&groups.get(n.stackId);
    if(!stack)return [n];
    return covers.get(stack.id)?.instanceId===n.instanceId?[{...n,geometry:{...n.geometry,x:stack.geometry.x,y:stack.geometry.y,height:n.geometry.height+32}}]:[];
  });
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
