import { falModelId, isImageProtocol, type ModelProfile, type ModelSettings, type Provider } from './model-config';
import type { ImageParameters } from './images';

const pixels: Record<string, string> = {
  auto: 'auto',
  '1:1': '1024x1024',
  '16:9': '1672x941',
  '9:16': '941x1672',
  '4:3': '1443x1090',
  '3:4': '1090x1443',
  '3:2': '1536x1024',
  '2:3': '1024x1536',
  '5:4': '1408x1120',
  '4:5': '1120x1408',
  '21:9': '1920x832',
  '9:21': '832x1920',
  '1:2': '896x1792',
  '2:1': '1792x896'
};
const bananaRatios = new Set([
  'auto',
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '5:4',
  '4:5',
  '21:9',
  '1:4',
  '4:1',
  '1:8',
  '8:1'
]);
function testedReferences(provider: Provider, modelId: string) {
  if (provider.protocol !== 'grsai' || provider.baseUrl.replace(/\/v1$/, '') !== 'https://grsai.dakka.com.cn') return 0;
  return modelId === 'gpt-image-2.6' ? 1 : modelId === 'nano-banana-2.1' ? 2 : 0;
}
export function imagePreset(provider: Provider, modelId: string): ModelProfile | null {
  if (provider.protocol === 'fal' && modelId === falModelId) return {
    id: provider.id, providerId: provider.id, kind: 'image', modelId,
    edits: true, maxReferences: 8, mask: false, outpaint: false,
    ratios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'], resolutions: ['1K', '2K', '4K']
  };
  if (!testedReferences(provider, modelId)) return null;
  return {
    id: provider.id,
    providerId: provider.id,
    kind: 'image',
    modelId,
    edits: true,
    maxReferences: null,
    mask: false,
    outpaint: false,
    ratios: modelId === 'gpt-image-2.6' ? ['1:1'] : ['4:3', '16:9'],
    resolutions: ['1K']
  };
}
export function referenceCapacity(profile: Extract<ModelProfile, { kind: 'image' }>, provider: Provider) {
  if (!profile.edits || !isImageProtocol(provider.protocol)) return 0;
  if (provider.protocol === 'fal') return Math.min(8, profile.maxReferences ?? 0);
  return profile.maxReferences ?? testedReferences(provider, profile.modelId);
}
export function parameters(
  profile: Extract<ModelProfile, { kind: 'image' }>,
  p: ImageParameters,
  references: number,
  provider: Provider
) {
  if (!profile.ratios.includes(p.ratio) || !profile.resolutions.includes(p.resolution))
    throw new Error('模型档案未启用所选比例或分辨率。');
  if (references > referenceCapacity(profile, provider))
    throw new Error('模型未确认支持这些参考图，请调整模型或档案。');
  if (provider.protocol === 'fal') {
    if (profile.modelId !== falModelId || !bananaRatios.has(p.ratio) || !['1K','2K','4K'].includes(p.resolution))
      throw new Error('fal Nano Banana 2 不支持此模型或参数组合。');
    return { aspect_ratio: p.ratio, resolution: p.resolution, output_format: 'png', num_images: 1, limit_generations: true };
  }
  if (provider.protocol !== 'grsai') throw new Error('图像协议不可用。');
  if (
    ['gpt-image-2', 'gpt-image-2.6'].includes(profile.modelId) &&
    p.resolution === '1K' &&
    Object.hasOwn(pixels, p.ratio)
  )
    return { aspectRatio: pixels[p.ratio], outputFormat: 'png' };
  if (profile.modelId === 'nano-banana-2.1' && bananaRatios.has(p.ratio) && ['1K', '2K', '4K'].includes(p.resolution))
    return { aspectRatio: p.ratio, imageSize: p.resolution };
  throw new Error('异步图像协议尚未支持此模型与参数组合。');
}

export type ImageProfile = Extract<ModelProfile, { kind: 'image' }>;

export function imageSelection(settings: ModelSettings | null | undefined, p: ImageParameters) {
  const profile = settings?.config.models.find(model => model.id === p.profileId);
  const provider = settings?.config.providers.find(item => item.id === profile?.providerId);
  if (!settings || profile?.kind !== 'image' || !provider) return { capacity: 0, ready: false };
  const credential = settings.credentials[provider.id];
  const capacity = referenceCapacity(profile, provider);
  let ready = credential === 'saved' || credential === 'temporary';
  try { parameters(profile, p, 0, provider); }
  catch { ready = false; }
  return { profile, provider, capacity, ready };
}

// No current production endpoint has passed asymmetric composition checks.
export function outpaintMode(): 'fixed' | 'free' {
  return 'fixed';
}

export function outpaintFrames(profile: ImageProfile, provider: Provider, p: ImageParameters) {
  return profile.ratios.flatMap(ratio => {
    if (ratio === 'auto') return [];
    try {
      const fields = parameters(profile, { ...p, ratio }, 1, provider);
      const size = fields.aspectRatio ?? fields.aspect_ratio;
      const [w, h] = size.split(/[x:]/).map(Number);
      return [{ ratio, aspect: w / h }];
    } catch { return []; }
  });
}

export const editorReferenceCount = (capacity: number, guided: boolean) => guided && capacity >= 2 ? 2 : 1;
