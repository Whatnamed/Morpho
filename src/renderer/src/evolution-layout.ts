import { PREVIOUS_REVISION_PURPOSE, type EvolutionProjection, type EvolutionRevision, type EvolutionViewState } from '../../shared/projects';

type Link = EvolutionProjection['edges'][number];
type State = Pick<EvolutionViewState,'hidden'|'removed'|'stacks'|'expanded'|'time'>;
export const auxiliary = (link: Link) =>
  /^(?:(?:材质|结构|色彩|配色|风格|氛围|比例|纹理|构图|光照|视觉)(?:参考)?|参考(?:图)?|reference|material|structure|detail|environment|style|palette|lighting|干净原图)$/i.test(link.purpose);

const byAge = (a: EvolutionRevision, b: EvolutionRevision) =>
  (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id);

function append<T>(index: Map<string,T[]>, id: string, value: T) {
  const existing = index.get(id);
  if (existing) existing.push(value);
  else index.set(id,[value]);
}

function network(links: Link[]) {
  const incoming = new Map<string,Link[]>(), outgoing = new Map<string,Link[]>();
  for (const link of links) {
    append(incoming,link.targetId,link);
    append(outgoing,link.revisionId,link);
  }
  return {incoming,outgoing};
}

export function evolutionPath(edges: Link[], selected: string[]) {
  const {incoming,outgoing} = network(edges.filter(edge => !auxiliary(edge)));
  const path = new Set(selected);
  for (const [adjacent,next] of [[incoming,'revisionId'],[outgoing,'targetId']] as const) {
    const seen = new Set(selected), queue = [...selected];
    for (const id of queue) for (const edge of adjacent.get(id) ?? []) {
      const other = edge[next];
      if (seen.has(other)) continue;
      seen.add(other); path.add(other); queue.push(other);
    }
  }
  return path;
}

// Assign ranks before grouping so a collapsed edge always advances on a DAG.
function ranks(ids: string[], edges: {source: string;target: string}[]) {
  const incoming = new Map(ids.map(id=>[id,0])), outgoing = new Map<string,string[]>(), rank = new Map(ids.map(id=>[id,0]));
  for (const {source,target} of edges) {
    append(outgoing,source,target);
    incoming.set(target,(incoming.get(target) ?? 0)+1);
  }
  const queue = ids.filter(id=>!incoming.get(id));
  for (const id of queue) for (const target of outgoing.get(id) ?? []) {
    rank.set(target, Math.max(rank.get(target)!, rank.get(id)!+1));
    const pending = incoming.get(target)!-1;
    incoming.set(target,pending);
    if (!pending) queue.push(target);
  }
  return {rank,cycle:queue.length!==ids.length};
}

