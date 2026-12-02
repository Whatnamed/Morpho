import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { canary, responseFixture } from '../../../tests/model-fixtures';
import { ModelAdapter, type ModelConnection } from './adapter';
import { DebugTraces, traceCount, traceLimit, type TraceScope } from './debug-traces';
import { OutboundNetwork } from '../network/outbound';
import { ModelError } from '../config/model-config';

const scope: TraceScope = { projectId: 'project', sessionId: 'session', runId: 'run', step: 1, purpose: 'chat' };
const roots: string[] = [];
async function testDirectory() {
  const root = await mkdtemp(join(tmpdir(), 'morpho-debug-test-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  for (const root of roots.splice(0)) if (dirname(resolve(root)) === resolve(tmpdir())) await rm(root, { recursive: true, force: true });
});

it('records actual Responses wire and joined output, distinguishes HTTP acceptance and failure, and strips secrets', async () => {
  const root = await testDirectory();
  const fixture = await responseFixture();
  let enabled = false, blocked = false;
  const writer = new DebugTraces(root, () => enabled);
  const adapter = new ModelAdapter(new OutboundNetwork(async () => 'DIRECT', () => {
    if (blocked) throw new ModelError('budget', 'No transport.');
  }), writer);
  const provider = { id: 'provider', name: 'Fixture', protocol: 'openai-responses' as const, baseUrl: fixture.baseUrl, credentialRef: 'should-not-appear' };
  const connection: ModelConnection = {
    provider, key: canary, network: { mode: 'direct' },
    profile: { id: 'profile', providerId: provider.id, modelId: 'model', kind: 'reasoning',
      contextWindow: 32000, maxOutputTokens: 1024, supportsVision: true, supportsToolResultImages: false,
      supportsReasoning: true, thinkingLevels: ['low'], promptCacheMode: 'implicit' }
  };
  const pixel = Buffer.alloc(137, 221).toString('base64');
  const context = {
    systemPrompt: 'Actual system text',
    tools: [{ name: 'read_sample', description: 'A tool schema', parameters: { type: 'object', properties: {} } }],
    messages: [{ role: 'user' as const, timestamp: 1,
      content: [{ type: 'text' as const, text: 'Actual user text ' + canary },
        { type: 'image' as const, mimeType: 'image/png', data: pixel }] }]
  };
  const run = (runId: string, signal = AbortSignal.timeout(3000)) =>
    adapter.run(connection, context, { signal, thinking: 'low', traceScope: { ...scope, runId } });
  try {
    await run('default-off');
    await expect(readdir(writer.directory)).rejects.toMatchObject({ code: 'ENOENT' });
    enabled = true;
    fixture.setMode('trace-secrets');
    await run('echo');
    fixture.setMode('auth');
    await expect(run('denied')).rejects.toMatchObject({ code: 'auth' });
    fixture.setMode('normal');
    blocked = true;
    const previous = fixture.requests.length;
    await expect(run('before-send')).rejects.toMatchObject({ code: 'budget' });
    expect(fixture.requests).toHaveLength(previous);
    blocked = false;
    fixture.setUsage(undefined);
    await run('unknown-usage');
    fixture.setMode('hang');
    const controller = new AbortController();
    const cancelled = run('cancelled', controller.signal);
    await expect.poll(() => fixture.requests.length).toBe(previous + 2);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    enabled = false;
    fixture.setMode('normal');
    await run('switched-off');
    const raw = await Promise.all((await readdir(writer.directory)).map(file => readFile(join(writer.directory, file), 'utf8')));
    expect(raw).toHaveLength(5);
    expect(raw.join('')).not.toMatch(/canary-no-real-key|fixture-url-secret|fixture-opaque-secret|data:image|should-not-appear|Do not expose|Bearer /);
    expect(raw.join('')).not.toContain(pixel);
    const traces = Object.fromEntries(raw.map(json => JSON.parse(json)).map(record => [record.runId, record]));
    expect(traces.echo).toMatchObject({
      http: { prepared: true, status: 200, accepted: true },
      wire: { model: 'model', reasoning: { effort: 'low' }, tools: [{ name: 'read_sample' }] },
      response: { terminal: 'response.completed', usage: { source: 'provider', cacheRead: 3 }, cacheReadRatio: 0.25 },
      outcome: { state: 'completed' }
    });
    const wire = JSON.stringify(traces.echo.wire);
    expect(wire).toContain('Actual system text');
    expect(wire).toContain('Actual user text');
    expect(wire).toContain('unknown-at-wire');
    expect(JSON.stringify(traces.echo.response)).toContain('https://fixture.example/image.png');
    expect(traces.denied).toMatchObject({ http: { status: 401, accepted: false }, response: { usage: null }, outcome: { state: 'failed', code: 'auth' } });
    expect(traces['before-send']).toMatchObject({ http: { prepared: true, accepted: false }, outcome: { state: 'failed', code: 'budget' } });
    expect(traces['before-send'].http).not.toHaveProperty('status');
    expect(traces['unknown-usage'].response).toMatchObject({ terminal: 'response.completed', usage: null });
    expect(traces['unknown-usage'].response).not.toHaveProperty('cacheReadRatio');
    expect(traces.cancelled).toMatchObject({ http: { status: 200, accepted: true }, outcome: { state: 'cancelled' } });
  } finally { await fixture.close(); }
});

it('bounds owned traces and reports obstructions while leaving unrelated files and linked directories alone', async () => {
  const root = await testDirectory();
  const writer = new DebugTraces(root, () => true);
  await mkdir(writer.directory);
  await writeFile(join(writer.directory, 'keep.txt'), 'unrelated');
  for (let step = 0; step < traceCount + 2; step++) {
    const trace = writer.begin({ ...scope, step }, {}, canary)!;
    trace.put('wire', { long: '一段测试正文。'.repeat(160_001) });
    trace.tool({ text: 'tool result echoed ' + canary + ' https://example.test/?key=remove-this' });
    trace.finish();
    await delay(2);
  }
  const files = (await readdir(writer.directory)).filter(name => name.endsWith('.json'));
  expect(files).toHaveLength(traceCount);
  const sizes = await Promise.all(files.map(async file => (await stat(join(writer.directory, file))).size));
  expect(Math.max(...sizes)).toBeLessThanOrEqual(traceLimit);
  const latest = await readFile(join(writer.directory, files.sort().at(-1)!), 'utf8');
  expect(latest).toContain('超出调试记录上限');
  expect(latest).not.toMatch(/canary-no-real-key|remove-this/);
  expect(await readFile(join(writer.directory, 'keep.txt'), 'utf8')).toBe('unrelated');

  for (const type of ['file', 'link']) {
    const invalid = new DebugTraces(await testDirectory(), () => true);
    if (type === 'file') await writeFile(invalid.directory, 'untouched');
    else await symlink(writer.directory, invalid.directory, 'junction');
    invalid.begin(scope, {}, canary)!.finish();
    expect(invalid.error).toContain('调试记录不可用');
    expect(invalid.begin(scope, {}, canary)).toBeUndefined();
  }
  expect((await readdir(writer.directory)).filter(name => name.endsWith('.json'))).toEqual(files);
});
