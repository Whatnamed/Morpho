import { getSupportedThinkingLevels, normalizeContext, type Context, type Model, type StreamOptions } from '@earendil-works/pi-ai';
import { stream as responses } from '@earendil-works/pi-ai/api/openai-responses';
import { stream as completions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as messages } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as gemini } from '@earendil-works/pi-ai/api/google-generative-ai';
import { OPENAI_MODELS } from '@earendil-works/pi-ai/providers/openai.models';
import { DEEPSEEK_MODELS } from '@earendil-works/pi-ai/providers/deepseek.models';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';
import { geminiModelId, Thinking, type ChatProtocol, type Provider } from '../../shared/model-config';
import { ModelError } from '../config/model-config';
import type { ModelConnection, ReasoningProfile } from './adapter';

// Pi's OpenAI catalog contains Responses models only. Keep compatible presets scoped to their actual service.
function catalog(provider: Provider, id: string) {
  switch (provider.protocol) {
    case 'openai-responses': return Object.values(OPENAI_MODELS).find(m => m.id === id);
    case 'openai-completions':
      return Object.values(DEEPSEEK_MODELS).find(m => m.id === id && m.baseUrl === provider.baseUrl);
    case 'anthropic-messages': return Object.values(ANTHROPIC_MODELS).find(m => m.id === id);
    case 'google-generative-ai': return Object.values(GOOGLE_MODELS).find(m => m.id === id);
  }
}

export function chatPreset(provider: Provider, modelId: string): ReasoningProfile | null {
  const model = catalog(provider, modelId);
  if (!model || model.api !== provider.protocol) return null;
  const official = provider.baseUrl === model.baseUrl;
  const anthropic = model.api === 'anthropic-messages';
  return {
    id: provider.id, providerId: provider.id, modelId, kind: 'reasoning',
    contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens,
    supportsVision: model.input.includes('image'),
    supportsToolResultImages: official && model.input.includes('image') &&
      (anthropic || (model.api === 'google-generative-ai' && nativeGeminiImages(modelId))),
    supportsReasoning: model.reasoning,
    thinkingLevels: getSupportedThinkingLevels(model).flatMap(level => {
      const parsed = Thinking.safeParse(level);
      return parsed.success ? [parsed.data] : [];
    }),
    promptCacheMode: !official ? 'unknown' : anthropic ? 'explicit' : 'implicit'
  };
}

const nativeGeminiImages = (id: string) => Number(/gemini-(\d+)/i.exec(id)?.[1]) >= 3;
export function nativeToolImages(api: ChatProtocol, profile: ReasoningProfile) {
  return profile.supportsToolResultImages && api !== 'openai-completions' &&
    (api !== 'google-generative-ai' || nativeGeminiImages(profile.modelId));
}

type ChatModel = { [K in ChatProtocol]: Model<K> }[ChatProtocol];
export function piModel({ profile, provider }: ModelConnection): ChatModel {
  const api = provider.protocol;
  const preset = catalog(provider, profile.modelId);
  const base: Omit<ChatModel, 'api' | 'compat'> = {
    id: profile.modelId, name: profile.name ?? profile.modelId, baseUrl: provider.baseUrl,
    provider: 'morpho-' + (api === 'openai-responses' ? 'responses' : api) + '-' + provider.credentialRef,
    reasoning: profile.supportsReasoning, thinkingLevelMap: preset?.thinkingLevelMap ?? { off: null },
    input: profile.supportsVision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: profile.contextWindow, maxTokens: profile.maxOutputTokens
  };
  switch (api) {
    case 'openai-responses': return { ...base, api, thinkingLevelMap: { off: null } };
    case 'openai-completions': {
      const official = provider.baseUrl === 'https://api.openai.com/v1';
      return { ...base, api, compat: {
        supportsStore: official, supportsDeveloperRole: official, supportsFinishReason: true,
        supportsStrictMode: false, maxTokensField: official ? 'max_completion_tokens' : 'max_tokens',
        ...(preset?.api === api ? preset.compat : {})
      } };
    }
    case 'anthropic-messages':
      return { ...base, api, compat: {
        supportsMessageThreads: false, supportsStrictTools: false, supportsEagerToolInputStreaming: false,
        forceAdaptiveThinking: preset?.api === api && preset.compat?.forceAdaptiveThinking === true
      } };
    case 'google-generative-ai': return { ...base, api };
    default: throw new ModelError('invalid-provider', '请选择对话协议。');
  }
}

