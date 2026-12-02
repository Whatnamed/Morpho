import { recover } from '../agent/store';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, openSync, closeSync, fsyncSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { ProjectRequest, ProjectResult, WorkspaceCommand, type ProjectInfo, type CatalogItem, type Change, type ProjectValue, type FailedCommand } from '../../shared/projects';
import { applicationId, check, consistentBackup, initialSchema, fileSchema, workbenchSchema, sessionSchema, contextMemorySchema, imageSchema, migrate, projectMigrations, ProjectError, schemaVersion, transaction } from '../storage/database';
import { WorkspaceService } from '../workspace/workspace';
import { pathKey as key, projectDatabase, projectPath } from '../storage/project-paths';

type OpenProject = { background:boolean; imageRescue:Map<string,{fact:unknown;bytes?:Buffer}>; info: ProjectInfo; file: string; db: DatabaseSync; workspace: WorkspaceService; unsubscribe: () => void; sessionRescue: Map<string, unknown[]>; memoryRescue: unknown[]; failures: Map<string, string> };
const Catalog = z.array(z.strictObject({ id: z.uuid(), name: z.string(), path: z.string(), lastOpened: z.string() }));
const Entry = z.strictObject({ format: z.literal('morpho-project'), version: z.literal(1) });
function safeName(name: string) {
  if (!name.trim() || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name) || name === '.' || name === '..') throw new ProjectError('invalid', 'Invalid project name');
  return name;
}
export class ProjectService {
  private opened = new Map<string, OpenProject>();
  private listeners = new Set<(change: Change) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  constructor(readonly dataDirectory = join(homedir(), '.morpho')) {}
  subscribe(listener: (change: Change) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  request(raw: ProjectRequest): Promise<ProjectResult> {
    const run = this.tail.then(async (): Promise<ProjectResult> => {
      let request: ProjectRequest | undefined;
      try {
        request = ProjectRequest.parse(raw);
        if (this.stopped) throw new ProjectError('closed', 'Project service has stopped');
        return ProjectResult.parse({ ok: true, value: await this.dispatch(request) });
      } catch (error) {
        const failure = error instanceof ProjectError ? error : error instanceof z.ZodError ? new ProjectError('invalid', error.message) : new ProjectError('storage', error instanceof Error ? error.message : String(error));
        if (failure.code === 'storage' && request && 'projectId' in request) {
          const project = this.opened.get(request.projectId);
          if (project) {
            project.info.saveError = failure.message;
            if (request.type === 'command') project.failures.set(JSON.stringify(request.command), failure.message);
          }
        }
        return ProjectResult.parse({ ok: false, error: { code: failure.code, message: failure.message, baseline: failure.baseline, current: failure.current } });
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
  private register(info: ProjectInfo) {
    const records = this.catalog().filter(item => item.id !== info.id);
    records.push({ id: info.id, name: info.name, path: info.path, lastOpened: new Date().toISOString() });
    mkdirSync(this.dataDirectory, { recursive: true });
    const temporary = join(this.dataDirectory, `projects-${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx');
    try { writeFileSync(fd, JSON.stringify(records, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, join(this.dataDirectory, 'projects.json'));
  }
  private foreground() { return this.connections().filter(p => !p.background).map(p => ({ ...p.info })); }
  private list(): ProjectValue {
    const opened = this.foreground();
    let records;
    try { records = this.catalog(); }
    catch (error) { if (!(error instanceof ProjectError)) throw error; return { opened, catalogError: error.message }; }
    const catalog: CatalogItem[] = records.map(item => {
      let availability: CatalogItem['availability'];
      try { availability = statSync(item.path).isDirectory() ? 'available' : 'missing'; }
      catch (error) { availability = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable'; }
      return { ...item, availability };
    });
    return { opened, catalog };
  }
  private entry(root: string, name: string) {
    const path = projectPath(root, `${safeName(name)}.morpho`);
    if (existsSync(path)) {
      try { Entry.parse(JSON.parse(readFileSync(path, 'utf8'))); }
      catch { throw new ProjectError('invalid', 'Project entry is occupied by non-Morpho data'); }
    } else writeFileSync(path, JSON.stringify({ format: 'morpho-project', version: 1 }), { flag: 'wx' });
  }
  resolveEntry(path: string) {
    const real = realpathSync(path);
    if (statSync(real).isDirectory()) return real;
    if (!real.toLowerCase().endsWith('.morpho')) throw new ProjectError('invalid', 'Not a project entry');
    Entry.parse(JSON.parse(readFileSync(real, 'utf8')));
    return dirname(real);
  }
  private initialize(root: string, name: string) {
    safeName(name);
    const internal = projectPath(root, '.morpho');
    if (existsSync(internal)) throw new ProjectError('invalid', 'Existing .morpho data is preserved; initialization refused');
    const entry = join(root, `${name}.morpho`);
    if (existsSync(entry)) throw new ProjectError('invalid', 'Project entry already exists');
    mkdirSync(internal);
    const db = new DatabaseSync(projectDatabase(root));
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      transaction(db, () => {
        db.exec(initialSchema + fileSchema + workbenchSchema + sessionSchema + contextMemorySchema + imageSchema);
        db.prepare('INSERT INTO project VALUES (?,?)').run(randomUUID(), name);
        db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion}`);
      });
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
    for (const directory of ['sources', 'generated', 'deliverables']) mkdirSync(join(root, directory), { recursive: true });
    this.entry(root, name);
  }
  private async open(path: string, expectedId?: string, background=false): Promise<ProjectInfo> {
    const catalog = this.catalog();
    const root = this.resolveEntry(path);
    const file = projectDatabase(root);
    for (const project of this.opened.values()) if (key(project.info.path) === key(root)) {
      this.get(project.info.id);
      if (expectedId && expectedId !== project.info.id) throw new ProjectError('identity', 'Relocated project identity does not match');
      if (!background) { this.register(project.info); project.background=false; } return { ...project.info };
    }
    if (!existsSync(file)) throw new ProjectError('not-project', 'No project database; initialize this directory explicitly');
    let inspection: DatabaseSync | undefined;
    try {
      inspection = new DatabaseSync(file, { readOnly: true });
      check(inspection);
      if (Number(inspection.prepare('PRAGMA application_id').get()!.application_id) !== applicationId) throw new ProjectError('corrupt', 'Database is not a Morpho project');
      const version = Number(inspection.prepare('PRAGMA user_version').get()!.user_version);
      if (version > schemaVersion) throw new ProjectError('newer-schema', `Schema ${version} is newer than supported ${schemaVersion}; write refused`);
      if (version < 1) throw new ProjectError('corrupt', `Unsupported project schema ${version}`);
      if (expectedId && inspection.prepare('SELECT id FROM project').get()?.id !== expectedId) throw new ProjectError('identity', 'Project identity does not match the registered project');
    } catch (error) { if (error instanceof ProjectError) throw error; throw new ProjectError('corrupt', String(error)); }
    finally { inspection?.close(); }
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      if (db.prepare('PRAGMA journal_mode').get()!.journal_mode !== 'wal' || db.prepare('PRAGMA synchronous').get()!.synchronous !== 2 || db.prepare('PRAGMA foreign_keys').get()!.foreign_keys !== 1) throw new ProjectError('storage', 'SQLite durability settings were not applied');
      const row = db.prepare('SELECT * FROM project').all();
      if (row.length !== 1) throw new ProjectError('corrupt', 'Project identity is invalid');
      const id = z.uuid().parse(row[0].id), name = z.string().parse(row[0].name);
      if (expectedId && expectedId !== id) throw new ProjectError('identity', 'Relocated project identity does not match');
      const registered=catalog.find(item=>item.id===id);
      if(registered && key(root)!==key(registered.path) && existsSync(registered.path)) {
        let original:DatabaseSync|undefined;
        try {original=new DatabaseSync(projectDatabase(registered.path),{readOnly:true});}
        catch { /* A replaced directory may no longer contain this project. */ }
        if(original)try {
          if(original.prepare('SELECT id FROM project').get()?.id===id)throw new ProjectError('identity','另一个已登记目录保有同一项目身份。');
        } finally {original.close();}
      }
      if (this.opened.has(id)) throw new ProjectError('identity', 'Same projectId is already open in another directory');
      await migrate(db, projectMigrations, projectPath(root, `.morpho/pre-upgrade-${randomUUID()}.sqlite`));
      if (Number(db.prepare('PRAGMA user_version').get()!.user_version) !== schemaVersion) throw new ProjectError('corrupt', 'No supported migration to current schema');
      recover(db);
      const info: ProjectInfo = { id, name, path: root, schemaVersion, saveError: null };
      this.entry(root, name);
      if (!background) this.register(info);
      const workspace = new WorkspaceService(db, id, root);
      const unsubscribe = workspace.subscribe(change => { for (const listener of this.listeners) { try { listener(change); } catch (error) { console.error(error); } } });
      this.opened.set(id, { background,imageRescue:new Map(),info, file, db, workspace, unsubscribe, sessionRescue: new Map(), memoryRescue: [], failures: new Map() });
      return { ...info };
    } catch (error) { db.close(); throw error; }
  }
  connections() { return [...this.opened.values()]; }
  async settleRequests() { await this.tail; }
  async openPendingImages() {
    for (const item of this.catalog()) {
      try {
        const file=projectDatabase(this.resolveEntry(item.path));
        const db=new DatabaseSync(file,{readOnly:true});
        let pending=false;
        try {
          pending=db.prepare('PRAGMA user_version').get()?.user_version===schemaVersion &&
            !!db.prepare(`SELECT 1 FROM image_attempts a JOIN image_slots s ON s.id=a.slotId
              JOIN image_operations o ON o.id=s.operationId LEFT JOIN image_results r ON r.attemptId=a.id
              WHERE o.projectId=? AND r.attemptId IS NULL AND a.remote!='failed' LIMIT 1`).get(item.id);
        } finally { db.close(); }
        if(pending) await this.open(item.path,item.id,true);
      } catch { /* Missing or inaccessible catalog projects can recover on explicit reopen. */ }
    }
    return [...this.opened.keys()];
  }
  recordAssetFailure(id: string, path: string, message: string) {
    const p = this.get(id);
    p.failures.set(`published:${path}`, message);
    p.info.saveError = message;
  }
  context(id: string) { return this.get(id); }
  private get(id: string) {
    const project = this.opened.get(id); if (!project) throw new ProjectError('closed', 'Project is not open');
    if (key(projectDatabase(project.info.path)) !== key(project.file)) throw new ProjectError('invalid', 'Project database path has changed');
    return project;
  }
  private resolveFailure(project: OpenProject, command: unknown) {
    if (project.failures.delete(JSON.stringify(command))) project.info.saveError = [...project.failures.values()].at(-1) ?? null;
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
  private close(id: string) {
    const p = this.get(id);
    this.checkpoint(p);
    p.db.close(); p.workspace.close(); p.unsubscribe(); this.opened.delete(id);
  }
  private async dispatch(request: ProjectRequest): Promise<ProjectValue> {
    switch (request.type) {
      case 'list': return this.list();
      case 'create': {
        this.catalog();
        const root = resolve(realpathSync(request.parent), safeName(request.name));
        mkdirSync(root); this.initialize(root, request.name); return { project: await this.open(root) };
      }
      case 'initialize': { this.catalog(); const root = realpathSync(request.path); this.initialize(root, request.name); return { project: await this.open(root) }; }
      case 'open': return { project: await this.open(request.path, request.expectedId) };
      case 'relocate': {
        if (!this.catalog().some(p => p.id === request.projectId)) throw new ProjectError('identity', 'Unknown catalog identity');
        return { project: await this.open(request.path, request.projectId) };
      }
      case 'close': {
        this.checkFailedCommands(this.get(request.projectId), request.discard);
        this.close(request.projectId);
        return { opened: this.foreground() };
      }
      case 'workspace': { const p = this.get(request.projectId); return { project: { ...p.info }, workspace: p.workspace.state() }; }
      case 'canvas': { const p = this.get(request.projectId); return { project: { ...p.info }, canvas: p.workspace.canvas(), failedCommands: this.failedCommands(p) }; }
      case 'saveViewState': { const p = this.get(request.projectId); return { project: { ...p.info }, viewState: p.workspace.saveViewState(request.viewState) }; }
      case 'revision': return { revision: this.get(request.projectId).workspace.revision(request.revisionId) };
      case 'command': {
        const p = this.get(request.projectId), result = p.workspace.execute(request.command);
        if (request.retry) this.resolveFailure(p, request.command);
        return { project: { ...p.info }, ...result };
      }
      case 'discardFailedCommand': { const p = this.get(request.projectId); this.resolveFailure(p, request.command); return { project: { ...p.info } }; }
      case 'rescue': {
        const p = this.opened.get(request.projectId);
        if (!p) throw new ProjectError('closed', 'Project is not open');
        const destination = join(realpathSync(request.directory), `morpho-rescue-${randomUUID()}`); mkdirSync(destination);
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
        try { writeFileSync(join(destination, 'workspace.json'), JSON.stringify(this.get(request.projectId).workspace.state(), null, 2), { flag: 'wx' }); } catch (error) { missing.push(`Workspace unreadable: ${String(error)}`); }
        try { await consistentBackup(this.get(request.projectId).db, join(destination, 'project.sqlite')); } catch (error) { missing.push(`SQLite backup failed: ${String(error)}`); }
        writeFileSync(join(destination, 'report.json'), JSON.stringify({ project: p.info, missing, saveFailures: [...p.failures.values()], assets: 'Asset files remain in the original project; this is a data rescue export, not a complete project backup.' }, null, 2));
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
    for (const id of this.opened.keys()) { try { this.close(id); } catch (error) { failures.push(error); const p = this.opened.get(id)!; p.db.close(); p.workspace.close(); p.unsubscribe(); this.opened.delete(id); } }
    this.listeners.clear();
    if (failures.length) throw new Error(`Project shutdown failed: ${failures.map(String).join('; ')}`);
  }
}
