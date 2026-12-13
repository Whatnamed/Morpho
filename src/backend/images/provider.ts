import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import type { ModelService } from '../models/service';
import type { ImageParameters } from '../../shared/images';
import { falModelId, type ModelProfile, type Provider } from '../../shared/model-config';

type Connection = Awaited<ReturnType<ModelService['imageConnection']>>;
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
  if (!profile.edits) return 0;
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
export function namespace(c: Connection) {
  return JSON.stringify([
    c.provider.id,
    c.provider.protocol,
    c.provider.baseUrl,
    c.profile.modelId,
    c.provider.credentialRef,
    createHash('sha256').update(c.provider.credentialRef).update(c.key).digest('hex')
  ]);
}
const taskId = z.string().regex(/^[\w-]{1,160}$/);
const statusSchema = z.object({ id: taskId, status: z.enum(['running', 'failed', 'violation', 'succeeded']) });
export type Receipt = {
  taskId: string;
  remote: 'submitted' | 'failed' | 'succeeded' | 'unknown';
  locator: string | null;
  credits: number | null;
  error: string | null;
};
const maxBytes = 16 * 1024 * 1024;
async function bounded(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new Error('响应超过限制或为空。');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.length) > limit) throw new Error('响应超过大小限制。');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
export async function raster(bytes: Buffer) {
  const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: 'warning' });
  const meta = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(meta.format) || (meta.pages ?? 1) !== 1)
    throw new Error('仅支持静态 PNG、JPEG 或 WebP。');
  await image.stats();
  return meta;
}
type Submission = { prompt: string; images: string[]; fields: ReturnType<typeof parameters> };
type Request = Submission | { id: string };

export function falIdentity(identity: string) {
  return JSON.parse(identity)[1] === 'fal';
}

async function falRequest(c: Connection, fetch: typeof globalThis.fetch, input: Request): Promise<Receipt> {
  const root = c.provider.baseUrl + '/' + falModelId;
  const headers = { Authorization: 'Key ' + c.key };
  const base = { locator: null, credits: null, error: null };
  if (!('id' in input)) {
    const { prompt, images, fields } = input;
    const response = await fetch(root + (images.length ? '/edit' : ''), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'X-Fal-No-Retry': '1',
        'X-Fal-Store-IO': '0', 'X-App-Fal-Disable-Fallback': 'true' },
      body: JSON.stringify({ ...fields, prompt, ...(images.length && { image_urls: images }) })
    });
    if (!response.ok) throw new Error('fal 未确认提交。');
    const receipt = z.object({ request_id: taskId }).parse(JSON.parse((await bounded(response, 65536)).toString()));
    // Do not follow provider-supplied status_url / response_url. Persist the ID before any polling.
    return { ...base, taskId: receipt.request_id, remote: 'submitted' };
  }

  const id = taskId.parse(input.id);
  const url = root + '/requests/' + id;
  const response = await fetch(url + '/status', { headers });
  if (!response.ok) throw new Error('fal 未返回任务状态。');
  const status = z.object({ request_id: z.literal(id), status: z.enum(['IN_QUEUE','IN_PROGRESS','COMPLETED']),
    error: z.string().nullish(), error_type: z.string().nullish() }).parse(JSON.parse((await bounded(response, 65536)).toString()));
  if (status.status !== 'COMPLETED') return { ...base, taskId: id, remote: 'submitted' };
  if (status.error || status.error_type) return { ...base, taskId: id, remote: 'failed', error: 'fal 报告生成失败或已取消。' };

  const result = await fetch(url, { headers });
  if (!result.ok || result.status === 202) throw new Error('fal 未确认生成结果。');
  const payload = z.object({ images: z.tuple([z.object({ url: z.url().max(8192) })]) })
    .safeParse(JSON.parse((await bounded(result, 65536)).toString()));
  if (!payload.success) throw new Error('fal 未返回有效的单图结果。');
  return { ...base, taskId: id, remote: 'succeeded', locator: payload.data.images[0].url };
}

