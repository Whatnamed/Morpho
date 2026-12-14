import { dragRefs } from './ai-drag';
import { ImageSources } from './canvas/ImageSources';
import { useAppLocale, useText } from "./text";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ExportItems } from './delivery-export';
import type { AssetRequest, AssetResult, ProjectFile, Source, TrashEntry } from '../../shared/assets';
import type { CanvasNodeProjection, ExplicitAiRef, ProjectValue, WorkspaceContentSummary } from '../../shared/projects';
import { materialUrl, projectedMaterial, toExplicitAiRef } from './canvas/placement';
import { ResourceFilesPanel, type ResourceRequest } from './resource-files';
import { originalDocument, type DocumentTarget } from './document-reader';
import type { ImageViewerItem } from './image-viewer';
import { validateCompareSelection } from './image-viewer-coords';
export { materialKind } from './resource-files';

export type ResourceLocation = {tab:'files'|'contents'|'hidden'|'trash'|'exploration'; focus?:string};
interface Props {
  resourceVersion:number;
  batches:{id:string;items:{objectId:string}[]}[];
  hiddenNodes:CanvasNodeProjection[];
  onRestore:(nodes:CanvasNodeProjection[],locate:boolean)=>Promise<void>;
  onLocateObject:(id:string)=>void;
  open:boolean;
  location:ResourceLocation;
  onLocation:(location:ResourceLocation)=>void;
  projectId:string;
  directories:string[];
  files:ProjectFile[];
  imports:AssetResult[];
  contents:WorkspaceContentSummary[];
  exploration:ReactNode;
  mediaNonce:number;
  busy:boolean;
  error:string;
  notice:string;
  onRefreshFiles:()=>Promise<void>;
  onImportFiles:()=>Promise<void>;
  onPlaceFiles:(files:ProjectFile[])=>Promise<void>;
  onPlaceContents:(contents:WorkspaceContentSummary[])=>Promise<void>;
  onCopyContent:(content:WorkspaceContentSummary)=>Promise<void>;
  onRenameContent:(content:WorkspaceContentSummary,title:string)=>Promise<boolean>;
  onAskAi:(refs:ExplicitAiRef[])=>void;
  onReadDocument:(target:DocumentTarget)=>void;
  onPreviewImages:(items:ImageViewerItem[])=>void;
  onExport:ExportItems;
  onEditImage:(item:WorkspaceContentSummary,resetCrop?:boolean)=>void;
  matrixExcluded?:string[];
  onMatrix:(objectId:string,include?:boolean)=>void;
  onClose:()=>void;
}

const kinds={image:'图片',document:'文档',topic:'主题卡',link:'链接',deliverable:'交付物'};
const origins={import:'导入',ai:'AI 生成',manual:'手动创建',unknown:'未知'};
const placements={placed:'已上画布',removed:'已移出',unplaced:'从未摆放'};
const placementOf=(item:WorkspaceContentSummary)=>item.placedCount>0?'placed':item.previouslyPlaced?'removed':'unplaced';
type ContentDialog={type:'rename';item:WorkspaceContentSummary}|{type:'trash';items:WorkspaceContentSummary[]}|{type:'restore'|'purge';entry:TrashEntry}|{type:'empty'};
function toggle<T>(previous:Set<T>,id:T) {const next=new Set(previous);if(next.has(id))next.delete(id);else next.add(id);return next;}

