import { Metadata, type ProjectFile } from '../../shared/assets';
import { randomUUID, createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  Asset,
  CanvasAssetSummary,
  CanvasFileSummary,
  CanvasInstance, CanvasGroup,
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  ObjectOrigin,
  PREVIOUS_REVISION_PURPOSE,
  Revision,
  WorkspaceCommand,
  WorkspaceContentSummary,
  WorkspaceObject,
  type Change,
  type Geometry,
  type WorkspaceAction,
  type Workspace as WorkspaceState
} from '../../shared/projects';
import { ProjectError, transaction } from '../storage/database';
import { pathKey, projectDatabaseFiles, projectPath, materialPath } from '../storage/project-paths';

function hashPublished(path: string) {
  const fd = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
  try { for (;;) { const size = readSync(fd, buffer); if (!size) break; hash.update(buffer.subarray(0, size)); } return hash.digest('hex'); } finally { closeSync(fd); }
}
type Entity = WorkspaceObject | CanvasInstance | CanvasGroup;
type Saved = { table: 'objects' | 'instances' | 'canvas_groups'; before: Entity; after: Entity; expected: number };
type History = { token: string; changes: Saved[] };
function containsCenter(box: Geometry, placement: Geometry) {
  const x = placement.x + placement.width / 2, y = placement.y + placement.height / 2;
  return x >= box.x && y >= box.y && x <= box.x + box.width && y <= box.y + box.height;
}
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
    const row = this.db.prepare('SELECT id,kind,head_revision_id AS headRevisionId,row_version AS rowVersion,active,attributes FROM objects WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Object not found: ${id}`);
    return WorkspaceObject.parse({ ...row, attributes: JSON.parse(String(row.attributes)), active: Boolean(row.active) });
  }
  instance(id: string): CanvasInstance {
    this.assertOpen();
    const row = this.db.prepare('SELECT id,object_id AS objectId,fixed_revision_id AS fixedRevisionId,geometry,row_version AS rowVersion,hidden,locked,sectionId,stackId,removed FROM instances WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Instance not found: ${id}`);
    return CanvasInstance.parse({ ...row, hidden: Boolean(row.hidden), locked: Boolean(row.locked), geometry: JSON.parse(String(row.geometry)), removed: Boolean(row.removed) });
  }
  private group(id: string): CanvasGroup {
    const row = this.db.prepare('SELECT id,kind,title,geometry,locked,coverId,row_version AS rowVersion,removed FROM canvas_groups WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid','空间容器不存在');
    return CanvasGroup.parse({...row, locked:!!row.locked, geometry: JSON.parse(String(row.geometry)), removed: Boolean(row.removed)});
  }
  private groups(activeOnly: boolean) {
    return this.db.prepare('SELECT id FROM canvas_groups' + (activeOnly ? ' WHERE removed=0' : '') + ' ORDER BY id').all().map(row => this.group(String(row.id)));
  }
  private sectionAt(geometry: Geometry, previousId?: string | null) {
    const sections = this.groups(true).filter(group => group.kind === 'section' && containsCenter(group.geometry, geometry));
    return sections.find(group => group.id === previousId)?.id ?? sections.sort((a, b) => b.geometry.order - a.geometry.order)[0]?.id ?? null;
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
    return { groups: this.groups(false), objects: this.db.prepare('SELECT id FROM objects').all().map(row => this.object(String(row.id))),
      revisions: this.db.prepare('SELECT id FROM revisions').all().map(row => this.revision(String(row.id))),
      assets: this.db.prepare('SELECT * FROM assets').all().map(row => Asset.parse(row)),
      instances: this.db.prepare('SELECT id FROM instances').all().map(row => this.instance(String(row.id))) };
  }
  private effectiveAssetRow(assetId: string): { asset: Asset; purgedAt: number | null } | null {
    const row = this.db.prepare('SELECT a.*, s.current_path AS currentPath, s.purged_at AS purgedAt FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE a.id=?').get(assetId);
    if (!row) return null;
    return {
      asset: Asset.parse({ id: row.id, path: row.currentPath ?? row.path, ownership: row.ownership, mime: row.mime, bytes: row.bytes, sha256: row.sha256 }),
      purgedAt: row.purgedAt === null || row.purgedAt === undefined ? null : Number(row.purgedAt)
    };
  }
  private assetSummary(assetId: string): CanvasAssetSummary | null {
    const found = this.effectiveAssetRow(assetId);
    if (!found || found.purgedAt !== null) return null;
    const { asset } = found;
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
    const row = this.db.prepare(
      'SELECT f.id,f.path,f.name,f.type,f.status,f.assetId FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE f.id=? AND m.trashed_at IS NULL AND m.purged_at IS NULL'
    ).get(fileId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  private fileSummaryByAsset(assetId: string): CanvasFileSummary | null {
    const row = this.db.prepare(
      'SELECT f.id,f.path,f.name,f.type,f.status,f.assetId FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE f.assetId=? AND m.trashed_at IS NULL AND m.purged_at IS NULL LIMIT 1'
    ).get(assetId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  private deriveOrigin(objectId: string, kind: WorkspaceObject['kind']): ObjectOrigin {
    const meta = this.db.prepare('SELECT source_kind FROM object_meta WHERE object_id=?').get(objectId);
    if (meta?.source_kind) return ObjectOrigin.parse(meta.source_kind);
    if (this.db.prepare('SELECT 1 FROM image_results WHERE objectId=? LIMIT 1').get(objectId)) return 'ai';
    const firstRev = this.db.prepare('SELECT id FROM revisions WHERE object_id=? ORDER BY rowid ASC LIMIT 1').get(objectId);
    if (firstRev) {
      const revId = String(firstRev.id);
      if (this.db.prepare('SELECT 1 FROM revision_memory_refs WHERE revision_id=? AND run_id IS NOT NULL LIMIT 1').get(revId)) return 'ai';
      if (kind === 'image' || kind === 'document' || kind === 'deliverable') {
        if (this.db.prepare('SELECT 1 FROM revision_files WHERE revision_id=? LIMIT 1').get(revId)) return 'imported';
        if (this.db.prepare("SELECT 1 FROM revision_assets ra JOIN assets a ON a.id=ra.asset_id WHERE ra.revision_id=? AND a.ownership='user_file' LIMIT 1").get(revId)) return 'imported';
      }
    }
    return 'unknown';
  }
  private recordObjectMeta(objectId: string, sourceKind: ObjectOrigin) {
    const now = Date.now();
    this.db.prepare(
      'INSERT INTO object_meta(object_id,created_at,updated_at,source_kind,purged_at) VALUES(?,?,?,?,NULL) ON CONFLICT(object_id) DO UPDATE SET updated_at=excluded.updated_at'
    ).run(objectId, now, now, sourceKind);
  }
  private touchObjectMeta(objectId: string, kind: WorkspaceObject['kind']) {
    const now = Date.now();
    const existing = this.db.prepare('SELECT object_id FROM object_meta WHERE object_id=?').get(objectId);
    if (existing) {
      this.db.prepare('UPDATE object_meta SET updated_at=? WHERE object_id=?').run(now, objectId);
    } else {
      this.db.prepare('INSERT INTO object_meta(object_id,created_at,updated_at,source_kind,purged_at) VALUES(?,?,?,?,NULL)')
        .run(objectId, now, now, this.deriveOrigin(objectId, kind));
    }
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
    const activeRows = this.db.prepare('SELECT id, rowid FROM objects WHERE active=1').all();
    const orderSeqMap = new Map(activeRows.map(r => [String(r.id), Number(r.rowid)]));
    const activeObjects = activeRows.map(row => this.object(String(row.id)));
    const objectMap = new Map(activeObjects.map(o => [o.id, o]));
    const activeInstances = this.db.prepare('SELECT id FROM instances WHERE removed=0').all()
      .map(row => this.instance(String(row.id)))
      .filter(inst => objectMap.has(inst.objectId))
      .sort((a, b) => a.geometry.order - b.geometry.order || a.id.localeCompare(b.id));
    const placedCounts = new Map<string, number>();
    const visibleCounts = new Map<string, number>();
    const hiddenCounts = new Map<string, number>();
    for (const inst of activeInstances) {
      placedCounts.set(inst.objectId, (placedCounts.get(inst.objectId) ?? 0) + 1);
      if (inst.hidden) hiddenCounts.set(inst.objectId, (hiddenCounts.get(inst.objectId) ?? 0) + 1);
      else visibleCounts.set(inst.objectId, (visibleCounts.get(inst.objectId) ?? 0) + 1);
    }
    const removedSet = new Set(
      this.db.prepare('SELECT DISTINCT object_id FROM instances WHERE removed=1').all().map(r => String(r.object_id))
    );
    const metaMap = new Map(
      this.db.prepare('SELECT object_id, created_at, updated_at, source_kind FROM object_meta').all().map(r => [
        String(r.object_id),
        { createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), sourceKind: ObjectOrigin.parse(r.source_kind) }
      ])
    );
    const adoptedMap = new Map(
      this.db.prepare('SELECT file_id, adopted_asset_id FROM project_file_meta WHERE adopted_asset_id IS NOT NULL').all()
        .map(r => [String(r.file_id), String(r.adopted_asset_id)])
    );
    const resolveMedia = (rev: Revision, isFixed: boolean) => {
      const primary=rev.assets.find(a=>a.role==='entry')??rev.assets[0];
      const primaryAsset = primary ? this.assetSummary(primary.assetId) : null;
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
        geometry: inst.geometry, hidden: inst.hidden, locked: inst.locked, sectionId: inst.sectionId, stackId: inst.stackId, attributes: obj.attributes,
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
      const placedCount = placedCounts.get(obj.id) ?? 0;
      const visiblePlacedCount = visibleCounts.get(obj.id) ?? 0;
      const hiddenPlacedCount = hiddenCounts.get(obj.id) ?? 0;
      const placementStatus = visiblePlacedCount > 0
        ? 'placed' as const
        : hiddenPlacedCount > 0
          ? 'hidden_only' as const
          : removedSet.has(obj.id)
            ? 'removed' as const
            : 'never_placed' as const;
      const meta = metaMap.get(obj.id);
      const sourceKind = meta?.sourceKind ?? this.deriveOrigin(obj.id, obj.kind);
      const adoptedAssetId = primaryFile ? adoptedMap.get(primaryFile.id) : undefined;
      const fileOutdated = Boolean(
        primaryFile &&
        primaryFile.status === 'changed' &&
        (!adoptedAssetId || primaryAsset?.id !== adoptedAssetId)
      );
      return WorkspaceContentSummary.parse({
        objectId: obj.id,
        kind: obj.kind,
        headRevisionId: obj.headRevisionId,
        rowVersion: obj.rowVersion,
        title: rev.content.title,
        text: rev.content.text,
        ...(rev.content.url !== undefined ? { url: rev.content.url } : {}),
        placedCount,
        visiblePlacedCount,
        hiddenPlacedCount,
        placementStatus,
        sourceKind,
        createdAt: meta?.createdAt ?? null,
        updatedAt: meta?.updatedAt ?? null,
        orderSeq: orderSeqMap.get(obj.id) ?? 0,
        fileOutdated,
        primaryAsset,
        primaryFile
      });
    });
    return CanvasProjection.parse({ groups: this.groups(true), nodes, contents, viewState: this.viewState() });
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
    if (table === 'canvas_groups') {
      const group = entity as CanvasGroup;
      if (this.db.prepare('UPDATE canvas_groups SET title=?,geometry=?,removed=?,locked=?,coverId=?,row_version=row_version+1 WHERE id=? AND row_version=?')
        .run(group.title,JSON.stringify(group.geometry),Number(group.removed),Number(!!group.locked),group.coverId??null,group.id,expected).changes !== 1) this.expect(this.group(group.id),expected);
      return;
    }
    const inst = entity as CanvasInstance;
    const result = table === 'objects'
      ? this.db.prepare('UPDATE objects SET attributes=?,head_revision_id=?,active=?,row_version=row_version+1 WHERE id=? AND row_version=?').run(JSON.stringify((entity as WorkspaceObject).attributes ?? {}),(entity as WorkspaceObject).headRevisionId, Number((entity as WorkspaceObject).active), entity.id, expected)
      : this.db.prepare('UPDATE instances SET hidden=?,locked=?,sectionId=?,stackId=?,geometry=?,removed=?,row_version=row_version+1 WHERE id=? AND row_version=?').run(Number(!!inst.hidden),Number(!!inst.locked),inst.sectionId ?? null,inst.stackId ?? null,JSON.stringify(inst.geometry), Number((entity as CanvasInstance).removed), entity.id, expected);
    if (result.changes !== 1) this.expect(this.get(table, entity.id), expected);
  }
  private get(table: Saved['table'], id: string): Entity { return table === 'objects' ? this.object(id) : table === 'canvas_groups' ? this.group(id) : this.instance(id); }
  private apply(action: WorkspaceAction, changes: Saved[], assetIds: string[]) {
    if (action.type === 'group') {
      this.db.prepare('INSERT INTO canvas_groups(id,kind,title,geometry,row_version,removed) VALUES(?,?,?,?,1,0)').run(action.groupId,action.kind,action.title,JSON.stringify(action.geometry));
      const after = this.group(action.groupId);
      changes.push({table:'canvas_groups',before:{...after,removed:true},after,expected:1});
      return;
    }
    if (action.type === 'updateGroup') {
      const before = this.group(action.groupId);
      this.expect(before,action.expectedRowVersion);
      if (before.removed) throw new ProjectError('invalid','空间容器已移出');
      if(before.locked && action.geometry){
        const parent=before.kind==='stack' && this.db.prepare('SELECT sectionId FROM instances WHERE stackId=? AND removed=0 LIMIT 1').get(before.id);
        const frame=parent&&changes.find(c=>c.table==='canvas_groups'&&c.after.id===parent.sectionId);
        if(!frame || action.geometry.width!==before.geometry.width || action.geometry.height!==before.geometry.height ||
          action.geometry.x-before.geometry.x!==(frame.after as CanvasGroup).geometry.x-(frame.before as CanvasGroup).geometry.x ||
          action.geometry.y-before.geometry.y!==(frame.after as CanvasGroup).geometry.y-(frame.before as CanvasGroup).geometry.y)
          throw new ProjectError('invalid','容器位置已锁定');
      }
      if(action.coverId && (before.kind!=='stack'||this.instance(action.coverId).stackId!==before.id))throw new ProjectError('invalid','主显图片必须属于当前叠卡');
      this.write({...before,locked:action.locked??before.locked,coverId:action.coverId===undefined?before.coverId:action.coverId,title:action.title ?? before.title,geometry:action.geometry ?? before.geometry,removed:action.removed ?? false},'canvas_groups',before.rowVersion);
      changes.push({table:'canvas_groups',before,after:this.group(before.id),expected:before.rowVersion+1});
      return;
    }
    if (action.type === 'attributes') {
      const before = this.object(action.objectId);
      this.expect(before,action.expectedRowVersion);
      if (!before.active) throw new ProjectError('invalid','对象已移出');
      this.write({...before,attributes:{...before.attributes,...action.attributes}},'objects',before.rowVersion);
      this.touchObjectMeta(before.id, before.kind);
      changes.push({table:'objects',before,after:this.object(before.id),expected:before.rowVersion+1});
      return;
    }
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
      if(action.type==='copy' && action.fixedSource && source){
        if(source.files.length && !source.assets.length)throw new ProjectError('invalid','固定修订没有可用的原始字节');
        draft.files=[];
        draft.assets=source.assets.map(ref=>{
          const found=this.effectiveAssetRow(ref.assetId);
          if(!found || found.purgedAt!==null)throw new ProjectError('invalid','固定历史字节缺失');
          const asset=found.asset;
          if(asset.ownership!=='user_file')return ref;
          const snapshots=this.db.prepare("SELECT a.id FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE a.ownership='snapshot' AND a.sha256=? AND s.purged_at IS NULL").all(asset.sha256);
          for(const row of snapshots){
            const snap=this.effectiveAssetRow(String(row.id));
            if(!snap || snap.purgedAt!==null)continue;
            try{this.validateAsset(snap.asset);return {...ref,assetId:snap.asset.id};}catch{continue;}
          }
          throw new ProjectError('invalid','固定历史字节缺失');
        });
      }
      const { kind, content, assets, inputs, files } = draft;
      if (kind === 'link' && !content.url) throw new ProjectError('invalid', 'Link requires URL');
      this.addRevision(action.revisionId, action.objectId, content, assets, inputs, files ?? [], action.type === 'create' ? action.memoryRef : undefined);
      this.db.prepare('INSERT INTO objects(id,kind,head_revision_id,row_version,active,attributes) VALUES (?,?,?,1,1,?)').run(action.objectId, kind, action.revisionId, JSON.stringify(source ? this.object(source.objectId).attributes : {}));
      const origin: ObjectOrigin = action.type === 'create'
        ? (action.origin ?? (action.memoryRef?.runId ? 'ai' : ((files?.length || assets.length) && ['image', 'document', 'deliverable'].includes(kind) ? 'imported' : 'manual')))
        : this.deriveOrigin(source!.objectId, kind);
      this.recordObjectMeta(action.objectId, origin);
      const after = this.object(action.objectId);
      changes.push({ table: 'objects', before: { ...after, active: false }, after, expected: 1 }); return;
    }
    if (action.type === 'edit' || action.type === 'editText') {
      const before = this.object(action.objectId); this.expect(before, action.expectedRowVersion);
      if (!before.active) throw new ProjectError('invalid', 'Object is inactive');
      if (action.type === 'editText') {
        const previous = this.revision(before.headRevisionId);
        const content = { ...previous.content, title: action.title, text: action.text ?? previous.content.text };
        this.addRevision(action.revisionId, before.id, content, previous.assets, [
          { revisionId: previous.id, purpose: PREVIOUS_REVISION_PURPOSE, intent: 'derived_from' }
        ], previous.files);
      } else {
        if (before.kind === 'link' && !action.content.url) throw new ProjectError('invalid', 'Link requires URL');
        this.addRevision(action.revisionId, before.id, action.content, action.assets, action.inputs, action.files ?? [], action.memoryRef);
      }
      this.write({ ...before, headRevisionId: action.revisionId }, 'objects', action.expectedRowVersion);
      this.touchObjectMeta(before.id, before.kind);
      changes.push({ table: 'objects', before, after: this.object(before.id), expected: before.rowVersion + 1 }); return;
    }
    if (action.type === 'place') {
      if (this.db.prepare('SELECT id FROM instances WHERE id=?').get(action.instanceId)) throw new ProjectError('invalid', 'Instance ID already exists');
      if (!this.object(action.objectId).active) throw new ProjectError('invalid', 'Inactive object');
      if (action.fixedRevisionId && this.revision(action.fixedRevisionId).objectId !== action.objectId) throw new ProjectError('invalid', 'Fixed revision belongs to another object');
      this.db.prepare('INSERT INTO instances(id,object_id,fixed_revision_id,geometry,sectionId,row_version,removed) VALUES (?,?,?,?,?,1,0)')
        .run(action.instanceId, action.objectId, action.fixedRevisionId ?? null, JSON.stringify(action.geometry), this.sectionAt(action.geometry));
      const after = this.instance(action.instanceId);
      changes.push({ table: 'instances', before: { ...after, removed: true, sectionId: null }, after, expected: 1 }); return;
    }
    const before = this.instance(action.instanceId); this.expect(before, action.expectedRowVersion);
    if (before.removed) throw new ProjectError('invalid','摆放已移出');
    let updated = {...before};
    if (action.type === 'layout') {
      if (before.locked) throw new ProjectError('invalid','摆放已锁定');
      updated.geometry = action.geometry;
      const { x, y } = action.geometry;
      if (before.stackId && (x !== before.geometry.x || y !== before.geometry.y) && !containsCenter(this.group(before.stackId).geometry, action.geometry)) updated.stackId = null;
      if (!updated.stackId) updated.sectionId = this.sectionAt(action.geometry, before.sectionId);
    } else if (action.type === 'organize') {
      updated={...before,hidden:action.hidden??before.hidden,locked:action.locked??before.locked,
        sectionId:action.sectionId===undefined?before.sectionId:action.sectionId,stackId:action.stackId===undefined?before.stackId:action.stackId,
        geometry:{...before.geometry,order:action.order ?? before.geometry.order}};
    } else if (action.type === 'carry') {
      const frame=changes.find(c=>c.table==='canvas_groups'&&c.after.id===action.groupId);
      if(!frame || (frame.after as CanvasGroup).geometry.x-(frame.before as CanvasGroup).geometry.x!==action.delta.x ||
         (frame.after as CanvasGroup).geometry.y-(frame.before as CanvasGroup).geometry.y!==action.delta.y)
        throw new ProjectError('invalid','移动成员需要同一事务内对应的容器位移');
      if (action.groupId!==before.sectionId && action.groupId!==before.stackId) throw new ProjectError('invalid','摆放不属于此容器');
      updated.geometry={...before.geometry,x:before.geometry.x+action.delta.x,y:before.geometry.y+action.delta.y};
    } else updated={...before,removed:true,stackId:null,sectionId:null};
    this.write(updated,'instances',before.rowVersion);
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
        const memberships = new Set<string>();
        for (const change of changes) if (change.table==='instances') {
          const before=change.before as CanvasInstance, after=change.after as CanvasInstance;
          if(before.sectionId!==after.sectionId && after.stackId)memberships.add(after.stackId);
          for (const field of ['stackId','sectionId'] as const) if (before[field]!==after[field]) {
            if (before[field]) memberships.add(before[field]);
            if (after[field]) memberships.add(after[field]);
          }
        }
        for (const id of memberships) if (!changes.some(c=>c.table==='canvas_groups' && c.after.id===id)) {
          const before=this.group(id);
          this.write(before,'canvas_groups',before.rowVersion);
          changes.push({table:'canvas_groups',before,after:this.group(id),expected:before.rowVersion+1});
        }
        const stacks=new Set(changes.filter(c=>c.table==='canvas_groups'&&(c.after as CanvasGroup).kind==='stack').map(c=>c.after.id));
        for(const id of stacks){
          const stack=this.group(id);
          if(stack.removed)continue;
          const rows=this.db.prepare('SELECT id,sectionId FROM instances WHERE stackId=? AND removed=0').all(id);
          if(new Set(rows.map(r=>r.sectionId)).size>1)throw new ProjectError('invalid','叠卡作为整体归属同一分区');
          if(rows.length<2){
            if(command.actions.some(a=>a.type==='group'&&a.groupId===id))throw new ProjectError('invalid','收成叠卡至少需要两张图片');
            if(rows.length){const n=this.instance(String(rows[0].id));this.apply({type:'organize',instanceId:n.id,expectedRowVersion:n.rowVersion,stackId:null},changes,assets);}
            this.apply({type:'updateGroup',groupId:id,expectedRowVersion:stack.rowVersion,removed:true},changes,assets);
          }else if(stack.coverId&&!rows.some(r=>r.id===stack.coverId))this.apply({type:'updateGroup',groupId:id,expectedRowVersion:stack.rowVersion,coverId:null},changes,assets);
        }
        for (const id of assets) {
          const proof = prepared.get(id);
          if (proof) {
            this.db.prepare('INSERT INTO asset_metadata VALUES (?,?,?,?)').run(id, JSON.stringify(proof.metadata), proof.mtime, proof.ctime);
            const f = proof.file;
            if (f) {
              this.db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET name=excluded.name,type=excluded.type,bytes=excluded.bytes,mtime=excluded.mtime,status=excluded.status,assetId=excluded.assetId').run(f.id, f.path, f.name, f.type, f.bytes, f.mtime, f.status, id);
              const fileId = String(this.db.prepare('SELECT id FROM project_files WHERE path=?').get(f.path)!.id);
              this.db.prepare('INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,adopted_asset_id=NULL,trashed_at=NULL,purged_at=NULL').run(fileId, proof.ctime);
            }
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
        if (change.table==='canvas_groups') continue;
        const object = change.table === 'objects' ? current as WorkspaceObject : this.object((current as CanvasInstance).objectId);
        if (!object.active && this.db.prepare('SELECT id FROM instances WHERE object_id=? AND removed=0 LIMIT 1').get(object.id)) throw new ProjectError('conflict', 'Active placement requires an active object', change.before.rowVersion, current);
      }
      const invalidMember = this.db.prepare(`SELECT i.id FROM instances i JOIN objects o ON o.id=i.object_id
        LEFT JOIN canvas_groups s ON s.id=i.sectionId LEFT JOIN canvas_groups t ON t.id=i.stackId
        WHERE i.removed=0 AND ((s.id IS NOT NULL AND (s.removed=1 OR s.kind!='section')) OR
        (t.id IS NOT NULL AND (t.removed=1 OR t.kind!='stack' OR o.kind!='image'))) LIMIT 1`).get();
      if (invalidMember) throw new ProjectError('conflict','容器成员已变化',undefined,this.instance(String(invalidMember.id)));
      generated?.register();
    }); } catch (error) {
      if (error instanceof ProjectError && error.code === 'conflict') {
        const entity = error.current as Entity;
        const table = 'objectId' in entity ? 'instances' : 'title' in entity ? 'canvas_groups' : 'objects';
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
      groups: [...new Map(changes.filter(c => c.table === 'canvas_groups').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()],
      objects: [...new Map(changes.filter(c => c.table === 'objects').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()],
      instances: [...new Map(changes.filter(c => c.table === 'instances').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()], assets };
    this.notify(change);
    return { change, ...(token ? { undoToken: token } : {}) };
  }
  private notify(change: Change) {
    for (const listener of this.listeners) { try { listener(change); } catch (error) { console.error('Project subscriber failed:', error); } }
  }
  executableHistoryRefs(): { objectIds: Set<string>; revisionIds: Set<string>; assetIds: Set<string>; fileIds: Set<string> } {
    this.assertOpen();
    const objectIds = new Set<string>(), revisionIds = new Set<string>(), assetIds = new Set<string>(), fileIds = new Set<string>();
    const currentVersion = (table: Saved['table'], id: string) => {
      try { return this.get(table, id).rowVersion; } catch { return -1; }
    };
    const collectStack = (stack: History[], isUndo: boolean) => {
      const virtual = new Map<string, number>();
      const versionOf = (table: Saved['table'], id: string) => {
        const k = `${table}:${id}`;
        if (!virtual.has(k)) virtual.set(k, currentVersion(table, id));
        return virtual.get(k)!;
      };
      // Walk from top down; also check direct token-targeted entries whose current DB versions match.
      const reachable = new Set<History>();
      for (let i = stack.length - 1; i >= 0; i--) {
        const entry = stack[i];
        const ok = entry.changes.every(c => versionOf(c.table, c.after.id) === c.expected);
        if (!ok) continue;
        reachable.add(entry);
        for (const c of entry.changes) {
          const target = isUndo ? c.before : c.after;
          virtual.set(`${c.table}:${c.after.id}`, target.rowVersion);
        }
      }
      for (const entry of stack) {
        if (!reachable.has(entry) && entry.changes.every(c => currentVersion(c.table, c.after.id) === c.expected)) {
          reachable.add(entry);
        }
      }
      for (const entry of reachable) {
        for (const c of entry.changes) {
          const target = isUndo ? c.before : c.after;
          if (c.table === 'objects') {
            const o = target as WorkspaceObject;
            if (o.active) { objectIds.add(o.id); revisionIds.add(o.headRevisionId); }
          } else if (c.table === 'instances') {
            const inst = target as CanvasInstance;
            if (!inst.removed) {
              objectIds.add(inst.objectId);
              if (inst.fixedRevisionId) revisionIds.add(inst.fixedRevisionId);
              else {
                try { revisionIds.add(this.object(inst.objectId).headRevisionId); } catch { /* ignore */ }
              }
            }
          }
        }
      }
    };
    collectStack(this.undo, true);
    collectStack(this.redo, false);
    for (const revId of revisionIds) {
      for (const row of this.db.prepare('SELECT asset_id FROM revision_assets WHERE revision_id=?').all(revId)) assetIds.add(String(row.asset_id));
      for (const row of this.db.prepare('SELECT file_id FROM revision_files WHERE revision_id=?').all(revId)) fileIds.add(String(row.file_id));
    }
    return { objectIds, revisionIds, assetIds, fileIds };
  }
  trashObject(objectId: string, expectedRowVersion: number): { trashId: string; change: Change } {
    this.assertOpen();
    const trashId = randomUUID();
    const touchedObjects: Array<{ id: string; rowVersion: number }> = [];
    const touchedInstances: Array<{ id: string; rowVersion: number }> = [];
    const touchedGroups: Array<{ id: string; rowVersion: number }> = [];
    transaction(this.db, () => {
      const before = this.object(objectId);
      this.expect(before, expectedRowVersion);
      if (!before.active) throw new ProjectError('invalid', '对象已不在活动列表');
      const rev = this.revision(before.headRevisionId);
      const activeInstances = this.db.prepare('SELECT id FROM instances WHERE object_id=? AND removed=0').all(objectId)
        .map(row => this.instance(String(row.id)));
      const savedPlacements = activeInstances.map(inst => ({
        instanceId: inst.id,
        geometry: inst.geometry,
        hidden: Boolean(inst.hidden),
        locked: Boolean(inst.locked),
        sectionId: inst.sectionId ?? null,
        stackId: inst.stackId ?? null,
        fixedRevisionId: inst.fixedRevisionId
      }));
      const affectedSections = new Set<string>();
      const affectedStacks = new Set<string>();
      for (const inst of activeInstances) {
        if (inst.sectionId) affectedSections.add(inst.sectionId);
        if (inst.stackId) affectedStacks.add(inst.stackId);
        this.write({ ...inst, removed: true, sectionId: null, stackId: null }, 'instances', inst.rowVersion);
        touchedInstances.push({ id: inst.id, rowVersion: inst.rowVersion + 1 });
      }
      for (const stackId of affectedStacks) {
        const stack = this.group(stackId);
        if (stack.removed) continue;
        const remain = this.db.prepare('SELECT id FROM instances WHERE stackId=? AND removed=0').all(stackId);
        if (remain.length < 2) {
          if (remain.length === 1) {
            const lone = this.instance(String(remain[0].id));
            this.write({ ...lone, stackId: null }, 'instances', lone.rowVersion);
            touchedInstances.push({ id: lone.id, rowVersion: lone.rowVersion + 1 });
          }
          this.write({ ...stack, removed: true, coverId: null }, 'canvas_groups', stack.rowVersion);
          touchedGroups.push({ id: stack.id, rowVersion: stack.rowVersion + 1 });
        } else {
          const coverRemoved = stack.coverId && activeInstances.some(i => i.id === stack.coverId);
          this.write({ ...stack, coverId: coverRemoved ? null : stack.coverId }, 'canvas_groups', stack.rowVersion);
          touchedGroups.push({ id: stack.id, rowVersion: stack.rowVersion + 1 });
        }
      }
      for (const sectionId of affectedSections) {
        const section = this.group(sectionId);
        if (section.removed) continue;
        this.write(section, 'canvas_groups', section.rowVersion);
        touchedGroups.push({ id: section.id, rowVersion: section.rowVersion + 1 });
      }
      this.write({ ...before, active: false }, 'objects', before.rowVersion);
      touchedObjects.push({ id: before.id, rowVersion: before.rowVersion + 1 });
      const primaryAsset = rev.assets.find(a => a.role === 'entry') ?? rev.assets[0];
      const restoreState = { placements: savedPlacements };
      this.db.prepare(
        "INSERT INTO trash_items(id,kind,target_id,name,item_type,original_path,trash_path,asset_id,restore_state,deleted_at,purged_at,status) VALUES(?,'object',?,?,?,NULL,NULL,?,?,?,NULL,'trashed')"
      ).run(trashId, before.id, rev.content.title || before.kind, before.kind, primaryAsset?.assetId ?? null, JSON.stringify(restoreState), Date.now());
    });
    const change: Change = { projectId: this.projectId, groups: touchedGroups, objects: touchedObjects, instances: touchedInstances, assets: [] };
    this.notify(change);
    return { trashId, change };
  }
  restoreTrashedObject(trashId: string): { warnings: string[]; change: Change } {
    this.assertOpen();
    const warnings: string[] = [];
    const touchedObjects: Array<{ id: string; rowVersion: number }> = [];
    const touchedInstances: Array<{ id: string; rowVersion: number }> = [];
    const touchedGroups: Array<{ id: string; rowVersion: number }> = [];
    transaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM trash_items WHERE id=? AND kind='object' AND status='trashed'").get(trashId);
      if (!row) throw new ProjectError('invalid', '回收站中找不到可还原的内容对象');
      const objectId = String(row.target_id);
      const purged = this.db.prepare('SELECT purged_at FROM object_meta WHERE object_id=? AND purged_at IS NOT NULL').get(objectId);
      if (purged) throw new ProjectError('invalid', '该对象已永久清理，无法还原');
      const before = this.object(objectId);
      if (before.active) throw new ProjectError('conflict', '对象已处于活动状态', before.rowVersion, before);
      this.write({ ...before, active: true }, 'objects', before.rowVersion);
      touchedObjects.push({ id: before.id, rowVersion: before.rowVersion + 1 });
      const state = JSON.parse(String(row.restore_state)) as {
        placements?: Array<{ instanceId: string; geometry: Geometry; hidden: boolean; locked: boolean; sectionId: string | null; stackId: string | null; fixedRevisionId: string | null }>;
      };
      const touchedGroupIds = new Set<string>();
      for (const saved of state.placements ?? []) {
        let inst: CanvasInstance;
        try { inst = this.instance(saved.instanceId); } catch { warnings.push('部分原摆放记录不可用，内容仍可从资源重新放置'); continue; }
        if (!inst.removed) continue;
        let sectionId = saved.sectionId;
        let stackId = saved.stackId;
        if (sectionId) {
          const sec = this.db.prepare("SELECT id FROM canvas_groups WHERE id=? AND removed=0 AND kind='section'").get(sectionId);
          if (!sec) { sectionId = null; warnings.push('原所属分区已不存在，已恢复为独立摆放'); }
        }
        if (stackId) {
          const stk = this.db.prepare("SELECT id FROM canvas_groups WHERE id=? AND removed=0 AND kind='stack'").get(stackId);
          if (!stk || before.kind !== 'image') {
            stackId = null;
            warnings.push('原所属叠卡已不存在，已恢复为独立摆放');
          } else {
            const peer = this.db.prepare('SELECT sectionId FROM instances WHERE stackId=? AND removed=0 LIMIT 1').get(stackId);
            sectionId = peer?.sectionId ? String(peer.sectionId) : null;
          }
        }
        this.write({ ...inst, removed: false, geometry: saved.geometry, hidden: saved.hidden, locked: saved.locked, sectionId, stackId }, 'instances', inst.rowVersion);
        touchedInstances.push({ id: inst.id, rowVersion: inst.rowVersion + 1 });
        if (sectionId) touchedGroupIds.add(sectionId);
        if (stackId) touchedGroupIds.add(stackId);
      }
      for (const groupId of touchedGroupIds) {
        const g = this.group(groupId);
        this.write(g, 'canvas_groups', g.rowVersion);
        touchedGroups.push({ id: g.id, rowVersion: g.rowVersion + 1 });
      }
      this.db.prepare("UPDATE trash_items SET status='restored' WHERE id=?").run(trashId);
    });
    const change: Change = { projectId: this.projectId, groups: touchedGroups, objects: touchedObjects, instances: touchedInstances, assets: [] };
    this.notify(change);
    return { warnings: [...new Set(warnings)], change };
  }
  purgeTrashedObject(trashId: string) {
    this.assertOpen();
    transaction(this.db, () => {
      const row = this.db.prepare("SELECT * FROM trash_items WHERE id=? AND kind='object' AND status IN ('trashed','purge_failed')").get(trashId);
      if (!row) throw new ProjectError('invalid', '回收站中找不到目标对象条目');
      const objectId = String(row.target_id);
      const obj = this.object(objectId);
      if (obj.active) throw new ProjectError('invalid', '活动对象不能直接永久清理');
      const now = Date.now();
      const existing = this.db.prepare('SELECT object_id FROM object_meta WHERE object_id=?').get(objectId);
      if (existing) {
        this.db.prepare('UPDATE object_meta SET purged_at=?, updated_at=? WHERE object_id=?').run(now, now, objectId);
      } else {
        this.db.prepare('INSERT INTO object_meta(object_id,created_at,updated_at,source_kind,purged_at) VALUES(?,?,?,?,?)')
          .run(objectId, now, now, this.deriveOrigin(objectId, obj.kind), now);
      }
      this.db.prepare("UPDATE trash_items SET status='purged', purged_at=? WHERE id=?").run(now, trashId);
    });
  }
}
