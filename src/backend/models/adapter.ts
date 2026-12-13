import { createAssistantMessageEventStream, type AssistantMessageEvent, type AssistantMessage, type Context, type StreamOptions } from '@earendil-works/pi-ai';
import { boundHeaders, modelTarget, nativeToolImages, piModel, streamProtocol } from './protocols';
import { StreamReport } from './stream-report';
import { z } from 'zod';
import { isImageProtocol, Thinking, type ModelProfile, type NetworkProfile, type Provider, type UsageReport } from '../../shared/model-config';
import { ModelError } from '../config/model-config';
import type { OutboundNetwork } from '../network/outbound';
import type { DebugTrace, DebugTraces, TraceScope } from './debug-traces';

export type ReasoningProfile = Extract<ModelProfile, { kind: 'reasoning' }>;
export type ModelConnection = { provider: Provider; profile: ReasoningProfile; network: NetworkProfile; key: string };
type StreamDelta = (type: 'text' | 'reasoning', delta: string) => void;
// A credential can straddle provider chunks. Hold only its possible prefix.
export function redactDeltas(key: string, emit: StreamDelta) {
  const tails = {text:'',reasoning:''};
  return (type: 'text'|'reasoning', chunk:string, flush=false) => {
    let value=(tails[type]+chunk).replaceAll(key,'[已遮盖]');
    let suffix=flush ? 0 : Math.min(key.length-1,value.length);
    while(suffix && !key.startsWith(value.slice(-suffix))) suffix--;
    tails[type]=suffix ? value.slice(-suffix) : '';
    if(suffix) value=value.slice(0,-suffix);
    if(value) emit(type,value);
  };
}
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function convertToLlm(profile: ReasoningProfile, context: Context, protocol: Provider['protocol'] = 'openai-responses'): Context {
  if (isImageProtocol(protocol)) throw new ModelError('invalid-provider', '请选择对话协议。');
  const observations: Context['messages'] = [];
  const messages: Context['messages'] = [];
  for (const message of context.messages) {
    if (message.role !== 'toolResult' && message.role !== 'system' && observations.length) messages.push(...observations.splice(0));
    const images = (message.role === 'toolResult' || message.role === 'user') && Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'image') : [];
    if (images.length && !profile.supportsVision) {
      throw new ModelError('vision-required', '此模型不能接收图片。请切换到支持视觉的模型，输入已保留。');
    }
    if (images.length && message.role === 'toolResult' && !nativeToolImages(protocol, profile)) {
      const text = message.content.filter(part => part.type === 'text');
      messages.push({ ...message, content: text.length ? text : [{ type: 'text', text: '图像见本批工具结果后的观察消息。' }] });
      observations.push({
        role: 'user', timestamp: message.timestamp,
        content: [{ type: 'text', text: '只读工具图像观察（' + message.toolName + '，调用 ' + message.toolCallId + '）' }, ...images]
      });
    } else {
      messages.push(message);
    }
  }
  messages.push(...observations);
  return { ...context, messages };
}

export function requestFailure(status?: number, code?: string) {
  if (status === 401 || status === 403 || ['authentication_error','permission_error','API_KEY_INVALID','UNAUTHENTICATED','PERMISSION_DENIED','invalid_api_key'].includes(code ?? '')) return new ModelError('auth', '服务拒绝请求。请检查密钥及模型访问权限。');
  if (status === 404 || ['model_not_found','not_found_error','NOT_FOUND'].includes(code ?? '')) return new ModelError('model-unavailable', '服务找不到指定接口或模型。');
  if (status === 429 || code === 'rate_limit_exceeded' || ['insufficient_quota','rate_limit_error','RESOURCE_EXHAUSTED'].includes(code ?? '')) return new ModelError('rate-limit', '服务限流或额度不足。');
  if (code === 'context_length_exceeded' || code === 'context_window_exceeded') return new ModelError('context', '请求超过模型上下文窗口。');
  if (status === 408 || status === 504) return new ModelError('timeout', '服务响应超时。');
  if (status && status >= 500) return new ModelError('provider', '服务端暂时无法完成请求（HTTP ' + status + '）。');
  return new ModelError('protocol', status && status >= 300 ? '服务拒绝了请求（HTTP ' + status + '）。' : '模型流未正常完成，或服务返回了不兼容的事件。');
}

async function readProviderErrorCode(response: Response) {
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16_384) return;
      chunks.push(value);
    }
    const { error } = z.object({ error: z.object({
      code: z.unknown().optional(), type: z.string().optional(), status: z.string().optional(), message: z.string().optional(),
      details: z.array(z.object({ reason: z.string().optional() })).optional()
    }) }).parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (error.details?.some(d => d.reason === 'API_KEY_INVALID')) return 'API_KEY_INVALID';
    if (/prompt is too long|exceeds? (?:the )?maximum (?:number of |input )?tokens|exceeds? (?:the )?maximum context length|input token count .*exceeds/i.test(error.message ?? ''))
      return 'context_length_exceeded';
    return typeof error.code === 'string' ? error.code : error.status ?? error.type;
  } catch { return undefined; }
  finally { void reader.cancel().catch(() => undefined); }
}

