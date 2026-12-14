import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { materialSource, Metadata } from '../../shared/assets';
import {
  Asset, CanvasAssetSummary, CanvasFileSummary, DeliverySource, Revision,
  type WorkspaceContentSummary
} from '../../shared/projects';

type Row = Record<string, SQLOutputValue>;
const selectedIds = 'SELECT value FROM json_each(?)';

export const objectColumns = 'id,kind,head_revision_id AS headRevisionId,row_version AS rowVersion,active,attributes';
export const instanceColumns = 'i.id,i.object_id AS objectId,i.fixed_revision_id AS fixedRevisionId,i.geometry,i.row_version AS rowVersion,i.hidden,i.locked,i.sectionId,i.stackId,i.removed';
export const groupColumns = 'id,kind,title,geometry,delivery,locked,coverId,row_version AS rowVersion,removed';
const fileColumns = 'f.id,f.path,f.name,f.type,f.status,f.assetId';

export function placementCounts(db: DatabaseSync, imagesOnly = false) {
  return new Map(db.prepare(`SELECT i.object_id, sum(i.removed=0) AS placed, sum(i.removed=0 AND i.hidden=0) AS visible
    FROM objects o JOIN instances i ON i.object_id=o.id WHERE o.active=1 ${imagesOnly ? "AND o.kind='image'" : ''}
    GROUP BY i.object_id`).all().map(row => [String(row.object_id), row]));
}

