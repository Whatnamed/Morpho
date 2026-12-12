import { imageRecoveryPending } from '../images/store';
import { ImageService } from '../images/service';
import { AgentRuntime } from '../agent/runtime';
import { AssetService } from '../assets/service';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { ExportService } from '../delivery/service';
import { ProjectBackupService } from '../projects/backup';
import { SkillService } from '../skills/service';
import { HostMessage, HostRequest } from '../../shared/contracts';
import { getRuntime } from '../runtime';
import { runCompatibilityProbe } from '../probe';
import { ProjectService } from '../projects/service';
import { randomUUID } from 'node:crypto';
import { ModelConfigService } from '../config/model-config';
import { ModelService } from '../models/service';
import type { HostCapability, HostCapabilityResult } from '../../shared/model-config';
import { DebugTraces } from '../models/debug-traces';
import { ProjectError } from '../storage/database';
import type { CommandDiscards, ProjectRequest, ProjectResult } from '../../shared/projects';
import { EvolutionLabels } from '../../shared/projects';
import { cachedEvolutionLabels, evolutionLabelInput, placeEvolution, readEvolution, saveEvolutionLabels } from '../workspace/evolution';
import { deliveryAction } from '../workspace/delivery';
import { htmlTextAction } from '../delivery/html-service';
import { PresentationSuggestions } from '../workspace/presentation';

const port = process.parentPort;
if (!port) throw new Error('Backend entry requires Electron utilityProcess');
let closing = false;
let shutdownDiscards: CommandDiscards | undefined;
const projects = new ProjectService(process.env.MORPHO_DATA_DIRECTORY, async path => {
  const result = await capability({ type: 'trashProject', path });
  if (result.kind !== 'trash' || result.error) throw new ProjectError('storage', result.kind === 'trash' ? result.error! : '无法调用系统回收站。');
}, (projectId, saveError) => send({ type: 'saveStatus', projectId, saveError }));
const assets: AssetService = new AssetService(projects, p => agent.hasRunningProject(p));
const delivery = new ExportService(projects, assets);
const backups = new ProjectBackupService(projects, assets, (path, expectedId) => projectRequest({ type: 'open', path, expectedId }, true));
const activeExports = new Set<Promise<unknown>>();
const preferences = new AppPreferencesService(projects.dataDirectory, projects);
const memory = new MemoryService(projects, (value) => send({ type: 'memoryEvent', value }));
const skills = new SkillService(projects.dataDirectory, projects, preferences, { emit: value => send({ type: 'skillEvent', value }) });
let probe: Awaited<ReturnType<typeof runCompatibilityProbe>> | undefined;
function send(message: unknown) { port!.postMessage(HostMessage.parse(message)); }
const pendingCapabilities = new Map<string, (value: HostCapabilityResult) => void>();
function capability(input: HostCapability): Promise<HostCapabilityResult> {
  const id = randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingCapabilities.delete(id);
      resolve({ kind: 'unavailable' });
    }, input.type === 'trashProject' ? 30_000 : 5_000);
    pendingCapabilities.set(id, value => { clearTimeout(timer); resolve(value); });
    send({ type: 'capability', id, input });
  });
}
const traces = new DebugTraces(projects.dataDirectory, () => preferences.readGlobal().debugTraces);
const testSearchUrl = process.env.MORPHO_TEST_SEARCH_ORIGIN;
const searchFixture = process.env.MORPHO_DATA_DIRECTORY && testSearchUrl && URL.canParse(testSearchUrl) ? new URL(testSearchUrl) : null;
const models = new ModelService(new ModelConfigService(projects.dataDirectory), capability,
  value => send({ type: 'diagnostic', value }), undefined, {
    traces,
    imageConnectionWarning: (provider, modelId) => projects.imageConnectionWarning(provider, modelId),
    searchFixtureOrigin: searchFixture?.hostname === '127.0.0.1' && searchFixture.protocol === 'http:' ? searchFixture.origin : undefined
  });
const imageFixtureOrigin = process.env.MORPHO_DATA_DIRECTORY ? process.env.MORPHO_TEST_IMAGE_ORIGIN : undefined;
const images = new ImageService(projects, assets, models, value => send({ type: 'imageEvent', value }),
  imageFixtureOrigin, imageFixtureOrigin ? 30 : undefined, memory);
