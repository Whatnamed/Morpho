import { dragRefs } from './ai-drag';
import { useAppLocale, useText } from "./text";
import { useEffect, useMemo, useState, type DragEvent } from 'react';
import { ResourceTarget, type AssetRequest, type FileVersion, type ProjectFile } from '../../shared/assets';
import { documentMime } from '../../shared/documents';
import { deliveryMime } from '../../shared/deliverables';
import type { ExplicitAiRef, WorkspaceContentSummary } from '../../shared/projects';
import type { DocumentTarget } from './document-reader';
import type { ImageViewerItem } from './image-viewer';
import { validateCompareSelection } from './image-viewer-coords';
import type { ExportItems } from './delivery-export';

export function materialKind(file: ProjectFile) {
  if (['png','jpg','jpeg','webp','avif','tiff','gif','svg'].includes(file.type)) return 'image';
  if (documentMime(file.type)) return 'document';
}

export function refForFile(file:ProjectFile):ExplicitAiRef[] {
  const kind=materialKind(file);
  return kind ? [{key:'file:'+file.id,fileId:file.id,kind,title:file.name,isFixedRevision:false}] : [];
}

export type ResourceRequest = AssetRequest extends infer T ? T extends {projectId:string} ? Omit<T,'projectId'> : never : never;
type FileAction =
  | {type:'mkdir';parent:string}
  | {type:'rename';target:ResourceTarget;name:string}
  | {type:'move';targets:ResourceTarget[]}
  | {type:'relink';file:ProjectFile}
  | {type:'adopt';file:ProjectFile}
  | {type:'dismissMissing';fileIds:string[]}
  | {type:'trashFiles';targets:ResourceTarget[]};

const targetMime='application/x-morpho-resource-targets';
const compare=(a:string,b:string)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'})||a.localeCompare(b);
const parent=(path:string)=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';

interface Props {
  focus?:string;
  projectId:string;
  files:ProjectFile[];
  directories:string[];
  contents:WorkspaceContentSummary[];
  busy:boolean;
  feedback:string;
  onAction:(request:ResourceRequest)=>Promise<boolean>;
  onRefresh:()=>Promise<void>;
  onImport:()=>Promise<void>;
  onPlace:(files:ProjectFile[])=>Promise<void>;
  onReadDocument:(document:DocumentTarget)=>void;
  onPreviewImages:(items:ImageViewerItem[])=>void;
  onNotice:(message:string)=>void;
  onAskAi:(refs:ExplicitAiRef[])=>void;
  onExport:ExportItems;
}

