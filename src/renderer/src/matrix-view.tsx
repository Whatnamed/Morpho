import { dragRefs } from './ai-drag';
import { useText } from "./text";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { CanvasPoint, MatrixAxis, MatrixCell, MatrixCommand, MatrixDisplay, MatrixImage, MatrixTarget, WorkLocation } from '../../shared/projects';
import { dimensionLabel, matrixCoverKey, matrixKey, matrixMembership } from '../../shared/matrix';
import type { ImageCard } from '../../shared/images';
import type { ModelSettings } from '../../shared/model-config';
import type { CanvasNavigation } from '../../shared/preferences';
import { keyChord, matchesShortcut, type ShortcutOverrides } from '../../shared/shortcuts';
import { isEditableTarget, materialUrl, projectedMaterial } from './canvas/placement';
import { MatrixFill, MatrixTask, matrixTaskStatus, type FillDraft } from './matrix-fill';
import type { useMatrix } from './use-matrix';
import './matrix.css';

type Location = Extract<WorkLocation,{view:'matrix'}>;
export type MatrixFocus = {location?:Location;objectId?:string};
export type MatrixBridge = {location:()=>Location;selection:()=>MatrixImage[];fit:()=>void};
type SelectEvent = {ctrlKey:boolean;metaKey:boolean;shiftKey:boolean};
type Selection = {selected:string[];cells:MatrixCell[]};
type GridPoint = {x:number;y:number};
const emptySelection:Selection = {selected:[],cells:[]};
const minZoom = .32, maxZoom = 2, heading = 40, rowHeading = 145;
const toggles = {starred:'仅看星标',expanded:'展开同格图片',exploration:'显示探索小样',removed:'显示已移出',hidden:'显示已隐藏',transpose:'互换行列'} as const;
const visible = (image:MatrixImage, display:MatrixDisplay) =>
  (image.visibility==='normal' || display[image.visibility]) && (!display.starred || image.attributes?.starred);
const sameCell = (a:MatrixCell,b:MatrixCell) => a.routeId===b.routeId && a.columnId===b.columnId;
type Props = {
  draft?:FillDraft;remember:(draft?:FillDraft)=>void;
  projectId:string;matrix:ReturnType<typeof useMatrix>;active:boolean;interactive:boolean;navigation:CanvasNavigation;shortcuts:ShortcutOverrides;
  mediaNonce:number;request?:MatrixFocus;settings:ModelSettings|null;cards:ImageCard[];
  onRegister:(bridge:MatrixBridge|null)=>void;onPreview:(images:MatrixImage[])=>void;onCompare:(images:MatrixImage[])=>void;
  reference:(image:MatrixImage)=>import('../../shared/projects').ExplicitAiRef;
  onAsk:(images:MatrixImage[])=>void;onExport:(images:MatrixImage[])=>void;onJoinDelivery:(images:MatrixImage[])=>void;onLocate:(image:MatrixImage)=>void;
  onDetails:(image:MatrixImage)=>void;onEdit:(image:MatrixImage)=>void;onToggle:(image:MatrixImage,key:'starred'|'benchmark')=>void;
  onHistory:(type:'undo'|'redo')=>void;
  onCloseDetails?:()=>void;
  onPlaceCandidate:(image:MatrixImage)=>void;message:(text:string)=>void;onSettings:()=>void;
  workPoint:()=>CanvasPoint|undefined;onLocateResult:(objectId:string,assetId?:string,preview?:boolean)=>void;children?:ReactNode;
};

function MatrixThumb({image,projectId,nonce}:{image:MatrixImage;projectId:string;nonce:number}) {
  const t = useText();
  const url = materialUrl(projectId,projectedMaterial(image),'thumb',1,nonce);
  const [broken,setBroken] = useState<string>();
  return url && broken!==url ? <img draggable={false} src={url} loading="lazy" alt="" onError={()=>setBroken(url)}/> : <span>{t("图片不可用")}</span>;
}

