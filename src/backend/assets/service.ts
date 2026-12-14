import { deliveryMime, deliveryNames, HTML_DELIVERY_BYTES } from '../../shared/deliverables';
import { publicationPaths, type Publication } from '../images/publication';
import { unpublishedImageFiles } from '../images/store';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { open, stat, lstat, mkdir, mkdtemp, rm, readdir, unlink, link, rename, writeFile, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { ProjectService, type ReadableProject } from '../projects/service';
import { projectPath, materialPath, isInternalMaterial, internalMaterialPaths, temporaryPath, cacheDirectory, cachePath, pathKey, resourcePath, resourceName, within } from '../storage/project-paths';
import { ProjectError, transaction } from '../storage/database';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import { AssetRequest, AssetResult, ProjectFile, type Source, AssetValue, type FileVersion, Metadata } from '../../shared/assets';
import { stableCopy } from './stable-copy';
import { ResourceFiles, resourceFile } from './resource-files';
import { DocumentMime, documentMime, documentMimes, documentUnit, locatorUnit, ReadingPosition, type DocumentSelection, type PdfRegion } from '../../shared/documents';
import { clearPlacement, collapsedCanvasCards, nextOrder } from '../../shared/canvas-placement';
import type { DocumentIndex } from '../search/text';
import { exportName } from '../delivery/export-files';
import { verifyHtmlDependencies } from '../delivery/html-export';

sharp.cache({files:0});
const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './reader-worker.ts' : './reader-worker.js', import.meta.url));
export async function hashFile(path: string) {
  const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex');
}
type ReaderOptions = {
  read?: Pick<Extract<AssetRequest, {type:'read'}>, 'start'|'count'|'offset'|'limit'|'layout'>;
  version?: string; page?: number; region?: PdfRegion; output?: string; describe?: boolean; thumbnail?: boolean; index?: true;
};
function workerRead<T>(path: string, name: string, mime: DocumentMime|'text/html', options: ReaderOptions, parse: (value: unknown) => T, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve,reject) => {
    const worker = new Worker(workerPath,{workerData:{path,name,mime,...options}});
    const abort = () => { void worker.terminate(); finish(new Error('文档读取已取消。')); };
    const timer = setTimeout(() => { void worker.terminate(); finish(new Error('文档读取超时。')); }, mime === 'application/pdf' ? 60_000 : 15_000);
    function finish(error?: Error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
    }
    worker.once('message', value => {
      finish();
      try { if (value.error) throw new Error(value.error); resolve(parse(value)); }
      catch (error) { reject(error); }
    });
    worker.once('error', finish);
    worker.once('exit', code => finish(new Error(`文档读取进程退出（${code}）。`)));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}