export function ResourceFilesPanel({projectId,files,directories,contents,busy,feedback,focus,onAction,onRefresh,onImport,onPlace,onReadDocument,onPreviewImages,onNotice,onAskAi,onExport}:Props) {
  const t = useText();
  const locale = useAppLocale();
  const [query,setQuery]=useState('');
  const [sort,setSort]=useState('name');
  const [closed,setClosed]=useState<Set<string>>(new Set());
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [action,setAction]=useState<FileAction|null>(null);
  const [name,setName]=useState('');
  const [dest,setDest]=useState('');
  const [version,setVersion]=useState<FileVersion>();
  const [versionError,setVersionError]=useState('');
  const [versionRefresh,setVersionRefresh]=useState(0);
  const versionFileId=action?.type==='adopt'?action.file.id:undefined;
  const boundFileIds=new Set(contents.filter(c=>c.kind==='document'||c.kind==='image').map(c=>c.primaryFile?.id));
  useEffect(()=>{
    if (!versionFileId) return;
    let active=true;
    void window.morpho.asset({type:'fileVersion',projectId,fileId:versionFileId}).then(result=>{
      if (!active) return;
      if (result.ok) setVersion(result.value.fileVersion);
      else setVersionError(result.error);
    }).catch(error=>{if (active) setVersionError(String(error));});
    return ()=>{active=false;};
  },[projectId,versionFileId,versionRefresh]);
  const queryText=query.trim().toLowerCase();
  const fileKey=(file:ProjectFile)=>'file:'+file.id;
  const folderKey=(folder:string)=>'folder:'+folder;
  const tree=useMemo(()=>{
    const focusedPath=focus?.startsWith('folder:')?focus.slice(7):files.find(file=>file.id===focus||'path:'+file.path===focus)?.path;
    const folders=new Map<string,string[]>(), children=new Map<string,ProjectFile[]>(), directorySet=new Set(directories);
    for(const path of directories) {const dir=parent(path);const list=folders.get(dir)??[];list.push(path);folders.set(dir,list);}
    for(const file of files) {
      const dir=parent(file.path),bucket=directorySet.has(dir)?dir:'';
      const list=children.get(bucket)??[];list.push(file);children.set(bucket,list);
    }
    function branch(path:string,depth:number):{folder?:string;file?:ProjectFile;depth:number}[] {
      const sub=(folders.get(path)??[]).sort(compare).flatMap(folder=>{
        const visible=queryText||!closed.has(folder)||focusedPath?.startsWith(folder+'/')?branch(folder,depth+1):[];
        return focusedPath===folder || !queryText || folder.toLowerCase().includes(queryText) || visible.length
          ? [{folder,depth},...visible] : [];
      });
      const items=(children.get(path)??[]).filter(f=>f.path===focusedPath||!queryText||f.path.toLowerCase().includes(queryText))
        .sort((a,b)=> (sort==='time'?b.mtime-a.mtime:0)||compare(a.name,b.name));
      return [...sub,...items.map(file=>({file,depth}))];
    }
    return branch('',0);
  },[files,directories,closed,queryText,sort,focus]);

  const fileById=new Map(files.map(file=>[file.id,file]));
  const visibleKeys=new Set(tree.map(({folder,file})=>folder?folderKey(folder):fileKey(file!)));
  const selectedTargets:ResourceTarget[]=[...selected].filter(key=>visibleKeys.has(key)).map(key=>
    key.startsWith('folder:')?{kind:'folder',path:key.slice(7)}:{kind:'file',id:key.slice(5)});
  const directFiles=(targets:ResourceTarget[])=>targets.flatMap(target=>target.kind==='file'?[fileById.get(target.id)!]:[]);
  const direct=directFiles(selectedTargets), missingIds=direct.filter(file=>file.status==='missing').map(file=>file.id);
  const readable=(targets:ResourceTarget[])=>{
    const refs=directFiles(targets).flatMap(file=>file.status==='missing'?[]:refForFile(file));
    return refs.length===targets.length?refs:[];
  };
  const selectedRefs=readable(selectedTargets);
  const selectedDirectImages=direct.filter(file=>materialKind(file)==='image'&&file.status!=='missing');
  const fileCompare=validateCompareSelection(selectedTargets.length,selectedDirectImages.length);
  const showFileCompare=selectedTargets.length>=2 && direct.some(file=>materialKind(file)==='image');
  const fileCompareMessage=!fileCompare.ok && fileCompare.kind==='mixed'
    ? '同步看图仅支持可用图片，请取消选择文件夹、非图片或缺失文件。'
    : !fileCompare.ok ? fileCompare.message : undefined;
  const fileViewerItem=(file:ProjectFile):ImageViewerItem=>({
    key:'file:'+file.id,title:file.name,source:{kind:'file',id:file.id},readOnly:true
  });
  function toggle(id:string) {
    setSelected(previous=>{const next=new Set(previous);if(next.has(id))next.delete(id);else next.add(id);return next;});
  }
  function targetsFiles(targets:ResourceTarget[]) {
    return files.filter(f=>targets.some(target=>target.kind==='file'?target.id===f.id:f.path.startsWith(target.path+'/')));
  }
  function begin(next:FileAction) {
    setName(next.type==='rename'?next.name:'');
    setDest('');
    setVersion(undefined);
    setVersionError('');
    setAction(next);
  }
  function drag(event:DragEvent,key:string,target:ResourceTarget) {
    const targets=selected.has(key)?selectedTargets:[target];
    event.dataTransfer.effectAllowed='copyMove';
    dragRefs(event.dataTransfer,projectId,readable(targets));
    event.dataTransfer.setData(targetMime,JSON.stringify(targets));
    event.dataTransfer.setData('application/x-morpho-file',targetsFiles(targets).map(f=>f.id).join(','));
    if (target.kind==='folder') event.dataTransfer.setData('application/x-morpho-folder',target.path);
  }
  async function drop(event:DragEvent,where:string) {
    const data=event.dataTransfer.getData(targetMime);
    if (!data || busy) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const targets=ResourceTarget.array().max(1024).parse(JSON.parse(data));
      if (await onAction({type:'move',targets,parent:where})) setSelected(new Set());
    } catch { /* Only the resource drag format is accepted as a move. */ }
  }
  async function submit() {
    if (!action) return;
    if (action.type==='adopt') {
      if (!version?.current || !canSubmitVersion) return;
      const binding=version.bindings.find(item=>item.objectId===dest);
      if (await onAction({type:'adopt',fileId:action.file.id,sha256:version.current.sha256,
        ...(binding?{objectId:binding.objectId,expectedRowVersion:binding.rowVersion}:{})})) {
        setAction(null);setSelected(new Set());
      } else reloadVersion();
      return;
    }
    const next:ResourceRequest=action.type==='mkdir'?{...action,name,parent:dest}:
      action.type==='rename'?{type:'rename',target:action.target,name}:
      action.type==='move'?{...action,parent:dest}:
      action.type==='relink'?{type:'relink',fileId:action.file.id,targetId:dest}:
      action;
    if (await onAction(next)) {setAction(null);setSelected(new Set());}
  }
  function reloadVersion() {
    setVersion(undefined);setVersionError('');setDest('');setVersionRefresh(value=>value+1);
  }
  const canConfirmVersion=version?.status==='changed'&&version.bindings.every(item=>item.state==='current');
  const canSubmitVersion=!!version?.current && (canConfirmVersion || version.bindings.some(item=>item.objectId===dest&&item.canAdopt));
  const pending=version?.bindings.filter(item=>item.canAdopt)??[];
  const formLabel=action?.type==='adopt'?(action.file.status==='changed'?'采用新版':'版本状态'):
    action&&({mkdir:'新建文件夹',rename:'重命名',move:'移动所选',relink:'重新关联',dismissMissing:'移出缺失记录',trashFiles:'移入回收站'})[action.type];
  const needsName=action?.type==='mkdir'||action?.type==='rename';
  const selectedFiles=targetsFiles(selectedTargets);
  return <>
    <div className="actions">
      <input aria-label={t("搜索文件")} placeholder={t("搜索文件名或路径")} value={query} onChange={event=>setQuery(event.target.value)}/>
      <select aria-label={t("文件排序")} value={sort} onChange={event=>setSort(event.target.value)}><option value="name">{t("名称")}</option><option value="time">{t("最近修改")}</option></select>
      <button type="button" disabled={busy} onClick={()=>void onRefresh()}>{t("刷新文件")}</button>
      <button type="button" disabled={busy} onClick={()=>void onImport()}>{t("导入资料")}</button>
      <button type="button" disabled={busy} onClick={()=>begin({type:'mkdir',parent:''})}>{t("新建文件夹")}</button>
      {query&&<button onClick={()=>setQuery('')}>{t("清除搜索")}</button>}
    </div>
    {selectedTargets.length>0&&<div className="actions">
      <span>{t("已选")}{' '} {selectedTargets.length} {' '}{t("项")}</span>
      {showFileCompare&&<button type="button" disabled={busy||(!fileCompare.ok&&fileCompare.kind==='mixed')} title={fileCompareMessage}
        onClick={()=>{if(fileCompare.ok)onPreviewImages(selectedDirectImages.map(fileViewerItem));else onNotice(fileCompareMessage!);}}>{t("对比")}</button>}
      <button disabled={busy||!selectedFiles.length} onClick={()=>void onPlace(selectedFiles)}>{t("放置所选")}</button>
      {selectedTargets.every(target=>target.kind==='file')&&<button disabled={busy} onClick={()=>onExport(selectedFiles.map(file=>({kind:'file',fileId:file.id})))}>{t("导出所选")}</button>}
      <button disabled={busy||!selectedRefs.length} onClick={()=>onAskAi(selectedRefs)}>{t("问 AI")} ({selectedTargets.length})</button>
      {!!missingIds.length&&<button disabled={busy} onClick={()=>begin({type:'dismissMissing',fileIds:missingIds})}>{t("移出缺失记录")} ({missingIds.length})</button>}
      <button disabled={busy||!!missingIds.length} onClick={()=>begin({type:'move',targets:selectedTargets})}>{t("移动所选")}</button>
      <button disabled={busy||!!missingIds.length} onClick={()=>begin({type:'trashFiles',targets:selectedTargets})}>{t("回收所选")}</button>
      <button onClick={()=>setSelected(new Set())}>{t("取消选择")}</button>
    </div>}
    <div onDragOver={event=>{if(event.dataTransfer.types.includes(targetMime))event.preventDefault();}} onDrop={event=>void drop(event,'')}>
      <button onClick={()=>void onAction({type:'resourceShell',target:{kind:'folder',path:''},action:'directory'})}>{t("项目根目录")}</button>
    </div>
    <ul className="m-resource-list" aria-label={t("项目文件列表")} data-testid="project-files-list">
      {!tree.length&&<li className="m-muted">{query?t("没有匹配的文件或文件夹。"):t("暂无项目文件。")}</li>}
      {tree.map(({folder,file,depth})=>{
        const target:ResourceTarget=folder?{kind:'folder',path:folder}:{kind:'file',id:file!.id};
        const key=folder?folderKey(folder):fileKey(file!);
        const label=folder??file!.path;
        const read=file&&materialKind(file);
        const canPlace=!!read||!!file&&deliveryMime(file.name)==='text/html';
        const missing=file?.status==='missing';
        const rowId=folder?key:focus==='path:'+label?focus:file!.id;
        return <li key={key} data-resource-id={rowId} tabIndex={focus===rowId?0:undefined} style={{marginInlineStart:Math.min(depth,8)*12}} draggable={!missing}
          onDragStart={event=>drag(event,key,target)}
          onDragOver={event=>{if(folder&&event.dataTransfer.types.includes(targetMime))event.preventDefault();}}
          onDrop={event=>{if(folder)void drop(event,folder);}}>
          <div className="m-resource-meta">
            <input type="checkbox" aria-label={t("选择 ")+label} checked={selected.has(key)} onChange={()=>toggle(key)}/>
            {folder?<button aria-label={(closed.has(folder)?t("展开 "):t("收起 "))+folder} aria-expanded={!closed.has(folder)}
              onClick={()=>setClosed(old=>{const next=new Set(old);if(next.has(folder))next.delete(folder);else next.add(folder);return next;})}>
              {closed.has(folder)?'▸':'▾'} {folder}
            </button>:<strong>{label}</strong>}
            {file?.status==='changed'&&<span className="m-badge is-warn">{t("已更新")}</span>}
            {missing&&<span className="m-badge is-warn">{t("缺失")}</span>}
          </div>
          <div className="actions">
            {file&&canPlace&&<button disabled={busy||missing} onClick={()=>void onPlace([file])}>{t("放上画布")}</button>}
            {folder&&<button disabled={busy} onClick={()=>void onPlace(targetsFiles([target]))}>{t("放上画布")}</button>}
            {file&&read&&<button disabled={busy||missing} onClick={()=>{
              const source={kind:'file' as const,id:file.id};
              if (read==='document') onReadDocument({source,name:file.name,identity:{fileId:file.id}});
              else onPreviewImages([fileViewerItem(file)]);
            }}>{t("读取")}</button>}
            {file&&read&&<button disabled={busy||missing} onClick={()=>onAskAi(refForFile(file))}>{t("问 AI")}</button>}
            {file&&(file.status==='changed'||boundFileIds.has(file.id))&&<button disabled={busy} onClick={()=>begin({type:'adopt',file})}>
              {file.status==='changed'?t("采用新版"):t("版本状态")}
            </button>}
            {missing&&<button disabled={busy} onClick={()=>begin({type:'relink',file})}>{t("重新关联")}</button>}
            {missing&&<button disabled={busy} onClick={()=>begin({type:'dismissMissing',fileIds:[file.id]})}>{t("移出记录")}</button>}
            {!missing&&<details><summary>{t("文件操作")}</summary><div className="actions">
              {file&&<button onClick={()=>void onAction({type:'resourceShell',target,action:'open'})}>{t("打开原文件")}</button>}
              {file&&<button disabled={busy} onClick={()=>onExport([{kind:'file',fileId:file.id}])}>{t("导出文件")}</button>}
              <button onClick={()=>void onAction({type:'resourceShell',target,action:'directory'})}>{t("打开所在目录")}</button>
              <button onClick={()=>void onAction({type:'resourceShell',target,action:'copy'})}>{t("复制路径")}</button>
              <button disabled={busy} onClick={()=>begin({type:'rename',target,name:label.split('/').at(-1)!})}>{t("重命名")}</button>
              <button disabled={busy} onClick={()=>begin({type:'move',targets:[target]})}>{t("移动")}</button>
              <button disabled={busy} onClick={()=>begin({type:'trashFiles',targets:[target]})}>{t("移入回收站")}</button>
            </div></details>}
          </div>
        </li>;
      })}
    </ul>
    {action&&<dialog aria-label={formLabel?t(formLabel):undefined} ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={()=>setAction(null)}>
      <form onSubmit={event=>{event.preventDefault();void submit();}}>
        <strong>{formLabel&&t(formLabel)}</strong>
        {feedback&&<p role="status">{feedback}</p>}
        {needsName&&<label>{t("名称")}{' '} <input required value={name} onChange={event=>setName(event.target.value)}/></label>}
        {(action.type==='mkdir'||action.type==='move')&&<label>{t("目标文件夹")}{' '} <select value={dest} onChange={event=>setDest(event.target.value)}>
          <option value="">{t("项目根目录")}</option>{directories.map(path=><option key={path} value={path}>{path}</option>)}
        </select></label>}
        {action.type==='dismissMissing'&&<p>{t("仅移出缺失的登记，文件重新出现时会再次列出。")} {action.fileIds.map(id=>fileById.get(id)?.path??id).join('、')}</p>}
        {action.type==='trashFiles'&&<p>{action.targets.map(target=>target.kind==='folder'?target.path+'/':fileById.get(target.id)?.path??target.id).join('、')} {t("将")}{' '} {action.targets.length} {' '}{t("项移入项目回收站。")}</p>}
        {action.type==='adopt'&&<>
          <p>{action.file.path}</p>
          {!version&&!versionError&&<p role="status">{t("正在核对文件版本…")}</p>}
          {versionError&&<p role="alert">{versionError} <button type="button" onClick={reloadVersion}>{t("重新核对")}</button></p>}
          {version&&<>
            <p>{version.current?t("原文件{0} · {1} bytes · {2}", t(version.status==='changed'?'已更新':'可用'), (version.current.bytes), (new Date(version.current.mtime).toLocaleString(locale))):t("原文件缺失")}</p>
            {version.current?.mime&&materialKind(action.file)&&<button type="button" onClick={()=>{
              setAction(null);
              const source={kind:'file' as const,id:action.file.id};
              if (materialKind(action.file)==='document') onReadDocument({source,name:action.file.name,identity:{fileId:action.file.id}});
              else onPreviewImages([fileViewerItem(action.file)]);
            }}>{t("查看当前文件")}</button>}
            {version.bindings.length?<ul className="m-compact-list" aria-label={t("绑定内容版本")}>{version.bindings.map(item=><li key={item.objectId}>
              <strong>{item.title}</strong>{' · '}
              {t({live:'跟随原文件',current:'已采用当前版本',previous:'使用先前采用的版本',unavailable:'所用版本不可读'}[item.state])}
              {item.canAdopt&&t(" · 待采用")}
              {item.historyAssetId?<button type="button" onClick={()=>{
                setAction(null);
                const source={kind:'asset' as const,id:item.historyAssetId!};
                if (materialKind(action.file)==='document') onReadDocument({source,name:action.file.name,
                  identity:{fileId:action.file.id,revisionId:item.historyRevisionId}});
                else onPreviewImages([{key:'history:'+item.historyAssetId,title:item.title,source,
                  revisionId:item.historyRevisionId,fixed:true,readOnly:true}]);
              }}>{t("查看保留版本")}</button>:
                <small> {' '}{t("· 无可读历史版本")}</small>}
            </li>)}</ul>:<p>{t("没有待采用的图片或文档。")}</p>}
            {pending.length>0&&<label>{t("采用新版的内容")}{' '} <select required value={dest} onChange={event=>setDest(event.target.value)}>
              <option value="">{t("请选择内容")}</option>{pending.map(c=><option key={c.objectId} value={c.objectId}>{c.title}</option>)}
            </select></label>}
          </>}
        </>}
        {action.type==='relink'&&<>
          <label>{t("项目内同类型文件")}{' '} <select value={dest} onChange={event=>setDest(event.target.value)}>
            <option value="">{t("请选择文件")}</option>{files.filter(f=>f.id!==action.file.id&&f.type===action.file.type&&f.status!=='missing').map(f=><option key={f.id} value={f.id}>{f.path}</option>)}
          </select></label>
          <button type="button" disabled={busy} onClick={()=>void onAction({type:'chooseRelink',fileId:action.file.id}).then(ok=>{if(ok)setAction(null);})}>{t("选择外部文件并导入")}</button>
        </>}
        <div className="actions">
          {(action.type!=='adopt'||pending.length>0||canConfirmVersion)&&
            <button type="submit" disabled={busy||action.type==='relink'&&!dest||action.type==='adopt'&&!canSubmitVersion}>{t("确认")}{action.type==='adopt'?t("采用新版"):formLabel&&t(formLabel)}</button>}
          <button type="button" onClick={()=>setAction(null)}>{action.type==='adopt'?t("关闭"):t("取消")}</button>
        </div>
      </form>
    </dialog>}
  </>;
}
