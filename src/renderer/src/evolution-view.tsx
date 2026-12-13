import { useAppLocale, useText } from "./text";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Handle, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { evolutionLinkKey, initialEvolution, type EvolutionLabels, type EvolutionProjection, type EvolutionRevision, type EvolutionViewState, type WorkLocation } from '../../shared/projects';
import type { MemoryResult, MemoryRevisionInfo } from '../../shared/memory';
import type { CanvasNavigation } from '../../shared/preferences';
import { matchesShortcut, type ShortcutOverrides } from '../../shared/shortcuts';
import { materialUrl } from './canvas/placement';
import { cardSize, evolutionEdgeLabel, evolutionLayout, evolutionPath } from './evolution-layout';

type MemoryValue = Extract<MemoryResult,{ok:true}>['value'];

export function useEvolution(projectId:string, active:boolean, message:(text:string)=>void) {
  const [data,setData] = useState<EvolutionProjection>();
  const [history,setHistory] = useState<MemoryValue['history']>();
  const [labels,setLabels] = useState<EvolutionLabels>();
  const [state,setState] = useState(initialEvolution);
  const [loaded,setLoaded] = useState(false);
  const [fixedMediaIds,setFixedMediaIds] = useState<string[]>([]);
  const stateRef = useRef(state), initialized = useRef(false), seq = useRef(0);
  const patch = useCallback((value:Partial<EvolutionViewState>)=>{
    stateRef.current={...stateRef.current,...value};
    setState(stateRef.current);
  },[]);
  const refresh = useCallback(async ()=>{
    const id = ++seq.current;
    try {
      const [graph,memory] = await Promise.all([
        window.morpho.project({type:'evolution',projectId}),
        window.morpho.memory({type:'history',projectId})
      ]);
      if (id!==seq.current) return;
      if (!graph.ok || !memory.ok) throw new Error(!graph.ok?graph.error.message:!memory.ok?memory.error.message:'演进暂时不可用');
      if (!initialized.current) {
        initialized.current = true;
        const saved = graph.value.evolutionView;
        if (saved) patch({...saved,...(stateRef.current===initialEvolution ? {} : {
          selection:stateRef.current.selection,mode:stateRef.current.mode,memoryId:stateRef.current.memoryId
        })});
        setLoaded(true);
      }
      setData(graph.value.evolution);
      setLabels(graph.value.evolutionLabels);
      setHistory(memory.value.history);
    } catch (error) { if (id===seq.current) message(String(error)); }
  },[projectId,patch,message]);
  useEffect(()=>{
    if (!active) return;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const schedule = (event:{projectId:string})=>{
      if (event.projectId!==projectId || timer) return;
      timer=setTimeout(()=>{timer=undefined;void refresh();},100);
    };
    const offProject = window.morpho.onProjectChange(schedule);
    const offMemory = window.morpho.onMemoryChange(schedule);
    void refresh();
    return ()=>{ ++seq.current;clearTimeout(timer);offProject();offMemory(); };
  },[projectId,active,refresh]);
  const flush = useCallback(async ()=>{
    if (!initialized.current) return;
    const result = await window.morpho.project({type:'saveEvolutionView',projectId,viewState:stateRef.current});
    if (!result.ok) throw new Error(result.error.message);
  },[projectId]);
  useEffect(()=>{
    if (!loaded) return;
    const timer = setTimeout(()=>void flush().catch(error=>message(String(error))),180);
    return ()=>clearTimeout(timer);
  },[state,loaded,flush,message]);
  const mediaFor = (node:EvolutionRevision) => node.fixedMedia && fixedMediaIds.includes(node.id)
    ? {...node,...node.fixedMedia,fixed:true} : node;
  return {data,history,labels,state,stateRef,patch,refresh,flush,setLabels,fixedMediaIds,setFixedMediaIds,mediaFor};
}

export function evolutionPlacement(placements:EvolutionProjection['placements'],node:EvolutionRevision) {
  return placements[node.objectId]?.find(p=>p.revisionId===node.id&&p.fixed===node.fixed&&!p.hidden&&!p.removed);
}

