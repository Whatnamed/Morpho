import { Metadata, type ProjectFile } from '../../shared/assets';
import { randomUUID, createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  Asset,
  CanvasAssetSummary,
  CanvasFileSummary,
  CanvasInstance,
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  Revision,
  WorkspaceCommand,
  WorkspaceContentSummary,
  WorkspaceObject,
  type Change,
  type WorkspaceAction,
  type Workspace as WorkspaceState
} from '../../shared/projects';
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
    const memRow = this.db.prepare('SELECT memory_revision_id AS memoryRevisionId,memory_version AS memoryVersion,coverage,delivered_chars AS deliveredChars,total_chars AS totalChars,session_id AS sessionId,run_id AS runId FROM revision_memory_refs WHERE revision_id=?').get(id);
    return Revision.parse({ ...row, content: JSON.parse(String(row.content)),
      assets: this.db.prepare('SELECT asset_id AS assetId,role FROM revision_assets WHERE revision_id=?').all(id),
      inputs: this.db.prepare('SELECT input_id AS revisionId,purpose,intent FROM revision_inputs WHERE revision_id=?').all(id),
      files: this.db.prepare('SELECT file_id AS fileId,role FROM revision_files WHERE revision_id=?').all(id),
      ...(memRow ? { memoryRef: {
        memoryRevisionId: memRow.memoryRevisionId ? String(memRow.memoryRevisionId) : null,
        memoryVersion: Number(memRow.memoryVersion),
        coverage: String(memRow.coverage),
        deliveredChars: Number(memRow.deliveredChars),
        totalChars: Number(memRow.totalChars),
        ...(memRow.sessionId ? { sessionId: String(memRow.sessionId) } : {}),
        ...(memRow.runId ? { runId: String(memRow.runId) } : {})
      } } : {}) });
  }
  state(): WorkspaceState {
    this.assertOpen();
    return { objects: this.db.prepare('SELECT id FROM objects').all().map(row => this.object(String(row.id))),
      revisions: this.db.prepare('SELECT id FROM revisions').all().map(row => this.revision(String(row.id))),
      assets: this.db.prepare('SELECT * FROM assets').all().map(row => Asset.parse(row)),
      instances: this.db.prepare('SELECT id FROM instances').all().map(row => this.instance(String(row.id))) };
  }
  private assetSummary(assetId: string): CanvasAssetSummary | null {
    const row = this.db.prepare('SELECT * FROM assets WHERE id=?').get(assetId);
    if (!row) return null;
    const asset = Asset.parse(row);
    const metaRow = this.db.prepare('SELECT metadata FROM asset_metadata WHERE asset_id=?').get(assetId);
    const meta = metaRow ? Metadata.parse(JSON.parse(String(metaRow.metadata))) : undefined;
    return CanvasAssetSummary.parse({
      id: asset.id,
      path: asset.path,
      ownership: asset.ownership,
      mime: meta?.mime ?? asset.mime,
      ...(meta?.width !== undefined ? { width: meta.width } : {}),
      ...(meta?.height !== undefined ? { height: meta.height } : {}),
      ...(meta?.pages !== undefined ? { pages: meta.pages } : {})
    });
  }
  private fileSummary(fileId: string): CanvasFileSummary | null {
    const row = this.db.prepare('SELECT id,path,name,type,status,assetId FROM project_files WHERE id=?').get(fileId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  private fileSummaryByAsset(assetId: string): CanvasFileSummary | null {
    const row = this.db.prepare('SELECT id,path,name,type,status,assetId FROM project_files WHERE assetId=? LIMIT 1').get(assetId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  viewState(): CanvasViewState | null {
    this.assertOpen();
    const row = this.db.prepare("SELECT value FROM view_settings WHERE key='canvas'").get();
    return row ? CanvasViewState.parse(JSON.parse(String(row.value))) : null;
  }
  saveViewState(raw: CanvasViewState): CanvasViewState {
    this.assertOpen();
    const state = CanvasViewState.parse(raw);
    transaction(this.db, () => {
      this.db.prepare("INSERT INTO view_settings VALUES ('canvas',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
        .run(JSON.stringify(state), new Date().toISOString());
    });
    return state;
  }
  canvas(): CanvasProjection {
    this.assertOpen();
    const activeObjects = this.db.prepare('SELECT id FROM objects WHERE active=1').all().map(row => this.object(String(row.id)));
    const objectMap = new Map(activeObjects.map(o => [o.id, o]));
    const activeInstances = this.db.prepare('SELECT id FROM instances WHERE removed=0').all()
      .map(row => this.instance(String(row.id)))
      .filter(inst => objectMap.has(inst.objectId))
      .sort((a, b) => a.geometry.order - b.geometry.order);
    const placedCounts = new Map<string, number>();
    for (const inst of activeInstances) placedCounts.set(inst.objectId, (placedCounts.get(inst.objectId) ?? 0) + 1);
    const resolveMedia = (rev: Revision, isFixed: boolean) => {
      const primaryAsset = rev.assets[0] ? this.assetSummary(rev.assets[0].assetId) : null;
      let primaryFile = !isFixed && rev.files[0] ? this.fileSummary(rev.files[0].fileId) : null;
      if (!primaryFile && !isFixed && primaryAsset && primaryAsset.ownership === 'user_file') {
        primaryFile = this.fileSummaryByAsset(primaryAsset.id);
      }
      return { primaryAsset, primaryFile };
    };
    const nodes = activeInstances.map(inst => {
      const obj = objectMap.get(inst.objectId)!;
      const revId = inst.fixedRevisionId ?? obj.headRevisionId;
      const rev = this.revision(revId);
      const { primaryAsset, primaryFile } = resolveMedia(rev, inst.fixedRevisionId !== null);
      return CanvasNodeProjection.parse({
        instanceId: inst.id,
        objectId: obj.id,
        kind: obj.kind,
        objectRowVersion: obj.rowVersion,
        instanceRowVersion: inst.rowVersion,
        headRevisionId: obj.headRevisionId,
        revisionId: rev.id,
        fixedRevisionId: inst.fixedRevisionId,
        geometry: inst.geometry,
        content: rev.content,
        assets: rev.assets,
        inputs: rev.inputs,
        files: rev.files,
        primaryAsset,
        primaryFile
      });
    });
    const contents = activeObjects.map(obj => {
      const rev = this.revision(obj.headRevisionId);
      const { primaryAsset, primaryFile } = resolveMedia(rev, false);
      return WorkspaceContentSummary.parse({
        objectId: obj.id,
        kind: obj.kind,
        headRevisionId: obj.headRevisionId,
        rowVersion: obj.rowVersion,
        title: rev.content.title,
        text: rev.content.text,
        ...(rev.content.url !== undefined ? { url: rev.content.url } : {}),
        placedCount: placedCounts.get(obj.id) ?? 0,
        primaryAsset,
        primaryFile
      });
    });
    return CanvasProjection.parse({ nodes, contents, viewState: this.viewState() });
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
  private addRevision(id: string, objectId: string, content: Revision['content'], assets: Revision['assets'], inputs: Revision['inputs'], files: Revision['files'], memoryRef?: Revision['memoryRef']) {
    if (this.db.prepare('SELECT id FROM revisions WHERE id=?').get(id)) throw new ProjectError('invalid', 'Revision ID already exists');
    for (const ref of assets) if (!this.db.prepare('SELECT id FROM assets WHERE id=?').get(ref.assetId)) throw new ProjectError('invalid', 'Unknown asset');
    for (const ref of files) if (!this.db.prepare('SELECT id FROM project_files WHERE id=?').get(ref.fileId)) throw new ProjectError('invalid', 'Unknown project file');
    for (const ref of inputs) this.revision(ref.revisionId);
    if (memoryRef && memoryRef.memoryRevisionId) {
      const mem = this.db.prepare('SELECT project_id,version FROM memory_revisions WHERE id=?').get(memoryRef.memoryRevisionId);
      if (!mem || String(mem.project_id) !== this.projectId || Number(mem.version) !== memoryRef.memoryVersion) {
        throw new ProjectError('invalid', 'Unknown or mismatched memory revision provenance');
      }
    }
    this.db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(id, objectId, JSON.stringify(content));
    for (const ref of assets) this.db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(id, ref.assetId, ref.role);
    for (const ref of inputs) this.db.prepare('INSERT INTO revision_inputs VALUES (?,?,?,?)').run(id, ref.revisionId, ref.purpose, ref.intent);
    for (const ref of files) this.db.prepare('INSERT INTO revision_files VALUES (?,?,?)').run(id, ref.fileId, ref.role);
    if (memoryRef) {
      this.db.prepare('INSERT INTO revision_memory_refs VALUES (?,?,?,?,?,?,?,?)').run(
        id,
        memoryRef.memoryRevisionId,
        memoryRef.memoryVersion,
        memoryRef.coverage,
        memoryRef.deliveredChars,
        memoryRef.totalChars,
        memoryRef.sessionId ?? null,
        memoryRef.runId ?? null
      );
    }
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
      const draft = action.type === 'create' ? action : { ...action, kind: this.object(source!.objectId).kind, content: source!.content, assets: source!.assets, inputs: [{ revisionId: source!.id, purpose: 'source', intent: 'derived_from' as const }], files: source!.files };
      const { kind, content, assets, inputs, files } = draft;
      if (kind === 'link' && !content.url) throw new ProjectError('invalid', 'Link requires URL');
      this.addRevision(action.revisionId, action.objectId, content, assets, inputs, files ?? [], action.type === 'create' ? action.memoryRef : undefined);
      this.db.prepare('INSERT INTO objects VALUES (?,?,?,1,1)').run(action.objectId, kind, action.revisionId);
      const after = this.object(action.objectId);
      changes.push({ table: 'objects', before: { ...after, active: false }, after, expected: 1 }); return;
    }
    if (action.type === 'edit') {
      const before = this.object(action.objectId); this.expect(before, action.expectedRowVersion);
      if (!before.active || (before.kind === 'link' && !action.content.url)) throw new ProjectError('invalid', 'Object is inactive or link URL is missing');
      this.addRevision(action.revisionId, before.id, action.content, action.assets, action.inputs, action.files ?? [], action.memoryRef);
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
  execute(raw: WorkspaceCommand, prepared = new Map<string, { asset: Asset; mtime: number; ctime:number; metadata: unknown; file?: ProjectFile }>(), generated?: { objectId:string; register:()=>void }): { change: Change; undoToken?: string } {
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
      generated?.register();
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
        // A paid result stays available in its batch after the user undoes its canvas placement.
        if(item.table==='objects' && item.after.id===generated?.objectId)continue;
        const key = `${item.table}:${item.after.id}`, prior = merged.get(key);
        merged.set(key, prior ? { ...item, before: prior.before } : item);
      }
      if (merged.size) {
        token = randomUUID();
        this.undo.push({ token, changes: [...merged.values()] });
        this.undo = this.undo.slice(-100);
        this.redo = [];
      }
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
