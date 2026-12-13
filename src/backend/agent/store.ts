import type { Message } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ChatSource, TopicConflict, SessionInfo, type ChatPosition, type SessionView, type RunStatus } from '../../shared/sessions';
import type { MemoryProvenance } from '../../shared/projects';
import type { UsageReport } from '../../shared/model-config';
import { type DocumentMime, type DocumentScope, type PdfRegion } from '../../shared/documents';
import { ProjectError, transaction } from '../storage/database';

export type ImageRegion = { x: number; y: number; width: number; height: number };
export type Pixel = {
  refKey?: string;
  objectId?: string;
  revisionId?: string;
  instanceId?: string;
  assetId?: string;
  fileId?: string;
  fileSha256?: string;
  variant: 'thumb' | 'page' | 'detail' | 'region';
  page?: number;
  maxSide?: number;
  region?: ImageRegion;
  pdfRegion?: PdfRegion;
  documentVersion?: string;
  originalWidth?: number;
  originalHeight?: number;
  deliveredWidth?: number;
  deliveredHeight?: number;
  purpose?: string;
};
export type FrozenInput = {
  refKey?: string;
  htmlFiles?: {path:string;assetId:string}[];
  documentRequest?: { key: string; mime: DocumentMime; version: string; scope: DocumentScope; total: number };
  objectId?: string;
  revisionId?: string;
  kind: string;
  fixed: boolean;
  title: string;
  text: string;
  url?: string;
  assetId?: string;
  fileId?: string;
  rowVersion?: number;
  instanceId?: string;
  purpose?: string;
  originalWidth?: number;
  originalHeight?: number;
};
export type FrozenSkill = {
  id: string;
  name: string;
  path: string;
  text: string;
  startChar: number;
  endChar: number;
  totalChars: number;
  truncated: boolean;
};
export type Entry = {
  imageObservation?:string;
  message: Exclude<Message, { role: 'system' }>;
  queued?: boolean;
  steerId?: string;
  inputs?: FrozenInput[];
  skills?: FrozenSkill[];
  selectedSkills?: string[];
  pixels?: Pixel[];
  usage?: UsageReport | null;
  profileId?: string;
  memoryDelivery?: MemoryProvenance;
};
export type Stored = Entry & { seq: number; runId: string };
export type RunDelivery = {
  deliveredThroughSeq: number;
  memoryRevisionId: string | null;
  memoryVersion: number;
  memoryCoverage: 'empty' | 'full' | 'partial' | 'omitted';
  deliveredChars: number;
  totalChars: number;
};

