import { dragRefs } from './ai-drag';
import { imageSelection } from '../../shared/image-capabilities';
import { useAppLocale, useText } from "./text";
import { useEffect, useRef, useState, type DragEvent, type PointerEvent } from 'react';
import type { AssetValue } from '../../shared/assets';
import type { CanvasPoint, CanvasProjection, ExplorationBatch, ExplorationCommand, Geometry, WorkspaceContentSummary } from '../../shared/projects';
import type { ImageCard } from '../../shared/images';
import type { ModelSettings } from '../../shared/model-config';
import { useImageParameters, ImageParams, requestImage, SlotActions } from './image-generation';
import { materialUrl, projectedMaterial, toExplicitAiRef, type ExplicitAiRef } from './canvas/placement';
import type { ImageViewerItem } from './image-viewer';
import { validateCompareSelection } from './image-viewer-coords';

export const explorationDrag = 'application/x-morpho-exploration';
export const traySize = {width:530,height:376};
export type Tray = {id:string;mode:'inline'|'float'; selected:string[]; touched:boolean; focus?:string; point?:CanvasPoint};
export type ExplorationActions = {
  open(id:string,mode?:Tray['mode'],focus?:string):void;
  change(tray:Tray):void;
  command(id:string,command:ExplorationCommand):Promise<boolean>;
  close(leave?:{batchId:string;at:CanvasPoint}):void;
  locate(instanceId:string):void;
  preview(items:ImageViewerItem[]):void;
  notify(message:string):void;
  edit(content:WorkspaceContentSummary):void;
  ask(refs:ExplicitAiRef[]):void;
  clean(id:string,preview:boolean):Promise<AssetValue['outcomes']>;
  settings():void;
};

export function readExplorationDrag(data:DataTransfer) {
  const raw = data.getData(explorationDrag);
  if (!raw) return;
  try {
    const payload=JSON.parse(raw) as {batchId:string;ids:string[]};
    if (typeof payload.batchId==='string' && Array.isArray(payload.ids) && payload.ids.every(id=>typeof id==='string')) return payload;
  } catch { /* External drags can contain arbitrary data. */ }
}

function dragCandidates(event:DragEvent, batchId:string, ids:string[]) {
  event.dataTransfer.setData(explorationDrag,JSON.stringify({batchId,ids}));
  event.dataTransfer.effectAllowed='copyMove';
}

