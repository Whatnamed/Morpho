import { isImageProtocol } from '../../shared/model-config';
import { ImagePlan } from '../../shared/images';
import { recover } from '../agent/store';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import type { SaveStatus } from '../../shared/contracts';
import { CatalogRecord, ObjectDetails, PREVIOUS_REVISION_PURPOSE, isPreviousRevision, ProjectRequest, ProjectResult, WorkspaceCommand, type ProjectInfo, type CatalogItem, type Change, type ProjectValue, type FailedCommand } from '../../shared/projects';
import { applicationId, check, consistentBackup, initialSchema, migrate, projectMigrations, ProjectError, schemaVersion, transaction } from '../storage/database';
import { explore } from '../workspace/exploration';
import { cachedEvolutionLabels, evolutionView, readEvolution } from '../workspace/evolution';
import { changeMatrix, matrixView, readMatrix } from '../workspace/matrix';
import { presentationOrder } from '../workspace/presentation';
import { WorkspaceService } from '../workspace/workspace';
import { pathKey as key, projectDatabase, projectPath, within } from '../storage/project-paths';
import { writeAtomicJson } from '../config/atomic-json';
import { AppPreferencesService } from '../config/app-preferences';
import { connectionRecovery, imageRecoveryPending } from '../images/store';
import type { Provider } from '../../shared/model-config';
import { manualCover, presentation, refreshPreview } from './presentation';
import { rescueFiles } from './rescue-files';
import { externalDirectory } from '../delivery/export-files';
import { createCanvas } from '@napi-rs/canvas';

