import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MemoryChangeEvent,
  MemoryContent,
  MemoryRequest,
  MemoryResult,
  MemoryRevisionInfo,
  MemoryState,
  type MemoryActor,
  type MemorySourceKind
} from '../../shared/memory';
import type { Entry } from '../agent/store';
import type { ProjectService } from '../projects/service';
import { ProjectError, transaction } from '../storage/database';

type UndoRecord = {
  token: string;
  beforeContent: string;
  expectedVersionAfterCommit: number;
  committedRevisionId: string;
};

export type AgentMemoryUpdate = {
  expectedVersion: number;
  mode: 'append' | 'replace' | 'remove';
  targetText?: string;
  newText?: string;
  summary: string;
  source: {
    sessionId: string;
    seq: number;
    runId: string;
  };
};

function messageText(entry: Entry): string {
  const { content } = entry.message;
  if (typeof content === 'string') return content.trim();
  return content
    .flatMap((part) => (part.type === 'text' ? [part.text.trim()] : []))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function parseRevisionRow(row: Record<string, unknown>): MemoryRevisionInfo {
  return MemoryRevisionInfo.parse({
    id: String(row.id),
    version: Number(row.version),
    parentRevisionId: row.parent_revision_id ? String(row.parent_revision_id) : null,
    actor: String(row.actor),
    summary: String(row.summary ?? ''),
    sourceKind: String(row.source_kind),
    sourceSessionId: row.source_session_id ? String(row.source_session_id) : null,
    sourceSeq: row.source_seq !== null && row.source_seq !== undefined ? Number(row.source_seq) : null,
    sourceRunId: row.source_run_id ? String(row.source_run_id) : null,
    sourceExcerpt: String(row.source_excerpt ?? ''),
    createdAt: Number(row.created_at)
  });
}

export function readState(db: DatabaseSync, projectId: string, hasUnsavedFailure = false): MemoryState {
  const pointer = db
    .prepare('SELECT current_revision_id,row_version,updated_at FROM memory_state WHERE project_id=?')
    .get(projectId);
  if (!pointer || !pointer.current_revision_id) {
    return {
      projectId,
      revisionId: null,
      version: Number(pointer?.row_version ?? 0),
      content: '',
      updatedAt: pointer?.updated_at ? Number(pointer.updated_at) : null,
      lastChange: null,
      recentRevisions: [],
      hasUnsavedFailure
    };
  }
  const currentId = String(pointer.current_revision_id);
  const currentRow = db
    .prepare('SELECT * FROM memory_revisions WHERE id=? AND project_id=?')
    .get(currentId, projectId);
  if (!currentRow) throw new ProjectError('corrupt', '项目记忆当前指针指向不存在的修订。');
  const recent = db
    .prepare('SELECT * FROM memory_revisions WHERE project_id=? ORDER BY version DESC LIMIT 20')
    .all(projectId)
    .map((row) => parseRevisionRow(row as Record<string, unknown>));
  return MemoryState.parse({
    projectId,
    revisionId: currentId,
    version: Number(pointer.row_version),
    content: String(currentRow.content),
    updatedAt: Number(pointer.updated_at),
    lastChange: parseRevisionRow(currentRow as Record<string, unknown>),
    recentRevisions: recent,
    hasUnsavedFailure
  });
}

function applyLocalPatch(
  current: string,
  mode: AgentMemoryUpdate['mode'],
  targetText?: string,
  newText?: string
): string {
  const replacement = (newText ?? '').trim();
  if (mode === 'append') {
    if (!replacement) throw new ProjectError('invalid', '追加项目记忆时必须提供非空内容。');
    const trimmed = current.trimEnd();
    return trimmed ? `${trimmed}\n\n${replacement}` : replacement;
  }
  const target = targetText ?? '';
  if (!target.trim()) throw new ProjectError('invalid', '局部修订或移除项目记忆时必须提供精确的 targetText。');
  const first = current.indexOf(target);
  if (first === -1) {
    throw new ProjectError('invalid', '未在当前项目记忆中找到完全匹配的 targetText，请重新读取项目记忆后再精确修改。');
  }
  if (current.indexOf(target, first + 1) !== -1) {
    throw new ProjectError('invalid', 'targetText 在当前项目记忆中匹配到多处，请提供更具体的上下文以唯一匹配。');
  }
  if (mode === 'remove') {
    const combined = (current.slice(0, first) + current.slice(first + target.length))
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return combined;
  }
  if (!replacement) throw new ProjectError('invalid', '替换项目记忆时 newText 不能为空；若要删除请使用 remove 模式。');
  return current.slice(0, first) + replacement + current.slice(first + target.length);
}

export class MemoryService {
  private undoTokens = new Map<string, UndoRecord[]>();
  private listeners = new Set<(event: MemoryChangeEvent) => void>();

  constructor(
    private projects: ProjectService,
    private emit?: (event: MemoryChangeEvent) => void
  ) {}

  subscribe(listener: (event: MemoryChangeEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearProject(projectId: string) {
    this.undoTokens.delete(projectId);
  }

  get(projectId: string): MemoryState {
    const p = this.projects.context(projectId);
    return readState(p.db, projectId, p.memoryRescue.length > 0 || p.failures.has('memory'));
  }

  private clearMemoryFailure(projectId: string) {
    const p = this.projects.context(projectId);
    if (p.memoryRescue.length > 0) p.memoryRescue.length = 0;
    if (p.failures.delete('memory')) {
      p.info.saveError = [...p.failures.values()].at(-1) ?? null;
    }
  }

  discardFailure(projectId: string): MemoryState {
    this.clearMemoryFailure(projectId);
    const state = this.get(projectId);
    this.notify({
      projectId,
      version: state.version,
      revisionId: state.revisionId,
      actor: 'user',
      summary: '已放弃未保存的项目记忆变更'
    });
    return state;
  }

  private notify(event: MemoryChangeEvent) {
    try {
      this.emit?.(event);
    } catch {
      /* ignore listener errors */
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  private pushUndo(projectId: string, record: UndoRecord) {
    const list = this.undoTokens.get(projectId) ?? [];
    list.push(record);
    this.undoTokens.set(projectId, list.slice(-50));
  }

  private recordStorageFailure(projectId: string, payload: unknown, error: unknown): never {
    const p = this.projects.context(projectId);
    const message = `项目记忆保存失败：${error instanceof Error ? error.message : String(error)}`;
    p.memoryRescue.push({ timestamp: Date.now(), ...((payload && typeof payload === 'object') ? payload : { payload }) });
    p.failures.set('memory', message);
    p.info.saveError = message;
    throw new ProjectError('storage', message);
  }

  private commit(
    projectId: string,
    expectedVersion: number,
    nextContentRaw: string,
    meta: {
      actor: MemoryActor;
      summary: string;
      sourceKind: MemorySourceKind;
      sourceSessionId?: string | null;
      sourceSeq?: number | null;
      sourceRunId?: string | null;
      sourceExcerpt?: string;
      createUndo: boolean;
    }
  ): { state: MemoryState; undoToken?: string; unchanged: boolean } {
    const nextContent = MemoryContent.parse(nextContentRaw);
    const p = this.projects.context(projectId);
    let beforeContent = '';
    let newRevisionId = '';
    let newVersion = expectedVersion;
    let unchanged = false;

    try {
      transaction(p.db, () => {
        const current = readState(p.db, projectId);
        if (current.version !== expectedVersion) {
          throw new ProjectError('conflict', '项目记忆已有新版，请先查看当前版本。', expectedVersion, current);
        }
        beforeContent = current.content;
        if (current.content === nextContent) {
          unchanged = true;
          return;
        }
        newVersion = current.version + 1;
        newRevisionId = randomUUID();
        const now = Date.now();
        p.db
          .prepare(
            'INSERT INTO memory_revisions(id,project_id,version,content,parent_revision_id,actor,summary,source_kind,source_session_id,source_seq,source_run_id,source_excerpt,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
          )
          .run(
            newRevisionId,
            projectId,
            newVersion,
            nextContent,
            current.revisionId,
            meta.actor,
            meta.summary.slice(0, 500),
            meta.sourceKind,
            meta.sourceSessionId ?? null,
            meta.sourceSeq ?? null,
            meta.sourceRunId ?? null,
            (meta.sourceExcerpt ?? '').slice(0, 1000),
            now
          );
        const existingPointer = p.db.prepare('SELECT row_version FROM memory_state WHERE project_id=?').get(projectId);
        if (!existingPointer) {
          p.db
            .prepare('INSERT INTO memory_state(project_id,current_revision_id,row_version,updated_at) VALUES(?,?,?,?)')
            .run(projectId, newRevisionId, newVersion, now);
        } else {
          const updated = p.db
            .prepare('UPDATE memory_state SET current_revision_id=?,row_version=?,updated_at=? WHERE project_id=? AND row_version=?')
            .run(newRevisionId, newVersion, now, projectId, expectedVersion);
          if (updated.changes !== 1) {
            throw new ProjectError('conflict', '项目记忆已有新版，请先查看当前版本。', expectedVersion, readState(p.db, projectId));
          }
        }
      });
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      this.recordStorageFailure(
        projectId,
        {
          expectedVersion,
          content: nextContent,
          actor: meta.actor,
          summary: meta.summary,
          sourceKind: meta.sourceKind
        },
        error
      );
    }

    // Only explicit user-initiated memory commits resolve prior memory save failures; never clear unrelated failures.
    if (meta.actor === 'user' || meta.actor === 'undo') {
      this.clearMemoryFailure(projectId);
    }
    const state = readState(p.db, projectId, p.memoryRescue.length > 0 || p.failures.has('memory'));
    if (unchanged) return { state, unchanged: true };

    let undoToken: string | undefined;
    if (meta.createUndo) {
      undoToken = randomUUID();
      this.pushUndo(projectId, {
        token: undoToken,
        beforeContent,
        expectedVersionAfterCommit: state.version,
        committedRevisionId: newRevisionId
      });
    }

    this.notify({
      projectId,
      version: state.version,
      revisionId: state.revisionId,
      actor: meta.actor,
      summary: meta.summary,
      ...(undoToken ? { undoToken } : {})
    });
    return { state, undoToken, unchanged: false };
  }

  saveManual(projectId: string, expectedVersion: number, content: string, summary = '手动编辑项目记忆') {
    return this.commit(projectId, expectedVersion, content, {
      actor: 'user',
      summary,
      sourceKind: 'user_edit',
      createUndo: true
    });
  }

  recordExplicit(
    projectId: string,
    input: {
      expectedVersion: number;
      sessionId: string;
      seq: number;
      runId: string;
      content?: string;
      appendText?: string;
      summary?: string;
    }
  ) {
    const p = this.projects.context(projectId);
    const sessionRow = p.db.prepare('SELECT projectId FROM sessions WHERE id=? AND deleted=0').get(input.sessionId);
    if (!sessionRow || String(sessionRow.projectId) !== projectId) {
      throw new ProjectError('invalid', '来源会话不属于当前项目。');
    }
    const entryRow = p.db
      .prepare('SELECT runId,payload FROM session_entries WHERE sessionId=? AND seq=?')
      .get(input.sessionId, input.seq);
    if (!entryRow || String(entryRow.runId) !== input.runId) {
      throw new ProjectError('invalid', '找不到对应的来源消息。');
    }
    const parsed = JSON.parse(String(entryRow.payload)) as Entry;
    if (parsed.queued) throw new ProjectError('invalid', '尚未采用的补充消息不能作为已确认记忆来源。');
    const excerpt = messageText(parsed).slice(0, 1000);
    const current = readState(p.db, projectId);
    const nextContent =
      input.content !== undefined
        ? input.content
        : applyLocalPatch(current.content, 'append', undefined, input.appendText ?? excerpt);
    return this.commit(projectId, input.expectedVersion, nextContent, {
      actor: 'user',
      summary: input.summary ?? '用户显式记入项目记忆',
      sourceKind: 'ui_explicit',
      sourceSessionId: input.sessionId,
      sourceSeq: input.seq,
      sourceRunId: input.runId,
      sourceExcerpt: excerpt,
      createUndo: true
    });
  }

  applyAgentUpdate(projectId: string, authorizedSessionId: string, input: AgentMemoryUpdate) {
    const p = this.projects.context(projectId);
    if (input.source.sessionId !== authorizedSessionId) {
      throw new ProjectError('invalid', '项目记忆来源必须是当前会话中真实存在的用户消息。');
    }
    const sessionRow = p.db.prepare('SELECT projectId FROM sessions WHERE id=? AND deleted=0').get(input.source.sessionId);
    if (!sessionRow || String(sessionRow.projectId) !== projectId) {
      throw new ProjectError('invalid', '来源会话不属于当前项目。');
    }
    const entryRow = p.db
      .prepare('SELECT runId,payload FROM session_entries WHERE sessionId=? AND seq=?')
      .get(input.source.sessionId, input.source.seq);
    if (!entryRow || String(entryRow.runId) !== input.source.runId) {
      throw new ProjectError('invalid', '找不到对应的真实用户消息来源，拒绝写入项目记忆。');
    }
    const parsed = JSON.parse(String(entryRow.payload)) as Entry;
    if (parsed.queued) {
      throw new ProjectError('invalid', '未在步边界取用的补充消息不能作为项目记忆授权来源。');
    }
    if (parsed.imageObservation || parsed.message.role !== 'user') {
      throw new ProjectError('invalid', '只有真实用户消息（含已取用的补充）可以授权 Agent 写入项目记忆，助手或工具消息不可冒充来源。');
    }
    const excerpt = messageText(parsed);
    if (!excerpt) {
      throw new ProjectError('invalid', '来源用户消息缺少可核对正文。');
    }
    const current = readState(p.db, projectId);
    if (current.version !== input.expectedVersion) {
      throw new ProjectError('conflict', '项目记忆已有新版，请重新读取后再更新。', input.expectedVersion, current);
    }
    const nextContent = applyLocalPatch(current.content, input.mode, input.targetText, input.newText);
    return this.commit(projectId, input.expectedVersion, nextContent, {
      actor: 'agent',
      summary: input.summary.trim() || '更新项目记忆',
      sourceKind: 'user_message',
      sourceSessionId: input.source.sessionId,
      sourceSeq: input.source.seq,
      sourceRunId: input.source.runId,
      sourceExcerpt: excerpt,
      createUndo: true
    });
  }

  undo(projectId: string, token: string) {
    const list = this.undoTokens.get(projectId) ?? [];
    const index = list.findIndex((item) => item.token === token);
    if (index === -1) {
      throw new ProjectError('invalid', '该记忆撤销令牌已失效、已使用或应用已重启，请直接编辑项目记忆。');
    }
    const record = list[index];
    const current = this.get(projectId);
    if (current.version !== record.expectedVersionAfterCommit || current.revisionId !== record.committedRevisionId) {
      throw new ProjectError(
        'conflict',
        '项目记忆在此之后已有新修改，不能越过后续变更直接撤销，请查看当前版本。',
        record.expectedVersionAfterCommit,
        current
      );
    }
    const committed = this.commit(projectId, current.version, record.beforeContent, {
      actor: 'undo',
      summary: `撤销项目记忆 v${record.expectedVersionAfterCommit}`,
      sourceKind: 'undo',
      createUndo: false
    });
    list.splice(index, 1);
    return committed;
  }

  request(raw: MemoryRequest): MemoryResult {
    try {
      const r = MemoryRequest.parse(raw);
      if (r.type === 'get') return { ok: true, value: { state: this.get(r.projectId) } };
      if (r.type === 'history' || r.type === 'revision') {
        const {db} = this.projects.context(r.projectId);
        if (r.type === 'history') {
          const pointer = db.prepare('SELECT current_revision_id FROM memory_state WHERE project_id=?').get(r.projectId);
          const revisions = db.prepare(`SELECT id,version,parent_revision_id,actor,summary,source_kind,
            source_session_id,source_seq,source_run_id,source_excerpt,created_at FROM memory_revisions
            WHERE project_id=? ORDER BY version DESC`).all(r.projectId).map(parseRevisionRow);
          return {ok:true,value:{history:{currentId:pointer?.current_revision_id ? String(pointer.current_revision_id) : null,revisions}}};
        }
        const row = db.prepare('SELECT * FROM memory_revisions WHERE id=? AND project_id=?').get(r.revisionId,r.projectId);
        if (!row) throw new ProjectError('invalid','该项目没有此记忆修订。');
        const info = parseRevisionRow(row);
        const sourceAvailable = !!(info.sourceSessionId && info.sourceSeq &&
          db.prepare(`SELECT 1 FROM session_entries e JOIN sessions s ON s.id=e.sessionId
            WHERE s.projectId=? AND s.deleted=0 AND e.sessionId=? AND e.seq=? AND e.runId=?`)
            .get(r.projectId,info.sourceSessionId,info.sourceSeq,info.sourceRunId));
        return {ok:true,value:{revision:{info,content:String(row.content),sourceAvailable}}};
      }
      if (r.type === 'save') {
        const res = this.saveManual(r.projectId, r.expectedVersion, r.content, r.summary);
        return { ok: true, value: res };
      }
      if (r.type === 'recordExplicit') {
        const res = this.recordExplicit(r.projectId, r);
        return { ok: true, value: res };
      }
      if (r.type === 'undo') {
        const res = this.undo(r.projectId, r.token);
        return { ok: true, value: res };
      }
      return { ok: true, value: { state: this.discardFailure(r.projectId) } };
    } catch (error) {
      if (error instanceof ProjectError) {
        const code =
          error.code === 'conflict' || error.code === 'closed' || error.code === 'storage' ? error.code : 'invalid';
        return {
          ok: false,
          error: {
            code,
            message: error.message,
            ...(error.baseline !== undefined ? { baseline: error.baseline } : {}),
            ...(error.current ? { current: error.current as MemoryState } : {})
          }
        };
      }
      return {
        ok: false,
        error: { code: 'invalid', message: error instanceof Error ? error.message : '项目记忆请求无效。' }
      };
    }
  }
}
