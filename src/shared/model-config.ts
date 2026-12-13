import { z } from 'zod';

const Id = z.uuid();
const Name = z.string().trim().min(1).max(300);
export const ChatProtocol = z.enum(['openai-responses', 'openai-completions', 'anthropic-messages', 'google-generative-ai']);
export type ChatProtocol = z.infer<typeof ChatProtocol>;
export const Protocol = z.enum([...ChatProtocol.options, 'grsai', 'fal']);
export const isImageProtocol = (protocol: z.infer<typeof Protocol>) => protocol === 'grsai' || protocol === 'fal';
export const hasModelList = (protocol: z.infer<typeof Protocol>) =>
  protocol === 'openai-responses' || protocol === 'openai-completions';
export const geminiModelId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const falBaseUrl = 'https://queue.fal.run';
export const falModelId = 'fal-ai/nano-banana-2';
export function isLoopback(hostname: string) { return ['localhost', '127.0.0.1', '[::1]'].includes(hostname); }
export const Endpoint = z.string().trim().max(2048).transform((raw, ctx) => {
  try {
    const url = new URL(raw);
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) &&
      !url.username && !url.password && !url.search && !url.hash && !/[?#]/.test(raw)) {
      return url.href.replace(/\/+$/, '');
    }
  } catch { /* Report a single actionable validation issue. */ }
  ctx.addIssue({ code: 'custom', message: '请输入 HTTPS Base URL（本机回环可用 HTTP），地址不能包含凭证、查询或片段。' });
  return z.NEVER;
});
const ProxyAddress = z.string().trim().max(512);
export const NetworkProfile = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('system') }),
  z.strictObject({ mode: z.literal('direct') }),
  z.strictObject({ mode: z.literal('http'), address: ProxyAddress }),
  z.strictObject({ mode: z.literal('socks5'), address: ProxyAddress })
]).refine(value => {
  if (!('address' in value)) return true;
  if (!/^(?:\[[\da-f:]+\]|[\w.-]+):[0-9]{1,5}$/i.test(value.address)) return false;
  try { const url = new URL('http://' + value.address); return Number(value.address.split(':').at(-1)) > 0 && Boolean(url.hostname); } catch { return false; }
}, '代理地址应为主机:端口（IPv6 使用方括号）。');
export type NetworkProfile = z.infer<typeof NetworkProfile>;

export const ProviderInput = z.strictObject({ id: Id.optional(), name: Name, protocol: Protocol, baseUrl: Endpoint });
export const Provider = ProviderInput.extend({ id: Id, credentialRef: Id });
export type Provider = z.infer<typeof Provider>;
export const tavily = {
  id: 'e0230055-450f-41c6-bc99-fc0c40c06879',
  credentialRef: 'e76c5546-0192-4742-9a95-ecf99433c8b7',
  protocol: 'tavily',
  baseUrl: 'https://api.tavily.com'
} as const;
export type CredentialConnection = Pick<Provider, 'id' | 'credentialRef' | 'protocol' | 'baseUrl'> | typeof tavily;
const SearchConfig = z.strictObject({
  enabled: z.boolean(), service: z.literal('tavily'), credentialRef: z.literal(tavily.credentialRef), baseUrl: z.literal(tavily.baseUrl)
});

export const Thinking = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const Limit = z.number().int().positive().max(10_000_000);
const ModelFields = { id: Id, providerId: Id, modelId: Name, name: Name.optional() };
export const ModelProfile = z.discriminatedUnion('kind', [
  z.strictObject({
    ...ModelFields, kind: z.literal('reasoning'), contextWindow: Limit, maxOutputTokens: Limit.min(16),
    supportsVision: z.boolean(), supportsToolResultImages: z.boolean(), supportsReasoning: z.boolean(),
    thinkingLevels: z.array(Thinking).max(Thinking.options.length), promptCacheMode: z.enum(['unknown', 'implicit', 'explicit', 'disabled'])
  }),
  z.strictObject({
    ...ModelFields, kind: z.literal('image'),
    edits: z.boolean().nullable(), maxReferences: z.number().int().min(0).max(100).nullable(),
    mask: z.boolean().nullable(), outpaint: z.boolean().nullable(),
    ratios: z.array(Name).max(30), resolutions: z.array(Name).max(30)
  })
]).refine(model => model.kind === 'image' || (
  model.maxOutputTokens <= model.contextWindow && (!model.supportsToolResultImages || model.supportsVision) &&
  (model.supportsReasoning || model.thinkingLevels.length === 0) &&
  new Set(model.thinkingLevels).size === model.thinkingLevels.length
), '模型窗口、视觉或思考档位不一致。');
export type ModelProfile = z.infer<typeof ModelProfile>;
export const inputBudget = (profile: Extract<ModelProfile, { kind: 'reasoning' }>) =>
  profile.contextWindow - Math.min(profile.maxOutputTokens, 4096);
export const autoCompactRatio = 0.72;

