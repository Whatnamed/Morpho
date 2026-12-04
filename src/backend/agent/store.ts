import type { Message } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SessionInfo, type SessionView, type RunStatus } from '../../shared/sessions';
import type { MemoryProvenance } from '../../shared/projects';
import type { UsageReport } from '../../shared/model-config';
import { scopeLabel, type DocumentMime, type DocumentScope, type PdfRegion } from '../../shared/documents';
import { ProjectError, transaction } from '../storage/database';

export type ImageRegion = { x: number; y: number; width: number; height: number };
export type Pixel = {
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
export function recover(db: DatabaseSync) {
  transaction(db, () => {
    for (const row of db.prepare("SELECT id,sessionId FROM runs WHERE status='running'").all()) {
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
      const reason = '运行中断。写入可能已提交，继续前请核对工作台。';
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
      finish(db, sessionId, runId, 'interrupted', reason);
    }
  });
}
export function selectSession(db: DatabaseSync, id: string) {
  db.exec('UPDATE sessions SET selected=0 WHERE selected=1');
  if (!db.prepare('UPDATE sessions SET selected=1 WHERE id=?').run(id).changes)
    throw new ProjectError('invalid', '会话不存在。');
}
export function createSession(db: DatabaseSync, projectId: string) {
  const id = randomUUID();
  transaction(db, () => {
    db.prepare('INSERT INTO sessions(id,projectId,name,updated,selected) VALUES(?,?,?,?,0)').run(
      id,
      projectId,
      '新会话',
      Date.now()
    );
    selectSession(db, id);
  });
  return id;
}
export function sessionInfo(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
  if (!row) throw new ProjectError('invalid', '会话不存在。');
  return SessionInfo.parse({ ...row, draft: JSON.parse(String(row.draft)) });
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
  { seq, runId, message, inputs, skills, pixels, queued, usage, memoryDelivery, imageObservation }: Stored,
  deliveredThroughSeq = 0
): SessionView['entries'][number] {
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content
          .map((part) => {
            if (part.type === 'text') return part.text;
            if (part.type === 'toolCall') return part.name + ' ' + JSON.stringify(part.arguments);
            return '';
          })
          .filter(Boolean)
          .join('\n');
  const references = inputs
    ?.map((input) => {
      const doc=input.documentRequest;
      return doc?`${input.title} · ${scopeLabel(doc.scope,doc.mime)} · ${doc.version.slice(0,8)}`
        : `${input.title} · ${input.revisionId ?? input.fileId}${input.purpose ? `（用途：${input.purpose}）` : ''}`;
    })
    .join('\n');
  const details =
    message.role === 'toolResult' && message.details && typeof message.details === 'object'
      ? (message.details as Record<string, unknown>)
      : null;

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

  return {
    seq,
    runId,
    role: imageObservation ? 'observation' : queued ? 'queued' : message.role,
    text: [text, references, pixels?.length ? '图像观察 × ' + pixels.length : ''].filter(Boolean).join('\n'),
    reasoning:
      message.role === 'assistant'
        ? message.content.flatMap((p) => (p.type === 'thinking' ? [p.thinking] : [])).join('')
        : undefined,
    tool: isTool ? message.toolName : undefined,
    isError: isTool && message.isError,
    instanceId: details && typeof details.instanceId === 'string' ? details.instanceId : undefined,
    usage,
    ...(deliveryStatus ? { deliveryStatus } : {}),
    ...(readingRange ? { readingRange } : {}),
    ...(skillUsed ? { skillUsed } : {}),
    ...(explicitSkills ? { explicitSkills } : {}),
    ...(memoryUpdate ? { memoryUpdate } : {}),
    ...(memoryDelivery ? { memoryRef: memoryDelivery } : {})
  };
}
