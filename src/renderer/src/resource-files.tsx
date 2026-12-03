import { useMemo, useState, type DragEvent } from 'react';
import { ResourceTarget, type AssetRequest, type ProjectFile } from '../../shared/assets';
import { deliveryMime } from '../../shared/deliverables';
import type { ExplicitAiRef, WorkspaceContentSummary } from '../../shared/projects';

export function materialKind(file: ProjectFile) {
  if (['png','jpg','jpeg','webp','avif','tiff','gif','svg'].includes(file.type)) return 'image';
  if (['md','pdf'].includes(file.type)) return 'document';
}

export type ResourceRequest = AssetRequest extends infer T ? T extends {projectId:string} ? Omit<T,'projectId'> : never : never;
type FileAction =
  | {type:'mkdir';parent:string}
  | {type:'rename';target:ResourceTarget;name:string}
  | {type:'move';targets:ResourceTarget[]}
  | {type:'relink';file:ProjectFile}
  | {type:'adopt';file:ProjectFile}
  | {type:'trashFiles';targets:ResourceTarget[]};

const targetMime='application/x-morpho-resource-targets';
const compare=(a:string,b:string)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'})||a.localeCompare(b);
const parent=(path:string)=>path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';

interface Props {
  files:ProjectFile[];
  directories:string[];
  contents:WorkspaceContentSummary[];
  busy:boolean;
  feedback:string;
  onAction:(request:ResourceRequest)=>Promise<boolean>;
  onRefresh:()=>Promise<void>;
  onImport:()=>Promise<void>;
  onPlace:(files:ProjectFile[])=>Promise<void>;
  onRead:(file:ProjectFile)=>void;
  onAskAi:(refs:ExplicitAiRef[])=>void;
}

