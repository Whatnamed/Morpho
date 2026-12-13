import { modelTarget } from '../../src/backend/models/protocols';
import type { ChatProtocol } from '../../src/shared/model-config';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { AgentRuntime } from '../../src/backend/agent/runtime';
import { append, entries, finish } from '../../src/backend/agent/store';
import { AssetService } from '../../src/backend/assets/service';
import { AppPreferencesService } from '../../src/backend/config/app-preferences';
import { ModelConfigService, ModelError } from '../../src/backend/config/model-config';
import { ImageService } from '../../src/backend/images/service';
import { cards } from '../../src/backend/images/store';
import { DebugTraces } from '../../src/backend/models/debug-traces';
import { ModelService } from '../../src/backend/models/service';
import { ProjectService } from '../../src/backend/projects/service';
import { SkillService } from '../../src/backend/skills/service';
import type { ImageRequest } from '../../src/shared/images';
import type { ModelProfile, NetworkProfile, Thinking } from '../../src/shared/model-config';
import type { ChatDraft } from '../../src/shared/sessions';
import { imageFixture } from '../../tests/image-fixture';
import { canary, responseFixture } from '../../tests/model-fixtures';
import { pdfFixture } from '../../tests/material-fixtures';
import { scripted } from '../../tests/scripted-agent';

export class LabError extends Error {}
export type LabOptions = {
  root: string; mode: 'inspect' | 'scripted' | 'live'; scenario: string; trace: boolean; signal: AbortSignal;
  live?: { protocol?: ChatProtocol; prompt: string; model: string; baseUrl?: string; key: string; budget: number; thinking: (typeof Thinking.options)[number] | null;
    profile: 'vision' | 'text' | 'aijws-sol'; network: NetworkProfile; compact: boolean };
};
const geometry = { x: 20, y: 20, width: 260, height: 150, order: 0 };

export async function until<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, signal: AbortSignal, reason: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  do {
    signal.throwIfAborted();
    const value = await read();
    if (ready(value)) return value;
    await delay(25, undefined, { signal });
  } while (Date.now() < deadline);
  throw new LabError(reason);
}

export async function withFixture<T>(options: LabOptions, work: (fixture: Awaited<ReturnType<typeof seed>>) => Promise<T>) {
  const projects = new ProjectService(join(options.root, 'app-data'));
  const assets = new AssetService(projects);
  const preferences = new AppPreferencesService(projects.dataDirectory, projects);
  const skills = new SkillService(projects.dataDirectory, projects, preferences, { builtinDir: resolve('resources/skills') });
  const pictureServer = await imageFixture();
  let responseServer: Awaited<ReturnType<typeof responseFixture>> | undefined;
  let fixture: Awaited<ReturnType<typeof seed>> | undefined;
  let workFailed = false;
  try {
    if (!options.live?.baseUrl) responseServer = await responseFixture();
    fixture = await seed(options, projects, assets, preferences, skills, pictureServer, responseServer);
    return await work(fixture);
  } catch (error) { workFailed = true; throw error; }
  finally {
    const closing = fixture ? await Promise.allSettled([
      fixture.images.pause(fixture.project), fixture.runtime.prepareShutdown()
    ]) : [];
    skills.shutdown();
    const results = await Promise.allSettled([
      projects.shutdown(), pictureServer.close(), responseServer?.close(),
      ...projects.connections().map(project => assets.releaseProject(project.info.id))
    ]);
    if (!workFailed && [...closing, ...results].some(result => result.status === 'rejected' || result.value?.ok === false)) {
      throw new LabError('Lab 收束遇到保存或关闭故障，原现场已保留。');
    }
  }
}

