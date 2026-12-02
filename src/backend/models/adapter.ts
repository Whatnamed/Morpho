import { createAssistantMessageEventStream, type AssistantMessageEvent, getSupportedThinkingLevels, normalizeContext, type AssistantMessage, type Context, type Model, type OpenAIResponsesOptions } from '@earendil-works/pi-ai';
import { stream } from '@earendil-works/pi-ai/api/openai-responses';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { z } from 'zod';
import { Thinking, type ModelProfile, type NetworkProfile, type Provider, type UsageReport } from '../../shared/model-config';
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

export function responsePreset(providerId: string, modelId: string): ReasoningProfile | null {
  const catalog = Object.values(OPENAI_MODELS).find(model => model.id === modelId);
  if (catalog?.api !== 'openai-responses') return null;
  return {
    id: providerId, providerId, modelId, kind: 'reasoning',
    contextWindow: catalog.contextWindow, maxOutputTokens: catalog.maxTokens,
    supportsVision: catalog.input.includes('image'), supportsToolResultImages: false,
    supportsReasoning: catalog.reasoning,
    thinkingLevels: getSupportedThinkingLevels(catalog).flatMap(level => {
      const parsed = Thinking.safeParse(level);
      return parsed.success ? [parsed.data] : [];
    }),
    promptCacheMode: 'implicit'
  };
}

export function convertToLlm(profile: ReasoningProfile, context: Context): Context {
  const messages: Context['messages'] = [];
  for (const message of context.messages) {
    const images = (message.role === 'toolResult' || message.role === 'user') && Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'image') : [];
    if (images.length && !profile.supportsVision) {
      throw new ModelError('vision-required', '此模型不能接收图片。请切换到支持视觉的模型，输入已保留。');
    }
    if (images.length && message.role === 'toolResult' && !profile.supportsToolResultImages) {
      const text = message.content.filter(part => part.type === 'text');
      messages.push({ ...message, content: text.length ? text : [{ type: 'text', text: '图像见紧随此结果的观察消息。' }] });
      messages.push({
        role: 'user', timestamp: message.timestamp,
        content: [{ type: 'text', text: '只读工具图像观察（' + message.toolName + '，调用 ' + message.toolCallId + '）' }, ...images]
      });
    } else {
      messages.push(message);
    }
  }
  return { ...context, messages };
}

const Count = z.number().int().nonnegative().optional().catch(undefined);
const ProviderUsage = z.object({
  input_tokens: Count, output_tokens: Count, total_tokens: Count,
  input_tokens_details: z.object({ cached_tokens: Count, cache_write_tokens: Count, cache_creation_input_tokens: Count }).nullish().catch(undefined),
  output_tokens_details: z.object({ reasoning_tokens: Count }).nullish().catch(undefined)
});
const TerminalEvent = z.object({
  type: z.enum(['response.completed', 'response.incomplete', 'response.failed', 'response.cancelled', 'error']),
  response: z.object({ usage: ProviderUsage.nullish(), error: z.object({ code: z.string().nullish() }).nullish() }).optional(),
  code: z.string().nullish()
});

export function requestFailure(status?: number, code?: string) {
  if (status === 401 || status === 403) return new ModelError('auth', '服务拒绝请求。请检查密钥及模型访问权限。');
  if (status === 404 || code === 'model_not_found') return new ModelError('model-unavailable', '服务找不到指定接口或模型。');
  if (status === 429 || code === 'rate_limit_exceeded' || code === 'insufficient_quota') return new ModelError('rate-limit', '服务限流或额度不足。');
  if (code === 'context_length_exceeded' || code === 'context_window_exceeded') return new ModelError('context', '请求超过模型上下文窗口。');
  if (status === 408 || status === 504) return new ModelError('timeout', '服务响应超时。');
  if (status && status >= 500) return new ModelError('provider', '服务端暂时无法完成请求（HTTP ' + status + '）。');
  return new ModelError('protocol', status && status >= 300 ? '服务拒绝了请求（HTTP ' + status + '）。' : 'Responses 流未正常完成，或服务返回了不兼容的事件。');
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
    return z.object({ error: z.object({ code: z.string() }) }).parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).error.code;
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

function piModel({ profile, provider }: ModelConnection): Model<'openai-responses'> {
    return {
      id: profile.modelId, name: profile.name ?? profile.modelId, api: 'openai-responses',
      provider: 'morpho-responses-' + provider.credentialRef,
      baseUrl: provider.baseUrl, reasoning: profile.supportsReasoning, thinkingLevelMap: { off: null },
      input: profile.supportsVision ? ['text', 'image'] : ['text'],
      cost: zeroCost, contextWindow: profile.contextWindow, maxTokens: profile.maxOutputTokens
    };
}

