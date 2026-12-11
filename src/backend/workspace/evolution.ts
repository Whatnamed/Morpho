import { randomUUID } from 'node:crypto';
import { materialSource } from '../../shared/assets';
import { Asset, DesignAttributes, EvolutionLabels, EvolutionProjection, EvolutionViewState, PREVIOUS_REVISION_PURPOSE,
  evolutionLinkKey, type EvolutionRevision } from '../../shared/projects';
import type { ProjectRequest, WorkspaceAction } from '../../shared/projects';
import type { AssetService } from '../assets/service';
import type { ProjectService, ReadableProject } from '../projects/service';
import { ProjectError } from '../storage/database';

export async function placeEvolution(p: ReturnType<ProjectService['context']>, assets: AssetService,
  {objectId,revisionId,instanceId,historical,geometry}: Extract<ProjectRequest,{type:'placeEvolution'}>) {
  const projectId = p.info.id;
  const identity = () => {
    if (p.info.saveError) throw new ProjectError('storage',p.info.saveError);
    if (p.db.prepare('SELECT 1 FROM exploration_items WHERE object_id=? AND promoted_at IS NULL').get(objectId))
      throw new ProjectError('invalid','请通过原探索批次放置候选。');
    if (historical) return p.workspace.historicalRevision({objectId,revisionId});
    const object = p.workspace.object(objectId), revision = p.workspace.revision(revisionId);
    if (!object.active || object.headRevisionId!==revision.id || revision.objectId!==object.id)
      throw new ProjectError('conflict','当前版本已变化，请重新选择。');
    return {object,revision,source:p.workspace.revisionMediaSource(revision,false)};
  };
  const {object,revision,source} = identity();
  if ((object.kind==='image'||object.kind==='document'||object.kind==='deliverable') && !source)
    throw new ProjectError('invalid','该修订没有可读取的资料。');
  if (historical) {
    // Fixed placements retain the original revision/asset IDs; reads recover matching snapshots by hash.
    for (const assetId of new Set(revision.assets.map(ref=>ref.assetId))) {
      const saved = await assets.request({type:'persist',projectId,source:{kind:'asset',id:assetId},reason:'history'});
      if (!saved.ok) throw new ProjectError(saved.saveFailed?'storage':'invalid',saved.error);
    }
  } else if (source) await assets.source(projectId,source);

  identity();
  const actions: WorkspaceAction[] = [];
  let placedObjectId = objectId;
  if (!historical && p.db.prepare('SELECT 1 FROM instances WHERE object_id=? AND removed=0 AND fixed_revision_id IS NULL LIMIT 1').get(objectId)) {
    placedObjectId = randomUUID();
    actions.push({type:'copy',sourceRevisionId:revisionId,objectId:placedObjectId,revisionId:randomUUID()});
  }
  actions.push({type:'place',objectId:placedObjectId,instanceId,geometry,...(historical?{fixedRevisionId:revisionId}:{})});
  return p.workspace.execute({type:'batch',actions});
}