type AdapterOptions = {
  signal: AbortSignal; thinking?: z.infer<typeof Thinking>; maxTokens?: number; onDelta?: StreamDelta; sessionId?: string; onEvent?: (event: AssistantMessageEvent) => void; onDispatched?: () => void;
  trace?: DebugTrace; traceScope?: TraceScope
};

export interface ModelCompletion {
  message: AssistantMessage;
  usage: UsageReport | null;
}

const reasoningItem = z.object({
  type:z.literal('reasoning'),id:z.string().optional(),encrypted_content:z.string().nullish(),
  summary:z.array(z.object({type:z.literal('summary_text'),text:z.string()})).optional(),
  content:z.array(z.object({type:z.literal('reasoning_text'),text:z.string()})).optional(),
  status:z.enum(['in_progress','completed','incomplete']).optional()
});
const reasoningDetail = z.object({
  id: z.string().nullish(), format: z.string().optional(), index: z.number().int().optional()
});
const completionDetails = z.array(z.discriminatedUnion('type', [
  reasoningDetail.extend({ type: z.literal('reasoning.encrypted'), data: z.string() }),
  reasoningDetail.extend({ type: z.literal('reasoning.summary'), summary: z.string() }),
  reasoningDetail.extend({ type: z.literal('reasoning.text'), text: z.string(), signature: z.string().nullish() })
]));
function thinkingSignature(api: string, raw: string | undefined, key: string) {
  if (!raw || raw.includes(key)) return;
  if (api === 'anthropic-messages') return /^[!-~]+$/.test(raw) ? raw : undefined;
  if (api === 'google-generative-ai') return googleSignature(raw, key);
  if (api === 'openai-completions' && ['reasoning_content','reasoning','reasoning_text'].includes(raw)) return raw;
  try {
    const parsed = (api === 'openai-completions' ? completionDetails : reasoningItem).safeParse(JSON.parse(raw));
    if (parsed.success) return JSON.stringify(parsed.data);
  } catch { /* Malformed opaque items are not replayable. */ }
}
function googleSignature(raw: string | undefined, key: string) {
  return raw && !raw.includes(key) && raw.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(raw) ? raw : undefined;
}

export function transcriptAssistant(m: AssistantMessage,key: string): AssistantMessage {
  const {role,api,provider,model,timestamp,stopReason,usage,responseId,thinkingLevel} = m;
  const clean = (value: string) => value.replaceAll(key, '[已遮盖]');
  const content=m.content.map(part=>{
    if (part.type === 'text') return { type: part.type, text: clean(part.text), textSignature:
      api === 'google-generative-ai' ? googleSignature(part.textSignature, key) :
        api === 'openai-responses' && part.textSignature ? clean(part.textSignature) : undefined };
    if (part.type === 'thinking') return { type: part.type, thinking: clean(part.thinking),
      thinkingSignature: thinkingSignature(api, part.thinkingSignature, key), redacted: part.redacted };
    return { type: part.type, id: part.id, name: part.name, arguments: part.arguments, argumentsError: part.argumentsError,
      thoughtSignature: api === 'google-generative-ai' ? googleSignature(part.thoughtSignature, key) : undefined,
      namespace: part.namespace };
  });
  return {role,api,provider,model,timestamp,stopReason,usage,responseId:responseId && clean(responseId),thinkingLevel,content};
}

export class ModelAdapter {
  constructor(private readonly outbound: OutboundNetwork, private readonly traces?: DebugTraces) {}

  trace({ profile, provider, key }: ModelConnection, scope: TraceScope) {
    return this.traces?.begin(scope, { profileId: profile.id, modelId: profile.modelId,
      providerId: provider.id, protocol: provider.protocol, baseUrl: provider.baseUrl }, key);
  }

  model(connection: ModelConnection) { return piModel(connection); }

  stream(connection: ModelConnection, context: Context, options: AdapterOptions,
    onUsage: (usage: UsageReport | null) => void, onError: (error: ModelError) => void) {
    const events = createAssistantMessageEventStream();
    let partial: AssistantMessage | undefined;
    void this.run(connection, context, { ...options, onEvent: event => {
      if ('partial' in event) { partial = event.partial; events.push(event); }
    } }).then(({ message, usage }) => {
      onUsage(usage);
      events.push({ type:'done', reason:message.stopReason as 'stop'|'length'|'toolUse', message });
    }).catch(error => {
      const failure = error instanceof ModelError ? error : new ModelError('network', '模型流中断。');
      const aborted = options.signal.aborted;
      onError(failure);
      const model = piModel(connection);
      const msg: AssistantMessage = { role: 'assistant', timestamp: Date.now(), api: model.api, model: model.id, provider: model.provider,
        usage: { ...zeroCost, totalTokens: 0, cost: { ...zeroCost, total: 0 } },
        content: partial?.content.filter(part => part.type !== 'toolCall') ?? [], stopReason: aborted ? 'aborted' : 'error', errorMessage: failure.message };
      events.push({ type: 'error', reason: msg.stopReason as 'error' | 'aborted', error: msg });
    });
    return events;
  }