export const Defaults = z.strictObject({
  chat: Id.nullable(), auxiliary: Id.nullable(), image: Id.nullable(),
  ratio: Name.nullable(), resolution: Name.nullable()
});
export const ModelConfig = z.strictObject({
  version: z.literal(1), providers: z.array(Provider), models: z.array(ModelProfile),
  defaults: Defaults, network: NetworkProfile, search: SearchConfig.optional()
});
export type ModelConfig = z.infer<typeof ModelConfig>;
export const CredentialStatus = z.enum(['missing', 'saved', 'temporary', 'unavailable', 'unreadable']);
export type CredentialStatus = z.infer<typeof CredentialStatus>;
export const ModelSettings = z.strictObject({ config: ModelConfig, credentials: z.record(Id, CredentialStatus), searchCredential: CredentialStatus.optional() });
export type ModelSettings = z.infer<typeof ModelSettings>;

export const DiagnosticInput = z.strictObject({
  requestId: Id, modelId: Id, prompt: z.string().trim().min(1).max(4000),
  sample: z.enum(['text', 'image', 'tool-image']), thinking: Thinking.optional()
});
export type DiagnosticInput = z.infer<typeof DiagnosticInput>;
export const UsageReport = z.strictObject({
  source: z.literal('provider'), input: z.number().nonnegative().int().optional(), output: z.number().nonnegative().int().optional(),
  total: z.number().nonnegative().int().optional(), cacheRead: z.number().nonnegative().int().optional(),
  cacheWrite: z.number().nonnegative().int().optional(), reasoning: z.number().nonnegative().int().optional()
});
export type UsageReport = z.infer<typeof UsageReport>;
export const DiagnosticEvent = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), requestId: Id, delta: z.string() }),
  z.strictObject({ type: z.literal('reasoning'), requestId: Id, delta: z.string() }),
  z.strictObject({ type: z.literal('done'), requestId: Id, finish: z.enum(['stop', 'length', 'toolUse']), usage: UsageReport.nullable() }),
  z.strictObject({ type: z.literal('error'), requestId: Id, code: z.string(), message: z.string(), partial: z.boolean() })
]);
export type DiagnosticEvent = z.infer<typeof DiagnosticEvent>;

export const ModelRequest = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('get') }),
  z.strictObject({ type: z.literal('provider'), provider: ProviderInput, resetConnection: z.boolean().optional(), clearDefaults: z.boolean().optional(), confirmRecovery: z.boolean().optional() }),
  z.strictObject({ type: z.literal('deleteProvider'), id: Id, clearDefaults: z.boolean().optional(), confirmRecovery: z.boolean().optional() }),
  z.strictObject({ type: z.literal('model'), model: ModelProfile, clearDefaults: z.boolean().optional(), confirmRecovery: z.boolean().optional() }),
  z.strictObject({ type: z.literal('deleteModel'), id: Id, clearDefaults: z.boolean().optional(), confirmRecovery: z.boolean().optional() }),
  z.strictObject({ type: z.literal('checkImageRecovery'), providerId: Id, credentialRef: Id }),
  z.strictObject({ type: z.literal('defaults'), defaults: Defaults }),
  z.strictObject({ type: z.literal('search'), enabled: z.boolean() }),
  z.strictObject({ type: z.literal('testSearch'), requestId: Id }),
  z.strictObject({ type: z.literal('network'), network: NetworkProfile }),
  z.strictObject({ type: z.literal('catalog'), providerId: Id, modelId: Name }),
  z.strictObject({ type: z.literal('listModels'), providerId: Id, requestId: Id.optional() }),
  z.strictObject({ type: z.literal('diagnose'), diagnostic: DiagnosticInput }),
  z.strictObject({ type: z.literal('cancel'), requestId: Id })
]);
export type ModelRequest = z.infer<typeof ModelRequest>;
export const ModelResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('config'), config: ModelConfig }),
  z.strictObject({ kind: z.literal('settings'), settings: ModelSettings }),
  z.strictObject({ kind: z.literal('modelIds'), ids: z.array(Name) }),
  z.strictObject({ kind: z.literal('preset'), model: ModelProfile.nullable() }),
  z.strictObject({ kind: z.literal('ack') }),
  z.strictObject({ kind: z.literal('error'), code: z.string(), message: z.string() })
]);
export type ModelResult = z.infer<typeof ModelResult>;

export const CredentialRequest = z.strictObject({ providerId: Id, action: z.enum(['enter', 'delete']), confirmRecovery: z.boolean().optional() });
export const CredentialSubmission = z.strictObject({
  key: z.string().trim().min(1).max(8192).regex(/^[!-~]+$/), temporary: z.boolean()
});
export const HostCapability = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('credential'), provider: Provider }),
  z.strictObject({ type: z.literal('searchCredential') }),
  z.strictObject({ type: z.literal('systemProxy'), url: z.url() }),
  z.strictObject({ type: z.literal('trashProject'), path: z.string().min(1) })
]);
export type HostCapability = z.infer<typeof HostCapability>;
export const HostCapabilityResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('credential'), status: CredentialStatus, key: z.string().optional() }),
  z.strictObject({ kind: z.literal('proxy'), route: z.string() }),
  z.strictObject({ kind: z.literal('trash'), error: z.string().optional() }),
  z.strictObject({ kind: z.literal('unavailable') })
]);
export type HostCapabilityResult = z.infer<typeof HostCapabilityResult>;