function readDocument(path: string, name: string, mime: DocumentMime, options: ReaderOptions = {}) {
  return workerRead(path, name, mime, options, value => AssetValue.parse(value));
}
export async function metadata(path: string, name: string) {
  const head = await open(path, 'r'); const signature = Buffer.alloc(8);
  try { await head.read(signature, 0, 8, 0); } finally { await head.close(); }
  const document = documentMime(extname(name).toLowerCase().slice(1)) ??
    (signature.subarray(0,5).toString() === '%PDF-' ? 'application/pdf' : undefined);
  if (document === 'text/markdown') {
    if ((await stat(path)).size > 8*1024*1024) throw new Error('Markdown 文件超过 8 MiB。');
    if (new TextDecoder('utf-8',{fatal:true}).decode(await readFile(path)).includes('\0')) throw new Error('Markdown 含有无效字符。');
    return {mime:document};
  }
  if (document) return (await readDocument(path,name,document)).metadata!;
  const delivery=deliveryMime(name);
  if (delivery && (!delivery.startsWith('image/') || delivery==='image/svg+xml')) return {mime:delivery};
  const image = await sharp(path).metadata();
  if (!['jpeg','png','webp','tiff','gif','avif'].includes(image.format)) throw new Error('Unsupported image format');
  const rotated = [5,6,7,8].includes(image.orientation ?? 1);
  return { mime: `image/${image.format}`, width: rotated ? image.height! : image.width!, height: rotated ? image.width! : image.height! };
}
export { stableCopy } from './stable-copy';
class AssetSaveError extends Error { constructor(message: string, readonly publishedPath: string) { super(message); } }
const statIfPresent = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
type Project = ReturnType<ProjectService['context']>;
type PreparedAssets = NonNullable<Parameters<Project['workspace']['execute']>[1]>;
function resultStage(root: string, relative: string) {
  const path = temporaryPath(root, relative);
  if (pathKey(path) !== pathKey(join(root, relative))) throw new Error('图像暂存路径已重定向。');
  return path;
}
type PackageAttachment = { path: string; source: Source; sha256?: string };
type FileState = {
  tail: Promise<unknown>; reads: Set<Promise<unknown>>; generation: number; ticket: number; committed: number;
  directories: string[]; watcher?: FSWatcher; timer?: ReturnType<typeof setTimeout>; watching: boolean; closing: boolean;
};
export class AssetService {
  private verified = new Map<string,{mtime:number;ctime:number}>();
  private frozen = new Map<string, { projectId: string; root: string; path: string; name: string; version: string; mime?: DocumentMime; origin: Source }>();
  private states = new WeakMap<Project, FileState>();
  private exportReads = new Map<string, number>();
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
      if (exclusiveRead && (state.reads.size || this.exportReads.has(p.info.id))) throw new Error('正在打开或读取资料，请稍后重试。');
      state.generation++;
      try { return await work(); }
      finally { state.generation++; }
    });
    state.tail = task.catch(()=>{});
    return task;
  }
  async readForExport<T>(projectId: string, allowClosed: boolean, work: (p: ReadableProject) => Promise<T>, snapshot = false) {
    return this.projects.readProject(projectId, allowClosed,
      (p, connected) => this.guardExportRead(projectId, connected, () => work(p), snapshot), snapshot);
  }
  async readForRescue<T>(projectId: string, work: () => Promise<T>) {
    await this.projects.settleRequests();
    // The open connection owns the file queue even when its database path is unsafe.
    const connected = this.projects.connections().find(p => p.info.id === projectId);
    return this.guardExportRead(projectId, connected, work);
  }
  private async guardExportRead<T>(projectId: string, connected: Project | undefined, work: () => Promise<T>, snapshot = false) {
    const state = connected && this.state(connected);
    if (state?.closing) throw new Error('项目正在关闭。');
    this.exportReads.set(projectId, (this.exportReads.get(projectId) ?? 0) + 1);
    const read = Promise.resolve(state?.tail).then(() => {
      if (snapshot && connected && (connected.info.saveError || connected.sessionRescue.size || connected.memoryRescue.length || connected.imageRescue.size))
        throw new Error('项目仍有未保存数据。请先重试保存或使用抢救导出。');
      return work();
    });
    // Queue file publication behind the copy. ZIP compression runs after this read ends.
    if (snapshot && state) state.tail = read.catch(() => {});
    state?.reads.add(read);
    try { return await read; }
    finally {
      state?.reads.delete(read);
      const remaining = this.exportReads.get(projectId)! - 1;
      if (remaining) this.exportReads.set(projectId, remaining); else this.exportReads.delete(projectId);
    }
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
      if (request.type==='read' || request.type==='document' || request.type==='crop' || request.type==='documentSelection' ||
          request.type==='openDocumentExternal' ||
          request.type==='resolve' || request.type==='freeze' || request.type==='resourceShell' || request.type==='fileVersion') {
        const read=state.tail.then(()=>this.dispatch(request));
        state.reads.add(read);
        try { value=await read; } finally { state.reads.delete(read); }
      } else if (request.type==='persist' || request.type==='createExcerpt') value=await this.mutate(context,()=>this.dispatch(request));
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
  projectFiles(p: Project) { return this.scanResult(p, this.state(p).directories).files; }
  async indexDocument(p: Project, source: Exclude<Source,{kind:'frozen'}>, mime: DocumentMime|'text/html', signal: AbortSignal,
    observation?: { bytes: number; mtime: number; ctime?: number }) {
    const state = this.state(p);
    if (state.closing || signal.aborted) throw new Error('项目正在关闭。');
    // Search owns cancellation and draining. These speculative reads must not block file operations.
    return state.tail.then(async () => {
      signal.throwIfAborted();
      if (this.projects.context(p.info.id) !== p) throw new Error('项目已关闭。');
      const before = await this.source(p.info.id, source), info = await stat(before.path);
      if (observation && (info.size !== observation.bytes || info.mtimeMs !== observation.mtime ||
          observation.ctime !== undefined && info.ctimeMs !== observation.ctime)) throw new Error('项目文件已变化，等待补扫。');
      const result = await workerRead(before.path, before.name, mime, { index: true, version: before.asset?.sha256 }, value => value as DocumentIndex, signal);
      signal.throwIfAborted();
      const after = await this.source(p.info.id, source), current = await stat(after.path);
      if (before.path !== after.path || info.ino !== current.ino || info.size !== current.size || info.mtimeMs !== current.mtimeMs || info.ctimeMs !== current.ctimeMs)
        throw new Error('文档在索引期间发生变化。');
      return result;
    });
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
      const packages=p.db.prepare("SELECT path FROM assets WHERE ownership='morpho_output' AND path LIKE 'deliverables/html/%/index.html'").all();
      const protectedPaths=[...internalMaterialPaths(root),...this.projects.nestedProjectRoots(root),
        ...unpublishedImageFiles(p.db).flatMap(row=>row.final ? [join(root,row.final.path)] : []),
        ...packages.map(row=>projectPath(root,dirname(String(row.path))))];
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
          // A dismissed missing file stays out of active_project_files until observed again.
          if (row.excluded && row.status==='missing') continue;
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
  async source(projectId: string, source: Source): Promise<{path:string;name:string;asset?:Asset;version?:string}> {
    return this.projectSource(this.projects.context(projectId), source);
  }
  async projectSource(p: ReadableProject, source: Source): Promise<{path:string;name:string;asset?:Asset;version?:string}> {
    const { id:projectId, path:root } = p.info;
    if (source.kind === 'frozen') {
      const f = this.frozen.get(source.id); if (!f || f.projectId !== projectId) throw new Error('Frozen input is unavailable');
      return { path: temporaryPath(root, f.path), name: f.name, version: f.version };
    }
    if (source.kind === 'asset') {
      const row=p.db.prepare('SELECT * FROM located_assets WHERE id=?').get(source.id);
      if (!row) throw new Error('Unknown asset');
      const original=Asset.parse(p.db.prepare('SELECT * FROM assets WHERE id=?').get(source.id));
      const fallback=async () => {
        if (original.ownership!=='snapshot') for (const candidate of p.db.prepare("SELECT id FROM assets WHERE ownership='snapshot' AND sha256=?").all(original.sha256)) {
          try {
            const resolved=await this.projectSource(p,{kind:'asset',id:String(candidate.id)});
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
          const fixed=await this.projectSource(p,{kind:'asset',id:file.assetId});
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
  async stageImage(p: Project, bytes: Buffer, origin: Source): Promise<Source> {
    const id = randomUUID(), root = p.info.path, path = '.morpho/tmp/' + id + '.png';
    const disk = temporaryPath(root, path);
    await mkdir(dirname(disk), { recursive: true });
    try {
      await writeFile(disk, bytes, { flag: 'wx' });
      if (this.projects.context(p.info.id) !== p || this.state(p).closing) throw new Error('项目正在关闭。');
      this.frozen.set(id, { projectId: p.info.id, root, path, name: 'image.png', version: createHash('sha256').update(bytes).digest('hex'), origin });
      return { kind: 'frozen', id };
    } catch (error) {
      await unlink(disk).catch(() => {});
      throw error;
    }
  }
  async publishEditorImages(p: Project, entries: { source: Source; name: string; output?: boolean }[],
    actions: (assets: Asset[]) => WorkspaceAction[], register?: (assets: Asset[]) => void) {
    return this.mutate(p, async () => {
      const prepared: PreparedAssets = new Map();
      const registered: Asset[] = [];
      try {
        for (const { source, name, output } of entries) {
          const current = await this.source(p.info.id, source);
          const proof = current.asset?.sha256 ?? this.frozen.get(source.id)?.version;
          if (!proof) throw new Error('编辑材料未冻结。');
          const pending = [...prepared.values()].find(item => item.asset.sha256 === proof && !output && item.asset.ownership === 'snapshot');
          const asset = pending?.asset ?? (!output && current.asset?.ownership !== 'user_file' && current.asset
            ? current.asset : (await this.publishFile(p, current.path, name, output ? 'generated' : '.morpho/snapshots', proof, prepared)).asset);
          registered.push(asset);
        }
        const batch: WorkspaceAction[] = [
          ...[...prepared.values()].map(({ asset }): WorkspaceAction => ({ type: 'asset', asset })),
          ...actions(registered)
        ];
        if (batch.length) p.workspace.execute({ type: 'batch', actions: batch }, prepared,
          register ? { register: () => register(registered) } : undefined);
        else if (register) transaction(p.db, () => register(registered));
        return registered;
      } catch (error) {
        if (!prepared.size) throw error;
        if (error instanceof ProjectError && error.code === 'conflict') {
          for (const item of prepared.values()) {
            const path = materialPath(p.info.path, item.asset.path, true);
            const info = await statIfPresent(path);
            if (info?.isFile() && info.mtimeMs === item.mtime && info.ctimeMs === item.ctime && info.size === item.asset.bytes)
              await unlink(path).catch(() => {});
          }
          throw error;
        }
        const message = '保存图像编辑失败：' + (error instanceof Error ? error.message : String(error));
        for (const { asset } of prepared.values()) this.projects.recordAssetFailure(p.info.id, asset.path, message);
        throw new Error(message);
      }
    });
  }
  async commitDelivery(p: Project, build: (snapshot: (source: Source, version?: string) => Promise<Asset>,
    publishHtml: (title:string, html:string, attachments:PackageAttachment[]) => Promise<Asset[]>) => Promise<
    {actions:WorkspaceAction[]; options:Parameters<Project['workspace']['execute']>[2]}
  >) {
    return this.mutate(p, async () => {
      const prepared: PreparedAssets = new Map();
      let committing=false;
      try {
        const {actions,options}=await build(async (source,version)=>{
          const current=await this.projectSource(p,source);
          if (current.asset && current.asset.ownership!=='user_file') {
            if (version && current.asset.sha256!==version) throw new ProjectError('conflict','来源版本已变化，请重新检查。');
            return current.asset;
          }
          return (await this.publishFile(p,current.path,current.name,'.morpho/snapshots',version ?? current.asset?.sha256,prepared)).asset;
        }, (title,html,attachments)=>this.publishHtmlPackage(p,title,html,attachments,prepared));
        const assets=[...prepared.values()].map(({asset}):WorkspaceAction=>({type:'asset',asset}));
        committing=true;
        return p.workspace.execute({type:'batch',actions:[...assets,...actions]},prepared,options);
      } catch (error) {
        const rejected=!committing || error instanceof ProjectError && ['conflict','invalid'].includes(error.code);
        for (const {asset,mtime,ctime} of prepared.values()) {
          if (!rejected) this.projects.recordAssetFailure(p.info.id,asset.path,`保存交付素材失败：${String(error)}`);
          else {
            const path=materialPath(p.info.path,asset.path,true), info=await statIfPresent(path);
            if(info?.isFile() && info.mtimeMs===mtime && info.ctimeMs===ctime && info.size===asset.bytes)
              await unlink(path).catch(()=>{});
          }
        }
        throw error;
      }
    });
  }
  private async publishHtmlPackage(p:Project, title:string, html:string, attachments:PackageAttachment[], prepared:PreparedAssets) {
    deliveryNames(['index.html', ...attachments.map(item=>item.path)]);
    const root = p.info.path;
    const directory = `deliverables/html/${exportName(title).slice(0,48).replace(/[. ]+$/, '') || 'HTML'}--${randomUUID()}`;
    const output = resourcePath(root,directory,this.projects.nestedProjectRoots(root));
    const scratch = projectPath(root,'.morpho/tmp');
    let staging:string|undefined;
    try {
      await mkdir(scratch,{recursive:true});
      staging = await mkdtemp(join(scratch,'html-'));
      const entry = Buffer.from(html);
      await writeFile(join(staging,'index.html'),entry,{flag:'wx',flush:true});
      const files = [{path:'index.html',disk:join(staging,'index.html'),metadata:{mime:'text/html'},
        bytes:entry.length,sha256:createHash('sha256').update(entry).digest('hex')}];
      const hashes = new Set<string>();
      let total = entry.length;
      for (const item of attachments) {
        const source = await this.projectSource(p,item.source), disk=join(staging,item.path);
        const mime = deliveryMime(item.path);
        if (!['text/css','image/png','image/jpeg','image/webp','image/gif','font/woff','font/woff2','font/ttf'].includes(mime) ||
            mime !== deliveryMime(source.name) || source.asset && mime !== source.asset.mime)
          throw new ProjectError('invalid', '附件类型不支持或与实际文件不符：' + item.path);
        await mkdir(dirname(disk),{recursive:true});
        const proof = await stableCopy(source.path,disk,item.sha256 ?? source.asset?.sha256,info=>{
          if (!info.size || info.size + total > HTML_DELIVERY_BYTES) throw new ProjectError('invalid','交付包为空或超过 64 MiB。');
        });
        if (hashes.has(proof.sha256)) throw new ProjectError('invalid','相同附件请使用同一相对路径。');
        hashes.add(proof.sha256);
        total += proof.bytes;
        if (mime.startsWith('font/')) {
          const handle=await open(disk,'r'), signature=Buffer.alloc(4);
          try { await handle.read(signature); } finally { await handle.close(); }
          const expected = mime==='font/woff' ? '774f4646' : mime==='font/woff2' ? '774f4632' : '00010000';
          if (signature.toString('hex')!==expected && !(mime==='font/ttf' && signature.toString('ascii')==='true'))
            throw new ProjectError('invalid','字体文件格式不符：' + item.path);
        }
        const meta=await metadata(disk,item.path);
        if (meta.mime!==mime) throw new ProjectError('invalid','附件实际格式不符：' + item.path);
        files.push({path:item.path,disk,metadata:meta,...proof});
      }
      await verifyHtmlDependencies(files,true);
      if (this.projects.context(p.info.id)!==p) throw new ProjectError('closed','项目已关闭。');
      const proofs = await Promise.all(files.map(async file=>{
        const info=await stat(file.disk);
        const asset:Asset={id:randomUUID(),path:directory+'/'+file.path,ownership:'morpho_output',
          mime:file.metadata.mime,bytes:file.bytes,sha256:file.sha256};
        return {asset,mtime:info.mtimeMs,ctime:info.ctimeMs,metadata:file.metadata};
      }));
      await mkdir(dirname(output),{recursive:true});
      if (resourcePath(root,directory,this.projects.nestedProjectRoots(root))!==output)
        throw new ProjectError('invalid','交付目录已变化。');
      await rename(staging,output);
      for (const proof of proofs) prepared.set(proof.asset.id,proof);
      return proofs.map(proof=>proof.asset);
    } catch (error) {
      const failure=error as NodeJS.ErrnoException;
      if (failure.code && failure.path && (within(failure.path,scratch) || pathKey(failure.path)===pathKey(dirname(output)))) {
        const message='交付文件无法保存（'+failure.code+'）。';
        this.projects.recordAssetFailure(p.info.id,directory+'/index.html',message);
        throw new ProjectError('storage',message);
      }
      throw error;
    } finally {
      if (staging) await rm(staging,{recursive:true,force:true}).catch(()=>{});
    }
  }
  private async publishFile(p: Project, source: string, name: string, folder: 'sources'|'generated'|'deliverables'|'.morpho/snapshots',
    expectedSha256?: string, prepared?: PreparedAssets) {
    const {id:projectId,path:root}=p.info;
    name = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'material';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name}`;
    const tmpDir = projectPath(root, '.morpho/tmp'); await mkdir(tmpDir, { recursive: true });
    const temp = projectPath(root, `.morpho/tmp/${randomUUID()}`);
    try {
      const version = await stableCopy(source, temp, expectedSha256), meta = await metadata(temp, name);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed during preparation');
      if (folder === '.morpho/snapshots') {
        const pending=prepared && [...prepared.values()].find(item=>item.asset.sha256===version.sha256 && item.asset.mime===meta.mime);
        if (pending) return {asset:pending.asset,metadata:meta};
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
      const proof = { asset, mtime: info.mtimeMs, metadata: meta, ctime: info.ctimeMs, file };
      try {
        if (prepared) prepared.set(id, proof);
        else p.workspace.execute({ type: 'batch', actions: [{ type: 'asset', asset }] }, new Map([[id, proof]]));
      } catch(error) {
        const message = `保存失败：文件已发布到 ${path}，尚未登记资产；${error instanceof Error ? error.message : String(error)}`;
        this.projects.recordAssetFailure(projectId, path, message);
        throw new AssetSaveError(message, path);
      }
      return {asset,metadata:meta,...(file ? {file} : {})};
    } finally { await unlink(temp).catch(() => {}); }
  }
  // Keep a recoverable provider file only while an expansion is being processed.
  async originalResult(p: Project, temporary: string, digest: string, bytes?: Buffer) {
    return this.mutate(p, async () => {
      const stage = resultStage(p.info.path, temporary);
      const info = await statIfPresent(stage);
      if (info?.isFile() && info.nlink === 1 && info.size <= 16 * 1024 * 1024) {
        const local = await readFile(stage);
        if (createHash('sha256').update(local).digest('hex') === digest) return local;
      }
      if (!bytes) return;
      await this.stageResult(p.info.path, stage, digest, bytes);
      return bytes;
    });
  }

  private async stageResult(root: string, stage: string, digest: string, bytes: Buffer) {
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('已保存的结果字节与原任务不符。');
    await mkdir(dirname(stage), { recursive: true });
    const temp = resultStage(root, '.morpho/tmp/' + randomUUID());
    const fd = await open(temp, 'wx');
    try {
      try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
      await rename(temp, stage);
    } finally { await unlink(temp).catch(() => {}); }
  }

  async publishResult(projectId:string, ids:Publication, output:'deliverable'|undefined, bytes:Buffer|undefined,
    actions:(size?: { width: number; height: number })=>WorkspaceAction[], commit:()=>void, deliveryPlacements?: ReadonlyMap<string,string>) {
    const p=this.projects.context(projectId);
    return this.mutate(p,()=>this.publishImageResult(p,ids,output,bytes,actions,commit,deliveryPlacements));
  }
  private async publishImageResult(p: Project, ids:Publication, output:'deliverable'|undefined, bytes:Buffer|undefined,
    actions:(size?: { width: number; height: number })=>WorkspaceAction[], commit:()=>void, deliveryPlacements?: ReadonlyMap<string,string>) {
    const {id:projectId,path:root}=p.info;
    const paths=publicationPaths(ids,output);
    const path=paths.path(ids.format), actual=resourcePath(root,path,this.projects.nestedProjectRoots(root));
    const stage=resultStage(root,paths.temporary);
    const info=await statIfPresent(actual), staged=await statIfPresent(stage);
    if (!staged?.isFile() || await hashFile(stage)!==ids.digest) {
      if (!bytes) return false;
      await this.stageResult(root,stage,ids.digest,bytes);
    }
    if (!info) {
      await mkdir(projectPath(root,paths.folder),{recursive:true});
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
    const size = 'width' in meta && meta.width && meta.height ? { width: meta.width, height: meta.height } : undefined;
    p.workspace.execute({type:'batch',actions:[{type:'asset',asset},...actions(size)]},new Map([[asset.id,{asset,mtime:published.mtimeMs,ctime:published.ctimeMs,metadata:meta,file}]]),
      {objectId:ids.objectId,register:commit,deliveryPlacements});
    await unlink(stage).catch(()=>{});
    if (ids.processed) {
      try { await unlink(resultStage(root,paths.original)); } catch { /* Already registered, source staging is disposable. */ }
    }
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
        r.type==='rename' || r.type==='move' || r.type==='trashFiles' || r.type==='dismissMissing' || r.type==='trashObject' ||
        r.type==='restoreTrash' || r.type==='purgeTrash' || r.type==='cleanExploration') return this.mutate(p,async()=>{
      const issues=this.resources.recoverMoves(p);
      if (issues.length) throw new Error(issues.join('；'));
      let value: AssetValue={};
      if (r.type==='mkdir') this.resources.mkdir(p,r.parent,r.name);
      else if (r.type==='rename') {
        const {path}=this.resources.target(p,r.target), parent=dirname(path);
        await this.resources.move(p,r.target,(parent==='.'?'':parent.replaceAll('\\','/')+'/')+resourceName(r.name));
      } else if (r.type==='move' || r.type==='trashFiles') value={outcomes:await this.resources.batch(p,r.targets,r.type==='move'?r.parent:undefined)};
      else if (r.type==='dismissMissing') value={outcomes:this.resources.dismissMissing(p,r.fileIds)};
      else if (r.type==='trashObject') {
        this.resources.assertTask(p,r.objectId);
        p.workspace.trashObject(r.objectId,r.expectedRowVersion);
        return {trash:this.resources.list(p)};
      } else if (r.type==='restoreTrash') {
        const object=p.db.prepare("SELECT 1 FROM resource_trash WHERE id=? AND kind='object'").get(r.id);
        value={notice:await this.resources.restore(p,r.id,r.parent,r.name)};
        if(object)return {...value,trash:this.resources.list(p)};
      }
      else if (r.type==='cleanExploration') return {outcomes:this.resources.cleanExploration(p,r.batchId,r.preview)};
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
        ((r.type==='move'||r.type==='trashFiles'||r.type==='dismissMissing')&&!!value.outcomes?.some(item=>!item.error)));
      return {...value,trash:this.resources.list(p)};
    },true);
    if (r.type === 'readingPosition') {
      if (r.source.kind === 'frozen') throw new Error('阅读位置需要原文身份。');
      if (r.source.kind === 'file') resourceFile(p,r.source.id);
      else if (!p.db.prepare('SELECT 1 FROM assets WHERE id=? AND sha256=?').get(r.source.id,r.version))
        throw new Error('阅读位置与固定版本不匹配。');
      const key = `reading:${r.source.kind}:${r.source.id}`;
      if (r.position) {
        p.db.prepare(`INSERT INTO view_settings VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
          .run(key, JSON.stringify(r.position), new Date().toISOString());
        return {};
      }
      const row = p.db.prepare('SELECT value FROM view_settings WHERE key=?').get(key);
      return row ? { readingPosition: ReadingPosition.parse(JSON.parse(String(row.value))) } : {};
    }
    if (r.type === 'copyDocumentSelection') throw new Error('剪贴板操作需由工作台宿主执行。');
    if (r.type === 'excerpts') return this.excerpts(p, r);
    const s = await this.source(r.projectId, r.source);
    const frozen = r.source.kind === 'frozen' ? this.frozen.get(r.source.id) : undefined;
    if (r.type === 'freeze') {
      if (s.asset && s.asset.ownership !== 'user_file') {
        if (r.version && s.asset.sha256 !== r.version) throw new Error('文档版本已变化，请重新选择。');
        return { source: {kind:'asset',id:s.asset.id}, version: s.asset.sha256 };
      }
      const ext = extname(s.name).toLowerCase();
      const safeExt = /^\.(?:png|jpe?g|webp|tiff?|avif|gif)$/.test(ext) ? ext : '';
      const id = randomUUID(), path = `.morpho/tmp/${id}${safeExt}`;
      await mkdir(projectPath(root, '.morpho/tmp'), { recursive: true });
      let version: string;
      try {
        const proof = await stableCopy(s.path, temporaryPath(root, path), r.version ?? s.asset?.sha256);
        version = proof.sha256;
        if (this.projects.context(r.projectId) !== p) throw new Error('Project closed');
        const mime = DocumentMime.safeParse(s.asset?.mime).data ?? documentMime(extname(s.name).toLowerCase().slice(1));
        this.frozen.set(id, { projectId: r.projectId, root, path, name: s.name, version, mime, origin: frozen?.origin ?? r.source });
      }
      catch (error) {
        await unlink(temporaryPath(root, path)).catch(() => {});
        if(r.version && error instanceof Error && error.message.includes('bytes do not match')) throw new Error('文档版本已变化，请刷新或重新带入。');
        throw error;
      }
      return { source: { kind: 'frozen', id }, version };
    }
    if (r.type === 'release') {
      if (r.source.kind === 'frozen') { await unlink(s.path); this.frozen.delete(r.source.id); } return {};
    }
    if (r.type === 'persist') {
      if (s.asset && s.asset.ownership !== 'user_file') return { asset: s.asset };
      return this.publishFile(p, s.path, s.name, '.morpho/snapshots', s.asset?.sha256 ?? frozen?.version);
    }
    if(r.type === 'resolve' && r.variant === 'original') return {path:s.path,asset:s.asset};
    const stored = s.asset ? p.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(s.asset.id) : undefined;
    const knownMeta = stored ? Metadata.parse(JSON.parse(String(stored.metadata))) : undefined;
    const mime = DocumentMime.safeParse(s.asset?.mime).data ?? frozen?.mime ?? documentMime(extname(s.name).toLowerCase().slice(1));
    const proof = s.asset?.sha256 ?? frozen?.version;
    if ('version' in r && r.version && proof && r.version!==proof) throw new Error('所读版本与固定字节不匹配。');
    if (r.type === 'openDocumentExternal') {
      if (!mime) throw new Error('无可用的文档原件。');
      return { path:s.path, documentName:s.name, metadata:{mime}, version:r.version };
    }
    if (r.type === 'documentSelection' || r.type === 'createExcerpt') {
      if (!mime || proof && proof !== r.version) throw new Error('选区的文档版本不可用。');
      const selected = await this.selection(s.path,s.name,mime,r.version,r.selection);
      if (r.type === 'documentSelection') return selected;
      return this.createExcerpt(p,r,s,mime,selected,frozen?.origin ?? r.source);
    }
    if (r.type === 'document' || r.type === 'crop') {
      if (!mime || (r.type === 'crop' && mime !== 'application/pdf')) throw new Error('该格式不支持此阅读操作。');
      return readDocument(s.path,s.name,mime,r.type === 'document' ? {describe:true,version:proof} : {region:r.region,version:r.version});
    }
    if (r.type === 'read') {
      const asset=s.asset;
      if (mime) return {asset,...await readDocument(s.path,s.name,mime,{read:r,version:r.version ?? proof})};
      const meta = knownMeta ?? await metadata(s.path,s.name);
      if (meta.mime.startsWith('image/')) return { metadata: meta, source: r.source, asset };
      if(meta.mime==='application/pdf') return {asset,...await readDocument(s.path,s.name,meta.mime,{read:r,version:r.version ?? proof})};
      throw new Error('该格式请使用交付物预览。');
    }
    const meta = knownMeta ?? (mime ? {mime} : await metadata(s.path,s.name));
    const before = await stat(s.path);
    const version = proof ?? createHash('sha256').update(`${s.path}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`).digest('hex');
    const directory = cacheDirectory(root); await mkdir(directory,{recursive:true});
    const cacheName = `${version}-${r.variant}-${r.page}.png`;
    const path = cachePath(root, cacheName);
    try { await stat(path); return { path,metadata:meta }; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = cachePath(root, `${randomUUID()}.tmp`);
    try {
    if (r.variant === 'thumb' && meta.mime.startsWith('image/')) await sharp(s.path).rotate().resize({width:512,height:512,fit:'inside',withoutEnlargement:true}).png().toFile(temporary);
    else {
      if (meta.mime !== 'application/pdf') throw new Error('Page raster requires PDF');
      await readDocument(s.path,s.name,meta.mime,{page:r.page,output:temporary,version:proof,thumbnail:r.variant==='thumb'});
    }
    if (this.projects.context(r.projectId) !== p) throw new Error('Project closed during read');
    const after = await stat(s.path);
    if(before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Source changed while rendering');
    const target = cachePath(root, cacheName);
    try { await link(temporary,target); } catch(error) { if((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return {path:cachePath(root, cacheName),metadata:meta};
    } finally { await unlink(temporary).catch(()=>{}); }
  }
  private async selection(path: string, name: string, mime: DocumentMime, version: string, selection: DocumentSelection): Promise<AssetValue> {
    if (selection.kind === 'region') {
      if (mime !== 'application/pdf') throw new Error('区域截图需要 PDF。');
      return readDocument(path,name,mime,{region:selection.region,version});
    }
    const {from,to} = selection;
    const maxChars = 16_000;
    if (to.unit < from.unit || to.unit - from.unit >= 8 || (to.unit === from.unit && to.offset <= from.offset))
      throw new Error('请选择连续文字，选区最多跨 8 个单元。');
    const pieces: string[] = [];
    let chars = 0;
    for (let unit = from.unit; unit <= to.unit; unit++) {
      const offset = unit === from.unit ? from.offset : 0;
      const read = await readDocument(path,name,mime,{version,read:{start:unit,count:1,offset,limit:maxChars + 1 - chars}});
      const part = read.parts![0], end = unit === to.unit ? to.offset : part.length!;
      if (end > part.length! || end > offset + part.text.length) throw new Error('选区超出原文或 16000 字符上限。');
      const text = part.text.slice(0,end - offset);
      pieces.push(text);
      chars += text.length;
    }
    const text = pieces.join('\n\n');
    if (!text.trim() || text.length > maxChars) throw new Error('请选择不超过 16000 字符的实际文字。');
    return {text,version};
  }
  private excerpts(p: Project,r: Extract<AssetRequest,{type:'excerpts'}>): AssetValue {
    const rawFile = r.source.kind === 'file' ? r.source.id : r.identity.fileId ?? null;
    const fileId = rawFile ? p.workspace.fileIdentity(rawFile) : null;
    const revisionId = r.identity.revisionId ?? null;
    let documentId: string | null = null;
    if (!fileId && revisionId && r.source.kind==='asset') {
      const revision=p.workspace.revision(revisionId);
      if (p.workspace.revisionMediaSource(revision,true)?.id!==r.source.id && !p.workspace.hasExcerptSource(r.source.id,revisionId))
        return {excerpts:[]};
      documentId=revision.objectId;
    }
    const rows = p.db.prepare(`SELECT o.id,o.head_revision_id AS revisionId FROM objects o
      JOIN revision_excerpts e ON e.revision_id=o.head_revision_id
      LEFT JOIN revisions origin ON origin.id=e.source_revision_id WHERE o.active=1 AND
      (coalesce((SELECT target_id FROM file_aliases WHERE file_id=e.file_id),e.file_id)=:fileId
      OR e.source_revision_id=:revisionId
      OR (e.file_id IS NULL AND origin.object_id=:documentId AND (e.asset_id=:assetId OR EXISTS (
        SELECT 1 FROM revision_assets a WHERE a.revision_id=origin.id AND a.asset_id=:assetId
      )))
      OR (:fileId IS NULL AND :revisionId IS NULL AND e.file_id IS NULL AND e.source_revision_id IS NULL AND e.asset_id=:assetId))`)
      .all({fileId,revisionId,documentId,assetId:r.source.id});
    const placed = p.db.prepare(`SELECT id,hidden FROM instances WHERE object_id=? AND removed=0
      AND (fixed_revision_id IS NULL OR fixed_revision_id=?) ORDER BY hidden,fixed_revision_id IS NOT NULL,id LIMIT 1`);
    const excerpts = rows.map(row => {
      const objectId = String(row.id), rev = p.workspace.revision(String(row.revisionId)), instance = placed.get(objectId,rev.id);
      const placement = !instance ? 'unplaced' as const : instance.hidden ? 'hidden' as const : 'visible' as const;
      return { objectId, revisionId:rev.id, instanceId:instance?String(instance.id):undefined, title:rev.content.title, excerpt:rev.excerpt!, placement };
    });
    excerpts.sort((a,b)=>Number(b.excerpt.version===r.version)-Number(a.excerpt.version===r.version) ||
      locatorUnit(a.excerpt.selection)-locatorUnit(b.excerpt.selection));
    return {excerpts};
  }
  private async createExcerpt(p: Project,r: Extract<AssetRequest,{type:'createExcerpt'}>,s: Awaited<ReturnType<AssetService['source']>>,
    mime: DocumentMime, selected: AssetValue, origin: Source): Promise<AssetValue> {
    const fileId = origin.kind === 'file' ? origin.id : r.identity.fileId, revisionId = r.identity.revisionId;
    if (fileId && !p.db.prepare('SELECT 1 FROM project_files WHERE id=?').get(fileId)) throw new Error('摘录来源文件身份不可用。');
    if (revisionId) {
      const revision = p.workspace.revision(revisionId);
      const instance = r.identity.instanceId ? p.workspace.instance(r.identity.instanceId) : undefined;
      const versionMatch = revision.assets.some(ref => p.db.prepare('SELECT 1 FROM assets WHERE id=? AND sha256=?').get(ref.assetId,r.version));
      const fromRecordedExcerpt = origin.kind==='asset' && p.workspace.hasExcerptSource(origin.id,revision.id);
      const fileMatch = origin.kind === 'file' && (revision.files.some(ref => ref.fileId===fileId ||
        p.db.prepare('SELECT target_id FROM file_aliases WHERE file_id=?').get(ref.fileId)?.target_id===fileId)
        || p.workspace.revisionMediaSource(revision,false)?.id === fileId);
      const object = p.workspace.object(revision.objectId);
      if (!object.active || object.kind !== 'document' || (instance && (instance.removed || instance.objectId !== revision.objectId ||
        (instance.fixedRevisionId ?? object.headRevisionId) !== revisionId)) || (!versionMatch && !fileMatch && !fromRecordedExcerpt))
        throw new Error('摘录来源与所读修订不匹配。');
    }
    const id = randomUUID(), prepared: PreparedAssets = new Map(), label = `${s.name} · ${documentUnit(mime)} ${locatorUnit(r.selection)}`;
    const image = selected.metadata, text = selected.text ?? '';
    const stage = temporaryPath(p.info.path,`.morpho/tmp/${id}`);
    try {
      const asset = s.asset && s.asset.ownership !== 'user_file' ? s.asset
        : (await this.publishFile(p,s.path,s.name,'.morpho/snapshots',r.version,prepared)).asset;
      let cropped: Asset | undefined;
      if (image) {
        await mkdir(dirname(stage),{recursive:true});
        await writeFile(stage,Buffer.from(selected.imageData!,'base64'),{flag:'wx'});
        cropped = (await this.publishFile(p,stage,`摘录 ${id.slice(0,8)}.png`,'generated',undefined,prepared)).asset;
      }
      const canvas = p.workspace.canvas(), visible = collapsedCanvasCards(canvas);
      const scale = Math.min(1, 320 / Math.max(image?.width ?? 1,image?.height ?? 1));
      const width = image ? Math.max(80,Math.round(image.width! * scale)) : 260;
      const height = image ? Math.max(80,Math.round(image.height! * scale)) : 150;
      const proposal={ x:Math.round(r.anchor.x - width / 2), y:Math.round(r.anchor.y - height / 2),width,height,order:nextOrder(canvas.nodes) };
      const occupied=visible.map(n=>n.geometry);
      const beside=clearPlacement(proposal,'x',occupied,24), below=clearPlacement(proposal,'y',occupied,24);
      const geometry=below.y-proposal.y<beside.x-proposal.x?below:beside;
      const title = cropped ? label : text.trim().split('\n')[0].slice(0,80);
      p.workspace.execute({type:'batch',actions:[
        ...[...prepared.values()].map(({asset}): WorkspaceAction => ({type:'asset',asset})),
        {type:'create',objectId:id,revisionId:randomUUID(),kind:cropped?'image':'topic',origin:'manual',
          content:{version:1,title,text},assets:cropped?[{assetId:cropped.id,role:'original'}]:[],
          inputs:revisionId?[{revisionId,intent:cropped?'cropped_from':'sourced_from',purpose:'文档原文'}]:[],
          excerpt:{assetId:asset.id,name:s.name,mime,version:r.version,fileId,revisionId,selection:r.selection}},
        {type:'place',instanceId:randomUUID(),objectId:id,geometry}
      ]},prepared);
      return {notice:'已摘录到画布。'};
    } catch (error) {
      if (!prepared.size) throw error;
      const paths = [...prepared.values()].map(item=>item.asset.path);
      const message = `摘录未保存。已发布文件保留供抢救：${paths.join('、')}。 ${error instanceof Error ? error.message : String(error)}`;
      for (const path of paths) this.projects.recordAssetFailure(p.info.id,path,message);
      throw new AssetSaveError(message,paths[0]);
    } finally { await unlink(stage).catch(()=>{}); }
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
      SELECT a.id,a.sha256,r.id AS revisionId FROM history h JOIN revisions r ON r.id=h.id
      JOIN revision_assets ra ON ra.revision_id=r.id JOIN assets a ON a.id=ra.asset_id
      WHERE a.mime IN (${documentMimes.map(() => '?').join(',')}) OR a.mime LIKE 'image/%' ORDER BY r.rowid DESC,ra.rowid
    `).all(revisionId,objectId,...documentMimes);
    for (const candidate of candidates) {
      const id=String(candidate.id);
      if (candidate.sha256!==digest && await this.source(p.info.id,{kind:'asset',id}).catch(()=>null)) return {id,revisionId:String(candidate.revisionId)};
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
      const matchesKind=object.kind==='image'?current?.mime?.startsWith('image/'):DocumentMime.safeParse(current?.mime).success;
      const canAdopt=!!matchesKind && state!=='current' && (state!=='live'||status==='changed'||!!registered && registered.sha256!==current?.sha256);
      const history=await this.historyAsset(p,head.id,object.id,current?.sha256);
      bindings.push({objectId:object.id,rowVersion:object.rowVersion,title:head.content.title,state,canAdopt,
        historyAssetId:history?.id??null,historyRevisionId:history?.revisionId});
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
      if (object.kind==='image' ? !mime.startsWith('image/') : !DocumentMime.safeParse(mime).success)
        throw new Error('新文件实际格式与内容类型不一致。');
      await this.assertCurrent(target.disk,target.info);
      p.workspace.execute({type:'batch',actions:[{type:'edit',objectId:object.id,revisionId:randomUUID(),expectedRowVersion:object.rowVersion,
        content:head.content,assets:[{assetId:frozen.asset.id,role},...head.assets.filter(a=>a!==old&&a.role!==role)],
        files:head.files.length?head.files:[binding],
        inputs:[]}]});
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