export function entries(db: DatabaseSync, sessionId: string, after = 0): Stored[] {
  return db
    .prepare('SELECT seq,runId,payload FROM session_entries WHERE sessionId=? AND seq>? ORDER BY seq')
    .all(sessionId, after)
    .map((row) => ({ ...(JSON.parse(String(row.payload)) as Entry), seq: Number(row.seq), runId: String(row.runId) }));
}
export function append(db: DatabaseSync, sessionId: string, runId: string, entry: Entry): number {
  const row = db
    .prepare(
      'INSERT INTO session_entries SELECT ?,COALESCE(MAX(seq),0)+1,?,? FROM session_entries WHERE sessionId=? RETURNING seq'
    )
    .get(sessionId, runId, JSON.stringify(entry), sessionId);
  return Number(row!.seq);
}
export function recordDelivery(
  db: DatabaseSync,
  runId: string,
  deliveredThroughSeq: number,
  memoryDelivery?: MemoryProvenance
) {
  const prev = readDelivery(db, runId);
  const nextSeq = Math.max(prev?.deliveredThroughSeq ?? 0, deliveredThroughSeq);
  const memRevId = memoryDelivery ? memoryDelivery.memoryRevisionId : (prev?.memoryRevisionId ?? null);
  const memVersion = memoryDelivery ? memoryDelivery.memoryVersion : (prev?.memoryVersion ?? 0);
  const memCov = memoryDelivery ? memoryDelivery.coverage : (prev?.memoryCoverage ?? 'empty');
  const delChars = memoryDelivery ? memoryDelivery.deliveredChars : (prev?.deliveredChars ?? 0);
  const totChars = memoryDelivery ? memoryDelivery.totalChars : (prev?.totalChars ?? 0);
  db.prepare(
    `INSERT INTO run_deliveries(run_id,delivered_through_seq,memory_revision_id,memory_version,memory_coverage,delivered_chars,total_chars)
     VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(run_id) DO UPDATE SET
       delivered_through_seq=MAX(run_deliveries.delivered_through_seq,excluded.delivered_through_seq),
       memory_revision_id=excluded.memory_revision_id,
       memory_version=excluded.memory_version,
       memory_coverage=excluded.memory_coverage,
       delivered_chars=excluded.delivered_chars,
       total_chars=excluded.total_chars`
  ).run(runId, nextSeq, memRevId, memVersion, memCov, delChars, totChars);
}
export function readDelivery(db: DatabaseSync, runId: string): RunDelivery | null {
  const row = db.prepare('SELECT * FROM run_deliveries WHERE run_id=?').get(runId);
  if (!row) return null;
  return {
    deliveredThroughSeq: Number(row.delivered_through_seq),
    memoryRevisionId: row.memory_revision_id ? String(row.memory_revision_id) : null,
    memoryVersion: Number(row.memory_version),
    memoryCoverage: String(row.memory_coverage) as RunDelivery['memoryCoverage'],
    deliveredChars: Number(row.delivered_chars),
    totalChars: Number(row.total_chars)
  };
}
export function finish(db: DatabaseSync, sessionId: string, runId: string, status: RunStatus, reason: string | null) {
  if (
    !db
      .prepare("UPDATE runs SET status=?,reason=?,ended=? WHERE sessionId=? AND id=? AND status='running'")
      .run(status, reason, Date.now(), sessionId, runId).changes
  )
    throw new Error('运行状态已改变');
}
export function recover(db: DatabaseSync, inherited = false) {
  transaction(db, () => {
    for (const row of db.prepare("SELECT id,sessionId,status FROM runs WHERE status='running' OR (?=1 AND status='awaiting_approval')").all(Number(inherited))) {
      const sessionId = String(row.sessionId),
        runId = String(row.id);
      const calls = new Map<string, string>();
      for (const { message } of entries(db, sessionId).filter((entry) => entry.runId === runId)) {
        if (message.role === 'assistant')
          for (const part of message.content) {
            if (part.type === 'toolCall') calls.set(part.id, part.name);
          }
        if (message.role === 'toolResult') calls.delete(message.toolCallId);
      }
      const reason = inherited ? '原项目运行已中断，保留为历史记录。' : '运行中断。写入可能已提交，继续前请核对工作台。';
      for (const [toolCallId, toolName] of calls)
        append(db, sessionId, runId, {
          message: {
            role: 'toolResult',
            toolName,
            toolCallId,
            timestamp: Date.now(),
            isError: true,
            content: [{ type: 'text', text: reason }]
          }
        });
      if (row.status === 'awaiting_approval')
        db.prepare("UPDATE runs SET status='interrupted',reason=?,ended=coalesce(ended,?) WHERE id=?").run(reason, Date.now(), runId);
      else finish(db, sessionId, runId, 'interrupted', reason);
    }
  });
}
export function selectSession(db: DatabaseSync, id: string) {
  db.exec('UPDATE sessions SET selected=0 WHERE selected=1');
  if (!db.prepare('UPDATE sessions SET selected=1 WHERE id=? AND deleted=0').run(id).changes)
    throw new ProjectError('invalid', '会话不存在。');
}
function insertSession(db: DatabaseSync, projectId: string) {
  const id = randomUUID();
  db.prepare('INSERT INTO sessions(id,projectId,name,updated,selected) VALUES(?,?,?,?,0)').run(id, projectId, '新会话', Date.now());
  return id;
}
export function createSession(db: DatabaseSync, projectId: string) {
  return transaction(db, () => {
    const id = insertSession(db, projectId);
    selectSession(db, id);
    return id;
  });
}
export function listSessions(db: DatabaseSync) {
  return db.prepare('SELECT id,name,updated,selected FROM sessions WHERE deleted=0 ORDER BY updated DESC,rowid DESC').all();
}
export function deleteSession(db: DatabaseSync, projectId: string, id: string) {
  transaction(db, () => {
    const selected = db.prepare('SELECT selected FROM sessions WHERE id=? AND projectId=? AND deleted=0').get(id, projectId)?.selected;
    if (selected === undefined) throw new ProjectError('invalid', '会话不存在。');
    db.prepare("UPDATE sessions SET deleted=1,selected=0,draft=?,modelId=NULL,thinking=NULL WHERE id=?").run('{"text":"","refs":[]}', id);
    db.prepare('DELETE FROM view_settings WHERE key=?').run('chat:' + id);
    db.prepare('DELETE FROM compaction_checkpoints WHERE sessionId=?').run(id);
    db.prepare('DELETE FROM session_entries WHERE sessionId=?').run(id);
    // Memory revisions already store the source seq and its excerpt.
    const retained = `SELECT runId FROM image_operations WHERE sessionId=?
      UNION SELECT run_id FROM exploration_batches WHERE session_id=? AND run_id IS NOT NULL
      UNION SELECT source_run_id FROM memory_revisions WHERE source_session_id=? AND source_run_id IS NOT NULL
      UNION SELECT run_id FROM revision_memory_refs WHERE session_id=? AND run_id IS NOT NULL`;
    db.prepare(`DELETE FROM run_deliveries WHERE run_id IN (
      SELECT id FROM runs WHERE sessionId=? AND id NOT IN (${retained}))`).run(id, id, id, id, id);
    db.prepare(`DELETE FROM runs WHERE sessionId=? AND id NOT IN (${retained})`).run(id, id, id, id, id);
    db.prepare(`DELETE FROM sessions WHERE id=? AND NOT EXISTS(SELECT 1 FROM runs WHERE sessionId=?)
      AND NOT EXISTS(SELECT 1 FROM memory_revisions WHERE source_session_id=?)
      AND NOT EXISTS(SELECT 1 FROM revision_memory_refs WHERE session_id=?)`).run(id, id, id, id);
    if (selected === 1) selectSession(db, String(listSessions(db)[0]?.id ?? insertSession(db, projectId)));
  });
}
export function saveChatPosition(db: DatabaseSync, id: string, position: ChatPosition) {
  const key = 'chat:' + id;
  const previous = db.prepare('SELECT value FROM view_settings WHERE key=?').get(key)?.value;
  const next = { ...(previous ? JSON.parse(String(previous)) : {}), ...position };
  db.prepare(`INSERT INTO view_settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
    .run(key, JSON.stringify(next), new Date().toISOString());
}

export function sessionInfo(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM sessions WHERE id=? AND deleted=0').get(id);
  if (!row) throw new ProjectError('invalid', '会话不存在。');
  const position = db.prepare('SELECT value FROM view_settings WHERE key=?').get('chat:' + id);
  return SessionInfo.parse({ ...row, draft: JSON.parse(String(row.draft)), position: position ? JSON.parse(String(position.value)) : undefined });
}
export function checkpoint(db: DatabaseSync, sessionId: string) {
  const row = db
    .prepare('SELECT through,summary FROM compaction_checkpoints WHERE sessionId=? ORDER BY through DESC LIMIT 1')
    .get(sessionId);
  return row ? { through: Number(row.through), summary: String(row.summary) } : null;
}

function summarizeReadingRange(details: Record<string, unknown> | null): string | undefined {
  if (!details) return undefined;
  if (typeof details.readingRange === 'string' && details.readingRange) return details.readingRange;
  if (typeof details.start === 'number' && typeof details.end === 'number' && typeof details.total === 'number') {
    return `范围 ${details.start}–${details.end} / 共 ${details.total}${details.truncated ? '（已截断）' : ''}`;
  }
  return undefined;
}

export function entryView(
  { seq, runId, message, inputs, skills, selectedSkills, queued, usage, memoryDelivery, imageObservation }: Stored,
  deliveredThroughSeq = 0
): SessionView['entries'][number] {
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content
          .map((part) => {
            if (part.type === 'text') return part.text;
            return '';
          })
          .filter(Boolean)
          .join('\n');
  const details =
    message.role === 'toolResult' && message.details && typeof message.details === 'object'
      ? (message.details as Record<string, unknown>)
      : null;

  const sources: ChatSource[] = (inputs ?? []).map(input => ({
    title: input.title, objectId: input.objectId, revisionId: input.revisionId, instanceId: input.instanceId,
    assetId: input.assetId, fileId: input.fileId, version: input.documentRequest?.version,
    scope: input.documentRequest?.scope, image: input.kind === 'image', excerpt: input.text, purpose: input.purpose
  }));
  const isTool = message.role === 'toolResult';
  const deliveryStatus =
    isTool && !message.isError
      ? seq <= deliveredThroughSeq
        ? ('sent' as const)
        : ('read_not_sent' as const)
      : undefined;

  const skillUsed =
    isTool &&
    !message.isError &&
    message.toolName === 'skill_read' &&
    details &&
    typeof details.skillId === 'string' &&
    typeof details.skillName === 'string'
      ? {
          id: details.skillId,
          name: details.skillName,
          path: typeof details.path === 'string' ? details.path : 'SKILL.md',
          explicit: false
        }
      : undefined;

  const memoryUpdate =
    isTool &&
    !message.isError &&
    message.toolName === 'memory_update' &&
    details &&
    typeof details.version === 'number'
      ? {
          version: details.version,
          undoToken: typeof details.undoToken === 'string' ? details.undoToken : undefined,
          summary: typeof details.summary === 'string' ? details.summary : '更新项目记忆'
        }
      : undefined;

  const explicitSkills = skills?.length ? skills.map((s) => ({ id: s.id, name: s.name })) : undefined;
  const readingRange = isTool ? summarizeReadingRange(details) : undefined;
  const webLinks = isTool && ['search_web', 'read_link'].includes(message.toolName)
    ? z.array(z.url().max(2048)).max(10).safeParse(details?.webLinks).data : undefined;

  if (isTool && deliveryStatus && details && ['read_material', 'read_image', 'read_object'].includes(message.toolName)) {
    const source = ChatSource.safeParse({
      ...details, ...(typeof details.chatSource === 'object' && details.chatSource), title: details.readingRange ?? message.toolName, excerpt: text, image: message.toolName === 'read_image'
    });
    if (source.success) sources.push(source.data);
  }
  const changed = details?.change && typeof details.change === 'object'
    ? details.change as { objects?: { id: string }[] } : undefined;
  const calls = message.role === 'assistant'
    ? message.content.flatMap(part => part.type === 'toolCall' ? [part.name + ' ' + JSON.stringify(
      part.name==='save_html_delivery' ? {...part.arguments,html:'（交付稿正文）'} : part.arguments)] : [])
    : undefined;
  return {
    seq,
    runId,
    role: imageObservation ? 'observation' : queued ? 'queued' : message.role,
    text: isTool && message.toolName==='read_html_delivery' && !message.isError ? readingRange ?? '已读取 HTML' : text,
    ...(calls?.length && { calls }),
    ...(sources.length && { sources }),
    ...(selectedSkills?.length && { selectedSkills }),
    ...(imageObservation && { observationId: imageObservation }),
    ...(typeof details?.operationId === 'string' && { operationId: details.operationId }),
    ...(typeof details?.explorationId === 'string' && { explorationId: details.explorationId }),
    ...(details?.topicConflict ? { conflict: TopicConflict.safeParse(details.topicConflict).data } : {}),
    reasoning:
      message.role === 'assistant'
        ? message.content.flatMap((p) => (p.type === 'thinking' ? [p.thinking] : [])).join('')
        : undefined,
    tool: isTool ? message.toolName : undefined,
    isError: isTool && message.isError,
    ...(isTool && message.isError && (details?.modelRequired === 'vision' || details?.modelRequired === 'image') &&
      { modelRequired: details.modelRequired }),
    instanceId: details && typeof details.instanceId === 'string' ? details.instanceId : undefined,
    resultObjectId: changed?.objects?.length === 1 ? changed.objects[0].id : undefined,
    ...(isTool && message.toolName==='save_html_delivery' && !message.isError ? {htmlResult:details?.htmlResult as SessionView['entries'][number]['htmlResult']} : {}),
    usage,
    ...(deliveryStatus ? { deliveryStatus } : {}),
    ...(readingRange ? { readingRange } : {}),
    ...(webLinks?.length ? { webLinks } : {}),
    ...(skillUsed ? { skillUsed } : {}),
    ...(explicitSkills ? { explicitSkills } : {}),
    ...(memoryUpdate ? { memoryUpdate } : {}),
    ...(memoryDelivery ? { memoryRef: memoryDelivery } : {})
  };
}
