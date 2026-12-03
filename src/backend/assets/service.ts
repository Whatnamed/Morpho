import { deliveryMime } from '../../shared/deliverables';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createReadStream, watch as fsWatch, type FSWatcher } from 'node:fs';
import { open, stat, lstat, mkdir, readdir, unlink, link, rename, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import {
  projectPath,
  materialPath,
  isInternalMaterial,
  internalMaterialPaths,
  temporaryPath,
  cacheDirectory,
  cachePath,
  pathKey,
  safeEntryName,
  relativeDirectoryPath,
  trashEntryPath
} from '../storage/project-paths';
import { ProjectError, transaction } from '../storage/database';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import {
  AssetRequest,
  AssetResult,
  ProjectFile,
  type Source,
  type AssetValue,
  Metadata,
  type AssetEvent,
  type FileTarget,
  type AdoptObjectTarget,
  type FileBindingInfo,
  type BatchOperationItem
} from '../../shared/assets';
import {
  effectiveAssetPath,
  isAssetUnavailable,
  isNestedProjectPath,
  listTrashItems,
  purgeTrashEntries,
  restoreTrashEntry,
  TrashConflictError,
  TrashProtectedError,
  trashTarget,
  type OpenProject,
  type ProtectionProvider
} from './trash';

sharp.cache({ files: 0 });
const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './reader-worker.ts' : './reader-worker.js', import.meta.url));

export async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function readPdf(path: string, start?: number, count?: number, output?: string): Promise<AssetValue> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: { path, start, count, output } });
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('PDF operation timed out')); }, 240_000);
    worker.once('message', value => { clearTimeout(timer); if (value.error) reject(new Error(value.error)); else resolve(value.pages ? { metadata: { mime: 'application/pdf', pages: value.pages } } : value); });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('exit', code => { clearTimeout(timer); if (code) reject(new Error(`PDF worker exited (${code})`)); });
  });
}

export async function metadata(path: string, name: string) {
  const head = await open(path, 'r');
  const signature = Buffer.alloc(8);
  try { await head.read(signature, 0, 8, 0); } finally { await head.close(); }
  if (signature.subarray(0, 5).toString() === '%PDF-') {
    return (await readPdf(path)).metadata!;
  }
  if (/\.md$/i.test(name)) {
    const bytes = await readFile(path);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new Error('Invalid Markdown');
    return { mime: 'text/markdown' };
  }
  const delivery = deliveryMime(name);
  if (delivery && (!delivery.startsWith('image/') || delivery === 'image/svg+xml')) return { mime: delivery };
  const image = await sharp(path).metadata();
  if (!['jpeg', 'png', 'webp', 'tiff', 'gif', 'avif'].includes(image.format)) throw new Error('Unsupported image format');
  const rotated = [5, 6, 7, 8].includes(image.orientation ?? 1);
  return { mime: `image/${image.format}`, width: rotated ? image.height! : image.width!, height: rotated ? image.width! : image.height! };
}

// Copies from one handle and rejects a source changed during the copy.
async function stableCopy(source: string, destination: string, expectedSha256?: string) {
  const input = await open(source, 'r');
  let output: Awaited<ReturnType<typeof open>> | undefined;
  try {
    output = await open(destination, 'wx');
    const before = await input.stat();
    if (!before.isFile()) throw new Error('Not a regular file');
    const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten;
      bytes += bytesRead;
    }
    const after = await input.stat(), current = await stat(source);
    if (before.size !== bytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) {
      throw new Error('Source changed while freezing');
    }
    const sha256 = hash.digest('hex');
    if (expectedSha256 && sha256 !== expectedSha256) throw new Error('Asset changed; copied bytes do not match fixed version');
    await output.sync();
    return { bytes, sha256 };
  } finally {
    await input.close();
    await output?.close();
  }
}

class AssetSaveError extends Error {
  constructor(message: string, readonly publishedPath: string) { super(message); }
}

const statIfPresent = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

type WalkedFile = { path: string; bytes: number; mtime: number; ctime?: number };
type ProjectAssetState = {
  mutationSeq: number;
  scanSeq: number;
  latestCommittedScanSeq: number;
  pathMutationSeq: Map<string, number>;
  directories: string[];
  warnings: string[];
  lastSnapshotDigest: string;
  watcher?: FSWatcher;
  watchActive: boolean;
  watchTimer?: ReturnType<typeof setTimeout>;
  watchScanning: boolean;
  watchRescanNeeded: boolean;
  inFlightFiles: Map<string, number>;
  inFlightAssets: Map<string, number>;
};

export interface AssetServiceOptions {
  onEvent?: (event: AssetEvent) => void;
  protection?: ProtectionProvider;
  watchDebounceMs?: number;
}

export class AssetService {
  private verified = new Map<string, { mtime: number; ctime: number }>();
  private frozen = new Map<string, { projectId: string; root: string; path: string; name: string; sourceFileId?: string; sourceAssetId?: string }>();
  private states = new WeakMap<OpenProject, ProjectAssetState>();
  private projectWatchers = new Map<string, ProjectAssetState>();

  constructor(private projects: ProjectService, private options: AssetServiceOptions = {}) {}

  private stateOf(p: OpenProject): ProjectAssetState {
    let s = this.states.get(p);
    if (!s) {
      s = {
        mutationSeq: 0,
        scanSeq: 0,
        latestCommittedScanSeq: 0,
        pathMutationSeq: new Map(),
        directories: [],
        warnings: [],
        lastSnapshotDigest: '',
        watchActive: false,
        watchScanning: false,
        watchRescanNeeded: false,
        inFlightFiles: new Map(),
        inFlightAssets: new Map()
      };
      this.states.set(p, s);
    }
    return s;
  }

  private bumpPaths(p: OpenProject, paths: string[]) {
    const s = this.stateOf(p);
    const seq = ++s.mutationSeq;
    for (const rel of paths) s.pathMutationSeq.set(pathKey(rel), seq);
    return seq;
  }

  private trackInFlight<T>(p: OpenProject, source: Source, work: () => Promise<T>): Promise<T> {
    const s = this.stateOf(p);
    const map = source.kind === 'file' ? s.inFlightFiles : source.kind === 'asset' ? s.inFlightAssets : undefined;
    if (map) map.set(source.id, (map.get(source.id) ?? 0) + 1);
    return work().finally(() => {
      if (!map) return;
      const next = (map.get(source.id) ?? 1) - 1;
      if (next <= 0) map.delete(source.id);
      else map.set(source.id, next);
    });
  }

  private currentInFlight(p: OpenProject) {
    const s = this.stateOf(p);
    const fileIds = new Set(s.inFlightFiles.keys());
    const assetIds = new Set(s.inFlightAssets.keys());
    for (const f of this.frozen.values()) {
      if (f.projectId !== p.info.id) continue;
      if (f.sourceFileId) fileIds.add(f.sourceFileId);
      if (f.sourceAssetId) assetIds.add(f.sourceAssetId);
    }
    return { fileIds, assetIds };
  }

  watchProject(projectId: string): boolean {
    let p: OpenProject;
    try { p = this.projects.context(projectId); } catch { return false; }
    const s = this.stateOf(p);
    if (s.watcher) return s.watchActive;
    try {
      const watcher = fsWatch(p.info.path, { recursive: true }, (_eventType, filename) => {
        if (this.tryContext(projectId) !== p) {
          this.stopWatcher(s);
          return;
        }
        const rel = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
        if (rel) {
          const lower = rel.toLowerCase();
          if (lower === '.morpho' || lower.startsWith('.morpho/') || (!lower.includes('/') && lower.endsWith('.morpho'))) return;
        }
        this.scheduleWatchScan(projectId, p, s);
      });
      watcher.on('error', () => {
        this.stopWatcher(s);
      });
      s.watcher = watcher;
      s.watchActive = true;
      this.projectWatchers.set(projectId, s);
      return true;
    } catch {
      s.watchActive = false;
      return false;
    }
  }

