import { operation, settledResults } from '../images/store';
import { randomUUID } from 'node:crypto';
import { Agent, type AgentOptions, type StreamFn } from '@earendil-works/pi-agent-core';
import { createInitialSystemMessage, normalizeContext, toToolDeclaration, type Message, type UserMessage } from '@earendil-works/pi-ai';
import {
  SessionRequest,
  RunInfo,
  type ChatDraft,
  type RunStatus,
  type SessionEvent,
  type SessionResult,
  type SessionInfo
} from '../../shared/sessions';
import type { CanvasPoint, CommandDiscards, MemoryProvenance, WorkspaceCommand } from '../../shared/projects';
import type { UsageReport } from '../../shared/model-config';
import { ModelError } from '../config/model-config';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { SkillService } from '../skills/service';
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
  readDelivery,
  recordDelivery,
  selectSession,
  sessionInfo,
  type Entry
} from './store';
import {
  buildDynamicTail,
  buildSystemPrompt,
  collectAuthorizedUserSources,
  estimate,
  foldStaleToolResult,
  freezeInputs,
  imageBytesOf,
  materialize,
  MAX_EXPLICIT_IMAGES,
  MAX_SINGLE_IMAGE_BYTES,
  MAX_STEP_IMAGE_BYTES,
  type Project
} from './context';
import { workspaceTools, type RuntimeTool, type ToolHost } from './tools';
import { compact, inputBudget } from './compaction';
import type { DebugTrace } from '../models/debug-traces';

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
  trace?: DebugTrace;
  live: {
    runId: string;
    version: number;
    text: string;
    reasoning: string;
    tool: string;
    readingObjectIds?: string[];
    readingLabel?: string;
  };
};
type Options = {
  images?:import('../images/service').ImageService;
  streamFn?: StreamFn;
  tools?: (host: ToolHost) => RuntimeTool[];
  maxSteps?: number;
  timeoutMs?: number;
  maxStepImageBytes?: number;
  preferences?: AppPreferencesService;
  memory?: MemoryService;
  skills?: SkillService;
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
  readonly preferences: AppPreferencesService;
  readonly memory: MemoryService;
  readonly skills: SkillService;

  constructor(
    private projects: ProjectService,
    private assets: AssetService,
    private models: ModelService,
    private emit: (event: SessionEvent) => void,
    private options: Options = {}
  ) {
    if(options.images) options.images.onSettled=async (p,op)=>{
      if(op.plan.review && op.sessionId) await this.reviewImages(p,op,op.sessionId,false);
    };
    this.preferences = options.preferences ?? new AppPreferencesService(projects.dataDirectory, projects);
    this.memory = options.memory ?? new MemoryService(projects);
    this.skills = options.skills ?? new SkillService(projects.dataDirectory, projects, this.preferences);
  }
  private async reviewImages(p:Project,op:ReturnType<typeof operation>,sessionId:string,manual:boolean):Promise<SessionResult> {
    if(op.sessionId!==sessionId || p.background || this.closing.has(p.info.id))throw new ModelError('inactive','请打开原项目与会话。');
    const results=settledResults(p.db,op.id);
    const eligible=()=>{
      const s=sessionInfo(p.db,sessionId);
      if(s.draft.text || s.draft.refs.length || s.draft.skills?.length)return false;
      const observed=p.db.prepare('SELECT observed FROM image_operations WHERE id=?').get(op.id)?.observed;
      if(manual)return observed!==1;
      const latest=p.db.prepare('SELECT id,status FROM runs WHERE sessionId=? ORDER BY rowid DESC LIMIT 1').get(sessionId);
      return observed===0 && latest?.id===op.runId && latest.status==='awaiting_approval';
    };
    if(!results || !eligible() || this.jobs.has(p.info.id+'/'+sessionId)){
      if(manual)throw new ModelError('inactive','请等待结果保存并完成当前会话中的工作。');
      return {kind:'saved'};
    }
    const started=await this.start(p,sessionInfo(p.db,sessionId),{refs:[],text:'图像任务结果观察（系统）：'+JSON.stringify(results)}, undefined, {id:op.id,eligible});
    if(op.runId)this.options.images?.planReady(p,op.runId);
    return started;
  }
  private event(j: Job, type: 'changed' | 'text' | 'reasoning' | 'tool' = 'changed', value?: string) {
    this.emit({
      version: ++j.live.version,
      projectId: j.project.info.id,
      sessionId: j.sessionId,
      runId: j.id,
      type,
      value
    });
  }
  private emitReading(j: Job, objectIds: string[], label: string) {
    j.live.readingObjectIds = objectIds.length ? objectIds : undefined;
    j.live.readingLabel = label || undefined;
    this.emit({
      version: ++j.live.version,
      projectId: j.project.info.id,
      sessionId: j.sessionId,
      runId: j.id,
      type: 'reading',
      objectIds,
      value: label
    });
  }
  private emitMemory(j: Job, versionNumber: number, summary: string, undoToken?: string) {
    this.emit({
      version: ++j.live.version,
      projectId: j.project.info.id,
      sessionId: j.sessionId,
      runId: j.id,
      type: 'memory',
      versionNumber,
      value: summary,
      ...(undoToken ? { undoToken } : {})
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
      automatic,
      j.id
    );
  }
  private view(p: Project, id: string): SessionResult {
    const history = entries(p.db, id),
      ck = checkpoint(p.db, id);
    const effective = history.filter((e) => !e.queued && e.seq > (ck?.through ?? 0));
    const consumed = new Set(history.flatMap((e) => (e.steerId && !e.queued ? [e.steerId] : [])));
    const liveJob = this.jobs.get(p.info.id + '/' + id);
    const deliveries = new Map<string, ReturnType<typeof readDelivery>>();
    const runs = p.db
      .prepare('SELECT * FROM runs WHERE sessionId=? ORDER BY rowid')
      .all(id)
      .map((row) => {
        const base = RunInfo.parse(row);
        const delivery = readDelivery(p.db, base.id);
        deliveries.set(base.id, delivery);
        const enriched = {
          ...base,
          ...(delivery
            ? {
                deliveredThroughSeq: delivery.deliveredThroughSeq,
                memoryVersion: delivery.memoryVersion,
                memoryRevisionId: delivery.memoryRevisionId,
                memoryCoverage: delivery.memoryCoverage
              }
            : {})
        };
        if (enriched.status === 'running' && !liveJob && p.sessionRescue.has(id))
          return { ...enriched, status: 'failed' as const, reason: saveWarning };
        return enriched;
      });
    const mem = this.memory.get(p.info.id);
    const globalInst = this.preferences.getGlobalInstructions();
    const projInst = this.preferences.getProjectInstructions(p.info.id).instructions;
    return {
      kind: 'session',
      view: {
        session: sessionInfo(p.db, id),
        entries: history
          .filter((e) => !e.queued || !consumed.has(e.steerId!))
          .map((e) => entryView(e, deliveries.get(e.runId)?.deliveredThroughSeq ?? 0)),
        runs,
        estimate:
          estimate(effective.map((e) => e.message)) +
          effective.reduce(
            (total, e) =>
              total +
              (e.pixels?.length ?? 0) * 1600 +
              Math.ceil(Buffer.byteLength(JSON.stringify(e.inputs ?? [])) / 2) +
              Math.ceil(Buffer.byteLength(JSON.stringify(e.skills ?? [])) / 2),
            0
          ) +
          Math.ceil((ck?.summary.length ?? 0) / 2) +
          Math.ceil(Buffer.byteLength(mem.content + globalInst + projInst) / 2),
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
      if(r.type==='reviewImages')return await this.reviewImages(p,operation(db,p.info.id,r.operationId),s.id,true);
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
      if (r.type === 'send') return await this.start(p, s, r.draft, r.workPoint);
      if (r.type === 'compact') {
        const j = this.reserve(p, s.id);
        try {
          await this.compact(j, s);
        } finally {
          j.release();
        }
        return this.view(p, s.id);
      }
      if(r.type==='stop' && db.prepare("SELECT id FROM runs WHERE sessionId=? AND id=? AND status='awaiting_approval'").get(s.id,r.runId)){
        db.prepare('UPDATE image_operations SET observed=-1 WHERE runId=? AND observed=0').run(r.runId);
        this.options.images?.planReady(p,r.runId);
        return {kind:'saved'};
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
  checkClose(p: Project, discard?: WorkspaceCommand[]) {
    if (p.sessionRescue.size || p.memoryRescue.length) {
      throw new ProjectError('storage', `项目「${p.info.name}」的会话或记忆尚未保存。请打开该项目重试本地保存或导出抢救副本。`);
    }
    this.projects.checkFailedCommands(p, discard);
    this.projects.checkpoint(p);
  }
  async prepareShutdown(discard: CommandDiscards = []) {
    const opened = this.projects.connections();
    try {
      for (const { info: { id } } of opened) this.closing.add(id);
      for (const p of opened) {
        this.projects.context(p.info.id);
        this.checkClose(p, discard.find(item => item.projectId === p.info.id)?.commands);
      }
      const jobs = [...this.jobs.values()];
      for (const job of jobs) this.stop(job, 'stopped', '应用退出，已停止。');
      await Promise.all(jobs.map((j) => j.done));
      for (const p of opened) {
        this.checkClose(p, discard.find(item => item.projectId === p.info.id)?.commands);
      }
      return { ok: true as const, value: {} };
    } catch (error) {
      for (const p of opened) this.closing.delete(p.info.id);
      return { ok: false as const, error: { code: 'storage' as const, message: failure(error).message } };
    }
  }
  async close(projectId: string, discard?: WorkspaceCommand[]) {
    this.closing.add(projectId);
    try {
      const p = this.projects.context(projectId);
      this.checkClose(p, discard);
      const jobs = [...this.jobs.values()].filter((j) => j.project.info.id === projectId);
      for (const job of jobs) this.stop(job, 'stopped', '关闭项目，已停止。');
      await Promise.all(jobs.map((j) => j.done));
      this.checkClose(p, discard);
      const result = await this.projects.request({ type: 'close', projectId, discard });
      if (result.ok) {
        this.skills.closeProject(projectId);
        this.retries.delete(p);
        this.memory.clearProject(projectId);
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
  async inspect(projectId: string, sessionId: string, draft: ChatDraft) {
    const p = this.projects.context(projectId);
    const s = sessionInfo(p.db, sessionId);
    const j = this.reserve(p, s.id);
    try {
      const { connection, input, prompt } = await this.prepareInput(j, s, draft, undefined, true);
      let projection: unknown;
      await this.agent(j, input, connection, prompt, new WeakMap(), undefined, value => { projection = value; });
      return { status: 'inspected', projection, usage: null, providerDelivery: null };
    } catch (error) {
      const e = failure(error);
      return { status: 'rejected', code: e.code, reason: e.message, usage: null, providerDelivery: null };
    } finally { j.release(); }
  }

  private async prepareInput(j: Job, s: SessionInfo, draft: ChatDraft, imageObservation?: string, inspect = false) {
    if (!draft.text.trim() && !draft.refs.length) throw new ModelError('invalid', '请输入消息或带入对象。');
    const p = j.project;
    this.guard(j);
    const connection = await this.models.connection(s.modelId);
    this.validateThinking(s, connection);
    const frozen = await freezeInputs(
      p,
      this.assets,
      draft.refs,
      connection.profile.supportsVision,
      () => this.guard(j),
      this.skills,
      draft.skills ?? [],
      inspect
    );
    const input: Entry = {
      message: { role: 'user', timestamp: Date.now(), content: draft.text },
      ...(imageObservation && { imageObservation }),
      inputs: frozen.inputs,
      pixels: frozen.pixels,
      ...(frozen.skills.length ? { skills: frozen.skills } : {})
    };
    const prompt = await materialize(this.assets, p.info.id, input);
    const maxImageBytes = this.options.maxStepImageBytes ?? MAX_STEP_IMAGE_BYTES;
    const promptImageBytes = imageBytesOf(prompt);
    if (promptImageBytes > maxImageBytes) {
      throw new ModelError(
        'context',
        `本轮显式图片总字节超出请求上限（${(promptImageBytes / 1_000_000).toFixed(2)} MB > ${(maxImageBytes / 1_000_000).toFixed(2)} MB），请减少带入图片数量或分批发送。`
      );
    }
    return { connection, input, prompt };
  }

  private async start(p: Project, s: SessionInfo, draft: ChatDraft, workPoint?: CanvasPoint, observation?:{id:string;eligible:()=>boolean}): Promise<SessionResult> {
    const j = this.reserve(p, s.id);
    try {
      const { connection, input, prompt } = await this.prepareInput(j, s, draft, observation?.id);
      const messageSeq = new WeakMap<Message, number>();
      const agent = await this.agent(j, input, connection, prompt, messageSeq, workPoint);
      this.guard(j);
      if(observation && !observation.eligible())throw new ModelError('inactive','原会话已有新工作。');
      try {
        transaction(p.db, () => {
          if(observation)p.db.prepare('UPDATE image_operations SET observed=1 WHERE id=?').run(observation.id);
          p.db
            .prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,?,'running')")
            .run(j.id, s.id, Date.now());
          const seq = append(p.db, s.id, j.id, input);
          messageSeq.set(prompt, seq);
          p.db
            .prepare(
              "UPDATE sessions SET updated=?,name=CASE WHEN name='新会话' THEN ? ELSE name END,draft=? WHERE id=?"
            )
            .run(
              Date.now(),
              (draft.text.trim() || input.inputs?.[0]?.title || '会话').slice(0, 40),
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
          j.trace?.put('runOutcome', { status: j.status === 'failed' ? 'failed' : status, reason: j.reason ?? reason });
          j.trace?.finish();
          j.release();
          if(status==='awaiting_approval')this.options.images?.planReady(p,j.id);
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
    prompt: Message,
    messageSeq: WeakMap<Message, number>,
    workPoint?: CanvasPoint,
    inspect?: (projection: unknown) => void
  ) {
    const p = j.project,
      guard = () => this.guard(j);
    const maxImageBytes = this.options.maxStepImageBytes ?? MAX_STEP_IMAGE_BYTES;
    const historical = new WeakMap<Message, { seq: number; runId: string; entry: Entry; replay?: Message; omitted?: Message }>();
    const history = async () => {
      const ck = checkpoint(p.db, j.sessionId),
        messages: Message[] = [];
      if (ck) messages.push({ role: 'user', timestamp: 0, content: '前段会话摘要：' + ck.summary });
      for (const entry of entries(p.db, j.sessionId, ck?.through)) {
        if (entry.queued) continue;
        const pastPixels = entry.runId !== j.id && Boolean(entry.pixels?.length);
        const message = await materialize(this.assets, p.info.id, entry, !pastPixels);
        historical.set(message, { seq: entry.seq, runId: entry.runId, entry });
        messages.push(message);
      }
      return messages;
    };

    let lastDeliveredMemory: MemoryProvenance | undefined;
    let stepReplayHistoricalPixels = true;
    let stepMaxSeq = 0;
    let stepImages = (): Array<{ seq?: number; pixels?: Entry['pixels']; bytes: number; includesPixels: boolean }> => [];

    const host: ToolHost = {
      project: p,
      assets: this.assets,
      images:input.imageObservation?undefined:this.options.images,
      prefs: this.preferences,
      memory: this.memory,
      skills: this.skills,
      sessionId: j.sessionId,
      runId: j.id,
      inputs: input.inputs ?? [],
      workPoint,
      verifiedSources: new Map(),
      vision: () => connection.profile.supportsVision,
      currentMemoryDelivery: () => lastDeliveredMemory,
      guard,
      observations: new Map(),
      onReading: (objectIds, label) => this.emitReading(j, objectIds, label),
      onMemoryUpdated: (info) => this.emitMemory(j, info.version, info.summary, info.undoToken),
      storage: (_error, data) => {
        this.unsaved(p, j.sessionId, data);
        this.stop(j, 'failed', saveWarning);
      }
    };
    const tools = (this.options.tools ?? workspaceTools)(host);
    const toolDecls = tools.map(toToolDeclaration);
    let currentSystemPromptText = buildSystemPrompt(this.skills.effectiveSkills(p.info.id));
    const buildPrefix = (text: string) => createInitialSystemMessage(text, toolDecls)!;
    let prefix = buildPrefix(currentSystemPromptText);

    const estimateMessages = (messages: Message[], c: ModelConnection, replayPastPixels: boolean) =>
      estimate(messages) +
      (c.profile.supportsVision && replayPastPixels
        ? messages.reduce((sum, m) => {
            const meta = historical.get(m);
            return sum + (meta && meta.runId !== j.id ? (meta.entry.pixels?.length ?? 0) * 1600 : 0);
          }, 0)
        : 0);

    const budgetError = (est: number, limit: number) =>
      new ModelError(
        'context',
        `输入超出模型预算（估算 ${est} > 可用 ${limit} tokens；含显式引用 ${input.inputs?.length ?? 0} 项、图片 ${input.pixels?.length ?? 0} 张、Skill ${input.skills?.length ?? 0} 个），请压缩历史、减少带入内容或切换模型。`
      );

    const effectiveAuthorizedSources = () => {
      const ck = checkpoint(p.db, j.sessionId);
      return collectAuthorizedUserSources(entries(p.db, j.sessionId, ck?.through));
    };

    const assembleStep = (messages: Message[], c: ModelConnection) => {
      const limit = inputBudget(c.profile);
      const authorizedSources = effectiveAuthorizedSources();
      const notes: string[] = [];
      let replayPast = true;
      let working = messages;
      let memoryCharBudget = 128_000;

      let tail = buildDynamicTail({
        project: p,
        prefs: this.preferences,
        memory: this.memory,
        input,
        sessionId: j.sessionId,
        runId: j.id,
        authorizedSources,
        memoryCharBudget,
        notes
      });

      let est = estimateMessages([...working, tail.message], c, replayPast);

      // Step 1: Fold older-run historical pixels first while preserving current turn's images.
      if (est > limit && c.profile.supportsVision) {
        const hasPastPixels = working.some((m) => {
          const meta = historical.get(m);
          return meta && meta.runId !== j.id && Boolean(meta.entry.pixels?.length);
        });
        if (hasPastPixels) {
          replayPast = false;
          notes.push('因上下文预算紧张，较早轮次的历史图像已改为稳定引用（未重新送达像素）。');
          tail = buildDynamicTail({
            project: p,
            prefs: this.preferences,
            memory: this.memory,
            input,
            sessionId: j.sessionId,
            runId: j.id,
            authorizedSources,
            memoryCharBudget,
            notes
          });
          est = estimateMessages([...working, tail.message], c, replayPast);
        }
      }

      // Step 2: Fold stale large historical tool results without touching SQLite or breaking call/result pairing.
      if (est > limit) {
        let foldedCount = 0;
        const keepTailFrom = Math.max(0, working.length - 2);
        working = working.map((m, idx) => {
          const meta = historical.get(m);
          if (idx >= keepTailFrom || !meta || meta.runId === j.id || m.role !== 'toolResult') return m;
          const folded = foldStaleToolResult(m, meta.seq);
          if (folded !== m) foldedCount++;
          return folded;
        });
        if (foldedCount > 0) {
          notes.push(`因上下文预算紧张，已将 ${foldedCount} 条较早的大块工具正文折叠为带范围引用（原记录完整保留）。`);
          tail = buildDynamicTail({
            project: p,
            prefs: this.preferences,
            memory: this.memory,
            input,
            sessionId: j.sessionId,
            runId: j.id,
            authorizedSources,
            memoryCharBudget,
            notes
          });
          est = estimateMessages([...working, tail.message], c, replayPast);
        }
      }

      // Step 3: If project memory alone pushes over budget while explicit inputs fit, bound memory honestly.
      if (est > limit) {
        const memTotal = this.memory.get(p.info.id).content.length;
        if (memTotal > 0) {
          const zeroTail = buildDynamicTail({
            project: p,
            prefs: this.preferences,
            memory: this.memory,
            input,
            sessionId: j.sessionId,
            runId: j.id,
            authorizedSources,
            memoryCharBudget: 0,
            notes
          });
          const baseEst = estimateMessages([...working, zeroTail.message], c, replayPast);
          if (baseEst <= limit) {
            const availChars = Math.max(0, (limit - baseEst) * 2 - 200);
            memoryCharBudget = availChars >= 120 ? availChars : 0;
            tail = buildDynamicTail({
              project: p,
              prefs: this.preferences,
              memory: this.memory,
              input,
              sessionId: j.sessionId,
              runId: j.id,
              authorizedSources,
              memoryCharBudget,
              notes
            });
            est = estimateMessages([...working, tail.message], c, replayPast);
          }
        }
      }

      return { messages: [...working, tail.message], tail, replayPast, est, limit };
    };

    const checkBudget = (messages: Message[], c: ModelConnection, replayPast = true) => {
      const est = estimateMessages(messages, c, replayPast);
      const limit = inputBudget(c.profile);
      if (est > limit) throw budgetError(est, limit);
    };

    let prior = await history();
    const autoCompact = async (messages: Message[], session: SessionInfo, c: ModelConnection) => {
      const est = estimateMessages(messages, c, true);
      if (est <= inputBudget(c.profile) * 0.72) return false;
      return this.compact(j, session, true);
    };

    const session = sessionInfo(p.db, j.sessionId);
    const bareCheck = assembleStep([prefix, prompt], first);
    if (bareCheck.est > bareCheck.limit) throw budgetError(bareCheck.est, bareCheck.limit);
    convertToLlm(first.profile, { messages: [prompt] });
    const preTail = buildDynamicTail({
      project: p,
      prefs: this.preferences,
      memory: this.memory,
      input,
      sessionId: j.sessionId,
      runId: j.id,
      authorizedSources: effectiveAuthorizedSources(),
      memoryCharBudget: 128_000
    });
    const initialMessages = [prefix, ...prior, prompt, preTail.message];
    if (!inspect && await autoCompact(initialMessages, session, first)) prior = await history();
    const admitted = assembleStep([prefix, ...prior, prompt], first);
    if (admitted.est > admitted.limit) throw budgetError(admitted.est, admitted.limit);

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
    const config = {
      initialState: { systemPrompt: currentSystemPromptText, tools, messages: prior, model: this.models.adapter.model(first) },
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
          const turnHasPixels = Boolean(input.pixels?.length || host.observations.size > 0);
          if (turnHasPixels && !connection.profile.supportsVision) {
            throw new ModelError('vision-required', '当前任务包含图片输入或图像观察，无法切换到不支持视觉的模型。');
          }
          thinking = session.thinking;
          usage = null;
          delta = redactDeltas(connection.key, emitDelta);

          // Update stable prefix ONLY when the effective Skill catalog actually changed.
          const nextSystemText = buildSystemPrompt(this.skills.effectiveSkills(p.info.id));
          let baseMessages = context.messages;
          if (nextSystemText !== currentSystemPromptText) {
            currentSystemPromptText = nextSystemText;
            prefix = buildPrefix(currentSystemPromptText);
            baseMessages =
              baseMessages[0]?.role === 'system' ? [prefix, ...baseMessages.slice(1)] : [prefix, ...baseMessages];
          }

          const stepTail = buildDynamicTail({
            project: p,
            prefs: this.preferences,
            memory: this.memory,
            input,
            sessionId: j.sessionId,
            runId: j.id,
            authorizedSources: effectiveAuthorizedSources(),
            memoryCharBudget: 128_000
          });
          const compacted = steps > 1 && (await autoCompact([...baseMessages, stepTail.message], session, connection));
          const messages = compacted ? [prefix, ...(await history())] : baseMessages;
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
      transformContext: async (messages) => {
        const assembled = assembleStep(messages, connection);
        lastDeliveredMemory = assembled.tail.memoryDelivery;
        stepReplayHistoricalPixels = assembled.replayPast;
        let maxSeq = 0;
        for (const m of assembled.messages) {
          const seq = messageSeq.get(m) ?? historical.get(m)?.seq;
          if (seq && seq > maxSeq) maxSeq = seq;
        }
        stepMaxSeq = maxSeq;
        return assembled.messages;
      },
      convertToLlm: async (messages) => {
        try {
          // Enforce request-wide total image byte budget: keep current turn/run pixels, converge oldest historical pixels first.
          let currentImageBytes = 0;
          const historicalImageIndices: number[] = [];
          for (let i = 0; i < messages.length; i++) {
            const m = messages[i];
            const meta = historical.get(m);
            const isPastPixels = Boolean(meta && meta.runId !== j.id && meta.entry.pixels?.length);
            if (isPastPixels) {
              historicalImageIndices.push(i);
            } else {
              currentImageBytes += imageBytesOf(m);
            }
          }
          if (currentImageBytes > maxImageBytes) {
            throw new ModelError(
              'context',
              `本步请求图像总字节超出预算（${(currentImageBytes / 1_000_000).toFixed(2)} MB > ${(maxImageBytes / 1_000_000).toFixed(2)} MB），请减少带入图片数量、缩小读取尺寸或分批观察。`
            );
          }

          const replayIndices = new Set<number>();
          const budgetOmittedIndices = new Set<number>();
          if (connection.profile.supportsVision && stepReplayHistoricalPixels) {
            let remaining = maxImageBytes - currentImageBytes;
            for (let k = historicalImageIndices.length - 1; k >= 0; k--) {
              const idx = historicalImageIndices[k];
              const meta = historical.get(messages[idx])!;
              meta.replay ??= await materialize(this.assets, p.info.id, meta.entry);
              const bytes = imageBytesOf(meta.replay);
              if (bytes <= remaining) {
                remaining -= bytes;
                replayIndices.add(idx);
              } else {
                budgetOmittedIndices.add(idx);
              }
            }
          }

          const projected: Message[] = [];
          for (let i = 0; i < messages.length; i++) {
            const message = messages[i];
            const meta = historical.get(message);
            if (replayIndices.has(i) && meta?.replay) {
              projected.push(meta.replay);
            } else if (budgetOmittedIndices.has(i) && meta) {
              meta.omitted ??= await materialize(
                this.assets,
                p.info.id,
                meta.entry,
                false,
                '因本步请求图像总字节预算受限，未重新送达该历史像素'
              );
              projected.push(meta.omitted);
            } else {
              projected.push(message);
            }
          }
          if (inspect || !this.options.streamFn) {
            stepImages = () => projected.flatMap((message, i) => {
              const original = messages[i], past = historical.get(original);
              const pixels = original === prompt ? input.pixels : past?.entry.pixels ??
                (original.role === 'toolResult' ? host.observations.get(original.toolCallId) : undefined);
              const bytes = imageBytesOf(message);
              return pixels?.length || bytes ? [{ seq: messageSeq.get(original) ?? past?.seq, pixels, bytes, includesPixels: bytes > 0 }] : [];
            });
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
          checkBudget(context.messages, connection, false);
        } catch (error) {
          this.stop(j, 'failed', failure(error).message);
          throw error;
        }
        const deliveredSeq = stepMaxSeq;
        const deliveredMem = lastDeliveredMemory;
        let recorded = false;
        const commitDelivery = () => {
          if (recorded) return;
          recorded = true;
          this.save(j, { delivery: { stepMaxSeq: deliveredSeq, memory: deliveredMem } }, () =>
            recordDelivery(p.db, j.id, deliveredSeq, deliveredMem)
          );
        };
        const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 60000),
          signal = AbortSignal.any([j.controller.signal, timeout]);
        if (this.options.streamFn) {
          const stream = await this.options.streamFn(model, context, { ...options, signal });
          if (!signal.aborted && j.status === 'running') commitDelivery();
          return stream;
        }
        j.trace?.finish();
        j.trace = this.models.adapter.trace(connection, { projectId: p.info.id, sessionId: j.sessionId, runId: j.id, step: steps, purpose: 'chat' });
        const trace = j.trace;
        trace?.put('projection', { candidateThroughSeq: deliveredSeq, memory: deliveredMem,
          images: stepImages(), frozenInputs: input.inputs, explicitSkills: input.skills?.map(({ id, name, path, startChar, endChar, totalChars }) =>
            ({ id, name, path, startChar, endChar, totalChars })) });
        return this.models.adapter.stream(
          connection,
          context,
          { signal, thinking: thinking ?? undefined, maxTokens: 4096, sessionId: j.sessionId, trace, onDispatched: () => {
            commitDelivery();
            if (trace) {
              try { trace.put('delivery', readDelivery(p.db, j.id)); }
              catch { trace.put('delivery', null); }
            }
          } },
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
        const targetTool = tools.find((t) => t.name === toolCall.name);
        if (j.status === 'running' && targetTool?.tier === 2 && !(targetTool.name==='propose_image' && host.images && !this.options.tools))
          this.stop(j, 'awaiting_approval', '等待用户确认，未提交。');
        if (j.status !== 'running') return { block: true, reason: '未执行。' + j.reason };
        guard();
        // Tier 1 is strictly scoped to memory_update; any other Tier 1 tool remains blocked.
        if (targetTool?.tier === 1 && targetTool.name !== 'memory_update')
          return { block: true, reason: '未授权的 Tier 1 操作。' };
        return undefined;
      },
      finishTurn: async ({ message }) => {
        if (p.info.saveError && j.status === 'running') this.stop(j, 'failed', saveWarning);
        if (message.stopReason === 'length' && j.status === 'running')
          this.stop(j, 'failed', 'length · 已达到模型输出 Token 上限，回复未完整生成。');
        return j.status !== 'running' ? { action: 'end' } : undefined;
      }
    } satisfies AgentOptions;
    if (inspect) {
      const projected = await config.convertToLlm(await config.transformContext([prefix, ...prior, prompt]));
      checkBudget(projected, first, false);
      const messages = normalizeContext({ messages: projected }).messages;
      inspect({
        profile: first.profile, thinking: session.thinking, stable: messages[0],
        historyAndInput: messages.slice(1, -1), dynamic: messages.at(-1),
        skills: this.skills.effectiveSkills(p.info.id).map(({ id, name, description }) => ({ id, name, description })),
        frozen: { inputs: input.inputs, skills: input.skills, pixels: input.pixels },
        memory: lastDeliveredMemory, images: stepImages(),
        budget: { estimatedTokens: estimate(projected), inputTokens: admitted.limit,
          maxExplicitImages: MAX_EXPLICIT_IMAGES, maxSingleImageBytes: MAX_SINGLE_IMAGE_BYTES, maxImageBytes,
          imageBytes: projected.reduce((total, message) => total + imageBytesOf(message), 0),
          autoCompactionConsidered: estimateMessages(initialMessages, first, true) > admitted.limit * 0.72 }
      });
    }
    const agent = new Agent(config);
    if (inspect) return agent;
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
        entry = {
          message: cleaned,
          usage,
          profileId: connection.profile.id,
          ...(lastDeliveredMemory ? { memoryDelivery: lastDeliveredMemory } : {})
        };
        j.live.text = '';
        j.live.reasoning = '';
      } else if (message.role === 'toolResult') {
        entry = {
          message: { ...message, content: message.content.filter((c) => c.type === 'text') },
          pixels: host.observations.get(message.toolCallId)
        };
        j.trace?.tool({ callId: message.toolCallId, tool: message.toolName, error: message.isError,
          content: entry.message.content, pixels: entry.pixels });
        j.live.tool = '';
        j.live.readingObjectIds = undefined;
        j.live.readingLabel = undefined;
      } else entry = { message, steerId: j.steers.get(message) };
      this.save(j, entry, () => {
        const seq = append(p.db, j.sessionId, j.id, entry);
        messageSeq.set(message, seq);
      });
      if(message.role==='toolResult'&&message.toolName==='propose_image'&&!message.isError&&j.status==='running')this.stop(j,'awaiting_approval','等待用户确认图像计划。');
      this.event(j);
    });
    return agent;
  }
}
