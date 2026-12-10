import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AssetRequest, AssetResult, AssetValue, ProjectFile, Source, TrashEntry } from '../../shared/assets';
import type { CanvasNodeProjection, ExplicitAiRef, ProjectValue, WorkspaceContentSummary } from '../../shared/projects';
import { materialUrl, projectedMaterial, toExplicitAiRef } from './canvas/placement';
import { ResourceFilesPanel, type ResourceRequest } from './resource-files';
import { originalDocument, type DocumentTarget } from './document-reader';
export { materialKind } from './resource-files';

export type ResourceLocation = {tab:'files'|'contents'|'hidden'|'trash'|'exploration'; focus?:string; preview?:Source};
interface Props {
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
  onSaveFailure:(message:string)=>void;
  onReadDocument:(target:DocumentTarget)=>void;
  onEditImage:(item:WorkspaceContentSummary,resetCrop?:boolean)=>void;
  onClose:()=>void;
}

const kinds={image:'图片',document:'文档',topic:'主题卡',link:'链接',deliverable:'交付物'};
const origins={import:'导入',ai:'AI 生成',manual:'手动创建',unknown:'未知'};
const placements={placed:'已上画布',removed:'已移出',unplaced:'从未摆放'};
const placementOf=(item:WorkspaceContentSummary)=>item.placedCount>0?'placed':item.previouslyPlaced?'removed':'unplaced';
type ContentDialog={type:'rename'|'trash';item:WorkspaceContentSummary}|{type:'restore'|'purge';entry:TrashEntry}|{type:'empty'};
function toggle<T>(previous:Set<T>,id:T) {const next=new Set(previous);if(next.has(id))next.delete(id);else next.add(id);return next;}