type Card = Node<{title:string;caption:string;thumbnails:string[];muted:boolean;future:boolean},'evolution'>;
function EvolutionCard({data,selected}:NodeProps<Card>) {
  const t = useText();
  const [bad,setBad] = useState<string[]>([]);
  return <article className="m-evolution-card" data-selected={selected} data-future={data.future} data-muted={data.muted}>
    <Handle type="target" position={Position.Left} isConnectable={false}/>
    <strong title={data.title}>{data.title}</strong>
    <small>{data.caption}</small>
    <div>{data.thumbnails.filter(url=>!bad.includes(url)).map(url=><img key={url} src={url} alt="" loading="lazy"
      onError={()=>setBad(old=>[...old,url])}/>)}</div>
    {data.thumbnails.some(url=>bad.includes(url))&&<small>{t("缩略图不可用")}</small>}
    <Handle type="source" position={Position.Right} isConnectable={false}/>
  </article>;
}
const nodeTypes = {evolution:EvolutionCard};
export type EvolutionFocus = {revisionId?:string;viewport?:NonNullable<EvolutionViewState['viewport']>};
type Props = {
  projectId:string; graph:ReturnType<typeof useEvolution>; mediaNonce:number; active:boolean; navigation:CanvasNavigation; shortcuts:ShortcutOverrides;
  request?:EvolutionFocus; onOpen:(node:EvolutionRevision)=>void; onDetails:(node:EvolutionRevision)=>void;
  onAsk:(nodes:EvolutionRevision[])=>void; onCompare:(nodes:EvolutionRevision[])=>void;
  onPlace:(node:EvolutionRevision)=>void; onEdit:(node:EvolutionRevision)=>void; onLocate:(id:string)=>void;
  onGenerate:(node:EvolutionRevision)=>void;
  onExplore:(id:string)=>void; onMemory:(info:MemoryRevisionInfo)=>void; message:(text:string)=>void;
  onToggleAttribute:(node:EvolutionRevision,key:'starred'|'benchmark')=>void;
  onRegister:(bridge:EvolutionBridge|null)=>void; children?:ReactNode;
};
export type EvolutionBridge = {location:()=>Extract<WorkLocation,{view:'evolution'}>;selection:()=>EvolutionRevision[];fit:()=>void};
const kinds = {image:'图片',document:'文档',topic:'主题卡',link:'链接',deliverable:'交付物'};
const coverage = {full:'完整送达',partial:'部分送达',omitted:'未带入',empty:'当时记忆为空'};
const grow = .88, shrink = .66;

