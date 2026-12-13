import { ImageRequest, ImageResult } from '../shared/images';
import { SessionRequest, SessionResult } from '../shared/sessions';
import { AssetRequest, AssetResult } from '../shared/assets';
import { SearchRequest, SearchResponse } from '../shared/search';
import { BackupHostRequest, BackupHostResult } from '../shared/backup';
import { ExportHostRequest, ExportHostResult } from '../shared/exports';
import { PreferencesRequest, PreferencesResult } from '../shared/preferences';
import { MemoryRequest, MemoryResult } from '../shared/memory';
import { SkillManagementRequest, SkillManagementResult, SkillOpenRequest, SkillOpenTarget, SkillRequest, SkillResult } from '../shared/skills';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { utilityProcess, type UtilityProcess } from 'electron';
import hostPath from '../backend/entry/host?modulePath';
import { ConnectionState, HostMessage, HostRequest, RuntimeInfo } from '../shared/contracts';
import { ProjectRequest, ProjectResult, type CommandDiscards } from '../shared/projects';
import { type HostCapability, type HostCapabilityResult, ModelRequest, ModelResult } from '../shared/model-config';

export class Backend extends EventEmitter {
  constructor(private readonly capability: (input: HostCapability) => Promise<HostCapabilityResult> = async () => ({ kind: 'unavailable' })) { super(); }