  private tryContext(projectId: string): OpenProject | null {
    try { return this.projects.context(projectId); } catch { return null; }
  }

  private stopWatcher(s: ProjectAssetState) {
    if (s.watchTimer) { clearTimeout(s.watchTimer); s.watchTimer = undefined; }
    if (s.watcher) {
      try { s.watcher.close(); } catch { /* Ignore close errors. */ }
      s.watcher = undefined;
    }
    s.watchActive = false;
  }

  private scheduleWatchScan(projectId: string, p: OpenProject, s: ProjectAssetState) {
    if (s.watchTimer) clearTimeout(s.watchTimer);
    s.watchTimer = setTimeout(() => {
      s.watchTimer = undefined;
      void this.runWatchScan(projectId, p, s);
    }, this.options.watchDebounceMs ?? 250);
  }

  private async runWatchScan(projectId: string, p: OpenProject, s: ProjectAssetState) {
    if (this.tryContext(projectId) !== p) {
      this.stopWatcher(s);
      return;
    }
    if (s.watchScanning) {
      s.watchRescanNeeded = true;
      return;
    }
    s.watchScanning = true;
    try {
      const beforeDigest = s.lastSnapshotDigest;
      const result = await this.scanDetailed(projectId);
      if (this.tryContext(projectId) !== p) return;
      if (result.digest !== beforeDigest) {
        this.options.onEvent?.({
          type: 'filesChanged',
          projectId,
          files: result.files,
          directories: result.directories,
          watchActive: s.watchActive,
          ...(result.warnings.length ? { warnings: result.warnings } : {})
        });
      }
    } catch {
      // Transient external FS error during watch rescan is tolerated; focus/manual scan reports errors directly.
    } finally {
      s.watchScanning = false;
      if (s.watchRescanNeeded && this.tryContext(projectId) === p) {
        s.watchRescanNeeded = false;
        this.scheduleWatchScan(projectId, p, s);
      }
    }
  }

