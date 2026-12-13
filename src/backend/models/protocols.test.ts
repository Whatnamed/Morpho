import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import sharp from 'sharp';
import { canary } from '../../../tests/model-fixtures';
import { endpoint, modelIds, paths, protocolFixture, protocols, signature } from '../../../tests/protocol-fixture';
import { OutboundNetwork } from '../network/outbound';
import { ModelAdapter, type ModelConnection } from './adapter';
import { chatPreset } from './protocols';
import { sanitize } from './debug-traces';

it.each(protocols)('runs %s through the bound transport with paired tools and original pixels', async protocol => {
  const fixture = await protocolFixture();
  const targets: string[] = [];
  const adapter = new ModelAdapter(new OutboundNetwork(async url => { targets.push(url); return 'DIRECT'; }));
  const id = randomUUID(), modelId = modelIds[protocol];
  const connection: ModelConnection = {
    provider: { id, credentialRef: randomUUID(), name: 'fixture', baseUrl: endpoint(fixture.origin, protocol), protocol },
    key: canary, network: { mode: 'system' },
    profile: { id: randomUUID(), providerId: id, kind: 'reasoning', modelId,
      contextWindow: 32000, maxOutputTokens: 4096, supportsVision: true, supportsToolResultImages: true,
      supportsReasoning: true, thinkingLevels: ['low'], promptCacheMode: protocol === 'anthropic-messages' ? 'explicit' : 'implicit' }
  };
  const data = (await sharp({ create: { width: 8, height: 5, channels: 3, background: '#4587ac' } }).png().toBuffer()).toString('base64');
  const image = { type: 'image' as const, data, mimeType: 'image/png' };
  const user = { role: 'user' as const, timestamp: 0, content: [{ type: 'text' as const, text: 'read' }, image] };
  const run = (signal = AbortSignal.timeout(2500)) => adapter.run(connection, { messages: [user] }, { signal, thinking: 'low', sessionId: 'fixture' });
  try {
    const calls = [{ name: 'read_image', args: { n: 1 } }, { name: 'read_image', args: { n: 2 } }];
    fixture.queue.push({ calls });
    const { message, usage } = await run();
    expect(message.stopReason).toBe('toolUse');
    expect(usage).toMatchObject({ input: 12, output: 8, cacheRead: 0, ...(protocol === 'anthropic-messages' ? { cacheWrite: 4 } : { reasoning: 2 }) });
    expect(usage?.total).toBe(protocol === 'anthropic-messages' ? undefined : protocol === 'openai-completions' ? 20 : 22);
    const first = fixture.requests[0], body = first.body;
    expect(first.method).toBe('POST');
    expect(first.url).toBe(paths[protocol]);
    expect(targets).toEqual([fixture.origin + paths[protocol]]);
    expect(JSON.stringify(body)).toContain(data);
    expect(JSON.stringify(body)).not.toContain(canary);
    expect(first.headers.authorization).toBe(protocol === 'openai-completions' ? 'Bearer ' + canary : undefined);
    expect(first.headers['x-api-key']).toBe(protocol === 'anthropic-messages' ? canary : undefined);
    expect(first.headers['x-goog-api-key']).toBe(protocol === 'google-generative-ai' ? canary : undefined);
    if (protocol === 'anthropic-messages') {
      expect(first.headers['anthropic-beta']).toBeUndefined();
      expect(body.thread).toBeUndefined();
      expect(JSON.stringify(body)).toContain('cache_control');
      expect(body.thinking).toBeDefined();
    } else if (protocol === 'openai-completions') expect(body).toMatchObject({ reasoning_effort: 'low', stream_options: { include_usage: true } });
    else expect(body.generationConfig).toMatchObject({ thinkingConfig: { thinkingLevel: 'LOW' } });
    const results = message.content.filter(c => c.type === 'toolCall').map(c => ({
      role: 'toolResult' as const, toolName: c.name, toolCallId: c.id, timestamp: 1, isError: false,
      content: [{ type: 'text' as const, text: 'result-' + c.id }, image]
    }));
    expect(results).toHaveLength(2);
    const follow = () => adapter.run(connection, { messages: [user, message, ...results] }, { signal: AbortSignal.timeout(2500) });
    await follow();
    const wire = fixture.requests[1].body, json = JSON.stringify(wire);
    expect(json.split(data)).toHaveLength(4);
    expect(json).toContain(signature);
    expect(json).not.toContain('No result provided');
    expect(json).toContain('result-call_1');
    if (protocol === 'openai-completions') {
      expect((wire.messages as { role: string }[]).map(m => m.role)).toEqual(['user','assistant','tool','tool','user','user']);
    } else if (protocol === 'google-generative-ai') expect(json.match(/"functionResponse"/g)).toHaveLength(2);
    else expect(json.match(/"tool_result"/g)).toHaveLength(2);
    const trace = JSON.stringify(sanitize(wire, [canary]));
    expect(trace).toContain('"pixels":"omitted"');
    expect(trace).not.toContain(data);
    expect(trace).not.toContain(signature);
    if (protocol === 'openai-completions') {
      fixture.queue.push({ calls: [{ name: 'read_workspace', args: {} }], mode: 'missing-args' });
      await expect(run()).rejects.toMatchObject({ code: 'protocol' });
    }
    connection.provider.credentialRef = randomUUID();
    connection.profile.supportsToolResultImages = false;
    await follow();
    const switched = JSON.stringify(fixture.requests.at(-1)!.body);
    expect(switched).not.toContain(signature);
    expect(switched).not.toContain('private thought');
    expect(switched).toContain('只读工具图像观察');
    expect(switched.split(data)).toHaveLength(4);
    fixture.queue.push({ usage: 'none' }, { usage: 'partial' }, { mode: 'length' });
    expect((await run()).usage).toBeNull();
    expect((await run()).usage).toEqual({ source: 'provider', input: 0 });
    expect((await run()).message.stopReason).toBe('length');
    for (const [mode, code] of [['auth','auth'],['context','context'],['rate','rate-limit'],['server','provider'],['redirect','protocol'],
      ['no-finish','protocol'],['cut','protocol'],['invalid','protocol'],['blocked','protocol'],['empty','protocol']] as const) {
      const before = targets.length;
      fixture.queue.push({ mode, calls: mode === 'invalid' || mode === 'cut' ? calls : undefined });
      await expect(run(), mode).rejects.toMatchObject({ code });
      expect(targets.length).toBe(before + 1);
    }
    if (protocol === 'anthropic-messages') {
      const unsigned = { ...message, content: message.content.map(p =>
        p.type === 'thinking' ? { ...p, thinkingSignature: undefined } : p) };
      await adapter.run({ ...connection, profile: { ...connection.profile, modelId: 'budget-model', maxOutputTokens: 32000 } },
        { messages: [user, unsigned, ...results] }, { thinking: 'low', maxTokens: 4096, signal: AbortSignal.timeout(2500) });
      const request = fixture.requests.at(-1)!.body;
      expect(request).toMatchObject({ max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 } });
      expect(JSON.stringify(request)).not.toContain('private thought');
    }
    const before = targets.length;
    fixture.queue.push({ mode: 'hang' });
    const controller = new AbortController();
    const pending = run(controller.signal);
    await expect.poll(() => fixture.requests.length).toBe(before + 1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    connection.network = { mode: 'http', address: 'proxy.example:443' };
    await expect(run()).rejects.toMatchObject({ code: 'proxy' });
    expect(fixture.requests).toHaveLength(before + 1);
    expect(targets.every(target => target === fixture.origin + paths[protocol])).toBe(true);
    if (protocol === 'google-generative-ai') {
      connection.profile.modelId = '../outside?key=wrong';
      await expect(run()).rejects.toMatchObject({ code: 'invalid-provider' });
    }
    expect(chatPreset(connection.provider, 'gpt-5')).toBeNull();
  } finally { await fixture.close(); }
});
