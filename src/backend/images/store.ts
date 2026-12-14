import { publicationPaths } from './publication';
import type { DatabaseSync } from 'node:sqlite';
import { falIdentity } from './provider';
import { ImageCard, ImagePlan } from '../../shared/images';

const unresolvedAttempts = (db: DatabaseSync) => `FROM image_attempts a JOIN image_slots s ON s.id=a.slotId
    JOIN image_operations o ON o.id=s.operationId LEFT JOIN image_results r ON r.attemptId=a.id
    WHERE o.projectId=? AND r.attemptId IS NULL AND a.remote!='failed'
    ${Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 15 ? 'AND o.archived=0' : ''}`;

export function unpublishedImageFiles(db: DatabaseSync) {
  return db.prepare(`SELECT a.*,json_extract(o.approved,'$.output') AS output,
    json_type(o.approved,'$.editor.outpaint') AS processed
    FROM image_attempts a JOIN image_slots s ON s.id=a.slotId JOIN image_operations o ON o.id=s.operationId
    WHERE o.archived=0 AND a.digest IS NOT NULL AND NOT EXISTS(SELECT 1 FROM image_results r WHERE r.attemptId=a.id)`).all()
    .map(row => {
      const paths = publicationPaths({ assetId: String(row.assetId), stem: row.stem as string | null }, String(row.output));
      const format = row.processed ? row.finalFormat : row.format;
      const digest = row.processed ? row.finalDigest : row.digest;
      return {
        id: String(row.id), taskId: row.taskId as string | null,
        original: row.processed ? { temporary: paths.original, digest: String(row.digest), format: String(row.format) } : undefined,
        final: format && digest ? { path: paths.path(String(format)), digest: String(digest), temporary: paths.temporary } : undefined
      };
    });
}

export function imageRecoveryPending(db: DatabaseSync, id: string, recoverableOnly = false) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 6) return false;
  return !!db.prepare(
    `SELECT 1 ${unresolvedAttempts(db)}
    AND (?=0 OR a.taskId IS NOT NULL OR (a.remote='succeeded' AND (a.locator IS NOT NULL OR a.digest IS NOT NULL))) LIMIT 1`
  ).get(id, Number(recoverableOnly));
}

export function connectionRecovery(db: DatabaseSync, id: string, connection: { id: string; credentialRef: string; baseUrl: string }, modelId?: string) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 6) return { count: 0, uncertain: 0 };
  const row = db.prepare(`SELECT
    count(*) FILTER (WHERE json_extract(a.identity,'$[0]')=? AND json_extract(a.identity,'$[2]')=?
      AND json_extract(a.identity,'$[4]')=? AND (? IS NULL OR json_extract(a.identity,'$[3]')=?)) AS count,
    count(*) FILTER (WHERE a.remote IN ('intent','unknown') AND json_extract(a.identity,'$[0]')=?
      AND json_extract(a.identity,'$[2]')=? AND json_extract(a.identity,'$[4]')=?
      AND (? IS NULL OR json_extract(a.identity,'$[3]')=?)) AS uncertain
    ${unresolvedAttempts(db)}`).get(connection.id, connection.baseUrl, connection.credentialRef, modelId ?? null, modelId ?? null,
    connection.id, connection.baseUrl, connection.credentialRef, modelId ?? null, modelId ?? null, id);
  return { count: Number(row?.count), uncertain: Number(row?.uncertain) };
}

