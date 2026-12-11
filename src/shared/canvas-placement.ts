import type { CanvasProjection, CanvasNodeProjection, CanvasPoint, ExplorationBatch, Geometry, PresentationTarget, Viewport } from './projects';

export const DEFAULT_VIEWPORT = { x: 40, y: 40, zoom: 1 } as const;

export function presentationSubject(canvas:CanvasProjection,target:PresentationTarget) {
  if(target.kind==='instance') {
    const node=canvas.nodes.find(item=>item.instanceId===target.id && !item.hidden);
    if(node) return {title:node.content.title,geometry:node.geometry,node};
  } else {
    const section=canvas.groups?.find(item=>item.id===target.id && item.kind==='section' && !item.removed);
    if(section) return {title:section.title,geometry:section.geometry,node:undefined};
  }
}

export function deliveryAt(canvas:CanvasProjection, geometry:Geometry, previousId?:string|null) {
  const x=geometry.x+geometry.width/2,y=geometry.y+geometry.height/2;
  const candidates=canvas.groups?.filter(group=>!group.removed && group.kind==='section' &&
    x>=group.geometry.x && x<=group.geometry.x+group.geometry.width && y>=group.geometry.y && y<=group.geometry.y+group.geometry.height)??[];
  const target=candidates.find(group=>group.id===previousId)??candidates.sort((a,b)=>b.geometry.order-a.geometry.order)[0];
  return target?.delivery ? target : undefined;
}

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

export function explorationAnchorGeometry(canvas: CanvasProjection, anchor: ExplorationBatch['anchor']) {
  if (anchor?.kind==='section') return canvas.groups?.find(g=>g.id===anchor.id && !g.removed)?.geometry;
  if (anchor?.kind!=='instance') return;
  const node = canvas.nodes.find(n=>n.instanceId===anchor.id && !n.hidden);
  return node?.stackId ? collapsedCanvasCards(canvas).find(n=>n.stackId===node.stackId)?.geometry : node?.geometry;
}

export function explorationGeometry(canvas: CanvasProjection, batch: ExplorationBatch, size: Pick<Geometry,'width'|'height'>) {
  const source = explorationAnchorGeometry(canvas,batch.anchor);
  const point = batch.workPoint ?? canvasWorkPoint(canvas.viewState?.viewport);
  const occupied = [...collapsedCanvasCards(canvas),...canvas.nodes.filter(n=>!n.hidden)].map(n=>n.geometry);
  const base = {...size,x:source ? source.x+source.width+32 : point.x,
    y:source?.y ?? point.y,order:nextOrder(canvas.nodes)};
  const right = clearPlacement(base,'x',occupied,32);
  if (right.x===base.x) return right;
  const below = source ? {...base,x:source.x,y:source.y+source.height+32} : base;
  const down = clearPlacement(below,'y',occupied,32);
  if (!source) {
    const mirror = (g:Geometry)=>({...g,x:-g.x-g.width,y:-g.y-g.height});
    const reversed=occupied.map(mirror);
    const left=mirror(clearPlacement(mirror(base),'x',reversed,32));
    const up=mirror(clearPlacement(mirror(base),'y',reversed,32));
    return [right,down,left,up].sort((a,b)=>Math.hypot(a.x-base.x,a.y-base.y)-Math.hypot(b.x-base.x,b.y-base.y))[0];
  }
  return right.x-base.x<=down.y-below.y ? right : down;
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
