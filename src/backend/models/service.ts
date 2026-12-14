import { imagePreset } from '../../shared/image-capabilities';
import type { Context } from '@earendil-works/pi-ai';
import { z } from 'zod';
import sharp from 'sharp';
import { hasModelList, isImageProtocol, type DiagnosticInput, type DiagnosticEvent, type HostCapability, type HostCapabilityResult, type ModelRequest, type ModelResult, type Provider } from '../../shared/model-config';
import { ModelConfigService, ModelError } from '../config/model-config';
import { OutboundNetwork } from '../network/outbound';
import { ModelAdapter, redactDeltas, requestFailure } from './adapter';
import { chatPreset } from './protocols';
import type { DebugTraces } from './debug-traces';
import { WebSearchService } from '../search/web';

function publicError(error: unknown) {
  if (error instanceof ModelError) return error;
  return new ModelError('internal', '模型操作未完成，请重新查询设置。');
}

const ModelList = z.object({ data: z.array(z.object({ id: z.string().trim().min(1).max(300) })) });
type Capability = (request: HostCapability) => Promise<HostCapabilityResult>;

async function diagnosticContext(input: DiagnosticInput): Promise<Context> {
  const timestamp = Date.now();
  if (input.sample === 'text') return { messages: [{ role: 'user', content: input.prompt, timestamp }] };
  const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#2862d8' } }).png().toBuffer();
  const image = { type: 'image' as const, mimeType: 'image/png', data: png.toString('base64') };
  if (input.sample === 'image') return { messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }, image], timestamp }] };
  return {
    tools: [{ name: 'read_sample', description: 'Read the diagnostic color sample', parameters: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: input.prompt, timestamp },
      {
        role: 'assistant', api: 'openai-responses', provider: 'morpho-responses', model: 'sample', timestamp, stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', id: 'call_sample|fc_sample', name: 'read_sample', arguments: {} }]
      },
      { role: 'toolResult', toolCallId: 'call_sample|fc_sample', toolName: 'read_sample', isError: false, timestamp,
        content: [{ type: 'text', text: '已读取颜色样本。' }, image] }
    ]
  };
}

export class ModelService {
  readonly outbound: OutboundNetwork;
  readonly adapter: ModelAdapter;
  readonly webSearch: WebSearchService;
  private readonly runs = new Map<string, AbortController>();

  constructor(private readonly config: ModelConfigService, private readonly host: Capability,
    private readonly emit: (event: DiagnosticEvent) => void, private readonly timeoutMs = 45_000,
    private readonly options: {
      traces?: DebugTraces;
      beforeFetch?: (target: URL) => void;
      searchFixtureOrigin?: string;
      imageConnectionWarning?: (provider: Provider, modelId?: string) => string | null;
    } = {}) {
    this.outbound = new OutboundNetwork(async url => {
      const result = await host({ type: 'systemProxy', url });
      if (result.kind !== 'proxy') throw new ModelError('proxy', '无法解析系统代理。');
      return result.route;
    }, options.beforeFetch);
    this.adapter = new ModelAdapter(this.outbound, options.traces);
    this.webSearch = new WebSearchService(config, this.outbound, host, options.searchFixtureOrigin);
  }

  private checkRecovery(provider: Provider | undefined, modelId?: string) {
    const warning = provider && this.options.imageConnectionWarning?.(provider, modelId);
    if (warning) throw new ModelError('unretrieved-images', warning);
  }

  private async cancellable<T>(id: string | undefined, run: (signal: AbortSignal) => Promise<T>) {
    if (id && this.runs.has(id)) throw new ModelError('duplicate', '请求标识已在使用。');
    const controller = new AbortController();
    if (id) this.runs.set(id, controller);
    try { return await run(controller.signal); }
    finally { if (id) this.runs.delete(id); }
  }

  private async key(provider: Provider) {
    const result = await this.host({ type: 'credential', provider });
    if (result.kind !== 'credential' || !result.key) {
      const message = result.kind === 'credential' && ['unavailable', 'unreadable'].includes(result.status)
        ? '系统安全存储不可用或凭证无法解密，请重新录入，或选择仅当次使用。'
        : '缺少此服务商的凭证，请先录入。';
      throw new ModelError('credential', message);
    }
    return result.key;
  }

  imageConfig() { return this.config.read(); }

  async imageConnection(profileId: string) {
    const config = this.config.read();
    const profile = config.models.find(model => model.id === profileId);
    const provider = config.providers.find(provider => provider.id === profile?.providerId);
    if (profile?.kind !== 'image' || !provider || !isImageProtocol(provider.protocol)) throw new ModelError('model-unavailable', '请在模型与服务中配置图像生成模型，并选择默认图像模型。');
    return { profile, provider, network: config.network, key: await this.key(provider) };
  }

  async connection(modelId: string | null, auxiliary = false) {
    const config = this.config.read();
    const id = (auxiliary && config.defaults.auxiliary) || modelId || config.defaults.chat;
    const profile = config.models.find(model => model.id === id);
    const provider = config.providers.find(provider => provider.id === profile?.providerId);
    if (profile?.kind !== 'reasoning' || !provider || isImageProtocol(provider.protocol)) throw new ModelError('model-unavailable', '请在模型设置中选择可用的对话模型。');
    return { profile, provider, network: config.network, key: await this.key(provider) };
  }