function EvolutionGraph(props: Props) {
  const t = useText();
  const locale = useAppLocale();
  const timeLabel = (time: number) => new Date(time).toLocaleString(locale);
  const {projectId,graph,navigation,shortcuts,request} = props;
  const {data,history,labels,state,patch} = graph;
  const root = useRef<HTMLDivElement>(null), polishDialog = useRef<HTMLDialogElement>(null);
  const rf = useReactFlow<Card,Edge>();
  const [operation,setOperation] = useState<string>(), [notice,setNotice] = useState('');
  const [zoom,setZoom] = useState(state.viewport?.zoom ?? 1);
  const anchor = useRef<{id:string;screen:{x:number;y:number}}|null>(null);
  const appliedFocus = useRef<EvolutionFocus|undefined>(undefined);
  const initialized = useRef(false);
  const detail = state.mode==='detail' || state.mode==='auto'&&state.detail;
  const revisionIds = useMemo(()=>new Set(data?.nodes.map(node=>node.id)),[data]);
  const [groupFocus,setGroupFocus] = useState<string[]>([]);
  const revisionSelection = useMemo(()=>state.selection.filter(id=>revisionIds.has(id)),[state.selection,revisionIds]);
  const memoryHits = useMemo(()=>state.memoryId&&state.memory ? data?.nodes.filter(n=>n.memory?.memoryRevisionId===state.memoryId).map(n=>n.id) ?? [] : [],
    [data,state.memoryId,state.memory]);
  const layout = useMemo(()=>data && evolutionLayout(data,state,detail,revisionSelection,memoryHits),
    [data,state.hidden,state.removed,state.stacks,state.expanded,state.time,detail,revisionSelection,memoryHits]);
  const selected = layout?.nodes.filter(node=>node.members.some(member=>state.selection.includes(member.id)) || state.selection.includes(node.id)) ?? [];
  const members = selected.flatMap(group=>group.members);
  const actionNodes = detail ? members.filter(node=>revisionSelection.includes(node.id)) : [];
  const actions = actionNodes.map(graph.mediaFor);
  const one = actions.length===1 ? actions[0] : undefined;
  const focused = useMemo(()=>data && evolutionPath(data.edges,[...revisionSelection,...groupFocus,...memoryHits]),[data,revisionSelection,groupFocus,memoryHits]);
  const focusActive = !!(state.selection.length||state.memoryId&&state.memory);
  const cards:Card[] = useMemo(()=>layout?.nodes.map(node=>{
    const representative = node.members.map(graph.mediaFor).sort((a,b)=>{
      const priority = (member:EvolutionRevision)=>Number(!!member.attributes.benchmark)*2+
        Number(!!data?.placements[member.objectId]?.some(place=>place.cover&&place.revisionId===member.id&&!place.removed&&!place.hidden));
      return priority(b)-priority(a);
    });
    const first = node.members[0] && graph.mediaFor(node.members[0]);
    const memories = new Set(node.members.flatMap(member=>member.memory?.memoryRevisionId ?? []));
    const caption = node.members.length>1 ? t('{0} 个修订', node.members.length) : first ?
      [kinds[first.kind], first.head ? '当前' : '历史', node.status, first.available ? '' : '资料不可用',
        first.createdAt === null ? '时间未知' : ''].flatMap(label => label ? [t(label)] : []).join(' · ') : t('缺少修订记录');
    return {id:node.id,type:'evolution',position:node.position,...cardSize,selectable:true,draggable:false,
      ariaLabel:node.title,selected:state.selection.includes(node.id) || node.members.some(member=>state.selection.includes(member.id)),
      data:{title:representative[0] ? labels?.titles[representative[0].id] ?? node.title : node.title,
        caption:caption+(state.memory&&memories.size ? t(' · 记忆 {0}', memories.size) : '')+
          (node.members.length>1&&labels?.titles[representative[0].id] ? ' · '+node.title : '')+
          (first && !representative.some(n=>n.kind==='image'&&n.available) && first.summary ? '\n'+first.summary.slice(0,52) : ''),
        thumbnails:representative.filter(n=>n.kind==='image'&&n.available).slice(0,2)
          .flatMap(n=>materialUrl(projectId,n.source,'thumb',1,props.mediaNonce) ?? []),
        muted:focusActive&&!state.selection.includes(node.id)&&!node.members.some(n=>focused?.has(n.id)),
        future:state.time!==null&&node.members.length>0&&node.members.every(n=>n.createdAt!==null&&n.createdAt>state.time!)}};
  }) ?? [],[layout,data,state.selection,state.memory,state.time,labels,focusActive,focused,projectId,props.mediaNonce,graph.fixedMediaIds,t]);
  const edges:Edge[] = useMemo(()=>layout?.edges.filter(edge=>!edge.auxiliary ||
      edge.entries.some(entry=>focused?.has(entry.revisionId)||focused?.has(entry.targetId))).map(edge=>{
    const polished = new Set(edge.entries.map(entry=>labels?.edges[evolutionLinkKey(entry)]).filter(Boolean));
    return {id:edge.id,source:edge.source,target:edge.target,label:polished.size===1&&edge.entries.length===1?[...polished][0]:evolutionEdgeLabel(edge.entries),
      markerEnd:{type:'arrowclosed' as const},style:{strokeDasharray:edge.auxiliary?'5 5':undefined,
        opacity:focusActive&&!edge.entries.some(entry=>focused?.has(entry.revisionId)&&focused?.has(entry.targetId))?0.22:1}};
  }) ?? [],[layout,labels,focusActive,focused]);
  const fit = useCallback(()=>{ void rf.fitView({padding:.18,maxZoom:.8,duration:180}); },[rf]);
  const saveViewport = useCallback((viewport:NonNullable<EvolutionViewState['viewport']>)=>{
    const {mode,detail} = graph.stateRef.current;
    const next = detail ? viewport.zoom>=shrink : viewport.zoom>=grow;
    if (mode==='auto' && next!==detail && root.current) {
      const current = graph.stateRef.current.selection[0];
      const distance = (position:{x:number;y:number})=>Math.hypot(
        (position.x+cardSize.width/2)*viewport.zoom+viewport.x-root.current!.clientWidth/2,
        (position.y+cardSize.height/2)*viewport.zoom+viewport.y-root.current!.clientHeight/2);
      const card = layout?.nodes.find(node=>node.id===current || node.members.some(member=>member.id===current)) ??
        layout?.nodes.reduce<NonNullable<typeof layout>['nodes'][number]|undefined>((nearest,node)=>
          !nearest||distance(node.position)<distance(nearest.position)?node:nearest,undefined);
      const member = card?.members[0];
      if (card && member) anchor.current = {id:member.id,screen:{
        x:(card.position.x+cardSize.width/2)*viewport.zoom+viewport.x,
        y:(card.position.y+cardSize.height/2)*viewport.zoom+viewport.y
      }};
      patch({viewport,detail:next,...(member&&card?.id===current&&card.members.length>1 ? {selection:[member.id]} : {})});
    } else patch({viewport});
  },[graph.stateRef,layout,patch]);
  useLayoutEffect(()=>{
    if (!layout) return;
    if (request && appliedFocus.current!==request) {
      appliedFocus.current=request;initialized.current=true;
      const card=layout.nodes.find(node=>node.members.some(member=>member.id===request.revisionId));
      if (request.viewport) void rf.setViewport(request.viewport).then(()=>patch({viewport:request.viewport}));
      else if (card) void rf.setCenter(card.position.x+cardSize.width/2,card.position.y+cardSize.height/2,{zoom:.9});
      else fit();
    } else if (!initialized.current && cards.length) {
      initialized.current=true;
      if (state.viewport) void rf.setViewport(state.viewport);
      else fit();
    } else if (anchor.current) {
      const {id,screen}=anchor.current;
      anchor.current=null;
      const card=layout.nodes.find(node=>node.members.some(member=>member.id===id));
      const current=rf.getViewport();
      if (card) void rf.setViewport({zoom:current.zoom,x:screen.x-(card.position.x+cardSize.width/2)*current.zoom,
        y:screen.y-(card.position.y+cardSize.height/2)*current.zoom});
    }
  },[cards.length,layout,request,rf,patch,fit,state.viewport]);
  const {onRegister} = props;
  useLayoutEffect(()=>{
    onRegister({fit,selection:()=>actions,location:()=>({view:'evolution',viewport:rf.getViewport(),revisionId:one?.id ?? null})});
    return ()=>onRegister(null);
  },[onRegister,fit,rf,actions,one]);
  useEffect(()=>{
    const groups=layout?.nodes.filter(node=>node.members.length>1&&state.selection.includes(node.id)) ?? [];
    const next = groups.flatMap(group=>group.members.map(member=>member.id));
    setGroupFocus(old=>old.join(',')===next.join(',') ? old : next);
  },[state.selection,layout]);

  const select = (id:string,add:boolean) => {
    const card=layout?.nodes.find(node=>node.id===id);
    if (!card?.members.length) return;
    const key=card.members.length===1 ? card.members[0].id : id;
    const current=graph.stateRef.current.selection;
    const selection=add ? current.includes(key)?current.filter(value=>value!==key):[...current,key] : [key];
    setGroupFocus(layout?.nodes.filter(group=>selection.includes(group.id)&&group.members.length>1).flatMap(group=>group.members.map(n=>n.id)) ?? []);
    patch({selection,memoryId:null});
  };
  const clear = () => {setGroupFocus([]);patch({selection:[],memoryId:null});};
  const down = (node:EvolutionRevision) => {
    setGroupFocus([]);
    patch({mode:'detail',selection:[node.id],stacks:true});
    const card=layout?.nodes.find(item=>item.members.some(member=>member.id===node.id));
    if (card) {
      const {x,y,zoom}=rf.getViewport();
      anchor.current={id:node.id,screen:{x:x+(card.position.x+cardSize.width/2)*zoom,y:y+(card.position.y+cardSize.height/2)*zoom}};
    }
  };
  const batches = data?.batches.filter(batch=>batch.sources.some(id=>members.some(node=>node.id===id)) ||
    batch.items.some(item=>members.some(node=>node.objectId===item.objectId))) ?? [];
  const memories = history?.revisions.filter(info=>members.some(node=>node.memory?.memoryRevisionId===info.id)) ?? [];
  const times = useMemo(()=>{
    const points = [...(data?.nodes.flatMap(node=>node.createdAt??[]) ?? []),...(data?.batches.map(batch=>batch.createdAt) ?? []),
      ...(history?.revisions.map(info=>info.createdAt) ?? [])];
    if (state.time!==null) points.push(state.time);
    return [...new Set(points)].sort((a,b)=>a-b);
  },[data,history,state.time]);
  const polishMembers = (members.length?members:layout?.nodes.flatMap(node=>node.members) ?? []).filter(node=>node.active);
  async function polish() {
    const ids = [...new Set(polishMembers.map(node=>node.id))];
    if (ids.length>32) {setNotice(t("请选择至多 32 个修订进行润色。"));return;}
    if (!ids.length || operation) return;
    const operationId=crypto.randomUUID();
    setOperation(operationId);setNotice('');
    try {
      const result=await window.morpho.project({type:'polishEvolution',projectId,operationId,revisions:ids});
      if (!result.ok) throw new Error(result.error.message);
      graph.setLabels(result.value.evolutionLabels);setNotice(t("已更新展示标签。"));
    } catch (error) {setNotice(String(error));}
    finally {setOperation(undefined);}
  }
  return <div ref={root} className="m-evolution" data-testid="evolution-view" tabIndex={0} aria-label={t("演进视图")}
    onKeyDown={event=>{
      if (!props.active || event.defaultPrevented || event.nativeEvent.isComposing || document.querySelector('dialog[open]') ||
        (event.target as Element).closest('input,textarea,select,[contenteditable]')) return;
      const key=event.nativeEvent;
      if (matchesShortcut(key,'fit',shortcuts)) fit();
      else if (matchesShortcut(key,'selection',shortcuts)) void rf.fitView({nodes:selected.map(node=>({id:node.id})),padding:.28,maxZoom:1.1});
      else if (matchesShortcut(key,'resetZoom',shortcuts)) void rf.zoomTo(1);
      else if (matchesShortcut(key,'hand',shortcuts)) patch({hand:true});
      else if (matchesShortcut(key,'select',shortcuts)) patch({hand:false});
      else if (event.key==='Escape') clear();
      else if (event.key.toLowerCase()==='i'&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&one) props.onDetails(one);
      else return;
      event.preventDefault();
    }}>
    <ReactFlow<Card,Edge> nodes={cards} edges={edges} nodeTypes={nodeTypes} defaultViewport={state.viewport ?? {x:0,y:0,zoom:1}}
      nodesDraggable={false} nodesConnectable={false} deleteKeyCode={null} selectionKeyCode={null}
      onNodeClick={(event,node)=>select(node.id,event.shiftKey||event.ctrlKey||event.metaKey)}
      onNodeDoubleClick={(_event,node)=>{
        const members=layout?.nodes.find(card=>card.id===node.id)?.members;
        if (!members?.length) return;
        if (members.length>1 || !detail) down(members[0]);
        else props.onOpen(graph.mediaFor(members[0]));
      }}
      onPaneClick={clear} onMove={(_event,viewport)=>setZoom(viewport.zoom)} onMoveEnd={(_event,viewport)=>saveViewport(viewport)}
      zoomOnScroll={navigation.wheel==='zoom'} panOnScroll={navigation.wheel==='pan'} panActivationKeyCode="Space"
      panOnDrag={state.hand?(navigation.rightDrag?[0,1,2]:[0,1]):(navigation.rightDrag?[1,2]:[1])}
      onPaneContextMenu={event=>{if(navigation.rightDrag)event.preventDefault();}}
      zoomActivationKeyCode="Control" zoomOnDoubleClick={false} minZoom={.025} maxZoom={4} onlyRenderVisibleElements
      proOptions={{hideAttribution:true}}/>
    {!cards.length && <p className="m-evolution-empty">{data?t("项目还没有可显示的修订。"):t("正在读取演进脉络…")}</p>}
    {layout?.cycle && <p className="m-evolution-warning" role="status">{t("存在无法按先后排布的记录，已保留原关系。")}</p>}
    {!!selected.length && <aside className="m-evolution-actions" aria-label={t("演进选区")}>
      <button onClick={clear}>{t("清空选区")}</button>
      {members.some(node=>!actionNodes.includes(node)) && <ul>{members.map(node=><li key={node.id}>
        <button onClick={()=>down(node)}>{node.title||t("未命名修订")} · {node.head?t("当前"):t("历史")}</button></li>)}</ul>}
      {actionNodes.filter(node=>node.fixedMedia && (graph.fixedMediaIds.includes(node.id) || data?.placements[node.objectId]?.some(
        p=>p.fixed&&p.revisionId===node.id&&!p.removed))).map(node=><label key={node.id}>
        {actionNodes.length>1 ? t("{0} · 媒体版本", (node.title)) : t("媒体版本")}{' '}
        <select aria-label={actionNodes.length>1 ? t("{0} · 媒体版本", (node.title)) : t("媒体版本")}
          value={graph.fixedMediaIds.includes(node.id)?'fixed':'current'} onChange={event=>{
          const fixed=event.target.value==='fixed';
          graph.setFixedMediaIds(ids=>fixed?[...ids,node.id]:ids.filter(id=>id!==node.id));
        }}>
          <option value="current">{t("普通当前文件")}</option><option value="fixed">{t("固定版本")}</option>
        </select>
      </label>)}
      {one && <>
        <button onClick={()=>props.onDetails(one)}>{t("详情 (I)")}</button>
        <button onClick={()=>patch({mode:'detail',expanded:state.expanded.includes(one.objectId)?
          state.expanded.filter(id=>id!==one.objectId):[...state.expanded,one.objectId]})}>{state.expanded.includes(one.objectId)?t("收拢修订"):t("展开修订")}</button>
        {(one.kind==='image'||one.kind==='document')&&<button onClick={()=>props.onOpen(one)}>{one.kind==='image'?t("预览"):t("阅读")}</button>}
        {one.kind==='image'&&one.active&&one.available&&<>
          <button onClick={()=>props.onEdit(one)}>{t("编辑")}</button>
          <button onClick={()=>props.onGenerate(one)}>{t("生图")}</button>
          <button onClick={()=>props.onToggleAttribute(one,'starred')}>{one.attributes.starred?t("取消星标"):t("加星标")}</button>
          <button onClick={()=>props.onToggleAttribute(one,'benchmark')}>{one.attributes.benchmark?t("取消基准"):t("设为基准")}</button>
        </>}
        {(() => {
          const placements=data?.placements[one.objectId]?.filter(p=>!p.removed&&!p.hidden&&one.active) ?? [];
          const exact=one.active&&data ? evolutionPlacement(data.placements,one) : undefined;
          const current=!one.head&&placements.find(p=>!p.fixed);
          const fixed=!one.fixed&&!one.fixedMedia&&placements.find(p=>p.fixed&&p.revisionId===one.id);
          return <>{exact ? <button onClick={()=>props.onLocate(exact.id)}>{t("定位画布")}</button> :
            current ? <button onClick={()=>props.onLocate(current.id)}>{t("定位当前版本")}</button> :
            fixed&&<button onClick={()=>props.onLocate(fixed.id)}>{t("定位固定摆放")}</button>}
            {one.active&&one.available&&!exact&&<button onClick={()=>props.onPlace(one)}>{t("放上画布")}</button>}</>;
        })()}
      </>}
      {!!actions.length&&actions.every(node=>node.active&&node.available)&&
        <button onClick={()=>props.onAsk(actions)}>{t("问 AI")}</button>}
      {actions.length>1&&<button onClick={()=>props.onCompare(actions)}>{t("对比所选 (")}{actions.length})</button>}
      {state.memory && memories.map(info=><button key={info.id} data-future={state.time!==null&&info.createdAt>state.time}
        onClick={()=>{patch({memoryId:info.id});props.onMemory(info);}}>{t("记忆 v")}{info.version}</button>)}
      {state.memory&&members.flatMap(node=>node.memory?[<small key={node.id}>{t(coverage[node.memory.coverage])} · {node.memory.deliveredChars}/{node.memory.totalChars} {' '}{t("字符")}</small>]:[])}
      {batches.map(batch=><button key={batch.id} onClick={()=>props.onExplore(batch.id)}>{t("探索 ·")}{' '} {batch.title}</button>)}
    </aside>}
    {props.children}
    <div className="m-evolution-controls">
      {state.timeline&&<div className="m-evolution-timeline">
        <input type="range" min={0} max={times.length} disabled={!times.length}
          aria-label={t("演进时间点")} value={state.time===null?times.length:times.indexOf(state.time)}
          onChange={event=>patch({time:times[Number(event.target.value)]??null})}/>
        <output>{state.time===null?t("当前"):timeLabel(state.time)}</output>
        <button disabled={state.time===null} onClick={()=>patch({time:null})}>{t("回到当前")}</button>
      </div>}
      <div className="m-evolution-tools" role="toolbar" aria-label={t("演进工具")}>
        {([['auto','自动'],['overview','脉络'],['detail','明细']] as const).map(([mode,label])=>
          <button key={mode} aria-pressed={state.mode===mode} onClick={()=>patch({mode,detail:mode==='auto'&&zoom>=grow})}>{t(label)}</button>)}
        <button aria-label={t("缩小")} onClick={()=>void rf.zoomOut()}>−</button>
        <button onClick={fit} title={t("适应画面")}>{Math.round(zoom*100)}%</button>
        <button aria-label={t("放大")} onClick={()=>void rf.zoomIn()}>＋</button>
        <button onClick={fit}>{t("适应画面")}</button>
        <button aria-pressed={state.timeline} onClick={()=>patch({timeline:!state.timeline})}>{t("时间轴")}</button>
        <details><summary>{t("显示")}</summary><div>
          {([['memory','历史记忆'],['removed','已移出'],['hidden','已隐藏'],['stacks','展开叠卡']] as const).map(([key,label])=>
            <label key={key}><input type="checkbox" checked={state[key]} onChange={event=>patch({[key]:event.target.checked})}/>{t(label)}</label>)}
          <button onClick={()=>void graph.refresh()}>{t("刷新脉络")}</button>
          <button disabled={!polishMembers.length || !!operation} onClick={()=>polishDialog.current?.showModal()}>{t("润色脉络标题")}</button>
          {operation&&<button onClick={()=>void window.morpho.project({type:'cancelEvolutionPolish',projectId,operationId:operation})}>{t("取消润色")}</button>}
        </div></details>
        {state.memory&&!!history?.revisions.length&&<details><summary>{t("记忆历史")}</summary><div>
          {history.revisions.map(info=><button key={info.id} data-future={state.time!==null&&info.createdAt>state.time}
            onClick={()=>{patch({memoryId:info.id,selection:[]});props.onMemory(info);}}>v{info.version} · {info.summary||timeLabel(info.createdAt)}
            {info.id===history.currentId?t(" · 当前"):''}</button>)}
        </div></details>}
        {!!data?.batches.length&&<details><summary>{t("探索")}</summary><div>
          {data.batches.map(batch=><button key={batch.id} data-future={state.time!==null&&batch.createdAt>state.time}
            onClick={()=>props.onExplore(batch.id)}>{batch.title}</button>)}
        </div></details>}
      </div>
      {notice&&<p role="status">{notice}</p>}
    </div>
    <dialog ref={polishDialog} aria-label={t("润色脉络标题")}>
      <p>{t("调用已配置的文本模型润色短标题和变化词，可能产生费用。将发送")}{' '} {polishMembers.length} {' '}{t("个所选修订的短标题与已记录关系。")}</p>
      <form method="dialog"><button onClick={()=>void polish()}>{t("确认调用模型")}</button><button>{t("取消")}</button></form>
    </dialog>
  </div>;
}

export function EvolutionView(props:Props) {
  return <ReactFlowProvider><EvolutionGraph {...props}/></ReactFlowProvider>;
}