  async run(connection: ModelConnection, context: Context, options: AdapterOptions): Promise<ModelCompletion> {
    const trace = options.trace ?? (options.traceScope && this.trace(connection, options.traceScope));
    try {
      const result = await this.request(connection, context, options, trace);
      trace?.put('outcome', { state: 'completed', finish: result.message.stopReason });
      return result;
    } catch (error) {
      trace?.put('outcome', { state: options.signal.aborted ? 'cancelled' : 'failed',
        code: error instanceof ModelError ? error.code : 'network' });
      throw error;
    } finally {
      if (!options.trace) trace?.finish();
    }
  }

  private async request(connection: ModelConnection, context: Context, options: AdapterOptions, trace?: DebugTrace): Promise<ModelCompletion> {
    const { profile, provider, key, network } = connection;
    const projected = convertToLlm(profile, context, provider.protocol);
    if (options.thinking && !profile.thinkingLevels.includes(options.thinking)) {
      throw new ModelError('thinking', '该模型档案未声明所选思考档位。');
    }
    if (!key) throw new ModelError('credential', '缺少服务商凭证。');
    options.signal.throwIfAborted();
    const model = piModel(connection);
    return this.outbound.withRoute(network, options.signal, async fetch => {
      let transportError: ModelError | undefined;
      let status: number | undefined;
      let code: string | undefined;
      const report = new StreamReport(model.api);
      const target = modelTarget(provider, profile.modelId);
      let sent = false;
      let partial: AssistantMessage | undefined;
      const cache = model.api === 'anthropic-messages' ? profile.promptCacheMode === 'explicit' : profile.promptCacheMode === 'implicit';
      const apiOptions: StreamOptions = {
        disableContinuation: true, transport: 'sse', env: {},
        apiKey: key, signal: options.signal, maxRetries: 0,
        maxTokens: Math.min(options.maxTokens ?? profile.maxOutputTokens, profile.maxOutputTokens),
        cacheRetention: cache ? 'short' : 'none',
        sessionId: cache ? options.sessionId : undefined,
        fetch: async (input, init) => {
          try {
            const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
            if (sent || url !== target || init?.method !== 'POST') throw new ModelError('protocol', 'SDK 请求次数、方法或目标与已绑定的模型端点不一致。');
            const headers = boundHeaders(model.api, key, new Headers(init.headers));
            sent = true;
            if (trace) {
              try { trace.put('wire', typeof init?.body === 'string' ? JSON.parse(init.body) : '[请求正文不可读]'); }
              catch { trace.put('wire', '[请求正文不可读]'); }
              trace.put('http', { prepared: true, accepted: false });
            }
            const response = await fetch(target, { ...init, headers });
            status = response.status;
            trace?.put('http', { prepared: true, status, accepted: response.ok });
            if (response.ok) options.onDispatched?.();
            if (status === 400 || status === 422) code = await readProviderErrorCode(response);
            return response;
          } catch (error) {
            if (error instanceof ModelError) transportError = error;
            throw error;
          }
        },
        onProviderStreamEvent: raw => report.observe(raw)
      };
      const output = streamProtocol(model, projected, apiOptions, options.thinking);
      let message: AssistantMessage | undefined;
      try {
        for await (const event of output) {
          if (trace && 'partial' in event) partial = event.partial;
          options.onEvent?.(event);
          if (event.type === 'text_delta') options.onDelta?.('text', event.delta);
          if (event.type === 'thinking_delta') options.onDelta?.('reasoning', event.delta);
        }
        message = await output.result();
      } finally {
        if (trace) {
          const counts = report.usage;
          const cacheReadRatio = model.api !== 'anthropic-messages' && counts?.input && counts.cacheRead !== undefined && counts.cacheRead <= counts.input
            ? counts.cacheRead / counts.input : undefined;
          trace.put('response', { terminal: report.terminal ?? null, usage: counts, cacheReadRatio,
            content: message?.content.length ? message.content : partial?.content });
        }
      }
      options.signal.throwIfAborted();
      if (transportError) throw transportError;
      if (!report.complete(message)) {
        // Pi's raw error can contain echoed headers, inputs or credentials.
        if (status === 200 && /terminated|socket hang up|premature close|ECONNRESET/i.test(message.errorMessage ?? '')) {
          throw new ModelError('network', '连接在模型流结束前中断。');
        }
        throw requestFailure(status, report.code ?? code);
      }
      if (message.content.some(p => p.type === 'toolCall' && JSON.stringify(p).includes(key))) {
        throw new ModelError('protocol', '工具请求含敏感信息，已停止。');
      }
      return { message: transcriptAssistant(message, key), usage: report.usage };
    });
  }
}
