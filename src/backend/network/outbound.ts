import { Agent, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';
import { isLoopback, type NetworkProfile } from '../../shared/model-config';
import { ModelError } from '../config/model-config';

type ResolveProxy = (url: string) => Promise<string>;
type Route = { kind: 'direct' } | { kind: 'http' | 'https' | 'socks5'; address: string };
const tls = { rejectUnauthorized: true };

function systemRoute(result: string): Route {
  // Using the first PAC route avoids retrying a request whose delivery is uncertain.
  const token = result.split(';', 1)[0]?.trim() ?? '';
  if (token === 'DIRECT') return { kind: 'direct' };
  const match = /^(PROXY|HTTPS|SOCKS5) (\S+)$/.exec(token);
  if (match && !/[@/?#]/.test(match[2])) {
    return { kind: match[1] === 'PROXY' ? 'http' : match[1] === 'HTTPS' ? 'https' : 'socks5', address: match[2] };
  }
  throw new ModelError('proxy', '系统返回了不支持的代理路由。请检查系统设置或选择手动代理/直连。');
}

export class OutboundNetwork {
  constructor(private readonly resolveProxy: ResolveProxy, private readonly beforeFetch?: (target: URL) => void) {}

  async withRoute<T>(profile: NetworkProfile, signal: AbortSignal, run: (fetch: typeof globalThis.fetch) => Promise<T>): Promise<T> {
    const agents = new Map<string, Dispatcher>();
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new ModelError('protocol', '出站请求只支持 HTTP(S)。');
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
      const combined = requestSignal ? AbortSignal.any([requestSignal, signal]) : signal;
      combined.throwIfAborted();
      let route: Route;
      if (profile.mode === 'system') {
        try { route = systemRoute(await this.resolveProxy(target.href)); }
        catch (error) {
          combined.throwIfAborted();
          if (error instanceof ModelError) throw error;
          throw new ModelError('proxy', '无法解析目标地址的系统代理。');
        }
      } else if ('address' in profile) {
        route = { kind: profile.mode, address: profile.address };
      } else {
        route = { kind: 'direct' };
      }
      combined.throwIfAborted();
      const address = 'address' in route ? route.kind + '://' + route.address : 'direct';
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (target.protocol === 'http:' && ['authorization', 'x-api-key', 'x-goog-api-key'].some(name => headers.has(name))) {
        if (!isLoopback(target.hostname)) throw new ModelError('protocol', '发送凭证需要 HTTPS 或本机 HTTP。');
        if (route.kind !== 'direct' && !isLoopback(new URL(address).hostname)) {
          throw new ModelError('proxy', '带凭证的本机 HTTP 请求只允许直连或本机代理。');
        }
      }
      this.beforeFetch?.(target);
      try {
        let dispatcher = agents.get(address);
        if (!dispatcher) {
          const socksOptions = { requestTls: tls, pipelining: 1 };
          dispatcher = route.kind === 'direct' ? new Agent({ connect: tls })
            : route.kind === 'socks5' ? new Socks5ProxyAgent(address, socksOptions)
            : new ProxyAgent({ uri: address, requestTls: tls, proxyTls: tls });
          agents.set(address, dispatcher);
        }
        const options = { ...init, dispatcher, signal: combined, redirect: 'manual' };
        // Node fetch uses Undici's runtime dispatcher protocol even when its bundled types differ.
        return await globalThis.fetch(input, options as unknown as RequestInit);
      } catch {
        combined.throwIfAborted();
        if (route.kind !== 'direct') throw new ModelError('proxy', '代理请求失败。请检查代理地址、连接、认证和证书。');
        throw new ModelError('network', '无法连接目标，或连接在收到响应前中断。');
      }
    };
    try { return await run(fetch); }
    finally { await Promise.all([...agents.values()].map(agent => agent.destroy())); }
  }
}