export function MatrixView(props:Props) {
  const t = useText();
  const {matrix,projectId,active,interactive,navigation,shortcuts} = props;
  const {data,state,stateRef,patch,loaded} = matrix;
  const {dimension} = state, display = state.displays[dimension], {zoom} = display.viewport;
  const config = data?.config;
  const membership = useMemo(()=>data && matrixMembership(data.config,data.images,dimension),[data,dimension]);
  const visibility = useMemo(()=>new Map(data?.images.filter(image=>visible(image,display)).map(image=>[image.objectId,image])),[data,display]);
  const unassigned = membership?.unassigned.filter(image=>visibility.has(image.objectId)) ?? [];
  const [selections,setSelections] = useState<Partial<Record<typeof dimension,Selection>>>({});
  const selection = selections[dimension] ?? emptySelection;
  const selected = selection.selected.flatMap(id=>visibility.get(id) ?? []).filter(image=>!config?.excluded.includes(image.objectId));
  const one = selected.length===1 ? selected[0] : undefined;
  const [unplaced,setUnplaced] = useState(false), [task,setTask] = useState<string|null>(null);
  const [fill,setFill] = useState<{targets:MatrixTarget[];at?:GridPoint}|undefined>(()=>
    props.draft && {targets:props.draft.entries.map(entry=>entry.target)});
  // A crash can precede the debounced view save. The open form owns its target dimension.
  const fillDimension = fill?.targets[0]?.dimension;
  useEffect(()=>{
    if (loaded && fillDimension && fillDimension!==dimension) patch(old=>({...old,dimension:fillDimension}));
  },[loaded,fillDimension,dimension,patch]);
  function leaveFill() {
    if (!fill) return true;
    if (props.draft?.edited && !window.confirm(t("放弃未提交的生图输入？"))) return false;
    props.remember();
    setFill(undefined);
    return true;
  }
  const [edit,setEdit] = useState<{axis:MatrixAxis;id?:string;name:string}>();
  const [cycle,setCycle] = useState<Record<string,string>>({});
  const [expandedCells,setExpandedCells] = useState<string[]>([]);
  const [error,setError] = useState('');
  const root = useRef<HTMLElement>(null), scroller = useRef<HTMLDivElement>(null), grid = useRef<HTMLDivElement>(null);
  const space = useRef(false), moved = useRef(false), nextScroll = useRef<GridPoint|undefined>(undefined);
  const drag = useRef<{axis:MatrixAxis;id:string}|{images:MatrixImage[]}|null>(null);
  const lastRequest = useRef<MatrixFocus|undefined>(undefined);
  const gesture = useRef<{id:number;start:GridPoint;scroll:GridPoint;pan:boolean;add:boolean}|null>(null);
  const [box,setBox] = useState<{start:GridPoint;end:GridPoint}>();
  const routes = config?.axes.route ?? [], columns = config?.axes[dimension] ?? [];
  const ordered = config?.pinned ? [...routes.filter(route=>route.id===config.pinned),...routes.filter(route=>route.id!==config.pinned)] : routes;
  const [vertical,horizontal] = display.transpose ? [columns,ordered] : [ordered,columns];
  const cellWidth = Math.round(210*zoom), cellHeight = Math.round(160*zoom);
  const cards = props.cards.filter(card=>card.plan.matrix).reverse();
  const tasks = new Map<string,ImageCard>();
  for (const card of cards) {
    const target = card.plan.matrix!;
    if (target.dimension!==dimension) continue;
    const key = matrixKey(target);
    if (!tasks.has(key) || (tasks.get(key)?.archived && !card.archived)) tasks.set(key,card);
  }
  const cell = (row:string,column:string):MatrixCell => display.transpose ? {routeId:column,columnId:row} : {routeId:row,columnId:column};
  const validCell = (cell:MatrixCell) => routes.some(item=>item.id===cell.routeId) && columns.some(item=>item.id===cell.columnId);
  const members = (cell:MatrixCell) => membership?.cells.get(matrixKey(cell)) ?? [];
  const visibleMembers = (cell:MatrixCell) => members(cell).filter(image=>visibility.has(image.objectId));
  const pending = new Set(cards.filter(card=>!card.archived && card.plan.matrix?.dimension===dimension &&
    card.slots.some(slot=>!slot.cancelled && !slot.attempts.some(attempt=>attempt.saved))).map(card=>matrixKey(card.plan.matrix!)));
  const canFill = (cell:MatrixCell) => validCell(cell) && !members(cell).length && !pending.has(matrixKey(cell));
  const gaps = selection.cells.filter(canFill);
  const displayPatch = (change:Partial<MatrixDisplay>) => patch(old=>({...old,displays:{
    ...old.displays,[dimension]:{...old.displays[dimension],...change}}}));
  const sameSelection = (values:string[],added:string[]) => [...new Set([...values,...added])];
  const select = (images:MatrixImage[],cells:MatrixCell[],event?:SelectEvent,toggle=false) => {
    const add = event?.ctrlKey || event?.metaKey || event?.shiftKey;
    const ids = images.map(image=>image.objectId);
    const combine = <T,>(previous:T[],next:T[],key:(item:T)=>string) => {
      const result = new Map((add ? previous : []).map(item=>[key(item),item]));
      for (const value of next) {
        if (toggle && add && !event?.shiftKey && result.has(key(value))) result.delete(key(value));
        else result.set(key(value),value);
      }
      return [...result.values()];
    };
    setSelections(old=>({...old,[dimension]:{
      selected:combine(selection.selected,ids,id=>id),cells:combine(selection.cells,cells,matrixKey)}}));
  };
  const command = async (action:MatrixCommand) => {
    setError('');
    if (action.type==='place') root.current?.focus({preventScroll:true});
    try {return await matrix.command(action);}
    catch (error) {setError(error instanceof Error ? error.message : String(error));return undefined;}
  };
  function showFill(cells:MatrixCell[],anchor?:HTMLElement) {
    const targets = cells.filter(canFill).map(cell=>({...cell,dimension,route:routes.find(route=>route.id===cell.routeId)!.name,
      column:columns.find(column=>column.id===cell.columnId)!.name}));
    if (!targets.length || JSON.stringify(targets)===JSON.stringify(fill?.targets)) return;
    const bounds = root.current?.getBoundingClientRect(), rect = anchor?.getBoundingClientRect();
    const at = bounds && rect ? {
      x:Math.max(12,Math.min(rect.left-bounds.left,bounds.width-375)),
      y:Math.max(12,Math.min(rect.top-bounds.top,bounds.height-440))
    } : undefined;
    if (leaveFill()) {setTask(null);setFill({targets,at});}
  }
  const zoomTo = (value:number,anchor?:GridPoint) => {
    const scroll = scroller.current;
    if (!scroll) return;
    const next = Math.max(minZoom,Math.min(maxZoom,value));
    if (next===zoom) return;
    const x = anchor?.x ?? Math.min(scroll.clientWidth/2,scroll.scrollWidth/2);
    const y = anchor?.y ?? Math.min(scroll.clientHeight/2,scroll.scrollHeight/2);
    nextScroll.current = {x:Math.max(0,(scroll.scrollLeft+x-rowHeading)*next/zoom+rowHeading-x),
      y:Math.max(0,(scroll.scrollTop+y-heading)*next/zoom+heading-y)};
    displayPatch({viewport:{...nextScroll.current,zoom:next}});
  };
  function fit() {
    const scroll = scroller.current;
    if (!scroll) return;
    const scale = Math.max(minZoom,Math.min(1,
      (scroll.clientWidth-rowHeading-28)/(210*Math.max(1,horizontal.length)),
      (scroll.clientHeight-heading-28)/(160*Math.max(1,vertical.length))));
    nextScroll.current = {x:0,y:0};
    scroll.scrollTo(0,0);
    displayPatch({viewport:{x:0,y:0,zoom:scale}});
  }
  useLayoutEffect(()=>{
    if (!active || !loaded || !scroller.current) return;
    const where = stateRef.current.displays[dimension].viewport;
    scroller.current.scrollTo(where.x,where.y);
  },[active,dimension,loaded,stateRef,display.transpose]);
  useLayoutEffect(()=>{
    const next = nextScroll.current;
    if (!next) return;
    scroller.current?.scrollTo(next.x,next.y);
    nextScroll.current = undefined;
  },[zoom]);
  useEffect(()=>{
    const scroll = scroller.current;
    if (!scroll || !interactive) return;
    const wheel = (event:WheelEvent) => {
      if (navigation.wheel==='pan' && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = scroll.getBoundingClientRect();
      zoomTo(zoom*Math.exp(-event.deltaY*(event.deltaMode===1 ? .028 : .0018)),{x:event.clientX-rect.left,y:event.clientY-rect.top});
    };
    scroll.addEventListener('wheel',wheel,{passive:false});
    return ()=>scroll.removeEventListener('wheel',wheel);
  });
  useLayoutEffect(()=>{
    if (!active || !data || !loaded || !props.request || props.request===lastRequest.current) return;
    const {location,objectId} = props.request;
    if (location) {
      lastRequest.current = props.request;
      patch(old=>({...old,dimension:location.dimension,displays:{...old.displays,
        [location.dimension]:{...old.displays[location.dimension],viewport:location.viewport}}}));
      setSelections(old=>({...old,[location.dimension]:{selected:location.selected,cells:location.cells}}));
      if (location.dimension===dimension) {
        nextScroll.current = location.viewport.zoom===zoom ? undefined : location.viewport;
        scroller.current?.scrollTo(location.viewport.x,location.viewport.y);
      }
    } else if (objectId) {
      const image = data.images.find(item=>item.objectId===objectId);
      if (!image || data.config.excluded.includes(objectId)) return;
      lastRequest.current = props.request;
      if (!visible(image,display)) displayPatch({starred:false,...(image.visibility==='normal'?{}:{[image.visibility]:true})});
      setSelections(old=>({...old,[dimension]:{selected:[objectId],cells:[]}}));
      const assigned = [...(membership?.cells ?? [])].find(([,images])=>images.some(member=>member.objectId===objectId));
      if (assigned) {
        setCycle(old=>({...old,[dimension+':'+assigned[0]]:objectId}));
        requestAnimationFrame(()=>grid.current?.querySelector(`[data-cell="${assigned[0]}"]`)?.scrollIntoView({block:'nearest',inline:'nearest'}));
      } else setUnplaced(true);
    }
    root.current?.focus({preventScroll:true});
  });
  useLayoutEffect(()=>{
    if (!active) return;
    props.onRegister({location:()=>({view:'matrix',dimension,viewport:stateRef.current.displays[dimension].viewport,...selection}),
      selection:()=>selected,fit});
    return ()=>props.onRegister(null);
  });

  const point = (event:PointerEvent):GridPoint => {
    const rect = root.current!.getBoundingClientRect();
    return {x:event.clientX-rect.left,y:event.clientY-rect.top};
  };
  function startGesture(event:PointerEvent<HTMLDivElement>) {
    const pan = event.button===1 || event.button===2 && navigation.rightDrag || event.button===0 && space.current;
    if (!pan && (event.button!==0 || (event.target as Element).closest('button,input,select,summary,textarea,header'))) return;
    const scroll = event.currentTarget;
    moved.current = false;
    gesture.current = {id:event.pointerId,start:point(event),scroll:{x:scroll.scrollLeft,y:scroll.scrollTop},pan,
      add:event.ctrlKey||event.metaKey||event.shiftKey};
    if (pan) {event.preventDefault();scroll.setPointerCapture(event.pointerId);}
  }
  function moveGesture(event:PointerEvent<HTMLDivElement>) {
    const start = gesture.current;
    if (!start || start.id!==event.pointerId) return;
    const at = point(event), dx = at.x-start.start.x, dy = at.y-start.start.y;
    if (!moved.current && Math.hypot(dx,dy)<5) return;
    moved.current = true;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
    if (start.pan) event.currentTarget.scrollTo(start.scroll.x-dx,start.scroll.y-dy);
    else setBox({start:start.start,end:at});
  }
  function endGesture(event:PointerEvent<HTMLDivElement>,cancel=false) {
    const start = gesture.current;
    gesture.current = null;setBox(undefined);
    if (!start || !moved.current || start.pan || cancel) return;
    const rect = root.current!.getBoundingClientRect(), at = point(event);
    const x0 = rect.left+Math.min(start.start.x,at.x), x1 = rect.left+Math.max(start.start.x,at.x);
    const y0 = rect.top+Math.min(start.start.y,at.y), y1 = rect.top+Math.max(start.start.y,at.y);
    const cells = [...(grid.current?.querySelectorAll<HTMLElement>('[data-cell]') ?? [])].flatMap(element=>{
      const box = element.getBoundingClientRect();
      const hit = navigation.selection==='full' ? box.left>=x0 && box.right<=x1 && box.top>=y0 && box.bottom<=y1 :
        box.right>=x0 && box.left<=x1 && box.bottom>=y0 && box.top<=y1;
      const [routeId,columnId] = element.dataset.cell!.split(':');
      return hit ? [{routeId,columnId}] : [];
    });
    select(cells.flatMap(visibleMembers),cells,{ctrlKey:start.add,metaKey:false,shiftKey:false});
  }
  const imageCard = (image:MatrixImage,target?:MatrixCell) => <button type="button" className="m-matrix-image"
    key={image.objectId} data-object-id={image.objectId} aria-label={image.title || t("图片")} aria-pressed={selection.selected.includes(image.objectId)} title={image.title}
    draggable onDragStart={event=>{
      const multiple = !target && selected.some(item=>item.objectId===image.objectId);
      drag.current = {images:multiple?selected.filter(item=>unassigned.some(other=>other.objectId===item.objectId)):[image]};
      const refs=selected.some(item=>item.objectId===image.objectId)?selected:[image];
      dragRefs(event.dataTransfer,projectId,refs.map(props.reference));
      event.dataTransfer.setData('application/x-morpho-matrix-image',image.objectId);event.dataTransfer.effectAllowed='copyMove';
    }} onDragEnd={()=>{drag.current=null;}}
    onClick={event=>{event.stopPropagation();select([image],target?[target]:[],event,true);}}
    onDoubleClick={()=>props.onPreview([image])}>
    <MatrixThumb image={image} projectId={projectId} nonce={props.mediaNonce}/>
    {image.attributes?.starred && <span className="m-matrix-star" aria-label={t("已星标")}>★</span>}
  </button>;
  function axisHeader(axis:MatrixAxis,item:{id:string;name:string},vertical:boolean) {
    const cells = (axis==='route' ? columns : routes).map(other=>axis==='route' ?
      {routeId:item.id,columnId:other.id}:{routeId:other.id,columnId:item.id});
    const pinned = axis==='route' && item.id===config?.pinned;
    return <header key={item.id} className={'m-matrix-heading '+(vertical?'m-matrix-rowhead':'m-matrix-colhead')+(pinned?' is-pinned':'')}
      draggable onDragStart={event=>{drag.current={axis,id:item.id};event.dataTransfer.setData('application/x-morpho-matrix-axis',item.id);event.dataTransfer.effectAllowed='move';}}
      onDragEnd={()=>{drag.current=null;}}
      onDragOver={event=>{if (drag.current && 'axis' in drag.current && drag.current.axis===axis) event.preventDefault();}}
      onDrop={event=>{
        const move = drag.current;
        if (!move || !('axis' in move) || move.axis!==axis || move.id===item.id) return;
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const after = vertical ? event.clientY>rect.top+rect.height/2 : event.clientX>rect.left+rect.width/2;
        const items = config!.axes[axis];
        void command({type:'reorder',axis,id:move.id,before:after?(items[items.findIndex(i=>i.id===item.id)+1]?.id ?? null):item.id});
      }}>
      <button type="button" className="m-matrix-heading-label" title={item.name} onClick={event=>select(cells.flatMap(visibleMembers),cells,event,true)}>
        {pinned && '📌 '}{item.name}</button>
      <button type="button" aria-label={t("编辑{0} {1}", t(axis==='route'?'路线':'列'), (item.name))} onClick={()=>setEdit({axis,id:item.id,name:item.name})}>⋯</button>
    </header>;
  }
  function renderCell(row:string,column:string) {
    const target = cell(row,column), key = matrixKey(target), shown = visibleMembers(target);
    const coverKey = matrixCoverKey(dimension,target), current = shown.find(image=>image.objectId===cycle[coverKey]) ??
      shown.find(image=>image.objectId===config?.covers[coverKey]) ?? shown[0];
    const index = current ? shown.indexOf(current) : -1, card = tasks.get(key);
    const label = routes.find(item=>item.id===target.routeId)?.name+' · '+columns.find(item=>item.id===target.columnId)?.name;
    const fillable = canFill(target), expanded = display.expanded || expandedCells.includes(coverKey);
    return <article key={key} className="m-matrix-cell" data-cell={key} data-selected={selection.cells.some(cell=>sameCell(cell,target))}
      data-empty={!members(target).length} data-pinned={display.transpose && target.routeId===config?.pinned} tabIndex={0} aria-label={label}
      onClick={event=>{if (!moved.current) select(current?[current]:[],[target],event,true);moved.current=false;}}
      onKeyDown={event=>{if (event.target===event.currentTarget && event.key==='Enter') select(current?[current]:[],[target],event,true);}}
      onDragOver={event=>{if (drag.current && 'images' in drag.current) event.preventDefault();}}
      onDrop={event=>{
        const item = drag.current;
        if (!item || !('images' in item)) return;
        event.preventDefault();drag.current=null;
        void command({type:'place',dimension,cell:target,images:item.images.map(({objectId,rowVersion})=>({objectId,rowVersion}))});
      }}>
      {expanded ? <div className="m-matrix-expanded">{shown.map(image=>imageCard(image,target))}</div> :
        current && imageCard(current,target)}
      {shown.length>1 && <div className="m-matrix-cell-tools">
        <button type="button" title={t("下一张")} aria-label={t("下一张 {0}", (label))}
          onClick={event=>{event.stopPropagation();setCycle(old=>({...old,[coverKey]:shown[(index+1)%shown.length].objectId}));}}>
          {index+1}/{shown.length}</button>
        {!display.expanded && <button type="button" aria-expanded={expanded} onClick={event=>{
          event.stopPropagation();setExpandedCells(old=>expanded?old.filter(key=>key!==coverKey):[...old,coverKey]);
        }}>{expanded?t("收起"):t("全部")}</button>}
      </div>}
      {!shown.length && members(target).length>0 && <small>{t("筛选隐藏")}</small>}
      {fillable && <button type="button" className="m-matrix-plus" aria-label={t("补图 {0}", (label))}
        onClick={event=>{event.stopPropagation();showFill([target],event.currentTarget);}}>{t("+ 补图")}</button>}
      {card && <button type="button" className="m-matrix-status" title={matrixTaskStatus(card, t)}
        onClick={event=>{event.stopPropagation();if (leaveFill()) setTask(card.id);}}>{matrixTaskStatus(card, t)}</button>}
    </article>;
  }
  const selectedCell = selection.cells.length===1 && validCell(selection.cells[0]) ? selection.cells[0] : undefined;
  const taskCard = cards.find(card=>card.id===task);
  const taskTarget = taskCard?.plan.matrix;
  const taskRoute = routes.find(item=>item.id===taskTarget?.routeId);
  const taskColumn = taskTarget && config?.axes[taskTarget.dimension].find(item=>item.id===taskTarget.columnId);
  const visibleCount = unassigned.length + [...(membership?.cells.values() ?? [])]
    .reduce((sum,images)=>sum+images.filter(image=>visibility.has(image.objectId)).length,0);

  return <section ref={root} className={'m-matrix'+(!active?' is-background':'')} inert={!active} tabIndex={-1}
    aria-label={t("方案矩阵")} onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) space.current=false;}}
    onKeyUp={event=>{
      if (event.code!=='Space' || !space.current) return;
      space.current=false;
      event.preventDefault();
      if (one && !moved.current) props.onPreview([one]);
    }}
    onKeyDown={event=>{
      if (!interactive || event.defaultPrevented || event.nativeEvent.isComposing ||
          (event.key!=='Escape' && isEditableTarget(event.target))) return;
      const chord = keyChord(event.nativeEvent);
      if (chord==='Ctrl+Z' || chord==='Ctrl+Shift+Z' || chord==='Ctrl+Y') {
        event.preventDefault();
        root.current?.focus({preventScroll:true});
        props.onHistory(chord==='Ctrl+Z' ? 'undo' : 'redo');
        return;
      }
      const control = (event.target as Element).closest('button,summary');
      if (event.code==='Space' && (!control || control.classList.contains('m-matrix-image'))) {
        if (!space.current) moved.current=false;
        space.current=true;event.preventDefault();
      }
      if (one && chord==='I') {event.preventDefault();props.onDetails(one);}
      if (matchesShortcut(event.nativeEvent,'fit',shortcuts)) {event.preventDefault();fit();}
      if (matchesShortcut(event.nativeEvent,'resetZoom',shortcuts)) {event.preventDefault();zoomTo(1);}
      if (event.key==='Escape' && (fill || task || edit || unplaced || props.onCloseDetails || selected.length || selection.cells.length)) {
        event.preventDefault();
        if (fill) leaveFill();else if (task) setTask(null);else if (edit) setEdit(undefined);
        else if (props.onCloseDetails) props.onCloseDetails();
        else if (unplaced) setUnplaced(false);else select([],[]);
        root.current?.focus();
      }
    }}>
    <div className="m-matrix-scroll" ref={scroller} onScroll={event=>{
      if (!active || !loaded) return;
      const {scrollLeft:x,scrollTop:y} = event.currentTarget;
      const saved = stateRef.current.displays[dimension].viewport;
      if (x!==saved.x || y!==saved.y) displayPatch({viewport:{x,y,zoom:saved.zoom}});
    }} onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={endGesture}
      onPointerCancel={event=>endGesture(event,true)} onContextMenu={event=>{if (navigation.rightDrag) event.preventDefault();}}>
      {!loaded ? <p className="m-matrix-empty">{t("正在加载矩阵…")}</p> : !visibleCount ?
        <p className="m-matrix-empty">{t("暂无方案图片")}</p> :
        <div className="m-matrix-grid" ref={grid} style={{
          gridTemplateColumns:`${rowHeading}px repeat(${Math.max(horizontal.length,1)}, ${cellWidth}px)`,
          gridTemplateRows:`${heading}px repeat(${Math.max(vertical.length,1)}, minmax(${cellHeight}px,auto))`,
          '--matrix-heading':heading+'px','--matrix-rowhead':rowHeading+'px','--matrix-cell-height':cellHeight+'px'
        } as React.CSSProperties}>
          <header className="m-matrix-corner">
            <button type="button" onClick={()=>setEdit({axis:'route',name:''})}>{t("+ 路线")}</button>
            <button type="button" onClick={()=>setEdit({axis:dimension,name:''})}>+ {t(dimensionLabel[dimension])}</button>
          </header>
          {horizontal.map(item=>axisHeader(display.transpose?'route':dimension,item,false))}
          {!horizontal.length && <span />}
          {vertical.map(item=><div className="m-matrix-row" key={item.id} data-pinned={!display.transpose && item.id===config?.pinned}>
            {axisHeader(display.transpose?dimension:'route',item,true)}
            {horizontal.length ? horizontal.map(column=>renderCell(item.id,column.id)) : <span />}
          </div>)}
        </div>}
    </div>
    {box && <div className="m-matrix-box" style={{left:Math.min(box.start.x,box.end.x),top:Math.min(box.start.y,box.end.y),
      width:Math.abs(box.end.x-box.start.x),height:Math.abs(box.end.y-box.start.y)}}/>}
    <div className="m-matrix-tools">
      {Object.entries(dimensionLabel).map(([key,label])=><button key={key} type="button" aria-pressed={key===dimension}
        onClick={()=>{if (!leaveFill()) return;setEdit(undefined);setTask(null);patch(old=>({...old,dimension:key as typeof dimension}));}}>{t(label)}</button>)}
      {!!unassigned.length && <button type="button" aria-expanded={unplaced} onClick={()=>setUnplaced(!unplaced)}>{t("待归位 (")}{unassigned.length})</button>}
      <button type="button" disabled={selected.length<2} onClick={()=>props.onCompare(selected)}>{t("对比")}</button>
      {gaps.length>0 && <button type="button" onClick={()=>showFill(gaps)}>{t("补图 (")}{gaps.length} {' '}{t("格)")}</button>}
      {cards.length>0 && <button type="button" onClick={()=>{if (leaveFill()) setTask(task?'':cards[0].id);}}>{t("补图结果")}</button>}
      <button type="button" onClick={fit}>{t("适应画面")}</button>
      <button type="button" aria-label={t("缩小矩阵")} onClick={()=>zoomTo(zoom/1.2)}>−</button>
      <output aria-label={t("矩阵缩放")}>{Math.round(zoom*100)}%</output>
      <button type="button" aria-label={t("放大矩阵")} onClick={()=>zoomTo(zoom*1.2)}>+</button>
      <details><summary>{t("显示")}</summary><div>{Object.entries(toggles).map(([key,label])=><label key={key}>
        <input type="checkbox" checked={display[key as keyof typeof toggles]}
          onChange={event=>displayPatch({[key]:event.target.checked})}/>{t(label)}</label>)}</div></details>
    </div>
    {!!selected.length && <div className="m-matrix-actions" aria-label={t("矩阵选中图片")}>
      {one && <>
        <button type="button" aria-pressed={!!one.attributes?.starred} onClick={()=>props.onToggle(one,'starred')}>{t("星标")}</button>
        <button type="button" aria-pressed={!!one.attributes?.benchmark} onClick={()=>props.onToggle(one,'benchmark')}>{t("视觉基准")}</button>
        <button type="button" onClick={()=>props.onLocate(one)}>{one.instanceId?t("画布定位"):one.batchId?t("打开样品盘"):one.visibility==='hidden'?t("查看隐藏摆放"):t("定位资料")}</button>
        <button type="button" onClick={()=>props.onEdit(one)}>{t("编辑")}</button>
        <button type="button" onClick={()=>props.onDetails(one)}>{t("详情 (I)")}</button>
        {one.batchId && <button type="button" onClick={()=>props.onPlaceCandidate(one)}>{t("放上画布")}</button>}
        {selectedCell && members(selectedCell).some(image=>image.objectId===one.objectId) &&
          <button type="button" onClick={()=>{
            setCycle(old=>({...old,[matrixCoverKey(dimension,selectedCell)]:one.objectId}));
            void command({type:'cover',dimension,cell:selectedCell,objectId:one.objectId});
          }}>{t("设为主显")}</button>}
      </>}
      {selectedCell && selected.some(image=>!members(selectedCell).some(member=>member.objectId===image.objectId)) &&
        <button type="button" onClick={()=>void command({type:'place',dimension,cell:selectedCell,
          images:selected.map(({objectId,rowVersion})=>({objectId,rowVersion}))})}>{t("归位所选")}</button>}
      <button type="button" onClick={()=>props.onAsk(selected)}>{t("问 AI")}</button>
      <button type="button" onClick={()=>props.onJoinDelivery(selected)}>{t("加入交付区")}</button>
      <button type="button" onClick={()=>props.onExport(selected)}>{t("导出")}</button>
      <button type="button" onClick={()=>void command({type:'participation',include:false,objectIds:selected.map(image=>image.objectId)})
        .then(result=>{if (result) select([],[]);})}>{t("移出矩阵")}</button>
    </div>}
    {unplaced && !!unassigned.length && <aside className="m-matrix-panel m-matrix-unplaced" aria-label={t("待归位")}>
      <header><strong>{t("待归位 ·")}{' '} {t(dimensionLabel[dimension])}</strong><button type="button" onClick={()=>setUnplaced(false)}>{t("关闭")}</button></header>
      <button type="button" onClick={()=>setSelections(old=>({...old,[dimension]:{
        selected:sameSelection(selection.selected,unassigned.map(image=>image.objectId)),cells:selection.cells}}))}>{t("全选待归位图片")}</button>
      <div>{unassigned.map(image=>imageCard(image))}</div>
    </aside>}
    {edit && <form className="m-matrix-panel" aria-label={edit.id?t("编辑行列"):t("添加行列")} onSubmit={async event=>{
      event.preventDefault();
      const result = await command(edit.id?{type:'rename',axis:edit.axis,id:edit.id,name:edit.name}:{type:'add',axis:edit.axis,name:edit.name});
      if (result) setEdit(undefined);
    }}>
      <header><strong>{edit.axis==='route'?t("路线"):t(dimensionLabel[edit.axis])}</strong><button type="button" onClick={()=>setEdit(undefined)}>{t("关闭")}</button></header>
      <input autoFocus aria-label={t("行列名称")} value={edit.name} maxLength={200} required onChange={event=>setEdit({...edit,name:event.target.value})}/>
      <button type="submit">{edit.id?t("保存名称"):t("添加")}</button>
      {edit.id && <div>
        {edit.axis==='route' && <button type="button" onClick={()=>void command({type:'pin',routeId:config?.pinned===edit.id?null:edit.id!})
          .then(result=>{if (result) setEdit(undefined);})}>{config?.pinned===edit.id?t("取消固定路线"):t("固定为基准路线")}</button>}
        <button type="button" onClick={()=>void command({type:'remove',axis:edit.axis,id:edit.id!})
          .then(result=>{if (result) setEdit(undefined);})}>{t("移除")}{edit.axis==='route'?t("路线"):t("列")}</button>
      </div>}
    </form>}
    {fill && <MatrixFill key={JSON.stringify(fill.targets)} draft={props.draft} remember={props.remember} projectId={projectId} targets={fill.targets} images={data?.images ?? []}
      defaultsFrom={data?.images.filter(image=>!config?.excluded.includes(image.objectId)) ?? []}
      settings={props.settings} at={fill.at} close={()=>setFill(undefined)} workPoint={props.workPoint}
      onSettings={props.onSettings} onAccepted={props.message}/>}
    {task && taskCard && <aside className="m-matrix-panel" aria-label={t("矩阵补图结果")}>
      <header><strong>{t("补图结果")}</strong><button type="button" onClick={()=>setTask(null)}>{t("关闭")}</button></header>
      {cards.length>1 && <select aria-label={t("补图任务")} value={task} onChange={event=>setTask(event.target.value)}>
        {cards.map(card=><option key={card.id} value={card.id}>{card.plan.matrix!.route} · {card.plan.matrix!.column} · {matrixTaskStatus(card, t)}</option>)}
      </select>}
      <MatrixTask projectId={projectId} card={taskCard} missing={!taskRoute || !taskColumn}
        changed={taskRoute?.name!==taskTarget?.route || taskColumn?.name!==taskTarget?.column}
        workPoint={props.workPoint} onLocate={props.onLocateResult}/>
    </aside>}
    {error && <div className="m-matrix-error" role="alert">{error} <button type="button" onClick={()=>setError('')}>{t("关闭")}</button></div>}
    {props.children}
  </section>;
}