type OpenProject = { databaseIdentity: { dev: bigint; ino: bigint }; internalDirectory: string; background:boolean; imageRescue:Map<string,{fact:unknown;bytes?:Buffer}>; info: ProjectInfo; file: string; db: DatabaseSync; workspace: WorkspaceService; unsubscribe: () => void; sessionRescue: Map<string, unknown[]>; memoryRescue: unknown[]; failures: ReadonlyMap<string, string>; setFailure: (source: string | WorkspaceCommand, message: string | null, attemptId?: string) => void };
export type ReadableProject = Pick<OpenProject, 'info' | 'db' | 'workspace'>;
const Catalog = z.array(CatalogRecord);
type Record = z.infer<typeof CatalogRecord>;
const Entry = z.strictObject({ format: z.literal('morpho-project'), version: z.literal(1) });
function safeName(name: string) {
  if (!name.trim() || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) || name === '.' || name === '..') throw new ProjectError('invalid', 'Invalid project name');
  return name;
}
export class ProjectService {
  private opened = new Map<string, OpenProject>();
  private closedReads = new Map<string, number>();
  private snapshotRoots = new Map<string, number>();
  private listeners = new Set<(change: Change) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  constructor(readonly dataDirectory = join(homedir(), '.morpho'), private trashDirectory?: (root: string) => Promise<void>,
    private onSaveStatus?: (notice: SaveStatus) => void) {}
  subscribe(listener: (change: Change) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  request(raw: ProjectRequest, requireCatalog = false): Promise<ProjectResult> {
    const run = this.tail.then(async (): Promise<ProjectResult> => {
      let request: ProjectRequest | undefined;
      try {
        request = ProjectRequest.parse(raw);
        if (this.stopped) throw new ProjectError('closed', 'Project service has stopped');
        return ProjectResult.parse({ ok: true, value: await this.dispatch(request, requireCatalog) });
      } catch (error) {
        const failure = error instanceof ProjectError ? error : error instanceof z.ZodError ? new ProjectError('invalid', error.message) : new ProjectError('storage', error instanceof Error ? error.message : String(error));
        let failedCommand: WorkspaceCommand | undefined;
        if (failure.code === 'storage' && request && (request.type === 'command' || request.type === 'saveViewState')) {
          const project = this.opened.get(request.projectId);
          if (project) {
            if (request.type === 'saveViewState') project.setFailure('view:canvas', failure.message);
            else if (request.command.type === 'batch' || request.command.historyId) {
              failedCommand = request.command;
              project.setFailure(failedCommand, failure.message, request.attemptId);
            }
          }
        }
        return ProjectResult.parse({ ok: false, error: { code: failure.code, message: failure.message, failedCommand, baseline: failure.baseline, current: failure.current } });
      }
    });
    this.tail = run; return run;
  }
  private catalog() {
    const path = join(this.dataDirectory, 'projects.json');
    try { return Catalog.parse(JSON.parse(readFileSync(path, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ProjectError('storage', `无法读取项目目录（projects.json）：${String(error)}`);
    }
  }
  private saveCatalog(records: Record[]) { writeAtomicJson(join(this.dataDirectory, 'projects.json'), records); }
  private display(record: Record, project: Pick<OpenProject, 'info' | 'db'>): Record {
    return { ...record, name: project.info.name, path: project.info.path, ...presentation(project.db, project.info.id) };
  }
  private register(info: ProjectInfo, db: DatabaseSync, example?: boolean) {
    const records = this.catalog();
    const previous = records.find(item => item.id === info.id);
    const item = CatalogRecord.parse({ ...previous, id: info.id, name: info.name, path: info.path,
      example: example ?? previous?.example, lastOpened: example ? previous?.lastOpened ?? '' : new Date().toISOString() });
    this.saveCatalog([...records.filter(record => record.id !== info.id), this.display(item, { info, db })]);
  }
  private foreground() { return this.connections().filter(p => !p.background).map(p => ({ ...p.info })); }
  private async list(): Promise<ProjectValue> {
    let records;
    try {
      records = this.catalog();
      await Promise.all(records.map(item => {
        const p = this.opened.get(item.id);
        if (p && key(p.info.path) === key(item.path)) return this.preview(p);
      }));
      // Preview generation yields to other requests and filesystem changes.
      records = this.catalog();
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      return { opened: this.foreground(), catalogError: error.message };
    }
    const current = records.map(item => {
      const p = this.opened.get(item.id);
      if (!p || key(p.info.path) !== key(item.path)) return item.presentationCached ? item : this.readUncachedPresentation(item);
      return this.display(item, p);
    });
    let catalogError: string | undefined;
    if (JSON.stringify(records) !== JSON.stringify(current)) {
      try { this.saveCatalog(current); } catch (error) { catalogError = `无法保存项目列表：${String(error)}`; }
    }
    const catalog: CatalogItem[] = current.map(item => {
      let availability: CatalogItem['availability'];
      try { availability = statSync(item.path).isDirectory() ? 'available' : 'missing'; }
      catch (error) { availability = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable'; }
      return { ...item, availability };
    });
    return { opened: this.foreground(), catalog, catalogError };
  }
  private readUncachedPresentation(item: Record) {
    try {
      const file = projectDatabase(item.path);
      const { name, version } = this.inspect(file, item.id, false);
      const db = new DatabaseSync(file, { readOnly: true });
      try { return { ...item, name, ...presentation(db, item.id, version) }; }
      finally { db.close(); }
    } catch { return item; }
  }
  private isEntry(path: string) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size > 1024) return false;
    try { return Entry.safeParse(JSON.parse(readFileSync(path, 'utf8'))).success; } catch { return false; }
  }
  private entry(root: string, name: string) {
    let stem: string;
    try { stem = safeName(name); } catch { stem = basename(root) || 'Morpho Project'; }
    const path = join(root, `${stem}.morpho`);
    if (this.isEntry(path)) return;
    if (readdirSync(root).some(file => file.toLowerCase().endsWith('.morpho') && this.isEntry(join(root, file)))) return;
    if (lstatSync(path, { throwIfNoEntry: false })) throw new ProjectError('invalid', '项目入口已被非 Morpho 数据占用。');
    writeFileSync(path, JSON.stringify({ format: 'morpho-project', version: 1 }), { flag: 'wx' });
  }
  resolveEntry(path: string) {
    const real = realpathSync(path);
    if (statSync(real).isDirectory()) return real;
    if (!real.toLowerCase().endsWith('.morpho') || !this.isEntry(path)) throw new ProjectError('invalid', '文件不是有效的 Morpho 项目入口。');
    return dirname(real);
  }
  private layout(root: string, name?: string) {
    if (key(realpathSync(root)) !== key(root)) throw new ProjectError('invalid', '项目目录已重定向。');
    if (lstatSync(join(root, '.morpho'), { throwIfNoEntry: false })) throw new ProjectError('invalid', '目录已有 .morpho 数据，已保留原数据。');
    if (name && lstatSync(join(root, `${safeName(name)}.morpho`), { throwIfNoEntry: false })) throw new ProjectError('invalid', '项目入口已被占用。');
    return ['sources', 'generated', 'deliverables'].map(directory => {
      const path = join(root, directory), info = lstatSync(path, { throwIfNoEntry: false });
      if (info && !info.isDirectory()) throw new ProjectError('invalid', `「${directory}」应为真实目录，当前路径已被占用。`);
      return { path, exists: !!info };
    });
  }
  private initialize(root: string, name: string) {
    const layout = this.layout(root, name), created: string[] = [];
    const internal = join(root, '.morpho'), staged = join(internal, `${randomUUID()}.sqlite`), target = join(internal, 'project.sqlite');
    let published = false;
    try {
      for (const { path, exists } of [...layout, { path: internal, exists: false }]) {
        if (!exists) { mkdirSync(path); created.push(path); }
      }
      const db = new DatabaseSync(staged);
      try {
        db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
        transaction(db, () => {
          db.exec(initialSchema + projectMigrations.map(m => m.sql).join(''));
          db.prepare('INSERT INTO project VALUES (?,?)').run(randomUUID(), name);
          db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion}`);
        });
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally { db.close(); }
      // Publish without replacing an independently created database.
      copyFileSync(staged, target, constants.COPYFILE_EXCL);
      published = true;
      unlinkSync(staged);
      this.entry(root, name);
    } catch (error) {
      if (created.includes(internal)) {
        for (const file of [staged, staged + '-wal', staged + '-shm', ...(published ? [target] : [])]) {
          try { unlinkSync(file); } catch { /* Only remove files created by this initialization. */ }
        }
      }
      for (const directory of created.reverse()) { try { rmdirSync(directory); } catch { /* Preserve any other content. */ } }
      throw error;
    }
  }
  private inspect(file: string, expectedId?: string, integrity = true) {
    if (!existsSync(file)) throw new ProjectError('not-project', 'No project database; initialize this directory explicitly');
    let inspection: DatabaseSync | undefined;
    try {
      inspection = new DatabaseSync(file, { readOnly: true });
      if (integrity) check(inspection);
      if (Number(inspection.prepare('PRAGMA application_id').get()!.application_id) !== applicationId) throw new ProjectError('corrupt', 'Database is not a Morpho project');
      const version = Number(inspection.prepare('PRAGMA user_version').get()!.user_version);
      if (version > schemaVersion) throw new ProjectError('newer-schema', `Schema ${version} is newer than supported ${schemaVersion}; write refused`);
      if (version < 1) throw new ProjectError('corrupt', `Unsupported project schema ${version}`);
      const rows = inspection.prepare('SELECT id,name FROM project LIMIT 2').all();
      if (rows.length !== 1) throw new ProjectError('corrupt', 'Project identity is invalid');
      const id = z.uuid().parse(rows[0].id), name = z.string().parse(rows[0].name);
      if (expectedId && id !== expectedId) throw new ProjectError('identity', 'Project identity does not match the registered project');
      return { id, name, version };
    } catch (error) { if (error instanceof ProjectError) throw error; throw new ProjectError('corrupt', String(error)); }
    finally { inspection?.close(); }
  }
  private async writable(root: string, file: string) {
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      if (db.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'wal' || db.prepare('PRAGMA synchronous').get()!.synchronous !== 2 || db.prepare('PRAGMA foreign_keys').get()!.foreign_keys !== 1) throw new ProjectError('storage', 'SQLite durability settings were not applied');
      await migrate(db, projectMigrations, projectPath(root, `.morpho/pre-upgrade-${randomUUID()}.sqlite`));
      if (Number(db.prepare('PRAGMA user_version').get()!.user_version) !== schemaVersion) throw new ProjectError('corrupt', 'No supported migration to current schema');
      return db;
    } catch (error) { db.close(); throw error; }
  }
  private async open(path: string, expectedId?: string, background=false, requireCatalog=false): Promise<ProjectInfo> {
    let catalog: Record[] | undefined;
    try { catalog = this.catalog(); }
    catch (error) { if (!(error instanceof ProjectError) || background || requireCatalog) throw error; }
    const root = this.resolveEntry(path), file = projectDatabase(root);
    for (const project of this.opened.values()) if (key(project.info.path) === key(root)) {
      this.get(project.info.id);
      if (expectedId && expectedId !== project.info.id) throw new ProjectError('identity', 'Relocated project identity does not match');
      if (!background) { if (catalog) this.register(project.info, project.db); project.background=false; }
      return { ...project.info };
    }
    if (this.snapshotRoots.has(root))
      throw new ProjectError('invalid', '项目正在采集备份，请稍后打开。');
    const { id, name } = this.inspect(file, expectedId);
    if (this.opened.has(id)) throw new ProjectError('identity', 'Same projectId is already open in another directory');
    const registered = catalog?.find(item => item.id === id);
    if (registered && key(root) !== key(registered.path) && existsSync(registered.path)) {
      let original: DatabaseSync | undefined;
      try { original = new DatabaseSync(projectDatabase(registered.path), { readOnly: true }); }
      catch { /* A replaced directory may no longer contain this project. */ }
      if (original) try {
        if (original.prepare('SELECT id FROM project').get()?.id === id) throw new ProjectError('identity', '另一个已登记目录保有同一项目身份。');
      } finally { original.close(); }
    }
    const db = await this.writable(root, file);
    try {
      if (db.prepare('SELECT id FROM project').get()?.id !== id) throw new ProjectError('identity', '打开时项目身份已变化。');
      recover(db);
      const info: ProjectInfo = { id, name, path: root, schemaVersion, saveError: null };
      this.entry(root, name);
      if (!background && catalog) this.register(info, db);
      const workspace = new WorkspaceService(db, id, root);
      const unsubscribe = workspace.subscribe(change => { for (const listener of this.listeners) { try { listener(change); } catch (error) { console.error(error); } } });
      const failures = new Map<string, string>();
      const setFailure: OpenProject['setFailure'] = (source, message, attemptId) => {
        const key = typeof source === 'string' ? source : JSON.stringify(source);
        if (message === null && !failures.has(key)) return;
        failures.delete(key);
        if (message !== null) failures.set(key, message);
        info.saveError = [...failures.values()].at(-1) ?? null;
        this.onSaveStatus?.({ type: 'saveStatus', projectId: id, saveError: info.saveError,
          ...(typeof source !== 'string' && message !== null ? { failedCommand: source, attemptId } : {}) });
      };
      this.opened.set(id, { databaseIdentity: statSync(file, { bigint: true }), internalDirectory: projectPath(root, '.morpho'), background,imageRescue:new Map(),info, file, db, workspace, unsubscribe, sessionRescue: new Map(), memoryRescue: [], failures, setFailure });
      return { ...info };
    } catch (error) { db.close(); throw error; }
  }
  connections() { return [...this.opened.values()]; }
  nestedProjectRoots(root: string) {
    let registered: string[]=[];
    try { registered=this.catalog().map(record=>record.path); } catch { /* Opening a valid project survives a damaged global catalog. */ }
    return [...new Set([...registered, ...this.connections().map(p => p.info.path)])]
      .filter(path => key(path) !== key(root) && within(path, root));
  }
  async settleRequests() { await this.tail; }
  imageConnectionWarning(provider: Provider, modelId?: string) {
    if (!isImageProtocol(provider.protocol)) return null;
    let records: Record[] = [];
    const unknown: string[] = [];
    const affected: string[] = [];
    try { records = this.catalog(); }
    catch { unknown.push('项目目录无法读取'); }
    const entries = new Map<string, Pick<ProjectInfo, 'id' | 'name' | 'path'>>(records.map(item => [item.id, item]));
    for (const p of this.opened.values()) entries.set(p.info.id, p.info);
    for (const item of entries.values()) {
      const open = this.opened.get(item.id);
      let db: DatabaseSync | undefined;
      try {
        if (!open) {
          const root = this.resolveEntry(item.path);
          if (key(root) !== key(item.path)) throw new Error('Project path changed');
          db = new DatabaseSync(projectDatabase(root), { readOnly: true });
          if (Number(db.prepare('PRAGMA application_id').get()?.application_id) !== applicationId ||
            db.prepare('SELECT id FROM project').get()?.id !== item.id ||
            Number(db.prepare('PRAGMA user_version').get()?.user_version) > schemaVersion) throw new Error('Project identity changed');
        }
        const result = connectionRecovery(open?.db ?? db!, item.id, provider, modelId);
        if (result.count) affected.push(`「${item.name}」${result.count} 项${result.uncertain ? '（含提交状态未知）' : ''}`);
      } catch { unknown.push(`「${item.name}」`); }
      finally { db?.close(); }
    }
    if (!affected.length && !unknown.length) return null;
    return [
      affected.length ? '尚未取回的图像结果：' + affected.join('、') + '。' : '',
      unknown.length ? '无法核对待恢复记录：' + unknown.join('、') + '。' : '',
      '原任务可能还需要旧地址和凭证。可先回原项目查询或恢复，也可确认继续。'
    ].join('');
  }
  async openPendingImages() {
    for (const item of this.catalog()) {
      try {
        const file=projectDatabase(this.resolveEntry(item.path));
        const db=new DatabaseSync(file,{readOnly:true});
        let pending=false;
        try {
          pending=imageRecoveryPending(db, item.id);
        } finally { db.close(); }
        if(pending) await this.open(item.path,item.id,true);
      } catch { /* Missing or inaccessible catalog projects can recover on explicit reopen. */ }
    }
    return [...this.opened.keys()];
  }
  recordAssetFailure(id: string, path: string, message: string) {
    const p = this.get(id);
    p.setFailure(`published:${path}`, message);
  }
  context(id: string) { return this.get(id); }
  async readProject<T>(id: string, allowClosed: boolean, read: (p: ReadableProject, open?: OpenProject) => Promise<T>, snapshot = false) {
    await this.tail;
    if (this.stopped) throw new ProjectError('closed', '项目服务已停止。');
    if (this.opened.has(id) || !allowClosed) {
      const p = this.get(id);
      if (snapshot) this.assertSnapshotSource(this.record(id).path, p.info.path, id, p.databaseIdentity);
      return read(p, p);
    }
    const item = this.record(id), root = this.resolveEntry(item.path), file = projectDatabase(root);
    if (key(root) !== key(item.path)) throw new ProjectError('identity', '登记的项目路径已变化。');
    if (snapshot) this.assertSnapshotSource(item.path, root, id);
    const { name, version } = this.inspect(file, id);
    if (version !== schemaVersion) throw new ProjectError('invalid', '请打开项目以完成数据升级，再导出。');
    const db = new DatabaseSync(file, { readOnly: true });
    const workspace = new WorkspaceService(db, id, root);
    this.closedReads.set(id, (this.closedReads.get(id) ?? 0) + 1);
    if (snapshot) this.snapshotRoots.set(root, (this.snapshotRoots.get(root) ?? 0) + 1);
    try {
      db.exec('BEGIN');
      if (db.prepare('SELECT id FROM project').get()?.id !== id) throw new ProjectError('identity', '项目身份已变化。');
      return await read({ db, workspace, info: { id, name, path: root, schemaVersion, saveError: null } });
    } finally {
      const remaining = this.closedReads.get(id)! - 1;
      if (remaining) this.closedReads.set(id, remaining); else this.closedReads.delete(id);
      if (snapshot) {
        const reads = this.snapshotRoots.get(root)! - 1;
        if (reads) this.snapshotRoots.set(root, reads); else this.snapshotRoots.delete(root);
      }
      workspace.close();
      db.close();
    }
  }
  private assertSnapshotSource(registered: string, root: string, id: string, expected?: OpenProject['databaseIdentity']) {
    if (key(registered) !== key(root)) throw new ProjectError('identity', '项目目录与登记位置不符。');
    if (!lstatSync(join(root, '.morpho'), { throwIfNoEntry: false })?.isDirectory())
      throw new ProjectError('invalid', '项目数据库目录不是普通目录。');
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const info = lstatSync(join(root, '.morpho', 'project.sqlite' + suffix), { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.nlink !== 1)) throw new ProjectError('invalid', '项目数据库包含链接或特殊文件。');
    }
    const db = projectDatabase(root);
    if (expected) {
      const actual = statSync(db, { bigint: true });
      if (actual.dev !== expected.dev || actual.ino !== expected.ino)
        throw new ProjectError('identity', '项目数据库文件已替换，请关闭后重新打开。');
    }
    this.inspect(db, id, false);
  }
  prepareIndependentProject(root: string, name: string) {
    safeName(name);
    for (const path of ['sources', 'generated', 'deliverables']) mkdirSync(join(root, path), { recursive: true });
    this.entry(root, name);
  }
  exportRoots() {
    let registered: string[] = [];
    try { registered = this.catalog().map(item => item.path); } catch { /* Open projects remain usable with a degraded catalog. */ }
    return [this.dataDirectory, ...registered, ...this.connections().map(p => p.info.path)];
  }
  private record(id: string) {
    const item = this.catalog().find(record => record.id === id);
    if (!item) throw new ProjectError('identity', '项目尚未登记。');
    return item;
  }
  assertImageRecoveryEntry(p: OpenProject) {
    try {
      const item = this.record(p.info.id);
      if (key(this.resolveEntry(item.path)) !== key(p.info.path)) {
        throw new ProjectError('identity', '登记路径与当前项目不一致。');
      }
      this.inspect(p.file, p.info.id, false);
    } catch (error) {
      throw new ProjectError('storage', `项目无法通过目录登记恢复，新图像提交已暂停。请检查项目列表，再重新打开原项目。${error instanceof Error ? error.message : String(error)}`);
    }
  }
  private preview(p: Pick<OpenProject, 'info' | 'workspace' | 'db'>) {
    return refreshPreview(p.db, p.workspace, p.info.path).catch(error => console.error('项目预览未能更新：', error));
  }
  private async updateClosedOrOpen(id: string, edit: (p: Pick<OpenProject, 'info' | 'db' | 'workspace'>) => Promise<void>) {
    const active = this.opened.get(id);
    const item = active ? undefined : this.record(id);
    const root = active?.info.path ?? item!.path;
    const file = projectDatabase(root);
    const update = async (p: Pick<OpenProject, 'info' | 'db' | 'workspace'>) => {
      await edit(p);
      try {
        const records = this.catalog();
        const next = records.map(r => r.id === id ? this.display(r, p) : r);
        if (JSON.stringify(next) !== JSON.stringify(records)) this.saveCatalog(next);
        return { project: { ...p.info } };
      } catch (error) {
        return { project: { ...p.info }, catalogError: `项目已保存，列表未能更新：${String(error)}` };
      }
    };
    if (active) { this.get(id); return update(active); }
    const { name } = this.inspect(file, id);
    const db = await this.writable(root, file);
    const workspace = new WorkspaceService(db, id, root);
    try {
      if (db.prepare('SELECT id FROM project').get()?.id !== id) throw new ProjectError('identity', '项目身份已变化。');
      return await update({ db, workspace, info: { id, name, path: root, schemaVersion, saveError: null } });
    } finally { workspace.close(); db.close(); }
  }
  private async remove(id: string, expectedPath: string, trash: boolean, checkOnly?: boolean) {
    if (trash && this.closedReads.has(id)) throw new ProjectError('invalid', '项目正在导出，请稍后再移动到回收站。');
    const records = this.catalog(), item = records.find(record => record.id === id);
    if (!item || key(item.path) !== key(expectedPath)) throw new ProjectError('identity', '列表路径已变化，请重新确认。');
    const recovery = () => { throw new ProjectError('invalid', '项目仍有未决付费图像。请打开原项目继续查询、恢复保存或抢救，再处理列表或目录。'); };
    const active = this.opened.get(id);
    if (active) {
      if (active.imageRescue.size || imageRecoveryPending(active.db, id, true)) recovery();
      if (!checkOnly) throw new ProjectError('invalid', '请先安全关闭项目。');
    }
    const root = item.path, stat = lstatSync(root, { throwIfNoEntry: false });
    let verified = false;
    if (stat) {
      if (!stat.isDirectory() || key(realpathSync(root)) !== key(root)) throw new ProjectError('identity', '项目路径已重定向，请重新定位。');
      const file = projectDatabase(root);
      try {
        this.inspect(file, id, trash);
        verified = true;
      } catch (error) {
        if (trash || !(error instanceof ProjectError) || !['not-project', 'identity'].includes(error.code)) throw error;
      }
      if (verified) {
        const db = new DatabaseSync(file, { readOnly: true });
        try { if (imageRecoveryPending(db, id, true)) recovery(); } finally { db.close(); }
      }
    }
    if (!verified && item.recoveryPending) recovery();
    if (trash) {
      if (!verified || !this.trashDirectory || key(parse(root).root) === key(root)) throw new ProjectError('invalid', '此目录无法移到系统回收站。');
      const nested = (path: string) => key(path) !== key(root) && within(path, root);
      const affected = new Map<string, string>();
      for (const project of [...records, ...this.connections().map(p => p.info)]) {
        if (project.id === id) continue;
        let inside = nested(project.path);
        if (!inside) {
          try { inside = nested(realpathSync(project.path)); } catch { /* An unavailable entry still has its recorded path. */ }
        }
        if (inside) affected.set(project.id, `「${project.name}」（${project.path}）`);
      }
      if (affected.size) throw new ProjectError('invalid', `目录包含其他项目：${[...affected.values()].join('、')}。请先移出这些项目目录，再删除当前项目。`);
    }
    if (checkOnly) return {};
    if (trash && this.trashDirectory) await this.trashDirectory(root);
    try { this.saveCatalog(records.filter(record => record.id !== id)); }
    catch (error) {
      if (trash) throw new ProjectError('storage', `项目目录已移到系统回收站，列表记录未能移除。可刷新后再次从列表移除。${String(error)}`);
      throw error;
    }
    return {};
  }
  private get(id: string) {
    const project = this.opened.get(id); if (!project) throw new ProjectError('closed', 'Project is not open');
    if (key(projectDatabase(project.info.path)) !== key(project.file)) throw new ProjectError('invalid', 'Project database path has changed');
    return project;
  }
  private rescueDatabase(p: OpenProject) {
    this.get(p.info.id);
    const actual = lstatSync(p.file, { bigint: true });
    if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== p.databaseIdentity.dev || actual.ino !== p.databaseIdentity.ino)
      throw new ProjectError('identity', '项目数据库文件已替换或包含链接。');
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = lstatSync(p.file + suffix, { throwIfNoEntry: false });
      if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1))
        throw new ProjectError('invalid', 'SQLite 辅助文件包含链接或特殊文件：' + suffix);
    }
    return p.db;
  }
  private failedCommands(p: OpenProject): FailedCommand[] {
    return [...p.failures].filter(([key]) => key.startsWith('{')).map(([key, message]) => ({
      projectId: p.info.id, command: JSON.parse(key) as WorkspaceCommand, message
    }));
  }
  checkFailedCommands(p: OpenProject, discard: WorkspaceCommand[] = []) {
    const confirmed = new Set(discard.map(command => JSON.stringify(WorkspaceCommand.parse(command))));
    if ([...p.failures.keys()].some(key => key.startsWith('{') && !confirmed.has(key))) {
      throw new ProjectError('storage', `项目「${p.info.name}」（${p.info.path}）仍有未保存命令。请打开该项目重试保存、明确放弃或抢救导出。`);
    }
  }
  checkpoint(p: OpenProject) {
    if (p.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()!.busy !== 0) {
      throw new ProjectError('storage', `项目「${p.info.name}」仍有读取者，请稍后重试。`);
    }
  }
  private async close(id: string) {
    const p = this.get(id);
    try {
      const records = this.catalog();
      if (records.some(r => r.id === id)) {
        await this.preview(p);
        const next = records.map(r => r.id === id ? this.display(r, p) : r);
        if (JSON.stringify(next) !== JSON.stringify(records)) this.saveCatalog(next);
      }
    } catch (error) { console.error('关闭项目时未能更新列表展示信息：', error); }
    this.checkpoint(p);
    p.db.close(); p.workspace.close(); p.unsubscribe(); this.opened.delete(id);
  }
  private async sample(parent: string, automatic: boolean) {
    const preferences = new AppPreferencesService(this.dataDirectory);
    if (automatic && preferences.readGlobal().sampleCreated) return {};
    const registered = this.catalog();
    const rememberSample = () => preferences.updateGlobal(current => ({ ...current, sampleCreated: true }));
    if (automatic && registered.some(item => item.example)) { rememberSample(); return {}; }
    const directory = realpathSync(parent);
    const title = '示例 · 便携工作灯';
    let name = title, suffix = 2;
    while (lstatSync(join(directory, name), { throwIfNoEntry: false })) name = `${title} ${suffix++}`;
    const root = join(directory, name);
    mkdirSync(root);
    try { this.initialize(root, name); }
    catch (error) { try { rmdirSync(root); } catch { /* Preserve existing content. */ } throw error; }
    const file = projectDatabase(root), { id } = this.inspect(file);
    const db = await this.writable(root, file), workspace = new WorkspaceService(db, id, root);
    try {
      const canvas = createCanvas(440, 290), ctx = canvas.getContext('2d');
      ctx.fillStyle = '#e8ece7'; ctx.fillRect(0, 0, 440, 290);
      ctx.strokeStyle = '#293f3c'; ctx.lineWidth = 12; ctx.lineCap = 'round'; ctx.beginPath();
      ctx.moveTo(130, 240); ctx.lineTo(295, 240); ctx.moveTo(210, 233); ctx.lineTo(255, 99); ctx.lineTo(185, 71); ctx.stroke();
      ctx.fillStyle = '#3f625c'; ctx.fillRect(131, 51, 128, 28);
      ctx.fillStyle = '#fff2bb'; ctx.fillRect(140, 78, 108, 9);
      const bytes = canvas.toBuffer('image/png'), path = 'sources/work-lamp-concept.png', assetId = randomUUID();
      writeFileSync(join(root, path), bytes, { flag: 'wx' });
      const imageId = randomUUID(), topicId = randomUUID();
      workspace.execute({ type: 'batch', actions: [
        { type: 'asset', asset: { id: assetId, path, ownership: 'user_file', mime: 'image/png', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } },
        { type: 'create', kind: 'image', objectId: imageId, revisionId: randomUUID(), assets: [{ assetId, role: 'original' }],
          content: { version: 1, title: '可折叠工作灯 · 侧视草图', text: '' }, inputs: [] },
        { type: 'place', objectId: imageId, instanceId: randomUUID(), geometry: { x: 50, y: 50, width: 440, height: 290, order: 0 } },
        { type: 'create', kind: 'topic', objectId: topicId, revisionId: randomUUID(), assets: [], inputs: [], content: {
          version: 1, title: '便携工作灯 · 设计约束', text: '面向需要在现场检修的用户。下一轮比较折叠铰链和柔性灯臂，记录单手调节、夹持稳定性与阴影范围。'
        } },
        { type: 'place', objectId: topicId, instanceId: randomUUID(), geometry: { x: 530, y: 70, width: 264, height: 165, order: 1 } }
      ] });
      const info = { id, name, path: root, schemaVersion, saveError: null };
      await this.preview({ info, db, workspace });
      this.register(info, db, true);
      rememberSample();
      return {};
    } finally { workspace.close(); db.close(); }
  }
  private async dispatch(request: ProjectRequest, requireCatalog: boolean): Promise<ProjectValue> {
    switch (request.type) {
      case 'htmlText':
      case 'saveHtmlText': throw new ProjectError('invalid','交付文字请求需通过桌面宿主。');
      case 'list': return this.list();
      case 'create': {
        this.catalog();
        const root = resolve(realpathSync(request.parent), safeName(request.name));
        try { mkdirSync(root); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ProjectError('invalid', '保存位置已存在同名文件或文件夹，请更改名称或保存位置。');
          throw error;
        }
        try { this.initialize(root, request.name); }
        catch (error) { try { rmdirSync(root); } catch { /* Preserve any other content. */ } throw error; }
        return { project: await this.open(root) };
      }
      case 'initialize': { this.catalog(); const root = realpathSync(request.path); this.initialize(root, request.name); return { project: await this.open(root) }; }
      case 'open': return { project: await this.open(request.path, request.expectedId, false, requireCatalog) };
      case 'classify': {
        const root = realpathSync(request.path);
        if (!statSync(root).isDirectory()) throw new ProjectError('invalid', '请选择项目或素材文件夹。');
        if (lstatSync(join(root, '.morpho'), { throwIfNoEntry: false })) {
          this.inspect(projectDatabase(root));
          return { directoryKind: 'project' };
        }
        this.layout(root);
        return { directoryKind: 'materials' };
      }
      case 'rename': return this.updateClosedOrOpen(request.projectId, async p => {
        const { name } = request;
        if (name === p.info.name) return;
        if (request.expectedName !== undefined && request.expectedName !== p.info.name)
          throw new ProjectError('conflict', '项目名称已变化，请核对后再保存。');
        this.entry(p.info.path, p.info.name);
        transaction(p.db, () => { p.db.prepare('UPDATE project SET name=? WHERE id=?').run(name, request.projectId); });
        p.info.name = name;
      });
      case 'catalogFlags': {
        const { projectId, archived, pinned } = request;
        this.record(projectId);
        this.saveCatalog(this.catalog().map(item => item.id === projectId ? { ...item, pinned: pinned ?? item.pinned, archived: archived ?? item.archived } : item));
        return {};
      }
      case 'folder': {
        const p = this.opened.get(request.projectId), path = p?.info.path ?? this.record(request.projectId).path;
        this.inspect(projectDatabase(path), request.projectId, false);
        return { folder: path };
      }
      case 'remove': return this.remove(request.projectId, request.expectedPath, request.trash, request.checkOnly);
      case 'sample': return this.sample(request.parent, request.automatic);
      case 'setCover': return this.updateClosedOrOpen(request.projectId, async p => {
        const bytes = request.source === null ? null : await manualCover(request.source);
        transaction(p.db, () => {
          if (bytes) p.db.prepare("INSERT INTO project_covers VALUES ('manual',?,?) ON CONFLICT(kind) DO UPDATE SET revision=excluded.revision,data=excluded.data").run(randomUUID(), bytes);
          else if (!p.db.prepare("DELETE FROM project_covers WHERE kind='manual'").run().changes) return;
          p.db.prepare('UPDATE project_presentation SET updatedAt=max(coalesce(updatedAt,0),?)').run(Date.now());
        });
        if (!bytes) await this.preview(p);
      });
      case 'cover': {
        const item = this.record(request.projectId);
        const file = projectDatabase(item.path);
        if (this.inspect(file, item.id, false).version < 7) return {};
        const db = this.opened.get(item.id)?.db ?? new DatabaseSync(file, { readOnly: true });
        try {
          const row = db.prepare('SELECT data FROM project_covers WHERE revision=?').get(request.revision);
          if (row?.data instanceof Uint8Array && row.data.length <= 1024 * 1024) return { coverData: Buffer.from(row.data).toString('base64') };
          return {};
        } finally { if (db !== this.opened.get(item.id)?.db) db.close(); }
      }
      case 'activity': return { activity: 'idle' };
      case 'relocate': {
        if (!this.catalog().some(p => p.id === request.projectId)) throw new ProjectError('identity', 'Unknown catalog identity');
        return { project: await this.open(request.path, request.projectId) };
      }
      case 'close': {
        this.checkFailedCommands(this.get(request.projectId), request.discard);
        await this.close(request.projectId);
        return { opened: this.foreground() };
      }
      case 'workspace': { const p = this.get(request.projectId); return { project: { ...p.info }, workspace: p.workspace.state() }; }
      case 'details': {
        const p=this.get(request.projectId), rev=p.workspace.revision(request.revisionId), object=p.workspace.object(request.objectId);
        if(rev.objectId!==object.id)throw new ProjectError('invalid','对象与修订不匹配');
        if(request.current && (!object.active || object.headRevisionId!==rev.id || request.instanceId))
          throw new ProjectError('conflict','对象当前版本已变化。');
        if(request.instanceId){
          const inst=p.workspace.instance(request.instanceId);
          if(inst.removed || inst.objectId!==object.id || (inst.fixedRevisionId??object.headRevisionId)!==rev.id)throw new ProjectError('conflict','摆放版本已变化');
        }
        const links=(reverse:boolean)=>ObjectDetails.shape.upstream.parse(p.db.prepare(`SELECT r.id AS revisionId,json_extract(r.content,'$.title') AS title,o.kind,i.purpose,i.intent
          FROM revision_inputs i JOIN revisions r ON r.id=i.${reverse?'revision_id':'input_id'} JOIN objects o ON o.id=r.object_id WHERE i.${reverse?'input_id':'revision_id'}=?
          ORDER BY i.rowid LIMIT 100`).all(rev.id));
        const prior = rev.inputs.some(isPreviousRevision) && p.db.prepare(`
          WITH RECURSIVE history(id,depth) AS (
            VALUES (?,0)
            UNION ALL
            SELECT previous.id,h.depth+1 FROM history h JOIN revision_inputs i ON i.revision_id=h.id
            JOIN revisions previous ON previous.id=i.input_id AND previous.object_id=?
            LEFT JOIN delivery_sources here ON here.revision_id=h.id
            LEFT JOIN delivery_sources there ON there.revision_id=previous.id
            WHERE i.purpose=? AND i.intent='derived_from' AND here.source_revision_id IS there.source_revision_id
              AND here.sha256 IS there.sha256
          )
          SELECT h.id FROM history h WHERE EXISTS(SELECT 1 FROM revision_memory_refs WHERE revision_id=h.id)
            OR EXISTS(SELECT 1 FROM image_results WHERE revisionId=h.id)
          ORDER BY depth LIMIT 1
        `).get(rev.id, object.id, PREVIOUS_REVISION_PURPOSE);
        const provenance = prior && prior.id !== rev.id ? p.workspace.revision(String(prior.id)) : rev;
        const gen=p.db.prepare(`SELECT o.approved,CASE WHEN json_valid(a.identity) THEN json_extract(a.identity,'$[3]') END AS model,o.authorizedAt FROM image_results r JOIN image_attempts a ON r.attemptId=a.id
          JOIN image_slots s ON s.id=a.slotId JOIN image_operations o ON o.id=s.operationId WHERE r.revisionId=?`).get(provenance.id);
        const plan=gen?.approved ? ImagePlan.parse(JSON.parse(String(gen.approved))) : undefined;
        const editor=plan?.editor;
        const memoryRef = rev.memoryRef ?? provenance.memoryRef ?? null;
        const mem=request.includeMemoryContent && memoryRef?.memoryRevisionId && p.db.prepare('SELECT content FROM memory_revisions WHERE id=?').get(memoryRef.memoryRevisionId);
        const asset=rev.assets[0] && p.db.prepare('SELECT bytes FROM assets WHERE id=?').get(rev.assets[0].assetId);
        const fixed=request.instanceId?!!p.workspace.instance(request.instanceId).fixedRevisionId:!request.current;
        const mediaSource=p.workspace.revisionMediaSource(rev,fixed);
        const deliveryUses=p.db.prepare(`SELECT g.id,g.title,i.id AS instanceId,i.hidden FROM instances i
          JOIN objects o ON o.id=i.object_id JOIN canvas_groups g ON g.id=i.sectionId
          LEFT JOIN delivery_sources d ON d.revision_id=coalesce(i.fixed_revision_id,o.head_revision_id)
          WHERE g.delivery=1 AND g.removed=0 AND i.removed=0 AND o.active=1
          AND (coalesce(i.fixed_revision_id,o.head_revision_id)=? OR d.source_revision_id=?)`).all(rev.id,rev.id)
          .map(row=>({sectionId:String(row.id),instanceId:String(row.instanceId),title:String(row.title),hidden:!!row.hidden}));
        const presentationUses=presentationOrder(p).flatMap(({id,target},index)=>{
          const row=target.kind==='instance' ? p.db.prepare(`SELECT json_extract(r.content,'$.title') AS title,
            i.removed=0 AND i.hidden=0 AND o.active=1 AS available FROM instances i JOIN objects o ON o.id=i.object_id
            JOIN revisions r ON r.id=coalesce(i.fixed_revision_id,o.head_revision_id)
            WHERE i.id=? AND r.id=? AND (? IS NULL OR i.id=?)`).get(target.id,rev.id,request.instanceId??null,request.instanceId??null) :
            p.db.prepare(`SELECT g.title,g.removed=0 AS available FROM canvas_groups g JOIN instances i ON i.sectionId=g.id
              JOIN objects o ON o.id=i.object_id WHERE g.id=? AND g.kind='section' AND i.removed=0 AND o.active=1
              AND coalesce(i.fixed_revision_id,o.head_revision_id)=? AND (? IS NULL OR i.id=?) LIMIT 1`)
              .get(target.id,rev.id,request.instanceId??null,request.instanceId??null);
          return row ? [{stepId:id,number:index+1,title:String(row.title),available:!!row.available}] : [];
        });
        return {details:{fixed,mediaSource,kind:object.kind,revision:rev,upstream:links(false),downstream:links(true),
          deliverySource:p.workspace.deliverySource(rev.id),deliveryUses,presentationUses,
          provenanceRevisionId:provenance.id,memorySourceRevisionId:memoryRef?(rev.memoryRef ? rev.id : provenance.id):undefined,memoryRef,memoryContent:mem?String(mem.content):null,
          bytes:asset?Number(asset.bytes):null,generation:gen&&plan?{prompt:plan.prompt,ratio:plan.parameters.ratio,resolution:plan.parameters.resolution,
            references:plan.refs.map(({assetId,revisionId,purpose,region})=>({assetId,revisionId,purpose,region})),
            original:editor && {assetId:editor.rootAssetId,revisionId:editor.source.revisionId,region:editor.selectionBounds,notes:editor.notes},
            model:gen.model?String(gen.model):undefined,authorizedAt:gen.authorizedAt===null?null:Number(gen.authorizedAt)}:null}};
      }
      case 'canvas': { const p = this.get(request.projectId); return { project: { ...p.info }, canvas: p.workspace.canvas(), failedCommands: this.failedCommands(p) }; }
      case 'evolution': {
        const p = this.get(request.projectId), evolution = readEvolution(p);
        return {evolution,evolutionView:evolutionView(p),evolutionLabels:cachedEvolutionLabels(p,evolution)};
      }
      case 'saveEvolutionView': return {evolutionView:evolutionView(this.get(request.projectId),request.viewState)};
      case 'matrix': {
        const p = this.get(request.projectId);
        return {matrix:readMatrix(p),matrixView:matrixView(p)};
      }
      case 'matrixCommand': {
        const p = this.get(request.projectId);
        changeMatrix(p,request.command);
        return {matrix:readMatrix(p)};
      }
      case 'saveMatrixView': return {matrixView:matrixView(this.get(request.projectId),request.viewState)};
      case 'presentation': return {presentation:presentationOrder(this.get(request.projectId),request.steps)};
      case 'joinDelivery':
      case 'adoptDelivery':
      case 'deliveryVersion':
      case 'suggestPresentation':
      case 'cancelPresentationSuggestion':
      case 'polishEvolution':
      case 'cancelEvolutionPolish':
      case 'placeEvolution': throw new ProjectError('invalid','此操作须由工作台服务执行。');
      case 'explore': {
        const p = this.get(request.projectId);
        if (p.info.saveError) throw new ProjectError('storage',p.info.saveError);
        return explore(p.db,p.workspace,request.batchId,request.command);
      }
      case 'saveViewState': {
        const p = this.get(request.projectId);
        const viewState = p.workspace.saveViewState(request.viewState);
        p.setFailure('view:canvas', null);
        return { project: { ...p.info }, viewState };
      }
      case 'revision': return { revision: this.get(request.projectId).workspace.revision(request.revisionId) };
      case 'command': {
        const p = this.get(request.projectId);
        if (request.command.type !== 'batch') {
          if (request.retry && (!request.command.historyId || !p.failures.has(JSON.stringify(request.command))))
            throw new ProjectError('conflict', '无法确认原历史操作仍未提交。请核对画布，放弃此项后重新操作。');
          request.command = p.workspace.bindHistory(request.command);
        }
        const result = p.workspace.execute(request.command);
        if (request.retry) p.setFailure(request.command, null);
        return { project: { ...p.info }, ...result };
      }
      case 'discardFailedCommand': { const p = this.get(request.projectId); p.setFailure(request.command, null); return { project: { ...p.info } }; }
      case 'rescue': {
        const p = this.opened.get(request.projectId);
        if (!p) throw new ProjectError('closed', 'Project is not open');
        const destination = join(await externalDirectory(request.directory, this.exportRoots()), `morpho-rescue-${randomUUID()}`); mkdirSync(destination);
        const missing: string[] = [];
        if (p.imageRescue.size) {
          const facts=[];
          for (const [id,entry] of p.imageRescue) {
            facts.push({id,fact:entry.fact});
            if(entry.bytes) writeFileSync(join(destination,id+'.image'),entry.bytes,{flag:'wx'});
          }
          writeFileSync(join(destination,'images.json'),JSON.stringify(facts,null,2),{flag:'wx'});
        }
        if (p.sessionRescue.size) writeFileSync(join(destination, 'sessions.json'), JSON.stringify({ projectId: p.info.id, sessions: Object.fromEntries(p.sessionRescue) }, null, 2));
        if (p.memoryRescue.length) writeFileSync(join(destination, 'memory.json'), JSON.stringify({ projectId: p.info.id, unsaved: p.memoryRescue }, null, 2));
        const commands = new Map(this.failedCommands(p).map(({ command }) => [JSON.stringify(command), command]));
        for (const command of request.uncommitted?.commands ?? []) commands.set(JSON.stringify(command), command);
        if (request.uncommitted || commands.size) writeFileSync(join(destination, 'uncommitted.json'), JSON.stringify({ status: 'uncommitted', ...request.uncommitted, commands: [...commands.values()] }, null, 2), { flag: 'wx' });
        try {
          this.rescueDatabase(p);
          writeFileSync(join(destination, 'workspace.json'), JSON.stringify(p.workspace.state(), null, 2), { flag: 'wx' });
        } catch (error) { missing.push(`Workspace unreadable: ${String(error)}`); }
        try { await consistentBackup(this.rescueDatabase(p), join(destination, 'project.sqlite')); }
        catch (error) { missing.push(`SQLite backup failed: ${String(error)}`); }
        const rescuedImages = await rescueFiles(p, destination, this.exportRoots().filter(root => key(root) !== key(p.info.path)), missing,
          () => this.rescueDatabase(p));
        writeFileSync(join(destination, 'report.json'), JSON.stringify({ project: p.info, missing, rescuedImages, saveFailures: [...p.failures.values()], assets: '可读取资料在 files/。这是保存失败抢救，无法作为完整项目备份恢复。' }, null, 2));
        return { exportPath: destination };
      }
      case 'rescueRaw': {
        const root = this.resolveEntry(request.path);
        const db = projectDatabase(root);
        if ([...this.opened.values()].some(p => key(p.info.path) === key(root))) throw new ProjectError('invalid', 'Use committed-content rescue for an open project');
        const destination = join(realpathSync(request.directory), `morpho-raw-rescue-${randomUUID()}`); mkdirSync(destination);
        const missing: string[] = [];
        for (const suffix of ['', '-wal', '-shm']) {
          const file = projectPath(root, db + suffix);
          if (existsSync(file)) { try { copyFileSync(file, join(destination, `project.sqlite${suffix}`)); } catch (error) { missing.push(String(error)); } }
          else if (!suffix) missing.push('Database file is missing');
        }
        writeFileSync(join(destination, 'report.json'), JSON.stringify({ source: root, missing, diagnostic: 'Raw files only; integrity and readable content are unconfirmed. Original files preserved.' }));
        return { exportPath: destination };
      }
    }
  }
  async shutdown() {
    await this.tail; this.stopped = true;
    const failures: unknown[] = [];
    for (const id of this.opened.keys()) { try { await this.close(id); } catch (error) { failures.push(error); const p = this.opened.get(id)!; p.db.close(); p.workspace.close(); p.unsubscribe(); this.opened.delete(id); } }
    this.listeners.clear();
    if (failures.length) throw new Error(`Project shutdown failed: ${failures.map(String).join('; ')}`);
  }
}
