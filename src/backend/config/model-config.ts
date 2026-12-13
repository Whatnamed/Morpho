import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { falBaseUrl, falModelId, geminiModelId, isImageProtocol, isLoopback, ModelConfig, tavily, type ModelRequest } from '../../shared/model-config';
import { writeAtomicJson } from './atomic-json';

export class ModelError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export type ConfigChange = Extract<ModelRequest, { type: 'provider' | 'deleteProvider' | 'model' | 'deleteModel' | 'defaults' | 'network' | 'search' }>;

function validate(config: ModelConfig) {
  const providers = new Map(config.providers.map(provider => [provider.id, provider]));
  const modelIds = new Set(config.models.map(model => model.id));
  if (providers.size !== config.providers.length || modelIds.size !== config.models.length ||
      new Set(config.providers.map(provider => provider.credentialRef)).size !== config.providers.length ||
      config.providers.some(provider => provider.id === tavily.id || provider.credentialRef === tavily.credentialRef)) {
    throw new ModelError('invalid-config', '配置中存在重复标识。');
  }
  for (const provider of config.providers) {
    if (provider.protocol === 'fal' && provider.baseUrl !== falBaseUrl && !isLoopback(new URL(provider.baseUrl).hostname))
      throw new ModelError('invalid-provider', 'fal Queue 请使用 ' + falBaseUrl + '。');
    if (provider.protocol === 'anthropic-messages' && provider.baseUrl.endsWith('/v1'))
      throw new ModelError('invalid-provider', 'Anthropic Base URL 不含 /v1。');
  }
  for (const model of config.models) {
    const provider = providers.get(model.providerId);
    if (!provider || (model.kind === 'image') !== isImageProtocol(provider.protocol)) {
      throw new ModelError('invalid-provider', '服务商协议与模型类型不匹配。');
    }
    if (provider.protocol === 'google-generative-ai' && !geminiModelId.test(model.modelId))
      throw new ModelError('invalid-provider', '请填写 Gemini 模型 ID，不含 models/ 或请求路径。');
    if (provider.protocol === 'fal' && model.modelId !== falModelId)
      throw new ModelError('invalid-provider', '当前 fal Queue 仅支持 ' + falModelId + '。');
  }
  const { chat, image, auxiliary, ratio, resolution } = config.defaults;
  for (const id of [chat, auxiliary]) {
    if (id && !config.models.some(model => model.id === id && model.kind === 'reasoning')) {
      throw new ModelError('invalid-default', '请选择有效的对话或辅助模型。');
    }
  }
  const imageModel = config.models.find(model => model.id === image && model.kind === 'image');
  if ((image && !imageModel) || (ratio && !(imageModel?.kind === 'image' && imageModel.ratios.includes(ratio))) ||
      (resolution && !(imageModel?.kind === 'image' && imageModel.resolutions.includes(resolution)))) {
    throw new ModelError('invalid-default', '请选择有效的图像模型、比例和分辨率。');
  }
  return config;
}

export class ModelConfigService {
  readonly path: string;
  constructor(directory: string) { this.path = join(directory, 'model-config.json'); }

  read(): ModelConfig {
    try {
      return validate(ModelConfig.parse(JSON.parse(readFileSync(this.path, 'utf8'))));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, providers: [], models: [], defaults: { chat: null, auxiliary: null, image: null, ratio: null, resolution: null }, network: { mode: 'system' } };
      }
      throw new ModelError('config-read', '无法读取模型配置。请修复或恢复 model-config.json 后重新查询。');
    }
  }

  change(request: ConfigChange) {
    const config = this.read();
    const removeDefaults = (ids: Set<string>, confirmed?: boolean) => {
      const affected = (['chat', 'auxiliary', 'image'] as const).filter(role => ids.has(config.defaults[role] ?? ''));
      if (affected.length && !confirmed) {
        const names = { chat: '对话', auxiliary: '辅助', image: '图像' };
        throw new ModelError('clear-defaults', '需要明确清除受影响的默认角色：' + affected.map(role => names[role]).join('、'));
      }
      for (const role of affected) config.defaults[role] = null;
      if (affected.includes('image')) { config.defaults.ratio = null; config.defaults.resolution = null; }
    };
    switch (request.type) {
      case 'provider': {
        const { id, ...fields } = request.provider;
        const index = config.providers.findIndex(provider => provider.id === id);
        const previous = config.providers[index];
        if (id && !previous) throw new ModelError('invalid-provider', '服务商已移除。');
        const targetChanged = previous && (previous.baseUrl !== fields.baseUrl || previous.protocol !== fields.protocol);
        if (targetChanged && !request.resetConnection) {
          throw new ModelError('reset-connection', '连接地址或协议已变更。请确认清除旧凭证，再向新目标录入凭证。');
        }
        if (targetChanged && previous.protocol !== fields.protocol && config.models.some(model => model.providerId === id)) {
          throw new ModelError('invalid-provider', '请先移除此服务商下的模型，再变更协议。');
        }
        const providerId = id ?? randomUUID();
        if (targetChanged) {
          removeDefaults(new Set(config.models.filter(model => model.providerId === providerId).map(model => model.id)), request.clearDefaults);
        }
        const updated = { ...fields, id: providerId, credentialRef: targetChanged || !previous ? randomUUID() : previous.credentialRef };
        if (previous) config.providers[index] = updated;
        else config.providers.push(updated);
        break;
      }
      case 'deleteProvider': {
        removeDefaults(new Set(config.models.filter(model => model.providerId === request.id).map(model => model.id)), request.clearDefaults);
        config.providers = config.providers.filter(provider => provider.id !== request.id);
        config.models = config.models.filter(model => model.providerId !== request.id);
        break;
      }
      case 'model': {
        const model = request.model;
        const index = config.models.findIndex(item => item.id === model.id);
        const previous = config.models[index];
        if (previous && (previous.kind !== model.kind || previous.providerId !== model.providerId || previous.modelId !== model.modelId ||
          (model.kind === 'image' && config.defaults.image === model.id &&
            ((config.defaults.ratio && !model.ratios.includes(config.defaults.ratio)) ||
             (config.defaults.resolution && !model.resolutions.includes(config.defaults.resolution)))))) {
          removeDefaults(new Set([model.id]), request.clearDefaults);
        }
        if (previous) config.models[index] = model;
        else config.models.push(model);
        break;
      }
      case 'deleteModel':
        removeDefaults(new Set([request.id]), request.clearDefaults);
        config.models = config.models.filter(model => model.id !== request.id);
        break;
      case 'defaults': config.defaults = request.defaults; break;
      case 'network': config.network = request.network; break;
      case 'search':
        config.search = { enabled: request.enabled, service: tavily.protocol, credentialRef: tavily.credentialRef, baseUrl: tavily.baseUrl };
        break;
    }
    const next = validate(ModelConfig.parse(config));
    try { writeAtomicJson(this.path, next); }
    catch { throw new ModelError('config-write', '无法保存模型配置，原配置仍保留。'); }
    return next;
  }
}