export function sessionImageStatus(db: DatabaseSync, sessionId: string) {
  const operations = db.prepare(`
    SELECT o.id,o.status,
      max(CASE WHEN s.cancelled=0 AND r.attemptId IS NULL AND (a.id IS NULL OR a.remote!='failed') AND s.id IS NOT NULL THEN 1 ELSE 0 END) AS pending,
      max(CASE WHEN s.error IS NOT NULL OR a.remote IN ('failed','unknown') OR (a.remote='succeeded' AND r.attemptId IS NULL) THEN 1 ELSE 0 END) AS attention,
      max(CASE WHEN r.attemptId IS NOT NULL THEN 1 ELSE 0 END) AS ready
    FROM image_operations o LEFT JOIN image_slots s ON s.operationId=o.id
    LEFT JOIN image_attempts a ON a.id=(SELECT id FROM image_attempts WHERE slotId=s.id ORDER BY rowid DESC LIMIT 1)
    LEFT JOIN image_results r ON r.attemptId=a.id WHERE o.sessionId=? AND o.archived=0 GROUP BY o.id
  `).all(sessionId);
  return {
    approval: operations.some(op => op.status === 'pending'),
    pending: operations.some(op => op.pending === 1),
    attention: operations.some(op => op.attention === 1),
    ready: operations.some(op => op.ready === 1)
  };
}
export function insertPlan(
  db: DatabaseSync,
  id: string,
  projectId: string,
  plan: ImagePlan,
  sessionId: string | null = null,
  runId: string | null = null
) {
  const row = db
    .prepare(
      "INSERT OR IGNORE INTO image_operations(id,projectId,sessionId,runId,status,plan) VALUES(?,?,?,?,'pending',?)"
    )
    .run(id, projectId, sessionId, runId, JSON.stringify(plan));
  if (row.changes) {
    for (const [position, ref] of plan.refs.entries())
      db.prepare('INSERT INTO image_operation_refs VALUES(?,?,?,?,?,?)').run(
        id,
        position,
        ref.assetId,
        ref.objectId,
        ref.revisionId,
        ref.purpose
      );
    if (plan.editor) {
      const insert = db.prepare('INSERT INTO image_edit_assets VALUES(?,?,?)');
      insert.run(id, 'root', plan.editor.rootAssetId);
      insert.run(id, 'clean', plan.editor.cleanAssetId);
      if (plan.editor.maskAssetId) insert.run(id, 'mask', plan.editor.maskAssetId);
      if (plan.editor.rootMaskAssetId) insert.run(id, 'root-mask', plan.editor.rootMaskAssetId);
    }
  }
}
export function settledResults(db: DatabaseSync, operationId: string) {
  const results = db
    .prepare(
      `SELECT s.position,s.cancelled,a.remote,r.objectId,r.revisionId FROM image_slots s
    LEFT JOIN image_attempts a ON a.id=(SELECT id FROM image_attempts WHERE slotId=s.id ORDER BY rowid DESC LIMIT 1)
    LEFT JOIN image_results r ON r.attemptId=a.id WHERE s.operationId=? ORDER BY s.position`
    )
    .all(operationId);
  if (results.some((r) => r.objectId) && results.every((r) => r.cancelled || r.objectId || r.remote === 'failed'))
    return results;
}
export function unresolvedImageReferences(db: DatabaseSync, sessionId: string, through: number) {
  return db.prepare(`
    SELECT o.id AS operationId, o.status FROM image_operations o
    WHERE o.sessionId=? AND o.archived=0 AND EXISTS (
      SELECT 1 FROM session_entries e WHERE e.sessionId=o.sessionId AND e.runId=o.runId AND e.seq<=?
        AND json_extract(e.payload,'$.message.role')='toolResult'
        AND json_extract(e.payload,'$.message.toolName')='propose_image'
        AND json_extract(e.payload,'$.message.details.operationId')=o.id
    ) AND (o.status='pending' OR (o.status='approved' AND EXISTS (
      SELECT 1 FROM image_slots s
      LEFT JOIN image_attempts a ON a.id=(SELECT id FROM image_attempts WHERE slotId=s.id ORDER BY rowid DESC LIMIT 1)
      LEFT JOIN image_results r ON r.attemptId=a.id
      WHERE s.operationId=o.id AND s.cancelled=0 AND r.attemptId IS NULL AND (a.id IS NULL OR a.remote!='failed')
    ))) ORDER BY o.rowid
  `).all(sessionId, through);
}
export function operation(db: DatabaseSync, projectId: string, id: string) {
  const row = db.prepare('SELECT * FROM image_operations WHERE id=? AND projectId=?').get(id, projectId);
  if (!row) throw new Error('找不到原项目中的生图任务。');
  return {
    id,
    projectId,
    sessionId: row.sessionId as string | null,
    runId: row.runId as string | null,
    reviewState: (row.observed === 1
      ? 'started'
      : row.observed === -1
        ? 'stopped'
        : 'available') as ImageCard['reviewState'],
    status: row.status as ImageCard['status'],
    identity: row.identity as string | null,
    archived: row.archived === 1,
    plan: ImagePlan.parse(JSON.parse(String(row.approved ?? row.plan)))
  };
}
export function slot(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM image_slots WHERE id=?').get(id);
  if (!row) throw new Error('找不到目标槽位。');
  return { id, operationId: String(row.operationId), position: Number(row.position), cancelled: !!row.cancelled };
}
export function attempt(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      'SELECT a.*,r.attemptId AS saved FROM image_attempts a LEFT JOIN image_results r ON a.id=r.attemptId WHERE a.id=?'
    )
    .get(id);
  if (!row) throw new Error('找不到提交记录。');
  return {
    id,
    slotId: String(row.slotId),
    identity: String(row.identity),
    remote: row.remote as 'submitted' | 'intent' | 'unknown' | 'failed' | 'succeeded',
    taskId: row.taskId as string | null,
    locator: row.locator as string | null,
    stem: row.stem as string | null,
    finalDigest: row.finalDigest as string | null,
    finalFormat: row.finalFormat as string | null,
    digest: row.digest as string | null,
    format: row.format as string | null,
    assetId: String(row.assetId),
    objectId: String(row.objectId),
    revisionId: String(row.revisionId),
    instanceId: String(row.instanceId),
    saved: !!row.saved,
    credits: row.credits as number | null,
    error: row.error as string | null
  };
}
export function canApprovePlan(db: DatabaseSync, runId: string | null, operationId: string) {
  return !!db.prepare(`
    SELECT 1 FROM runs r JOIN session_entries e ON e.runId=r.id WHERE r.id=? AND r.status='awaiting_approval'
    AND json_extract(e.payload,'$.message.role')='toolResult'
    AND json_extract(e.payload,'$.message.toolName')='propose_image'
    AND coalesce(json_extract(e.payload,'$.message.isError'),0)=0
    AND json_extract(e.payload,'$.message.details.operationId')=?
  `).get(runId, operationId);
}
export function queryProfiles(db: DatabaseSync, projectId: string) {
  return db.prepare(`SELECT DISTINCT json_extract(o.approved,'$.parameters.profileId') AS profile
    ${unresolvedAttempts(db)} AND a.taskId IS NOT NULL AND
    (a.remote!='succeeded' OR (a.digest IS NULL AND a.locator IS NULL))`).all(projectId)
    .flatMap(row => typeof row.profile === 'string' ? [row.profile] : []);
}
export function cards(db: DatabaseSync, projectId: string, context?: {
  connections: ReadonlyMap<string,string>; rescue: ReadonlyMap<string,unknown>
}): ImageCard[] {
  return db
    .prepare(
      `SELECT o.id,s.deleted FROM image_operations o LEFT JOIN sessions s ON s.id=o.sessionId LEFT JOIN runs r ON r.id=o.runId
      WHERE o.projectId=? AND (o.sessionId IS NULL OR o.status!='pending' OR r.status!='running') ORDER BY o.rowid`
    )
    .all(projectId)
    .map((row) => {
      const { id, sessionId, runId, status, plan, reviewState, archived } = operation(db, projectId, String(row.id));
      const slots = db
        .prepare('SELECT * FROM image_slots WHERE operationId=? ORDER BY position')
        .all(id)
        .map((s) => {
          const attempts = db
            .prepare('SELECT id FROM image_attempts WHERE slotId=? ORDER BY rowid')
            .all(s.id)
            .map((row) => {
              const a = attempt(db, String(row.id));
              let recovery: ImageCard['slots'][number]['attempts'][number]['recovery'];
              if (context && !archived && !a.saved && a.remote !== 'failed') {
                if (context.rescue.has(a.id) || a.remote === 'succeeded' && (a.digest || a.locator)) recovery = 'save';
                else if (a.taskId) recovery = context.connections.get(plan.parameters.profileId) === a.identity ? 'query' : 'connection';
                else if (a.remote !== 'intent') recovery = 'noTask';
              }
              const preserved = a.saved && plan.editor?.partial && db.prepare(`SELECT entry.asset_id FROM objects o
                JOIN revision_assets source ON source.revision_id=o.head_revision_id AND source.role='edit-natural'
                JOIN revision_assets entry ON entry.revision_id=o.head_revision_id AND entry.role='entry'
                WHERE o.id=? AND o.active=1 AND source.asset_id=?`).get(a.objectId, a.assetId);
              return {
                id: a.id,
                recovery,
                ...(recovery === 'query' && a.remote !== 'succeeded' && falIdentity(a.identity) && { canCancelRemote: true }),
                remote: a.remote,
                saved: a.saved,
                error: a.error,
                assetId: a.saved ? a.assetId : null,
                objectId: a.saved ? a.objectId : null,
                ...(a.saved && plan.output && { revisionId: a.revisionId }),
                ...(preserved && { preservedAssetId: String(preserved.asset_id) }),
                ...(a.credits !== null && { credits: a.credits })
              };
            });
          return {
            id: String(s.id),
            position: Number(s.position),
            cancelled: !!s.cancelled,
            error: s.error as string | null,
            attempts
          };
        });
      return { id, sessionId, runId, status, plan, reviewState, slots, ...(archived && { archived }),
        ...(row.deleted === 1 && { sessionDeleted: true }),
        ...(status === 'pending' && sessionId && !canApprovePlan(db, runId, id) && { approvalUnavailable: true }) };
    });
}
