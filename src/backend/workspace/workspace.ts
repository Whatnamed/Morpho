import type { ProjectFile } from '../../shared/assets';
import { randomUUID, createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Asset, CanvasInstance, Revision, WorkspaceObject, WorkspaceCommand, type WorkspaceAction, type Change, type Workspace as WorkspaceState } from '../../shared/projects';
import { ProjectError, transaction } from '../storage/database';
import { pathKey, projectDatabaseFiles, projectPath, materialPath } from '../storage/project-paths';

function hashPublished(path: string) {
  const fd = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
  try { for (;;) { const size = readSync(fd, buffer); if (!size) break; hash.update(buffer.subarray(0, size)); } return hash.digest('hex'); } finally { closeSync(fd); }
}
type Entity = WorkspaceObject | CanvasInstance;
type Saved = { table: 'objects' | 'instances'; before: Entity; after: Entity; expected: number };
type History = { token: string; changes: Saved[] };
export class WorkspaceService {
  private undo: History[] = [];
  private redo: History[] = [];
  private listeners = new Set<(change: Change) => void>();
  private closed = false;
  constructor(private db: DatabaseSync, readonly projectId: string, private root: string) {}
  subscribe(listener: (change: Change) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  close() { this.closed = true; this.listeners.clear(); this.undo = []; this.redo = []; }
  private assertOpen() { if (this.closed) throw new ProjectError('closed', 'Project is closed'); }
  object(id: string): WorkspaceObject {
    this.assertOpen();
    const row = this.db.prepare('SELECT id,kind,head_revision_id AS headRevisionId,row_version AS rowVersion,active FROM objects WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Object not found: ${id}`);
    return WorkspaceObject.parse({ ...row, active: Boolean(row.active) });
  }
  instance(id: string): CanvasInstance {
    this.assertOpen();
    const row = this.db.prepare('SELECT id,object_id AS objectId,fixed_revision_id AS fixedRevisionId,geometry,row_version AS rowVersion,removed FROM instances WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Instance not found: ${id}`);
    return CanvasInstance.parse({ ...row, geometry: JSON.parse(String(row.geometry)), removed: Boolean(row.removed) });
  }
  revision(id: string): Revision {
    this.assertOpen();
    const row = this.db.prepare('SELECT id,object_id AS objectId,content FROM revisions WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Revision not found: ${id}`);
    return Revision.parse({ ...row, content: JSON.parse(String(row.content)),
      assets: this.db.prepare('SELECT asset_id AS assetId,role FROM revision_assets WHERE revision_id=?').all(id),
      inputs: this.db.prepare('SELECT input_id AS revisionId,purpose,intent FROM revision_inputs WHERE revision_id=?').all(id) });
  }
  state(): WorkspaceState {
    this.assertOpen();
    return { objects: this.db.prepare('SELECT id FROM objects').all().map(row => this.object(String(row.id))),
      revisions: this.db.prepare('SELECT id FROM revisions').all().map(row => this.revision(String(row.id))),
      assets: this.db.prepare('SELECT * FROM assets').all().map(row => Asset.parse(row)),
      instances: this.db.prepare('SELECT id FROM instances').all().map(row => this.instance(String(row.id))) };
  }
  private expect(entity: Entity, version: number) {
    if (entity.rowVersion !== version) throw new ProjectError('conflict', '已有新版', version, entity);
  }
  private validateAsset(asset: Asset) {
    const path = asset.path;
    if (path.includes('\\') || path.includes(':') || isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..')) throw new ProjectError('invalid', 'Invalid published asset path');
    const real = materialPath(this.root, path, true);
    const reserved = (path: string) => { const p = pathKey(path); return p === '.morpho/tmp' || p.startsWith('.morpho/tmp/') || p.startsWith('.morpho/project.sqlite'); };
    const databaseFiles = projectDatabaseFiles(this.root).map(pathKey), tmp = pathKey(projectPath(this.root, '.morpho/tmp')), actual = pathKey(real);
    if (reserved(path) || reserved(relative(this.root, real).split(sep).join('/')) || databaseFiles.includes(actual) || actual === tmp || actual.startsWith(tmp + sep)) throw new ProjectError('invalid', 'Invalid published asset path');
    if (!statSync(real, { throwIfNoEntry: false })) throw new ProjectError('invalid', 'Published asset file is missing');
    const info = statSync(real);
    if (!info.isFile() || info.size !== asset.bytes || hashPublished(real) !== asset.sha256) throw new ProjectError('invalid', 'Asset is not fully published or has changed');
  }
  private addRevision(id: string, objectId: string, content: Revision['content'], assets: Revision['assets'], inputs: Revision['inputs']) {
    if (this.db.prepare('SELECT id FROM revisions WHERE id=?').get(id)) throw new ProjectError('invalid', 'Revision ID already exists');
    for (const ref of assets) if (!this.db.prepare('SELECT id FROM assets WHERE id=?').get(ref.assetId)) throw new ProjectError('invalid', 'Unknown asset');
    for (const ref of inputs) this.revision(ref.revisionId);
    this.db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(id, objectId, JSON.stringify(content));
    for (const ref of assets) this.db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(id, ref.assetId, ref.role);
    for (const ref of inputs) this.db.prepare('INSERT INTO revision_inputs VALUES (?,?,?,?)').run(id, ref.revisionId, ref.purpose, ref.intent);
  }
  private write(entity: Entity, table: Saved['table'], expected: number) {
    const result = table === 'objects'
      ? this.db.prepare('UPDATE objects SET head_revision_id=?,active=?,row_version=row_version+1 WHERE id=? AND row_version=?').run((entity as WorkspaceObject).headRevisionId, Number((entity as WorkspaceObject).active), entity.id, expected)
      : this.db.prepare('UPDATE instances SET geometry=?,removed=?,row_version=row_version+1 WHERE id=? AND row_version=?').run(JSON.stringify((entity as CanvasInstance).geometry), Number((entity as CanvasInstance).removed), entity.id, expected);
    if (result.changes !== 1) this.expect(this.get(table, entity.id), expected);
  }
  private get(table: Saved['table'], id: string): Entity { return table === 'objects' ? this.object(id) : this.instance(id); }
  private apply(action: WorkspaceAction, changes: Saved[], assetIds: string[]) {
    if (action.type === 'asset') {
      const a = action.asset;
      if (this.db.prepare('SELECT id FROM assets WHERE id=? OR path=?').get(a.id, a.path)) throw new ProjectError('invalid', 'Asset ID or path already exists');
      this.db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(a.id, a.path, a.ownership, a.mime, a.bytes, a.sha256);
      assetIds.push(a.id); return;
    }
    if (action.type === 'create' || action.type === 'copy') {
      if (this.db.prepare('SELECT id FROM objects WHERE id=?').get(action.objectId)) throw new ProjectError('invalid', 'Object ID already exists');
      const source = action.type === 'copy' ? this.revision(action.sourceRevisionId) : undefined;
      const draft = action.type === 'create' ? action : { ...action, kind: this.object(source!.objectId).kind, content: source!.content, assets: source!.assets, inputs: [{ revisionId: source!.id, purpose: 'source', intent: 'derived_from' as const }] };
      const { kind, content, assets, inputs } = draft;
      if (kind === 'link' && !content.url) throw new ProjectError('invalid', 'Link requires URL');
      this.addRevision(action.revisionId, action.objectId, content, assets, inputs);
      this.db.prepare('INSERT INTO objects VALUES (?,?,?,1,1)').run(action.objectId, kind, action.revisionId);
      const after = this.object(action.objectId);
      changes.push({ table: 'objects', before: { ...after, active: false }, after, expected: 1 }); return;
    }
    if (action.type === 'edit') {
      const before = this.object(action.objectId); this.expect(before, action.expectedRowVersion);
      if (!before.active || (before.kind === 'link' && !action.content.url)) throw new ProjectError('invalid', 'Object is inactive or link URL is missing');
      this.addRevision(action.revisionId, before.id, action.content, action.assets, action.inputs);
      this.write({ ...before, headRevisionId: action.revisionId }, 'objects', action.expectedRowVersion);
      changes.push({ table: 'objects', before, after: this.object(before.id), expected: before.rowVersion + 1 }); return;
    }
    if (action.type === 'place') {
      if (this.db.prepare('SELECT id FROM instances WHERE id=?').get(action.instanceId)) throw new ProjectError('invalid', 'Instance ID already exists');
      if (!this.object(action.objectId).active) throw new ProjectError('invalid', 'Inactive object');
      if (action.fixedRevisionId && this.revision(action.fixedRevisionId).objectId !== action.objectId) throw new ProjectError('invalid', 'Fixed revision belongs to another object');
      this.db.prepare('INSERT INTO instances VALUES (?,?,?,?,1,0)').run(action.instanceId, action.objectId, action.fixedRevisionId ?? null, JSON.stringify(action.geometry));
      const after = this.instance(action.instanceId);
      changes.push({ table: 'instances', before: { ...after, removed: true }, after, expected: 1 }); return;
    }
    const before = this.instance(action.instanceId); this.expect(before, action.expectedRowVersion);
    this.write(action.type === 'layout' ? { ...before, geometry: action.geometry } : { ...before, removed: true }, 'instances', before.rowVersion);
    changes.push({ table: 'instances', before, after: this.instance(before.id), expected: before.rowVersion + 1 });
  }
  execute(raw: WorkspaceCommand, prepared = new Map<string, { asset: Asset; mtime: number; ctime:number; metadata: unknown; file?: ProjectFile }>()): { change: Change; undoToken?: string } {
    this.assertOpen();
    const command = WorkspaceCommand.parse(raw);
    const assets: string[] = [];
    const changes: Saved[] = [];
    let history: History | undefined;
    if (command.type === 'batch') {
      for (const action of command.actions) if (action.type === 'asset') {
        const proof = prepared.get(action.asset.id);
        const info = proof ? statSync(projectPath(this.root, action.asset.path)) : undefined;
        if (!proof || JSON.stringify(Asset.parse(proof.asset)) !== JSON.stringify(action.asset) || info!.mtimeMs !== proof.mtime || info!.ctimeMs !== proof.ctime || info!.size !== action.asset.bytes) this.validateAsset(action.asset);
      }
    } else {
      history = command.type === 'redo' ? this.redo.at(-1) : command.token ? this.undo.find(item => item.token === command.token) : this.undo.at(-1);
      if (!history) throw new ProjectError('invalid', 'Undo/redo item is unavailable');
    }
    try { transaction(this.db, () => {
      if (command.type === 'batch') {
        for (const action of command.actions) this.apply(action, changes, assets);
        for (const id of assets) {
          const proof = prepared.get(id);
          if (proof) {
            this.db.prepare('INSERT INTO asset_metadata VALUES (?,?,?,?)').run(id, JSON.stringify(proof.metadata), proof.mtime, proof.ctime);
            const f = proof.file;
            if (f) this.db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET name=excluded.name,type=excluded.type,bytes=excluded.bytes,mtime=excluded.mtime,status=excluded.status,assetId=excluded.assetId').run(f.id, f.path, f.name, f.type, f.bytes, f.mtime, f.status, id);
          }
        }
      } else {
        for (const change of history!.changes) this.expect(this.get(change.table, change.after.id), change.expected);
        for (const change of history!.changes) {
          const before = this.get(change.table, change.after.id);
          this.write(command.type === 'undo' ? change.before : change.after, change.table, change.expected);
          changes.push({ table: change.table, before, after: this.get(change.table, before.id), expected: before.rowVersion + 1 });
        }
      }
      for (const change of changes) {
        const current = this.get(change.table, change.after.id);
        const object = change.table === 'objects' ? current as WorkspaceObject : this.object((current as CanvasInstance).objectId);
        if (!object.active && this.db.prepare('SELECT id FROM instances WHERE object_id=? AND removed=0 LIMIT 1').get(object.id)) throw new ProjectError('conflict', 'Active placement requires an active object', change.before.rowVersion, current);
      }
    }); } catch (error) {
      if (error instanceof ProjectError && error.code === 'conflict') {
        const entity = error.current as Entity;
        const table = 'objectId' in entity ? 'instances' : 'objects';
        const current = this.db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(entity.id) ? this.get(table, entity.id) : undefined;
        throw new ProjectError('conflict', error.message, error.baseline, current);
      }
      throw error;
    }
    let token: string | undefined;
    if (command.type === 'batch') {
      // One entity can be changed several times in a batch; undo restores its first state.
      const merged = new Map<string, Saved>();
      for (const item of changes) {
        const key = `${item.table}:${item.after.id}`, prior = merged.get(key);
        merged.set(key, prior ? { ...item, before: prior.before } : item);
      }
      if (merged.size) { token = randomUUID(); this.undo.push({ token, changes: [...merged.values()] }); }
      this.undo = this.undo.slice(-100); this.redo = [];
    } else {
      const source = command.type === 'undo' ? this.undo : this.redo;
      source.splice(source.indexOf(history!), 1);
      for (const changed of changes) {
        const original = history!.changes.find(c => c.table === changed.table && c.after.id === changed.after.id)!;
        const destination = command.type === 'undo' ? original.before : original.after;
        for (const item of [...this.undo, ...this.redo]) for (const c of item.changes) {
          if (c.table === changed.table && c.after.id === changed.after.id && c.expected === destination.rowVersion) {
            c.expected = changed.after.rowVersion;
            (this.undo.includes(item) ? c.after : c.before).rowVersion = changed.after.rowVersion;
          }
        }
        original.expected = changed.after.rowVersion;
        destination.rowVersion = changed.after.rowVersion;
      }
      (command.type === 'undo' ? this.redo : this.undo).push(history!);
    }
    const change: Change = { projectId: this.projectId,
      objects: [...new Map(changes.filter(c => c.table === 'objects').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()],
      instances: [...new Map(changes.filter(c => c.table === 'instances').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()], assets };
    for (const listener of this.listeners) { try { listener(change); } catch (error) { console.error('Project subscriber failed:', error); } }
    return { change, ...(token ? { undoToken: token } : {}) };
  }
}