export function ResourcesPanel(props:Props) {
  const {open,projectId,files,imports,contents,busy,error,onRefreshFiles,onImportFiles,
    onPlaceFiles,onPlaceContents,onCopyContent,onAskAi,onSaveFailure,onReadDocument,onClose}=props;
  const { tab,focus,preview:previewSource }=props.location;
  const setTab=(tab:ResourceLocation['tab'])=>props.onLocation({tab});
  const root=useRef<HTMLElement>(null), visitedFiles=useRef(false);
  if (open && tab==='files') visitedFiles.current=true;
  const [source,setSource]=useState<Source>();
  const [result,setResult]=useState<AssetValue>();
  const [readerBusy,setReaderBusy]=useState(false);
  const [readerError,setReaderError]=useState('');
  const [revision,setRevision]=useState(0);
  const readSequence=useRef(0);
  const [query,setQuery]=useState('');
  const [kind,setKind]=useState('');
  const [origin,setOrigin]=useState('');
  const [placement,setPlacement]=useState('');
  const [sort,setSort]=useState('time');
  const [grid,setGrid]=useState(false);
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [hiddenQuery,setHiddenQuery]=useState('');
  const [hidden,setHidden]=useState<Set<string>>(new Set());
  const [trash,setTrash]=useState<TrashEntry[]>([]);
  const [feedback,setFeedback]=useState('');
  const [actionBusy,setActionBusy]=useState(false);
  const [details,setDetails]=useState<NonNullable<ProjectValue['details']>|null>(null);
  const [dialog,setDialog]=useState<ContentDialog|null>(null);
  const [name,setName]=useState('');
  const [destination,setDestination]=useState<string>();

  async function action(request:ResourceRequest) {
    setActionBusy(true);
    setFeedback('');
    try {
      const response=await window.morpho.asset({...request,projectId} as AssetRequest);
      if (!response.ok) {
        if(response.saveFailed)onSaveFailure(response.error);
        setFeedback(response.error);
        return false;
      }
      if (response.value.trash) setTrash(response.value.trash);
      const outcomes=response.value.outcomes?.map(item=>item.name+(item.error?'：'+item.error:'：完成'));
      setFeedback([response.value.notice,...(outcomes??[])].filter(Boolean).join('；'));
      if (!response.value.cancelled && ['mkdir','rename','move','restoreTrash','trashFiles','purgeTrash','adopt','relink','chooseRelink'].includes(request.type)) await onRefreshFiles();
      return !response.value.cancelled && !response.value.outcomes?.some(item=>item.error);
    } catch (err) {setFeedback(String(err));return false;}
    finally {setActionBusy(false);}
  }

  async function readAsset(request:AssetRequest) {
    const seq=++readSequence.current;
    setReaderBusy(true);
    setReaderError('');
    try {
      const response=await window.morpho.asset(request);
      if(seq!==readSequence.current)return;
      if(!response.ok) {
        if(response.saveFailed)onSaveFailure(response.error);
        throw new Error(response.error);
      }
      setResult(response.value);
      if(request.type==='read')setRevision(value=>Math.max(value+1,Date.now()));
      if(response.value.source)setSource(response.value.source);
      return response.value;
    } catch(err) {
      if(seq===readSequence.current){setReaderError(String(err));setResult(undefined);}
    } finally {if(seq===readSequence.current)setReaderBusy(false);}
  }
  function openReader(value:Source,document?:DocumentTarget) {
    if(document){onReadDocument(document);return;}
    setSource(value);setResult(undefined);
    void readAsset({type:'read',projectId,source:value,start:1,count:1});
  }
  function closeReader() {
    readSequence.current++;setSource(undefined);setResult(undefined);setReaderBusy(false);
  }

  useEffect(()=>{
    if (!open || !focus) return;
    const frame=requestAnimationFrame(()=>{
      const row=root.current?.querySelector<HTMLElement>(`[data-resource-id="${CSS.escape(focus)}"]`);
      row?.scrollIntoView({block:'nearest'});row?.focus({preventScroll:true});
    });
    return ()=>cancelAnimationFrame(frame);
  },[open,tab,focus,props.location]);
  useEffect(()=>{
    if (previewSource) openReader(previewSource);
    else if (focus) closeReader();
    // Navigation changes the preview once. Ordinary refreshes keep its current state.
  },[props.location]);

  const mediaUrl=(variant:'original'|'thumb')=>materialUrl(projectId,source??null,variant,1,Math.max(revision,props.mediaNonce))??undefined;
  const needle=query.trim().toLowerCase();
  const rows=contents.filter(item=>(item.visibleCount??item.placedCount)>0||item.placedCount===0).filter(item=>focus===item.objectId||
    (!kind||item.kind===kind)&&(!origin||(item.origin??'unknown')===origin)&&(!placement||placementOf(item)===placement)&&
    (!needle||[item.title,item.text,item.url].some(value=>value?.toLowerCase().includes(needle))))
    .sort((a,b)=>(sort==='time'?(b.modifiedAt??0)-(a.modifiedAt??0):0)||a.title.localeCompare(b.title)||a.objectId.localeCompare(b.objectId));
  const picked=rows.filter(item=>selected.has(item.objectId));
  const hiddenRows=props.hiddenNodes.filter(node=>node.instanceId===focus||node.content.title.toLowerCase().includes(hiddenQuery.trim().toLowerCase()));
  const pickedHidden=hiddenRows.filter(node=>hidden.has(node.instanceId));
  function begin(next:ContentDialog) {
    setFeedback('');setName(next.type==='rename'?next.item.title:'');setDestination(undefined);setDialog(next);
  }
  async function submit() {
    if(!dialog)return;
    const ok=dialog.type==='rename'?await props.onRenameContent(dialog.item,name):
      dialog.type==='trash'?await action({type:'trashObject',objectId:dialog.item.objectId,expectedRowVersion:dialog.item.rowVersion}):
      dialog.type==='restore'?await action({type:'restoreTrash',id:dialog.entry.id,...(name?{name}:{}),parent:destination}):
      await action({type:'purgeTrash',confirmed:true,...(dialog.type==='purge'?{ids:[dialog.entry.id]}:{})});
    if(ok)setDialog(null);
    else if(dialog.type==='rename')setFeedback('名称未保存，请核对项目状态和最新版本。');
  }
  function preview(item:WorkspaceContentSummary,media:Source|null) {
    if(item.kind==='deliverable')void window.morpho.selectionAction({action:'preview',projectId,objectId:item.objectId,revisionId:item.headRevisionId}).catch(err=>setFeedback(String(err)));
    else if(item.kind==='document'&&media&&media.kind!=='frozen')onReadDocument({source:media,name:item.primaryFile?.name,
      identity:{fileId:item.primaryFile?.id,revisionId:item.headRevisionId}});
    else if(media)openReader(media);
  }
  async function showDetails(item:WorkspaceContentSummary) {
    try {
      const response=await window.morpho.project({type:'details',projectId,objectId:item.objectId,revisionId:item.headRevisionId});
      if(response.ok&&response.value.details)setDetails(response.value.details);
      else if(!response.ok)setFeedback(response.error.message);
    } catch(err){setFeedback(String(err));}
  }
  const dialogLabel=dialog&&({rename:'重命名内容',trash:'移入回收站',restore:'还原回收项',purge:'永久删除',empty:'清空回收站'})[dialog.type];
  const disabled=busy||actionBusy;
  return <aside hidden={!open} ref={root} className="m-side-panel m-resources-panel" aria-label="项目资料" data-testid="resources-panel"
    onKeyDown={event=>{if(event.key==='Escape'&&source&&!(event.target as HTMLElement).closest('dialog')){event.preventDefault();closeReader();}}}>
    <div className="m-panel-header"><strong>资源</strong><button onClick={onClose}>收起</button></div>
    <div className="m-tabs" role="tablist">
      <button role="tab" aria-selected={tab==='contents'} onClick={()=>setTab('contents')}>内容 ({contents.length})</button>
      <button role="tab" aria-selected={tab==='files'} onClick={()=>setTab('files')}>文件 ({files.length})</button>
      <button role="tab" aria-selected={tab==='hidden'} onClick={()=>setTab('hidden')}>隐藏 ({props.hiddenNodes.length})</button>
      <button role="tab" aria-selected={tab==='exploration'} onClick={()=>setTab('exploration')}>探索</button>
    </div>
    <div className="m-panel-body">
      {error&&<p role="alert">{error}</p>}{feedback&&<p role="status">{feedback}</p>}
      {tab==='files'&&props.notice&&<p className="m-muted">{props.notice}</p>}
      {tab==='exploration'&&props.exploration}
      {visitedFiles.current&&<div hidden={tab!=='files'}>
        {imports.length>0&&<ul className="m-compact-list" aria-label="导入结果">{imports.map((r,i)=><li key={i}>{r.ok?'导入成功：'+(r.value.file?.path??r.value.asset?.path):'导入失败：'+r.error}</li>)}</ul>}
        <ResourceFilesPanel projectId={projectId} files={files} directories={props.directories} contents={contents} busy={disabled} feedback={feedback} focus={tab==='files'?focus:undefined}
          onAction={action} onRefresh={onRefreshFiles} onImport={onImportFiles} onPlace={onPlaceFiles} onAskAi={onAskAi}
          onRead={openReader}/>
      </div>}
      {tab==='contents'&&<>
        <div className="actions">
          <input aria-label="搜索内容" placeholder="搜索名称或正文" value={query} onChange={e=>setQuery(e.target.value)}/>
          <select aria-label="内容类型" value={kind} onChange={e=>setKind(e.target.value)}><option value="">全部类型</option>{Object.entries(kinds).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
          <select aria-label="内容来源" value={origin} onChange={e=>setOrigin(e.target.value)}><option value="">全部来源</option>{Object.entries(origins).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
          <select aria-label="画布状态" value={placement} onChange={e=>setPlacement(e.target.value)}><option value="">全部状态</option>{Object.entries(placements).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
          <select aria-label="内容排序" value={sort} onChange={e=>setSort(e.target.value)}><option value="time">最近修改</option><option value="name">名称</option></select>
          <button aria-pressed={grid} onClick={()=>setGrid(value=>!value)}>{grid?'切换列表':'切换网格'}</button>
          {(query||kind||origin||placement)&&<button onClick={()=>{setQuery('');setKind('');setOrigin('');setPlacement('');}}>清除筛选</button>}
        </div>
        {picked.length>0&&<div className="actions"><button disabled={disabled} onClick={()=>void onPlaceContents(picked)}>放置所选 ({picked.length})</button><button onClick={()=>setSelected(new Set())}>取消选择</button></div>}
        <ul className={'m-resource-list'+(grid?' m-resource-grid':'')} aria-label="项目内容列表" data-testid="workspace-contents-list">
          {rows.length===0&&<li className="m-muted">没有匹配的内容。</li>}
          {rows.map(item=>{
            const media=projectedMaterial(item);
            const thumb=materialUrl(projectId,media,'thumb',1,props.mediaNonce);
            return <li key={item.objectId} data-testid="workspace-object" data-object-id={item.objectId} data-resource-id={item.objectId} tabIndex={focus===item.objectId?0:undefined} draggable
            onDragStart={e=>{e.dataTransfer.effectAllowed='copy';e.dataTransfer.setData('application/x-morpho-object',(selected.has(item.objectId)?picked:[item]).map(row=>row.objectId).join(','));}}>
            <div className="m-resource-meta">
              <input type="checkbox" aria-label={'选择 '+item.title} checked={selected.has(item.objectId)} onChange={()=>setSelected(value=>toggle(value,item.objectId))}/>
              <span className="m-badge">{kinds[item.kind]}</span><strong>{item.title||'未命名'}</strong><span>{placements[placementOf(item)]}</span>
            </div>
            {grid&&item.kind==='image'&&thumb&&<img className="m-resource-thumbnail" loading="lazy" alt="" src={thumb}/>}
            {item.text&&<p className="m-content-snippet">{item.text}</p>}
            <div className="actions">
              {item.placedCount>0&&<button onClick={()=>props.onLocateObject(item.objectId)}>定位摆放</button>}
              <button disabled={disabled} onClick={()=>void onPlaceContents([item])}>{item.placedCount?'放置独立副本':'重新放上画布'}</button>
              <button disabled={disabled} onClick={()=>void onCopyContent(item)}>独立复制</button>
              {item.kind!=='deliverable'&&<button onClick={()=>onAskAi([toExplicitAiRef(item)])}>问 AI</button>}
              {(item.kind==='deliverable'||media)&&<button onClick={()=>preview(item,media)}>{item.kind==='document'?'阅读':'预览'}</button>}
              {item.kind==='image' && media && <button onClick={()=>props.onEditImage(item)}>编辑图像</button>}
              {item.excerpt&&<button onClick={()=>onReadDocument(originalDocument(item.excerpt!))}>查看原文</button>}
              {item.kind==='link'&&item.url&&<button onClick={()=>void window.morpho.openExternal(item.url!).catch(err=>setFeedback(String(err)))}>打开链接</button>}
              <details><summary>内容操作</summary><div className="actions">
                <button disabled={disabled} onClick={()=>begin({type:'rename',item})}>重命名</button>
                <button onClick={()=>void showDetails(item)}>详情</button>
                <button disabled={disabled} onClick={()=>begin({type:'trash',item})}>移入回收站</button>
              </div></details>
            </div>
          </li>;})}
        </ul>
      </>}
      {tab==='hidden'&&<>
        <input aria-label="搜索隐藏内容" placeholder="搜索隐藏内容" value={hiddenQuery} onChange={e=>setHiddenQuery(e.target.value)}/>
        {pickedHidden.length>0&&<button disabled={disabled} onClick={()=>void props.onRestore(pickedHidden,false).then(()=>setHidden(new Set()))}>原位恢复所选 ({pickedHidden.length})</button>}
        <ul className="m-resource-list">{hiddenRows.map(node=><li key={node.instanceId} data-resource-id={node.instanceId} tabIndex={focus===node.instanceId?0:undefined}><label>
          <input type="checkbox" checked={hidden.has(node.instanceId)} onChange={()=>setHidden(value=>toggle(value,node.instanceId))}/>{node.content.title}</label>
          <div className="actions"><button disabled={disabled} onClick={()=>void props.onRestore([node],false)}>原位恢复</button>
            <button disabled={disabled} onClick={()=>void props.onRestore([node],true)}>恢复并定位</button>
            {node.kind!=='deliverable'&&<button onClick={()=>onAskAi([toExplicitAiRef(node)])}>问 AI</button>}
          </div></li>)}</ul>
      </>}
      {tab==='trash'&&<>
        <div className="m-panel-header"><strong>项目回收站</strong><button disabled={disabled||!trash.length} onClick={()=>begin({type:'empty'})}>清空回收站</button></div>
        {!trash.length&&<p className="m-muted">回收站为空。</p>}
        <ul className="m-resource-list" data-testid="resource-trash">{trash.map(entry=><li key={entry.id}>
          <strong>{entry.name}</strong><span>{entry.objectKind?kinds[entry.objectKind]:entry.kind==='folder'?'文件夹':'文件'} · {new Date(entry.deletedAt).toLocaleString()}</span>
          {entry.original&&<small>{entry.original}</small>}{entry.missing&&<span>字节缺失</span>}{entry.issue&&<p role="alert">{entry.issue}</p>}
          <div className="actions"><button disabled={disabled||entry.missing||!!entry.issue} onClick={()=>begin({type:'restore',entry})}>还原</button>
            <button disabled={disabled} onClick={()=>begin({type:'purge',entry})}>永久删除</button></div>
        </li>)}</ul>
      </>}
          {source && (
            <div className="m-reader-box" data-testid="basic-reader">
              <div className="m-panel-header">
                <strong>资料查看</strong>
                <button type="button" className="m-btn-sm" onClick={() => { closeReader(); }}>关闭查看</button>
              </div>
              {readerError && <p role="alert">{readerError}</p>}
              <div className="actions">
                <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'freeze', projectId, source })}>冻结输入</button>
                <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'persist', projectId, source, reason: 'history' }).then(v => { if (v?.asset) setSource({ kind: 'asset', id: v.asset.id }); })}>固化历史版本</button>
                <button type="button" className="m-btn-sm" disabled={readerBusy || source.kind !== 'frozen'} onClick={() => void readAsset({ type: 'release', projectId, source }).then(() => setSource(undefined))}>释放冻结</button>
              </div>
              {result?.metadata?.mime.startsWith('image/') && (
                <div className="m-reader-media">
                  <img key={`thumb-${revision}`} alt="资料缩略图" src={mediaUrl('thumb')} width={180} />
                  <img key={`original-${revision}`} alt="资料原图" src={mediaUrl('original')} style={{ maxWidth: '100%' }} />
                </div>
              )}
            </div>
          )}
    </div>
    <div className="actions m-resource-footer">
      <button aria-pressed={tab==='trash'} onClick={()=>{setTab('trash');void action({type:'listTrash'});}}>回收站</button>
      <button onClick={()=>void action({type:'resourceShell',target:{kind:'folder',path:''},action:'directory'})}>打开项目目录</button>
    </div>
    {dialog&&<dialog aria-label={dialogLabel??undefined} ref={element=>{if(element&&!element.open)element.showModal();}} onCancel={()=>setDialog(null)}>
      <form onSubmit={e=>{e.preventDefault();void submit();}}>
        <strong>{dialogLabel}</strong>
        {'item' in dialog&&<p>{dialog.item.title}</p>}{'entry' in dialog&&<p>{dialog.entry.name}</p>}
        {dialog.type==='rename'&&<label>名称 <input required value={name} onChange={e=>setName(e.target.value)}/></label>}
        {dialog.type==='restore'&&dialog.entry.kind!=='object'&&<>
          <p>位置冲突时，请选择新目录或填写新名称。</p>
          <label>新名称 <input value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>目标文件夹 <select value={destination??':original'} onChange={e=>setDestination(e.target.value===':original'?undefined:e.target.value)}>
            <option value=":original">原位置</option><option value="">项目根目录</option>{props.directories.map(dir=><option key={dir}>{dir}</option>)}
          </select></label>
        </>}
        {(dialog.type==='empty'||dialog.type==='purge')&&<p>{dialog.type==='empty'?'永久清理回收站中的 '+trash.length+' 项。受保护的项目将保留。':'永久清理所选项目。此操作无法还原。'}</p>}
        {feedback&&<p role="status">{feedback}</p>}
        <div className="actions"><button disabled={disabled} type="submit">确认{dialogLabel}</button><button type="button" onClick={()=>setDialog(null)}>取消</button></div>
      </form>
    </dialog>}
    {details&&<dialog aria-label="内容详情" ref={element=>{if(element&&!element.open)element.showModal();}} onCancel={()=>setDetails(null)}>
      <h3>{details.revision.content.title}</h3><p>{kinds[details.kind]} · 修订 {details.revision.id}</p>
      {details.revision.excerpt&&<button onClick={()=>{onReadDocument(originalDocument(details.revision.excerpt!));setDetails(null);}}>查看原文</button>}
      {details.revision.content.text&&<p>{details.revision.content.text}</p>}
      {details.revision.content.imageEdit?.extracted && (() => {
        const { x, y, width, height } = details.revision.content.imageEdit.extracted;
        return <p>局部来源区域 · ({x}, {y}) · {width} × {height} px</p>;
      })()}
      {details.revision.content.imageEdit?.transform.crop && <button onClick={()=>{
        const item=contents.find(content=>content.objectId===details.revision.objectId);
        if(item) {setDetails(null); props.onEditImage(item,true);}
      }}>重置裁剪</button>}
      {details.upstream.length>0&&<p>来源 {details.upstream.map(item=>item.title).join('、')}</p>}
      {details.bytes!==null&&<p>{details.bytes} bytes</p>}
      <button onClick={()=>setDetails(null)}>关闭详情</button>
    </dialog>}
  </aside>;
}
