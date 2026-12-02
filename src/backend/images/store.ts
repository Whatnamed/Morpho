import type { DatabaseSync } from 'node:sqlite';
import { ImageCard, ImagePlan } from '../../shared/images';

export function imageRecoveryPending(db: DatabaseSync, id: string, recoverableOnly = false) {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 6) return false;
  return !!db.prepare(
    `SELECT 1 FROM image_attempts a JOIN image_slots s ON s.id=a.slotId
    JOIN image_operations o ON o.id=s.operationId LEFT JOIN image_results r ON r.attemptId=a.id
    WHERE o.projectId=? AND r.attemptId IS NULL AND a.remote!='failed'
    AND (?=0 OR a.taskId IS NOT NULL OR (a.remote='succeeded' AND (a.locator IS NOT NULL OR a.digest IS NOT NULL))) LIMIT 1`
  ).get(id, Number(recoverableOnly));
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
  if (row.changes)
    for (const [position, ref] of plan.refs.entries())
      db.prepare('INSERT INTO image_operation_refs VALUES(?,?,?,?,?,?)').run(
        id,
        position,
        ref.assetId,
        ref.objectId,
        ref.revisionId,
        ref.purpose
      );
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
    WHERE o.sessionId=? AND EXISTS (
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
export function cards(db: DatabaseSync, projectId: string): ImageCard[] {
  return db
    .prepare(
      `SELECT o.id FROM image_operations o WHERE o.projectId=? AND (o.sessionId IS NULL OR o.status!='pending' OR EXISTS(
    SELECT 1 FROM runs r JOIN session_entries e ON e.runId=r.id WHERE r.id=o.runId AND r.status='awaiting_approval'
    AND json_extract(e.payload,'$.message.role')='toolResult' AND json_extract(e.payload,'$.message.toolName')='propose_image' AND json_extract(e.payload,'$.message.details.operationId')=o.id)) ORDER BY o.rowid`
    )
    .all(projectId)
    .map((row) => {
      const { id, sessionId, runId, status, plan, reviewState } = operation(db, projectId, String(row.id));
      const slots = db
        .prepare('SELECT * FROM image_slots WHERE operationId=? ORDER BY position')
        .all(id)
        .map((s) => {
          const attempts = db
            .prepare('SELECT id FROM image_attempts WHERE slotId=? ORDER BY rowid')
            .all(s.id)
            .map((row) => {
              const a = attempt(db, String(row.id));
              return {
                id: a.id,
                remote: a.remote,
                saved: a.saved,
                error: a.error,
                assetId: a.saved ? a.assetId : null,
                objectId: a.saved ? a.objectId : null,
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
      return { id, sessionId, runId, status, plan, reviewState, slots };
    });
}