async function seed(
  options: LabOptions, projects: ProjectService, assets: AssetService, preferences: AppPreferencesService, skills: SkillService,
  pictureServer: Awaited<ReturnType<typeof imageFixture>>, responseServer?: Awaited<ReturnType<typeof responseFixture>>
) {
  const opened = await projects.request({ type: 'create', parent: options.root, name: 'Studio' });
  if (!opened.ok || !opened.value.project) throw new LabError('无法创建 Lab 项目。');
  const projectId = opened.value.project.id, project = projects.context(projectId);
  const config = new ModelConfigService(projects.dataDirectory);
  const baseUrl = options.live?.baseUrl ?? responseServer!.baseUrl;
  const modelId = options.live?.model ?? 'offline-responses';
  const provider = config.change({ type: 'provider', provider: { protocol: options.live?.protocol ?? 'openai-responses', baseUrl, name: 'Lab' } }).providers[0];
  const imageProvider = config.change({ type: 'provider', provider: { protocol: 'grsai', baseUrl: pictureServer.origin, name: 'Lab Images' } }).providers[1];
  const textOnly = options.scenario === 'no-vision' || options.live?.profile === 'text';
  const profile: Extract<ModelProfile, { kind: 'reasoning' }> = {
    id: randomUUID(), providerId: provider.id, modelId, kind: 'reasoning',
    contextWindow: options.scenario === 'history-budget' ? 16_000 : 128_000, maxOutputTokens: 1024,
    supportsReasoning: true, supportsVision: !textOnly, supportsToolResultImages: options.live?.profile === 'aijws-sol',
    promptCacheMode: 'implicit', thinkingLevels: options.live?.profile === 'aijws-sol' ? ['low'] : ['low', 'medium', 'high']
  };
  const imageModel: Extract<ModelProfile, { kind: 'image' }> = {
    id: randomUUID(), providerId: imageProvider.id, modelId: 'nano-banana-2.1', kind: 'image',
    edits: true, maxReferences: 2, ratios: ['1:1'], resolutions: ['1K'], mask: null, outpaint: null
  };
  config.change({ type: 'model', model: profile });
  config.change({ type: 'model', model: imageModel });
  config.change({ type: 'defaults', defaults: { chat: profile.id, auxiliary: profile.id, image: imageModel.id, ratio: '1:1', resolution: '1K' } });
  config.change({ type: 'network', network: options.live?.network ?? { mode: 'direct' } });
  preferences.updateGlobal(current => ({ ...current, globalInstructions: '优先保留可验证的资料出处。', debugTraces: options.trace }));
  preferences.setProjectInstructions(projectId, 1, '合成工作台外壳设计。', '保留可拆卸连接。');
  const traces = new DebugTraces(projects.dataDirectory, () => preferences.readGlobal().debugTraces);

  let requests = 0, blockedRequests = 0;
  const targetUrl = modelTarget(provider, modelId);
  const models = new ModelService(config, async input => {
    if (input.type !== 'credential') return { kind: 'unavailable' };
    if (input.provider.id === provider.id) return { kind: 'credential', status: 'temporary', key: options.live?.key ?? canary };
    // Image proposals check the local fixture credential. Only scripted mode can dispatch to it below.
    if (input.provider.id === imageProvider.id) return { kind: 'credential', status: 'temporary', key: canary };
    return { kind: 'unavailable' };
  }, () => {}, undefined, {
    traces,
    beforeFetch: target => {
      options.signal.throwIfAborted();
      if (target.href === targetUrl && options.mode === 'live' && options.live) {
        if (requests >= options.live.budget) {
          blockedRequests++;
          throw new ModelError('budget', '已达到 Lab 模型实际请求上限。');
        }
        requests++;
        return;
      }
      if (options.mode === 'scripted' && target.origin === pictureServer.origin &&
        ['/v1/api/generate', '/v1/api/result', '/image.png'].includes(target.pathname)) return;
      blockedRequests++;
      throw new ModelError('protocol', 'Lab 拒绝未授权的出站目标。');
    }
  });
  const images = new ImageService(projects, assets, models, () => {}, pictureServer.origin, 35);
  let next: (context: TranscriptContext) => AssistantMessage['content'] | Promise<AssistantMessage['content']> = () => [
    { type: 'text', text: '离线脚本完成。' }
  ];
  const runtime = new AgentRuntime(projects, assets, models, () => {}, {
    preferences, skills, images, timeoutMs: 25_000,
    ...(options.mode === 'scripted' && { streamFn: scripted(context => next(context)) })
  });
  runtime.memory.saveManual(projectId, 0, '- 可拆卸外壳使用螺钉。');
  const scratch = join(options.root, 'input');
  await mkdir(scratch);
  async function add(filename: string, bytes: Buffer | string) {
    const path = join(scratch, filename);
    await writeFile(path, bytes);
    const result = await assets.request({ type: 'import', projectId, path });
    if (!result.ok || !result.value.asset) {
      throw new LabError('无法导入 Lab 合成素材 ' + filename + '。' + (!result.ok ? result.error : ''));
    }
    return result.value.asset;
  }
  const imported = await add('shell.png', pictureServer.bytes);
  const persisted = await assets.request({ type: 'persist', projectId, source: { kind: 'asset', id: imported.id }, reason: 'attachment' });
  if (!persisted.ok || !persisted.value.asset) throw new LabError('无法固定 Lab 参考图。');
  const png = persisted.value.asset;
  const pdf = await add('specimen.pdf', await pdfFixture());
  const markdown = await add('notes.md', '# 合成资料\n\n## 项目约束\n\n外壳可拆卸。');
  const topicId = randomUUID(), topicRevision = randomUUID();
  const imageId = randomUUID(), imageRevision = randomUUID(), imageInstance = randomUUID();
  const seeded = await projects.request({ type: 'command', projectId, command: { type: 'batch', actions: [
    { type: 'create', kind: 'topic', objectId: topicId, revisionId: topicRevision,
      content: { version: 1, title: '外壳构想', text: '原始主题卡。' }, assets: [], inputs: [] },
    { type: 'place', objectId: topicId, instanceId: randomUUID(), geometry },
    { type: 'create', kind: 'image', objectId: imageId, revisionId: imageRevision,
      content: { version: 1, title: '外壳参考图', text: '合成参考。' }, assets: [{ assetId: png.id, role: 'original' }], inputs: [] },
    { type: 'place', objectId: imageId, instanceId: imageInstance, geometry: { ...geometry, x: 330 } }
  ] } });
  if (!seeded.ok) throw new LabError('无法写入 Lab 起始对象。');
  const session = await runtime.request({ type: 'create', projectId });
  if (session.kind !== 'sessions') throw new LabError('无法创建 Lab 会话。');
  const sessionId = session.selected, scope = { projectId, sessionId };
  if ((await runtime.request({ type: 'settings', ...scope, modelId: profile.id, thinking: options.live?.thinking ?? null })).kind !== 'saved')
    throw new LabError('无法保存 Lab 对话档案。');
  const skill = 'builtin:design-definition';
  const draft: ChatDraft = {
    text: '核对外壳的资料和当前约束。', skills: [skill],
    refs: [{ key: imageId, objectId: imageId, revisionId: imageRevision, instanceId: imageInstance,
      assetId: png.id, kind: 'image', title: '外壳参考图', purpose: '主体', isFixedRevision: false }]
  };

  const snapshot = () => ({ ...project.workspace.state(),
    sources: project.db.prepare('SELECT id,path,name,type,bytes,status,assetId FROM project_files ORDER BY path').all()
      .map(row => ({ ...row, id: String(row.id) })),
    memory: runtime.memory.get(projectId) });
  const before = snapshot();
  const view = async () => {
    const result = await runtime.request({ type: 'get', ...scope });
    if (result.kind !== 'session') throw new LabError('无法读取 Lab 会话。');
    return result.view;
  };
  const settled = (runId: string) => until(view, value => !value.live && value.runs.some(run => run.id === runId && run.status !== 'running'),
    options.signal, '等待 Lab 会话结束超时。', 120_000);
  const send = async (input: ChatDraft = draft) => {
    const result = await runtime.request({ type: 'send', ...scope, draft: input });
    if (result.kind !== 'accepted') return result;
    await settled(result.runId);
    return result;
  };
  const image = async (request: ImageRequest) => {
    const result = await images.request(request);
    if (result.kind === 'imageError') throw new LabError(result.message);
    return result;
  };
  const seedHistory = () => {
    // Historical input belongs only to this scenario and has no Provider delivery fact.
    for (const part of ['早期约束', '早期比较']) {
      const runId = randomUUID();
      project.db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,?,'running')").run(runId, sessionId, Date.now());
      append(project.db, sessionId, runId, { message: { role: 'user', timestamp: Date.now(), content: part.repeat(1400) } });
      finish(project.db, sessionId, runId, 'completed', null);
    }
    return entries(project.db, sessionId).length === 2;
  };
  const summary = async () => {
    const after = snapshot(), session = await view();
    return {
      project: project.info.path, profile, requests, blockedRequests,
      imageFixtureCalls: { posts: pictureServer.posts.length, queries: pictureServer.queries.length, downloads: pictureServer.downloads.length },
      traceDirectory: traces.directory, traceError: traces.error,
      session, toolCalls: entries(project.db, sessionId).flatMap(entry => entry.message.role === 'assistant'
        ? entry.message.content.filter(part => part.type === 'toolCall') : []),
      workspaceDiff: {
        objects: changes(before.objects, after.objects), revisions: changes(before.revisions, after.revisions),
        placements: changes(before.instances, after.instances), assets: changes(before.assets, after.assets),
        sources: changes(before.sources, after.sources),
        memory: JSON.stringify(before.memory) === JSON.stringify(after.memory) ? null : { before: before.memory, after: after.memory }
      },
      imageOperations: cards(project.db, projectId),
      imageResults: project.db.prepare(`SELECT r.*, a.taskId, a.slotId, s.operationId, assets.path
        FROM image_results r JOIN image_attempts a ON r.attemptId=a.id JOIN image_slots s ON s.id=a.slotId
        JOIN assets ON assets.id=r.assetId ORDER BY s.position`).all()
    };
  };
  return { ...scope, project, profile, runtime, images, image, draft, view, send, settled, before, summary, seedHistory,
    topicId, topicRevision, pdf, markdown, skill, pictureServer, responseServer, projects,
    setStream: (script: typeof next) => { next = script; } };
}

function changes<T extends { id: string }>(before: T[], after: T[]) {
  const old = new Map(before.map(item => [item.id, item]));
  const current = new Set(after.map(item => item.id));
  return {
    added: after.filter(item => !old.has(item.id)),
    modified: after.flatMap(item => {
      const previous = old.get(item.id);
      return previous && JSON.stringify(previous) !== JSON.stringify(item) ? [{ before: previous, after: item }] : [];
    }),
    removed: before.filter(item => !current.has(item.id))
  };
}

export type LabFixture = Awaited<ReturnType<typeof seed>>;
