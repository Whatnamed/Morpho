import type { Message } from '@earendil-works/pi-ai';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SessionInfo, type SessionView, type RunStatus } from '../../shared/sessions';
import type { UsageReport } from '../../shared/model-config';
import { ProjectError, transaction } from '../storage/database';

export type Pixel = { assetId: string; variant: 'thumb' | 'page'; page: number };
export type FrozenInput = {
  objectId: string;
  revisionId: string;
  kind: string;
  fixed: boolean;
  title: string;
  text: string;
  url?: string;
  assetId?: string;
  rowVersion?: number;
  instanceId?: string;
};
export type Entry = {
  message: Exclude<Message, { role: 'system' }>;
  queued?: boolean;
  steerId?: string;
  inputs?: FrozenInput[];
  pixels?: Pixel[];
  usage?: UsageReport | null;
  profileId?: string;
};
export type Stored = Entry & { seq: number; runId: string };

export function entries(db: DatabaseSync, sessionId: string, after = 0): Stored[] {
  return db
    .prepare('SELECT seq,runId,payload FROM session_entries WHERE sessionId=? AND seq>? ORDER BY seq')
    .all(sessionId, after)
    .map((row) => ({ ...(JSON.parse(String(row.payload)) as Entry), seq: Number(row.seq), runId: String(row.runId) }));
}
export function append(db: DatabaseSync, sessionId: string, runId: string, entry: Entry) {
  db.prepare(
    'INSERT INTO session_entries SELECT ?,COALESCE(MAX(seq),0)+1,?,? FROM session_entries WHERE sessionId=?'
  ).run(sessionId, runId, JSON.stringify(entry), sessionId);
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
export function entryView({
  seq,
  runId,
  message,
  inputs,
  pixels,
  queued,
  usage
}: Stored): SessionView['entries'][number] {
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
  const references = inputs?.map((input) => input.title + ' · ' + input.revisionId).join('\n');
  const details = message.role === 'toolResult' ? message.details : null;
  return {
    seq,
    runId,
    role: queued ? 'queued' : message.role,
    text: [text, references, pixels?.length ? '图像观察 × ' + pixels.length : ''].filter(Boolean).join('\n'),
    reasoning:
      message.role === 'assistant'
        ? message.content.flatMap((p) => (p.type === 'thinking' ? [p.thinking] : [])).join('')
        : undefined,
    tool: message.role === 'toolResult' ? message.toolName : undefined,
    isError: message.role === 'toolResult' && message.isError,
    instanceId:
      details && typeof details === 'object' && 'instanceId' in details && typeof details.instanceId === 'string'
        ? details.instanceId
        : undefined,
    usage
  };
}
