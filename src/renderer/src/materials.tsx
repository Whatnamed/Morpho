import { useEffect, useState } from 'react';
import type { AssetRequest, AssetResult, AssetValue, ProjectFile, Source } from '../../shared/assets';
export function Materials({ projectId, onSaveFailure }: { projectId: string; onSaveFailure: (message:string)=>void }) {
 const [imports,setImports] = useState<AssetResult[]>([]);
 const [revision,setRevision] = useState(0);
 const [files,setFiles] = useState<ProjectFile[]>([]), [result,setResult] = useState<AssetValue>(), [source,setSource] = useState<Source>(), [busy,setBusy] = useState(false), [error,setError] = useState(''), [page,setPage] = useState(1);
 async function call(request: AssetRequest) {
   setBusy(true);
   try { const r = await window.morpho.asset(request); if (!r.ok) { if(r.saveFailed) onSaveFailure(r.error); throw new Error(r.error); } setResult(r.value); if(request.type==='read') setRevision(v=>v+1); if(r.value.files) setFiles(r.value.files); if(r.value.source) setSource(r.value.source); return r.value; }
   catch(e) { setError(String(e)); } finally { setBusy(false); }
 }
 useEffect(() => { const refresh = () => { void call({type:'scan',projectId}); }; refresh(); window.addEventListener('focus',refresh); return () => window.removeEventListener('focus',refresh); },[projectId]);
 const url = (variant: string) => source && `morpho-asset://${source.kind === 'asset' ? variant : `${source.kind}-${variant}`}/${projectId}/${source.id}${variant === 'page' ? `/${page}` : ''}`;
 return <fieldset><legend>项目资料</legend>
 <button disabled={busy} onClick={() => void call({type:'scan',projectId})}>刷新文件</button>
 <button disabled={busy} onClick={() => {
   setBusy(true);
   void window.morpho.importFiles(projectId).then(async results => {
     setImports(prior=>[...prior,...results]);
     for(const r of results) if(!r.ok && r.saveFailed) onSaveFailure(r.error);
     await call({type:'scan',projectId});
   }).catch(e=>setError(`导入结果未确认，请查询实际文件和资产状态，不会自动重试：${String(e)}`)).finally(()=>setBusy(false));
 }}>导入资料</button>
 <ul aria-label="导入结果">{imports.map((r,i)=><li key={i}>{r.ok ? `导入成功：${r.value.file?.path ?? r.value.asset?.path}` : `导入失败：${r.error}`}</li>)}</ul>
 {busy && <p>正在处理资料…</p>}{error && <p role="alert">{error}</p>}
 <ul>{files.map(f=><li key={f.id}>{f.path} · {f.status} · {f.bytes} bytes <button onClick={() => { const s:Source={kind:'file',id:f.id};setSource(s);void call({type:'read',projectId,source:s,start:1,count:1}); }}>读取</button></li>)}</ul>
 {source && <><label>页或段落 <input type="number" min="1" value={page} onChange={e=>setPage(Number(e.target.value))}/></label>
 <button disabled={busy} onClick={()=>void call({type:'read',projectId,source,start:page,count:1})}>读取范围</button>
 <button disabled={busy} onClick={()=>void call({type:'freeze',projectId,source})}>冻结输入</button>
 <button disabled={busy} onClick={()=>void call({type:'persist',projectId,source,reason:'history'}).then(v=>{if(v?.asset)setSource({kind:'asset',id:v.asset.id});})}>固化历史版本</button>
 <button disabled={busy || source.kind!=='frozen'} onClick={()=>void call({type:'release',projectId,source}).then(()=>setSource(undefined))}>释放冻结</button>
 {result?.metadata?.mime.startsWith('image/') && <><img key={`thumb-${revision}`} alt="资料缩略图" src={url('thumb')} width="200"/><img key={`original-${revision}`} alt="资料原图" src={url('original')} style={{maxWidth:'100%'}}/></>}
 {result?.metadata?.mime==='application/pdf' && <><p>共 {result.metadata.pages} 页</p><img key={`page-${revision}`} alt="PDF 页面" src={url('page')} style={{maxWidth:'100%'}}/></>}
 <pre>{JSON.stringify(result,null,2)}</pre></>}
 </fieldset>;
}