export function readEvolution({db}: ReadableProject) {
  const placements: EvolutionProjection['placements'] = {};
  for (const row of db.prepare(`
    SELECT i.id,i.object_id,coalesce(i.fixed_revision_id,o.head_revision_id) AS revision_id,
      i.fixed_revision_id,i.hidden,i.removed,i.stackId,g.coverId
    FROM instances i JOIN objects o ON o.id=i.object_id
    LEFT JOIN canvas_groups g ON g.id=i.stackId AND g.removed=0
    ORDER BY i.rowid
  `).all()) {
    (placements[String(row.object_id)] ??= []).push({
      id:String(row.id), revisionId:String(row.revision_id), fixed:!!row.fixed_revision_id,
      hidden:!!row.hidden, removed:!!row.removed, stackId:row.stackId ? String(row.stackId) : null, cover:row.coverId === row.id
    });
  }
  const nodes = db.prepare(`
    SELECT r.id,r.object_id,o.kind,o.active,o.attributes,o.head_revision_id,t.created_at,
      EXISTS(SELECT 1 FROM resource_trash trash WHERE trash.id=o.id AND trash.kind='object') AS trashed,
      json_extract(r.content,'$.title') AS title,substr(json_extract(r.content,'$.text'),1,180) AS summary,
      a.id AS asset_id,a.ownership,m.metadata,coalesce(f.id,fa.target_id,rf.file_id) AS file_id,f.status,
      a.path IS NOT NULL OR EXISTS(
        SELECT 1 FROM located_assets s WHERE s.ownership='snapshot' AND s.sha256=a.sha256 AND s.path IS NOT NULL
      ) AS asset_available,
      mr.memory_revision_id AS memoryRevisionId,mr.memory_version AS memoryVersion,mr.coverage,
      mr.delivered_chars AS deliveredChars,mr.total_chars AS totalChars,mr.session_id AS sessionId,mr.run_id AS runId
    FROM revisions r JOIN objects o ON o.id=r.object_id
    LEFT JOIN revision_activity t ON t.revision_id=r.id
    LEFT JOIN located_assets a ON a.id=coalesce(
      (SELECT asset_id FROM revision_assets WHERE revision_id=r.id AND role='entry' LIMIT 1),
      (SELECT asset_id FROM revision_assets WHERE revision_id=r.id LIMIT 1))
    LEFT JOIN asset_metadata m ON m.asset_id=a.id
    LEFT JOIN revision_files rf ON rf.rowid=(SELECT rowid FROM revision_files WHERE revision_id=r.id LIMIT 1)
    LEFT JOIN file_aliases fa ON fa.file_id=rf.file_id
    LEFT JOIN active_project_files f ON f.id=coalesce(fa.target_id,rf.file_id,(
      SELECT id FROM active_project_files WHERE assetId=a.id AND a.ownership='user_file' LIMIT 1))
    LEFT JOIN revision_memory_refs mr ON mr.revision_id=r.id
    ORDER BY t.created_at,r.id
  `).all().map((row):EvolutionRevision => {
    const {id,object_id,kind,active,title,summary,coverage,memoryRevisionId,memoryVersion,deliveredChars,totalChars,sessionId,runId} = row;
    const head = id === row.head_revision_id;
    const fixed = !head || !active;
    const asset = row.asset_id ? {id:String(row.asset_id),ownership:Asset.shape.ownership.parse(row.ownership)} : null;
    const fileId = row.file_id ? String(row.file_id) : undefined;
    const source = materialSource(asset,fileId,fixed);
    const pinned = materialSource(asset,fileId,true);
    const {width,height} = row.metadata ? JSON.parse(String(row.metadata)) as {width?:number;height?:number} : {};
    return {
      id:String(id),objectId:String(object_id),kind:kind as EvolutionRevision['kind'],head,active:!!active,trashed:!!row.trashed,fixed,
      title:String(title ?? ''),summary:String(summary ?? ''), createdAt:row.created_at === null ? null : Number(row.created_at),
      attributes:DesignAttributes.parse(JSON.parse(String(row.attributes))),
      source,available:source?.kind==='file' ? !!row.status && row.status!=='missing' : source?.kind==='asset' ? !!row.asset_available : kind==='topic'||kind==='link',
      ...(!fixed && source?.kind==='file' ? {fixedMedia:{source:pinned,available:!!pinned && !!row.asset_available}} : {}),
      width,height,
      memory:coverage ? {coverage:coverage as NonNullable<EvolutionRevision['memory']>['coverage'],
        memoryRevisionId:memoryRevisionId ? String(memoryRevisionId) : null,memoryVersion:Number(memoryVersion),
        deliveredChars:Number(deliveredChars),totalChars:Number(totalChars),
        ...(sessionId ? {sessionId:String(sessionId)} : {}), ...(runId ? {runId:String(runId)} : {})} : null
    };
  });
  const batches = new Map(db.prepare('SELECT id,title,created_at FROM exploration_batches ORDER BY created_at,id').all().map(row => {
    const batch: EvolutionProjection['batches'][number] = {id:String(row.id),title:String(row.title),createdAt:Number(row.created_at),sources:[],items:[]};
    return [batch.id,batch];
  }));
  for (const row of db.prepare('SELECT batch_id,revision_id FROM exploration_sources ORDER BY revision_id').all())
    batches.get(String(row.batch_id))?.sources.push(String(row.revision_id));
  for (const row of db.prepare('SELECT * FROM exploration_items ORDER BY position,object_id').all())
    batches.get(String(row.batch_id))?.items.push({objectId:String(row.object_id),originalRevisionId:String(row.revision_id),
      promotedAt:row.promoted_at === null ? null : Number(row.promoted_at)});
  const edges = db.prepare('SELECT input_id AS revisionId,revision_id AS targetId,purpose,intent FROM revision_inputs ORDER BY input_id,revision_id,purpose').all();
  return EvolutionProjection.parse({nodes,edges,placements,batches:[...batches.values()]});
}

export function evolutionView({db}: ReadableProject, state?: EvolutionViewState) {
  if (state) {
    db.prepare("INSERT INTO view_settings VALUES ('evolution',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(JSON.stringify(state), new Date().toISOString());
    return state;
  }
  const row = db.prepare("SELECT value FROM view_settings WHERE key='evolution'").get();
  return row ? EvolutionViewState.parse(JSON.parse(String(row.value))) : null;
}

export function evolutionLabelInput(projection: EvolutionProjection, ids: string[]) {
  const wanted = new Set(ids);
  const nodes = projection.nodes.filter(node=>wanted.has(node.id)).map(node=>({id:node.id,title:node.title.slice(0,120),kind:node.kind}));
  const edges = projection.edges.filter(edge=>edge.purpose!==PREVIOUS_REVISION_PURPOSE && wanted.has(edge.revisionId) && wanted.has(edge.targetId))
    .slice(0,48).map(edge=>({...edge,id:evolutionLinkKey(edge)}));
  return {nodes,edges};
}

type LabelBatch = {ids:string[];key:string;labels:EvolutionLabels};
function labelBatches({db}:ReadableProject):LabelBatch[] {
  const row = db.prepare("SELECT value FROM view_settings WHERE key='evolution-labels'").get();
  return row ? JSON.parse(String(row.value)) as LabelBatch[] : [];
}

export function cachedEvolutionLabels(project:ReadableProject, projection:EvolutionProjection, ids?:string[]) {
  const cached = labelBatches(project).filter(batch=>
    (!ids || ids.join(',')===batch.ids.join(',')) && JSON.stringify(evolutionLabelInput(projection,batch.ids))===batch.key);
  if (!cached.length) return;
  const labels:EvolutionLabels = {titles:{},edges:{}};
  for (const batch of cached) {
    Object.assign(labels.titles,batch.labels.titles);
    Object.assign(labels.edges,batch.labels.edges);
  }
  return EvolutionLabels.parse(labels);
}

export function saveEvolutionLabels(project:ReadableProject, batch:LabelBatch) {
  const entries = [...labelBatches(project).filter(entry=>entry.ids.join(',')!==batch.ids.join(',')),batch].slice(-8);
  project.db.prepare("INSERT INTO view_settings VALUES ('evolution-labels',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run(JSON.stringify(entries),new Date().toISOString());
}