function linkedRows(db: DatabaseSync, ids: string, columns: string, table: string, order: string) {
  const groups = new Map<string, Row[]>();
  for (const {revision_id, ...row} of db.prepare(
    `SELECT revision_id,${columns} FROM ${table} WHERE revision_id IN (${selectedIds}) ORDER BY ${order}`
  ).all(ids)) {
    const id = String(revision_id), group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function mediaRefs(db: DatabaseSync, ids: string) {
  return {
    assets: linkedRows(db, ids, 'asset_id AS assetId,role', 'revision_assets', 'revision_id,asset_id,role'),
    files: linkedRows(db, ids, 'file_id AS fileId,role', 'revision_files', 'revision_id,file_id,role')
  };
}

export function readRevisions(db: DatabaseSync, ids: Iterable<string>) {
  const keys = JSON.stringify([...ids]);
  const {assets, files} = mediaRefs(db, keys);
  const inputs = linkedRows(db, keys, 'input_id AS revisionId,purpose,intent,media', 'revision_inputs', 'rowid');
  const rows = db.prepare(`SELECT r.id,r.object_id AS objectId,r.content,t.created_at AS modifiedAt,
      m.revision_id AS memory, m.memory_revision_id AS memoryRevisionId,m.memory_version AS memoryVersion,
      m.coverage,m.delivered_chars AS deliveredChars,m.total_chars AS totalChars,m.session_id AS sessionId,m.run_id AS runId,
      e.asset_id AS excerptAsset,e.file_id AS excerptFile,e.source_revision_id AS excerptRevision,e.name AS excerptName,
      e.selection,a.mime AS excerptMime,a.sha256 AS excerptVersion
    FROM revisions r LEFT JOIN revision_memory_refs m ON m.revision_id=r.id
    LEFT JOIN revision_excerpts e ON e.revision_id=r.id LEFT JOIN assets a ON a.id=e.asset_id
    LEFT JOIN revision_activity t ON t.revision_id=r.id WHERE r.id IN (${selectedIds})`).all(keys);
  return new Map(rows.map(row => {
    const id = String(row.id);
    const revision = Revision.parse({
      id, objectId:row.objectId, content:JSON.parse(String(row.content)), assets:assets.get(id) ?? [], files:files.get(id) ?? [],
      inputs:(inputs.get(id) ?? []).map(({media,...input})=>media ? {...input,media:JSON.parse(String(media))} : input),
      ...(row.excerptAsset ? {excerpt:{
        assetId:row.excerptAsset, fileId:row.excerptFile ?? undefined, revisionId:row.excerptRevision ?? undefined,
        name:row.excerptName, selection:JSON.parse(String(row.selection)), mime:row.excerptMime, version:row.excerptVersion
      }} : {}),
      ...(row.memory ? {memoryRef:{
        memoryRevisionId:row.memoryRevisionId, memoryVersion:row.memoryVersion, coverage:row.coverage,
        deliveredChars:row.deliveredChars, totalChars:row.totalChars,
        ...(row.sessionId ? {sessionId:row.sessionId} : {}), ...(row.runId ? {runId:row.runId} : {})
      }} : {})
    });
    return [id,{revision,modifiedAt:(row.modifiedAt as number|null)}];
  }));
}

export function primaryAsset<T extends {role?: unknown}>(assets: readonly T[]) {
  return assets.find(a=>a.role==='entry') ?? assets[0];
}

// The refs are ordered just like the revision's point read. Resolve each distinct
// asset and file identity once, even when many current or fixed nodes share it.
export function projectionMedia(db: DatabaseSync, revisionIds: readonly string[], revisions?: Map<string, {revision:Revision}>) {
  const refs = new Map<string, {assetId?:string;fileId?:string}>();
  if (revisions) {
    for (const [id,{revision}] of revisions) refs.set(id,{
      assetId:primaryAsset(revision.assets)?.assetId, fileId:revision.files[0]?.fileId
    });
  } else {
    const {assets,files} = mediaRefs(db, JSON.stringify([...revisionIds]));
    for (const id of revisionIds) {
      const assetId = primaryAsset<Row>(assets.get(id) ?? [])?.assetId, fileId = files.get(id)?.[0]?.fileId;
      refs.set(id,{assetId:assetId as string|undefined,fileId:fileId as string|undefined});
    }
  }
  const assetIds = new Set<string>(), fileIds = new Set<string>();
  for (const {assetId,fileId} of refs.values()) {
    if (assetId) assetIds.add(assetId);
    if (fileId) fileIds.add(fileId);
  }
  const assets = new Map<string, {ownership:Asset['ownership']; summary:CanvasAssetSummary|null}>();
  for (const {metadata,...row} of db.prepare(`SELECT a.id,a.ownership,a.mime,a.bytes,a.sha256,coalesce(a.path,(
      SELECT s.path FROM located_assets s WHERE s.ownership='snapshot' AND s.sha256=a.sha256 AND s.path IS NOT NULL LIMIT 1
    )) AS path,m.metadata FROM located_assets a LEFT JOIN asset_metadata m ON m.asset_id=a.id WHERE a.id IN (${selectedIds})`)
    .all(JSON.stringify([...assetIds]))) {
    const ownership = Asset.shape.ownership.parse(row.ownership);
    const asset = row.path ? Asset.parse(row) : null;
    const meta = asset && metadata ? Metadata.parse(JSON.parse(String(metadata))) : null;
    const summary = asset ? CanvasAssetSummary.parse({
      id:asset.id,path:asset.path,ownership,mime:meta?.mime ?? asset.mime,
      ...(meta?.width !== undefined ? {width:meta.width} : {}),
      ...(meta?.height !== undefined ? {height:meta.height} : {}),
      ...(meta?.pages !== undefined ? {pages:meta.pages} : {})
    }) : null;
    assets.set(String(row.id), {ownership,summary});
  }
  const files = new Map(db.prepare(`SELECT ids.value AS ref,${fileColumns} FROM json_each(?) ids
    LEFT JOIN file_aliases a ON a.file_id=ids.value JOIN active_project_files f ON f.id=coalesce(a.target_id,ids.value)`)
    .all(JSON.stringify([...fileIds])).map(({ref,...row})=>[String(ref),CanvasFileSummary.parse(row)]));
  const userAssets = new Set<string>();
  for (const {assetId,fileId} of refs.values()) {
    if (assetId && assets.get(assetId)?.summary?.ownership==='user_file' && (!fileId || !files.has(fileId)))
      userAssets.add(assetId);
  }
  const byAsset = new Map(userAssets.size ? db.prepare(`WITH first_file AS (
      SELECT min(p.rowid) AS row_id FROM active_project_files f JOIN project_files p ON p.id=f.id
      WHERE f.assetId IN (${selectedIds}) GROUP BY f.assetId
    ) SELECT ${fileColumns} FROM first_file JOIN project_files f ON f.rowid=first_file.row_id`)
    .all(JSON.stringify([...userAssets])).map(row=>[String(row.assetId),CanvasFileSummary.parse(row)]) : []);
  type Media = {primaryAsset:CanvasAssetSummary|null;primaryFile:CanvasFileSummary|null};
  const empty: Media = {primaryAsset:null,primaryFile:null};
  const current = new Map<string, Media>(), fixedMedia = new Map<string, Media>();
  for (const [id,{assetId,fileId}] of refs) {
    const asset = assetId ? assets.get(assetId) : undefined;
    const primaryAsset = asset?.summary ?? null;
    let primaryFile = fileId ? files.get(fileId) ?? null : null;
    if (assetId && asset && !primaryAsset && primaryFile && materialSource({id:assetId,ownership:asset.ownership},fileId)?.kind==='asset')
      primaryFile = null;
    if (!primaryFile && primaryAsset?.ownership==='user_file') primaryFile = byAsset.get(primaryAsset.id) ?? null;
    current.set(id,{primaryAsset,primaryFile});
  }
  return (id: string, fixed = false) => {
    const media = current.get(id) ?? empty;
    if (!fixed || !media.primaryFile) return media;
    const cached = fixedMedia.get(id);
    if (cached) return cached;
    const result = {primaryAsset:media.primaryAsset,primaryFile:null};
    fixedMedia.set(id,result);
    return result;
  };
}

export function deliverySources(db: DatabaseSync, revisionIds: Iterable<string>) {
  return new Map(db.prepare(`SELECT d.revision_id AS target,r.object_id AS objectId,r.id AS revisionId,
    json_extract(r.content,'$.title') AS title,source_instance_id AS instanceId,sha256
    FROM delivery_sources d JOIN revisions r ON r.id=d.source_revision_id WHERE d.revision_id IN (${selectedIds})`)
    .all(JSON.stringify([...revisionIds])).map(({target,...row})=>[String(target),
      DeliverySource.parse({...row,instanceId:row.instanceId??undefined,sha256:row.sha256??undefined})]));
}

export function contentOrigins(db: DatabaseSync, objectId?: string) {
  const sql = `SELECT o.id,CASE WHEN recorded.origin IS NOT NULL THEN recorded.origin
    WHEN EXISTS(SELECT 1 FROM image_results WHERE objectId=o.id) THEN 'ai'
    WHEN EXISTS(SELECT 1 FROM revision_files WHERE revision_id=first.id) THEN 'import'
    WHEN EXISTS(SELECT 1 FROM revision_memory_refs WHERE revision_id=first.id) THEN 'ai'
    ELSE 'unknown' END AS origin
    FROM objects o LEFT JOIN resource_origins recorded ON recorded.object_id=o.id
    LEFT JOIN revisions first ON first.id=(SELECT id FROM revisions WHERE object_id=o.id ORDER BY rowid LIMIT 1)
    WHERE ${objectId ? 'o.id=?' : 'o.active=1'}`;
  const stmt = db.prepare(sql);
  return (objectId ? stmt.all(objectId) : stmt.all()).map(row=>[String(row.id),row.origin as NonNullable<WorkspaceContentSummary['origin']>] as const);
}