function CleanExploration({id,clean}:{id:string;clean:ExplorationActions['clean']}) {
  const t = useText();
  const [rows,setRows] = useState<AssetValue['outcomes']>();
  const [result,setResult] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  async function run(preview:boolean) {
    setBusy(true);setError('');
    try {setRows(await clean(id,preview));setResult(!preview);}
    catch (err) {setError(err instanceof Error?err.message:String(err));}
    finally {setBusy(false);}
  }
  const eligible = rows?.filter(row=>!row.error).length ?? 0;
  return <div className="m-exploration-clean">
    {!rows && <button disabled={busy} onClick={()=>void run(true)}>{t("清理未上画布项")}</button>}
    {rows && <>
      <p role="status">{result ? t("已移入回收站 {0} 项", (eligible)) : t("可清理 {0} 项", (eligible))}</p>
      {rows.filter(row=>row.error).map((row,i)=><small key={i}>{row.name} · {row.error}</small>)}
      {!result && <button disabled={busy||!eligible} onClick={()=>void run(false)}>{t("移入回收站")}</button>}
      <button disabled={busy} onClick={()=>{setRows(undefined);setResult(false);}}>{t("关闭清理")}</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function ExplorationHistory({batches,contents,projectId,actions,matrixExcluded,onJoinMatrix}:{
  batches:ExplorationBatch[];contents:WorkspaceContentSummary[];projectId:string;actions:ExplorationActions;
  matrixExcluded?:string[];onJoinMatrix:(id:string)=>void;
}) {
  const t = useText();
  const locale = useAppLocale();
  const [query,setQuery] = useState('');
  const [picked,setPicked]=useState<string[]>([]);
  const [rename,setRename] = useState<{id:string;title:string}>();
  const map = new Map(contents.map(c=>[c.objectId,c]));
  const needle=query.trim().toLocaleLowerCase();
  const visible=batches.filter(b=>!needle || [b.title,...b.items.map(i=>map.get(i.objectId)?.title ?? '')]
    .some(title=>title.toLocaleLowerCase().includes(needle)));
  return <section className="m-exploration-history" aria-label={t("探索历史")}>
    <input aria-label={t("搜索探索历史")} placeholder={t("搜索批次或候选名称")} value={query} onChange={e=>setQuery(e.target.value)} />
    {!visible.length && <p className="m-muted">{needle?t("没有匹配的探索批次"):t("项目还没有探索批次。")}</p>}
    {visible.map(b=>{
      const thumb=b.items.map(i=>map.get(i.objectId)).find(c=>c?.kind==='image');
      const attachment=b.items.flatMap(i=>i.attachments)[0];
      const thumbnail=thumb ? projectedMaterial(thumb) : attachment ? {kind:'asset' as const,id:attachment.assetId} : null;
      const waiting=b.items.filter(i=>map.get(i.objectId)?.placedCount===0);
      const candidates=b.items.flatMap(item=>map.get(item.objectId)??[]);
      const chosen=candidates.filter(item=>picked.includes(item.objectId));
      return <article key={b.id} tabIndex={-1} className="m-exploration-history-row" data-resource-id={b.id}
        draggable={!!waiting.length} onDragStart={e=>dragCandidates(e,b.id,waiting.map(i=>i.objectId))}>
        {thumbnail && <img draggable={false} alt="" src={materialUrl(projectId,thumbnail,'thumb') ?? undefined} />}
        <div>
          <button className="m-exploration-history-title" onClick={()=>actions.open(b.id,'float')}>{b.title}</button>
          <small>{waiting.length} {' '}{t("项未放置 ·")}{' '} {b.updatedAt ? new Date(b.updatedAt).toLocaleString(locale) : t("时间未知")}</small>
          {b.sessionId&&!b.sourceAvailable && <small>{t("来源消息不可用")}</small>}
          <details>
            <summary>{t("更多")}</summary>
            {rename?.id===b.id ? <form onSubmit={e=>{
              e.preventDefault();
              void actions.command(b.id,{action:'rename',title:rename.title}).then(ok=>{if(ok)setRename(undefined);});
            }}>
              <input aria-label={t("批次名称")} value={rename.title} maxLength={80} required onChange={e=>setRename({id:b.id,title:e.target.value})} />
              <button type="submit">{t("保存")}</button><button type="button" onClick={()=>setRename(undefined)}>{t("取消")}</button>
            </form> : <button onClick={()=>setRename({id:b.id,title:b.title})}>{t("重命名")}</button>}
            <CleanExploration id={b.id} clean={actions.clean} />
            {!!chosen.length&&<button onClick={()=>actions.ask(chosen.map(toExplicitAiRef))}>{t("问 AI")} ({chosen.length})</button>}
            {candidates.map(item=><label key={item.objectId} draggable onDragStart={event=>{
              event.stopPropagation();
              const items=picked.includes(item.objectId)?chosen:[item];
              dragCandidates(event,b.id,items.map(c=>c.objectId));
              dragRefs(event.dataTransfer,projectId,items.map(toExplicitAiRef));
            }}>
              <input type="checkbox" checked={picked.includes(item.objectId)} onChange={event=>setPicked(event.target.checked?
                [...picked,item.objectId]:picked.filter(id=>id!==item.objectId))}/>{item.title}
            </label>)}
            {b.items.flatMap(item=>{
              const image = map.get(item.objectId);
              return item.promotedAt===null && image?.kind==='image' && matrixExcluded?.includes(item.objectId) ?
                [<div key={item.objectId}>{image.title} <button onClick={()=>onJoinMatrix(item.objectId)}>{t("加入矩阵")}</button></div>] : [];
            })}
          </details>
        </div>
      </article>;
    })}
  </section>;
}

function GeneratePreview({batch,item,projectId,settings,at,openSettings}:{
  batch:ExplorationBatch;item:WorkspaceContentSummary;projectId:string;settings:ModelSettings|null;at:CanvasPoint;
  openSettings():void;
}) {
  const t = useText();
  const [parameters,setParameters] = useImageParameters(settings);
  const [prompt,setPrompt] = useState('根据该方向绘制一张概念预览。');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const { ready: available } = imageSelection(settings, parameters);
  return <form className="m-exploration-generate" onSubmit={async e=>{
    e.preventDefault();setBusy(true);setError('');
    try {
      await requestImage({type:'direct',projectId,operationId:crypto.randomUUID(),prompt,parameters:{...parameters,count:1},
        direction:{batchId:batch.id,objectId:item.objectId,revisionId:item.headRevisionId},workPoint:at});
    } catch (err) {setError(err instanceof Error ? err.message : String(err));}
    finally {setBusy(false);}
  }}>
    <textarea aria-label={t("方向预览指令")} value={prompt} onChange={e=>setPrompt(e.target.value)} maxLength={4000} />
    <ImageParams settings={settings} value={parameters} change={setParameters} fixedCount />
    {!available && <button type="button" onClick={openSettings}>{t("配置图像模型")}</button>}
    <button type="submit" disabled={busy||!available||!prompt.trim()}>{t("生成一张预览")}</button>
    {error && <p role="alert">{error}</p>}
  </form>;
}

export function ExplorationTray({state,batch,siblings,projection,cards,projectId,settings,actions,geometry,dropPoint,frame,nonce}:{
  state:Tray;batch:ExplorationBatch;siblings:ExplorationBatch[];projection:CanvasProjection;cards:ImageCard[];
  projectId:string;settings:ModelSettings|null;actions:ExplorationActions;geometry:Geometry;dropPoint:CanvasPoint;
  frame:HTMLElement|null;nonce:number;
}) {
  const t = useText();
  const [details,setDetails] = useState<string>();
  const [working,setWorking] = useState(false);
  const grid=useRef<HTMLDivElement>(null);
  const focus=state.focus;
  useEffect(()=>{
    if (focus) grid.current?.querySelector(`[data-object-id="${CSS.escape(focus)}"]`)?.scrollIntoView({block:'nearest'});
  },[focus]);
  const drag = useRef<{x:number;y:number;offsetX:number;offsetY:number}|null>(null);
  const {selected} = state;
  const contents = new Map(projection.contents.map(c=>[c.objectId,c]));
  const active = batch.items.flatMap(i=>{const content=contents.get(i.objectId);return content?[{...i,content}]:[];});
  const activeById = new Map(active.map(item=>[item.objectId,item.content]));
  const selectedContents = selected.flatMap(id=>{const item=activeById.get(id);return item?[item]:[];});
  const selectedImageCount = selectedContents.filter(c=>c.kind==='image').length;
  const compareState = validateCompareSelection(selectedContents.length,selectedImageCount);
  const showCompare = selectedContents.length>=2 && selectedImageCount>0;
  const cardsById = new Map(cards.map(c=>[c.id,c]));
  const candidateItem = (content:WorkspaceContentSummary):ImageViewerItem => ({
    key:`explore:${batch.id}:${content.objectId}`,
    title:content.title||'图片',
    source:projectedMaterial(content),
    objectId:content.objectId,
    revisionId:content.headRevisionId,
    batchId:batch.items.some(i=>i.objectId===content.objectId)?batch.id:undefined
  });
  const preview = (content:WorkspaceContentSummary) => {
    if (content.kind==='topic') {setDetails(details===content.objectId?undefined:content.objectId);return;}
    actions.preview([candidateItem(content)]);
  };
  const choose = (id:string, extend:boolean) => actions.change({...state,focus:id,touched:true,
    selected:extend ? (selected.includes(id) ? selected.filter(s=>s!==id) : [...selected,id]) : [id]});
  function move(e:PointerEvent<HTMLElement>) {
    const start=drag.current, rect=frame?.getBoundingClientRect();
    if (!start || !rect || Math.hypot(e.clientX-start.x,e.clientY-start.y)<4) return;
    actions.change({...state,mode:'float',point:{
      x:Math.max(6,Math.min(rect.width-Math.min(traySize.width,rect.width-24)-6,e.clientX-rect.left-start.offsetX)),
      y:Math.max(6,Math.min(rect.height-Math.min(traySize.height,rect.height-26)-6,e.clientY-rect.top-start.offsetY))
    }});
  }
  const float = state.mode==='float';
  const dismiss = (target:HTMLElement) => {
    actions.close();
    target.closest<HTMLElement>('.m-canvas-host')?.focus({preventScroll:true});
  };
  return <section className={`m-exploration-tray nodrag nopan nowheel ${float?'is-floating':''}`}
    aria-label={t("探索样品盘")} data-testid="exploration-tray" data-mode={state.mode} tabIndex={0}
    style={float?{left:state.point?.x??16,top:state.point?.y??18}:{left:geometry.x,top:geometry.y,width:geometry.width,height:geometry.height}}
    onKeyDown={e=>{
      if (e.nativeEvent.isComposing || e.defaultPrevented) return;
      if (e.key==='Escape') {
        e.stopPropagation();e.preventDefault();
        if (e.repeat) return;
        const menu = (e.target as HTMLElement).closest<HTMLDetailsElement>('details[open]');
        if (menu) {menu.open=false;menu.querySelector('summary')?.focus();}
        else if (details) {setDetails(undefined);e.currentTarget.focus({preventScroll:true});}
        else dismiss(e.currentTarget);
        return;
      }
      if ((e.target as HTMLElement).closest('input,textarea,select')) return;
      if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='a') {
        e.preventDefault();e.stopPropagation();actions.change({...state,touched:true,selected:active.map(i=>i.objectId)});
      }
      if (e.code==='Space' && !(e.target as HTMLElement).closest('button,summary')) {
        const target=contents.get(state.focus ?? selected[0]);
        if (target) {e.preventDefault();e.stopPropagation();preview(target);}
      }
    }}>
    <header onPointerDown={e=>{
      if (e.button!==0 || (e.target as HTMLElement).closest('button,select,details')) return;
      const rect=e.currentTarget.getBoundingClientRect();
      drag.current={x:e.clientX,y:e.clientY,offsetX:e.clientX-rect.left,offsetY:e.clientY-rect.top};
      e.currentTarget.setPointerCapture(e.pointerId);
    }} onPointerMove={e=>{if(float)move(e);}} onPointerUp={e=>{if(!float)move(e);}} onLostPointerCapture={()=>{drag.current=null;}}>
      {siblings.length>1 ? <select aria-label={t("切换探索批次")} value={batch.id} onChange={e=>actions.open(e.target.value,state.mode)}>
        {siblings.map(b=><option value={b.id} key={b.id}>{b.title}</option>)}
      </select> : <strong title={batch.title}>{batch.title}</strong>}
      <button onClick={e=>dismiss(e.currentTarget)} aria-label={t("收起样品盘")}>{t("收起")}</button>
    </header>
    <div className="m-exploration-controls">
      <button disabled={working||!selectedContents.length} onClick={async()=>{
        setWorking(true);
        try {
          await actions.command(batch.id,{action:'place',at:float?dropPoint:{x:geometry.x,y:geometry.y},
            items:selectedContents.map(c=>({objectId:c.objectId,rowVersion:c.rowVersion}))});
        } finally {setWorking(false);}
      }}>{t("放上画布")}</button>
      <button disabled={!selectedContents.length} onClick={()=>actions.ask(selectedContents.map(toExplicitAiRef))}>{t("问 AI")}</button>
      {showCompare&&<button type="button" disabled={!compareState.ok && compareState.kind==='mixed'} title={compareState.ok?undefined:compareState.message}
        onClick={()=>{if(compareState.ok)actions.preview(selectedContents.map(candidateItem));else actions.notify(compareState.message);}}>{t("对比")}</button>}
      <details className="m-exploration-more"><summary>{t("更多")}</summary><CleanExploration id={batch.id} clean={actions.clean}/></details>
    </div>
    <div ref={grid} className="m-exploration-grid" data-testid="exploration-candidates">
      {active.map(({content,...item})=>{
        const source=projectedMaterial(content), node=projection.nodes.find(n=>n.objectId===item.objectId&&!n.hidden)
          ?? projection.nodes.find(n=>n.objectId===item.objectId);
        const linked=batch.images.filter(link=>link.directionId===item.objectId);
        const generated=linked.flatMap(link=>cardsById.get(link.operationId)?.slots.flatMap(slot=>slot.attempts
          .flatMap(a=>a.saved&&a.objectId&&contents.has(a.objectId)?[contents.get(a.objectId)!]:[])) ?? []);
        const latest=generated.at(-1);
        return <article key={item.objectId} data-object-id={item.objectId} className={selected.includes(item.objectId)?'is-selected':''}
          data-focused={state.focus===item.objectId||undefined}
          draggable onDragStart={e=>{
            const items=selected.includes(item.objectId)?selectedContents:[content];
            dragCandidates(e,batch.id,items.map(c=>c.objectId));
            dragRefs(e.dataTransfer,projectId,items.map(toExplicitAiRef));
          }}
          onDragOver={e=>{if(e.dataTransfer.types.includes(explorationDrag)){e.preventDefault();e.stopPropagation();}}}
          onDrop={e=>{
            const moved=readExplorationDrag(e.dataTransfer);
            if (!moved) return;
            e.preventDefault();e.stopPropagation();
            if (moved.batchId===batch.id && moved.ids[0] && moved.ids[0]!==item.objectId) {
              actions.change({...state,touched:true});
              void actions.command(batch.id,{action:'reorder',objectId:moved.ids[0],before:item.objectId});
            }
          }}>
          <button className="m-exploration-candidate" aria-pressed={selected.includes(item.objectId)}
            onClick={e=>choose(item.objectId,e.shiftKey||e.ctrlKey||e.metaKey)}
            onDoubleClick={()=>preview(content)}
            onKeyDown={e=>{if(e.code==='Space'){e.preventDefault();e.stopPropagation();preview(content);}}}>
            {content.kind==='image' && source && <img draggable={false} alt="" src={materialUrl(projectId,source,'thumb',1,nonce) ?? undefined} />}
            <strong>{content.title}</strong>
            {(content.attributes?.starred || content.attributes?.benchmark) && <div className="m-exploration-item-actions">
              {content.attributes?.starred && <span className="m-badge">{t("星标")}</span>}
              {content.attributes?.benchmark && <span className="m-badge">{t("视觉基准")}</span>}
            </div>}
            {content.kind==='topic' && <span>{content.text.split('\n\n')[0]}</span>}
          </button>
          {item.attachments.length>0 && <div className="m-exploration-attachments">{item.attachments.map(attachment=>{
            const ref=contents.get(attachment.objectId);
            const reference:ExplicitAiRef={...attachment,key:item.originalRevisionId+':'+attachment.assetId,
              kind:'image',isFixedRevision:true,previewRevisionId:item.originalRevisionId};
            return <div key={attachment.assetId}><button draggable={!!ref} onDragStart={event=>{
              event.stopPropagation();event.dataTransfer.effectAllowed='copy';
              if(ref)dragRefs(event.dataTransfer,projectId,[reference]);
            }} title={attachment.purpose} aria-label={attachment.title}
              onClick={()=>actions.preview([{
                key:`explore-att:${attachment.revisionId}:${attachment.assetId}`,
                title:attachment.title,
                source:{kind:'asset',id:attachment.assetId},
                objectId:ref?.objectId,
                revisionId:attachment.revisionId,
                fixed:true,
                readOnly:!ref
              }])}>
              <img draggable={false} alt="" src={materialUrl(projectId,{kind:'asset',id:attachment.assetId},'thumb') ?? undefined}/></button>
              {ref && details===item.objectId && <button onClick={()=>actions.ask([reference])}>{t("带入参考图")}</button>}
            </div>;
          })}</div>}
          {latest && <button className="m-exploration-direction-preview" onClick={()=>preview(latest)}>
            <img draggable={false} alt={t("已生成的方向预览")} src={materialUrl(projectId,projectedMaterial(latest),'thumb',1,nonce) ?? undefined} /></button>}
          <div className="m-exploration-item-actions">
            {node && <button onClick={()=>actions.locate(node.instanceId)}>{node.hidden?t("已隐藏 · 查看"):t("已在画布 · 定位")}</button>}
            {!node && item.promotedAt!==null && <small>{t("曾放置 · 可补放")}</small>}
            <button onClick={()=>preview(content)}>{content.kind==='topic'?t("详情"):t("预览")}</button>
            {content.kind==='image' && <button onClick={()=>actions.edit(content)}>{t("编辑")}</button>}
          </div>
          {details===item.objectId && <>
            <p className="m-exploration-detail">{content.text}</p>
            <details><summary>{t("生成方向预览")}</summary>
              <GeneratePreview batch={batch} item={content} projectId={projectId} settings={settings} at={dropPoint} openSettings={actions.settings} />
            </details>
          </>}
        </article>;
      })}
      {batch.images.flatMap(link=>{
        const card=cardsById.get(link.operationId);
        return (card?.slots??[]).filter(s=>s.cancelled||!s.attempts.at(-1)?.saved || s.attempts.some(a=>!a.saved&&a.remote!=='failed'))
          .map(s=><article key={s.id} className="m-exploration-slot">
            {link.directionId && <small>{t("方向预览 ·")}{' '} {contents.get(link.directionId)?.title}</small>}
            <SlotActions projectId={projectId} card={card!} slot={s} getWorkPoint={()=>dropPoint} compact />
          </article>);
      })}
      {!active.length && !batch.images.length && <p>{t("此批次没有可用候选。")}</p>}
    </div>
  </section>;
}