  async releaseProject(projectId: string) {
    for (const key of this.verified.keys()) if (key.startsWith(projectId + ':')) this.verified.delete(key);
    const watched = this.projectWatchers.get(projectId);
    if (watched) {
      this.stopWatcher(watched);
      this.projectWatchers.delete(projectId);
    }
    const ctx = this.tryContext(projectId);
    if (ctx) this.stopWatcher(this.stateOf(ctx));
    for (const [id, f] of this.frozen) {
      if (f.projectId !== projectId) continue;
      try {
        await unlink(temporaryPath(f.root, f.path));
        this.frozen.delete(id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.frozen.delete(id);
        else console.error('Frozen input cleanup failed', error);
      }
    }
  }

  async request(raw: AssetRequest): Promise<AssetResult> {
    try {
      const request = AssetRequest.parse(raw);
      const context = this.projects.context(request.projectId);
      const value = await this.dispatch(request);
      if (!['import', 'persist', 'relinkExternal'].includes(request.type) && this.projects.context(request.projectId) !== context) {
        throw new Error('Project closed during operation');
      }
      return AssetResult.parse({ ok: true, value });
    } catch (error) {
      return {
        ok: false,
        error: `${raw?.type === 'import' && typeof raw.path === 'string' ? `${basename(raw.path)}: ` : ''}${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof AssetSaveError ? { saveFailed: true, publishedPath: error.publishedPath } : {}),
        ...(error instanceof TrashProtectedError ? { protectedItems: error.protectedItems } : {}),
        ...(error instanceof TrashConflictError ? { conflict: true, suggestedPath: error.suggestedPath } : {})
      };
    }
  }

  private async walkFiles(
    root: string,
    protectedPaths: string[],
    outDirs?: string[],
    unreadableDirs?: string[],
    knownProjects: string[] = []
  ): Promise<WalkedFile[]> {
    const found: WalkedFile[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(projectPath(root, dir), { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (dir && (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY')) {
          unreadableDirs?.push(dir);
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.name.toLowerCase() === '.morpho' || (!dir && entry.name.toLowerCase().endsWith('.morpho'))) continue;
        // projectPath validates realpath containment (escaping symlinks/junctions still throw).
        const actual = projectPath(root, rel);
        if (isInternalMaterial(root, actual, protectedPaths)) continue;
        if (isNestedProjectPath(root, actual, knownProjects)) continue;
        const linkInfo = await lstat(join(root, rel));
        if (linkInfo.isSymbolicLink()) {
          // Never recurse into directory symlinks/junctions; allow valid in-project file symlinks.
          const targetInfo = await stat(actual).catch(() => null);
          if (targetInfo?.isFile()) {
            found.push({ path: rel, bytes: targetInfo.size, mtime: targetInfo.mtimeMs, ctime: targetInfo.ctimeMs });
          }
          continue;
        }
        if (linkInfo.isDirectory()) {
          outDirs?.push(rel);
          await walk(rel);
        } else if (linkInfo.isFile()) {
          found.push({ path: rel, bytes: linkInfo.size, mtime: linkInfo.mtimeMs, ctime: linkInfo.ctimeMs });
        }
      }
    };
    await walk('');
    outDirs?.sort((a, b) => a.localeCompare(b));
    return found;
  }

  private listActiveFiles(p: OpenProject, protectedPaths: string[]): ProjectFile[] {
    const root = p.info.path;
    return p.db
      .prepare("SELECT pf.id,pf.path,pf.name,pf.type,pf.bytes,pf.mtime,COALESCE(m.ctime,0) AS ctime,pf.status,pf.assetId FROM project_files pf LEFT JOIN project_file_meta m ON m.file_id=pf.id WHERE pf.status NOT IN ('trashed','purged') ORDER BY pf.path")
      .all()
      .filter(f => {
        try {
          return !isInternalMaterial(root, projectPath(root, String(f.path)), protectedPaths);
        } catch {
          return false;
        }
      })
      .map(f => ProjectFile.parse(f));
  }

  private snapshotDigest(files: ProjectFile[], directories: string[]) {
    return JSON.stringify({
      d: directories,
      f: files.map(f => [f.id, f.path, f.bytes, f.mtime, f.status, f.assetId])
    });
  }

  async scanDetailed(projectId: string): Promise<{ files: ProjectFile[]; directories: string[]; warnings: string[]; watchActive: boolean; digest: string }> {
    const context = this.projects.context(projectId), root = context.info.path;
    const state = this.stateOf(context);
    const startScanSeq = ++state.scanSeq;
    const startMutationSeq = state.mutationSeq;
    const protectedPaths = internalMaterialPaths(root);
    const knownProjects = this.projects.knownProjectPaths(projectId);
    const walkedDirs: string[] = [];
    const unreadableDirs: string[] = [];
    const found = await this.walkFiles(root, protectedPaths, walkedDirs, unreadableDirs, knownProjects);
    if (this.projects.context(projectId) !== context) throw new Error('Project closed during scan');

    const warnings = unreadableDirs.map(dir => `目录暂时不可读取，已保留原有记录：${dir}`);

    // DB commit-layer protection: a slower/older scan never overwrites a newer committed scan
    // and never returns its uncommitted observations as authoritative.
    if (startScanSeq < state.latestCommittedScanSeq) {
      const files = this.listActiveFiles(context, protectedPaths);
      const digest = this.snapshotDigest(files, state.directories);
      return { files, directories: state.directories, warnings: state.warnings, watchActive: state.watchActive, digest };
    }

    const unreadableKeys = unreadableDirs.map(d => pathKey(`${d}/`));
    const isUnderUnreadable = (rel: string) => {
      const k = pathKey(rel);
      return unreadableKeys.some(prefix => k.startsWith(prefix));
    };

    transaction(context.db, () => {
      if (startScanSeq < state.latestCommittedScanSeq) return;
      const preserved = new Set<string>();
      for (const [k, mutSeq] of state.pathMutationSeq) {
        if (mutSeq > startMutationSeq) preserved.add(k);
      }
      const previousRows = context.db
        .prepare("SELECT pf.*,COALESCE(m.ctime,0) AS ctime FROM project_files pf LEFT JOIN project_file_meta m ON m.file_id=pf.id WHERE pf.status NOT IN ('trashed','purged')")
        .all();
      const previousByKey = new Map(previousRows.map(f => [pathKey(String(f.path)), f]));
      const foundByKey = new Map(found.map(f => [pathKey(f.path), f]));

      for (const [prevKey, prev] of previousByKey) {
        const prevPath = String(prev.path);
        if (preserved.has(prevKey) || isUnderUnreadable(prevPath)) continue;
        if (!foundByKey.has(prevKey)) {
          context.db.prepare("UPDATE project_files SET status='missing' WHERE id=?").run(String(prev.id));
        }
      }

      for (const f of found) {
        const k = pathKey(f.path);
        if (preserved.has(k)) continue;
        const prior = previousByKey.get(k);
        const fCtime = f.ctime ?? 0;
        if (prior) {
          const priorCtime = Number(prior.ctime ?? 0);
          const metaChanged =
            Number(prior.bytes) !== f.bytes ||
            Number(prior.mtime) !== f.mtime ||
            (priorCtime > 0 && fCtime > 0 && priorCtime !== fCtime);
          const status =
            prior.status === 'changed' || metaChanged ? 'changed' : 'available';
          const priorId = String(prior.id);
          context.db
            .prepare('UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status=? WHERE id=?')
            .run(f.path, basename(f.path), extname(f.path).slice(1).toLowerCase(), f.bytes, f.mtime, status, priorId);
          context.db
            .prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime')
            .run(priorId, fCtime);
        } else {
          const newId = randomUUID();
          context.db
            .prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL)')
            .run(newId, f.path, basename(f.path), extname(f.path).slice(1).toLowerCase(), f.bytes, f.mtime, 'available');
          context.db
            .prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime')
            .run(newId, fCtime);
        }
      }

      state.latestCommittedScanSeq = startScanSeq;
      state.mutationSeq++;
      state.directories = walkedDirs;
      state.warnings = warnings;
    });

    const files = this.listActiveFiles(context, protectedPaths);
    const digest = this.snapshotDigest(files, state.directories);
    state.lastSnapshotDigest = digest;
    return { files, directories: state.directories, warnings: state.warnings, watchActive: state.watchActive, digest };
  }

  async scan(projectId: string) {
    return (await this.scanDetailed(projectId)).files;
  }

  async source(projectId: string, source: Source): Promise<{ path: string; name: string; asset?: Asset }> {
    const p = this.projects.context(projectId), root = p.info.path;
    if (source.kind === 'frozen') {
      const f = this.frozen.get(source.id);
      if (!f || f.projectId !== projectId) throw new Error('Frozen input is unavailable');
      return { path: temporaryPath(root, f.path), name: f.name };
    }
    if (source.kind === 'asset') {
      const row = p.db.prepare('SELECT * FROM assets WHERE id=?').get(source.id);
      if (!row) throw new Error('Unknown asset');
      const unavailable = isAssetUnavailable(p.db, source.id);
      if (unavailable === 'purged') throw new Error('资产已永久清理，原字节不可用');
      if (unavailable === 'trashed') throw new Error('资产位于项目回收站中，请先还原后再使用');
      const asset = Asset.parse(row);
      const effRelPath = effectiveAssetPath(p.db, asset.id, asset.path);
      const path = materialPath(root, effRelPath, true);
      const info = await stat(path);
      const key = `${projectId}:${asset.id}`;
      const saved = this.verified.get(key) ?? p.db.prepare('SELECT mtime,ctime FROM asset_metadata WHERE asset_id=?').get(asset.id);
      if (info.size !== asset.bytes) throw new Error('Asset changed; fixed version unavailable');
      if (!saved || info.mtimeMs !== saved.mtime || info.ctimeMs !== saved.ctime) {
        if ((await hashFile(path)) !== asset.sha256) throw new Error('Asset changed; fixed version unavailable');
        this.verified.set(key, { mtime: info.mtimeMs, ctime: info.ctimeMs });
      }
      return { path, name: basename(effRelPath), asset: { ...asset, path: effRelPath } };
    }
    const file = p.db.prepare('SELECT * FROM project_files WHERE id=?').get(source.id);
    if (!file) throw new Error('Unknown project file');
    if (file.status === 'trashed') throw new Error('文件位于项目回收站中，请先还原后再访问');
    if (file.status === 'purged') throw new Error('文件已永久清理，无法访问');
    const path = materialPath(root, String(file.path)), name = String(file.name);
    if (file.assetId) {
      const row = p.db.prepare('SELECT * FROM assets WHERE id=?').get(file.assetId);
      if (row) {
        const effRelPath = effectiveAssetPath(p.db, String(row.id), String(row.path));
        if (pathKey(materialPath(root, effRelPath, true)) === pathKey(path)) {
          try { return await this.source(projectId, { kind: 'asset', id: String(file.assetId) }); }
          catch { /* Ordinary files keep current-byte semantics after an external edit. */ }
        }
      }
    }
    return { path, name };
  }

  // Host-authorized source only. Renderer cannot call this with a free path.
  async publish(projectId: string, source: string, name: string, folder: 'sources' | 'generated' | 'deliverables' | '.morpho/snapshots', expectedSha256?: string) {
    const p = this.projects.context(projectId), root = p.info.path;
    name = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'material';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name}`;
    const tmpDir = projectPath(root, '.morpho/tmp');
    await mkdir(tmpDir, { recursive: true });
    const temp = projectPath(root, `.morpho/tmp/${randomUUID()}`);
    try {
      const version = await stableCopy(source, temp, expectedSha256), meta = await metadata(temp, name);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed during preparation');
      if (folder === '.morpho/snapshots') {
        const existing = p.db.prepare("SELECT * FROM assets WHERE sha256=? AND ownership='snapshot'").all(version.sha256);
        for (const row of existing) {
          const a = Asset.parse(row);
          try { await this.source(projectId, { kind: 'asset', id: a.id }); return { asset: a, metadata: meta }; }
          catch { /* A lost or purged version cannot be reused. */ }
        }
      }
      const id = randomUUID(), directory = folder === '.morpho/snapshots' ? `${folder}/${id}` : folder;
      await mkdir(projectPath(root, directory), { recursive: true });
      const occupied = new Set([
        ...p.db.prepare('SELECT path FROM assets WHERE path LIKE ?').all(`${directory}/%`).map(row => pathKey(String(row.path))),
        ...p.db.prepare('SELECT current_path AS path FROM asset_state WHERE current_path LIKE ?').all(`${directory}/%`).map(row => pathKey(String(row.path)))
      ]);
      const ext = extname(name), stem = basename(name, ext);
      let path: string;
      for (let i = 0; ; i++) {
        path = `${directory}/${i ? `${stem} (${i})${ext}` : name}`;
        if (occupied.has(pathKey(path))) continue;
        try { await link(temp, materialPath(root, path, true)); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      await unlink(temp);
      const actual = materialPath(root, path, true), info = await stat(actual);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed before registration');
      const asset: Asset = { id, path, ownership: folder === 'sources' ? 'user_file' : folder === '.morpho/snapshots' ? 'snapshot' : 'morpho_output', ...version, mime: meta.mime };
      const existingFile = p.db.prepare("SELECT id FROM project_files WHERE path=? AND status NOT IN ('trashed','purged')").get(path);
      const file = folder === '.morpho/snapshots'
        ? undefined
        : ProjectFile.parse({
            id: existingFile?.id ?? randomUUID(),
            path,
            name: basename(path),
            type: extname(path).slice(1).toLowerCase(),
            bytes: info.size,
            mtime: info.mtimeMs,
            ctime: info.ctimeMs,
            status: 'available',
            assetId: id
          });
      try {
        p.workspace.execute({ type: 'batch', actions: [{ type: 'asset', asset }] }, new Map([[id, { asset, mtime: info.mtimeMs, metadata: meta, ctime: info.ctimeMs, file }]]));
      } catch (error) {
        const message = `保存失败：文件已发布到 ${path}，尚未登记资产；${error instanceof Error ? error.message : String(error)}`;
        this.projects.recordAssetFailure(projectId, path, message);
        throw new AssetSaveError(message, path);
      }
      if (file) this.bumpPaths(p, [file.path]);
      return { asset, metadata: meta, ...(file ? { file } : {}) };
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async publishResult(
    projectId: string,
    ids: { objectId: string; assetId: string; digest: string; format: string },
    bytes: Buffer | undefined,
    actions: () => WorkspaceAction[],
    commit: () => void
  ) {
    const p = this.projects.context(projectId), root = p.info.path;
    if (!['png', 'jpeg', 'webp'].includes(ids.format) || !/^[a-f0-9-]{36}$/.test(ids.assetId)) throw new Error('无效的图像文件身份。');
    const path = 'generated/' + ids.assetId + '.' + ids.format, actual = materialPath(root, path);
    const tmp = projectPath(root, '.morpho/tmp'), stage = join(tmp, ids.assetId);
    const info = await statIfPresent(actual), staged = await statIfPresent(stage);
    if (!info) {
      if (!staged?.isFile() || (await hashFile(stage)) !== ids.digest) {
        if (!bytes) return false;
        if (createHash('sha256').update(bytes).digest('hex') !== ids.digest) throw new Error('已保存的结果字节与原任务不符。');
        await mkdir(tmp, { recursive: true });
        const temp = temporaryPath(root, '.morpho/tmp/' + randomUUID());
        const fd = await open(temp, 'wx');
        try {
          try { await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
          await rename(temp, stage);
        } finally { await unlink(temp).catch(() => {}); }
      }
      await mkdir(projectPath(root, 'generated'), { recursive: true });
      await link(stage, actual);
    }
    const published = await lstat(actual), proof = await statIfPresent(stage);
    if (!published.isFile() || !proof?.isFile() || published.ino !== proof.ino || published.dev !== proof.dev || (await hashFile(actual)) !== ids.digest) {
      throw new Error('结果路径已被其他文件占用。');
    }
    const meta = await metadata(actual, path);
    if (meta.mime !== 'image/' + ids.format) throw new Error('已保存的结果格式与原任务不符。');
    const asset: Asset = { id: ids.assetId, path, mime: meta.mime, bytes: published.size, sha256: ids.digest, ownership: 'morpho_output' };
    if (this.projects.context(projectId) !== p) throw new Error('项目已关闭。');
    const file = ProjectFile.parse({
      id: p.db.prepare("SELECT id FROM project_files WHERE path=? AND status NOT IN ('trashed','purged')").get(path)?.id ?? randomUUID(),
      path,
      name: basename(path),
      type: ids.format,
      bytes: published.size,
      mtime: published.mtimeMs,
      ctime: published.ctimeMs,
      status: 'available',
      assetId: ids.assetId
    });
    p.workspace.execute(
      { type: 'batch', actions: [{ type: 'asset', asset }, ...actions()] },
      new Map([[asset.id, { asset, mtime: published.mtimeMs, ctime: published.ctimeMs, metadata: meta, file }]]),
      { objectId: ids.objectId, register: commit }
    );
    this.bumpPaths(p, [path]);
    await unlink(stage).catch(() => {});
    return true;
  }

  private async verifyAssetMatchesFile(p: OpenProject, assetId: string, relPath: string, actual: string): Promise<Asset | null> {
    const row = p.db.prepare('SELECT * FROM assets WHERE id=?').get(assetId);
    if (!row) return null;
    if (isAssetUnavailable(p.db, assetId)) return null;
    const asset = Asset.parse(row);
    const effPath = effectiveAssetPath(p.db, asset.id, asset.path);
    if (pathKey(effPath) !== pathKey(relPath)) return null;
    const info = await statIfPresent(actual);
    if (!info?.isFile() || info.size !== asset.bytes) return null;
    if ((await hashFile(actual)) !== asset.sha256) return null;
    return asset;
  }

  private checkDestinationCollision(p: OpenProject, dstRel: string, excludePaths: Set<string>, isDirectory: boolean) {
    const dstKey = pathKey(dstRel);
    const activeFiles = p.db.prepare("SELECT path FROM project_files WHERE status NOT IN ('trashed','purged')").all();
    for (const r of activeFiles) {
      const k = pathKey(String(r.path));
      if (excludePaths.has(k)) continue;
      if (k === dstKey || (isDirectory && k.startsWith(`${dstKey}/`)) || dstKey.startsWith(`${k}/`)) {
        throw new ProjectError('invalid', `目标路径已存在冲突：${dstRel}`);
      }
    }
    const activeAssets = p.db.prepare('SELECT current_path FROM asset_state WHERE current_path IS NOT NULL').all();
    for (const r of activeAssets) {
      const k = pathKey(String(r.current_path));
      if (excludePaths.has(k)) continue;
      if (k === dstKey || (isDirectory && k.startsWith(`${dstKey}/`))) {
        throw new ProjectError('invalid', `目标路径已被已登记资产占用：${dstRel}`);
      }
    }
  }

  private async moveSingleTarget(p: OpenProject, target: FileTarget, dstRel: string) {
    const root = p.info.path;
    const db = p.db;
    const knownProjects = this.projects.knownProjectPaths(p.info.id);
    const protectedPaths = internalMaterialPaths(root);
    const cleanDst = dstRel.replace(/^\/+|\/+$/g, '');
    if (!cleanDst) throw new ProjectError('invalid', '目标路径无效');
    for (const seg of cleanDst.split('/')) safeEntryName(seg);
    const dstActual = materialPath(root, cleanDst, false);
    if (isInternalMaterial(root, dstActual, protectedPaths) || isNestedProjectPath(root, dstActual, knownProjects)) {
      throw new ProjectError('invalid', '目标路径指向受保护位置或其他项目');
    }

    if (target.kind === 'file') {
      const row = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(target.fileId);
      if (!row) throw new ProjectError('invalid', '源文件不存在或已移入回收站');
      const srcRel = String(row.path);
      if (srcRel === cleanDst) return;
      const srcActual = materialPath(root, srcRel, false);
      const srcInfo = await statIfPresent(srcActual);
      if (!srcInfo || srcInfo.isSymbolicLink() || !srcInfo.isFile()) throw new ProjectError('invalid', '源文件不存在或不是普通文件');
      const caseOnly = pathKey(srcRel) === pathKey(cleanDst);
      if (!caseOnly) {
        if (await statIfPresent(dstActual)) throw new ProjectError('invalid', `目标已存在，未覆盖：${cleanDst}`);
        this.checkDestinationCollision(p, cleanDst, new Set([pathKey(srcRel)]), false);
      }

      const verifiedAsset = row.assetId ? await this.verifyAssetMatchesFile(p, String(row.assetId), srcRel, srcActual) : null;
      await mkdir(dirname(dstActual), { recursive: true });
      await rename(srcActual, dstActual);
      const afterInfo = await stat(dstActual);
      const now = Date.now();
      try {
        transaction(db, () => {
          db.prepare('UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,assetId=? WHERE id=?').run(
            cleanDst,
            basename(cleanDst),
            extname(cleanDst).slice(1).toLowerCase(),
            afterInfo.size,
            afterInfo.mtimeMs,
            verifiedAsset ? verifiedAsset.id : null,
            target.fileId
          );
          db.prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime').run(target.fileId, afterInfo.ctimeMs);
          if (verifiedAsset) {
            db.prepare(
              `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,?,NULL,NULL,?)
               ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path,updated_at=excluded.updated_at`
            ).run(verifiedAsset.id, cleanDst, now);
          }
        });
      } catch (error) {
        if (caseOnly) {
          await rename(dstActual, srcActual).catch(() => {
            this.projects.recordAssetFailure(p.info.id, cleanDst, `文件改名提交失败且未能恢复：${cleanDst}`);
          });
        } else if (!(await statIfPresent(srcActual))) {
          await rename(dstActual, srcActual).catch(() => {
            this.projects.recordAssetFailure(p.info.id, cleanDst, `文件移动提交失败且未能移回原路径，当前位于 ${cleanDst}`);
          });
        } else {
          this.projects.recordAssetFailure(p.info.id, cleanDst, `文件移动提交失败，原位置已出现新文件，移动后的文件保留在 ${cleanDst}`);
        }
        throw new AssetSaveError(error instanceof Error ? error.message : String(error), cleanDst);
      }
      if (verifiedAsset) this.verified.delete(`${p.info.id}:${verifiedAsset.id}`);
      this.bumpPaths(p, [srcRel, cleanDst]);
      return;
    }

    // Directory rename/move
    const srcRel = target.path.replace(/^\/+|\/+$/g, '');
    if (!srcRel) throw new ProjectError('invalid', '不能移动或重命名项目根目录');
    if (srcRel === cleanDst) return;
    if (pathKey(cleanDst).startsWith(`${pathKey(srcRel)}/`)) {
      throw new ProjectError('invalid', '不能将文件夹移动到自身或其子目录中');
    }
    const srcActual = relativeDirectoryPath(root, srcRel);
    const srcInfo = await statIfPresent(srcActual);
    if (!srcInfo || srcInfo.isSymbolicLink() || !srcInfo.isDirectory()) throw new ProjectError('invalid', '源文件夹不存在或无效');
    if (isInternalMaterial(root, srcActual, protectedPaths) || isNestedProjectPath(root, srcActual, knownProjects)) {
      throw new ProjectError('invalid', '不能移动内部目录或其他已知项目');
    }

    const prefixKey = pathKey(`${srcRel}/`);
    const activeRows = db.prepare("SELECT * FROM project_files WHERE status NOT IN ('trashed','purged')").all();
    const affected = activeRows.filter(r => pathKey(String(r.path)).startsWith(prefixKey));
    const exclude = new Set([pathKey(srcRel), ...affected.map(r => pathKey(String(r.path)))]);
    const caseOnly = pathKey(srcRel) === pathKey(cleanDst);
    if (!caseOnly) {
      if (await statIfPresent(dstActual)) throw new ProjectError('invalid', `目标文件夹已存在，未覆盖：${cleanDst}`);
      this.checkDestinationCollision(p, cleanDst, exclude, true);
    }

    const verifiedMap = new Map<string, Asset | null>();
    for (const row of affected) {
      const fRel = String(row.path);
      if (row.assetId) {
        verifiedMap.set(String(row.id), await this.verifyAssetMatchesFile(p, String(row.assetId), fRel, materialPath(root, fRel, false)));
      }
    }

    await mkdir(dirname(dstActual), { recursive: true });
    await rename(srcActual, dstActual);
    const now = Date.now();
    const mutatedPaths = [srcRel, cleanDst];
    try {
      transaction(db, () => {
        for (const row of affected) {
          const oldRel = String(row.path);
          const newRel = `${cleanDst}${oldRel.slice(srcRel.length)}`;
          const verifiedAsset = verifiedMap.get(String(row.id)) ?? null;
          db.prepare('UPDATE project_files SET path=?,name=?,assetId=? WHERE id=?').run(
            newRel,
            basename(newRel),
            verifiedAsset ? verifiedAsset.id : null,
            String(row.id)
          );
          if (verifiedAsset) {
            db.prepare(
              `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,?,NULL,NULL,?)
               ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path,updated_at=excluded.updated_at`
            ).run(verifiedAsset.id, newRel, now);
          }
          mutatedPaths.push(oldRel, newRel);
        }
      });
    } catch (error) {
      if (caseOnly) {
        await rename(dstActual, srcActual).catch(() => {
          this.projects.recordAssetFailure(p.info.id, cleanDst, `文件夹改名提交失败且未能恢复：${cleanDst}`);
        });
      } else if (!(await statIfPresent(srcActual))) {
        await rename(dstActual, srcActual).catch(() => {
          this.projects.recordAssetFailure(p.info.id, cleanDst, `文件夹移动提交失败且未能移回原路径，当前位于 ${cleanDst}`);
        });
      } else {
        this.projects.recordAssetFailure(p.info.id, cleanDst, `文件夹移动提交失败，原位置已出现新内容，目录保留在 ${cleanDst}`);
      }
      throw new AssetSaveError(error instanceof Error ? error.message : String(error), cleanDst);
    }
    this.bumpPaths(p, mutatedPaths);
  }

  private async findFileBindings(p: OpenProject, fileId: string): Promise<FileBindingInfo[]> {
    const db = p.db;
    const fileRow = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(fileId);
    if (!fileRow) throw new ProjectError('invalid', '项目文件不存在或已在回收站中');
    const activeObjects = db
      .prepare('SELECT id,kind,head_revision_id,row_version FROM objects WHERE active=1 AND trashed_at IS NULL AND purged_at IS NULL')
      .all();
    const out: FileBindingInfo[] = [];
    for (const obj of activeObjects) {
      const revId = String(obj.head_revision_id);
      const revFiles = db.prepare('SELECT file_id FROM revision_files WHERE revision_id=?').all(revId);
      const revAssets = db.prepare('SELECT asset_id,role FROM revision_assets WHERE revision_id=?').all(revId);
      const linkedByFile = revFiles.some(r => String(r.file_id) === fileId);
      const linkedByAsset = Boolean(fileRow.assetId) && revAssets.some(r => String(r.asset_id) === String(fileRow.assetId));
      if (!linkedByFile && !linkedByAsset) continue;

      let hasOldBytes = false;
      const primaryAssetRef = revAssets.find(r => String(r.role) === 'entry') ?? revAssets[0];
      if (primaryAssetRef) {
        const aId = String(primaryAssetRef.asset_id);
        try {
          await this.source(p.info.id, { kind: 'asset', id: aId });
          hasOldBytes = true;
        } catch {
          const aRow = db.prepare('SELECT sha256 FROM assets WHERE id=?').get(aId);
          if (aRow) {
            const snaps = db.prepare("SELECT id FROM assets WHERE sha256=? AND ownership='snapshot'").all(String(aRow.sha256));
            for (const snap of snaps) {
              try { await this.source(p.info.id, { kind: 'asset', id: String(snap.id) }); hasOldBytes = true; break; } catch { /* continue */ }
            }
          }
        }
      }
      const titleRow = db.prepare("SELECT json_extract(content,'$.title') AS title FROM revisions WHERE id=?").get(revId);
      out.push({
        objectId: String(obj.id),
        kind: String(obj.kind) as FileBindingInfo['kind'],
        title: String(titleRow?.title ?? ''),
        rowVersion: Number(obj.row_version),
        headRevisionId: revId,
        hasOldBytes
      });
    }
    return out;
  }

  private async adoptVersion(p: OpenProject, fileId: string, targets: AdoptObjectTarget[]) {
    const db = p.db;
    const root = p.info.path;
    const fileRow = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(fileId);
    if (!fileRow) throw new ProjectError('invalid', '项目文件不存在或已移入回收站');
    const relPath = String(fileRow.path);
    const actual = materialPath(root, relPath, false);
    const info = await statIfPresent(actual);
    if (!info?.isFile()) throw new ProjectError('invalid', '源文件当前缺失，请先重新关联或恢复文件');

    const fullStat = await stat(actual);
    const currentHash = await hashFile(actual);
    const bindings = await this.findFileBindings(p, fileId);
    const bindingMap = new Map(bindings.map(b => [b.objectId, b]));

    const adoptedObjectIds: string[] = [];
    if (targets.length > 0) {
      const meta = await metadata(actual, basename(relPath));
      // Persist an immutable snapshot for the newly adopted bytes without touching historical asset records.
      const snap = await this.publish(p.info.id, actual, basename(relPath), '.morpho/snapshots', currentHash);
      const actions: WorkspaceAction[] = [];
      for (const target of targets) {
        const bound = bindingMap.get(target.objectId);
        if (!bound) throw new ProjectError('invalid', `对象未绑定此文件：${target.objectId}`);
        const obj = p.workspace.object(target.objectId);
        const prevRev = p.workspace.revision(obj.headRevisionId);
        const primaryRole = obj.kind === 'deliverable' ? 'entry' : 'original';
        const nextAssets = [
          { assetId: snap.asset.id, role: primaryRole },
          ...prevRev.assets.filter(a => a.role !== primaryRole)
        ];
        const nextFiles = prevRev.files.some(f => f.fileId === fileId)
          ? prevRev.files
          : [{ fileId, role: obj.kind === 'deliverable' ? 'entry' : 'source' }, ...prevRev.files];
        actions.push({
          type: 'edit',
          objectId: target.objectId,
          revisionId: randomUUID(),
          expectedRowVersion: target.expectedRowVersion,
          content: prevRev.content,
          assets: nextAssets,
          files: nextFiles,
          inputs: [{ revisionId: prevRev.id, purpose: 'adopted_version', intent: 'derived_from' }]
        });
        adoptedObjectIds.push(target.objectId);
      }
      if (meta && actions.length) {
        p.workspace.execute({ type: 'batch', actions });
      }
    }

    const adoptedSet = new Set(adoptedObjectIds);
    const remainingObjectIds = bindings.filter(b => !adoptedSet.has(b.objectId)).map(b => b.objectId);
    let keepAssetId: string | null = null;
    if (fileRow.assetId) {
      const aRow = db.prepare('SELECT sha256 FROM assets WHERE id=?').get(String(fileRow.assetId));
      if (aRow && String(aRow.sha256) === currentHash) keepAssetId = String(fileRow.assetId);
    }

    transaction(db, () => {
      db.prepare('UPDATE project_files SET bytes=?,mtime=?,status=?,assetId=? WHERE id=?').run(
        fullStat.size,
        fullStat.mtimeMs,
        remainingObjectIds.length === 0 ? 'available' : 'changed',
        keepAssetId,
        fileId
      );
      db.prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime').run(fileId, fullStat.ctimeMs);
    });
    this.bumpPaths(p, [relPath]);
    const updatedRow = db.prepare('SELECT pf.id,pf.path,pf.name,pf.type,pf.bytes,pf.mtime,COALESCE(m.ctime,0) AS ctime,pf.status,pf.assetId FROM project_files pf LEFT JOIN project_file_meta m ON m.file_id=pf.id WHERE pf.id=?').get(fileId)!;
    const protectedPaths = internalMaterialPaths(root);
    return {
      file: ProjectFile.parse(updatedRow),
      files: this.listActiveFiles(p, protectedPaths),
      adoptedObjectIds,
      remainingObjectIds
    };
  }

  private async relinkToProjectFile(p: OpenProject, missingFileId: string, targetFileId: string, explicitTargets?: AdoptObjectTarget[]) {
    const db = p.db;
    const root = p.info.path;
    if (missingFileId === targetFileId) throw new ProjectError('invalid', '请选择不同的目标文件');
    const missingRow = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(missingFileId);
    const targetRow = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(targetFileId);
    if (!missingRow) throw new ProjectError('invalid', '缺失文件记录不存在');
    if (!targetRow || targetRow.status === 'missing') throw new ProjectError('invalid', '所选目标文件不可用');

    const targetRel = String(targetRow.path);
    const targetActual = materialPath(root, targetRel, false);
    const targetInfo = await statIfPresent(targetActual);
    if (!targetInfo?.isFile()) throw new ProjectError('invalid', '目标文件在磁盘上不存在');

    const targetMeta = await metadata(targetActual, basename(targetRel));
    const targetHash = await hashFile(targetActual);
    const bindings = await this.findFileBindings(p, missingFileId);

    // Validate type compatibility for any affected content objects.
    const targetsToUpdate: AdoptObjectTarget[] = explicitTargets
      ? explicitTargets
      : bindings.map(b => ({ objectId: b.objectId, expectedRowVersion: b.rowVersion }));
    const bindingMap = new Map(bindings.map(b => [b.objectId, b]));
    for (const t of targetsToUpdate) {
      const bound = bindingMap.get(t.objectId);
      if (!bound) throw new ProjectError('invalid', '对象未绑定此缺失文件');
      if (bound.kind === 'image' && !targetMeta.mime.startsWith('image/')) {
        throw new ProjectError('invalid', `类型不匹配：图片对象「${bound.title}」不能重新关联到 ${targetMeta.mime}`);
      }
      if (bound.kind === 'document' && targetMeta.mime !== 'application/pdf' && targetMeta.mime !== 'text/markdown') {
        throw new ProjectError('invalid', `类型不匹配：文档对象「${bound.title}」不能重新关联到 ${targetMeta.mime}`);
      }
      if (bound.kind === 'deliverable' && targetMeta.mime !== 'text/html') {
        throw new ProjectError('invalid', `类型不匹配：交付物「${bound.title}」只能关联 HTML 文件`);
      }
    }

    // Determine whether the replacement file has identical fixed bytes to the original asset.
    let sameBytes = false;
    let restoredAssetId: string | null = null;
    if (missingRow.assetId) {
      const oldAssetRow = db.prepare('SELECT * FROM assets WHERE id=?').get(String(missingRow.assetId));
      if (oldAssetRow && String(oldAssetRow.sha256) === targetHash && !isAssetUnavailable(db, String(oldAssetRow.id))) {
        sameBytes = true;
        restoredAssetId = String(oldAssetRow.id);
      }
    }

    let revisionAssetId: string | null = restoredAssetId;
    if (!sameBytes && targetsToUpdate.length > 0) {
      if (targetRow.assetId) {
        const verified = await this.verifyAssetMatchesFile(p, String(targetRow.assetId), targetRel, targetActual);
        if (verified) revisionAssetId = verified.id;
      }
      if (!revisionAssetId) {
        const snap = await this.publish(p.info.id, targetActual, basename(targetRel), '.morpho/snapshots', targetHash);
        revisionAssetId = snap.asset.id;
      }
    }

    if (sameBytes && restoredAssetId) {
      const now = Date.now();
      transaction(db, () => {
        db.prepare(
          `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,?,NULL,NULL,?)
           ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path,trashed_at=NULL,updated_at=excluded.updated_at`
        ).run(restoredAssetId, targetRel, now);
        if (!targetRow.assetId) {
          db.prepare('UPDATE project_files SET assetId=? WHERE id=?').run(restoredAssetId, targetFileId);
        }
      });
      this.verified.delete(`${p.info.id}:${restoredAssetId}`);
    }

    const adoptedObjectIds: string[] = [];
    if (targetsToUpdate.length > 0) {
      const actions: WorkspaceAction[] = [];
      for (const t of targetsToUpdate) {
        const obj = p.workspace.object(t.objectId);
        const prevRev = p.workspace.revision(obj.headRevisionId);
        const primaryRole = obj.kind === 'deliverable' ? 'entry' : 'original';
        const fileRole = obj.kind === 'deliverable' ? 'entry' : 'source';
        const nextAssets = revisionAssetId
          ? [{ assetId: revisionAssetId, role: primaryRole }, ...prevRev.assets.filter(a => a.role !== primaryRole)]
          : prevRev.assets;
        const nextFiles = [
          { fileId: targetFileId, role: fileRole },
          ...prevRev.files.filter(f => f.fileId !== missingFileId && f.fileId !== targetFileId)
        ];
        actions.push({
          type: 'edit',
          objectId: t.objectId,
          revisionId: randomUUID(),
          expectedRowVersion: t.expectedRowVersion,
          content: prevRev.content,
          assets: nextAssets,
          files: nextFiles,
          inputs: [{ revisionId: prevRev.id, purpose: 'relinked_source', intent: 'derived_from' }]
        });
        adoptedObjectIds.push(t.objectId);
      }
      p.workspace.execute({ type: 'batch', actions });
    }

    // If missingFileId is no longer referenced by any historical revision_files, clean up its dangling missing index entry.
    // If referenced historically, keep it as a historical record (never rewrite historical revision_files or duplicate paths!).
    const hasHistoricalFileRef = Boolean(db.prepare('SELECT 1 FROM revision_files WHERE file_id=? LIMIT 1').get(missingFileId));
    if (!hasHistoricalFileRef) {
      transaction(db, () => {
        db.prepare('DELETE FROM project_files WHERE id=?').run(missingFileId);
      });
    }

    this.bumpPaths(p, [String(missingRow.path), targetRel]);
    const relinkedRow = db.prepare('SELECT pf.id,pf.path,pf.name,pf.type,pf.bytes,pf.mtime,COALESCE(m.ctime,0) AS ctime,pf.status,pf.assetId FROM project_files pf LEFT JOIN project_file_meta m ON m.file_id=pf.id WHERE pf.id=?').get(targetFileId)!;
    const protectedPaths = internalMaterialPaths(root);
    return {
      relinkedFile: ProjectFile.parse(relinkedRow),
      sameBytes,
      adoptedObjectIds,
      files: this.listActiveFiles(p, protectedPaths)
    };
  }

  private async resolveTrashThumb(p: OpenProject, trashId: string): Promise<string> {
    const row = p.db.prepare('SELECT kind,item_type,trash_path,asset_id FROM trash_items WHERE id=?').get(trashId);
    if (!row) throw new ProjectError('invalid', '回收站条目不存在');
    const root = p.info.path;
    const kind = String(row.kind);
    let sourcePath: string;
    let versionKey: string;
    if (kind === 'file') {
      if (!row.trash_path) throw new ProjectError('invalid', '回收站文件已缺失');
      const subName = String(row.trash_path).slice(`.morpho/trash/${trashId}/`.length);
      sourcePath = trashEntryPath(root, trashId, subName);
      const info = await stat(sourcePath);
      if (!info.isFile()) throw new ProjectError('invalid', '无法预览非文件条目');
      const meta = await metadata(sourcePath, subName);
      if (!meta.mime.startsWith('image/')) throw new ProjectError('invalid', '该文件不支持缩略图预览');
      versionKey = createHash('sha256').update(`trash:${trashId}:${info.size}:${info.mtimeMs}`).digest('hex');
    } else if (kind === 'object' && row.asset_id) {
      const resolved = await this.source(p.info.id, { kind: 'asset', id: String(row.asset_id) });
      const meta = await metadata(resolved.path, resolved.name);
      if (!meta.mime.startsWith('image/')) throw new ProjectError('invalid', '该对象不支持缩略图预览');
      sourcePath = resolved.path;
      versionKey = resolved.asset!.sha256;
    } else {
      throw new ProjectError('invalid', '该回收站条目没有可预览缩略图');
    }
    const directory = cacheDirectory(root);
    await mkdir(directory, { recursive: true });
    const cacheName = `${versionKey}-thumb-1.png`;
    const cached = cachePath(root, cacheName);
    try { await stat(cached); return cached; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = cachePath(root, `${randomUUID()}.tmp`);
    try {
      await sharp(sourcePath).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).png().toFile(temporary);
      try { await link(temporary, cachePath(root, cacheName)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      return cachePath(root, cacheName);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  private async dispatch(r: AssetRequest): Promise<AssetValue> {
    const p = this.projects.context(r.projectId), root = p.info.path;
    if (r.type === 'scan') {
      const res = await this.scanDetailed(r.projectId);
      return {
        files: res.files,
        directories: res.directories,
        watchActive: res.watchActive,
        ...(res.warnings.length ? { warnings: res.warnings } : {})
      };
    }
    if (r.type === 'import') return this.publish(r.projectId, r.path, basename(r.path), 'sources');

    if (r.type === 'createFolder') {
      const name = safeEntryName(r.name);
      const parentRel = r.parentDir.replace(/^\/+|\/+$/g, '');
      const parentActual = relativeDirectoryPath(root, parentRel);
      const parentInfo = await statIfPresent(parentActual);
      if (!parentInfo || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        throw new ProjectError('invalid', '父目录不存在或无效');
      }
      const newRel = parentRel ? `${parentRel}/${name}` : name;
      const newActual = materialPath(root, newRel, false);
      if (await statIfPresent(newActual)) throw new ProjectError('invalid', `同名文件或文件夹已存在：${newRel}`);
      await mkdir(newActual);
      this.bumpPaths(p, [newRel]);
      const res = await this.scanDetailed(r.projectId);
      return { files: res.files, directories: res.directories, watchActive: res.watchActive };
    }

    if (r.type === 'renameEntry') {
      const newName = safeEntryName(r.newName);
      let currentRel: string;
      if (r.target.kind === 'file') {
        const row = p.db.prepare("SELECT path FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(r.target.fileId);
        if (!row) throw new ProjectError('invalid', '目标文件不存在');
        currentRel = String(row.path);
      } else {
        currentRel = r.target.path.replace(/^\/+|\/+$/g, '');
      }
      const parentRel = currentRel.includes('/') ? currentRel.slice(0, currentRel.lastIndexOf('/')) : '';
      const dstRel = parentRel ? `${parentRel}/${newName}` : newName;
      await this.moveSingleTarget(p, r.target, dstRel);
      const res = await this.scanDetailed(r.projectId);
      return { files: res.files, directories: res.directories, watchActive: res.watchActive };
    }

    if (r.type === 'moveEntries') {
      const dstDir = r.destinationDir.replace(/^\/+|\/+$/g, '');
      const dstActual = relativeDirectoryPath(root, dstDir);
      const dstInfo = await statIfPresent(dstActual);
      if (!dstInfo || dstInfo.isSymbolicLink() || !dstInfo.isDirectory()) {
        throw new ProjectError('invalid', '目标目录不存在或无效');
      }
      const batchResults: BatchOperationItem[] = [];
      for (const target of r.targets) {
        let label = target.kind === 'directory' ? target.path : target.fileId;
        try {
          let srcRel: string;
          if (target.kind === 'file') {
            const row = p.db.prepare("SELECT path,name FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(target.fileId);
            if (!row) throw new ProjectError('invalid', '文件不存在或已移入回收站');
            srcRel = String(row.path);
            label = srcRel;
          } else {
            srcRel = target.path.replace(/^\/+|\/+$/g, '');
            label = srcRel;
          }
          const targetRel = dstDir ? `${dstDir}/${basename(srcRel)}` : basename(srcRel);
          await this.moveSingleTarget(p, target, targetRel);
          batchResults.push({ label, ok: true });
        } catch (error) {
          batchResults.push({ label, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      const res = await this.scanDetailed(r.projectId);
      return { batchResults, files: res.files, directories: res.directories, watchActive: res.watchActive };
    }

    if (r.type === 'fileBindings') {
      const fileRow = p.db.prepare("SELECT pf.id,pf.path,pf.name,pf.type,pf.bytes,pf.mtime,COALESCE(m.ctime,0) AS ctime,pf.status,pf.assetId FROM project_files pf LEFT JOIN project_file_meta m ON m.file_id=pf.id WHERE pf.id=? AND pf.status NOT IN ('trashed','purged')").get(r.fileId);
      if (!fileRow) throw new ProjectError('invalid', '项目文件不存在');
      const bindings = await this.findFileBindings(p, r.fileId);
      return { file: ProjectFile.parse(fileRow), bindings };
    }

    if (r.type === 'adoptVersion') {
      return this.adoptVersion(p, r.fileId, r.targets);
    }

    if (r.type === 'relinkFile') {
      return this.relinkToProjectFile(p, r.fileId, r.targetFileId, r.targets);
    }

    if (r.type === 'relinkExternal') {
      const published = await this.publish(r.projectId, r.sourcePath, basename(r.sourcePath), 'sources');
      if (!published.file) throw new ProjectError('invalid', '导入外部文件失败');
      return this.relinkToProjectFile(p, r.fileId, published.file.id, r.targets);
    }

    if (r.type === 'trashEntries') {
      const knownProjects = this.projects.knownProjectPaths(r.projectId);
      const batchResults: BatchOperationItem[] = [];
      const protectedItems = [];
      for (const target of r.targets) {
        const label = target.kind === 'directory' ? target.path : target.kind === 'file' ? target.fileId : target.objectId;
        try {
          const item = await trashTarget({
            project: p,
            target,
            knownProjects,
            hashFile,
            inFlight: this.currentInFlight(p),
            providers: this.options.protection,
            onPathMutated: paths => this.bumpPaths(p, paths),
            recordAssetFailure: (path, msg) => this.projects.recordAssetFailure(r.projectId, path, msg)
          });
          batchResults.push({ label: item.title, ok: true });
        } catch (error) {
          if (error instanceof TrashProtectedError) {
            protectedItems.push(...error.protectedItems);
            batchResults.push({ label: error.protectedItems[0]?.title ?? label, ok: false, error: error.message });
          } else {
            batchResults.push({ label, ok: false, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      if (r.targets.length === 1 && !batchResults[0].ok) {
        if (protectedItems.length) throw new TrashProtectedError(batchResults[0].error!, protectedItems);
        throw new ProjectError('invalid', batchResults[0].error!);
      }
      const res = await this.scanDetailed(r.projectId);
      return {
        batchResults,
        ...(protectedItems.length ? { protectedItems } : {}),
        files: res.files,
        directories: res.directories,
        trashItems: listTrashItems(p)
      };
    }

    if (r.type === 'listTrash') {
      return { trashItems: listTrashItems(p) };
    }

    if (r.type === 'restoreTrash') {
      const knownProjects = this.projects.knownProjectPaths(r.projectId);
      const restored = await restoreTrashEntry({
        project: p,
        trashId: r.trashId,
        destinationPath: r.destinationPath,
        knownProjects,
        hashFile,
        onPathMutated: paths => this.bumpPaths(p, paths),
        recordAssetFailure: (path, msg) => this.projects.recordAssetFailure(r.projectId, path, msg)
      });
      const res = await this.scanDetailed(r.projectId);
      return {
        ...restored,
        files: res.files,
        directories: res.directories,
        trashItems: listTrashItems(p)
      };
    }

    if (r.type === 'purgeTrash') {
      const outcome = await purgeTrashEntries({
        project: p,
        trashIds: r.trashIds,
        all: r.all,
        inFlight: this.currentInFlight(p),
        providers: this.options.protection,
        onPathMutated: paths => this.bumpPaths(p, paths)
      });
      return {
        ...outcome,
        trashItems: listTrashItems(p)
      };
    }

    if (r.type === 'resolveEntry') {
      if (r.target.kind === 'file') {
        const s = await this.source(r.projectId, { kind: 'file', id: r.target.fileId });
        return { path: s.path };
      }
      const dirRel = r.target.path.replace(/^\/+|\/+$/g, '');
      const actual = relativeDirectoryPath(root, dirRel);
      const info = await statIfPresent(actual);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) throw new ProjectError('invalid', '目录不存在或无效');
      return { path: actual };
    }

    if (r.type === 'resolveTrashThumb') {
      return { path: await this.resolveTrashThumb(p, r.trashId) };
    }

    return this.trackInFlight(p, r.source, async () => {
      const s = await this.source(r.projectId, r.source);
      if (r.type === 'freeze') {
        if (s.asset && s.asset.ownership !== 'user_file') return { source: { kind: 'asset', id: s.asset.id } };
        const id = randomUUID(), path = `.morpho/tmp/${id}`;
        await mkdir(projectPath(root, '.morpho/tmp'), { recursive: true });
        try {
          await stableCopy(s.path, temporaryPath(root, path), s.asset?.sha256);
          if (this.projects.context(r.projectId) !== p) throw new Error('Project closed');
          this.frozen.set(id, {
            projectId: r.projectId,
            root,
            path,
            name: s.name,
            sourceFileId: r.source.kind === 'file' ? r.source.id : undefined,
            sourceAssetId: r.source.kind === 'asset' ? r.source.id : s.asset?.id
          });
        } catch (error) {
          await unlink(temporaryPath(root, path)).catch(() => {});
          throw error;
        }
        return { source: { kind: 'frozen', id } };
      }
      if (r.type === 'release') {
        if (r.source.kind === 'frozen') {
          await unlink(s.path);
          this.frozen.delete(r.source.id);
        }
        return {};
      }
      if (r.type === 'persist') {
        if (s.asset && s.asset.ownership !== 'user_file') return { asset: s.asset };
        return this.publish(r.projectId, s.path, s.name, '.morpho/snapshots', s.asset?.sha256);
      }
      if (r.type === 'resolve' && r.variant === 'original') return { path: s.path, asset: s.asset };
      const stored = s.asset ? p.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(s.asset.id) : undefined;
      const meta = stored ? Metadata.parse(JSON.parse(String(stored.metadata))) : await metadata(s.path, s.name);
      if (r.type === 'read') {
        if (meta.mime.startsWith('image/')) return { metadata: meta, source: r.source };
        if (meta.mime === 'text/markdown') {
          const paragraphs = (await readFile(s.path, 'utf8')).split(/\r?\n\s*\r?\n/), end = Math.min(paragraphs.length, r.start + r.count - 1);
          if (r.start > paragraphs.length) throw new Error('Paragraph out of range');
          let budget = 64000, truncated = end < paragraphs.length;
          const parts = paragraphs.slice(r.start - 1, end).map((text, i) => {
            const result = text.slice(0, Math.max(0, budget));
            budget -= result.length;
            truncated ||= result.length !== text.length;
            return { position: r.start + i, text: result };
          });
          return { metadata: meta, total: paragraphs.length, start: r.start, end, truncated, parts };
        }
        if (meta.mime !== 'application/pdf') throw new Error('该格式请使用交付物预览');
        return { metadata: meta, ...await readPdf(s.path, r.start, r.count) };
      }
      const before = await stat(s.path);
      const version = s.asset?.sha256 ?? createHash('sha256').update(`${s.path}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`).digest('hex');
      const directory = cacheDirectory(root);
      await mkdir(directory, { recursive: true });
      const cacheName = `${version}-${r.variant}-${r.page}.png`;
      const path = cachePath(root, cacheName);
      try { await stat(path); return { path, metadata: meta }; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const temporary = cachePath(root, `${randomUUID()}.tmp`);
      try {
        if (r.variant === 'thumb' && meta.mime.startsWith('image/')) {
          await sharp(s.path).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).png().toFile(temporary);
        } else {
          if (meta.mime !== 'application/pdf') throw new Error('Page raster requires PDF');
          await readPdf(s.path, r.page, 1, temporary);
        }
        if (this.projects.context(r.projectId) !== p) throw new Error('Project closed during read');
        const after = await stat(s.path);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
          throw new Error('Source changed while rendering');
        }
        const target = cachePath(root, cacheName);
        try { await link(temporary, target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        return { path: cachePath(root, cacheName), metadata: meta };
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
  }
}
