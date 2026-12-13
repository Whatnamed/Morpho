import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { withFixture, type LabOptions } from '../../../scripts/agent-lab/fixture';
import { runScenario } from '../../../scripts/agent-lab/scenarios';
import { endpoint, modelIds, protocolFixture } from '../../../tests/protocol-fixture';
import { canary, opaqueCanary } from '../../../tests/model-fixtures';
import { sanitize } from '../models/debug-traces';

const execute = promisify(execFile);
const cli = (...args: string[]) => execute(process.execPath, ['scripts/agent-lab.mjs', ...args], { timeout: 30_000, windowsHide: true });
async function inTemp(work: (directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'morpho-lab-test-'));
  try { await work(root); }
  finally { if (dirname(resolve(root)) === resolve(tmpdir())) await rm(root, { recursive: true, force: true }); }
}

it('runs the independent CLI and reopens its isolated database after process exit', async () => inTemp(async root => {
  const output = ['--output', root];
  await expect(cli('--help')).resolves.toMatchObject({ stdout: expect.stringContaining('payment-recovery') });
  await expect(cli('scripted', '--scenario', 'unknown', ...output)).rejects.toMatchObject({ code: 1 });
  await expect(cli('live', '--loopback', '--max-requests', '3', ...output)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--allow-network') });
  expect(await readdir(root)).toEqual([]);

  await cli('inspect', '--scenario', 'pdf', ...output);
  await cli('inspect', '--scenario', 'history-budget', ...output);
  await cli('scripted', '--scenario', 'all', ...output);
  const results = await Promise.all((await readdir(root)).map(async directory =>
    JSON.parse(await readFile(join(root, directory, 'result.json'), 'utf8'))));
  expect(results).toHaveLength(8);
  expect(results.map(r => r.status)).toEqual(Array(8).fill('PASS'));
  const inspect = results.find(r => r.mode === 'inspect' && r.scenario === 'pdf');
  expect(inspect.result).toMatchObject({ status: 'inspected', usage: null, providerDelivery: null,
    projection: { stable: { role: 'system', toolsAdded: expect.arrayContaining([expect.objectContaining({ name: 'read_material' })]) },
      dynamic: { role: 'user' }, images: [expect.objectContaining({ bytes: expect.any(Number) })] } });
  expect(results.find(r => r.scenario === 'history-budget').result).toMatchObject({ status: 'rejected', code: 'context' });
  const db = new DatabaseSync(join(inspect.root, 'Studio', '.morpho', 'project.sqlite'), { readOnly: true });
  try {
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_deliveries').get()?.n).toBe(0);
  } finally { db.close(); }
  for (const result of results) await expect(readdir(result.observed.traceDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
}), 60_000);

it('counts real loopback Responses including the auxiliary request and preserves failed outcomes in the CLI', async () => inTemp(async root => {
  const args = ['live', '--loopback', '--allow-network', '--compact', '--output', root, '--max-requests'];
  await cli(...args, '5');
  await expect(cli(...args, '4')).rejects.toMatchObject({ code: 1 });
  const results = await Promise.all((await readdir(root)).map(async directory => {
    const report = await readFile(join(root, directory, 'result.json'), 'utf8');
    expect(report).not.toContain(canary);
    const result = JSON.parse(report);
    const traces = await Promise.all((await readdir(result.observed.traceDirectory)).map(name =>
      readFile(join(result.observed.traceDirectory, name), 'utf8')));
    expect(traces.join('')).not.toContain(canary);
    return { result, traces: traces.map(raw => JSON.parse(raw)) };
  }));
  const pass = results.find(({ result }) => result.status === 'PASS')!;
  expect(pass.result.observed).toMatchObject({ requests: 5, blockedRequests: 0, imageFixtureCalls: { posts: 0 } });
  expect(pass.result.result).toMatchObject({ toolClosure: true, compaction: 'session' });
  expect(pass.traces.some(record => record.purpose === 'compaction' && record.http.accepted)).toBe(true);
  expect(pass.traces.some(record => record.tools.some((tool: { tool: string }) => tool.tool === 'skill_read'))).toBe(true);
  const denied = results.find(({ result }) => result.status === 'FAIL')!;
  expect(denied.result.observed).toMatchObject({ requests: 4, blockedRequests: 1, session: { checkpoint: null } });
  expect(denied.traces.find(record => record.purpose === 'compaction')).toMatchObject({
    http: { prepared: true, accepted: false }, outcome: { state: 'failed', code: 'budget' }
  });
}), 30_000);

it('replays opaque reasoning only in the original transcript and sanitizes auxiliary trace content', async () => inTemp(async root => {
  const opts: LabOptions = { root, mode: 'live', scenario: 'responses-loopback', trace: true, signal: AbortSignal.timeout(10_000),
    live: { prompt: 'Review fixture history.', key: canary, model: 'offline-responses', profile: 'vision', thinking: 'low',
      budget: 3, network: { mode: 'direct' }, compact: false } };
  const credential = 'fixture-nested-credential', signature = 'fixture-nested-signature', encrypted = 'fixture-nested-encrypted';
  const pixels = Buffer.from('fixture raw pixels').toString('base64');
  const priorPrompt = JSON.stringify({
    prompt: 'Review the removable shell.',
    material: JSON.stringify({ text: 'Keep the fastening evidence.', apiKey: credential, thoughtSignature: signature,
      encrypted_content: encrypted, image: { type: 'image', mimeType: 'image/png', data: pixels } })
  });
  await withFixture(opts, async f => {
    const responses = f.responseServer!;
    responses.setMode('trace-secrets');
    expect((await f.send({ text: priorPrompt, refs: [] })).kind).toBe('accepted');
    responses.setMode('normal');
    expect((await f.send({ text: 'Keep the latest turn.', refs: [] })).kind).toBe('accepted');
    expect((await f.view()).runs.map(run => run.status)).toEqual(['completed', 'completed']);
    expect(await f.runtime.request({ type: 'compact', projectId: f.projectId, sessionId: f.sessionId }))
      .toMatchObject({ kind: 'session', view: { checkpoint: 2 } });

    expect(responses.requests).toHaveLength(3);
    const sent = responses.requests[2].body?.input.find(item => item.role === 'user')?.content?.find(part => part.type === 'input_text')?.text ?? '';
    const original = JSON.parse(sent);
    expect(original.turns[0].content).toBe(priorPrompt);
    expect(JSON.stringify(responses.requests[1].body)).toContain(opaqueCanary);
    expect(sent).not.toContain(opaqueCanary);
    expect(sent).not.toContain('fixture reasoning');
    expect(original.turns[1].content).toEqual([{ type: 'text', text: expect.stringContaining('fixture.example') }]);

    const summary = await f.summary();
    const records = await Promise.all((await readdir(summary.traceDirectory)).map(async name =>
      JSON.parse(await readFile(join(summary.traceDirectory, name), 'utf8'))));
    const auxiliary = records.find(record => record.purpose === 'compaction');
    expect(auxiliary).toMatchObject({ http: { status: 200, accepted: true }, outcome: { state: 'completed' } });
    const trace = JSON.stringify(records), labOutput = JSON.stringify(sanitize(summary, [canary]));
    for (const excluded of [opaqueCanary, credential, signature, encrypted, pixels, canary]) {
      expect(trace.includes(excluded), 'trace retained excluded fixture data').toBe(false);
      expect(labOutput.includes(excluded), 'Lab output retained excluded fixture data').toBe(false);
    }
    const copied = auxiliary.wire.input.find((item: { role?: string }) => item.role === 'user').content[0].text;
    const sanitized = JSON.parse(copied);
    expect(sanitized.turns[1].content).toEqual([{ type: 'text', text: expect.stringContaining('fixture.example') }]);
    const prompt = JSON.parse(sanitized.turns[0].content);
    expect(prompt.prompt).toBe('Review the removable shell.');
    expect(JSON.parse(prompt.material)).toMatchObject({
      text: 'Keep the fastening evidence.', image: { mimeType: 'image/png', pixels: 'omitted' }
    });
  });
}), 15_000);

it('suspends live Tier 2 and completes a model turn when the trace directory is obstructed', async () => inTemp(async root => {
  const opts: LabOptions = { root, mode: 'live', scenario: 'responses-loopback', trace: true, signal: AbortSignal.timeout(10_000),
    live: { prompt: '草拟生图方案。', key: canary, model: 'offline-responses', profile: 'vision', thinking: null,
      budget: 3, network: { mode: 'direct' }, compact: false } };
  await withFixture(opts, async f => {
    const directory = (await f.summary()).traceDirectory;
    await writeFile(directory, 'occupied');
    f.responseServer!.tool('propose_image', { prompt: '画一张合成概念图', refs: [], count: 1, review: false });
    expect(await runScenario(f, opts, [])).toMatchObject({ run: { status: 'awaiting_approval' } });
    const summary = await f.summary();
    expect(summary.traceError).toContain('调试记录不可用');
    expect(summary.imageFixtureCalls.posts).toBe(0);
    expect(summary.imageOperations[0].status).toBe('pending');
    expect(await readFile(directory, 'utf8')).toBe('occupied');
  });
}), 15_000);

it('GR-04 counts Gemini Lab turns and compaction at the bound model URL', async () => inTemp(async root => {
  const fixture = await protocolFixture();
  const protocol = 'google-generative-ai';
  try {
    const opts: LabOptions = { root, mode: 'live', scenario: 'external-google-generative-ai', trace: true,
      signal: AbortSignal.timeout(10000), live: { protocol, baseUrl: endpoint(fixture.origin, protocol), model: modelIds[protocol],
        prompt: 'Summarize this synthetic brief.', key: canary, budget: 3, profile: 'vision', thinking: null,
        network: { mode: 'direct' }, compact: true } };
    await withFixture(opts, async f => {
      expect(await runScenario(f, opts, [])).toMatchObject({ compaction: 'session' });
      expect(await f.summary()).toMatchObject({ requests: 3, blockedRequests: 0, imageFixtureCalls: { posts: 0 } });
      expect(fixture.requests).toHaveLength(3);
    });
  } finally { await fixture.close(); }
}), 15000);