export function ResourcesPanel(props:Props) {
  const t = useText();
  const locale = useAppLocale();
  const {open,projectId,files,imports,contents,busy,error,onRefreshFiles,onImportFiles,
    onPlaceFiles,onPlaceContents,onCopyContent,onAskAi,onReadDocument,onPreviewImages,onClose}=props;
  const { tab,focus }=props.location;
  const setTab=(tab:ResourceLocation['tab'])=>props.onLocation({tab});
  const root=useRef<HTMLElement>(null), visitedFiles=useRef(false);
  if (open && tab==='files') visitedFiles.current=true;
  const [query,setQuery]=useState('');
  const [kind,setKind]=useState('');
  const [origin,setOrigin]=useState('');
  const [placement,setPlacement]=useState('');
  const [sort,setSort]=useState('time');
  const [grid,setGrid]=useState(false);
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [hiddenQuery,setHiddenQuery]=useState('');
  const [hidden,setHidden]=useState<Set<string>>(new Set());
  const [listing,setListing]=useState<{entries:TrashEntry[];issue?:string}>();
  const trash=listing?.entries??[];
  const [restored,setRestored]=useState<string>();
  const focused=useRef<ResourceLocation|null>(null);
  const {location,resourceVersion}=props;
  useEffect(()=>{
    if(!open||tab!=='trash'){setListing(undefined);return;}
    let live=true;
    setListing(undefined);
    void window.morpho.asset({type:'listTrash',projectId}).then(result=>{
      if(live)setListing(result.ok?{entries:result.value.trash??[],issue:result.value.notice}:{entries:[],issue:result.error});
    }).catch(error=>{if(live)setListing({entries:[],issue:String(error)});});
    return ()=>{live=false;};
  },[projectId,open,tab,location,resourceVersion]);

  useEffect(()=>{
    if(!restored)return;
    const content=contents.find(item=>item.objectId===restored);
    if(!content)return;
    const hidden=props.hiddenNodes.find(n=>n.objectId===restored);
    const batch=content.explorationOnly&&props.batches.find(b=>b.items.some(item=>item.objectId===restored));
    setRestored(undefined);
    if(open&&tab==='trash')props.onLocation(batch?{tab:'exploration',focus:batch.id}:
      hidden&&!content.visibleCount?{tab:'hidden',focus:hidden.instanceId}:{tab:'contents',focus:restored});
  },[restored,contents,props,open,tab]);
  const [feedback,setFeedback]=useState('');
  const [actionBusy,setActionBusy]=useState(false);
  const [details,setDetails]=useState<NonNullable<ProjectValue['details']>|null>(null);
  const [dialog,setDialog]=useState<ContentDialog|null>(null);
  const [name,setName]=useState('');
  const [destination,setDestination]=useState<string>();
  const exportContent = (items: WorkspaceContentSummary[]) => props.onExport(items.map(item => ({
    kind: 'object', objectId: item.objectId, revisionId: item.headRevisionId, current: true
  })), items.some(item => item.kind === 'deliverable'));

  async function action(request:ResourceRequest) {
    setActionBusy(true);
    setFeedback('');
    try {
      const response=await window.morpho.asset({...request,projectId} as AssetRequest);
      if (!response.ok) {
        setFeedback(response.error);
        return false;
      }
      const outcomes=response.value.outcomes?.map(item=>item.name+(item.error?'：'+item.error:'：完成'));
      setFeedback([response.value.notice,...(outcomes??[])].filter(Boolean).join('；'));
      if (!response.value.cancelled && ['mkdir','rename','move','restoreTrash','dismissMissing','trashFiles','purgeTrash','adopt','relink','chooseRelink'].includes(request.type)) await onRefreshFiles();
      return !response.value.cancelled && !response.value.outcomes?.some(item=>item.error);
    } catch (err) {setFeedback(String(err));return false;}
    finally {setActionBusy(false);}
  }

  useEffect(()=>{
    if (!open || !focus) {focused.current=null;return;}
    if(focused.current===location||tab==='trash'&&!listing)return;
    const frame=requestAnimationFrame(()=>{
      const row=root.current?.querySelector<HTMLElement>(`[data-resource-id="${CSS.escape(focus)}"]`);
      if(row)focused.current=location;
      row?.scrollIntoView({block:'nearest'});row?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[open,tab,focus,location,listing,files,contents,props.hiddenNodes,props.directories]);

  const needle=query.trim().toLowerCase();
  const rows=contents.filter(item=>!item.explorationOnly).filter(item=>(item.visibleCount??item.placedCount)>0||item.placedCount===0).filter(item=>focus===item.objectId||
    (!kind||item.kind===kind)&&(!origin||(item.origin??'unknown')===origin)&&(!placement||placementOf(item)===placement)&&
    (!needle||[item.title,item.text,item.url].some(value=>value?.toLowerCase().includes(needle))))
    .sort((a,b)=>(sort==='time'?(b.modifiedAt??0)-(a.modifiedAt??0):0)||a.title.localeCompare(b.title)||a.objectId.localeCompare(b.objectId));
  const rowById=new Map(rows.map(item=>[item.objectId,item]));
  const picked=[...selected].flatMap(id=>{const item=rowById.get(id);return item?[item]:[];});
  const pickedImageCount=picked.filter(item=>item.kind==='image').length;
  const contentCompare=validateCompareSelection(picked.length,pickedImageCount);
  const showContentCompare=picked.length>=2&&pickedImageCount>0;
  const contentViewerItem=(item:WorkspaceContentSummary,media:Source|null=projectedMaterial(item)):ImageViewerItem=>({
    key:'content:'+item.objectId+':'+item.headRevisionId,
    title:item.title||'图片',
    source:media,
    objectId:item.objectId,
    revisionId:item.headRevisionId
  });
  const hiddenRows=props.hiddenNodes.filter(node=>node.instanceId===focus||node.content.title.toLowerCase().includes(hiddenQuery.trim().toLowerCase()));
  const pickedHidden=hiddenRows.filter(node=>hidden.has(node.instanceId));
  function begin(next:ContentDialog) {
    setFeedback('');setName(next.type==='rename'?next.item.title:'');setDestination(undefined);setDialog(next);
  }
  async function submit() {
    if(!dialog)return;
    if(dialog.type==='trash'){
      setActionBusy(true);
      const outcomes:string[]=[],done=new Set<string>();
      for(const item of dialog.items){
        try {
          const response=await window.morpho.asset({type:'trashObject',projectId,objectId:item.objectId,expectedRowVersion:item.rowVersion});
          if(response.ok)done.add(item.objectId);
          outcomes.push(item.title+' · '+(response.ok?t('已移入回收站'):response.error));
        } catch(error){ outcomes.push(item.title+' · '+String(error)); }
      }
      setActionBusy(false);setFeedback(outcomes.join('；'));
      setSelected(old=>new Set([...old].filter(id=>!done.has(id))));
      setDialog(null);return;
    }
    const ok=dialog.type==='rename'?await props.onRenameContent(dialog.item,name):
      dialog.type==='restore'?await action({type:'restoreTrash',id:dialog.entry.id,...(name?{name}:{}),parent:destination}):
      await action({type:'purgeTrash',confirmed:true,...(dialog.type==='purge'?{ids:[dialog.entry.id]}:{})});
    if(ok){
      setDialog(null);
      if(dialog.type==='restore'){
        const {entry}=dialog;
        if(entry.kind==='object')setRestored(entry.id);
        else {
          const original=(entry.original??'').split('/');
          const leaf=original.pop();
          const path=[destination??original.join('/'),name||leaf].filter(Boolean).join('/');
          props.onLocation({tab:'files',focus:(entry.kind==='folder'?'folder:':'path:')+path});
        }
      }
    }
    else if(dialog.type==='rename')setFeedback('名称未保存，请核对项目状态和最新版本。');
  }
  function preview(item:WorkspaceContentSummary,media:Source|null) {
    if(item.kind==='deliverable')void window.morpho.selectionAction({action:'preview',projectId,objectId:item.objectId,revisionId:item.headRevisionId}).catch(err=>setFeedback(String(err)));
    else if(item.kind==='document'&&media&&media.kind!=='frozen')onReadDocument({source:media,name:item.primaryFile?.name,
      identity:{fileId:item.primaryFile?.id,revisionId:item.headRevisionId}});
    else if(item.kind==='image')onPreviewImages([contentViewerItem(item,media)]);
  }
  async function showDetails(item:WorkspaceContentSummary) {
    try {
      const response=await window.morpho.project({type:'details',projectId,objectId:item.objectId,revisionId:item.headRevisionId,current:true});
      if(response.ok&&response.value.details)setDetails(response.value.details);
      else if(!response.ok)setFeedback(response.error.message);
    } catch(err){setFeedback(String(err));}
  }
  const dialogLabel=dialog&&({rename:'重命名内容',trash:'移入回收站',restore:'还原回收项',purge:'永久删除',empty:'清空回收站'})[dialog.type];
  const disabled=busy||actionBusy;
  const matrixActions = (id:string) => props.matrixExcluded && (props.matrixExcluded.includes(id) ?
    <button onClick={()=>props.onMatrix(id,true)}>{t("加入矩阵")}</button> : <>
      <button onClick={()=>props.onMatrix(id)}>{t("在矩阵定位")}</button>
      <button onClick={()=>props.onMatrix(id,false)}>{t("移出矩阵")}</button>
    </>);
  return <aside hidden={!open} ref={root} className="m-side-panel m-resources-panel" aria-label={t("项目资料")} data-testid="resources-panel">
    <div className="m-panel-header"><strong>{t("资源")}</strong><button onClick={onClose}>{t("收起")}</button></div>
    <div className="m-tabs" role="tablist">
      <button role="tab" aria-selected={tab==='contents'} onClick={()=>setTab('contents')}>{t("内容 (")}{rows.length})</button>
      <button role="tab" aria-selected={tab==='files'} onClick={()=>setTab('files')}>{t("文件 (")}{files.length})</button>
      <button role="tab" aria-selected={tab==='hidden'} onClick={()=>setTab('hidden')}>{t("隐藏 (")}{props.hiddenNodes.length})</button>
      <button role="tab" aria-selected={tab==='exploration'} onClick={()=>setTab('exploration')}>{t("探索")}</button>
    </div>
    <div className="m-panel-body">
      {error&&<p role="alert">{error}</p>}{feedback&&<p role="status">{feedback}</p>}
      {tab==='files'&&props.notice&&<p className="m-muted">{props.notice}</p>}
      {tab==='exploration'&&props.exploration}
      {visitedFiles.current&&<div hidden={tab!=='files'}>
        {imports.length>0&&<ul className="m-compact-list" aria-label={t("导入结果")}>{imports.map((r,i)=><li key={i}>{r.ok?t("导入成功：")+(r.value.file?.path??r.value.asset?.path):t("导入失败：")+r.error}</li>)}</ul>}
        <ResourceFilesPanel projectId={projectId} files={files} directories={props.directories} contents={contents} busy={disabled} feedback={feedback} focus={tab==='files'?focus:undefined}
          onAction={action} onRefresh={onRefreshFiles} onImport={onImportFiles} onPlace={onPlaceFiles} onAskAi={onAskAi}
          onReadDocument={onReadDocument} onPreviewImages={onPreviewImages} onNotice={setFeedback} onExport={props.onExport}/>
      </div>}
      {tab==='contents'&&<>
        <div className="actions">
          <input aria-label={t("搜索内容")} placeholder={t("搜索名称或正文")} value={query} onChange={e=>setQuery(e.target.value)}/>
          <select aria-label={t("内容类型")} value={kind} onChange={e=>setKind(e.target.value)}><option value="">{t("全部类型")}</option>{Object.entries(kinds).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}</select>
          <select aria-label={t("内容来源")} value={origin} onChange={e=>setOrigin(e.target.value)}><option value="">{t("全部来源")}</option>{Object.entries(origins).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}</select>
          <select aria-label={t("画布状态")} value={placement} onChange={e=>setPlacement(e.target.value)}><option value="">{t("全部状态")}</option>{Object.entries(placements).map(([key,label])=><option key={key} value={key}>{t(label)}</option>)}</select>
          <select aria-label={t("内容排序")} value={sort} onChange={e=>setSort(e.target.value)}><option value="time">{t("最近修改")}</option><option value="name">{t("名称")}</option></select>
          <button aria-pressed={grid} onClick={()=>setGrid(value=>!value)}>{grid?t("切换列表"):t("切换网格")}</button>
          {(query||kind||origin||placement)&&<button onClick={()=>{setQuery('');setKind('');setOrigin('');setPlacement('');}}>{t("清除筛选")}</button>}
        </div>
        {picked.length>0&&<div className="actions">
          {showContentCompare&&<button type="button" disabled={disabled||(!contentCompare.ok&&contentCompare.kind==='mixed')} title={contentCompare.ok?undefined:contentCompare.message}
            onClick={()=>{if(contentCompare.ok)onPreviewImages(picked.map(item=>contentViewerItem(item)));else setFeedback(contentCompare.message);}}>{t("对比")}</button>}
          <button disabled={disabled} onClick={()=>void onPlaceContents(picked)}>{t("放置所选 (")}{picked.length})</button>
          <button disabled={disabled} onClick={()=>onAskAi(picked.map(toExplicitAiRef))}>{t("问 AI")} ({picked.length})</button>
          <button disabled={disabled} onClick={()=>begin({type:'trash',items:picked})}>{t("回收所选")}</button>
          <button disabled={disabled} onClick={()=>exportContent(picked)}>{t("导出所选")}</button>
          <button onClick={()=>setSelected(new Set())}>{t("取消选择")}</button>
        </div>}
        <ul className={'m-resource-list'+(grid?' m-resource-grid':'')} aria-label={t("项目内容列表")} data-testid="workspace-contents-list">
          {rows.length===0&&<li className="m-muted">{t("没有匹配的内容。")}</li>}
          {rows.map(item=>{
            const media=projectedMaterial(item);
            const thumb=materialUrl(projectId,media,'thumb',1,props.mediaNonce);
            return <li key={item.objectId} data-testid="workspace-object" data-object-id={item.objectId} data-resource-id={item.objectId} tabIndex={focus===item.objectId?0:undefined} draggable
            onDragStart={e=>{
              const items=selected.has(item.objectId)?picked:[item];
              e.dataTransfer.effectAllowed='copy';
              dragRefs(e.dataTransfer,projectId,items.map(toExplicitAiRef));
              e.dataTransfer.setData('application/x-morpho-object',items.map(row=>row.objectId).join(','));
            }}>
            <div className="m-resource-meta">
              <input type="checkbox" aria-label={t("选择 ")+item.title} checked={selected.has(item.objectId)} onChange={()=>setSelected(value=>toggle(value,item.objectId))}/>
              <span className="m-badge">{t(kinds[item.kind])}</span><strong>{item.title||t("未命名")}</strong>
              {item.attributes?.starred&&<span className="m-badge">{t("星标")}</span>}
              {item.attributes?.benchmark&&<span className="m-badge">{t("视觉基准")}</span>}
              <span>{t(placements[placementOf(item)])}</span>
            </div>
            {grid&&item.kind==='image'&&thumb&&<img draggable={false} className="m-resource-thumbnail" loading="lazy" alt="" src={thumb}/>}
            {item.text&&<p className="m-content-snippet">{item.text}</p>}
            <div className="actions">
              {item.placedCount>0&&<button onClick={()=>props.onLocateObject(item.objectId)}>{t("定位摆放")}</button>}
              <button disabled={disabled} onClick={()=>void onPlaceContents([item])}>{item.placedCount?t("放置独立副本"):t("重新放上画布")}</button>
              <button disabled={disabled} onClick={()=>void onCopyContent(item)}>{t("独立复制")}</button>
              <button onClick={()=>onAskAi([toExplicitAiRef(item)])}>{t("问 AI")}</button>
              {item.kind==='image' && matrixActions(item.objectId)}
              {(item.kind==='deliverable'||media)&&<button onClick={()=>preview(item,media)}>{item.kind==='document'?t("阅读"):t("预览")}</button>}
              {item.kind==='image' && media && <button onClick={()=>props.onEditImage(item)}>{t("编辑图像")}</button>}
              {item.excerpt&&<button onClick={()=>onReadDocument(originalDocument(item.excerpt!))}>{t("查看原文")}</button>}
              {item.kind==='link'&&item.url&&<button onClick={()=>void window.morpho.openExternal(item.url!).catch(err=>setFeedback(String(err)))}>{t("打开链接")}</button>}
              <details><summary>{t("内容操作")}</summary><div className="actions">
                <button disabled={disabled} onClick={()=>begin({type:'rename',item})}>{t("重命名")}</button>
                <button onClick={()=>void showDetails(item)}>{t("详情")}</button>
                <button disabled={disabled} onClick={()=>exportContent([item])}>{t("导出内容")}</button>
                <button disabled={disabled} onClick={()=>begin({type:'trash',items:[item]})}>{t("移入回收站")}</button>
              </div></details>
            </div>
          </li>;})}
        </ul>
      </>}
      {tab==='hidden'&&<>
        <input aria-label={t("搜索隐藏内容")} placeholder={t("搜索隐藏内容")} value={hiddenQuery} onChange={e=>setHiddenQuery(e.target.value)}/>
        {pickedHidden.length>0&&<button disabled={disabled} onClick={()=>void props.onRestore(pickedHidden,false).then(()=>setHidden(new Set()))}>{t("原位恢复所选 (")}{pickedHidden.length})</button>}
        <ul className="m-resource-list">{hiddenRows.map(node=><li key={node.instanceId} data-resource-id={node.instanceId} tabIndex={focus===node.instanceId?0:undefined}><label>
          <input type="checkbox" checked={hidden.has(node.instanceId)} onChange={()=>setHidden(value=>toggle(value,node.instanceId))}/>{node.content.title}</label>
          <div className="actions"><button disabled={disabled} onClick={()=>void props.onRestore([node],false)}>{t("原位恢复")}</button>
            <button disabled={disabled} onClick={()=>void props.onRestore([node],true)}>{t("恢复并定位")}</button>
            <button onClick={()=>onAskAi([toExplicitAiRef(node)])}>{t("问 AI")}</button>
            {node.kind==='image' && matrixActions(node.objectId)}
          </div></li>)}</ul>
      </>}
      {tab==='trash'&&<>
        <div className="m-panel-header"><strong>{t("项目回收站")}</strong><button disabled={disabled||!trash.length} onClick={()=>begin({type:'empty'})}>{t("清空回收站")}</button></div>
        {listing?.issue&&<p role="alert">{listing.issue}</p>}
        {!listing&&<p role="status">{t("正在读取回收站…")}</p>}
        {listing&&focus&&!listing.issue&&!trash.some(entry=>entry.id===focus)&&<p role="status">{t("回收项已还原或永久删除。")}</p>}
        {listing&&!listing.issue&&!focus&&!trash.length&&<p className="m-muted">{t("回收站为空。")}</p>}
        <ul className="m-resource-list" data-testid="resource-trash">{trash.map(entry=><li key={entry.id} data-resource-id={entry.id} tabIndex={focus===entry.id?0:undefined}>
          <strong>{entry.name}</strong><span>{entry.objectKind?t(kinds[entry.objectKind]):entry.kind==='folder'?t("文件夹"):t("文件")} · {new Date(entry.deletedAt).toLocaleString(locale)}</span>
          {entry.original&&<small>{entry.original}</small>}{entry.missing&&<span>{t("字节缺失")}</span>}{entry.issue&&<p role="alert">{entry.issue}</p>}
          <div className="actions"><button disabled={disabled||entry.missing||!!entry.issue} onClick={()=>begin({type:'restore',entry})}>{t("还原")}</button>
            <button disabled={disabled} onClick={()=>begin({type:'purge',entry})}>{t("永久删除")}</button></div>
        </li>)}</ul>
      </>}
    </div>
    <div className="actions m-resource-footer">
      <button aria-pressed={tab==='trash'} onClick={()=>setTab('trash')}>{t("回收站")}</button>
      <button onClick={()=>void action({type:'resourceShell',target:{kind:'folder',path:''},action:'directory'})}>{t("打开项目目录")}</button>
    </div>
    {dialog&&<dialog aria-label={dialogLabel??undefined} ref={element=>{if(element&&!element.open)element.showModal();}} onCancel={()=>setDialog(null)}>
      <form onSubmit={e=>{e.preventDefault();void submit();}}>
        <strong>{dialogLabel}</strong>
        {dialog.type==='trash'&&<p>{t("将以下 {0} 项内容及其全部摆放移入回收站，保留原文件。",dialog.items.length)} {dialog.items.map(item=>item.title).join('、')}</p>}
        {'item' in dialog&&<p>{dialog.item.title}</p>}{'entry' in dialog&&<p>{dialog.entry.name}</p>}
        {dialog.type==='rename'&&<label>{t("名称")}{' '} <input required value={name} onChange={e=>setName(e.target.value)}/></label>}
        {dialog.type==='restore'&&dialog.entry.kind!=='object'&&<>
          <p>{t("位置冲突时，请选择新目录或填写新名称。")}</p>
          <label>{t("新名称")}{' '} <input value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>{t("目标文件夹")}{' '} <select value={destination??':original'} onChange={e=>setDestination(e.target.value===':original'?undefined:e.target.value)}>
            <option value=":original">{t("原位置")}</option><option value="">{t("项目根目录")}</option>{props.directories.map(dir=><option key={dir}>{dir}</option>)}
          </select></label>
        </>}
        {(dialog.type==='empty'||dialog.type==='purge')&&<p>{dialog.type==='empty'?t("永久清理回收站中的 ")+trash.length+t(" 项。受保护的项目将保留。"):t("永久清理所选项目。此操作无法还原。")}</p>}
        {feedback&&<p role="status">{feedback}</p>}
        <div className="actions"><button disabled={disabled} type="submit">{t("确认")}{dialogLabel}</button><button type="button" onClick={()=>setDialog(null)}>{t("取消")}</button></div>
      </form>
    </dialog>}
    {details&&<dialog aria-label={t("内容详情")} ref={element=>{if(element&&!element.open)element.showModal();}} onCancel={()=>setDetails(null)}>
      <h3>{details.revision.content.title}</h3><p>{t(kinds[details.kind])} {' '}{t("· 修订")}{' '} {details.revision.id}</p>
      {details.revision.excerpt&&<button onClick={()=>{onReadDocument(originalDocument(details.revision.excerpt!));setDetails(null);}}>{t("查看原文")}</button>}
      {details.revision.content.text&&<p>{details.revision.content.text}</p>}
      <ImageSources key={details.revision.id} projectId={projectId} data={details}/>
      {details.revision.content.imageEdit?.transform.crop && !details.fixed && contents.some(item=>item.headRevisionId===details.revision.id) && <button onClick={()=>{
        const item=contents.find(content=>content.headRevisionId===details.revision.id);
        if(item) {setDetails(null); props.onEditImage(item,true);}
      }}>{t("重置裁剪")}</button>}
      {details.upstream.length>0&&<p>{t("来源")}{' '} {details.upstream.map(item=>item.title).join('、')}</p>}
      {details.bytes!==null&&<p>{details.bytes} bytes</p>}
      <button onClick={()=>setDetails(null)}>{t("关闭详情")}</button>
    </dialog>}
  </aside>;
}
