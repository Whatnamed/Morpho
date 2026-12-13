import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { clearPlacement, collapsedCanvasCards, nextOrder } from '../../shared/canvas-placement';
import type { CanvasPoint, CanvasProjection, ExplorationAnchor, ExplorationBatch, ExplorationCommand, WorkspaceAction } from '../../shared/projects';
import { ProjectError, transaction } from '../storage/database';
import type { WorkspaceService } from './workspace';

export function explorationAnchor(canvas: CanvasProjection, revisions: string[], explicit: string[]): ExplorationAnchor | undefined {
  if (!revisions.length) return;
  const nodes = revisions.map(id => {
    const matches = canvas.nodes.filter(n => n.revisionId === id && !n.hidden);
    const selected=matches.filter(n=>explicit.includes(n.instanceId));
    return selected.length===1 ? selected[0] : matches.length===1 ? matches[0] : undefined;
  });
  if (nodes.length === 1 && nodes[0]) return {kind:'instance', id:nodes[0].instanceId};
  const section = nodes[0]?.sectionId;
  if (section && nodes.every(node => node?.sectionId === section)) return {kind:'section', id:section};
}

export function insertExploration(db: DatabaseSync, batch: {
  id: string; title: string; revisions: string[]; anchor?: ExplorationAnchor; workPoint?: CanvasPoint;
  sessionId?: string | null; runId?: string | null; at?: number; closed?: boolean;
}) {
  const at = batch.at ?? Date.now();
  db.prepare(`INSERT INTO exploration_batches(id,title,created_at,updated_at,session_id,run_id,anchor_instance_id,anchor_section_id,work_point,closed)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(batch.id,batch.title,at,at,batch.sessionId ?? null,batch.runId ?? null,
      batch.anchor?.kind==='instance' ? batch.anchor.id : null, batch.anchor?.kind==='section' ? batch.anchor.id : null,
      batch.workPoint ? JSON.stringify(batch.workPoint) : null, Number(!!batch.closed));
  addExplorationSources(db, batch.id, batch.revisions);
}

export function addExplorationSources(db: DatabaseSync, batchId: string, revisions: string[]) {
  const add = db.prepare('INSERT INTO exploration_sources VALUES (?,?) ON CONFLICT DO NOTHING');
  for (const revision of revisions) add.run(batchId,revision);
}

export function explorationBatches(db: DatabaseSync): ExplorationBatch[] {
  const sources = db.prepare('SELECT revision_id FROM exploration_sources WHERE batch_id=? ORDER BY rowid');
  const items = db.prepare(`SELECT e.*,o.kind FROM exploration_items e JOIN objects o ON o.id=e.object_id
    WHERE batch_id=? AND o.active=1 ORDER BY e.position,e.rowid`);
  const attachments = db.prepare(`SELECT i.input_id AS revisionId,r.object_id AS objectId,
    json_extract(r.content,'$.title') AS title,i.purpose,a.asset_id AS assetId
    FROM revision_inputs i JOIN revisions r ON r.id=i.input_id
    LEFT JOIN json_each(i.media) m
    JOIN revision_assets a ON a.revision_id=i.revision_id AND a.role='preview:'||i.input_id
      AND (i.media IS NULL OR (a.asset_id=json_extract(m.value,'$.assetId') AND json_extract(m.value,'$.preview') IS NOT NULL))
    LEFT JOIN asset_locations l ON l.asset_id=a.asset_id
    WHERE i.revision_id=? AND (l.asset_id IS NULL OR l.path IS NOT NULL)
    ORDER BY json_extract(m.value,'$.preview'),i.rowid`);
  const operations = db.prepare('SELECT operation_id AS operationId,direction_id AS directionId FROM exploration_images WHERE batch_id=? ORDER BY rowid');
  return db.prepare(`SELECT b.*,EXISTS(SELECT 1 FROM session_entries e WHERE e.sessionId=b.session_id AND e.runId=b.run_id AND
    (json_extract(e.payload,'$.message.details.explorationId')=b.id OR json_extract(e.payload,'$.message.details.operationId')=b.id)) AS source_available
    FROM exploration_batches b ORDER BY updated_at DESC,b.rowid DESC`).all().map(b => ({
      id:String(b.id),title:String(b.title),createdAt:Number(b.created_at),updatedAt:Number(b.updated_at),closed:!!b.closed,
      sessionId:b.session_id as string|null,runId:b.run_id as string|null,sourceAvailable:!!b.source_available,
      sources:sources.all(b.id).map(r=>String(r.revision_id)),
      anchor:b.anchor_instance_id ? {kind:'instance',id:String(b.anchor_instance_id)}
        : b.anchor_section_id ? {kind:'section',id:String(b.anchor_section_id)} : undefined,
      workPoint:b.work_point ? JSON.parse(String(b.work_point)) as CanvasPoint : undefined,
      images:operations.all(b.id).map(o=>({operationId:String(o.operationId),directionId:o.directionId as string|null})),
      items:items.all(b.id).map(i=>({objectId:String(i.object_id),originalRevisionId:String(i.revision_id),
        promotedAt:i.promoted_at as number|null,attemptId:i.attempt_id as string|null,
        attachments:i.kind==='topic' ? attachments.all(i.revision_id).map(a=>({
          assetId:String(a.assetId),objectId:String(a.objectId),revisionId:String(a.revisionId),title:String(a.title),purpose:String(a.purpose)
        })) : []}))
    }));
}

export function explore(db: DatabaseSync, workspace: WorkspaceService, batchId: string, command: ExplorationCommand) {
  const batch = db.prepare('SELECT id FROM exploration_batches WHERE id=?').get(batchId);
  if (!batch) throw new ProjectError('invalid','找不到探索批次。');
  const rows = db.prepare(`SELECT e.object_id AS objectId,o.row_version AS rowVersion,o.active FROM exploration_items e
    JOIN objects o ON o.id=e.object_id WHERE e.batch_id=? ORDER BY e.position,e.rowid`).all(batchId);
  const update = (retain = false, point?: CanvasPoint) => {
    db.prepare(`UPDATE exploration_batches SET closed=1,retained_at=coalesce(?,retained_at),
      retained_attempt=CASE WHEN ? THEN (SELECT coalesce(max(rowid),0) FROM image_attempts) ELSE retained_attempt END,
      updated_at=? WHERE id=?`).run(retain ? JSON.stringify(point) : null,Number(retain),Date.now(),batchId);
  };
  if (command.action==='place' || command.action==='retain') {
    const requested = command.action==='place' ? new Map(command.items.map(i=>[i.objectId,i.rowVersion])) : undefined;
    if (requested && [...requested].some(([id,version])=>!rows.some(row=>row.objectId===id && row.active && row.rowVersion===version)))
      throw new ProjectError('invalid','候选内容已变化，请刷新后再放置。');
    const canvas = workspace.canvas();
    const occupied = collapsedCanvasCards(canvas).map(n=>n.geometry);
    const actions:Extract<WorkspaceAction,{type:'place'}>[] = [];
    const expected = new Map<string,number>();
    let x = command.at.x;
    for (const row of rows) {
      const id = String(row.objectId);
      if (!row.active || (requested && !requested.has(id)) || canvas.nodes.some(n=>n.objectId===id)) continue;
      const item = canvas.contents.find(n=>n.objectId===id)!;
      const asset = item.primaryAsset;
      const ratio = asset?.width && asset.height ? asset.width/asset.height : 1;
      const width = item.kind==='image' ? Math.min(240,240*ratio) : 260;
      const height = item.kind==='image' ? Math.min(240,240/ratio) : 150;
      const base = {x,y:command.at.y,width,height,order:nextOrder(canvas.nodes)+actions.length};
      const geometry = command.action==='place' && command.drop ? base : clearPlacement(base,'x',occupied,24);
      actions.push({type:'place',objectId:id,instanceId:randomUUID(),geometry});
      expected.set(id,Number(row.rowVersion));
      occupied.push(geometry);
      x = geometry.x + width + 24;
    }
    const close = command.action==='retain' || !command.drop;
    const complete = () => {
      const placed = db.prepare(`SELECT 1 FROM exploration_items e JOIN objects o ON o.id=e.object_id
        WHERE e.batch_id=? AND o.id=? AND o.active=1 AND o.row_version=? AND
          (SELECT count(*) FROM instances WHERE object_id=o.id AND removed=0)=1`);
      for (const [id,version] of expected) if (!placed.get(batchId,id,version))
        throw new ProjectError('invalid','候选或画布摆放已变化。');
      if (close) update(command.action==='retain',command.at);
    };
    if (actions.length) return workspace.execute({type:'batch',actions},undefined,{register:complete});
    transaction(db,complete);
  } else {
    transaction(db, () => {
      if (command.action==='close') update();
      if (command.action==='rename') db.prepare('UPDATE exploration_batches SET title=?,updated_at=? WHERE id=?').run(command.title,Date.now(),batchId);
      if (command.action==='reorder') {
        const ids = rows.map(row=>String(row.objectId));
        if (!ids.includes(command.objectId) || !ids.includes(command.before)) throw new ProjectError('invalid','候选不属于当前批次。');
        if (command.objectId===command.before) return;
        ids.splice(ids.indexOf(command.objectId),1);
        ids.splice(ids.indexOf(command.before),0,command.objectId);
        const move = db.prepare('UPDATE exploration_items SET position=? WHERE object_id=?');
        ids.forEach((id,i)=>move.run(i-ids.length,id));
        db.prepare('UPDATE exploration_batches SET updated_at=? WHERE id=?').run(Date.now(),batchId);
      }
    });
  }
  workspace.explorationChanged();
  return {};
}