const reasoningItem = z.object({
  type:z.literal('reasoning'),id:z.string().optional(),encrypted_content:z.string().nullish(),
  summary:z.array(z.object({type:z.literal('summary_text'),text:z.string()})).optional(),
  content:z.array(z.object({type:z.literal('reasoning_text'),text:z.string()})).optional(),
  status:z.enum(['in_progress','completed','incomplete']).optional()
});
export function transcriptAssistant(m: AssistantMessage,key: string): AssistantMessage {
  const {role,api,provider,model,timestamp,stopReason,usage,responseId,thinkingLevel} = m;
  const clean=(value:string)=>value.replaceAll(key,'[已遮盖]');
  const content=m.content.map(part=>{
    if (part.type==='text') return {type:part.type,text:clean(part.text),textSignature:part.textSignature && clean(part.textSignature)};
    if (part.type==='thinking') {
      let signature:string|undefined;
      if (part.thinkingSignature && !part.thinkingSignature.includes(key)) {
        try {const parsed=reasoningItem.safeParse(JSON.parse(part.thinkingSignature));if(parsed.success) signature=JSON.stringify(parsed.data);}
        catch { /* Invalid signatures cannot be replayed as Responses items. */ }
      }
      return {type:part.type,thinking:clean(part.thinking),thinkingSignature:signature,redacted:part.redacted};
    }
    return {type:part.type,id:part.id,name:part.name,arguments:part.arguments,argumentsError:part.argumentsError,thoughtSignature:part.thoughtSignature,namespace:part.namespace};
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
      if (message.content.some(p=>p.type==='toolCall' && JSON.stringify([p.id,p.name,p.arguments,p.argumentsError,p.thoughtSignature,p.namespace]).includes(connection.key))) {
        throw new ModelError('protocol','工具请求含敏感信息，已停止。');
      }
      onUsage(usage);
      events.push({ type:'done', reason:message.stopReason as 'stop'|'length'|'toolUse', message:transcriptAssistant(message,connection.key) });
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
    const projected = convertToLlm(profile, context);
    if (options.thinking && !profile.thinkingLevels.includes(options.thinking)) {
      throw new ModelError('thinking', '该模型档案未声明所选思考档位。');
    }
    if (!key || provider.protocol !== 'openai-responses') throw new ModelError('invalid-provider', '缺少凭证或服务商协议不支持 Responses。');
    options.signal.throwIfAborted();
    const model = piModel(connection);
    return this.outbound.withRoute(network, options.signal, async fetch => {
      let transportError: ModelError | undefined;
      let status: number | undefined;
      let code: string | undefined;
      let usage: UsageReport | null = null;
      let terminal: string | undefined;
      let partial: AssistantMessage | undefined;
      const apiOptions: OpenAIResponsesOptions = {
        apiKey: key, signal: options.signal, maxRetries: 0,
        maxTokens: Math.min(options.maxTokens ?? profile.maxOutputTokens, profile.maxOutputTokens),
        reasoningEffort: options.thinking, cacheRetention: profile.promptCacheMode === 'implicit' ? 'short' : 'none',
        sessionId: profile.promptCacheMode === 'implicit' ? options.sessionId : undefined,
        fetch: async (input, init) => {
          try {
            const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
            if (url !== provider.baseUrl + '/responses') throw new ModelError('protocol', 'SDK 请求目标与已配置的 Responses 端点不一致。');
            if (trace) {
              try { trace.put('wire', typeof init?.body === 'string' ? JSON.parse(init.body) : '[请求正文不可读]'); }
              catch { trace.put('wire', '[请求正文不可读]'); }
              trace.put('http', { prepared: true, accepted: false });
            }
            const response = await fetch(input, init);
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
        onProviderStreamEvent: raw => {
          const event = TerminalEvent.safeParse(raw);
          if (!event.success) return;
          terminal = event.data.type;
          code = event.data.code ?? event.data.response?.error?.code ?? code;
          const reported = event.data.response?.usage;
          if (!reported) return;
          const counts = {
            input: reported.input_tokens, output: reported.output_tokens, total: reported.total_tokens,
            cacheRead: reported.input_tokens_details?.cached_tokens,
            cacheWrite: reported.input_tokens_details?.cache_write_tokens ?? reported.input_tokens_details?.cache_creation_input_tokens,
            reasoning: reported.output_tokens_details?.reasoning_tokens
          };
          if (Object.values(counts).some(value => value !== undefined)) usage = { source: 'provider', ...counts };
        }
      };
      const output = stream(model, normalizeContext(projected), apiOptions);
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
          const counts = usage as UsageReport | null;
          const cacheReadRatio = counts?.input && counts.cacheRead !== undefined && counts.cacheRead <= counts.input
            ? counts.cacheRead / counts.input : undefined;
          trace.put('response', { terminal: terminal ?? null, usage, cacheReadRatio,
            content: message?.content.length ? message.content : partial?.content });
        }
      }
      options.signal.throwIfAborted();
      if (transportError) throw transportError;
      if (!['stop','length','toolUse'].includes(message.stopReason) ||
          (terminal !== 'response.completed' && !(terminal === 'response.incomplete' && message.stopReason === 'length'))) {
        // Pi's raw error can contain echoed headers, inputs or credentials.
        if (status === 200 && /terminated|socket hang up|premature close|ECONNRESET/i.test(message.errorMessage ?? '')) {
          throw new ModelError('network', '连接在 Responses 流结束前中断。');
        }
        throw requestFailure(status, code);
      }
      return { message, usage };
    });
  }
}