export const cardSize = {width:216,height:124};
export function evolutionLayout(projection: EvolutionProjection, state: State, detail: boolean, selected: string[] = [], memoryIds: string[] = []) {
  const revisions = new Map(projection.nodes.map(n=>[n.id,n]));
  const history = (edge:Link) => edge.purpose===PREVIOUS_REVISION_PURPOSE &&
    revisions.get(edge.revisionId)?.objectId===revisions.get(edge.targetId)?.objectId;
  const path = evolutionPath(projection.edges,[...selected,...memoryIds].filter(id=>revisions.has(id)));
  const byObject = new Map<string,EvolutionRevision[]>();
  const exploration = new Map(projection.batches.flatMap(batch=>batch.items.map(item=>[item.objectId,{batch,item}] as const)));
  for (const node of projection.nodes) append(byObject,node.objectId,node);
  const wants = new Set<string>();
  const status = new Map<string,string>();
  for (const [objectId,versions] of byObject) {
    const head = versions.find(n=>n.head);
    if (!head) continue;
    const all = projection.placements[objectId] ?? [];
    const visible = all.some(p=>!p.removed&&!p.hidden), hidden = all.some(p=>!p.removed&&p.hidden);
    const sample = exploration.get(objectId)?.item.promotedAt === null;
    if (!head.active) status.set(objectId,head.trashed?'回收站':'对象已停用');
    else if (!visible && sample) status.set(objectId,'未放置候选');
    else if (!visible && hidden) status.set(objectId,'已隐藏');
    else if (!visible && all.length) status.set(objectId,'已移出');
    else if (!visible) status.set(objectId,'未摆放');
    if (head.active && !sample && (visible || (hidden ? state.hidden : !all.length || state.removed))) {
      wants.add(head.id);
      for (const p of all) if (p.fixed && (p.removed ? state.removed : !p.hidden || state.hidden)) wants.add(p.revisionId);
      if (detail && state.expanded.includes(objectId)) for (const version of versions) wants.add(version.id);
      if (state.time !== null && head.createdAt !== null && head.createdAt > state.time) {
        const earlier = versions.filter(n=>n.createdAt!==null&&n.createdAt<=state.time!).sort(byAge).at(-1);
        if (earlier) wants.add(earlier.id);
      }
    }
  }
  selected.filter(id=>revisions.has(id)).forEach(id=>wants.add(id));
  memoryIds.forEach(id=>wants.add(id));
  if (detail) for (const id of path) wants.add(id);
  const {incoming,outgoing} = network(projection.edges);
  const traversed = new Set(wants), queue = [...wants];
  for (const id of queue) for (const edge of incoming.get(id) ?? []) {
    if (auxiliary(edge) || !revisions.has(edge.revisionId)) continue;
    if (!history(edge)) {wants.add(edge.revisionId);wants.add(edge.targetId);}
    if (!traversed.has(edge.revisionId)) { traversed.add(edge.revisionId); queue.push(edge.revisionId); }
  }
  for (const edge of projection.edges) if (auxiliary(edge)&&(path.has(edge.targetId)||path.has(edge.revisionId))) {
    if(revisions.has(edge.revisionId))wants.add(edge.revisionId);
    if(revisions.has(edge.targetId))wants.add(edge.targetId);
  }
  // Keep history between visible revisions without opening earlier edits before the first visible anchor.
  const ancestors = new Set(wants), before = [...wants];
  for (const id of before) for (const edge of incoming.get(id) ?? []) {
    if (!history(edge) || ancestors.has(edge.revisionId) || !revisions.has(edge.revisionId)) continue;
    ancestors.add(edge.revisionId);
    before.push(edge.revisionId);
  }
  const between = [...wants];
  for (const id of between) for (const edge of outgoing.get(id) ?? []) {
    if (!history(edge) || !ancestors.has(edge.targetId) || wants.has(edge.targetId)) continue;
    wants.add(edge.targetId);
    between.push(edge.targetId);
  }
  const nodes = [...wants].flatMap(id => revisions.get(id) ?? []).sort(byAge);
  const actual = projection.edges.filter(edge => wants.has(edge.revisionId) && wants.has(edge.targetId) && !auxiliary(edge));
  // Missing endpoints are rendered as historical placeholders, never rebound to a head.
  const missing = new Set(projection.edges.filter(edge=>wants.has(edge.targetId)&&!revisions.has(edge.revisionId)).map(edge=>edge.revisionId));
  const rawEdges = actual.concat(projection.edges.filter(edge=>missing.has(edge.revisionId)&&wants.has(edge.targetId)&&!auxiliary(edge)));
  const rankInput = rawEdges.map(edge=>({source:edge.revisionId,target:edge.targetId}));
  const nodeRanks = ranks([...nodes.map(n=>n.id),...missing],rankInput);
  const groups = new Map<string,EvolutionRevision[]>(), groupFor = new Map<string,string>();
  const kin = network(actual.filter(edge=>!history(edge)));
  for (const node of nodes) {
    const batch = exploration.get(node.objectId);
    const placement = (projection.placements[node.objectId] ?? []).find(p=>p.revisionId===node.id&&!p.removed&&!p.hidden&&p.stackId);
    const parents = (kin.incoming.get(node.id) ?? []).map(edge=>edge.revisionId).sort().join(',');
    const group = nodeRanks.cycle ? null : !detail && batch && batch.item.promotedAt!==null ? 'batch:'+batch.batch.id :
      placement?.stackId && !state.stacks ? 'stack:'+placement.stackId :
      !detail && node.attributes.route && parents ? 'route:'+JSON.stringify([node.attributes.route,parents]) : null;
    const id = group ? group+':'+nodeRanks.rank.get(node.id) : node.id;
    append(groups,id,node);
    groupFor.set(node.id,id);
  }
  for (const id of missing) { groups.set(id,[]); groupFor.set(id,id); }
  const edgesByPair = new Map<string,{ id:string;source:string;target:string;entries:Link[];auxiliary:boolean }>();
  for (const link of [...rawEdges,...projection.edges.filter(edge=>auxiliary(edge)&&(path.has(edge.targetId)||path.has(edge.revisionId)))]) {
    const source = groupFor.get(link.revisionId), target = groupFor.get(link.targetId);
    if (!source || !target || source===target) continue;
    const reference = auxiliary(link);
    const id = JSON.stringify([source,target,reference]);
    const view = edgesByPair.get(id) ?? {id,source,target,entries:[],auxiliary:reference};
    view.entries.push(link);
    edgesByPair.set(id,view);
  }
  const edges = [...edgesByPair.values()];
  const direct = edges.filter(edge=>!edge.auxiliary);
  const {rank,cycle} = ranks([...groups.keys()],direct);
  const neighbors = new Map<string,string[]>(), parents = new Map<string,string[]>();
  for (const {source,target} of direct) {
    append(neighbors,source,target); append(neighbors,target,source); append(parents,target,source);
  }
  const visited = new Set<string>(), positions = new Map<string,{x:number;y:number}>();
  const order = new Map([...groups.keys()].map((id,index)=>[id,index]));
  let nextRow = 0;
  for (const start of groups.keys()) {
    if (visited.has(start)) continue;
    const component = [start], columns = new Map<number,string[]>();
    visited.add(start);
    for (const id of component) {
      const layer = rank.get(id) ?? 0;
      const column = columns.get(layer);
      if (column) column.push(id); else columns.set(layer,[id]);
      for (const other of neighbors.get(id) ?? []) if (!visited.has(other)) {
        component.push(other); visited.add(other);
      }
    }
    const maxRows = Math.max(...[...columns.values()].map(column=>column.length));
    for (const [layer,column] of [...columns].sort(([a],[b])=>a-b)) {
      const parentY = (id:string) => {
        const rows = (parents.get(id) ?? []).flatMap(parent=>positions.get(parent)?.y ?? []);
        return rows.length ? rows.reduce((total,y)=>total+y,0)/rows.length : 0;
      };
      const weights = new Map(column.map(id=>[id,parentY(id)]));
      column.sort((a,b)=>weights.get(a)!-weights.get(b)!||order.get(a)!-order.get(b)!);
      column.forEach((id,index)=>positions.set(id,{x:layer*336,y:(nextRow+index+(maxRows-column.length)/2)*164}));
    }
    nextRow += maxRows + .25;
  }
  return {
    nodes:[...groups].map(([id,members])=>({
      id,members,position:positions.get(id)!,status:members.length===1?status.get(members[0].objectId):undefined,
      title:members.length===0?'来源不可用':id.startsWith('batch:')?exploration.get(members[0].objectId)!.batch.title:
        id.startsWith('route:')?members[0].attributes.route!:members[0].title||'未命名修订'
    })),edges,cycle:cycle||nodeRanks.cycle, path
  };
}

const intentText: Record<Link['intent'],string> = {
  cropped_from:'提取局部',variation:'同批变体',derived_from:'继续派生',directed_edit:'定向编辑',sourced_from:'引用来源'
};
export function evolutionEdgeLabel(entries:Link[]) {
  const values = new Set(entries.map(link=>link.purpose===PREVIOUS_REVISION_PURPOSE?'内容修订':
    auxiliary(link)?link.purpose:intentText[link.intent]));
  return values.size===1 ? [...values][0] : '';
}