  async request(request: ModelRequest): Promise<ModelResult> {
    try {
      switch (request.type) {
        case 'get': return { kind: 'config', config: this.config.read() };
        case 'catalog': {
          const provider = this.config.read().providers.find(provider => provider.id === request.providerId);
          return { kind: 'preset', model: !provider ? null : isImageProtocol(provider.protocol) ? imagePreset(provider, request.modelId) : chatPreset(provider, request.modelId) };
        }
        case 'listModels': return { kind: 'modelIds', ids: await this.cancellable(request.requestId, signal => this.list(request.providerId, signal)) };
        case 'testSearch':
          await this.cancellable(request.requestId, signal => this.webSearch.search('Tavily', 1, signal, true));
          return { kind: 'ack' };
        case 'checkImageRecovery': {
          const provider = this.config.read().providers.find(p => p.id === request.providerId && p.credentialRef === request.credentialRef);
          if (!provider) throw new ModelError('invalid-provider', '服务商连接已变更，请刷新设置。');
          this.checkRecovery(provider);
          return { kind: 'ack' };
        }
        case 'diagnose': {
          const input = request.diagnostic;
          if (this.runs.has(input.requestId)) throw new ModelError('duplicate', '诊断请求标识已在使用。');
          const controller = new AbortController();
          this.runs.set(input.requestId, controller);
          void this.diagnose(input, controller).finally(() => this.runs.delete(input.requestId));
          return { kind: 'ack' };
        }
        case 'cancel':
          this.runs.get(request.requestId)?.abort();
          return { kind: 'ack' };
        default: {
          if ('confirmRecovery' in request && request.confirmRecovery) return { kind: 'config', config: this.config.change(request) };
          if (request.type === 'provider' || request.type === 'deleteProvider') {
            const id = request.type === 'provider' ? request.provider.id : request.id;
            const previous = this.config.read().providers.find(provider => provider.id === id);
            if (previous && (request.type === 'deleteProvider' || request.provider.baseUrl !== previous.baseUrl || request.provider.protocol !== previous.protocol))
              this.checkRecovery(previous);
          }
          if (request.type === 'model' || request.type === 'deleteModel') {
            const config = this.config.read();
            const previous = config.models.find(model => model.id === (request.type === 'model' ? request.model.id : request.id));
            if (previous?.kind === 'image' && (request.type === 'deleteModel' || request.model.modelId !== previous.modelId ||
              request.model.providerId !== previous.providerId || request.model.kind !== previous.kind)) {
              this.checkRecovery(config.providers.find(provider => provider.id === previous.providerId), previous.modelId);
            }
          }
          return { kind: 'config', config: this.config.change(request) };
        }
      }
    } catch (error) {
      const { code, message } = publicError(error);
      return { kind: 'error', code, message };
    }
  }

  private async list(providerId: string, cancellation: AbortSignal) {
    const config = this.config.read();
    const provider = config.providers.find(provider => provider.id === providerId);
    if (!provider || !hasModelList(provider.protocol)) throw new ModelError('model-list', '该服务商协议没有已接入的模型目录。');
    const timeout = AbortSignal.timeout(25_000);
    const signal = AbortSignal.any([timeout, cancellation]);
    try {
      const key = await this.key(provider);
      return await this.outbound.withRoute(config.network, signal, async fetch => {
        const response = await fetch(provider.baseUrl + '/models', { headers: { Authorization: 'Bearer ' + key } });
        if (!response.ok) throw requestFailure(response.status);
        const parsed = ModelList.safeParse(await response.json().catch(() => null));
        if (!parsed.success) throw new ModelError('protocol', '模型列表响应格式不兼容，可以手填模型 ID。');
        return [...new Set(parsed.data.data.map(model => model.id).filter(id => !id.includes(key)))];
      });
    } catch (error) {
      if (cancellation.aborted) throw new ModelError('cancelled', '已停止获取模型列表。');
      if (timeout.aborted) throw new ModelError('timeout', '获取模型列表超时。');
      throw error;
    }
  }

  private async diagnose(input: DiagnosticInput, controller: AbortController) {
    const { requestId } = input;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout]);
    let partial = false;
    try {
      const config = this.config.read();
      const profile = config.models.find(model => model.id === input.modelId);
      const provider = config.providers.find(provider => provider.id === profile?.providerId);
      if (profile?.kind !== 'reasoning' || !provider) throw new ModelError('model-unavailable', '请选择已配置的对话模型。');
      if (input.sample !== 'text' && !profile.supportsVision) throw new ModelError('vision-required', '此模型不能接收图片。请切换到支持视觉的模型，输入已保留。');
      const key = await this.key(provider);
      const context = await diagnosticContext(input);
      const received = { text:false, reasoning:false };
      const filter = redactDeltas(key,(type,delta)=>{
        partial=true;this.emit({type,requestId,delta});
      });
      const delta = (type:'text'|'reasoning',chunk:string) => {
        received[type]=true;filter(type,chunk);
      };
      const { message, usage } = await this.adapter.run({ provider, profile, network: config.network, key }, context, {
        signal, thinking: input.thinking,
        maxTokens: input.thinking && provider.protocol === 'anthropic-messages' ? 2048 : 256, onDelta: delta
      });
      if (!received.text) {
        delta('text', message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join(''));
      }
      if (!received.reasoning) {
        delta('reasoning', message.content.flatMap(part => part.type === 'thinking' ? [part.thinking] : []).join(''));
      }
      filter('text', '', true);
      filter('reasoning', '', true);
      const finish = message.stopReason;
      if (finish !== 'stop' && finish !== 'length' && finish !== 'toolUse') throw requestFailure();
      this.emit({ type: 'done', requestId, finish, usage });
    } catch (error) {
      const { code, message } = timeout.aborted
        ? new ModelError('timeout', '模型诊断超时。')
        : controller.signal.aborted ? new ModelError('cancelled', '已停止本地请求。') : publicError(error);
      this.emit({ type: 'error', requestId, code, message, partial });
    }
  }
}
