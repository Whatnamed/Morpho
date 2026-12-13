import { materialSource, Metadata, type ProjectFile } from '../../shared/assets';
import { containsBox, MAX_EDIT_PIXELS } from '../../shared/image-edit';
import { randomUUID, createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  Asset,
  CanvasAssetSummary,
  CanvasFileSummary,
  CanvasInstance, CanvasGroup, DeliverySource,
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  PREVIOUS_REVISION_PURPOSE, externalInputs, isPreviousRevision,
  Revision,
  WorkspaceCommand,
  WorkspaceContentSummary,
  WorkspaceObject,
  type Change,
  type Geometry,
  type MatrixConfig,
  type WorkspaceAction,
  type Workspace as WorkspaceState
} from '../../shared/projects';
import { ProjectError, transaction } from '../storage/database';
import { explorationBatches } from './exploration';
import { matrixName } from '../../shared/matrix';
import { pathKey, projectDatabaseFiles, projectPath, materialPath } from '../storage/project-paths';

function hashPublished(path: string) {
  const fd = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
  try { for (;;) { const size = readSync(fd, buffer); if (!size) break; hash.update(buffer.subarray(0, size)); } return hash.digest('hex'); } finally { closeSync(fd); }
}
type Entity = WorkspaceObject | CanvasInstance | CanvasGroup;
type Saved = { table: 'objects' | 'instances' | 'canvas_groups'; before: Entity; after: Entity; expected: number };
type History = { token: string; historyId: string; changes: Saved[] };
type HistoryCommand = Exclude<WorkspaceCommand, { type: 'batch' }>;
type RetiredValue = { axis: keyof MatrixConfig['retired']; name: string };
type TrashedPlacement = { placement: CanvasInstance; stack?: CanvasGroup };
type SavedStack = {stack:CanvasGroup;version:number;survivor?:CanvasInstance};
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
  private notify(change: Change) {
    for (const listener of this.listeners) { try { listener(change); } catch (error) { console.error('Project subscriber failed:', error); } }
  }
  resourcesChanged(media = false, resourceError?: string, resourceAdded?:number) {
    if (media) this.db.exec('UPDATE project_presentation SET canvasRevision=canvasRevision+1 WHERE id=1');
    this.notify({ projectId: this.projectId, objects: [], instances: [], assets: [], resources: true, media, resourceError, resourceAdded });
  }
  explorationChanged() {
    this.notify({projectId:this.projectId,objects:[],instances:[],assets:[],exploration:true});
  }
  saveMatrix(config: MatrixConfig, actions: WorkspaceAction[], retired?: RetiredValue) {
    const register = () => this.db.prepare("INSERT INTO view_settings VALUES ('matrix',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(JSON.stringify(config),Date.now());
    if (actions.length) this.execute({type:'batch',actions},undefined,{register,outsideUndo:true,matrix:true,retired});
    else {
      register();
      if (retired) this.discardHistoryFor(new Set(),retired);
      this.notify({projectId:this.projectId,objects:[],instances:[],assets:[],history:!!retired});
    }
  }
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
  group(id: string): CanvasGroup {
    const row = this.db.prepare('SELECT id,kind,title,geometry,delivery,locked,coverId,row_version AS rowVersion,removed FROM canvas_groups WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid','空间容器不存在');
    return CanvasGroup.parse({...row, delivery:row.delivery ? true : undefined, locked:!!row.locked, geometry: JSON.parse(String(row.geometry)), removed: Boolean(row.removed)});
  }
  private groups(activeOnly: boolean) {
    return this.db.prepare('SELECT id FROM canvas_groups' + (activeOnly ? ' WHERE removed=0' : '') + ' ORDER BY id').all().map(row => this.group(String(row.id)));
  }
  private sectionAt(geometry: Geometry, previousId?: string | null, nativeContent = false) {
    const sections = this.groups(true).filter(group => group.kind === 'section' && containsCenter(group.geometry, geometry));
    return sections.find(group => group.id === previousId)?.id ??
      sections.filter(group=>!group.delivery || nativeContent).sort((a, b) => b.geometry.order - a.geometry.order)[0]?.id ?? null;
  }
  deliverySection(id: string) {
    const group = this.db.prepare("SELECT id FROM canvas_groups WHERE id=? AND delivery=1 AND removed=0").get(id);
    return group ? this.group(id) : null;
  }
  canvasObstacles(moved:ReadonlyMap<string,Geometry> = new Map()): Geometry[] {
    return this.db.prepare(`SELECT id,geometry FROM instances WHERE removed=0
      UNION ALL SELECT id,geometry FROM canvas_groups WHERE kind='stack' AND removed=0`).all()
      .map(row=>moved.get(String(row.id))??JSON.parse(String(row.geometry)));
  }
  deliverySource(revisionId: string): DeliverySource | undefined {
    const row = this.db.prepare(`SELECT r.object_id AS objectId,r.id AS revisionId,
      json_extract(r.content,'$.title') AS title,source_instance_id AS instanceId,sha256
      FROM delivery_sources d JOIN revisions r ON r.id=d.source_revision_id WHERE d.revision_id=?`).get(revisionId);
    return row ? DeliverySource.parse({...row,instanceId:row.instanceId??undefined,sha256:row.sha256??undefined}) : undefined;
  }
  historyRevisions() {
    const ids = new Set<string>();
    for (const history of [...this.undo, ...this.redo]) for (const change of history.changes) {
      for (const entity of [change.before, change.after]) {
        if ('headRevisionId' in entity) ids.add(entity.headRevisionId);
        if ('objectId' in entity) ids.add(entity.fixedRevisionId ?? this.object(entity.objectId).headRevisionId);
      }
    }
    return [...ids];
  }
  private discardHistoryFor(ids: Set<string>, retired?: RetiredValue) {
    const obsolete = (entity: Entity) => retired && 'headRevisionId' in entity && entity.kind === 'image' &&
      matrixName(entity.attributes?.[retired.axis]) === retired.name;
    for (const stack of [this.undo, this.redo]) {
      const blocked = new Set(ids);
      // Skipping a group also breaks the version chain of every entity it would have restored.
      for (let i = stack.length - 1; i >= 0; --i) {
        const { changes } = stack[i];
        if (!changes.some(c => blocked.has(c.after.id) || obsolete(c.before) || obsolete(c.after))) continue;
        for (const c of changes) blocked.add(c.after.id);
        stack.splice(i, 1);
      }
    }
  }
  private updateSectionMembership(sectionIds: Set<string>, changed: Set<string>) {
    for (const id of sectionIds) {
      const section=this.group(id);
      this.write(section,'canvas_groups',section.rowVersion);
      changed.add(id);
    }
  }
  trashObject(id: string, expected: number, verify?:()=>void) {
    const object = this.object(id);
    this.expect(object, expected);
    if (!object.active) throw new ProjectError('invalid','内容已移出资源。');
    const placements = this.db.prepare('SELECT id FROM instances WHERE object_id=? AND removed=0').all(id).map(row => this.instance(String(row.id)));
    const saved = placements.map(placement => ({ placement, stack: placement.stackId ? this.group(placement.stackId) : undefined }));
    const changed = new Set([id, ...placements.map(p => p.id)]);
    const stacks:SavedStack[]=[];
    transaction(this.db, () => {
      verify?.();
      for (const placement of placements) this.write({...placement, removed:true}, 'instances', placement.rowVersion);
      this.updateSectionMembership(new Set(placements.flatMap(p=>p.sectionId?[p.sectionId]:[])),changed);
      for (const stack of new Map(saved.flatMap(p => p.stack ? [[p.stack.id,p.stack] as const] : [])).values()) {
        const members = this.db.prepare('SELECT id FROM instances WHERE stackId=? AND removed=0').all(stack.id);
        let survivor:CanvasInstance|undefined;
        if (members.length === 1) {
          const member = this.instance(String(members[0].id));
          this.write({...member,stackId:null},'instances',member.rowVersion);
          survivor=this.instance(member.id);
          changed.add(member.id);
        }
        const coverId = members.some(m => m.id === stack.coverId) ? stack.coverId : null;
        this.write({...stack,removed:members.length<2,coverId},'canvas_groups',stack.rowVersion);
        stacks.push({stack,version:stack.rowVersion+1,survivor});
        changed.add(stack.id);
      }
      this.write({...object,active:false},'objects',expected);
      this.db.prepare("INSERT INTO resource_trash VALUES (?,'object',?,NULL,?,0,?)").run(id,this.revision(object.headRevisionId).content.title,Date.now(),JSON.stringify({saved,stacks}));
    });
    this.discardHistoryFor(changed);
    this.resourcesChanged(true);
  }
  restoreObject(id: string, details: string) {
    const object = this.object(id), {saved,stacks}=JSON.parse(details) as {saved:TrashedPlacement[];stacks:SavedStack[]};
    let adjusted = 0;
    const changed=new Set([id,...saved.map(entry=>entry.placement.id)]), sections=new Set<string>();
    transaction(this.db, () => {
      this.write({...object,active:true},'objects',object.rowVersion);
      const originalSection=(placement:CanvasInstance)=>{
        if(!placement.sectionId)return null;
        const section=this.group(placement.sectionId);
        return !section.removed&&containsCenter(section.geometry,placement.geometry)?section.id:null;
      };
      const rebuilt=new Set<string>();
      for(const {stack,version,survivor} of stacks) {
        const current=this.group(stack.id), member=survivor&&this.instance(survivor.id);
        const restored=saved.filter(item=>item.placement.stackId===stack.id).map(item=>item.placement);
        if(current.rowVersion!==version || (survivor && (!member||member.rowVersion!==survivor.rowVersion||member.removed)))continue;
        if(restored.length+(member?1:0)<2&&current.removed)continue;
        if(new Set([...restored.map(originalSection),...(member?[member.sectionId??null]:[])]).size>1)continue;
        const hasCover=stack.coverId&&(restored.some(item=>item.id===stack.coverId)||member?.id===stack.coverId||
          this.db.prepare('SELECT 1 FROM instances WHERE id=? AND stackId=? AND removed=0').get(stack.coverId,stack.id));
        this.write({...stack,removed:false,coverId:hasCover?stack.coverId:null},'canvas_groups',current.rowVersion);
        changed.add(stack.id);
        if(member) {
          this.write({...member,stackId:stack.id},'instances',member.rowVersion);
          changed.add(member.id);
        }
        rebuilt.add(stack.id);
      }
      for (const {placement,stack} of saved) {
        const current = this.instance(placement.id);
        const sectionId=originalSection(placement);
        if(sectionId)sections.add(sectionId);
        const liveStack = stack && this.group(stack.id);
        const stackId=liveStack&&!liveStack.removed&&(rebuilt.has(liveStack.id)||
          this.db.prepare('SELECT 1 FROM instances WHERE stackId=? AND removed=0 AND sectionId IS ?').get(liveStack.id,sectionId))?liveStack.id:null;
        if ((placement.sectionId && !sectionId) || (placement.stackId && !stackId)) adjusted++;
        this.write({...placement,sectionId,stackId},'instances',current.rowVersion);
        if(stackId&&liveStack&&!rebuilt.has(stackId)&&!changed.has(stackId)){
          this.write(liveStack,'canvas_groups',liveStack.rowVersion);
          changed.add(stackId);
        }
      }
      this.updateSectionMembership(sections,changed);
      this.db.prepare('DELETE FROM resource_trash WHERE id=?').run(id);
    });
    this.discardHistoryFor(changed);
    this.resourcesChanged(true);
    return adjusted ? `${adjusted} 个摆放已恢复到原位置，原分区或叠卡已不可用。` : undefined;
  }
  revision(id: string): Revision {
    this.assertOpen();
    const row = this.db.prepare('SELECT id,object_id AS objectId,content FROM revisions WHERE id=?').get(id);
    if (!row) throw new ProjectError('invalid', `Revision not found: ${id}`);
    const memRow = this.db.prepare('SELECT memory_revision_id AS memoryRevisionId,memory_version AS memoryVersion,coverage,delivered_chars AS deliveredChars,total_chars AS totalChars,session_id AS sessionId,run_id AS runId FROM revision_memory_refs WHERE revision_id=?').get(id);
    const excerpt = this.db.prepare(`SELECT e.asset_id AS assetId,e.file_id AS fileId,e.source_revision_id AS revisionId,
      e.name,e.selection,a.mime,a.sha256 AS version FROM revision_excerpts e JOIN assets a ON a.id=e.asset_id WHERE e.revision_id=?`).get(id);
    return Revision.parse({ ...row, content: JSON.parse(String(row.content)),
      assets: this.db.prepare('SELECT asset_id AS assetId,role FROM revision_assets WHERE revision_id=?').all(id),
      inputs: this.db.prepare('SELECT input_id AS revisionId,purpose,intent,media FROM revision_inputs WHERE revision_id=? ORDER BY rowid').all(id)
        .map(({media,...input})=>media ? {...input,media:JSON.parse(String(media))} : input),
      files: this.db.prepare('SELECT file_id AS fileId,role FROM revision_files WHERE revision_id=?').all(id),
      ...(excerpt ? { excerpt: { ...excerpt, fileId:excerpt.fileId ?? undefined, revisionId:excerpt.revisionId ?? undefined,
        selection: JSON.parse(String(excerpt.selection)) } } : {}),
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
  private assetSummary(assetId: string): CanvasAssetSummary | null {
    const row = this.db.prepare(`SELECT a.id,a.ownership,a.mime,a.bytes,a.sha256,coalesce(a.path,(
      SELECT s.path FROM located_assets s WHERE s.ownership='snapshot' AND s.sha256=a.sha256 AND s.path IS NOT NULL LIMIT 1
      )) AS path FROM located_assets a WHERE a.id=?`).get(assetId);
    if (!row?.path) return null;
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
    const row = this.db.prepare('SELECT id,path,name,type,status,assetId FROM active_project_files WHERE id=coalesce((SELECT target_id FROM file_aliases WHERE file_id=?),?)').get(fileId,fileId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  private fileSummaryByAsset(assetId: string): CanvasFileSummary | null {
    const row = this.db.prepare('SELECT id,path,name,type,status,assetId FROM active_project_files WHERE assetId=? LIMIT 1').get(assetId);
    return row ? CanvasFileSummary.parse(row) : null;
  }
  revisionMediaSource(rev: Revision, fixed: boolean) {
    const ref = rev.assets.find(a=>a.role==='entry') ?? rev.assets[0];
    const row = ref && this.db.prepare('SELECT ownership FROM assets WHERE id=?').get(ref.assetId);
    const asset = row && ref ? {id:ref.assetId,ownership:Asset.shape.ownership.parse(row.ownership)} : null;
    const fileId = rev.files[0]?.fileId ?? (asset?.ownership==='user_file' ? this.fileSummaryByAsset(asset.id)?.id : undefined);
    return materialSource(asset,fileId,fixed);
  }
  historicalRevision(target: {objectId: string; revisionId: string; instanceId?: string}) {
    const object = this.object(target.objectId);
    const revision = this.revision(target.revisionId);
    if (!object.active || revision.objectId !== object.id || target.instanceId)
      throw new ProjectError('invalid', '历史引用与活跃对象的固定修订不匹配。');
    return {object, revision, source: this.revisionMediaSource(revision, true)};
  }
  fileIdentity(fileId:string):string {
    const row=this.db.prepare('SELECT target_id FROM file_aliases WHERE file_id=?').get(fileId);
    return row ? String(row.target_id) : fileId;
  }
  hasExcerptSource(assetId:string, revisionId?:string, fileId?:string):boolean {
    const file=fileId ? this.fileIdentity(fileId) : null;
    return !!this.db.prepare(`SELECT 1 FROM revision_excerpts e LEFT JOIN file_aliases f ON f.file_id=e.file_id
      WHERE e.asset_id=? AND e.source_revision_id IS ? AND (? IS NULL OR coalesce(f.target_id,e.file_id)=?) LIMIT 1`)
      .get(assetId,revisionId??null,file,file);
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
      .sort((a, b) => a.geometry.order - b.geometry.order || a.id.localeCompare(b.id));
    const placements = new Map(this.db.prepare('SELECT object_id, sum(removed=0) AS placed, sum(removed=0 AND hidden=0) AS visible FROM instances GROUP BY object_id').all().map(row => [row.object_id, row]));
    const modified = new Map(this.db.prepare('SELECT revision_id,created_at FROM revision_activity').all().map(row => [row.revision_id, row.created_at]));
    const exploration = explorationBatches(this.db);
    const explorationOnly = new Set(exploration.flatMap(b=>b.items.filter(i=>i.promotedAt===null).map(i=>i.objectId)));
    const resolveMedia = (rev: Revision, isFixed: boolean) => {
      const primary=rev.assets.find(a=>a.role==='entry')??rev.assets[0];
      const primaryAsset = primary ? this.assetSummary(primary.assetId) : null;
      let primaryFile = !isFixed && rev.files[0] ? this.fileSummary(rev.files[0].fileId) : null;
      if (primary && !primaryAsset && primaryFile && this.revisionMediaSource(rev,isFixed)?.kind==='asset') primaryFile=null;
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
        ...(rev.excerpt ? {excerpt:rev.excerpt} : {}),
        primaryAsset,
        primaryFile,
        deliverySource:this.deliverySource(rev.id)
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
        attributes: obj.attributes,
        title: rev.content.title,
        text: rev.content.text,
        ...(rev.content.url !== undefined ? { url: rev.content.url } : {}),
        placedCount: Number(placements.get(obj.id)?.placed ?? 0),
        visibleCount: Number(placements.get(obj.id)?.visible ?? 0),
        previouslyPlaced: placements.has(obj.id),
        ...(explorationOnly.has(obj.id) ? {explorationOnly:true} : {}),
        origin: this.contentOrigin(obj.id),
        modifiedAt: modified.get(rev.id) ?? null,
        ...(rev.excerpt ? {excerpt:rev.excerpt} : {}),
        ...(rev.content.imageEdit ? { imageEdit: rev.content.imageEdit } : {}),
        primaryAsset,
        primaryFile
      });
    });
    return CanvasProjection.parse({ groups: this.groups(true), nodes, contents, viewState: this.viewState(), exploration,
      canUndo: this.undo.length > 0, canRedo: this.redo.length > 0 });
  }
  private contentOrigin(objectId: string): NonNullable<WorkspaceContentSummary['origin']> {
    const recorded=this.db.prepare('SELECT origin FROM resource_origins WHERE object_id=?').get(objectId);
    if (recorded) return recorded.origin as NonNullable<WorkspaceContentSummary['origin']>;
    if (this.db.prepare('SELECT 1 FROM image_results WHERE objectId=?').get(objectId)) return 'ai';
    const first = this.db.prepare('SELECT id FROM revisions WHERE object_id=? ORDER BY rowid LIMIT 1').get(objectId);
    if (!first) return 'unknown';
    if (this.db.prepare('SELECT 1 FROM revision_files WHERE revision_id=?').get(first.id)) return 'import';
    if (this.db.prepare('SELECT 1 FROM revision_memory_refs WHERE revision_id=?').get(first.id)) return 'ai';
    return 'unknown';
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
  private addRevision(id: string, objectId: string, content: Revision['content'], assets: Revision['assets'], inputs: Revision['inputs'], files: Revision['files'],
    memoryRef?: Revision['memoryRef'], excerpt?: Revision['excerpt']) {
    if (this.db.prepare('SELECT id FROM revisions WHERE id=?').get(id)) throw new ProjectError('invalid', 'Revision ID already exists');
    for (const ref of assets) if (!this.db.prepare('SELECT id FROM assets WHERE id=?').get(ref.assetId)) throw new ProjectError('invalid', 'Unknown asset');
    for (const ref of files) if (!this.fileSummary(ref.fileId)) throw new ProjectError('invalid', 'Unknown or recycled project file');
    for (const ref of inputs) {
      const source=this.revision(ref.revisionId);
      if (isPreviousRevision(ref) && source.objectId!==objectId)
        throw new ProjectError('invalid','前版必须属于同一个对象。');
      if (ref.media?.some(item=>!assets.some(a=>a.assetId===item.assetId)))
        throw new ProjectError('invalid','来源媒体必须由本修订保留。');
    }
    if (content.imageEdit) {
      const { root, transform, notes, extracted } = content.imageEdit;
      if (files.length || root.width * root.height > MAX_EDIT_PIXELS ||
        (transform.crop && !containsBox(root, transform.crop)) ||
        notes.some(n => n.at.x > root.width || n.at.y > root.height || n.area && !containsBox(root, n.area)) ||
        (extracted && !inputs.some(input => input.intent === 'cropped_from')) ||
        ['entry', 'edit-root'].some(role => {
          const id = assets.find(a => a.role === role)?.assetId;
          return !id || !this.db.prepare("SELECT 1 FROM assets WHERE id=? AND ownership<>'user_file' AND mime LIKE 'image/%'").get(id);
        })) throw new ProjectError('invalid', '图像修订缺少有效像素或来源。');
    }
    if (memoryRef && memoryRef.memoryRevisionId) {
      const mem = this.db.prepare('SELECT project_id,version FROM memory_revisions WHERE id=?').get(memoryRef.memoryRevisionId);
      if (!mem || String(mem.project_id) !== this.projectId || Number(mem.version) !== memoryRef.memoryVersion) {
        throw new ProjectError('invalid', 'Unknown or mismatched memory revision provenance');
      }
    }
    this.db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(id, objectId, JSON.stringify(content));
    for (const ref of assets) this.db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(id, ref.assetId, ref.role);
    for (const ref of inputs) this.db.prepare('INSERT INTO revision_inputs VALUES (?,?,?,?,?)')
      .run(id, ref.revisionId, ref.purpose, ref.intent, ref.media ? JSON.stringify(ref.media) : null);
    for (const ref of files) this.db.prepare('INSERT INTO revision_files VALUES (?,?,?)').run(id, ref.fileId, ref.role);
    if (excerpt) {
      if (!this.db.prepare("SELECT 1 FROM assets WHERE id=? AND mime=? AND sha256=? AND ownership<>'user_file'")
        .get(excerpt.assetId,excerpt.mime,excerpt.version)) throw new ProjectError('invalid','摘录必须指向已固定的原文字节。');
      this.db.prepare('INSERT INTO revision_excerpts VALUES (?,?,?,?,?,?)')
        .run(id, excerpt.assetId, excerpt.fileId ?? null, excerpt.revisionId ?? null, excerpt.name, JSON.stringify(excerpt.selection));
    }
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
      : this.db.prepare('UPDATE instances SET object_id=?,fixed_revision_id=?,hidden=?,locked=?,sectionId=?,stackId=?,geometry=?,removed=?,row_version=row_version+1 WHERE id=? AND row_version=?').run(inst.objectId,inst.fixedRevisionId,Number(!!inst.hidden),Number(!!inst.locked),inst.sectionId ?? null,inst.stackId ?? null,JSON.stringify(inst.geometry),Number(inst.removed),entity.id,expected);
    if (result.changes !== 1) this.expect(this.get(table, entity.id), expected);
  }
  private get(table: Saved['table'], id: string): Entity { return table === 'objects' ? this.object(id) : table === 'canvas_groups' ? this.group(id) : this.instance(id); }
  private apply(action: WorkspaceAction, changes: Saved[], assetIds: string[], matrix = false, deliveryPlacements?: ReadonlyMap<string,string>,
    authored?:ReadonlySet<string>) {
    if (action.type === 'group') {
      this.db.prepare('INSERT INTO canvas_groups(id,kind,title,geometry,delivery,row_version,removed) VALUES(?,?,?,?,?,1,0)')
        .run(action.groupId,action.kind,action.title,JSON.stringify(action.geometry),Number(!!action.delivery));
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
      if (!before.active && !matrix) throw new ProjectError('invalid','对象已移出');
      const attributes = {...before.attributes,...action.attributes};
      for (const key of ['route','role','cmf','round'] as const) if (attributes[key]===null) delete attributes[key];
      this.write({...before,attributes:WorkspaceObject.shape.attributes.parse(attributes)},'objects',before.rowVersion);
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
      if (action.type==='copy' && source && !action.fixedSource && !this.object(source.objectId).active) throw new ProjectError('invalid','来源内容已移出资源。');
      const draft = action.type === 'create' ? action : { ...action, kind: this.object(source!.objectId).kind, content: source!.content, assets: source!.assets, inputs: [
        { revisionId: source!.id, purpose: 'source', intent: 'derived_from' as const }, ...source!.inputs.filter(ref => ref.intent === 'cropped_from')
      ], files: source!.files };
      if(action.type==='copy' && action.fixedSource && source){
        if(source.files.length && !source.assets.length)throw new ProjectError('invalid','固定修订没有可用的原始字节');
        draft.files=[];
        draft.assets=source.assets.map(ref=>{
          const asset=Asset.parse(this.db.prepare('SELECT * FROM assets WHERE id=?').get(ref.assetId));
          if(asset.ownership!=='user_file')return ref;
          const snapshots=this.db.prepare("SELECT * FROM assets WHERE ownership='snapshot' AND sha256=?").all(asset.sha256);
          for(const row of snapshots){
            const snapshot=Asset.parse(row);
            try{this.validateAsset(snapshot);return {...ref,assetId:snapshot.id};}catch{continue;}
          }
          throw new ProjectError('invalid','固定历史字节缺失');
        });
      }
      const { kind, content, assets, inputs, files } = draft;
      if (kind === 'link' && !content.url) throw new ProjectError('invalid', 'Link requires URL');
      this.addRevision(action.revisionId, action.objectId, content, assets, inputs, files ?? [],
        action.type === 'create' ? action.memoryRef : undefined, action.type === 'create' ? action.excerpt : source?.excerpt);
      const attributes = action.type==='create' ? action.attributes : this.object(source!.objectId).attributes;
      this.db.prepare('INSERT INTO objects(id,kind,head_revision_id,row_version,active,attributes) VALUES (?,?,?,1,1,?)').run(action.objectId, kind, action.revisionId, JSON.stringify(attributes ?? {}));
      const origin=action.type==='create'?(action.origin??(draft.files?.length?'import':undefined)):this.contentOrigin(source!.objectId);
      if (origin && origin!=='unknown') this.db.prepare('INSERT INTO resource_origins VALUES (?,?)').run(action.objectId,origin);
      const after = this.object(action.objectId);
      changes.push({ table: 'objects', before: { ...after, active: false }, after, expected: 1 }); return;
    }
    if (action.type === 'edit' || action.type === 'editText') {
      const before = this.object(action.objectId); this.expect(before, action.expectedRowVersion);
      if (!before.active) throw new ProjectError('invalid', 'Object is inactive');
      const previous = this.revision(before.headRevisionId);
      const manual = action.type === 'editText';
      const content = manual ? { ...previous.content, title: action.title, text: action.text ?? previous.content.text } : action.content;
      if (before.kind === 'link' && !content.url) throw new ProjectError('invalid', 'Link requires URL');
      // Generated imagery keeps its original generation inputs on the actual result revision.
      const inputs = externalInputs(manual ? previous.inputs.filter(i=>i.intent!=='directed_edit' && i.intent!=='variation') : action.inputs);
      inputs.push({ revisionId: previous.id, purpose: PREVIOUS_REVISION_PURPOSE, intent: 'derived_from' });
      const refs = manual ? previous : action;
      this.addRevision(action.revisionId, before.id, content, refs.assets, inputs, refs.files ?? [],
        manual ? undefined : action.memoryRef, refs.excerpt===undefined ? previous.excerpt : refs.excerpt ?? undefined);
      this.db.prepare(`INSERT INTO delivery_sources SELECT ?,source_revision_id,source_instance_id,sha256
        FROM delivery_sources WHERE revision_id=?`).run(action.revisionId,before.headRevisionId);
      this.write({ ...before, headRevisionId: action.revisionId }, 'objects', action.expectedRowVersion);
      changes.push({ table: 'objects', before, after: this.object(before.id), expected: before.rowVersion + 1 }); return;
    }
    if (action.type === 'place') {
      if (this.db.prepare('SELECT id FROM instances WHERE id=?').get(action.instanceId)) throw new ProjectError('invalid', 'Instance ID already exists');
      const object=this.object(action.objectId);
      if (!object.active) throw new ProjectError('invalid', 'Inactive object');
      if (action.fixedRevisionId && this.revision(action.fixedRevisionId).objectId !== action.objectId) throw new ProjectError('invalid', 'Fixed revision belongs to another object');
      const deliveryId=deliveryPlacements?.get(action.instanceId);
      if(deliveryId && !this.deliverySection(deliveryId)) throw new ProjectError('invalid','交付区已解散。');
      const nativeContent=!action.fixedRevisionId && authored?.has(object.id) &&
        !this.db.prepare('SELECT 1 FROM instances WHERE object_id=?').get(object.id);
      this.db.prepare('INSERT INTO instances(id,object_id,fixed_revision_id,geometry,sectionId,row_version,removed) VALUES (?,?,?,?,?,1,0)')
        .run(action.instanceId, action.objectId, action.fixedRevisionId ?? null, JSON.stringify(action.geometry), deliveryId ?? this.sectionAt(action.geometry, null, nativeContent));
      const after = this.instance(action.instanceId);
      changes.push({ table: 'instances', before: { ...after, removed: true, sectionId: null }, after, expected: 1 }); return;
    }
    const before = this.instance(action.instanceId); this.expect(before, action.expectedRowVersion);
    if (before.removed) throw new ProjectError('invalid','摆放已移出');
    let updated = {...before};
    if (action.type === 'rebindImage') {
      const target = this.object(action.objectId);
      if (!before.fixedRevisionId || !target.active || target.kind !== 'image' ||
          !this.revision(target.headRevisionId).inputs.some(input => input.revisionId === before.fixedRevisionId) ||
          !changes.some(change => change.table === 'objects' && change.after.id === target.id && !(change.before as WorkspaceObject).active))
        throw new ProjectError('invalid', '需要本次保存生成的独立图像内容。');
      updated = { ...before, objectId: target.id, fixedRevisionId: null };
    } else if (action.type === 'layout') {
      if (before.locked) throw new ProjectError('invalid','摆放已锁定');
      updated.geometry = action.geometry;
      const { x, y } = action.geometry;
      if (before.stackId && (x !== before.geometry.x || y !== before.geometry.y) && !containsCenter(this.group(before.stackId).geometry, action.geometry)) updated.stackId = null;
      if (!updated.stackId) updated.sectionId = this.sectionAt(action.geometry, before.sectionId);
    } else if (action.type === 'organize') {
      if (action.sectionId && action.sectionId!==before.sectionId && this.deliverySection(action.sectionId))
        throw new ProjectError('invalid','请使用「加入交付区」固定素材。');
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
  private selectHistory(command: HistoryCommand) {
    const item = command.type === 'redo' ? this.redo.at(-1) :
      command.token ? this.undo.find(entry => entry.token === command.token) : this.undo.at(-1);
    if (command.historyId && command.historyId !== item?.historyId)
      throw new ProjectError('conflict', '原操作已失效或不是当前历史项。请核对画布，放弃此项后重新操作。');
    if (!item) throw new ProjectError('invalid', command.type === 'redo' ? '没有可重做的操作。' : '没有可撤销的操作。');
    return item;
  }
  bindHistory(command: HistoryCommand): HistoryCommand {
    return { ...command, historyId: this.selectHistory(command).historyId };
  }
  execute(raw: WorkspaceCommand, prepared = new Map<string, { asset: Asset; mtime: number; ctime:number; metadata: unknown; file?: ProjectFile }>(), generated?: {
    objectId?:string; register?:()=>void; outsideUndo?: boolean; matrix?:boolean; retired?: RetiredValue; deliveryPlacements?: ReadonlyMap<string,string>
  }): { change: Change; undoToken?: string } {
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
      history = this.selectHistory(command);
    }
    try { transaction(this.db, () => {
      if (command.type === 'batch') {
        const authored=new Set(command.actions.flatMap(action=>action.type==='create' &&
          (action.kind==='topic'||action.kind==='link') && !action.files?.length ? [action.objectId] : []));
        for (const action of command.actions) this.apply(action, changes, assets, generated?.matrix, generated?.deliveryPlacements,authored);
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
              this.db.prepare('INSERT OR REPLACE INTO file_observations SELECT id,?,0 FROM project_files WHERE path=?').run(proof.ctime,f.path);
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
      generated?.register?.();
    }); } catch (error) {
      if (error instanceof ProjectError && error.code === 'conflict' && error.current) {
        const entity = error.current as Entity;
        const table = 'objectId' in entity ? 'instances' : 'title' in entity ? 'canvas_groups' : 'objects';
        const current = this.db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(entity.id) ? this.get(table, entity.id) : undefined;
        throw new ProjectError('conflict', error.message, error.baseline, current);
      }
      throw error;
    }
    let token: string | undefined;
    if (command.type === 'batch' && !generated?.outsideUndo) {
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
        this.undo.push({ token, historyId: token, changes: [...merged.values()] });
        this.undo = this.undo.slice(-100);
        this.redo = [];
      }
    } else if (command.type === 'batch') {
      this.discardHistoryFor(new Set(changes.map(c => c.after.id)), generated?.retired);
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
      history!.historyId = randomUUID();
      (command.type === 'undo' ? this.redo : this.undo).push(history!);
    }
    const change: Change = { projectId: this.projectId,
      groups: [...new Map(changes.filter(c => c.table === 'canvas_groups').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()],
      objects: [...new Map(changes.filter(c => c.table === 'objects').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()],
      instances: [...new Map(changes.filter(c => c.table === 'instances').map(c => [c.after.id, { id: c.after.id, rowVersion: c.after.rowVersion }])).values()], assets };
    this.notify(change);
    return { change, ...(token ? { undoToken: token } : {}) };
  }
}