export function modelTarget(provider: Provider, modelId: string) {
  const base = provider.baseUrl;
  switch (provider.protocol) {
    case 'openai-responses': return base + '/responses';
    case 'openai-completions': return base + '/chat/completions';
    case 'anthropic-messages': return base + '/v1/messages?beta=true';
    case 'google-generative-ai':
      if (!geminiModelId.test(modelId)) break;
      return base + '/models/' + modelId + ':streamGenerateContent?alt=sse';
  }
  throw new ModelError('invalid-provider', '对话协议或模型 ID 无效。');
}

export function boundHeaders(api: ChatProtocol, key: string, headers: Headers) {
  const name = api === 'anthropic-messages' ? 'x-api-key' : api === 'google-generative-ai' ? 'x-goog-api-key' : 'authorization';
  const value = name === 'authorization' ? 'Bearer ' + key : key;
  if (headers.get(name) !== value) throw new ModelError('protocol', 'SDK 鉴权方式与已保存的连接不一致。');
  // Never forward ambient SDK account, organization, or additional authentication headers.
  const result = new Headers({ [name]: value });
  for (const field of ['content-type', 'accept', 'anthropic-version', 'x-goog-api-client']) {
    const value = headers.get(field);
    if (value) result.set(field, value);
  }
  return result;
}

export function streamProtocol(model: ChatModel, context: Context, options: StreamOptions, thinking?: ReasoningProfile['thinkingLevels'][number]) {
  // Pi converts unsigned Anthropic thinking to ordinary assistant text. Never promote
  // private reasoning when a relay omits its signature or it was removed during redaction.
  const transcript = normalizeContext(model.api !== 'anthropic-messages' ? context : {
    ...context, messages: context.messages.map(m => m.role !== 'assistant' ? m : {
      ...m, content: m.content.filter(p => p.type !== 'thinking' || !!p.thinkingSignature)
    })
  });
  if (thinking && (model.api === 'google-generative-ai' || model.api === 'anthropic-messages') &&
      !getSupportedThinkingLevels(model).includes(thinking))
    throw new ModelError('thinking', '此协议无法按所选档位请求思考，请核对模型档案。');
  switch (model.api) {
    case 'openai-responses': return responses(model, transcript, { ...options, reasoningEffort: thinking });
    case 'openai-completions': return completions(model, transcript, { ...options, reasoningEffort: thinking });
    case 'anthropic-messages': {
      if (options.apiKey?.includes('sk-ant-oat')) throw new ModelError('auth', 'Anthropic Messages 需要 API Key，不支持 OAuth。');
      // For budget-based thinking streamSimple adds budget tokens up to model.maxTokens.
      // Keep the total within this request's cap (including the reserved answer space).
      const maxTokens = options.maxTokens ?? model.maxTokens;
      if (thinking && !model.compat?.forceAdaptiveThinking && maxTokens < 2048)
        throw new ModelError('thinking', '此 Anthropic 模型的预算式思考需要至少 2048 个输出 Token。');
      return messages({ ...model, maxTokens }, transcript, { ...options, headers: { 'anthropic-beta': null }, reasoning: thinking });
    }
    case 'google-generative-ai':
      if ([process.env.GOOGLE_GENAI_USE_VERTEXAI, process.env.GOOGLE_GENAI_USE_ENTERPRISE].some(flag => flag?.toLowerCase() === 'true'))
        throw new ModelError('protocol', '当前只支持 Gemini Developer API，请关闭进程的 Vertex / Enterprise 路由。');
      return gemini(model, transcript, { ...options, reasoning: thinking });
  }
}