const agent = new AgentRuntime(projects, assets, models, value => send({ type: 'sessionEvent', value }), {
  images,preferences,
  memory,
  skills
});
let lifecycle:Promise<unknown>=Promise.resolve();
type Project = ReturnType<ProjectService['context']>;
const evolutionCalls = new WeakMap<Project,{id:string;controller:AbortController}>();
const presentationSuggestions=new PresentationSuggestions(models);
async function evolutionAction(input: Extract<ProjectRequest,{type:'polishEvolution'|'cancelEvolutionPolish'|'placeEvolution'}>): Promise<ProjectResult> {
  try {
    const p = projects.context(input.projectId);
    if (input.type==='placeEvolution') return {ok:true,value:await placeEvolution(p,assets,input)};
    const running = evolutionCalls.get(p);
    if (input.type==='cancelEvolutionPolish') {
      if (running?.id===input.operationId) running.controller.abort(new Error('已取消润色。'));
      return {ok:true,value:{}};
    }
    if (running) throw new Error('已有润色请求在进行。');
    const ids = [...new Set(input.revisions)].sort();
    const projection = readEvolution(p), cached = cachedEvolutionLabels(p,projection,ids);
    if (cached) return {ok:true,value:{evolutionLabels:cachedEvolutionLabels(p,projection)}};
    const facts = evolutionLabelInput(projection,ids);
    if (facts.nodes.length!==ids.length) throw new ProjectError('invalid','所选修订已变化。');
    const key = JSON.stringify(facts), controller = new AbortController();
    evolutionCalls.set(p,{id:input.operationId,controller});
    try {
      const connection = await models.connection(null,true);
      const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(45_000)]);
      signal.throwIfAborted();
      const {message} = await models.adapter.run(connection,{
        systemPrompt:'只输出 JSON 对象 {"titles":{"节点 id":"短标题"},"edges":{"边 id":"变化词"}}。仅根据已知标题与用途压缩文字；不得添加事实、原因、采纳决定、节点或边。无依据的条目留空省略。节点最多 36 字，变化词最多 12 字。',
        messages:[{role:'user',timestamp:Date.now(),content:[{type:'text',text:key}]}]
      },{signal,maxTokens:Math.min(1800,connection.profile.maxOutputTokens)});
      signal.throwIfAborted();
      const output = message.content.flatMap(part=>part.type==='text'?[part.text]:[]).join('').trim();
      if (message.stopReason!=='stop' || output.includes(connection.key)) throw new Error('模型未返回可用润色。');
      const labels = EvolutionLabels.parse(JSON.parse(output));
      const edgeIds = new Set(facts.edges.map(edge=>edge.id));
      if (Object.keys(labels.titles).some(id=>!ids.includes(id)) || Object.keys(labels.edges).some(id=>!edgeIds.has(id)))
        throw new Error('模型返回了未知修订或关系。');
      if (projects.context(input.projectId)!==p || JSON.stringify(evolutionLabelInput(readEvolution(p),ids))!==key)
        throw new Error('脉络已变化，保留本地标签。');
      saveEvolutionLabels(p,{ids,key,labels});
      return {ok:true,value:{evolutionLabels:cachedEvolutionLabels(p,projection)}};
    } finally { evolutionCalls.delete(p); }
  } catch (error) {
    return {ok:false,error:{code:error instanceof ProjectError?error.code:'invalid',
      message:error instanceof SyntaxError ? '模型未返回有效 JSON，保留本地标签。' : error instanceof Error ? error.message : String(error)}};
  }
}
function closeFailure(error: unknown): ProjectResult {
  return { ok: false, error: { code: 'storage', message: error instanceof Error ? error.message : String(error) } };
}
async function imageCloseError(blocked: Project[]) {
  const list = await projects.request({ type: 'list' });
  const catalogError = list.ok ? list.value.catalogError : list.error.message;
  const names = blocked.map(({ info }) => `「${info.name}」（${info.path}）`).join('、');
  return new ProjectError('storage', `项目${names}的图像数据尚未保存。请从主页打开对应项目，重试保存或导出抢救副本。${catalogError ? ` ${catalogError}` : ''}`);
}
async function checkImages(connections: Project[]) {
  const blocked = connections.filter(p => p.imageRescue.size);
  if (blocked.length) throw await imageCloseError(blocked);
}
async function pauseImages(connections: Project[]) {
  const results = await Promise.allSettled(connections.map(p => images.pause(p)));
  const blocked = connections.filter((_p, i) => results[i].status === 'rejected');
  if (blocked.length) throw await imageCloseError(blocked);
}
function projectRequest(input: ProjectRequest, requireCatalog = false) {
  if (input.type==='polishEvolution'||input.type==='cancelEvolutionPolish'||input.type==='placeEvolution') return evolutionAction(input);
  if (input.type==='cancelPresentationSuggestion') {
    presentationSuggestions.cancel(input.projectId,input.operationId);
    return Promise.resolve({ok:true,value:{}} satisfies ProjectResult);
  }
  if(input.type==='suggestPresentation'||input.type==='joinDelivery'||input.type==='adoptDelivery'||input.type==='deliveryVersion'||
      input.type==='htmlText'||input.type==='saveHtmlText') {
    return Promise.resolve().then(async ():Promise<ProjectResult>=>{
      const project=projects.context(input.projectId);
      return {ok:true,value:input.type==='suggestPresentation' ? await presentationSuggestions.suggest(project,input.operationId) :
        input.type==='htmlText'||input.type==='saveHtmlText' ? await htmlTextAction(project,assets,input) :
        await deliveryAction(project,assets,input)};
    }).catch((error):ProjectResult=>({ok:false,error:{code:error instanceof ProjectError?error.code:'invalid',
      message:error instanceof SyntaxError?'模型未返回有效 JSON。': error instanceof Error?error.message:String(error)}}));
  }
  if (input.type === 'activity') return activity(input.projectId);
  if (input.type === 'rescue') {
    return assets.readForRescue(input.projectId, () => projects.request(input)).catch(closeFailure);
  }
  if(!['open','create','initialize','relocate','close','remove'].includes(input.type))return projects.request(input);
  const run=lifecycle.then(async ()=>{
    if (input.type === 'close') return closeProject(input.projectId, input.discard);
    if (input.type === 'remove') {
      const p = projects.connections().find(p => p.info.id === input.projectId);
      if (p && images.activity(p) === 'running') return closeFailure(new Error('项目正在处理图像，请先在原项目检查任务。'));
      if (!input.checkOnly && p?.background) {
        const check = await projects.request({ ...input, checkOnly: true });
        if (!check.ok) return check;
        const closed = await closeProject(input.projectId);
        if (!closed.ok) return closed;
      }
      return projects.request(input);
    }
    const foreground = new Set(projects.connections().filter(p => !p.background).map(p => p.info.id));
    const result=await projects.request(input, requireCatalog);
    if (result.ok && result.value.project && !foreground.has(result.value.project.id)) {
      const p=projects.context(result.value.project.id);
      assets.trackProject(p);
      agent.search.track(p);
      images.resume(p);
    }
    return result;
  }).catch(closeFailure);
  lifecycle=run;return run;
}
async function closeProject(id: string, discard?: NonNullable<CommandDiscards[0]['commands']>) {
  presentationSuggestions.cancel(id);
  await projects.settleRequests();
  const p = projects.context(id);
  evolutionCalls.get(p)?.controller.abort(new Error('项目已关闭。'));
  agent.checkClose(p, discard);
  await checkImages([p]);
  try {
    await pauseImages([p]);
    const result = await agent.close(id, discard);
    if (!result.ok) images.resume(p);
    return result;
  } catch (error) {
    images.resume(p);
    throw error;
  }
}
function taskRisks(p: Project) {
  const risks: string[] = [];
  if (agent.hasRunningProject(p)) risks.push('活动会话将停止。');
  const image = images.activity(p);
  if (image === 'running' || image === 'attention' && (!p.background || imageRecoveryPending(p.db, p.info.id, true))) {
    risks.push('本地图像观察将暂停。已提交的付费任务会保留，重开后按原任务恢复，不会重新提交。未提交的计划不会自动执行。');
  }
  return risks.map(risk => '「' + p.info.name + '」' + risk);
}
async function activity(projectId: string): Promise<ProjectResult> {
  try {
    const p = projects.context(projectId);
    return { ok: true, value: { activity: agent.hasRunningProject(p) ? 'running' : images.activity(p), taskRisks: taskRisks(p) } };
  } catch (error) { return closeFailure(error); }
}
async function start() {
  if (process.argv.includes('--compatibility-probe')) probe = await runCompatibilityProbe();
  const recoveryProjects = await projects.openPendingImages().catch(error => {
    if (!(error instanceof ProjectError) || error.code !== 'storage') throw error;
    console.error(error.message);
    return [] as string[];
  });
  projects.subscribe(value => send({ type: 'change', value }));
  port!.on('message', async ({ data }) => {
    const parsed = HostRequest.safeParse(data);
    if (!parsed.success) {
      send({ type: 'fatal', error: 'Invalid backend request' });
      process.exit(1);
    }
    const request = parsed.data;
    if (request.type === 'capability-result') {
      pendingCapabilities.get(request.id)?.(request.value);
      pendingCapabilities.delete(request.id);
      return;
    }
    if (closing && request.method !== 'shutdown') {
      send({ type: 'failure', id: request.id, error: 'Backend is closing' });
      return;
    }
    if (request.method === 'inspectClose') {
      // Check every affected connection before stopping the first task or closing the first tab.
      const { projectIds, discard } = request.input;
      try {
        await lifecycle;
        await projects.settleRequests();
        const affected = projects.connections().filter(p => !projectIds || projectIds.includes(p.info.id));
        for (const p of affected) agent.checkClose(p, discard.find(item => item.projectId === p.info.id)?.commands);
        await checkImages(affected);
        send({ type: 'result', id: request.id, value: { ok: true, value: { taskRisks: affected.flatMap(taskRisks) } } });
      } catch (error) { send({ type: 'result', id: request.id, value: closeFailure(error) }); }
      return;
    }
    if (request.method === 'prepareShutdown') {
      closing = true;
      const { discard } = request.input;
      let value: ProjectResult;
      let paused: Project[] = [];
      try {
        await lifecycle;
        await Promise.allSettled(activeExports);
        await projects.settleRequests();
        const connections = projects.connections();
        for (const p of connections) presentationSuggestions.cancel(p.info.id);
        for (const p of connections) agent.checkClose(p, discard.find(item => item.projectId === p.info.id)?.commands);
        await checkImages(connections);
        paused = connections;
        await pauseImages(paused);
        value = await agent.prepareShutdown(discard);
      } catch (error) { value = closeFailure(error); }
      if (value.ok) shutdownDiscards = discard;
      else { closing = false; for (const p of paused) images.resume(p); }
      send({ type: 'result', id: request.id, value });
      return;
    }
    if (request.method === 'shutdown') {
      closing = true;
      try {
        await lifecycle;
        await Promise.allSettled(activeExports);
        const connections = projects.connections();
        if (!shutdownDiscards) await pauseImages(connections);
        skills.shutdown();
        for (const { info: { id } } of connections) {
          const result = await agent.close(id, shutdownDiscards?.find(item => item.projectId === id)?.commands);
          if (!result.ok) console.error(result.error.message);
        }
        await projects.shutdown();
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
      send({ type: 'closed', id: request.id });
      port!.removeAllListeners();
      process.exit(0);
    }
    if (request.method === 'export' || request.method === 'backup') {
      const exporting = request.method === 'export' ? delivery.request(request.input) : backups.request(request.input);
      activeExports.add(exporting);
      try { send({ type: 'result', id: request.id, value: await exporting }); }
      finally { activeExports.delete(exporting); }
      return;
    }
    const value =
      request.method==='image'?await images.request(request.input):
      request.method === 'session' ? await agent.request(request.input) :
      request.method === 'preferences' ? preferences.request(request.input, traces.error) :
      request.method === 'memory' ? memory.request(request.input) :
      request.method === 'skills' ? skills.request(request.input) :
      request.method === 'manageSkill' ? skills.manage(request.input) :
      request.method === 'openSkill' ? skills.openTarget(request.input) :
      request.method === 'asset' ? await assets.request(request.input) :
      request.method === 'search' ? await agent.search.request(request.input) :
      request.method === 'project' ? await projectRequest(request.input) :
      request.method === 'model' ? await models.request(request.input) : getRuntime(probe);
    send({ type: 'result', id: request.id, value });
  });
  send({ type: 'ready' });
  for(const id of recoveryProjects)images.resume(projects.context(id));
}
start().catch((error: unknown) => {
  send({ type: 'fatal', error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
