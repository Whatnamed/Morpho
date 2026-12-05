import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { tavily, type HostCapability, type HostCapabilityResult } from '../../shared/model-config';
import { ModelError, type ModelConfigService } from '../config/model-config';
import type { OutboundNetwork } from '../network/outbound';

const SearchResponse = z.object({ results: z.array(z.object({
  url: z.string(), title: z.string(), content: z.string(), score: z.number().optional()
})) });
const ExtractResponse = z.object({
  results: z.array(z.object({ url: z.string(), raw_content: z.string().nullable() })),
  failed_results: z.array(z.object({ url: z.string() })).optional()
});

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]
] as const) nonPublic.addSubnet(address, prefix);
nonPublic.addSubnet('2001:db8::', 32, 'ipv6');
nonPublic.addSubnet('2002::', 16, 'ipv6');

function publicLink(raw: string) {
  if (raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    const literal = host.replace(/^\[|\]$/g, '');
    const family = isIP(literal);
    const publicHost = family === 4 ? !nonPublic.check(literal)
      : family === 6 ? /^[23]/.test(literal) && !nonPublic.check(literal, 'ipv6')
        : host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|lan|home|corp|onion|test|invalid)$/.test(host);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !publicHost ||
      [...url.searchParams.keys()].some(key => /(?:auth|token|password|credential|secret|signature|api[_-]?key|^key$)/i.test(key))) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

async function boundedJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelError('protocol', 'Tavily 未返回响应正文。');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 512 * 1024) {
      await reader.cancel();
      throw new ModelError('protocol', 'Tavily 响应超出读取上限。');
    }
    chunks.push(value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown; }
  catch { throw new ModelError('protocol', 'Tavily 返回了无效的 JSON。'); }
}

export class WebSearchService {
  constructor(private readonly config: ModelConfigService, private readonly outbound: OutboundNetwork,
    private readonly host: (request: HostCapability) => Promise<HostCapabilityResult>,
    private readonly fixtureOrigin?: string) {}

  async available() {
    try {
      if (!this.config.read().search?.enabled) return false;
      const credential = await this.host({ type: 'searchCredential' });
      return credential.kind === 'credential' && Boolean(credential.key);
    } catch { return false; }
  }

  private async post(path: 'search' | 'extract', body: Record<string, unknown>, signal: AbortSignal, test = false) {
    const config = this.config.read();
    if (!test && !config.search?.enabled) throw new ModelError('disabled', 'Morpho 联网工具已停用。');
    const credential = await this.host({ type: 'searchCredential' });
    if (credential.kind !== 'credential' || !credential.key) throw new ModelError('credential', '请录入有效的 Tavily 凭证。');
    const key = credential.key;
    if (Object.values(body).some(value => typeof value === 'string' && value.includes(key))) {
      throw new ModelError('invalid', '请求包含 Tavily 凭证。');
    }
    const timeout = AbortSignal.timeout(20_000);
    const origin = this.fixtureOrigin ?? config.search?.baseUrl ?? tavily.baseUrl;
    try {
      return await this.outbound.withRoute(config.network, AbortSignal.any([signal, timeout]), async fetch => {
        const response = await fetch(origin + '/' + path, {
          method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!response.ok) {
          const message = response.status === 401 || response.status === 403 ? 'Tavily 拒绝了凭证。'
            : response.status === 429 ? 'Tavily 请求受限，请检查额度或稍后重试。'
              : `Tavily 请求失败（HTTP ${response.status}）。`;
          throw new ModelError('http', message);
        }
        return { raw: await boundedJson(response), key };
      });
    } catch (error) {
      if (signal.aborted) throw new ModelError('cancelled', '已停止本地联网请求。');
      if (timeout.aborted) throw new ModelError('timeout', 'Tavily 请求超时。');
      if (error instanceof ModelError) throw error;
      throw new ModelError('network', 'Tavily 响应读取中断。');
    }
  }

  async search(query: string, limit: number, signal: AbortSignal, test = false) {
    const { raw, key } = await this.post('search', { query, max_results: limit, search_depth: 'basic' }, signal, test);
    const parsed = SearchResponse.safeParse(raw);
    if (!parsed.success) throw new ModelError('protocol', 'Tavily 搜索响应格式不兼容。');
    return parsed.data.results.slice(0, limit).flatMap(item => {
      const url = !item.url.includes(key) && publicLink(item.url);
      return url ? [{ url, title: item.title.replaceAll(key, '[已隐藏]').slice(0, 240),
        summary: item.content.replaceAll(key, '[已隐藏]').slice(0, 320), score: item.score }] : [];
    });
  }

  async extract(link: string, signal: AbortSignal) {
    const requested = publicLink(link);
    if (!requested) throw new ModelError('invalid', '请使用无认证信息的公开 HTTP(S) 网页域名。');
    const { raw, key } = await this.post('extract', { urls: requested, format: 'markdown', extract_depth: 'basic' }, signal);
    const parsed = ExtractResponse.safeParse(raw);
    if (!parsed.success) throw new ModelError('protocol', 'Tavily 正文响应格式不兼容。');
    const page = parsed.data.results[0];
    const url = page && !page.url.includes(key) && publicLink(page.url);
    const text = url && page.raw_content?.replaceAll(key, '[已隐藏]').trim();
    if (!url || !text) throw new ModelError('unavailable', 'Tavily 未能提取正文。网页可能不可公开访问、需要登录或暂时无法提取。');
    return { url, text: text.slice(0, 4000), truncated: text.length > 4000 };
  }
}
