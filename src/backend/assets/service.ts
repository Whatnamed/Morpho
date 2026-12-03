import { deliveryMime } from '../../shared/deliverables';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { createReadStream, watch, type FSWatcher } from 'node:fs';
import { open, stat, lstat, mkdir, readdir, unlink, link, rename, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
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
  isNestedProjectDir,
  WINDOWS_RESERVED_NAME
} from '../storage/project-paths';
import { ProjectError, transaction } from '../storage/database';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import {
  AssetRequest,
  AssetResult,
  ProjectFile,
  type AssetEvent,
  type Source,
  type AssetValue,
  Metadata
} from '../../shared/assets';
import {
  adoptVersionOp,
  createFolderOp,
  inspectAdoptOp,
  listTrashOp,
  moveEntriesOp,
  purgeTrashOp,
  relinkFileOp,
  renameEntryOp,
  resolveHostPathOp,
  restoreTrashOp,
  trashFilesOp,
  trashObjectsOp,
  type ActiveTaskInspector,
  type LifecycleHost,
  type OpenProjectContext
} from './lifecycle';

sharp.cache({ files: 0 });
const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './reader-worker.ts' : './reader-worker.js', import.meta.url));
export async function hashFile(path: string) {
  const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex');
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
  const head = await open(path, 'r'); const signature = Buffer.alloc(8);
  try { await head.read(signature, 0, 8, 0); } finally { await head.close(); }
  if (signature.subarray(0, 5).toString() === '%PDF-') {
    return (await readPdf(path)).metadata!;
  }
  if (/\.md$/i.test(name)) {
    const bytes = await readFile(path); const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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

type ProjectScanState = {
  scanEpoch: number;
  committedScanEpoch: number;
  mutationSeq: number;
  pathMutations: Map<string, number>;
  watchScanning: boolean;
  rescanPending: boolean;
  watcher?: FSWatcher;
  watchTimer?: ReturnType<typeof setTimeout>;
  watching: boolean;
  watchError?: string;
  lastFingerprint?: string;
  lastDirectories?: string[];
};

export interface AssetServiceOptions {
  onEvent?: (event: AssetEvent) => void;
  activeTasks?: ActiveTaskInspector;
}

export interface ScanDetailedResult {
  files: ProjectFile[];
  directories: string[];
  warnings: string[];
  watching: boolean;
  watchError?: string;
  added: string[];
  changed: string[];
  missing: string[];
}

function isInternalWatchPath(rawName: string | Buffer | null | undefined): boolean {
  if (!rawName) return false;
  const normalized = String(rawName).replace(/\\/g, '/').toLowerCase();
  const first = normalized.split('/')[0];
  return first === '.morpho' || normalized.endsWith('.morpho');
}

function isUnderDir(filePath: string, dirRel: string) {
  return pathKey(filePath).startsWith(pathKey(dirRel) + '/');
}

export class AssetService {
  private verified = new Map<string, { mtime: number; ctime: number }>();
  private frozen = new Map<string, { projectId: string; root: string; path: string; name: string }>();
  private states = new WeakMap<OpenProjectContext, ProjectScanState>();
  private watchersByProjectId = new Map<string, ProjectScanState>();
  private unsubscribeClose: () => void;

  constructor(private projects: ProjectService, private options: AssetServiceOptions = {}) {
    this.unsubscribeClose = projects.onClose(projectId => this.stopWatch(projectId));
  }

  setActiveTasks(activeTasks: ActiveTaskInspector) {
    this.options.activeTasks = activeTasks;
  }

  private getState(context: OpenProjectContext): ProjectScanState {
    let st = this.states.get(context);
    if (!st) {
      st = {
        scanEpoch: 0,
        committedScanEpoch: 0,
        mutationSeq: 0,
        pathMutations: new Map(),
        watchScanning: false,
        rescanPending: false,
        watching: false
      };
      this.states.set(context, st);
    }
    return st;
  }

  private markMutated(context: OpenProjectContext, paths: string[]) {
    const st = this.getState(context);
    const seq = ++st.mutationSeq;
    for (const p of paths) {
      st.pathMutations.set(pathKey(p), seq);
    }
  }

  private emit(event: AssetEvent) {
    try { this.options.onEvent?.(event); } catch (error) { console.error('Asset event subscriber failed', error); }
  }

  private lifecycleHost(): LifecycleHost {
    return {
      projects: this.projects,
      assets: this,
      activeTasks: this.options.activeTasks,
      markMutated: (ctx, paths) => this.markMutated(ctx, paths),
      clearVerified: (projectId, assetId) => { this.verified.delete(`${projectId}:${assetId}`); },
      hasFrozenForProject: (projectId) => [...this.frozen.values()].some(f => f.projectId === projectId),
      effectiveAsset: (db, assetId) => this.effectiveAsset(db, assetId),
      notifyEvent: (projectId, kind) => this.emit({ projectId, kind })
    };
  }

  effectiveAsset(db: DatabaseSync, assetId: string): { asset: Asset; originalPath: string; purgedAt: number | null } | null {
    const row = db
      .prepare('SELECT a.*, s.current_path AS currentPath, s.purged_at AS purgedAt FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE a.id=?')
      .get(assetId);
    if (!row) return null;
    const originalPath = String(row.path);
    const effectivePath = row.currentPath ? String(row.currentPath) : originalPath;
    return {
      asset: Asset.parse({
        id: row.id,
        path: effectivePath,
        ownership: row.ownership,
        mime: row.mime,
        bytes: row.bytes,
        sha256: row.sha256
      }),
      originalPath,
      purgedAt: row.purgedAt === null || row.purgedAt === undefined ? null : Number(row.purgedAt)
    };
  }

  startWatch(projectId: string) {
    let context: OpenProjectContext;
    try { context = this.projects.context(projectId); } catch { return { watching: false, watchError: '项目未打开' }; }
    const st = this.getState(context);
    if (st.watcher) return { watching: st.watching, watchError: st.watchError };
    try {
      const watcher = watch(context.info.path, { recursive: true }, (_eventType, filename) => {
        if (isInternalWatchPath(filename)) return;
        this.scheduleWatchRescan(projectId, context, st);
      });
      watcher.on('error', (err) => {
        st.watching = false;
        st.watchError = err instanceof Error ? err.message : String(err);
        try { watcher.close(); } catch { /* ignore */ }
        if (st.watcher === watcher) st.watcher = undefined;
        this.emit({ projectId, kind: 'watch-status', watching: false, watchError: st.watchError });
      });
      watcher.unref();
      st.watcher = watcher;
      st.watching = true;
      st.watchError = undefined;
      this.watchersByProjectId.set(projectId, st);
      return { watching: true };
    } catch (error) {
      st.watching = false;
      st.watchError = error instanceof Error ? error.message : String(error);
      return { watching: false, watchError: st.watchError };
    }
  }

  stopWatch(projectId: string) {
    const st = this.watchersByProjectId.get(projectId);
    if (st) {
      if (st.watchTimer) { clearTimeout(st.watchTimer); st.watchTimer = undefined; }
      if (st.watcher) { try { st.watcher.close(); } catch { /* ignore */ } st.watcher = undefined; }
      st.watching = false;
      st.rescanPending = false;
      this.watchersByProjectId.delete(projectId);
    }
  }

  private scheduleWatchRescan(projectId: string, context: OpenProjectContext, st: ProjectScanState) {
    if (st.watchTimer) clearTimeout(st.watchTimer);
    st.watchTimer = setTimeout(() => {
      st.watchTimer = undefined;
      void this.runBoundedWatchScan(projectId, context, st);
    }, 220);
  }

  private async runBoundedWatchScan(projectId: string, context: OpenProjectContext, st: ProjectScanState) {
    if (st.watchScanning) {
      st.rescanPending = true;
      return;
    }
    st.watchScanning = true;
    try {
      for (let pass = 0; pass < 4; pass++) {
        st.rescanPending = false;
        try {
          if (this.projects.context(projectId) !== context) return;
        } catch {
          return;
        }
        try {
          const prevFp = st.lastFingerprint;
          const result = await this.scanDetailed(projectId);
          const fp = JSON.stringify({
            f: result.files.map(f => [f.id, f.path, f.status, f.bytes, f.mtime, f.assetId]),
            d: result.directories
          });
          if (prevFp !== fp) {
            st.lastFingerprint = fp;
            this.emit({
              projectId,
              kind: 'files-changed',
              watching: result.watching,
              ...(result.watchError ? { watchError: result.watchError } : {}),
              ...(result.added.length ? { added: result.added } : {}),
              ...(result.changed.length ? { changed: result.changed } : {}),
              ...(result.missing.length ? { missing: result.missing } : {})
            });
          }
        } catch {
          // Watch rescan error must not crash backend or spam infinite loops; explicit refresh shows real error.
        }
        if (!st.rescanPending) break;
      }
    } finally {
      st.watchScanning = false;
    }
  }

  async releaseProject(projectId: string) {
    this.stopWatch(projectId);
    for (const key of this.verified.keys()) if (key.startsWith(projectId + ':')) this.verified.delete(key);
    for (const [id, f] of this.frozen) if (f.projectId === projectId) {
      try { await unlink(temporaryPath(f.root, f.path)); this.frozen.delete(id); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.frozen.delete(id); else console.error('Frozen input cleanup failed', error); }
    }
  }

  shutdown() {
    for (const id of [...this.watchersByProjectId.keys()]) this.stopWatch(id);
    this.unsubscribeClose();
  }

  async request(raw: AssetRequest): Promise<AssetResult> {
    try {
      const request = AssetRequest.parse(raw), context = this.projects.context(request.projectId);
      const value = await this.dispatch(request);
      if (request.type !== 'import' && request.type !== 'persist' && this.projects.context(request.projectId) !== context) {
        throw new Error('Project closed during operation');
      }
      return AssetResult.parse({ ok: true, value });
    } catch (error) {
      return {
        ok: false,
        error: `${raw?.type === 'import' && typeof raw.path === 'string' ? `${basename(raw.path)}: ` : ''}${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof AssetSaveError
          ? { saveFailed: true, publishedPath: error.publishedPath }
          : error instanceof ProjectError && error.code === 'storage'
            ? { saveFailed: true }
            : {})
      };
    }
  }

  private async walkFiles(
    root: string,
    protectedPaths: string[],
    dirsOut?: string[],
    skippedDirsOut?: Array<{ dir: string; error: string }>,
    knownProjectRoots: string[] = []
  ) {
    const found: { path: string; bytes: number; mtime: number; ctime?: number }[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(projectPath(root, dir), { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (dir && (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY')) {
          skippedDirsOut?.push({ dir, error: error instanceof Error ? error.message : String(error) });
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        const lower = entry.name.toLowerCase();
        if (lower === '.morpho' || lower.endsWith('.morpho')) continue;
        if (WINDOWS_RESERVED_NAME.test(entry.name) || /[. ]$/.test(entry.name)) continue;
        const actual = projectPath(root, rel);
        if (isInternalMaterial(root, actual, protectedPaths)) continue;
        if (entry.isSymbolicLink()) {
          // Do not follow directory symlinks/junctions to prevent cycles; projectPath already rejected escaping targets.
          let targetInfo;
          try { targetInfo = await stat(actual); } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') continue;
            throw error;
          }
          if (targetInfo.isDirectory()) continue;
          if (targetInfo.isFile()) found.push({ path: rel, bytes: targetInfo.size, mtime: targetInfo.mtimeMs, ctime: targetInfo.ctimeMs });
          continue;
        }
        let info;
        try { info = await stat(actual); } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') continue;
          if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
            skippedDirsOut?.push({ dir: rel, error: error instanceof Error ? error.message : String(error) });
            continue;
          }
          throw error;
        }
        if (entry.isDirectory()) {
          if (isNestedProjectDir(actual, root, knownProjectRoots)) continue;
          dirsOut?.push(rel);
          await walk(rel);
        } else if (info.isFile()) {
          found.push({ path: rel, bytes: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs });
        }
      }
    };
    await walk('');
    return found;
  }

  async scanDetailed(projectId: string): Promise<ScanDetailedResult> {
    const context = this.projects.context(projectId), root = context.info.path;
    const st = this.getState(context);
    const epoch = ++st.scanEpoch;
    const startMut = st.mutationSeq;
    const protectedPaths = internalMaterialPaths(root);
    const knownProjectRoots = this.projects.knownProjectPaths(projectId);
    const walkedDirs: string[] = [];
    const skippedDirs: Array<{ dir: string; error: string }> = [];
    const found = await this.walkFiles(root, protectedPaths, walkedDirs, skippedDirs, knownProjectRoots);
    if (this.projects.context(projectId) !== context) throw new Error('Project closed during scan');

    // Pre-check sha256 OUTSIDE SQLite transaction for any missing file that reappeared with an assetId & matching size.
    const precheckMatches = new Map<string, boolean>();
    const missingWithAsset = context.db
      .prepare(
        `SELECT f.path, f.assetId, a.bytes AS assetBytes, a.sha256 AS assetSha
         FROM project_files f
         LEFT JOIN project_file_meta m ON m.file_id=f.id
         JOIN assets a ON a.id=f.assetId
         LEFT JOIN asset_state s ON s.asset_id=a.id
         WHERE m.trashed_at IS NULL AND m.purged_at IS NULL AND f.status='missing' AND s.purged_at IS NULL`
      )
      .all();
    if (missingWithAsset.length) {
      const missingByKey = new Map(missingWithAsset.map(r => [pathKey(String(r.path)), r]));
      for (const f of found) {
        const m = missingByKey.get(pathKey(f.path));
        if (m && Number(m.assetBytes) === f.bytes) {
          try {
            const actual = materialPath(root, f.path);
            precheckMatches.set(pathKey(f.path), (await hashFile(actual)) === String(m.assetSha));
          } catch {
            precheckMatches.set(pathKey(f.path), false);
          }
        }
      }
      if (this.projects.context(projectId) !== context) throw new Error('Project closed during scan');
    }

    const added: string[] = [];
    const changed: string[] = [];
    const missing: string[] = [];
    let stale = false;

    transaction(context.db, () => {
      // DB commit-layer guard: a scan started earlier than an already-committed newer scan MUST NOT overwrite newer state!
      if (epoch < st.committedScanEpoch) { stale = true; return; }
      st.committedScanEpoch = epoch;

      const preserved = new Set<string>();
      for (const [pKey, mutSeq] of st.pathMutations) {
        if (mutSeq > startMut) preserved.add(pKey);
      }

      const activeRows = context.db
        .prepare(
          'SELECT f.*, m.ctime AS metaCtime FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE m.trashed_at IS NULL AND m.purged_at IS NULL'
        )
        .all();
      const previousByKey = new Map(activeRows.map(f => [pathKey(String(f.path)), f]));
      const foundKeys = new Set(found.map(f => pathKey(f.path)));

      // Mark disappeared files as missing unless preserved by newer mutation or inside an unreadable skipped directory.
      for (const [prevKey, prev] of previousByKey) {
        if (foundKeys.has(prevKey)) continue;
        if (preserved.has(prevKey)) continue;
        const prevPath = String(prev.path);
        if (skippedDirs.some(s => pathKey(prevPath) === pathKey(s.dir) || isUnderDir(prevPath, s.dir))) continue;
        if (String(prev.status) !== 'missing') {
          context.db.prepare("UPDATE project_files SET status='missing' WHERE id=?").run(String(prev.id));
          missing.push(prevPath);
        }
      }

      // Reconcile found files
      for (const f of found) {
        const fKey = pathKey(f.path);
        if (preserved.has(fKey)) continue;
        const prior = previousByKey.get(fKey);
        if (!prior) {
          const newId = randomUUID();
          context.db
            .prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL) ON CONFLICT(path) DO UPDATE SET name=excluded.name,type=excluded.type,bytes=excluded.bytes,mtime=excluded.mtime,status=excluded.status')
            .run(newId, f.path, basename(f.path), extname(f.path).slice(1).toLowerCase(), f.bytes, f.mtime, 'available');
          const actualId = String(context.db.prepare('SELECT id FROM project_files WHERE path=?').get(f.path)!.id);
          context.db
            .prepare('INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,trashed_at=NULL,purged_at=NULL')
            .run(actualId, f.ctime ?? null);
          added.push(f.path);
          continue;
        }
        const priorId = String(prior.id);
        const priorStatus = String(prior.status);
        const priorCtime = prior.metaCtime === null || prior.metaCtime === undefined ? undefined : Number(prior.metaCtime);
        const metadataModified =
          Number(prior.bytes) !== f.bytes ||
          Number(prior.mtime) !== f.mtime ||
          (priorCtime !== undefined && f.ctime !== undefined && priorCtime !== f.ctime);

        let nextStatus: 'available' | 'changed';
        if (priorStatus === 'missing') {
          if (prior.assetId) {
            nextStatus = precheckMatches.get(fKey) ? 'available' : 'changed';
          } else {
            nextStatus = metadataModified ? 'changed' : 'available';
          }
        } else if (metadataModified || priorStatus === 'changed') {
          nextStatus = 'changed';
        } else {
          nextStatus = 'available';
        }

        if (nextStatus === 'changed' && priorStatus !== 'changed') changed.push(f.path);
        const pathChanged = String(prior.path) !== f.path;
        if (pathChanged || metadataModified || nextStatus !== priorStatus) {
          context.db
            .prepare('UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status=? WHERE id=?')
            .run(f.path, basename(f.path), extname(f.path).slice(1).toLowerCase(), f.bytes, f.mtime, nextStatus, priorId);
        }
        if (metadataModified || priorCtime === undefined) {
          context.db
            .prepare(
              'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime, adopted_asset_id=CASE WHEN ? THEN NULL ELSE project_file_meta.adopted_asset_id END'
            )
            .run(priorId, f.ctime ?? null, metadataModified ? 1 : 0);
        }
      }
    });

    const files = context.db
      .prepare(
        'SELECT f.* FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE m.trashed_at IS NULL AND m.purged_at IS NULL ORDER BY f.path'
      )
      .all()
      .filter(f => !isInternalMaterial(root, projectPath(root, String(f.path)), protectedPaths))
      .map(f => ProjectFile.parse(f));

    // Merge committed directories with parent directories of active non-missing files (stale scans never leak old walkedDirs).
    const dirSet = new Map<string, string>();
    const sourceDirs = stale ? (st.lastDirectories ?? []) : walkedDirs;
    for (const d of sourceDirs) dirSet.set(pathKey(d), d);
    for (const f of files) {
      if (f.status === 'missing') continue;
      const parts = f.path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if (!dirSet.has(pathKey(d))) dirSet.set(pathKey(d), d);
      }
    }
    const directories = [...dirSet.values()].sort((a, b) => a.localeCompare(b));
    const warnings = stale ? [] : skippedDirs.map(s => `目录「${s.dir}」暂时不可读取（${s.error}），已保留此前记录`);
    if (!stale) {
      st.lastDirectories = directories;
      st.lastFingerprint = JSON.stringify({
        f: files.map(f => [f.id, f.path, f.status, f.bytes, f.mtime, f.assetId]),
        d: directories
      });
    }
    return {
      files,
      directories,
      warnings,
      watching: st.watching,
      ...(st.watchError ? { watchError: st.watchError } : {}),
      added: stale ? [] : added,
      changed: stale ? [] : changed,
      missing: stale ? [] : missing
    };
  }

  async scan(projectId: string) {
    return (await this.scanDetailed(projectId)).files;
  }

  async source(projectId: string, source: Source): Promise<{ path: string; name: string; asset?: Asset }> {
    const p = this.projects.context(projectId), root = p.info.path;
    if (source.kind === 'frozen') {
      const f = this.frozen.get(source.id); if (!f || f.projectId !== projectId) throw new Error('Frozen input is unavailable');
      return { path: temporaryPath(root, f.path), name: f.name };
    }
    if (source.kind === 'asset') {
      const found = this.effectiveAsset(p.db, source.id);
      if (!found) throw new Error('Unknown asset');
      if (found.purgedAt !== null) throw new Error('Asset has been permanently purged');
      const asset = found.asset, path = materialPath(root, asset.path, true), info = await stat(path);
      const key = `${projectId}:${asset.id}`;
      const saved = this.verified.get(key) ?? p.db.prepare('SELECT mtime,ctime FROM asset_metadata WHERE asset_id=?').get(asset.id);
      if (info.size !== asset.bytes) throw new Error('Asset changed; fixed version unavailable');
      if (!saved || info.mtimeMs !== saved.mtime || info.ctimeMs !== saved.ctime) {
        if (await hashFile(path) !== asset.sha256) throw new Error('Asset changed; fixed version unavailable');
        this.verified.set(key, { mtime: info.mtimeMs, ctime: info.ctimeMs });
      }
      return { path, name: basename(asset.path), asset };
    }
    const file = p.db
      .prepare('SELECT f.* FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE f.id=? AND m.trashed_at IS NULL AND m.purged_at IS NULL')
      .get(source.id);
    if (!file) throw new Error('Unknown or trashed project file');
    const path = materialPath(root, String(file.path)), name = String(file.name);
    if (file.assetId) {
      const found = this.effectiveAsset(p.db, String(file.assetId));
      if (found && found.purgedAt === null && materialPath(root, found.asset.path, true) === path) {
        try { return await this.source(projectId, { kind: 'asset', id: String(file.assetId) }); }
        catch { /* Ordinary files keep current-byte semantics after an external edit. */ }
      }
    }
    return { path, name };
  }

  // Host-authorized source only. Renderer cannot call this with a free path.
  async publish(projectId: string, source: string, name: string, folder: 'sources' | 'generated' | 'deliverables' | '.morpho/snapshots', expectedSha256?: string) {
    const p = this.projects.context(projectId), root = p.info.path;
    name = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'material';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `file-${name}`;
    const tmpDir = projectPath(root, '.morpho/tmp'); await mkdir(tmpDir, { recursive: true });
    const temp = projectPath(root, `.morpho/tmp/${randomUUID()}`);
    try {
      const version = await stableCopy(source, temp, expectedSha256), meta = await metadata(temp, name);
      if (this.projects.context(projectId) !== p) throw new Error('Project closed during preparation');
      if (folder === '.morpho/snapshots') {
        const existing = p.db
          .prepare("SELECT a.id FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE a.sha256=? AND a.ownership='snapshot' AND s.purged_at IS NULL")
          .all(version.sha256);
        for (const row of existing) {
          try {
            const resolved = await this.source(projectId, { kind: 'asset', id: String(row.id) });
            if (resolved.asset) return { asset: resolved.asset, metadata: meta };
          } catch { /* A lost version cannot be reused. */ }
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
      const existingFileRow = p.db.prepare('SELECT id FROM project_files WHERE path=?').get(path);
      const file = folder === '.morpho/snapshots' ? undefined : ProjectFile.parse({
        id: existingFileRow?.id ?? randomUUID(), path, name: basename(path), type: extname(path).slice(1).toLowerCase(),
        bytes: info.size, mtime: info.mtimeMs, status: 'available', assetId: id
      });
      try {
        p.workspace.execute({ type: 'batch', actions: [{ type: 'asset', asset }] }, new Map([[id, { asset, mtime: info.mtimeMs, metadata: meta, ctime: info.ctimeMs, file }]]));
      } catch (error) {
        const message = `保存失败：文件已发布到 ${path}，尚未登记资产；${error instanceof Error ? error.message : String(error)}`;
        this.projects.recordAssetFailure(projectId, path, message);
        throw new AssetSaveError(message, path);
      }
      if (file) this.markMutated(p, [file.path]);
      return { asset, metadata: meta, ...(file ? { file } : {}) };
    } finally { await unlink(temp).catch(() => {}); }
  }

  async publishResult(projectId: string, ids: { objectId: string; assetId: string; digest: string; format: string }, bytes: Buffer | undefined,
    actions: () => WorkspaceAction[], commit: () => void) {
    const p = this.projects.context(projectId), root = p.info.path;
    if (!['png', 'jpeg', 'webp'].includes(ids.format) || !/^[a-f0-9-]{36}$/.test(ids.assetId)) throw new Error('无效的图像文件身份。');
    const path = 'generated/' + ids.assetId + '.' + ids.format, actual = materialPath(root, path);
    const tmp = projectPath(root, '.morpho/tmp'), stage = join(tmp, ids.assetId);
    const info = await statIfPresent(actual), staged = await statIfPresent(stage);
    if (!info) {
      if (!staged?.isFile() || await hashFile(stage) !== ids.digest) {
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
    if (!published.isFile() || !proof?.isFile() || published.ino !== proof.ino || published.dev !== proof.dev || await hashFile(actual) !== ids.digest)
      throw new Error('结果路径已被其他文件占用。');
    const meta = await metadata(actual, path);
    if (meta.mime !== 'image/' + ids.format) throw new Error('已保存的结果格式与原任务不符。');
    const asset: Asset = { id: ids.assetId, path, mime: meta.mime, bytes: published.size, sha256: ids.digest, ownership: 'morpho_output' };
    if (this.projects.context(projectId) !== p) throw new Error('项目已关闭。');
    const file = ProjectFile.parse({
      id: p.db.prepare('SELECT id FROM project_files WHERE path=?').get(path)?.id ?? randomUUID(),
      path, name: basename(path), type: ids.format, bytes: published.size, mtime: published.mtimeMs, status: 'available', assetId: ids.assetId
    });
    p.workspace.execute({ type: 'batch', actions: [{ type: 'asset', asset }, ...actions()] }, new Map([[asset.id, { asset, mtime: published.mtimeMs, ctime: published.ctimeMs, metadata: meta, file }]]), { objectId: ids.objectId, register: commit });
    this.markMutated(p, [path]);
    await unlink(stage).catch(() => {});
    return true;
  }

  private async dispatch(r: AssetRequest): Promise<AssetValue> {
    const p = this.projects.context(r.projectId), root = p.info.path;
    if (r.type === 'scan') {
      const detailed = await this.scanDetailed(r.projectId);
      return {
        files: detailed.files,
        directories: detailed.directories,
        ...(detailed.warnings.length ? { warnings: detailed.warnings } : {}),
        watching: detailed.watching,
        ...(detailed.watchError ? { watchError: detailed.watchError } : {})
      };
    }
    if (r.type === 'import') return this.publish(r.projectId, r.path, basename(r.path), 'sources');
    if (r.type === 'createFolder') return createFolderOp(this.lifecycleHost(), r.projectId, r.parentDir, r.name);
    if (r.type === 'renameEntry') return renameEntryOp(this.lifecycleHost(), r.projectId, r.kind, r.fileId, r.dirPath, r.newName);
    if (r.type === 'moveEntries') return moveEntriesOp(this.lifecycleHost(), r.projectId, r.items, r.targetDir);
    if (r.type === 'resolveHostPath') return resolveHostPathOp(this.lifecycleHost(), r.projectId, r.kind, r.fileId, r.dirPath);
    if (r.type === 'inspectAdopt') return inspectAdoptOp(this.lifecycleHost(), r.projectId, r.fileId);
    if (r.type === 'adoptVersion') return adoptVersionOp(this.lifecycleHost(), r.projectId, r.fileId, r.targets);
    if (r.type === 'relinkFile') return relinkFileOp(this.lifecycleHost(), r.projectId, r.fileId, { targetFileId: r.targetFileId, externalPath: r.externalPath, targets: r.targets });
    if (r.type === 'listTrash') return listTrashOp(this.lifecycleHost(), r.projectId);
    if (r.type === 'trashFiles') return trashFilesOp(this.lifecycleHost(), r.projectId, r.items);
    if (r.type === 'trashObjects') return trashObjectsOp(this.lifecycleHost(), r.projectId, r.items);
    if (r.type === 'restoreTrash') return restoreTrashOp(this.lifecycleHost(), r.projectId, r.trashId, r.targetRelPath);
    if (r.type === 'purgeTrash') return purgeTrashOp(this.lifecycleHost(), r.projectId, { trashIds: r.trashIds, emptyAll: r.emptyAll });

    const s = await this.source(r.projectId, r.source);
    if (r.type === 'freeze') {
      if (s.asset && s.asset.ownership !== 'user_file') return { source: { kind: 'asset', id: s.asset.id } };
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
    if (r.type === 'resolve' && r.variant === 'original') return { path: s.path, asset: s.asset };
    const stored = s.asset ? p.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(s.asset.id) : undefined;
    const meta = stored ? Metadata.parse(JSON.parse(String(stored.metadata))) : await metadata(s.path, s.name);
    if (r.type === 'read') {
      if (meta.mime.startsWith('image/')) return { metadata: meta, source: r.source };
      if (meta.mime === 'text/markdown') {
        const paragraphs = (await readFile(s.path, 'utf8')).split(/\r?\n\s*\r?\n/), end = Math.min(paragraphs.length, r.start + r.count - 1);
        if (r.start > paragraphs.length) throw new Error('Paragraph out of range');
        let budget = 64000, truncated = end < paragraphs.length;
        const parts = paragraphs.slice(r.start - 1, end).map((text, i) => { const result = text.slice(0, Math.max(0, budget)); budget -= result.length; truncated ||= result.length !== text.length; return { position: r.start + i, text: result }; });
        return { metadata: meta, total: paragraphs.length, start: r.start, end, truncated, parts };
      }
      if (meta.mime !== 'application/pdf') throw new Error('该格式请使用交付物预览');
      return { metadata: meta, ...await readPdf(s.path, r.start, r.count) };
    }
    const before = await stat(s.path);
    const version = s.asset?.sha256 ?? createHash('sha256').update(`${s.path}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`).digest('hex');
    const directory = cacheDirectory(root); await mkdir(directory, { recursive: true });
    const cacheName = `${version}-${r.variant}-${r.page}.png`;
    const path = cachePath(root, cacheName);
    try { await stat(path); return { path, metadata: meta }; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = cachePath(root, `${randomUUID()}.tmp`);
    try {
      if (r.variant === 'thumb' && meta.mime.startsWith('image/')) await sharp(s.path).rotate().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).png().toFile(temporary);
      else {
        if (meta.mime !== 'application/pdf') throw new Error('Page raster requires PDF');
        await readPdf(s.path, r.page, 1, temporary);
      }
      if (this.projects.context(r.projectId) !== p) throw new Error('Project closed during read');
      const after = await stat(s.path);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Source changed while rendering');
      const target = cachePath(root, cacheName);
      try { await link(temporary, target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      return { path: cachePath(root, cacheName), metadata: meta };
    } finally { await unlink(temporary).catch(() => {}); }
  }
}
