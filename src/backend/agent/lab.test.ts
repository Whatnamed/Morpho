import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { withFixture, type LabOptions } from '../../../scripts/agent-lab/fixture';
import { runScenario } from '../../../scripts/agent-lab/scenarios';
import { canary } from '../../../tests/model-fixtures';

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