export function ResourceFilesPanel({files,directories,contents,busy,feedback,onAction,onRefresh,onImport,onPlace,onRead,onAskAi}:Props) {
  const [query,setQuery]=useState('');
  const [sort,setSort]=useState('name');
  const [closed,setClosed]=useState<Set<string>>(new Set());
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [action,setAction]=useState<FileAction|null>(null);
  const [name,setName]=useState('');
  const [dest,setDest]=useState('');
  const queryText=query.trim().toLowerCase();
  const fileKey=(file:ProjectFile)=>'file:'+file.id;
  const folderKey=(folder:string)=>'folder:'+folder;
  const selectedTargets:ResourceTarget[]=[...directories.filter(d=>selected.has(folderKey(d))).map(path=>({kind:'folder' as const,path})),
    ...files.filter(f=>selected.has(fileKey(f))).map(f=>({kind:'file' as const,id:f.id}))];

  const tree=useMemo(()=>{
    const folders=new Map<string,string[]>(), children=new Map<string,ProjectFile[]>(), directorySet=new Set(directories);
    for(const path of directories) {const dir=parent(path);const list=folders.get(dir)??[];list.push(path);folders.set(dir,list);}
    for(const file of files) {
      const dir=parent(file.path),bucket=directorySet.has(dir)?dir:'';
      const list=children.get(bucket)??[];list.push(file);children.set(bucket,list);
    }
    function branch(path:string,depth:number):{folder?:string;file?:ProjectFile;depth:number}[] {
      const sub=(folders.get(path)??[]).sort(compare).flatMap(folder=>{
        const visible=queryText||!closed.has(folder)?branch(folder,depth+1):[];
        return !queryText || folder.toLowerCase().includes(queryText) || visible.length
          ? [{folder,depth},...visible] : [];
      });
      const items=(children.get(path)??[]).filter(f=>!queryText||f.path.toLowerCase().includes(queryText))
        .sort((a,b)=> (sort==='time'?b.mtime-a.mtime:0)||compare(a.name,b.name));
      return [...sub,...items.map(file=>({file,depth}))];
    }
    return branch('',0);
  },[files,directories,closed,queryText,sort]);

  function toggle(id:string) {
    setSelected(previous=>{const next=new Set(previous);if(next.has(id))next.delete(id);else next.add(id);return next;});
  }
  function targetsFiles(targets:ResourceTarget[]) {
    return files.filter(f=>targets.some(target=>target.kind==='file'?target.id===f.id:f.path.startsWith(target.path+'/')));
  }
  function begin(next:FileAction) {
    setName(next.type==='rename'?next.name:'');
    setDest('');
    setAction(next);
  }
  function drag(event:DragEvent,key:string,target:ResourceTarget) {
    const targets=selected.has(key)?selectedTargets:[target];
    event.dataTransfer.effectAllowed='copyMove';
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
    const next:ResourceRequest=action.type==='mkdir'?{...action,name,parent:dest}:
      action.type==='rename'?{type:'rename',target:action.target,name}:
      action.type==='move'?{...action,parent:dest}:
      action.type==='relink'?{type:'relink',fileId:action.file.id,targetId:dest}:
      action.type==='adopt'?{type:'adopt',fileId:action.file.id,...(dest?{objectId:dest,expectedRowVersion:contents.find(c=>c.objectId===dest)?.rowVersion}:{})}:
      action;
    if (await onAction(next)) {setAction(null);setSelected(new Set());}
  }
  const binding = action?.type==='adopt'?contents.filter(c=>c.kind!=='deliverable'&&c.primaryFile?.id===action.file.id):[];
  const formLabel=action&&({mkdir:'新建文件夹',rename:'重命名',move:'移动所选',relink:'重新关联',adopt:'采用新版',trashFiles:'移入回收站'})[action.type];
  const needsName=action?.type==='mkdir'||action?.type==='rename';
  const selectedFiles=targetsFiles(selectedTargets);
  return <>
    <div className="actions">
      <input aria-label="搜索文件" placeholder="搜索文件名或路径" value={query} onChange={event=>setQuery(event.target.value)}/>
      <select aria-label="文件排序" value={sort} onChange={event=>setSort(event.target.value)}><option value="name">名称</option><option value="time">最近修改</option></select>
      <button type="button" disabled={busy} onClick={()=>void onRefresh()}>刷新文件</button>
      <button type="button" disabled={busy} onClick={()=>void onImport()}>导入资料</button>
      <button type="button" disabled={busy} onClick={()=>begin({type:'mkdir',parent:''})}>新建文件夹</button>
      {query&&<button onClick={()=>setQuery('')}>清除搜索</button>}
    </div>
    {selectedTargets.length>0&&<div className="actions">
      <span>已选 {selectedTargets.length} 项</span>
      <button disabled={busy||!selectedFiles.length} onClick={()=>void onPlace(selectedFiles)}>放置所选</button>
      <button disabled={busy} onClick={()=>begin({type:'move',targets:selectedTargets})}>移动所选</button>
      <button disabled={busy} onClick={()=>begin({type:'trashFiles',targets:selectedTargets})}>回收所选</button>
      <button onClick={()=>setSelected(new Set())}>取消选择</button>
    </div>}
    <div onDragOver={event=>{if(event.dataTransfer.types.includes(targetMime))event.preventDefault();}} onDrop={event=>void drop(event,'')}>
      <button onClick={()=>void onAction({type:'resourceShell',target:{kind:'folder',path:''},action:'directory'})}>项目根目录</button>
    </div>
    <ul className="m-resource-list" aria-label="项目文件列表" data-testid="project-files-list">
      {!tree.length&&<li className="m-muted">{query?'没有匹配的文件或文件夹。':'暂无项目文件。'}</li>}
      {tree.map(({folder,file,depth})=>{
        const target:ResourceTarget=folder?{kind:'folder',path:folder}:{kind:'file',id:file!.id};
        const key=folder?folderKey(folder):fileKey(file!);
        const label=folder??file!.path;
        const read=file&&materialKind(file);
        const canPlace=!!read||!!file&&deliveryMime(file.name)==='text/html';
        const missing=file?.status==='missing';
        return <li key={key} style={{marginInlineStart:Math.min(depth,8)*12}} draggable={!missing}
          onDragStart={event=>drag(event,key,target)}
          onDragOver={event=>{if(folder&&event.dataTransfer.types.includes(targetMime))event.preventDefault();}}
          onDrop={event=>{if(folder)void drop(event,folder);}}>
          <div className="m-resource-meta">
            <input type="checkbox" aria-label={'选择 '+label} checked={selected.has(key)} onChange={()=>toggle(key)}/>
            {folder?<button aria-label={(closed.has(folder)?'展开 ':'收起 ')+folder} aria-expanded={!closed.has(folder)}
              onClick={()=>setClosed(old=>{const next=new Set(old);if(next.has(folder))next.delete(folder);else next.add(folder);return next;})}>
              {closed.has(folder)?'▸':'▾'} {folder}
            </button>:<strong>{label}</strong>}
            {file?.status==='changed'&&<span className="m-badge is-warn">已更新</span>}
            {missing&&<span className="m-badge is-warn">缺失</span>}
          </div>
          <div className="actions">
            {file&&canPlace&&<button disabled={busy||missing} onClick={()=>void onPlace([file])}>放上画布</button>}
            {folder&&<button disabled={busy} onClick={()=>void onPlace(targetsFiles([target]))}>放上画布</button>}
            {file&&read&&<button disabled={busy||missing} onClick={()=>onRead(file)}>读取</button>}
            {file&&read&&<button disabled={busy||missing} onClick={()=>onAskAi([{key:'file:'+file.id,fileId:file.id,kind:read,title:file.name,isFixedRevision:false}])}>问 AI</button>}
            {file?.status==='changed'&&<button disabled={busy} onClick={()=>begin({type:'adopt',file})}>采用新版</button>}
            {missing&&<button disabled={busy} onClick={()=>begin({type:'relink',file})}>重新关联</button>}
            {!missing&&<details><summary>文件操作</summary><div className="actions">
              {file&&<button onClick={()=>void onAction({type:'resourceShell',target,action:'open'})}>打开原文件</button>}
              <button onClick={()=>void onAction({type:'resourceShell',target,action:'directory'})}>打开所在目录</button>
              <button onClick={()=>void onAction({type:'resourceShell',target,action:'copy'})}>复制路径</button>
              <button disabled={busy} onClick={()=>begin({type:'rename',target,name:label.split('/').at(-1)!})}>重命名</button>
              <button disabled={busy} onClick={()=>begin({type:'move',targets:[target]})}>移动</button>
              <button disabled={busy} onClick={()=>begin({type:'trashFiles',targets:[target]})}>移入回收站</button>
            </div></details>}
          </div>
        </li>;
      })}
    </ul>
    {action&&<dialog aria-label={formLabel??undefined} ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={()=>setAction(null)}>
      <form onSubmit={event=>{event.preventDefault();void submit();}}>
        <strong>{formLabel}</strong>
        {feedback&&<p role="status">{feedback}</p>}
        {needsName&&<label>名称 <input required value={name} onChange={event=>setName(event.target.value)}/></label>}
        {(action.type==='mkdir'||action.type==='move')&&<label>目标文件夹 <select value={dest} onChange={event=>setDest(event.target.value)}>
          <option value="">项目根目录</option>{directories.map(path=><option key={path} value={path}>{path}</option>)}
        </select></label>}
        {action.type==='trashFiles'&&<p>将 {action.targets.length} 项移入项目回收站。</p>}
        {action.type==='adopt'&&(binding.length?<label>采用新版的内容 <select required value={dest} onChange={event=>setDest(event.target.value)}>
          <option value="">请选择内容</option>{binding.map(c=><option key={c.objectId} value={c.objectId}>{c.title}</option>)}
        </select></label>:<p>确认 {action.file.name} 的当前版本。</p>)}
        {action.type==='relink'&&<>
          <label>项目内同类型文件 <select value={dest} onChange={event=>setDest(event.target.value)}>
            <option value="">请选择文件</option>{files.filter(f=>f.id!==action.file.id&&f.type===action.file.type&&f.status!=='missing').map(f=><option key={f.id} value={f.id}>{f.path}</option>)}
          </select></label>
          <button type="button" disabled={busy} onClick={()=>void onAction({type:'chooseRelink',fileId:action.file.id}).then(ok=>{if(ok)setAction(null);})}>选择外部文件并导入</button>
        </>}
        <div className="actions">
          <button type="submit" disabled={busy||(action.type==='relink'||binding.length>0)&&!dest}>确认{formLabel}</button>
          <button type="button" onClick={()=>setAction(null)}>取消</button>
        </div>
      </form>
    </dialog>}
  </>;
}
