import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canary, httpProxy, modelId, responseFixture, socksProxy, type WireInput } from '../../../tests/model-fixtures';
import { DiagnosticEvent, type DiagnosticInput, type ModelProfile, type NetworkProfile, type Provider } from '../../shared/model-config';
import { ModelConfigService } from '../config/model-config';
import { OutboundNetwork } from '../network/outbound';
import { ModelAdapter } from './adapter';
import { ModelService } from './service';

let fixture: Awaited<ReturnType<typeof responseFixture>>;
let directory: string;
let config: ModelConfigService;
let provider: Provider;
let profile: Extract<ModelProfile, { kind: 'reasoning' }>;
let events: DiagnosticEvent[];
let hasKey: boolean;
let route: string;
let service: ModelService;

beforeEach(async () => {
  fixture = await responseFixture();
  directory = await mkdtemp(join(tmpdir(), 'morpho-model-test-'));
  config = new ModelConfigService(directory);
  provider = config.change({ type: 'provider', provider: { name: 'Fixture', protocol: 'openai-responses', baseUrl: fixture.baseUrl } }).providers[0];
  profile = {
    id: randomUUID(), providerId: provider.id, modelId, kind: 'reasoning',
    contextWindow: 8192, maxOutputTokens: 128,
    supportsVision: true, supportsToolResultImages: true, supportsReasoning: true, thinkingLevels: ['low'], promptCacheMode: 'implicit'
  };
  config.change({ type: 'model', model: profile });
  events = [];
  hasKey = true;
  route = 'DIRECT';
  service = new ModelService(config, async input => input.type === 'credential'
    ? { kind: 'credential', status: hasKey ? 'saved' : 'missing', key: hasKey ? canary : undefined }
    : { kind: 'proxy', route }, event => events.push(DiagnosticEvent.parse(event)), 1200);
});
afterEach(async () => {
  await fixture.close();
  await rm(directory, { recursive: true, force: true });
});

async function start(input: Partial<DiagnosticInput> = {}) {
  const requestId = randomUUID();
  expect(await service.request({
    type: 'diagnose', diagnostic: { requestId, modelId: profile.id, sample: 'text', prompt: 'Inspect fixture', ...input }
  })).toEqual({ kind: 'ack' });
  return requestId;
}
async function terminal(id: string) {
  const get = () => events.find(event => event.requestId === id && (event.type === 'done' || event.type === 'error'));
  await expect.poll(get, { timeout: 3500 }).toBeDefined();
  return get();
}
function lastInput(): WireInput[] { return fixture.requests.at(-1)!.body!.input; }

async function pixels(url?: string) {
  expect(url).toMatch(/^data:image\/png;base64,/);
  const decoded = await sharp(Buffer.from(url!.split(',')[1], 'base64')).raw().toBuffer({ resolveWithObject: true });
  expect(decoded.info).toMatchObject({ width: 256, height: 256, channels: 3 });
  expect([...decoded.data.subarray(0, 3)]).toEqual([40, 98, 216]);
}

