import { deliveryMime } from '../../shared/deliverables';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { open, stat, lstat, mkdir, readdir, unlink, link, rename, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import { projectPath, materialPath, isInternalMaterial, internalMaterialPaths, temporaryPath, cacheDirectory, cachePath, pathKey, resourcePath, resourceName } from '../storage/project-paths';
import { transaction } from '../storage/database';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import { AssetRequest, AssetResult, ProjectFile, type Source, type AssetValue, type FileVersion, Metadata } from '../../shared/assets';
import { ResourceFiles, resourceFile } from './resource-files';

sharp.cache({files:0});
const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './reader-worker.ts' : './reader-worker.js', import.meta.url));
export async function hashFile(path: string) {
  const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex');
}
function readPdf(path: string, start?: number, count?: number, output?: string): Promise<AssetValue> {
  return new Promise((resolve,reject) => {
    const worker = new Worker(workerPath,{workerData:{path,start,count,output}});
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('PDF operation timed out')); },240_000);
    worker.once('message', value => { clearTimeout(timer); if(value.error) reject(new Error(value.error)); else resolve(value.pages ? {metadata:{mime:'application/pdf',pages:value.pages}} : value); });
    worker.once('error', error => {clearTimeout(timer);reject(error);});
    worker.once('exit', code => {clearTimeout(timer);if(code)reject(new Error(`PDF worker exited (${code})`));});
  });
}
export async function metadata(path: string, name: string) {
  const head = await open(path, 'r'); const signature = Buffer.alloc(8);
  try { await head.read(signature, 0, 8, 0); } finally { await head.close(); }
  if (signature.subarray(0,5).toString() === '%PDF-') {
    return (await readPdf(path)).metadata!;
  }
  if (/\.md$/i.test(name)) {
    const bytes = await readFile(path); const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('Invalid Markdown');
    return { mime: 'text/markdown' };
  }
  const delivery=deliveryMime(name);
  if (delivery && (!delivery.startsWith('image/') || delivery==='image/svg+xml')) return {mime:delivery};
  const image = await sharp(path).metadata();
  if (!['jpeg','png','webp','tiff','gif','avif'].includes(image.format)) throw new Error('Unsupported image format');
  const rotated = [5,6,7,8].includes(image.orientation ?? 1);
  return { mime: `image/${image.format}`, width: rotated ? image.height! : image.width!, height: rotated ? image.width! : image.height! };
}
// Copies from one handle and rejects a source changed during the copy.
async function stableCopy(source: string, destination: string, expectedSha256?: string) {
  const input = await open(source, 'r');
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    output = await open(destination, 'wx');
    const before = await input.stat(); if (!before.isFile()) throw new Error('Not a regular file');
    const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024); let bytes = 0;
    for (;;) { const { bytesRead } = await input.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); let written = 0; while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten; bytes += bytesRead; }
    const after = await input.stat(), current = await stat(source);
    if (before.size !== bytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) throw new Error('Source changed while freezing');
    const sha256 = hash.digest('hex');
    if (expectedSha256 && sha256 !== expectedSha256) throw new Error('Asset changed; copied bytes do not match fixed version');
    await output.sync(); return { bytes, sha256 };
  } finally { await input.close(); await output?.close(); }
}
class AssetSaveError extends Error { constructor(message: string, readonly publishedPath: string) { super(message); } }
const statIfPresent = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
type Project = ReturnType<ProjectService['context']>;
type FileState = {
  tail: Promise<unknown>; reads: Set<Promise<unknown>>; generation: number; ticket: number; committed: number;
  directories: string[]; watcher?: FSWatcher; timer?: ReturnType<typeof setTimeout>; watching: boolean; closing: boolean;
};
export class AssetService {
  private verified = new Map<string,{mtime:number;ctime:number}>();
  private frozen = new Map<string, { projectId: string; root: string; path: string; name: string }>();
  private states = new WeakMap<Project, FileState>();
  private resources: ResourceFiles;
  constructor(private projects: ProjectService, activeRun: (p:Project)=>boolean = () => false) {
    this.resources = new ResourceFiles(projects,hashFile,activeRun);
  }
  private state(p: Project) {
    let state = this.states.get(p);
    if (!state) {
      state = {tail:Promise.resolve(),reads:new Set(),generation:0,ticket:0,committed:0,directories:[],watching:false,closing:false};
      this.states.set(p,state);
    }
    return state;
  }
  private mutate<T>(p: Project, work: () => Promise<T> | T, exclusiveRead = false) {
    const state = this.state(p);
    if (state.closing) return Promise.reject(new Error('项目正在关闭。'));
    const task = state.tail.then(async ()=>{
      if (this.projects.context(p.info.id)!==p) throw new Error('项目已关闭。');
      if (exclusiveRead && state.reads.size) throw new Error('正在打开或读取资料，请稍后重试。');
      state.generation++;
      try { return await work(); }
      finally { state.generation++; }
    });
    state.tail = task.catch(()=>{});
    return task;
  }
  trackProject(p: Project) {
    const state = this.state(p);
    state.closing=false;
    if (state.watching) return;
    state.watching=true;
    const issues=this.resources.recoverMoves(p);
    if (issues.length) p.workspace.resourcesChanged(false,issues.join('；'));
    const schedule = () => {
      if (state.closing || state.timer) return;
      state.timer=setTimeout(()=>{
        state.timer=undefined;
        void this.scan(p.info.id).catch(error=>{
          if (!state.closing) p.workspace.resourcesChanged(false,String(error));
        });
      },220);
    };
    try {
      state.watcher=watch(p.info.path,{recursive:true,persistent:false},(_event,path)=>{
        if (!path || !/^\.morpho(?:[\\/]|$)/i.test(path)) schedule();
      });
      state.watcher.on('error',()=>{state.watcher?.close();state.watcher=undefined;});
    } catch { /* Refocus and manual refresh still scan the project. */ }
    schedule();
  }
  async drainProject(p: Project) {
    const state=this.state(p);
    state.closing=true;
    state.watching=false;
    state.watcher?.close();
    if (state.timer) clearTimeout(state.timer);
    state.timer=undefined;
    await Promise.allSettled([state.tail,...state.reads]);
  }
  async releaseProject(projectId: string) {
    for(const key of this.verified.keys()) if(key.startsWith(projectId+':')) this.verified.delete(key);
    for (const [id,f] of this.frozen) if(f.projectId === projectId) { try { await unlink(temporaryPath(f.root, f.path)); this.frozen.delete(id); } catch(error) { if((error as NodeJS.ErrnoException).code === 'ENOENT') this.frozen.delete(id); else console.error('Frozen input cleanup failed', error); } }
  }
  async request(raw: AssetRequest): Promise<AssetResult> {
    try {
      const request=AssetRequest.parse(raw), context=this.projects.context(request.projectId), state=this.state(context);
      if (state.closing) throw new Error('项目正在关闭。');
      let value: AssetValue;
      if (request.type==='read' || request.type==='resolve' || request.type==='freeze' || request.type==='resourceShell' || request.type==='fileVersion') {
        const read=state.tail.then(()=>this.dispatch(request));
        state.reads.add(read);
        try { value=await read; } finally { state.reads.delete(read); }
      } else if (request.type==='persist') value=await this.mutate(context,()=>this.dispatch(request));
      else value=await this.dispatch(request);
      if (this.projects.context(request.projectId)!==context) throw new Error('Project closed during operation');
      return AssetResult.parse({ok:true,value});
    }
    catch (error) { return { ok: false, error: `${raw?.type === 'import' && typeof raw.path === 'string' ? `${basename(raw.path)}: ` : ''}${error instanceof Error ? error.message : String(error)}`, ...(error instanceof AssetSaveError ? {saveFailed:true,publishedPath:error.publishedPath} : {}) }; }
  }
  private async walkFiles(root: string, protectedPaths: string[]) {
    const files: { path: string; bytes: number; mtime: number; ctime: number }[] = [], directories: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(projectPath(root, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.name.toLowerCase() === '.morpho' || entry.name.toLowerCase().endsWith('.morpho')) continue;
        const actual = projectPath(root, path);
        if (isInternalMaterial(root, actual, protectedPaths)) continue;
        if (entry.isSymbolicLink()) continue;
        const info = await lstat(actual);
        if (info.isDirectory()) {
          if (await statIfPresent(join(actual,'.morpho'))) continue;
          directories.push(path);
          await walk(path);
        } else if (info.isFile()) {
          if (info.nlink>1) resourcePath(root,path);
          files.push({ path, bytes: info.size, mtime: info.mtimeMs, ctime:info.ctimeMs });
        }
      }
    };
    await walk('');
    return {files,directories};
  }
  private scanResult(p: Project, directories: string[]) {
    const root=p.info.path, protectedPaths=[...internalMaterialPaths(root),...this.projects.nestedProjectRoots(root)];
    return {directories,files:p.db.prepare('SELECT * FROM active_project_files ORDER BY path COLLATE NOCASE,path').all().filter(f=>{
      try { return !isInternalMaterial(root,projectPath(root,String(f.path)),protectedPaths); }
      catch { return false; }
    }).map(f=>ProjectFile.parse(f))};
  }
  async scan(projectId: string) {
    const p=this.projects.context(projectId), root=p.info.path, state=this.state(p), ticket=++state.ticket;
    for (let attempt=0; attempt<3; attempt++) {
      await state.tail;
      const generation=state.generation;
      if (state.closing || this.projects.context(projectId)!==p) throw new Error('Project closed during scan');
      if (ticket<state.committed) break;
      const pendingRecovery=this.resources.moveIssues(p);
      if(pendingRecovery) throw new Error(pendingRecovery);
      const protectedPaths=[...internalMaterialPaths(root),...this.projects.nestedProjectRoots(root)];
      let observed;
      try { observed=await this.walkFiles(root,protectedPaths); }
      catch (error) { if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??'')) continue; throw error; }
      await state.tail;
      if (state.closing || this.projects.context(projectId)!==p) throw new Error('Project closed during scan');
      if (ticket<state.committed) break;
      if (generation!==state.generation) continue;
      const directories=observed.directories.sort((a,b)=>pathKey(a).localeCompare(pathKey(b)) || a.localeCompare(b));
      let changed=JSON.stringify(directories)!==JSON.stringify(state.directories), media=false, added=0;
      const previous=new Map(p.db.prepare(`SELECT f.*,o.ctime AS observed,o.needs_adoption AS needsAdoption,e.file_id AS excluded FROM indexed_project_files f
        LEFT JOIN file_observations o ON o.file_id=f.id LEFT JOIN resource_excluded_files e ON e.file_id=f.id`).all().map(f=>[pathKey(String(f.path)),f]));
      const present=new Set(observed.files.map(file=>pathKey(file.path))), excluded=new Set();
      for (const [key,row] of previous) if(!present.has(key)) {
        try { resourcePath(root,String(row.path),protectedPaths); }
        catch(error) {
          const code=(error as NodeJS.ErrnoException).code;
          if(code==='EACCES'||code==='EPERM')throw error;
          if(code==='ENOENT'||code==='ENOTDIR')continue;
          excluded.add(row.id);
        }
      }
      transaction(p.db,()=>{
        const record=p.db.prepare('INSERT OR REPLACE INTO file_observations VALUES (?,?,?)');
        for (const f of observed.files) {
          const key=pathKey(f.path), prior=previous.get(key), id=String(prior?.id??randomUUID());
          previous.delete(key);
          const edited=!!prior && (prior.bytes!==f.bytes || prior.mtime!==f.mtime || (prior.observed!==null && prior.observed!==f.ctime));
          const status=edited || prior?.status==='changed' || prior?.needsAdoption===1 ? 'changed':'available';
          if (!prior) {
            p.db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL)').run(id,f.path,basename(f.path),extname(f.path).slice(1).toLowerCase(),f.bytes,f.mtime,status);
            changed=true;
            added++;
          } else if (edited || prior.status!==status || prior.path!==f.path) {
            p.db.prepare('UPDATE project_files SET path=?,name=?,bytes=?,mtime=?,status=? WHERE id=?').run(f.path,basename(f.path),f.bytes,f.mtime,status,id);
            changed=media=true;
          }
          if (prior?.observed!==f.ctime || prior?.needsAdoption!==Number(status==='changed')) record.run(id,f.ctime,Number(status==='changed'));
          if (prior?.excluded) {
            p.db.prepare('DELETE FROM resource_excluded_files WHERE file_id=?').run(id);
            changed=media=true;
          }
        }
        for (const row of previous.values()) {
          if (excluded.has(row.id)) {
            if (!row.excluded) {
              p.db.prepare('INSERT INTO resource_excluded_files VALUES (?)').run(row.id!);
              changed=media=true;
            }
            continue;
          }
          if (row.excluded) {
            p.db.prepare('DELETE FROM resource_excluded_files WHERE file_id=?').run(row.id!);
            changed=media=true;
          }
          if (row.status!=='missing') {
            p.db.prepare("UPDATE project_files SET status='missing' WHERE id=?").run(row.id!);
            changed=media=true;
          }
        }
      });
      state.directories=directories;
      const firstCommit=state.committed===0;
      state.committed=ticket;
      if (changed && (!firstCommit || media || added)) {
        p.workspace.resourcesChanged(media,undefined,firstCommit?undefined:added||undefined);
      }
      return this.scanResult(p,directories).files;
    }
    if (ticket<state.committed) return this.scanResult(p,state.directories).files;
    throw new Error('文件列表在扫描期间仍在变化，请稍后刷新。');
  }
  async source(projectId: string, source: Source): Promise<{path:string;name:string;asset?:Asset}> {
    const p = this.projects.context(projectId), root = p.info.path;
    if (source.kind === 'frozen') {
      const f = this.frozen.get(source.id); if (!f || f.projectId !== projectId) throw new Error('Frozen input is unavailable');
      return { path: temporaryPath(root, f.path), name: f.name };
    }
    if (source.kind === 'asset') {
      const row=p.db.prepare('SELECT * FROM located_assets WHERE id=?').get(source.id);
      if (!row) throw new Error('Unknown asset');
      const original=Asset.parse(p.db.prepare('SELECT * FROM assets WHERE id=?').get(source.id));
      const fallback=async () => {
        if (original.ownership!=='snapshot') for (const candidate of p.db.prepare("SELECT id FROM assets WHERE ownership='snapshot' AND sha256=?").all(original.sha256)) {
          try {
            const resolved=await this.source(projectId,{kind:'asset',id:String(candidate.id)});
            return {...resolved,name:basename(original.path),asset:{...original,path:resolved.asset!.path}};
          } catch { /* Keep searching for matching readable snapshot bytes. */ }
        }
        throw new Error('Asset changed or missing; fixed version unavailable');
      };
      if (!row.path) return fallback();
      const asset=Asset.parse(row);
      let path:string;
      try { path=asset.path.startsWith('.morpho/') ? materialPath(root,asset.path,true) : resourcePath(root,asset.path,this.projects.nestedProjectRoots(root)); }
      catch { return fallback(); }
      const info=await statIfPresent(path);
      if (!info?.isFile()) return fallback();
      const key = `${projectId}:${asset.id}`;
      const saved = this.verified.get(key) ?? p.db.prepare('SELECT mtime,ctime FROM asset_metadata WHERE asset_id=?').get(asset.id);
      if (info.size !== asset.bytes) return fallback();
      if (!saved || info.mtimeMs !== saved.mtime || info.ctimeMs !== saved.ctime) {
        if (await hashFile(path) !== asset.sha256) return fallback();
        this.verified.set(key,{mtime:info.mtimeMs,ctime:info.ctimeMs});
      }
      return { path, name: basename(asset.path), asset };
    }
    const file=resourceFile(p,source.id);
    const path=resourcePath(root,file.path,this.projects.nestedProjectRoots(root)), name=file.name;
    if (!(await statIfPresent(path))?.isFile()) throw new Error('项目文件已缺失。');
    if (file.assetId) {
      const row = p.db.prepare('SELECT path FROM located_assets WHERE id=?').get(file.assetId);
      if (row?.path && pathKey(String(row.path))===pathKey(file.path)) {
        try {
          const fixed=await this.source(projectId,{kind:'asset',id:file.assetId});
          if (fixed.path===path) return fixed;
        }
        catch { /* Ordinary files keep current-byte semantics after an external edit. */ }
      }
    }
    return { path, name };

  }
  // Host-authorized source only. Renderer cannot call this with a free path.
  async publish(projectId: string, source: string, name: string, folder: 'sources'|'generated'|'deliverables'|'.morpho/snapshots', expectedSha256?: string) {
    const p=this.projects.context(projectId);
    return this.mutate(p,()=>this.publishFile(p,source,name,folder,expectedSha256));
  }
  private async publishFile(p: Project, source: string, name: string, folder: 'sources'|'generated'|'deliverables'|'.morpho/snapshots', expectedSha256?: string) {
    const {id:projectId,path:root}=p.info;
    name = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'material';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name}`;
    const tmpDir = projectPath(root, '.morpho/tmp'); await mkdir(tmpDir, { recursive: true });
    const temp = projectPath(root, `.morpho/tmp/${randomUUID()}`);
    try {
      const version = await stableCopy(source, temp, expectedSha256), meta = await metadata(temp, name);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed during preparation');
      if (folder === '.morpho/snapshots') {
        const existing = p.db.prepare("SELECT * FROM assets WHERE sha256=? AND mime=? AND ownership='snapshot'").all(version.sha256,meta.mime);
        for (const row of existing) { const a = Asset.parse(row); try { await this.source(projectId, { kind: 'asset', id: a.id }); return { asset: a, metadata: meta }; } catch { /* A lost version cannot be reused. */ } }
      }
      const id = randomUUID(), directory = folder === '.morpho/snapshots' ? `${folder}/${id}` : folder;
      await mkdir(projectPath(root, directory), { recursive: true });
      const prefix=directory+'/%';
      const occupied=new Set(p.db.prepare('SELECT path FROM assets WHERE path LIKE ? UNION SELECT path FROM project_files WHERE path LIKE ?')
        .all(prefix,prefix).map(row=>pathKey(String(row.path))));
      const ext = extname(name), stem = basename(name, ext);
      let path: string;
      for (let i = 0;; i++) {
        path = `${directory}/${i ? `${stem} (${i})${ext}` : name}`;
        if (occupied.has(pathKey(path))) continue;
        try { await link(temp, folder.startsWith('.morpho/')?materialPath(root,path,true):resourcePath(root,path,this.projects.nestedProjectRoots(root))); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      await unlink(temp);
      const actual = materialPath(root, path, true), info = await stat(actual);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed before registration');
      const asset: Asset = { id, path, ownership: folder === 'sources' ? 'user_file' : folder === '.morpho/snapshots' ? 'snapshot' : 'morpho_output', ...version, mime: meta.mime };
      const file = folder === '.morpho/snapshots' ? undefined : ProjectFile.parse({id:p.db.prepare('SELECT id FROM project_files WHERE path=?').get(path)?.id ?? randomUUID(),path,name:basename(path),type:extname(path).slice(1).toLowerCase(),bytes:info.size,mtime:info.mtimeMs,status:'available',assetId:id});
      try {
        p.workspace.execute({ type: 'batch', actions: [{ type: 'asset', asset }] }, new Map([[id, { asset, mtime: info.mtimeMs, metadata: meta, ctime:info.ctimeMs, file }]]));
      } catch(error) {
        const message = `保存失败：文件已发布到 ${path}，尚未登记资产；${error instanceof Error ? error.message : String(error)}`;
        this.projects.recordAssetFailure(projectId, path, message);
        throw new AssetSaveError(message, path);
      }
      return {asset,metadata:meta,...(file ? {file} : {})};
    } finally { await unlink(temp).catch(() => {}); }
  }
  async publishResult(projectId:string, ids:{objectId:string;assetId:string;digest:string;format:string}, bytes:Buffer|undefined,
    actions:()=>WorkspaceAction[], commit:()=>void) {
    const p=this.projects.context(projectId);
    return this.mutate(p,()=>this.publishImageResult(p,ids,bytes,actions,commit));
  }
  private async publishImageResult(p: Project, ids:{objectId:string;assetId:string;digest:string;format:string}, bytes:Buffer|undefined,
    actions:()=>WorkspaceAction[], commit:()=>void) {
    const {id:projectId,path:root}=p.info;
    if (!['png','jpeg','webp'].includes(ids.format) || !/^[a-f0-9-]{36}$/.test(ids.assetId)) throw new Error('无效的图像文件身份。');
    const path='generated/'+ids.assetId+'.'+ids.format, actual=resourcePath(root,path,this.projects.nestedProjectRoots(root));
    const tmp=projectPath(root,'.morpho/tmp'), stage=join(tmp,ids.assetId);
    const info=await statIfPresent(actual), staged=await statIfPresent(stage);
    if (!info) {
      if (!staged?.isFile() || await hashFile(stage)!==ids.digest) {
        if (!bytes) return false;
        if (createHash('sha256').update(bytes).digest('hex')!==ids.digest) throw new Error('已保存的结果字节与原任务不符。');
        await mkdir(tmp,{recursive:true});
        const temp=temporaryPath(root,'.morpho/tmp/'+randomUUID());
        const fd=await open(temp,'wx');
        try {
          try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
          await rename(temp,stage);
        } finally { await unlink(temp).catch(()=>{}); }
      }
      await mkdir(projectPath(root,'generated'),{recursive:true});
      await link(stage,actual);
    }
    const published=await lstat(actual), proof=await statIfPresent(stage);
    if (!published.isFile() || !proof?.isFile() || published.ino!==proof.ino || published.dev!==proof.dev || await hashFile(actual)!==ids.digest)
      throw new Error('结果路径已被其他文件占用。');
    const meta=await metadata(actual,path);
    if (meta.mime!=='image/'+ids.format) throw new Error('已保存的结果格式与原任务不符。');
    const asset:Asset={id:ids.assetId,path,mime:meta.mime,bytes:published.size,sha256:ids.digest,ownership:'morpho_output'};
    if(this.projects.context(projectId)!==p) throw new Error('项目已关闭。');
    const file=ProjectFile.parse({id:p.db.prepare('SELECT id FROM project_files WHERE path=?').get(path)?.id??randomUUID(),
      path,name:basename(path),type:ids.format,bytes:published.size,mtime:published.mtimeMs,status:'available',assetId:ids.assetId});
    p.workspace.execute({type:'batch',actions:[{type:'asset',asset},...actions()]},new Map([[asset.id,{asset,mtime:published.mtimeMs,ctime:published.ctimeMs,metadata:meta,file}]]),{objectId:ids.objectId,register:commit});
    await unlink(stage).catch(()=>{});
    return true;
  }
  private async dispatch(r: AssetRequest): Promise<AssetValue> {
    const p = this.projects.context(r.projectId), root = p.info.path;
    if (r.type === 'scan') return {files:await this.scan(r.projectId),directories:this.state(p).directories};
    if (r.type === 'listFiles') return this.scanResult(p,this.state(p).directories);
    if (r.type === 'listTrash') return {trash:this.resources.list(p),notice:this.resources.moveIssues(p)};
    if (r.type === 'fileVersion') return {fileVersion:await this.fileVersion(p,resourceFile(p,r.fileId))};
    if (r.type === 'import') return this.publish(r.projectId, r.path, basename(r.path), 'sources');
    if (r.type === 'chooseRelink') throw new Error('需要由应用选择文件。');
    if (r.type === 'resourceShell') return {path:r.action==='directory' && r.target.kind==='folder' && !r.target.path
      ? this.resources.directory(p,'') : this.resources.target(p,r.target).disk};
    if (r.type==='adopt' || r.type==='relink' || r.type==='relinkExternal' || r.type==='mkdir' ||
        r.type==='rename' || r.type==='move' || r.type==='trashFiles' || r.type==='trashObject' ||
        r.type==='restoreTrash' || r.type==='purgeTrash') return this.mutate(p,async()=>{
      const issues=this.resources.recoverMoves(p);
      if (issues.length) throw new Error(issues.join('；'));
      let value: AssetValue={};
      if (r.type==='mkdir') this.resources.mkdir(p,r.parent,r.name);
      else if (r.type==='rename') {
        const {path}=this.resources.target(p,r.target), parent=dirname(path);
        await this.resources.move(p,r.target,(parent==='.'?'':parent.replaceAll('\\','/')+'/')+resourceName(r.name));
      } else if (r.type==='move' || r.type==='trashFiles') value={outcomes:await this.resources.batch(p,r.targets,r.type==='move'?r.parent:undefined)};
      else if (r.type==='trashObject') {
        this.resources.assertTask(p,r.objectId);
        p.workspace.trashObject(r.objectId,r.expectedRowVersion);
        return {trash:this.resources.list(p)};
      } else if (r.type==='restoreTrash') {
        const object=p.db.prepare("SELECT 1 FROM resource_trash WHERE id=? AND kind='object'").get(r.id);
        value={notice:await this.resources.restore(p,r.id,r.parent,r.name)};
        if(object)return {...value,trash:this.resources.list(p)};
      }
      else if (r.type==='purgeTrash') value={outcomes:this.resources.purge(p,r.ids)};
      else if (r.type==='adopt') value=await this.adopt(p,r);
      else {
        const from=resourceFile(p,r.fileId);
        if (r.type==='relinkExternal') {
          if (from.status!=='missing' || await statIfPresent(resourcePath(root,from.path))) throw new Error('原路径已有文件，请先刷新。');
          if (from.type!==extname(r.path).slice(1).toLowerCase()) throw new Error('新文件类型与原资料不一致。');
        }
        const to=r.type==='relink'?resourceFile(p,r.targetId):(await this.publishFile(p,r.path,basename(r.path),'sources')).file!;
        value={notice:await this.resources.relink(p,from,to)};
      }
      p.workspace.resourcesChanged(r.type==='rename'||r.type==='restoreTrash'||r.type==='relink'||r.type==='relinkExternal'||
        ((r.type==='move'||r.type==='trashFiles')&&!!value.outcomes?.some(item=>!item.error)));
      return {...value,trash:this.resources.list(p)};
    },true);
    const s = await this.source(r.projectId, r.source);
    if (r.type === 'freeze') {
      if (s.asset && s.asset.ownership !== 'user_file') return { source: {kind:'asset',id:s.asset.id} };
      const id = randomUUID(), path = `.morpho/tmp/${id}`;
      await mkdir(projectPath(root, '.morpho/tmp'), { recursive: true });
      try { await stableCopy(s.path, temporaryPath(root, path), s.asset?.sha256); if (this.projects.context(r.projectId) !== p) throw new Error('Project closed'); this.frozen.set(id, { projectId: r.projectId, root, path, name: s.name }); }
      catch (error) { await unlink(temporaryPath(root, path)).catch(() => {}); throw error; }
      return { source: { kind: 'frozen', id } };
    }
    if (r.type === 'release') {
      if (r.source.kind === 'frozen') { await unlink(s.path); this.frozen.delete(r.source.id); } return {};
    }
    if (r.type === 'persist') {
      if (s.asset && s.asset.ownership !== 'user_file') return { asset: s.asset };
      return this.publishFile(p, s.path, s.name, '.morpho/snapshots', s.asset?.sha256);
    }
    if(r.type === 'resolve' && r.variant === 'original') return {path:s.path,asset:s.asset};
    const stored = s.asset ? p.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(s.asset.id) : undefined;
    const meta = stored ? Metadata.parse(JSON.parse(String(stored.metadata))) : await metadata(s.path, s.name);
    if (r.type === 'read') {
      const asset=s.asset;
      if (meta.mime.startsWith('image/')) return { metadata: meta, source: r.source, asset };
      if (meta.mime === 'text/markdown') {
        const paragraphs = (await readFile(s.path, 'utf8')).split(/\r?\n\s*\r?\n/), end = Math.min(paragraphs.length, r.start + r.count - 1);
        if (r.start > paragraphs.length) throw new Error('Paragraph out of range');
        let budget = 64000, truncated = end < paragraphs.length;
        const parts = paragraphs.slice(r.start - 1,end).map((text,i) => { const result = text.slice(0,Math.max(0,budget)); budget -= result.length; truncated ||= result.length !== text.length; return { position: r.start+i, text: result }; });
        return { metadata: meta, asset, total: paragraphs.length, start: r.start, end, truncated, parts };
      }
      if(meta.mime!=='application/pdf') throw new Error('该格式请使用交付物预览');
      return {metadata:meta,asset,...await readPdf(s.path,r.start,r.count)};
    }
    const before = await stat(s.path);
    const version = s.asset?.sha256 ?? createHash('sha256').update(`${s.path}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`).digest('hex');
    const directory = cacheDirectory(root); await mkdir(directory,{recursive:true});
    const cacheName = `${version}-${r.variant}-${r.page}.png`;
    const path = cachePath(root, cacheName);
    try { await stat(path); return { path,metadata:meta }; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = cachePath(root, `${randomUUID()}.tmp`);
    try {
    if (r.variant === 'thumb' && meta.mime.startsWith('image/')) await sharp(s.path).rotate().resize({width:512,height:512,fit:'inside',withoutEnlargement:true}).png().toFile(temporary);
    else {
      if (meta.mime !== 'application/pdf') throw new Error('Page raster requires PDF');
      await readPdf(s.path,r.page,1,temporary);
    }
    if (this.projects.context(r.projectId) !== p) throw new Error('Project closed during read');
    const after = await stat(s.path);
    if(before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Source changed while rendering');
    const target = cachePath(root, cacheName);
    try { await link(temporary,target); } catch(error) { if((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return {path:cachePath(root, cacheName),metadata:meta};
    } finally { await unlink(temporary).catch(()=>{}); }
  }
  private fileBindings(p: Project,f: ProjectFile) {
    const linked=(id:string)=>id===f.id || p.db.prepare('SELECT target_id FROM file_aliases WHERE file_id=?').get(id)?.target_id===f.id;
    const rows=p.db.prepare(`
      SELECT o.id FROM objects o WHERE o.active=1 AND o.kind IN ('image','document') AND (
        EXISTS(SELECT 1 FROM revision_files rf WHERE rf.revision_id=o.head_revision_id AND
          coalesce((SELECT target_id FROM file_aliases WHERE file_id=rf.file_id),rf.file_id)=?)
        OR EXISTS(SELECT 1 FROM revision_assets ra JOIN assets a ON a.id=ra.asset_id
          WHERE ra.revision_id=o.head_revision_id AND a.id=? AND a.ownership='user_file')
      ) ORDER BY o.rowid
    `).all(f.id,f.assetId);
    return rows.flatMap(row=>{
      const object=p.workspace.object(String(row.id)), head=p.workspace.revision(object.headRevisionId);
      const binding=head.files.find(ref=>linked(ref.fileId)) ?? (!head.files.length?{fileId:f.id,role:'source'}:null);
      return binding?[{object,head,binding,old:head.assets.find(a=>a.role===binding.role)??head.assets[0]}]:[];
    });
  }
  private async assertCurrent(disk:string, before:NonNullable<Awaited<ReturnType<typeof statIfPresent>>>) {
    const now=await statIfPresent(disk);
    if (!now?.isFile() || now.dev!==before.dev || now.ino!==before.ino || now.size!==before.size ||
      now.mtimeMs!==before.mtimeMs || now.ctimeMs!==before.ctimeMs) throw new Error('原文件在检查期间发生变化，请刷新后重试。');
  }
  private async historyAsset(p:Project,revisionId:string,objectId:string,digest?:string) {
    const candidates=p.db.prepare(`
      WITH RECURSIVE history(id) AS (
        VALUES (?) UNION
        SELECT r.id FROM history h JOIN revision_inputs i ON i.revision_id=h.id
        JOIN revisions r ON r.id=i.input_id WHERE r.object_id=? AND i.intent='derived_from'
      )
      SELECT a.id,a.sha256 FROM history h JOIN revisions r ON r.id=h.id
      JOIN revision_assets ra ON ra.revision_id=r.id JOIN assets a ON a.id=ra.asset_id
      WHERE a.mime IN ('text/markdown','application/pdf') OR a.mime LIKE 'image/%' ORDER BY r.rowid DESC,ra.rowid
    `).all(revisionId,objectId);
    for (const candidate of candidates) {
      const id=String(candidate.id);
      if (candidate.sha256!==digest && await this.source(p.info.id,{kind:'asset',id}).catch(()=>null)) return id;
    }
    return null;
  }
  private async fileVersion(p:Project,f:ProjectFile):Promise<FileVersion> {
    const disk=resourcePath(p.info.path,f.path,this.projects.nestedProjectRoots(p.info.path)), info=await statIfPresent(disk);
    const status=info?.isFile()?this.fileStatus(p,f,info):'missing';
    const current=info?.isFile()?{
      sha256:await hashFile(disk), bytes:info.size, mtime:info.mtimeMs,
      mime:(await metadata(disk,f.name).catch(()=>null))?.mime??null
    }:null;
    const bindings:FileVersion['bindings']=[];
    for (const {object,head,old} of this.fileBindings(p,f)) {
      const registered=old&&p.db.prepare('SELECT ownership,sha256 FROM assets WHERE id=?').get(old.assetId);
      const pinned=registered && registered.ownership!=='user_file';
      const fixed=pinned && old && await this.source(p.info.id,{kind:'asset',id:old.assetId}).catch(()=>null);
      const state=!pinned?'live':!fixed?'unavailable':registered.sha256===current?.sha256?'current':'previous';
      const matchesKind=object.kind==='image'?current?.mime?.startsWith('image/'):(current?.mime==='application/pdf'||current?.mime==='text/markdown');
      const canAdopt=!!matchesKind && state!=='current' && (state!=='live'||status==='changed'||!!registered && registered.sha256!==current?.sha256);
      bindings.push({objectId:object.id,rowVersion:object.rowVersion,title:head.content.title,state,canAdopt,
        historyAssetId:await this.historyAsset(p,head.id,object.id,current?.sha256)});
    }
    if (info?.isFile()) await this.assertCurrent(disk,info);
    return {current,status,bindings};
  }
  private fileStatus(p:Project,f:ProjectFile,info:NonNullable<Awaited<ReturnType<typeof statIfPresent>>>) {
    const observation=p.db.prepare('SELECT ctime,needs_adoption FROM file_observations WHERE file_id=?').get(f.id);
    return f.status==='changed'||observation?.needs_adoption===1||info.size!==f.bytes||
      info.mtimeMs!==f.mtime||(observation&&observation.ctime!==info.ctimeMs)?'changed':'available';
  }
  private async adopt(p: Project,r: Extract<AssetRequest,{type:'adopt'}>): Promise<AssetValue> {
    const f=resourceFile(p,r.fileId), target=this.resources.target(p,{kind:'file',id:f.id});
    const bindings=this.fileBindings(p,f), selected=bindings.find(item=>item.object.id===r.objectId);
    if (r.objectId && (!selected || selected.object.rowVersion!==r.expectedRowVersion))
      throw new Error('内容已变化或与文件不匹配，请刷新后重试。');
    if (await hashFile(target.disk)!==r.sha256) throw new Error('原文件已再次变化，请重新查看当前版本。');
    const verified=new Set<string>();
    for (const {old} of bindings) {
      if (!old || verified.has(old.assetId)) continue;
      const asset=p.db.prepare("SELECT 1 FROM assets WHERE id=? AND ownership<>'user_file' AND sha256=?").get(old.assetId,r.sha256);
      if (asset && await this.source(p.info.id,{kind:'asset',id:old.assetId}).catch(()=>null)) verified.add(old.assetId);
    }
    if (selected && !(selected.old && verified.has(selected.old.assetId))) {
      const {object,head,binding,old}=selected, role=binding.role;
      const frozen=await this.publishFile(p,target.disk,f.name,'.morpho/snapshots',r.sha256);
      const mime=frozen.metadata.mime;
      if (object.kind==='image' ? !mime.startsWith('image/') : !['application/pdf','text/markdown'].includes(mime))
        throw new Error('新文件实际格式与内容类型不一致。');
      await this.assertCurrent(target.disk,target.info);
      p.workspace.execute({type:'batch',actions:[{type:'edit',objectId:object.id,revisionId:randomUUID(),expectedRowVersion:object.rowVersion,
        content:head.content,assets:[{assetId:frozen.asset.id,role},...head.assets.filter(a=>a!==old&&a.role!==role)],
        files:head.files.length?head.files:[binding],
        inputs:[{revisionId:head.id,purpose:'source',intent:'derived_from'}]}]});
      verified.add(frozen.asset.id);
    } else {
      await this.assertCurrent(target.disk,target.info);
      if (selected && p.workspace.object(selected.object.id).rowVersion!==r.expectedRowVersion) throw new Error('内容已变化，请刷新后重试。');
    }
    const changed=this.fileStatus(p,f,target.info)==='changed';
    const remaining=this.fileBindings(p,f).filter(({old})=>{
      if (old && verified.has(old.assetId)) return false;
      const asset=old&&p.db.prepare('SELECT ownership,sha256 FROM assets WHERE id=?').get(old.assetId);
      return changed || !!asset && (asset.ownership!=='user_file' || asset.sha256!==r.sha256);
    }).length;
    if (!selected && remaining) throw new Error('请选择一个要采用新版的内容对象。');
    if (remaining) return {notice:'已保存指定内容的版本。还有 '+remaining+' 个绑定内容待采用。'};
    transaction(p.db,()=>{
      p.db.prepare("UPDATE project_files SET bytes=?,mtime=?,status='available' WHERE id=?").run(target.info.size,target.info.mtimeMs,f.id);
      p.db.prepare('INSERT OR REPLACE INTO file_observations VALUES (?,?,0)').run(f.id,target.info.ctimeMs);
    });
    return {notice:bindings.length?'全部绑定内容已采用当前版本。':'已确认文件的当前版本。'};
  }
}
