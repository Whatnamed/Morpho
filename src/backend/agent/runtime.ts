import { randomUUID } from 'node:crypto';
import { Agent, type StreamFn } from '@earendil-works/pi-agent-core';
import { createInitialSystemMessage, toToolDeclaration, type Message, type UserMessage } from '@earendil-works/pi-ai';
import {
  SessionRequest,
  RunInfo,
  type ChatDraft,
  type RunStatus,
  type SessionEvent,
  type SessionResult,
  type SessionInfo
} from '../../shared/sessions';
import type { UsageReport } from '../../shared/model-config';
import { ModelError } from '../config/model-config';
import type { ModelService } from '../models/service';
import { convertToLlm, transcriptAssistant, redactDeltas, type ModelConnection } from '../models/adapter';
import type { ProjectService } from '../projects/service';
import type { AssetService } from '../assets/service';
import { ProjectError, transaction } from '../storage/database';
import {
  append,
  checkpoint,
  createSession,
  entries,
  entryView,
  finish,
  selectSession,
  sessionInfo,
  type Entry
} from './store';
import { estimate, freezeInputs, materialize, projectFacts, systemPrompt, type Project } from './context';
import { workspaceTools, type RuntimeTool, type ToolHost } from './tools';
import { compact, inputBudget } from './compaction';