describe('PM-05 model wire and global configuration', () => {
  it('loads offline catalog capabilities and keeps enhanced levels tied to the declared profile', async () => {
    expect(await service.request({ type: 'catalog', providerId: provider.id, modelId: 'gpt-5' }))
      .toMatchObject({ kind: 'preset', model: { supportsVision: true, thinkingLevels: ['minimal', 'low', 'medium', 'high'] } });
    expect(await service.request({ type: 'catalog', providerId: provider.id, modelId: 'gpt-5.6-terra' }))
      .toMatchObject({ kind: 'preset', model: { thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'] } });
    expect(await service.request({ type: 'catalog', providerId: provider.id, modelId }))
      .toEqual({ kind: 'preset', model: null });
    expect(await terminal(await start({ thinking: 'max' }))).toMatchObject({ type: 'error', code: 'thinking' });
    expect(fixture.requests).toHaveLength(0);
    config.change({ type: 'model', model: { ...profile, thinkingLevels: ['max'] } });
    expect(await terminal(await start({ thinking: 'max' }))).toMatchObject({ type: 'done' });
    expect(fixture.requests[0].body?.reasoning?.effort).toBe('max');
  });

  it('streams real text and reasoning with raw provider counts, including reported zeroes', async () => {
    const id = await start({ thinking: 'low' });
    expect(await terminal(id)).toMatchObject({ type: 'done', finish: 'stop', usage: {
      source: 'provider', input: 12, output: 5, total: 17, cacheRead: 3, reasoning: 0
    } });
    expect(events.filter(event => event.type === 'text').map(event => event.delta)).toEqual(['fixture ', 'completed']);
    expect(events.find(event => event.type === 'reasoning')).toMatchObject({ delta: 'fixture reasoning' });
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]).toMatchObject({
      url: '/v1/responses', authorization: 'Bearer ' + canary,
      body: { model: modelId, stream: true, store: false, max_output_tokens: 128, reasoning: { effort: 'low', summary: 'auto' } }
    });
    fixture.setUsage({ input_tokens: 0 });
    config.change({ type: 'model', model: { ...profile, supportsReasoning: false, thinkingLevels: [] } });
    expect(await terminal(await start())).toMatchObject({ usage: { source: 'provider', input: 0, output: undefined, cacheRead: undefined } });
    expect(fixture.requests.at(-1)?.body?.reasoning).toBeUndefined();
    fixture.setUsage(undefined);
    expect(await terminal(await start())).toMatchObject({ usage: null });
    const prior = fixture.requests.length;
    expect(await terminal(await start({ thinking: 'xhigh' }))).toMatchObject({ type: 'error', code: 'thinking' });
    expect(fixture.requests).toHaveLength(prior);
    fixture.setMode('echo');
    const echo = await start();
    await terminal(echo);
    expect(events.find(event => event.type === 'text' && event.requestId === echo)).toMatchObject({ delta: '[已遮盖]' });
    expect(JSON.stringify(events)).not.toContain(canary);
  });

  it('preserves actual pixels, native tool pairing and compatibility observation order', async () => {
    expect(await terminal(await start({ sample: 'image' }))).toMatchObject({ type: 'done' });
    const image = lastInput().at(-1)?.content?.find(item => item.type === 'input_image');
    await pixels(image?.image_url);
    expect(await terminal(await start({ sample: 'tool-image' }))).toMatchObject({ type: 'done' });
    const call = lastInput().find(item => item.type === 'function_call');
    const result = lastInput().find(item => item.type === 'function_call_output');
    expect(call?.call_id).toBeTruthy();
    expect(result?.call_id).toBe(call?.call_id);
    expect(result?.output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'input_text', text: '已读取颜色样本。' })]));
    await pixels(Array.isArray(result?.output) ? result.output.find(item => item.type === 'input_image')?.image_url : undefined);
    config.change({ type: 'model', model: { ...profile, supportsToolResultImages: false } });
    expect(await terminal(await start({ sample: 'tool-image' }))).toMatchObject({ type: 'done' });
    const projected = lastInput();
    const index = projected.findIndex(item => item.type === 'function_call_output');
    expect(projected[index]).toMatchObject({ call_id: projected[index - 1].call_id, output: '已读取颜色样本。' });
    expect(projected[index + 1]).toMatchObject({ role: 'user', content: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('read_sample') })]) });
    await pixels(projected[index + 1].content?.find(item => item.type === 'input_image')?.image_url);
    config.change({ type: 'model', model: { ...profile, supportsVision: false, supportsToolResultImages: false } });
    expect(await terminal(await start({ sample: 'image' }))).toMatchObject({ type: 'error', code: 'vision-required' });
    expect(await terminal(await start({ sample: 'tool-image' }))).toMatchObject({ type: 'error', code: 'vision-required' });
    expect(fixture.requests).toHaveLength(3);
    const adapter = new ModelAdapter(new OutboundNetwork(async () => 'DIRECT'));
    await expect(adapter.run({ provider, profile: { ...profile, supportsVision: false }, network: { mode: 'direct' }, key: canary },
      { messages: [{ role: 'user', timestamp: 0, content: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }] },
      { signal: new AbortController().signal })).rejects.toMatchObject({ code: 'vision-required' });
    expect(fixture.requests).toHaveLength(3);
  });

  it('keeps Pi tool output semantics and reports failed, aborted and timed-out streams without replay', async () => {
    fixture.setMode('tool');
    const adapter = new ModelAdapter(new OutboundNetwork(async () => 'DIRECT'));
    const result = await adapter.run({ provider, profile, network: { mode: 'direct' }, key: canary },
      { messages: [{ role: 'user', content: 'Call a tool', timestamp: 0 }] }, { signal: AbortSignal.timeout(1500), sessionId: 'cache-fixture' });
    expect(result.message).toMatchObject({
      stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'read_sample', arguments: { ok: true } }]
    });
    expect(fixture.requests[0]?.body?.prompt_cache_key).toBe('cache-fixture');
    const cases = [
      ['auth', 'auth', false], ['context', 'context', false], ['rate', 'rate-limit', false], ['broken', 'protocol', true], ['abrupt', 'network', true]
    ] as const;
    for (const [mode, code, partial] of cases) {
      fixture.setMode(mode);
      expect(await terminal(await start())).toMatchObject({ type: 'error', code, partial });
    }
    fixture.setMode('hang');
    const id = await start();
    await expect.poll(() => events.some(event => event.requestId === id && event.type === 'text')).toBe(true);
    await service.request({ type: 'cancel', requestId: id });
    expect(await terminal(id)).toMatchObject({ type: 'error', code: 'cancelled', partial: true });
    expect(await terminal(await start())).toMatchObject({ type: 'error', code: 'timeout', partial: true });
    expect(fixture.requests).toHaveLength(8);
    expect(fixture.closed).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(events)).not.toContain(canary);
    hasKey = false;
    expect(await terminal(await start())).toMatchObject({ type: 'error', code: 'credential' });
    expect(fixture.requests).toHaveLength(8);
    hasKey = true;
    fixture.setMode('redirect');
    expect(await terminal(await start())).toMatchObject({ type: 'error', code: 'protocol' });
    expect(fixture.requests).toHaveLength(9);
    expect(fixture.requests.at(-1)?.url).toBe('/v1/responses');
  });

  it('keeps the in-flight route snapshot when settings change and routes list/model through each proxy', async () => {
    const http = await httpProxy();
    const socks = await socksProxy();
    try {
      for (const [network, proxy] of [
        [{ mode: 'http', address: http.address }, http], [{ mode: 'socks5', address: socks.address }, socks],
        [{ mode: 'system' }, http]
      ] as const) {
        route = 'PROXY ' + http.address + '; DIRECT';
        config.change({ type: 'network', network });
        const count = proxy.targets.length;
        expect(await service.request({ type: 'listModels', providerId: provider.id })).toEqual({ kind: 'modelIds', ids: [modelId] });
        fixture.setMode('gate');
        try {
          const id = await start();
          await expect.poll(() => events.some(event => event.requestId === id && event.type === 'text')).toBe(true);
          config.change({ type: 'network', network: { mode: 'direct' } });
          fixture.release();
          expect(await terminal(id)).toMatchObject({ type: 'done' });
        } finally { fixture.release(); }
        expect(proxy.targets.slice(count)).toEqual([fixture.address, fixture.address]);
      }
      fixture.setMode('normal');
      const seen = http.targets.length + socks.targets.length;
      expect(await terminal(await start())).toMatchObject({ type: 'done' });
      expect(http.targets.length + socks.targets.length).toBe(seen);
      const stopped = await httpProxy();
      await stopped.close();
      config.change({ type: 'network', network: { mode: 'http', address: stopped.address } });
      const before = fixture.requests.length;
      expect(await terminal(await start())).toMatchObject({ type: 'error', code: 'proxy' });
      expect(fixture.requests).toHaveLength(before);
      config.change({ type: 'network', network: { mode: 'http', address: 'proxy.example.test:8080' } });
      expect(await terminal(await start())).toMatchObject({ type: 'error', code: 'proxy', message: expect.stringContaining('本机代理') });
      expect(fixture.requests).toHaveLength(before);
      config.change({ type: 'network', network: { mode: 'socks5', address: socks.address } });
      fixture.setMode('hang');
      const cancelled = await start();
      await expect.poll(() => events.some(event => event.requestId === cancelled && event.type === 'text')).toBe(true);
      await service.request({ type: 'cancel', requestId: cancelled });
      expect(await terminal(cancelled)).toMatchObject({ type: 'error', code: 'cancelled' });
      expect(socks.targets.at(-1)).toBe(fixture.address);
    } finally { await Promise.all([http.close(), socks.close()]); }
  });

  it('reuses transport for image and search HTTP shapes, with TLS verification on direct and both proxies', async () => {
    const http = await httpProxy();
    const socks = await socksProxy();
    const outbound = new OutboundNetwork(async () => 'DIRECT');
    const pem = await readFile(new URL('../../../tests/fixtures/pm05-loopback-test-only.pem', import.meta.url), 'utf8');
    const cert = pem.split('-----BEGIN PRIVATE KEY-----')[0].trim();
    const server = createServer({ key: pem, cert }, (_request, reply) => reply.end('TLS fixture'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const tlsUrl = 'https://127.0.0.1:' + (server.address() as AddressInfo).port;
    const trust = getCACertificates();
    const exercise = (network: NetworkProfile, url: string) =>
      outbound.withRoute(network, AbortSignal.timeout(2000), async fetch => (await fetch(url)).text());
    const networks = [{ mode: 'direct' }, { mode: 'http', address: http.address }, { mode: 'socks5', address: socks.address }] as const;
    try {
      for (const network of networks) await expect(exercise(network, tlsUrl)).rejects.toMatchObject({ code: network.mode === 'direct' ? 'network' : 'proxy' });
      setDefaultCACertificates([...trust, cert]);
      for (const network of networks) await expect(exercise(network, tlsUrl)).resolves.toBe('TLS fixture');
      await outbound.withRoute(networks[1], AbortSignal.timeout(2000), async fetch => {
        const image = await fetch('http://' + fixture.address + '/image.png');
        expect(image.headers.get('content-type')).toBe('image/png');
        expect(await sharp(Buffer.from(await image.arrayBuffer())).metadata()).toMatchObject({ width: 4, height: 4 });
      });
      expect(await exercise(networks[2], 'http://' + fixture.address + '/search?q=morpho')).toBe('{"results":["fixture"]}');
      expect(http.targets.at(-1)).toBe(fixture.address);
      expect(socks.targets.at(-1)).toBe(fixture.address);
    } finally {
      setDefaultCACertificates(trust);
      server.closeAllConnections();
      await Promise.all([http.close(), socks.close(), new Promise<void>(resolve => server.close(() => resolve()))]);
    }
  });

  it('keeps replacement bindings and role confirmation explicit, and preserves an invalid config file', async () => {
    config.change({ type: 'defaults', defaults: { chat: profile.id, auxiliary: profile.id, image: null, ratio: null, resolution: null } });
    const providerInput = { id: provider.id, name: provider.name, protocol: provider.protocol, baseUrl: 'http://localhost:4000' };
    const original = await readFile(config.path, 'utf8');
    expect(() => config.change({ type: 'provider', provider: providerInput })).toThrow(/旧凭证/);
    expect(() => config.change({ type: 'provider', provider: providerInput, resetConnection: true })).toThrow(/对话、辅助/);
    expect(() => config.change({ type: 'deleteModel', id: profile.id })).toThrow(/对话、辅助/);
    expect(await readFile(config.path, 'utf8')).toBe(original);
    const changed = config.change({ type: 'provider', provider: providerInput, resetConnection: true, clearDefaults: true });
    expect(changed.defaults).toMatchObject({ chat: null, auxiliary: null });
    expect(changed.providers[0].credentialRef).not.toBe(provider.credentialRef);
    await writeFile(config.path, '{"version":700}');
    expect(await service.request({ type: 'get' })).toMatchObject({ kind: 'error', code: 'config-read' });
    expect(await service.request({ type: 'network', network: { mode: 'direct' } })).toMatchObject({ kind: 'error', code: 'config-read' });
    expect(await readFile(config.path, 'utf8')).toBe('{"version":700}');
  });
});