export class ImageProvider {
  constructor(
    private models: ModelService,
    private fixtureOrigin?: string
  ) {}
  async cancel(c: Connection, id: string, signal: AbortSignal) {
    if (c.provider.protocol !== 'fal') throw new Error('该服务商不支持远程取消。');
    await this.models.outbound.withRoute(c.network, AbortSignal.any([signal, AbortSignal.timeout(45000)]), async fetch => {
      const response = await fetch(c.provider.baseUrl + '/' + falModelId + '/requests/' + taskId.parse(id) + '/cancel', {
        method: 'PUT', headers: { Authorization: 'Key ' + c.key }
      });
      if (!response.ok) throw new Error('取消未确认。');
      z.object({ status: z.enum(['CANCELLATION_REQUESTED','ALREADY_COMPLETED']) })
        .parse(JSON.parse((await bounded(response, 65536)).toString()));
    });
  }

  async request(c: Connection, signal: AbortSignal, input: Request): Promise<Receipt> {
    const base = c.provider.baseUrl.replace(/\/v1$/, '') + '/v1/api/';
    const query = 'id' in input;
    return this.models.outbound.withRoute(
      c.network,
      AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      async (fetch) => {
        if (c.provider.protocol === 'fal') return falRequest(c, fetch, input);
        const response = await fetch(base + (query ? 'result?id=' + encodeURIComponent(input.id) : 'generate'), {
          method: query ? 'GET' : 'POST',
          headers: { Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' },
          ...(!query && { body: JSON.stringify({
            model: c.profile.modelId, prompt: input.prompt, images: input.images, ...input.fields, replyType: 'async'
          }) })
        });
        const data: unknown = JSON.parse((await bounded(response, 65536)).toString());
        const parsed = statusSchema.safeParse(data);
        if (!parsed.success && !query && response.ok) {
          const known = z.object({ id: taskId }).parse(data);
          return {
            taskId: known.id,
            remote: 'unknown',
            locator: null,
            credits: null,
            error: '已取得任务 ID，等待查询状态。'
          };
        }
        const result = statusSchema.parse(data);
        if (
          (query && result.id !== input.id) ||
          (!response.ok && !(response.status === 400 && ['failed', 'violation'].includes(result.status)))
        )
          throw new Error('服务商未确认任务状态。');
        const urls = z.object({ results: z.tuple([z.object({ url: z.url().max(8192) })]) }).safeParse(data);
        const usage = z.object({ usage: z.object({ credits: z.number().int().nonnegative() }) }).safeParse(data);
        const remote =
          result.status === 'running' ? 'submitted' : result.status === 'succeeded' ? 'succeeded' : 'failed';
        return {
          taskId: result.id,
          remote,
          locator: remote === 'succeeded' && urls.success ? urls.data.results[0].url : null,
          credits: usage.success ? usage.data.usage.credits : null,
          error:
            remote === 'failed'
              ? '服务商报告生成失败。'
              : remote === 'succeeded' && !urls.success
                ? '服务商已完成，单图结果不可用。'
                : null
        };
      }
    );
  }
  async download(locator: string, signal: AbortSignal, identity: string) {
    const fal = falIdentity(identity);
    const network = this.models.imageConfig().network;
    return this.models.outbound.withRoute(
      network,
      AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      async (fetch) => {
        let url = new URL(locator);
        for (let hop = 0; hop <= 3; hop++) {
          const fixture = this.fixtureOrigin === url.origin && url.protocol === 'http:' && url.hostname === '127.0.0.1';
          const allowed = fal
            ? /^v3[a-z]?\.fal\.media$/.test(url.hostname) && url.pathname.startsWith('/files/')
            : /^file\d+\.aitohumanize\.com$/.test(url.hostname);
          if (
            url.username ||
            url.password ||
            (!fixture && !(url.protocol === 'https:' && !url.port && allowed))
          )
            throw new Error('结果下载地址不在允许的图像主机内。');
          const response = await fetch(url, {
            credentials: 'omit',
            headers: { Accept: 'image/png,image/jpeg,image/webp' }
          });
          if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
            await response.body?.cancel();
            url = new URL(response.headers.get('location')!, url);
            continue;
          }
          const mime = response.headers.get('content-type')?.split(';')[0];
          if (!response.ok || !mime || !['image/png', 'image/jpeg', 'image/webp'].includes(mime))
            throw new Error('下载地址失效或图片类型不受支持。');
          const bytes = await bounded(response, maxBytes);
          const meta = await raster(bytes);
          if ('image/' + meta.format !== mime) throw new Error('结果格式与媒体类型不符。');
          return { bytes, format: meta.format };
        }
        throw new Error('结果下载重定向过多。');
      }
    );
  }
}
