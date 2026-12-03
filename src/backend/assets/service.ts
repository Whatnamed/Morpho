import { deliveryMime } from '../../shared/deliverables';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { open, stat, lstat, mkdir, readdir, unlink, link, rename, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import { projectPath, materialPath, isInternalMaterial, internalMaterialPaths, temporaryPath, cacheDirectory, cachePath, pathKey } from '../storage/project-paths';
import { transaction } from '../storage/database';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import { AssetRequest, AssetResult, ProjectFile, type Source, type AssetValue, Metadata } from '../../shared/assets';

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
export class AssetService {
  private verified = new Map<string,{mtime:number;ctime:number}>();
  private frozen = new Map<string, { projectId: string; root: string; path: string; name: string }>();
  private publishGeneration = new Map<string, number>();
  private publishedAt = new Map<string, Map<string, number>>();
  constructor(private projects: ProjectService) {}
  async releaseProject(projectId: string) {
    for(const key of this.verified.keys()) if(key.startsWith(projectId+':')) this.verified.delete(key);
    this.publishGeneration.delete(projectId);
    this.publishedAt.delete(projectId);
    for (const [id,f] of this.frozen) if(f.projectId === projectId) { try { await unlink(temporaryPath(f.root, f.path)); this.frozen.delete(id); } catch(error) { if((error as NodeJS.ErrnoException).code === 'ENOENT') this.frozen.delete(id); else console.error('Frozen input cleanup failed', error); } }
  }
  async request(raw: AssetRequest): Promise<AssetResult> {
    try { const request = AssetRequest.parse(raw), context = this.projects.context(request.projectId); const value = await this.dispatch(request); if (request.type !== 'import' && request.type !== 'persist' && this.projects.context(request.projectId) !== context) throw new Error('Project closed during operation'); return AssetResult.parse({ok:true,value}); }
    catch (error) { return { ok: false, error: `${raw?.type === 'import' && typeof raw.path === 'string' ? `${basename(raw.path)}: ` : ''}${error instanceof Error ? error.message : String(error)}`, ...(error instanceof AssetSaveError ? {saveFailed:true,publishedPath:error.publishedPath} : {}) }; }
  }
  private async walkFiles(root: string, protectedPaths: string[]) {
    const found: { path: string; bytes: number; mtime: number }[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(projectPath(root, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.name.toLowerCase() === '.morpho' || entry.name.toLowerCase().endsWith('.morpho')) continue;
        const actual = projectPath(root, path);
        if (isInternalMaterial(root, actual, protectedPaths)) continue;
        const info = await stat(actual);
        if (entry.isDirectory()) await walk(path);
        else if (info.isFile()) found.push({ path, bytes: info.size, mtime: info.mtimeMs });
      }
    };
    await walk('');
    return found;
  }
  async scan(projectId: string) {
    const context = this.projects.context(projectId), root = context.info.path;
    const startGen = this.publishGeneration.get(projectId) ?? 0;
    const protectedPaths = internalMaterialPaths(root);
    const found = await this.walkFiles(root, protectedPaths);
    if (this.projects.context(projectId) !== context) throw new Error('Project closed during scan');
    transaction(context.db, () => {
      const published = this.publishedAt.get(projectId);
      const preserved = new Set<string>();
      if (published) for (const [pubPath, gen] of published) if (gen > startGen) preserved.add(pubPath);
      const previous = new Map(context.db.prepare('SELECT * FROM project_files').all().map(f=>[String(f.path),f]));
      for (const [prevPath] of previous) if (!preserved.has(prevPath)) context.db.prepare("UPDATE project_files SET status='missing' WHERE path=?").run(prevPath);
      for (const f of found) {
        if (preserved.has(f.path)) continue;
        const prior = previous.get(f.path);
        const status = prior && (prior.bytes !== f.bytes || prior.mtime !== f.mtime || prior.status === 'changed') ? 'changed' : 'available';
        context.db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL) ON CONFLICT(path) DO UPDATE SET bytes=excluded.bytes,mtime=excluded.mtime,status=excluded.status').run(prior?.id ?? randomUUID(), f.path, basename(f.path), extname(f.path).slice(1).toLowerCase(), f.bytes, f.mtime, status);
      }
    });
    return context.db.prepare('SELECT * FROM project_files ORDER BY path').all().filter(f => !isInternalMaterial(root, projectPath(root, String(f.path)), protectedPaths)).map(f => ProjectFile.parse(f));
  }
  async source(projectId: string, source: Source): Promise<{path:string;name:string;asset?:Asset}> {
    const p = this.projects.context(projectId), root = p.info.path;
    if (source.kind === 'frozen') {
      const f = this.frozen.get(source.id); if (!f || f.projectId !== projectId) throw new Error('Frozen input is unavailable');
      return { path: temporaryPath(root, f.path), name: f.name };
    }
    if (source.kind === 'asset') {
      const row = p.db.prepare('SELECT * FROM assets WHERE id=?').get(source.id); if (!row) throw new Error('Unknown asset');
      const asset = Asset.parse(row), path = materialPath(root, asset.path, true), info = await stat(path);
      const key = `${projectId}:${asset.id}`;
      const saved = this.verified.get(key) ?? p.db.prepare('SELECT mtime,ctime FROM asset_metadata WHERE asset_id=?').get(asset.id);
      if (info.size !== asset.bytes) throw new Error('Asset changed; fixed version unavailable');
      if (!saved || info.mtimeMs !== saved.mtime || info.ctimeMs !== saved.ctime) {
        if (await hashFile(path) !== asset.sha256) throw new Error('Asset changed; fixed version unavailable');
        this.verified.set(key,{mtime:info.mtimeMs,ctime:info.ctimeMs});
      }
      return { path, name: basename(asset.path), asset };
    }
    const file = p.db.prepare('SELECT * FROM project_files WHERE id=?').get(source.id); if (!file) throw new Error('Unknown project file');
    const path = materialPath(root, String(file.path)), name = String(file.name);
    if (file.assetId) {
      const row = p.db.prepare('SELECT * FROM assets WHERE id=?').get(file.assetId);
      if (row && materialPath(root, String(row.path), true) === path) {
        try { return await this.source(projectId, {kind:'asset',id:String(file.assetId)}); }
        catch { /* Ordinary files keep current-byte semantics after an external edit. */ }
      }
    }
    return { path, name };

  }
  // Host-authorized source only. Renderer cannot call this with a free path.
  async publish(projectId: string, source: string, name: string, folder: 'sources'|'generated'|'deliverables'|'.morpho/snapshots', expectedSha256?: string) {
    const p = this.projects.context(projectId), root = p.info.path;
    name = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'material';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name}`;
    const tmpDir = projectPath(root, '.morpho/tmp'); await mkdir(tmpDir, { recursive: true });
    const temp = projectPath(root, `.morpho/tmp/${randomUUID()}`);
    try {
      const version = await stableCopy(source, temp, expectedSha256), meta = await metadata(temp, name);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed during preparation');
      if (folder === '.morpho/snapshots') {
        const existing = p.db.prepare("SELECT * FROM assets WHERE sha256=? AND ownership='snapshot'").all(version.sha256);
        for (const row of existing) { const a = Asset.parse(row); try { await this.source(projectId, { kind: 'asset', id: a.id }); return { asset: a, metadata: meta }; } catch { /* A lost version cannot be reused. */ } }
      }
      const id = randomUUID(), directory = folder === '.morpho/snapshots' ? `${folder}/${id}` : folder;
      await mkdir(projectPath(root, directory), { recursive: true });
      const occupied = new Set(p.db.prepare('SELECT path FROM assets WHERE path LIKE ?').all(`${directory}/%`).map(row => pathKey(String(row.path))));
      const ext = extname(name), stem = basename(name, ext);
      let path: string;
      for (let i = 0;; i++) {
        path = `${directory}/${i ? `${stem} (${i})${ext}` : name}`;
        if (occupied.has(pathKey(path))) continue;
        try { await link(temp, materialPath(root, path, true)); break; }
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
      if (file) {
        const gen = (this.publishGeneration.get(projectId) ?? 0) + 1;
        this.publishGeneration.set(projectId, gen);
        let paths = this.publishedAt.get(projectId);
        if (!paths) { paths = new Map(); this.publishedAt.set(projectId, paths); }
        paths.set(file.path, gen);
      }
      return {asset,metadata:meta,...(file ? {file} : {})};
    } finally { await unlink(temp).catch(() => {}); }
  }
  async publishResult(projectId:string, ids:{objectId:string;assetId:string;digest:string;format:string}, bytes:Buffer|undefined,
    actions:()=>WorkspaceAction[], commit:()=>void) {
    const p=this.projects.context(projectId), root=p.info.path;
    if (!['png','jpeg','webp'].includes(ids.format) || !/^[a-f0-9-]{36}$/.test(ids.assetId)) throw new Error('无效的图像文件身份。');
    const path='generated/'+ids.assetId+'.'+ids.format, actual=materialPath(root,path);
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
    const gen=(this.publishGeneration.get(projectId)??0)+1;
    this.publishGeneration.set(projectId,gen);
    const paths=this.publishedAt.get(projectId)??new Map<string,number>();
    paths.set(path,gen); this.publishedAt.set(projectId,paths);
    await unlink(stage).catch(()=>{});
    return true;
  }
  private async dispatch(r: AssetRequest): Promise<AssetValue> {
    const p = this.projects.context(r.projectId), root = p.info.path;
    if (r.type === 'scan') return { files: await this.scan(r.projectId) };
    if (r.type === 'import') return this.publish(r.projectId, r.path, basename(r.path), 'sources');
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
      return this.publish(r.projectId, s.path, s.name, '.morpho/snapshots', s.asset?.sha256);
    }
    if(r.type === 'resolve' && r.variant === 'original') return {path:s.path,asset:s.asset};
    const stored = s.asset ? p.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(s.asset.id) : undefined;
    const meta = stored ? Metadata.parse(JSON.parse(String(stored.metadata))) : await metadata(s.path, s.name);
    if (r.type === 'read') {
      if (meta.mime.startsWith('image/')) return { metadata: meta, source: r.source };
      if (meta.mime === 'text/markdown') {
        const paragraphs = (await readFile(s.path, 'utf8')).split(/\r?\n\s*\r?\n/), end = Math.min(paragraphs.length, r.start + r.count - 1);
        if (r.start > paragraphs.length) throw new Error('Paragraph out of range');
        let budget = 64000, truncated = end < paragraphs.length;
        const parts = paragraphs.slice(r.start - 1,end).map((text,i) => { const result = text.slice(0,Math.max(0,budget)); budget -= result.length; truncated ||= result.length !== text.length; return { position: r.start+i, text: result }; });
        return { metadata: meta, total: paragraphs.length, start: r.start, end, truncated, parts };
      }
      if(meta.mime!=='application/pdf') throw new Error('该格式请使用交付物预览');
      return {metadata:meta,...await readPdf(s.path,r.start,r.count)};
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
}