  state: ConnectionState = { status: 'disconnected', message: '后端未连接' };
  private child?: UtilityProcess;
  private connecting?: Promise<void>;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> }>();
  private stopping = false;

  private change(state: ConnectionState) { this.state = ConnectionState.parse(state); this.emit('state', this.state); }
  private rejectPending(message: string) {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
    this.pending.clear();
  }

  connect(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('Application is closing'));
    if (this.connecting) return this.connecting;
    if (this.state.status === 'ready') return Promise.resolve();
    this.connecting = this.launch().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async launch() {
    if (this.child) await this.endChild();
    if (this.stopping) throw new Error('Application is closing');
    this.change({ status: 'connecting', message: '正在连接后端' });
    try {
      await new Promise<void>((resolve, reject) => {
        const env = { ...process.env };
        for (const name of Object.keys(env)) if (/^(?:OPENAI_|ANTHROPIC_|GOOGLE_(?:GENAI_|VERTEX_|GEMINI_|API_KEY$)|GEMINI_API_KEY$)/i.test(name)) delete env[name];
        env.OPENAI_LOG = 'off';
        const child = utilityProcess.fork(hostPath, process.argv.includes('--compatibility-probe') ? ['--compatibility-probe'] : [], { serviceName: 'Morpho Backend', env });
        this.child = child;
        const timer = setTimeout(() => fail('Backend startup timed out'), 15_000);
        const fail = (message: string) => {
          clearTimeout(timer);
          this.rejectPending(message);
          this.change({ status: 'error', message });
          reject(new Error(message));
          child.kill();
        };
        child.on('message', (raw: unknown) => {
          if (this.child !== child) return;
          const parsed = HostMessage.safeParse(raw);
          if (!parsed.success) { fail('Invalid backend response'); return; }
          const message = parsed.data;
          if (message.type === 'ready') {
            clearTimeout(timer);
            if (!this.stopping) this.change({ status: 'ready', message: '后端已连接' });
            resolve();
          } else if (message.type === 'fatal') {
            fail(message.error);
          } else if (message.type === 'change') {
            this.emit('project-change', message.value);
          } else if (message.type === 'saveStatus') {
            this.emit('saveStatus', message);
          } else if (message.type === 'imageEvent') { this.emit('imageEvent',message.value);
          } else if (message.type === 'sessionEvent') {
            this.emit('sessionEvent', message.value);
          } else if (message.type === 'memoryEvent') {
            this.emit('memoryEvent', message.value);
          } else if (message.type === 'skillEvent') {
            this.emit('skillEvent', message.value);
          } else if (message.type === 'diagnostic') {
            this.emit('diagnostic', message.value);
          } else if (message.type === 'capability') {
            void this.capability(message.input).catch(() => ({ kind: 'unavailable' as const })).then(value => {
              if (this.child === child && !this.stopping) {
                child.postMessage(HostRequest.parse({ type: 'capability-result', id: message.id, value }));
              }
            }).catch(() => { /* The child may have exited while resolving the capability. */ });
          } else if (message.type === 'result' || message.type === 'failure') {
            const pending = this.pending.get(message.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(message.id);
            if (message.type === 'result') pending.resolve(message.value);
            else pending.reject(new Error(message.error));
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (this.child !== child) return;
          this.child = undefined;
          this.rejectPending('Backend disconnected');
          if (!this.stopping && this.state.status !== 'error') this.change({ status: 'disconnected', message: `后端已断开（${code}）` });
          reject(new Error(`Backend exited (${code})`));
        });
      });
    } catch (error) {
      if (this.state.status === 'connecting') this.change({ status: 'error', message: String(error) });
      throw error;
    }
  }

  inspectClose(discard: CommandDiscards, projectIds?: string[]) {
    return this.request('inspectClose', { discard, projectIds }).then(value => ProjectResult.parse(value));
  }
  prepareShutdown(discard: CommandDiscards) { return this.request('prepareShutdown', { discard }).then(value=>ProjectResult.parse(value)); }
  image(input:ImageRequest) { return this.request('image',ImageRequest.parse(input)).then(value=>ImageResult.parse(value)); }
  session(input:SessionRequest) { return this.request('session',SessionRequest.parse(input)).then(value=>SessionResult.parse(value)); }
  preferences(input: PreferencesRequest) { return this.request('preferences', PreferencesRequest.parse(input)).then(value => PreferencesResult.parse(value)); }
  memory(input: MemoryRequest) { return this.request('memory', MemoryRequest.parse(input)).then(value => MemoryResult.parse(value)); }
  backup(input: BackupHostRequest) { return this.request('backup', BackupHostRequest.parse(input)).then(value => BackupHostResult.parse(value)); }
  exportFiles(input: ExportHostRequest) { return this.request('export', ExportHostRequest.parse(input)).then(value => ExportHostResult.parse(value)); }
  skills(input: SkillRequest) { return this.request('skills', SkillRequest.parse(input)).then(value => SkillResult.parse(value)); }
  manageSkill(input: SkillManagementRequest) { return this.request('manageSkill', SkillManagementRequest.parse(input)).then(value => SkillManagementResult.parse(value)); }
  openSkill(input: SkillOpenRequest) { return this.request('openSkill', SkillOpenRequest.parse(input)).then(value => SkillOpenTarget.parse(value)); }
  asset(input: AssetRequest): Promise<AssetResult> { return this.request('asset', AssetRequest.parse(input)).then(value => AssetResult.parse(value)); }
  search(input: SearchRequest) { return this.request('search', SearchRequest.parse(input)).then(value => SearchResponse.parse(value)); }
  runtime(): Promise<RuntimeInfo> { return this.request('runtime', {}).then(value => RuntimeInfo.parse(value)); }
  project(input: ProjectRequest): Promise<ProjectResult> { return this.request('project', ProjectRequest.parse(input)).then(value => ProjectResult.parse(value)); }
  model(input: ModelRequest): Promise<ModelResult> { return this.request('model', ModelRequest.parse(input)).then(value => ModelResult.parse(value)); }
  private request(method: Exclude<Extract<HostRequest, { type: 'request' }>['method'], 'shutdown'>, input: unknown): Promise<unknown> {
    if (this.stopping || this.state.status !== 'ready' || !this.child) return Promise.reject(new Error('Backend unavailable'));
    const id = randomUUID();
    const projectType = method==='project' ? (input as ProjectRequest).type : undefined;
    const wait = projectType==='polishEvolution'||projectType==='suggestPresentation' ? 55_000 :
      method==='asset'||method==='image'||method==='session'||(projectType&&['close','remove','sample','list','setCover','placeEvolution','joinDelivery','adoptDelivery','deliveryVersion','htmlText'].includes(projectType)) ? 300_000 :
      method==='manageSkill'||method==='model'&&['listModels','testSearch','checkImageRecovery'].includes((input as ModelRequest).type) ? 30_000 : 5_000;
    return new Promise((resolve, reject) => {
      // This revision may commit after waiting behind a backup. Keep its reply until completion or disconnect.
      const timer = projectType === 'saveHtmlText' || method === 'export' || method === 'backup' || method === 'inspectClose' || method === 'prepareShutdown' ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Backend request timed out'));
      }, wait);
      this.pending.set(id, { resolve, reject, timer });
      try { this.child!.postMessage(HostRequest.parse({ type: 'request', id, method, input })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  private async endChild() {
    const child = this.child;
    if (!child) return false;
    return new Promise<boolean>((resolve, reject) => {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const timer = setTimeout(() => {
        child.kill();
        killTimer = setTimeout(() => reject(new Error('Backend did not exit after termination')), 2_000);
      }, 2_000);
      child.once('exit', code => { clearTimeout(timer); clearTimeout(killTimer); resolve(code === 0); });
      try { child.postMessage(HostRequest.parse({ type: 'request', id: randomUUID(), method: 'shutdown', input: {} })); }
      catch { child.kill(); }
    });
  }

  async stop() {
    this.stopping = true;
    this.change({ status: 'stopping', message: '正在关闭后端' });
    this.rejectPending('Application is closing');
    return this.endChild();
  }
}