const emptyDraft: ChatDraft = { text: '', refs: [] };
const saveWarning = '会话保存失败。请重试本地保存或导出抢救副本。';
type Job = {
  project: Project;
  sessionId: string;
  id: string;
  controller: AbortController;
  done: Promise<void>;
  release: () => void;
  status: RunStatus;
  reason: string | null;
  steers: WeakMap<UserMessage, string>;
  agent?: Agent;
  batch?: boolean;
  live: { runId: string; version: number; text: string; reasoning: string; tool: string };
};
type Options = {
  streamFn?: StreamFn;
  tools?: (host: ToolHost) => RuntimeTool[];
  maxSteps?: number;
  timeoutMs?: number;
};
function failure(error: unknown) {
  return error instanceof ModelError || error instanceof ProjectError
    ? error
    : new ModelError('internal', '运行未完成，请检查项目状态。');
}
export class AgentRuntime {
  private jobs = new Map<string, Job>();
  private closing = new Set<string>();
  private retries = new Map<Project, Map<string, Array<() => void>>>();
  constructor(
    private projects: ProjectService,
    private assets: AssetService,
    private models: ModelService,
    private emit: (event: SessionEvent) => void,
    private options: Options = {}
  ) {}
  private event(j: Job, type: Exclude<SessionEvent['type'], 'warning'> = 'changed', value?: string) {
    this.emit({
      version: ++j.live.version,
      projectId: j.project.info.id,
      sessionId: j.sessionId,
      runId: j.id,
      type,
      value
    });
  }
  private stop(j: Job, status: RunStatus, reason: string) {
    if (j.status === 'running' || (status === 'failed' && reason === saveWarning)) {
      j.status = status;
      j.reason = reason;
    }
    // During a batch beforeToolCall supplies paired blocked results; abort the model transport separately.
    j.controller.abort();
    if (!j.batch) j.agent?.abort();
  }
  private guard(j: Job) {
    if (
      this.jobs.get(j.project.info.id + '/' + j.sessionId) !== j ||
      this.projects.context(j.project.info.id) !== j.project ||
      this.closing.has(j.project.info.id) ||
      j.status !== 'running'
    )
      throw new ModelError('stopped', j.reason ?? '项目正在关闭。');
    if (j.project.info.saveError) throw new ProjectError('storage', saveWarning);
  }
  private reserve(p: Project, sessionId: string): Job {
    const key = p.info.id + '/' + sessionId;
    if (this.jobs.has(key)) throw new ModelError('busy', '会话正在运行或压缩。');
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
        release = resolve;
      }),
      id = randomUUID();
    const j: Job = {
      project: p,
      sessionId,
      id,
      status: 'running',
      reason: null,
      steers: new WeakMap(),
      controller: new AbortController(),
      done,
      release: () => {
        this.jobs.delete(key);
        release();
      },
      live: { runId: id, version: 0, text: '', reasoning: '', tool: '' }
    };
    this.jobs.set(key, j);
    return j;
  }
  private unsaved(p: Project, id: string, data: unknown, retry?: () => void) {
    const pending = p.sessionRescue.get(id) ?? [];
    if (!pending.length) this.emit({ type: 'warning', projectId: p.info.id, sessionId: id, value: saveWarning });
    pending.push(data);
    p.sessionRescue.set(id, pending);
    p.failures.set('session:' + id, saveWarning);
    p.info.saveError = saveWarning;
    const bySession = this.retries.get(p) ?? new Map<string, Array<() => void>>();
    const writes = bySession.get(id) ?? [];
    if (retry) writes.push(retry);
    bySession.set(id, writes);
    this.retries.set(p, bySession);
  }
  private save(j: Job, data: unknown, write: () => void) {
    if (!j.project.sessionRescue.has(j.sessionId)) {
      try {
        write();
        return;
      } catch {
        /* retain the unfinished local write for rescue */
      }
    }
    this.unsaved(j.project, j.sessionId, data, write);
    this.stop(j, 'failed', saveWarning);
  }
  private compact(j: Job, s: SessionInfo, automatic = false) {
    return compact(
      j.project,
      s,
      this.models,
      j.controller.signal,
      () => this.guard(j),
      (data, write) => {
        this.save(j, { checkpoint: data }, write);
        this.guard(j);
      },
      automatic
    );
  }
  private view(p: Project, id: string): SessionResult {
    const history = entries(p.db, id),
      ck = checkpoint(p.db, id);
    const effective = history.filter((e) => !e.queued && e.seq > (ck?.through ?? 0));
    const consumed = new Set(history.flatMap((e) => (e.steerId && !e.queued ? [e.steerId] : [])));
    const liveJob = this.jobs.get(p.info.id + '/' + id);
    return {
      kind: 'session',
      view: {
        session: sessionInfo(p.db, id),
        entries: history.filter((e) => !e.queued || !consumed.has(e.steerId!)).map(entryView),
        runs: p.db
          .prepare('SELECT * FROM runs WHERE sessionId=? ORDER BY rowid')
          .all(id)
          .map((row) => {
            const run = RunInfo.parse(row);
            if (run.status === 'running' && !liveJob && p.sessionRescue.has(id))
              return { ...run, status: 'failed' as const, reason: saveWarning };
            return run;
          }),
        estimate:
          estimate(effective.map((e) => e.message)) +
          effective.reduce(
            (total, e) =>
              total + (e.pixels?.length ?? 0) * 1600 + Math.ceil(Buffer.byteLength(JSON.stringify(e.inputs ?? [])) / 2),
            0
          ) +
          Math.ceil((ck?.summary.length ?? 0) / 2),
        checkpoint: ck?.through ?? null,
        saveError: p.info.saveError,
        live: liveJob?.agent ? liveJob.live : null
      }
    };
  }
  async request(raw: SessionRequest): Promise<SessionResult> {
    try {
      const r = SessionRequest.parse(raw),
        p = this.projects.context(r.projectId),
        db = p.db;
      if (this.closing.has(r.projectId)) throw new ModelError('closed', '项目正在关闭。');
      if (r.type === 'activity')
        return { kind: 'activity', count: [...this.jobs.values()].filter((j) => j.project === p).length };
      if (r.type === 'create' || r.type === 'list') {
        if (r.type === 'create' || !db.prepare('SELECT id FROM sessions LIMIT 1').get()) createSession(db, p.info.id);
        return {
          kind: 'sessions',
          selected: String(db.prepare('SELECT id FROM sessions WHERE selected=1').get()!.id),
          items: db
            .prepare('SELECT id,name FROM sessions ORDER BY updated DESC,rowid DESC')
            .all()
            .map((row) => ({ id: String(row.id), name: String(row.name) }))
        };
      }
      const s = sessionInfo(db, r.sessionId),
        job = this.jobs.get(p.info.id + '/' + s.id);
      if (r.type === 'get') return this.view(p, s.id);
      if (r.type === 'select') {
        transaction(db, () => selectSession(db, s.id));
        return this.view(p, s.id);
      }
      if (r.type === 'retrySave') {
        if (job) throw new ModelError('busy', '请等待当前运行结束。');
        const writes = this.retries.get(p)?.get(s.id);
        if (writes) {
          while (writes.length) {
            writes[0]();
            writes.shift();
          }
          this.retries.get(p)?.delete(s.id);
          p.sessionRescue.delete(s.id);
          p.failures.delete('session:' + s.id);
          p.info.saveError = [...p.failures.values()].at(-1) ?? null;
          this.emit({ type: 'warning', projectId: p.info.id, sessionId: s.id, value: p.info.saveError ?? '' });
        }
        return this.view(p, s.id);
      }
      if (r.type === 'draft' || r.type === 'settings') {
        const write = () => {
          if (r.type === 'draft')
            db.prepare('UPDATE sessions SET draft=? WHERE id=?').run(JSON.stringify(r.draft), s.id);
          else db.prepare('UPDATE sessions SET modelId=?,thinking=? WHERE id=?').run(r.modelId, r.thinking, s.id);
        };
        try {
          if (p.sessionRescue.has(s.id)) throw new Error();
          write();
        } catch {
          this.unsaved(p, s.id, r, write);
          if (job) this.stop(job, 'failed', saveWarning);
          throw new ProjectError('storage', saveWarning);
        }
        return { kind: 'saved' };
      }
      if (r.type === 'send') return await this.start(p, s, r.draft);
      if (r.type === 'compact') {
        const j = this.reserve(p, s.id);
        try {
          await this.compact(j, s);
        } finally {
          j.release();
        }
        return this.view(p, s.id);
      }
      if (!('runId' in r) || !job?.agent || job.id !== r.runId) throw new ModelError('inactive', '该运行已结束。');
      if (r.type === 'stop') {
        this.stop(job, 'stopped', '用户已停止。');
        return { kind: 'saved' };
      }
      this.guard(job);
      const message: UserMessage = { role: 'user', timestamp: Date.now(), content: r.text };
      const steerId = randomUUID();
      job.steers.set(message, steerId);
      this.save(job, { queued: message, steerId }, () =>
        transaction(db, () => {
          append(db, s.id, job.id, { message, queued: true, steerId });
          db.prepare('UPDATE sessions SET draft=? WHERE id=?').run(JSON.stringify(emptyDraft), s.id);
        })
      );
      this.guard(job);
      job.agent.steer(message);
      this.event(job);
      return { kind: 'saved' };
    } catch (error) {
      const e = failure(error);
      return { kind: 'sessionError', code: e.code, message: e.message };
    }
  }
  async prepareShutdown() {
    const list = await this.projects.request({ type: 'list' });
    if (!list.ok) return list;
    const opened = list.value.opened ?? [];
    try {
      for (const { id } of opened) this.closing.add(id);
      const jobs = [...this.jobs.values()];
      for (const job of jobs) this.stop(job, 'stopped', '应用退出，已停止。');
      await Promise.all(jobs.map((j) => j.done));
      for (const { id } of opened) {
        const project = this.projects.context(id);
        if (project.sessionRescue.size) throw new ProjectError('storage', saveWarning);
        if (project.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)
          throw new ProjectError('storage', '项目仍有读取者，请稍后重试退出。');
      }
      return { ok: true as const, value: {} };
    } catch (error) {
      for (const { id } of opened) this.closing.delete(id);
      return { ok: false as const, error: { code: 'storage' as const, message: failure(error).message } };
    }
  }
  async close(projectId: string) {
    this.closing.add(projectId);
    try {
      const jobs = [...this.jobs.values()].filter((j) => j.project.info.id === projectId);
      for (const job of jobs) this.stop(job, 'stopped', '关闭项目，已停止。');
      await Promise.all(jobs.map((j) => j.done));
      const p = this.projects.context(projectId);
      if (p.sessionRescue.size) throw new ProjectError('storage', saveWarning);
      const result = await this.projects.request({ type: 'close', projectId });
      if (result.ok) {
        this.retries.delete(p);
        await this.assets.releaseProject(projectId);
      }
      return result;
    } catch (error) {
      const e = failure(error);
      return { ok: false as const, error: { code: 'storage' as const, message: e.message } };
    } finally {
      this.closing.delete(projectId);
    }
  }
  private async start(p: Project, s: SessionInfo, draft: ChatDraft): Promise<SessionResult> {
    if (!draft.text.trim() && !draft.refs.length) throw new ModelError('invalid', '请输入消息或带入对象。');
    const j = this.reserve(p, s.id);
    try {
      this.guard(j);
      const connection = await this.models.connection(s.modelId);
      this.validateThinking(s, connection);
      const frozen = await freezeInputs(p, this.assets, draft.refs, connection.profile.supportsVision, () =>
        this.guard(j)
      );
      const input: Entry = { message: { role: 'user', timestamp: Date.now(), content: draft.text }, ...frozen };
      const prompt = await materialize(this.assets, p.info.id, input);
      const agent = await this.agent(j, input, connection, prompt);
      this.guard(j);
      try {
        transaction(p.db, () => {
          p.db
            .prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,?,'running')")
            .run(j.id, s.id, Date.now());
          append(p.db, s.id, j.id, input);
          p.db
            .prepare(
              "UPDATE sessions SET updated=?,name=CASE WHEN name='新会话' THEN ? ELSE name END,draft=? WHERE id=?"
            )
            .run(
              Date.now(),
              (draft.text.trim() || frozen.inputs[0]?.title || '会话').slice(0, 40),
              JSON.stringify(emptyDraft),
              s.id
            );
        });
      } catch {
        this.unsaved(p, s.id, { status: '未受理', draft }, () => {
          p.db.prepare('UPDATE sessions SET draft=? WHERE id=?').run(JSON.stringify(draft), s.id);
        });
        throw new ProjectError('storage', saveWarning);
      }
      j.agent = agent;
      void agent
        .prompt(prompt)
        .catch(() => this.stop(j, 'failed', '执行中断。'))
        .finally(() => {
          const status = j.status === 'running' ? 'completed' : j.status;
          const reason = j.reason;
          this.save(j, { status, reason }, () =>
            finish(p.db, s.id, j.id, j.status === 'failed' ? 'failed' : status, j.reason ?? reason)
          );
          j.release();
          this.event(j);
        });
      this.event(j);
      return { kind: 'accepted', runId: j.id };
    } catch (error) {
      j.release();
      throw error;
    }
  }
  private validateThinking(s: SessionInfo, c: ModelConnection) {
    if (s.thinking && !c.profile.thinkingLevels.includes(s.thinking))
      throw new ModelError('thinking', '请选择此模型支持的思考档位。');
  }
  private async agent(
    j: Job,
    input: Entry,
    first: ModelConnection,
    prompt: Message
  ) {
    const p = j.project,
      guard = () => this.guard(j);
    const historical = new WeakMap<Message, { entry: Entry; replay?: Message }>();
    const history = async () => {
      const ck = checkpoint(p.db, j.sessionId), messages: Message[] = [];
      if (ck) messages.push({ role: 'user', timestamp: 0, content: '前段会话摘要：' + ck.summary });
      for (const entry of entries(p.db, j.sessionId, ck?.through)) {
        if (entry.queued) continue;
        const pastPixels = entry.runId !== j.id && Boolean(entry.pixels?.length);
        const message = await materialize(this.assets, p.info.id, entry, !pastPixels);
        if (pastPixels) historical.set(message, { entry });
        messages.push(message);
      }
      return messages;
    };
    const host: ToolHost = {
      project: p,
      assets: this.assets,
      inputs: input.inputs ?? [],
      vision: () => connection.profile.supportsVision,
      guard,
      observations: new Map(),
      storage: (_error, data) => {
        this.unsaved(p, j.sessionId, data);
        this.stop(j, 'failed', saveWarning);
      }
    };
    const tools = (this.options.tools ?? workspaceTools)(host);
    const suffix = (): UserMessage => ({
      role: 'user',
      timestamp: input.message.timestamp,
      content:
        '当前工作台（最多 20 项）' +
        JSON.stringify(projectFacts(p)) +
        '\n本轮冻结引用：' +
        JSON.stringify(input.inputs ?? [])
    });
    const prefix = createInitialSystemMessage(systemPrompt, tools.map(toToolDeclaration))!;
    const estimateInput = (messages: Message[], c: ModelConnection) =>
      estimate(messages) + (c.profile.supportsVision
        ? messages.reduce((sum, m) => sum + (historical.get(m)?.entry.pixels?.length ?? 0) * 1600, 0)
        : 0);
    const checkBudget = (messages: Message[], c: ModelConnection) => {
      if (estimateInput(messages, c) > inputBudget(c.profile))
        throw new ModelError('context', '输入超出模型预算，请压缩历史、减少引用或切换模型。');
    };
    let prior = await history();
    const autoCompact = async (messages: Message[], session: SessionInfo, c: ModelConnection) => {
      if (estimateInput(messages, c) <= inputBudget(c.profile) * 0.72) return false;
      return this.compact(j, session, true);
    };
    const session = sessionInfo(p.db, j.sessionId);
    checkBudget([prefix, prompt, suffix()], first);
    convertToLlm(first.profile, { messages: [prompt] });
    if (await autoCompact([prefix, ...prior, prompt, suffix()], session, first)) prior = await history();
    checkBudget([prefix, ...prior, prompt, suffix()], first);
    let steps = 0,
      toolCount = 0,
      connection = first,
      usage: UsageReport | null = null;
    const emitDelta = (type: 'text' | 'reasoning', chunk: string) => {
      j.live[type] += chunk;
      this.event(j, type, chunk);
    };
    let delta = redactDeltas(first.key, emitDelta);
    let thinking = sessionInfo(p.db, j.sessionId).thinking;
    const agent = new Agent({
      initialState: { systemPrompt, tools, messages: prior, model: this.models.adapter.model(first) },
      toolExecution: 'sequential',
      sessionId: j.sessionId,
      prepareRequest: async ({ context }) => {
        try {
          j.batch = false;
          guard();
          if (++steps > (this.options.maxSteps ?? 12)) throw new ModelError('budget', '已达到单轮模型请求上限。');
          const session = sessionInfo(p.db, j.sessionId);
          connection = steps === 1 ? first : await this.models.connection(session.modelId);
          guard();
          this.validateThinking(session, connection);
          thinking = session.thinking;
          usage = null;
          delta = redactDeltas(connection.key, emitDelta);
          const compacted = steps > 1 && (await autoCompact([...context.messages, suffix()], session, connection));
          const messages = compacted ? [prefix, ...(await history())] : context.messages;
          guard();
          return {
            context: { ...context, messages },
            model: this.models.adapter.model(connection),
            thinkingLevel: thinking ?? 'off'
          };
        } catch (error) {
          const e = failure(error);
          this.stop(j, 'failed', e.code + ' · ' + e.message);
          throw e;
        }
      },
      transformContext: async (messages) => [...messages, suffix()],
      convertToLlm: async (messages) => {
        try {
          const projected: Message[] = [];
          for (const message of messages) {
            const past = connection.profile.supportsVision ? historical.get(message) : undefined;
            if (past) past.replay ??= await materialize(this.assets, p.info.id, past.entry);
            projected.push(past?.replay ?? message);
          }
          return convertToLlm(connection.profile, { messages: projected }).messages;
        } catch (error) {
          const e = failure(error);
          this.stop(j, 'failed', e.code + ' · ' + e.message);
          throw e;
        }
      },
      streamFn: async (model, context, options) => {
        guard();
        try {
          checkBudget(context.messages, connection);
        } catch (error) {
          this.stop(j, 'failed', failure(error).message);
          throw error;
        }
        const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 60000),
          signal = AbortSignal.any([j.controller.signal, timeout]);
        if (this.options.streamFn) return this.options.streamFn(model, context, { ...options, signal });
        return this.models.adapter.stream(
          connection,
          context,
          { signal, thinking: thinking ?? undefined, maxTokens: 4096, sessionId: j.sessionId },
          (value) => {
            usage = value;
          },
          (error) => {
            if (j.status === 'running')
              this.stop(j, 'failed', timeout.aborted ? 'timeout · 请求超时。' : error.code + ' · ' + error.message);
          }
        );
      },
      beforeToolCall: async ({ toolCall }) => {
        if (++toolCount > 48 && j.status === 'running') this.stop(j, 'failed', '达到工具调用预算。');
        if (j.status === 'running' && tools.find((t) => t.name === toolCall.name)?.tier === 2)
          this.stop(j, 'awaiting_approval', '等待用户确认，未提交。');
        if (j.status !== 'running') return { block: true, reason: '未执行。' + j.reason };
        guard();
        if (tools.find((t) => t.name === toolCall.name)?.tier === 1)
          return { block: true, reason: '当前未启用记忆写入。' };
        return undefined;
      },
      finishTurn: async ({ message }) => {
        if (p.info.saveError && j.status === 'running') this.stop(j, 'failed', saveWarning);
        if (message.stopReason === 'length' && j.status === 'running')
          this.stop(j, 'failed', 'length · 已达到模型输出 Token 上限，回复未完整生成。');
        return j.status !== 'running' ? { action: 'end' } : undefined;
      }
    });
    let initial = true;
    agent.subscribe((event) => {
      if (event.type === 'tool_execution_start') {
        j.live.tool = event.toolName;
        this.event(j, 'tool', event.toolName);
        return;
      }
      if (event.type === 'message_update') {
        const update = event.assistantMessageEvent;
        if (update.type === 'text_delta') delta('text', update.delta);
        if (update.type === 'thinking_delta') delta('reasoning', update.delta);
        return;
      }
      if (event.type !== 'message_end' || event.message.role === 'system') return;
      const message = event.message;
      if (message.role === 'user' && initial) {
        initial = false;
        return;
      }
      let entry: Entry;
      if (message.role === 'assistant') {
        j.batch = message.content.some((part) => part.type === 'toolCall');
        const cleaned = transcriptAssistant(message, connection.key);
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          if (j.status === 'running') this.stop(j, 'failed', '模型请求未完成。');
          if (!cleaned.content.length && j.live.text) cleaned.content.push({ type: 'text', text: j.live.text });
        }
        if (
          JSON.stringify(message.content).includes(connection.key) &&
          message.content.some((c) => c.type === 'toolCall')
        )
          this.stop(j, 'failed', '服务响应含敏感信息，工具未执行。');
        entry = { message: cleaned, usage, profileId: connection.profile.id };
        j.live.text = '';
        j.live.reasoning = '';
      } else if (message.role === 'toolResult') {
        entry = {
          message: { ...message, content: message.content.filter((c) => c.type === 'text') },
          pixels: host.observations.get(message.toolCallId)
        };
        j.live.tool = '';
      } else entry = { message, steerId: j.steers.get(message) };
      this.save(j, entry, () => append(p.db, j.sessionId, j.id, entry));
      this.event(j);
    });
    return agent;
  }
}
