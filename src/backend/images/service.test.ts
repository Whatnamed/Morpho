import { beforeEach, afterEach, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, readdir, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import { AssetService } from '../assets/service';
import { ModelConfigService } from '../config/model-config';
import { ModelService } from '../models/service';
import { ImageService } from './service';
import { MemoryService } from '../memory/service';
import { imageFixture } from '../../../tests/image-fixture';
import { canary, httpProxy } from '../../../tests/model-fixtures';
import { ImageRequest, type ImageEvent, type ImageParameters } from '../../shared/images';
import { PREVIOUS_REVISION_PURPOSE, type CanvasPoint } from '../../shared/projects';
import { applicationId, initialSchema, projectMigrations } from '../storage/database';
import { insertPlan } from './store';

let root: string,
  projects: ProjectService,
  assets: AssetService,
  models: ModelService,
  config: ModelConfigService,
  projectId: string,
  images: ImageService,
  fixture: Awaited<ReturnType<typeof imageFixture>>,
  params: ImageParameters,
  key: string;
const p = () => projects.context(projectId);
const rows = (table: string) =>
  p()
    .db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid')
    .all();
const request = async (r: ImageRequest) => {
  const v = await images.request(r);
  if (v.kind === 'imageError') throw new Error(v.message);
  return v;
};
const direct = (count = 1, operationId: string = randomUUID(), instanceId?: string, workPoint?: CanvasPoint) =>
  request({ type: 'direct', projectId, operationId, prompt: '青色外壳', instanceId, workPoint, parameters: { ...params, count } });
const results = async (n: number) =>
  expect.poll(() => rows('image_results').length, { timeout: 8000, interval: 25 }).toBe(n);
const recover = (id: string) => request({ type: 'recover', projectId, attemptId: id });
function wire(emit: (event: ImageEvent) => void = () => {}) {
  assets = new AssetService(projects);
  images = new ImageService(projects, assets, models, emit, fixture.origin, 30);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-paid-test-'));
  projects = new ProjectService(join(root, 'catalog'));
  const opened = await projects.request({ type: 'create', parent: root, name: 'Studio' });
  if (!opened.ok) throw new Error();
  projectId = opened.value.project!.id;
  fixture = await imageFixture();
  key = canary;
  config = new ModelConfigService(projects.dataDirectory);
  const provider = config.change({
    type: 'provider',
    provider: { name: 'Fixture', protocol: 'grsai', baseUrl: fixture.origin }
  }).providers[0];
  const profile = {
    id: randomUUID(),
    providerId: provider.id,
    modelId: 'gpt-image-2.6',
    kind: 'image' as const,
    edits: true,
    maxReferences: 2,
    ratios: ['1:1', '16:9'],
    resolutions: ['1K'],
    mask: null,
    outpaint: null
  };
  config.change({ type: 'model', model: profile });
  config.change({ type: 'network', network: { mode: 'direct' } });
  models = new ModelService(
    config,
    async () => ({ kind: 'credential', key, status: 'temporary' }),
    () => {}, undefined,
    { imageConnectionWarning: (provider, modelId) => projects.imageConnectionWarning(provider, modelId) }
  );
  params = { profileId: profile.id, ratio: '1:1', resolution: '1K', count: 1 };
  wire();
});
afterEach(async () => {
  await Promise.allSettled(projects.connections().map((p) => images.pause(p)));
  await projects.shutdown();
  await fixture.close();
  await rm(root, { recursive: true, force: true });
});
it('V01 migrates v5 in place and rejects injected IPC fields', async () => {
  const path = p().info.path;
  await projects.request({ type: 'close', projectId });
  const file = join(path, '.morpho', 'project.sqlite');
  await unlink(file);
  const old = new DatabaseSync(file);
  old.exec(initialSchema + projectMigrations.filter(migration => migration.version <= 5).map(migration => migration.sql).join(''));
  old.prepare('INSERT INTO project VALUES (?,?)').run(projectId, 'Studio');
  old.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=5`);
  old.close();
  expect(await projects.request({ type: 'open', path, expectedId: projectId })).toMatchObject({
    ok: true,
    value: { project: { schemaVersion: 12 } }
  });
  expect(rows('image_operations')).toEqual([]);
  expect(
    ImageRequest.safeParse({ type: 'approve', projectId, operationId: randomUUID(), parameters: params, key: 'no' })
      .success
  ).toBe(false);
});
it('PM-16 guards a connection change with the original closed project ledger', async () => {
  const [provider] = config.read().providers;
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  await images.pause(p());
  p().db.exec("UPDATE image_attempts SET remote='unknown'");
  const before = rows('image_attempts');
  const path = p().info.path;
  const request = { type: 'provider', provider: {
    id: provider.id, protocol: provider.protocol, name: provider.name, baseUrl: provider.baseUrl.replace('127.0.0.1', 'localhost')
  }, resetConnection: true } as const;
  expect(await models.request(request)).toMatchObject({ kind: 'error', code: 'unretrieved-images' });
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  const warning = await models.request(request);
  expect(warning).toMatchObject({ kind: 'error', code: 'unretrieved-images', message: expect.stringContaining('「Studio」1 项（含提交状态未知）') });
  expect(JSON.stringify(warning)).not.toContain(provider.baseUrl);
  expect(config.read().providers[0]).toEqual(provider);

  const unrelated = config.change({ type: 'provider', provider: {
    protocol: 'grsai', name: 'Different provider', baseUrl: provider.baseUrl
  } }).providers[1];
  expect(await models.request({ type: 'deleteProvider', id: unrelated.id })).toMatchObject({ kind: 'config' });
  const moved = join(root, 'moved');
  await rename(path, moved);
  try {
    expect(await models.request(request)).toMatchObject({ kind: 'error', code: 'unretrieved-images', message: expect.stringContaining('无法核对') });
  } finally { await rename(moved, path); }

  const queries = fixture.queries.length;
  expect(await models.request({ ...request, confirmRecovery: true })).toMatchObject({ kind: 'config' });
  expect(config.read().providers[0].credentialRef).not.toBe(provider.credentialRef);
  await projects.request({ type: 'open', path });
  expect(rows('image_attempts')).toEqual(before);
  images.resume(p());
  await expect.poll(() => String(rows('image_attempts')[0].error ?? '')).toContain('原服务商');
  expect(fixture.queries).toHaveLength(queries);
  expect(fixture.posts).toHaveLength(1);
});
it('PM-10 checks the current recovery entry before every new submission and can still recover the original task', async () => {
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const original = rows('image_attempts')[0];
  const path = p().info.path, index = join(projects.dataDirectory, 'projects.json');
  const registered = JSON.parse(await readFile(index, 'utf8'));
  await images.pause(p());
  p().db.prepare("UPDATE image_attempts SET remote='unknown' WHERE id=?").run(original.id);
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  await writeFile(index, '{broken index');
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true, value: { project: { id: projectId } } });
  wire();

  const operationId = randomUUID();
  const slotFor = (operationId: string) => rows('image_slots').find(s => s.operationId === operationId);
  await direct(1, operationId);
  await expect.poll(() => slotFor(operationId)?.error).toContain('无法读取项目目录');

  const sessionId = randomUUID(), runId = randomUUID(), proposal = randomUUID();
  const db = p().db;
  db.prepare("INSERT INTO sessions(id,projectId,name,selected,updated) VALUES(?,?,'Fixture',1,0)").run(sessionId, projectId);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,0,'awaiting_approval')").run(runId, sessionId);
  db.prepare('INSERT INTO session_entries VALUES(?,1,?,?)').run(sessionId, runId, JSON.stringify({
    message: { role: 'toolResult', toolName: 'propose_image', details: { operationId: proposal } }
  }));
  insertPlan(db, proposal, projectId, { prompt: 'Approved fixture', parameters: params, refs: [], review: false }, sessionId, runId);
  await request({ type: 'approve', projectId, operationId: proposal, parameters: params });
  await expect.poll(() => slotFor(proposal)?.error).toContain('无法读取项目目录');

  await writeFile(index, '[]');
  const slotId = String(slotFor(operationId)?.id);
  await request({ type: 'continue', projectId, slotId });
  await expect.poll(() => slotFor(operationId)?.error).toContain('项目尚未登记');

  await writeFile(index, JSON.stringify([{ ...registered[0], path: root }]));
  await request({ type: 'regenerate', projectId, attemptId: String(original.id) });
  await expect.poll(() => rows('image_slots')[0].error).toContain('登记路径与当前项目不一致');
  expect(rows('image_attempts')).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);

  await writeFile(index, '{broken index');
  fixture.outcomes.set(String(original.taskId), 'succeeded');
  await recover(String(original.id));
  await results(1);
  expect(fixture.queries.at(-1)).toBe(original.taskId);
  expect(fixture.posts).toHaveLength(1);

  await writeFile(index, '[]');
  expect(await projects.request({ type: 'open', path })).toMatchObject({ ok: true });
  fixture.setNext('succeeded');
  await request({ type: 'continue', projectId, slotId });
  await results(2);
  expect(fixture.posts).toHaveLength(2);
  expect(slotFor(operationId)?.error).toBeNull();
});
it('V02/V03/V05/V09 sends approved singles once, saves equal bytes independently, undo/redo and places candidates locally', async () => {
  const proxy = await httpProxy();
  try {
    config.change({ type: 'network', network: { mode: 'http', address: proxy.address } });
    const id = randomUUID();
    await Promise.all([direct(2, id), direct(2, id)]);
    await results(2);
    expect(fixture.posts).toHaveLength(2);
    expect(fixture.posts[0]).toMatchObject({
      model: 'gpt-image-2.6',
      aspectRatio: '1024x1024',
      replyType: 'async',
      images: []
    });
    expect(proxy.targets.length).toBeGreaterThan(0);
    expect(fixture.downloads).toEqual([undefined, undefined]);
    expect(rows('instances')).toHaveLength(2);
    expect(rows('assets')).toHaveLength(2);
    await projects.request({ type: 'command', projectId, command: { type: 'undo' } });
    await recover(String(rows('image_attempts')[1].id));
    expect(rows('instances').filter((i) => !i.removed)).toHaveLength(1);
    await projects.request({ type: 'command', projectId, command: { type: 'redo' } });
    const old = config.read().models[0];
    if (old.kind !== 'image') throw new Error();
    const banana = { ...old, id: randomUUID(), modelId: 'nano-banana-2.1', resolutions: ['2K'] };
    config.change({ type: 'model', model: banana });
    params = { profileId: banana.id, resolution: '2K', ratio: '16:9', count: 3 };
    await direct(3, randomUUID(), String(rows('instances')[0].id));
    await results(5);
    expect(fixture.posts[2]).toMatchObject({
      model: 'nano-banana-2.1',
      aspectRatio: '16:9',
      imageSize: '2K',
      images: ['data:image/png;base64,' + fixture.bytes.toString('base64')]
    });
    expect(rows('instances')).toHaveLength(2);
    expect(rows('revision_inputs')).toHaveLength(3);
    const a = String(rows('image_attempts')[2].id);
    await request({ type: 'place', attemptId: a, projectId });
    await request({ type: 'place', attemptId: a, projectId });
    expect(rows('instances')).toHaveLength(3);
    expect(fixture.posts).toHaveLength(5);
  } finally {
    await proxy.close();
  }
});
it('V04 intent failure sends nothing and response loss requires an explicit new attempt', async () => {
  p().db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON image_attempts BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await direct();
  await expect.poll(() => p().info.saveError).toBeTruthy();
  expect(fixture.posts).toHaveLength(0);
  p().db.exec('DROP TRIGGER disk_full');
  fixture.setNext('lost');
  await request({ type: 'continue', projectId, slotId: String(rows('image_slots')[0].id) });
  await expect.poll(() => rows('image_attempts')[0]?.remote).toBe('unknown');
  const id = String(rows('image_attempts')[0].id);
  await recover(id);
  expect(fixture.posts).toHaveLength(1);
  fixture.setNext('succeeded');
  await request({ type: 'regenerate', projectId, attemptId: id });
  await results(1);
  expect(rows('image_attempts')).toHaveLength(2);
  expect(fixture.posts).toHaveLength(2);
});

it('PM-11 reads real generation, memory and sources through repeated manual title revisions', async () => {
  const memory = new MemoryService(projects);
  const saved = memory.request({ type: 'save', projectId, expectedVersion: 0, content: '原始设计记忆' });
  if (!saved.ok || !saved.value.state?.revisionId) throw new Error('Missing fixture memory');
  const old = saved.value.state;
  const memoryRef = { memoryRevisionId: old.revisionId, memoryVersion: old.version, coverage: 'full' as const,
    deliveredChars: old.content.length, totalChars: old.content.length };
  await direct();
  await results(1);
  const source = p().workspace.canvas().nodes[0];
  const prompt = '按参考图片生成样图';
  await images.generate(p(), randomUUID(), { prompt, parameters: params, review: false, memory: memoryRef, refs: [{
    objectId: source.objectId, revisionId: source.revisionId, assetId: source.primaryAsset!.id,
    purpose: '主体', title: source.content.title
  }] });
  await results(2);
  const original = p().workspace.canvas().nodes.find(node => node.objectId !== source.objectId)!;
  expect(memory.request({ type: 'save', projectId, expectedVersion: old.version, content: '当前设计记忆' }).ok).toBe(true);
  let previous = original.revisionId;
  for (const [index, title] of ['改名一次', '改名两次'].entries()) {
    const revisionId = randomUUID();
    const committed = await projects.request({ type: 'command', projectId, command: { type: 'batch', actions: [{
      type: 'editText', objectId: original.objectId, expectedRowVersion: original.objectRowVersion + index, revisionId, title
    }] } });
    expect(committed.ok).toBe(true);
    const revision = p().workspace.revision(revisionId);
    expect(revision.content).toEqual({ ...original.content, title });
    expect(revision.assets).toEqual(original.assets);
    expect(revision.inputs).toEqual([{ revisionId: previous, purpose: PREVIOUS_REVISION_PURPOSE, intent: 'derived_from' }]);
    expect(revision.memoryRef).toBeUndefined();
    previous = revisionId;
  }
  const identity = { projectId, objectId: original.objectId, instanceId: original.instanceId, revisionId: previous };
  expect(await projects.request({ type: 'details', ...identity })).toMatchObject({ ok: true, value: { details: {
    revision: { id: previous }, provenanceRevisionId: original.revisionId, memoryRef, memoryContent: null,
    generation: { prompt, model: 'gpt-image-2.6', ratio: '1:1', resolution: '1K' }
  } } });
  expect(await projects.request({ type: 'details', ...identity, includeMemoryContent: true })).toMatchObject({
    ok: true, value: { details: { memoryContent: old.content } }
  });
  expect(await projects.request({ type: 'details', projectId, objectId: original.objectId, revisionId: original.revisionId }))
    .toMatchObject({ ok: true, value: { details: { upstream: [{ revisionId: source.revisionId, purpose: '主体' }] } } });
  expect(rows('image_results')).toHaveLength(2);
  expect(rows('revision_memory_refs')).toMatchObject([{ revision_id: original.revisionId }]);
  expect(fixture.posts).toHaveLength(2);
});

it('places text results by the submitted work point and concurrent edits in free space beside the original', async () => {
  const workPoint = { x: 4600, y: -2100 };
  await direct(1, randomUUID(), undefined, workPoint);
  await results(1);
  const original = p().workspace.canvas().nodes[0];
  expect(original.geometry).toMatchObject({ x: workPoint.x - 120, y: workPoint.y - 120 });
  const { x, y, width, height } = original.geometry;
  const obstacle = { x: x + width + 32, y, width: 160, height, order: 1 };
  const topicId = randomUUID();
  p().workspace.execute({ type: 'batch', actions: [
    { type: 'create', objectId: topicId, revisionId: randomUUID(), kind: 'topic',
      content: { version: 1, title: '现有内容', text: '' }, assets: [], inputs: [] },
    { type: 'place', instanceId: randomUUID(), objectId: topicId, geometry: obstacle }
  ] });
  await Promise.all([direct(1, randomUUID(), original.instanceId), direct(1, randomUUID(), original.instanceId)]);
  await results(3);
  const nodes = p().workspace.canvas().nodes;
  expect(nodes.find(n => n.instanceId === original.instanceId)).toEqual(original);
  expect(nodes.find(n => n.objectId === topicId)?.geometry).toEqual(obstacle);
  const edits = nodes.filter(n => n.kind === 'image' && n.instanceId !== original.instanceId);
  expect(edits.map(n => ({ x: n.geometry.x, y: n.geometry.y }))).toEqual([
    { x: obstacle.x + obstacle.width + 32, y }, { x, y: y + height + 32 }
  ]);
  expect(edits.map(n => n.inputs[0]?.revisionId)).toEqual([original.revisionId, original.revisionId]);
  expect(fixture.posts).toHaveLength(3);
});
it('V06 retains published bytes, rescue and result IDs across a failed Workspace commit', async () => {
  p().db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'commit'); END");
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0],
    name = a.assetId + '.png';
  expect(await readFile(join(p().info.path, 'generated', name))).toEqual(fixture.bytes);
  expect(rows('objects')).toHaveLength(0);
  expect(rows('assets')).toHaveLength(0);
  const rescue = await projects.request({ type: 'rescue', projectId, directory: root });
  if (!rescue.ok) throw new Error();
  expect(await readFile(join(rescue.value.exportPath!, a.id + '.image'))).toEqual(fixture.bytes);
  p().db.exec('DROP TRIGGER fail_result');
  fixture.setDownloadable(false);
  await Promise.all([recover(String(a.id)), recover(String(a.id))]);
  await results(1);
  expect(rows('objects')[0].id).toBe(a.objectId);
  expect(rows('assets')[0].id).toBe(a.assetId);
  expect(await readdir(join(p().info.path, 'generated'))).toEqual([name]);
  expect(p().info.saveError).toBeNull();
  expect(fixture.downloads).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);
});
it('V06 reopens a published file after process loss before result commit without another download', async () => {
  p().db.exec("CREATE TRIGGER crash_window BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  p().db.exec('DROP TRIGGER crash_window');
  await expect(images.pause(p())).rejects.toThrow();
  await projects.shutdown();
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  await projects.openPendingImages();
  fixture.setDownloadable(false);
  images.resume(p());
  await results(1);
  expect(rows('image_results')[0]).toMatchObject({ attemptId: a.id, objectId: a.objectId, assetId: a.assetId });
  expect(fixture.downloads).toHaveLength(1);
  expect(fixture.queries).toHaveLength(1);
  expect(fixture.posts).toHaveLength(1);
});
it.each(['missing', 'damaged'])('V06 refreshes the original locator with a durable digest and %s stage bytes', async (stageState) => {
  p().db.exec("CREATE TRIGGER crash_window BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture'); END");
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  expect(a).toMatchObject({ remote: 'succeeded', digest: expect.stringMatching(/^[a-f0-9]{64}$/), format: 'png' });
  p().db.exec('DROP TRIGGER crash_window');
  await expect(images.pause(p())).rejects.toThrow();
  const path = p().info.path, name = a.assetId + '.png', id = String(a.id), taskId = String(a.taskId);
  const stage = join(path, '.morpho', 'tmp', String(a.assetId));
  await projects.shutdown();
  await unlink(join(path, 'generated', name));
  if (stageState === 'missing') await unlink(stage);
  else await writeFile(stage, 'broken');
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  expect(await projects.request({ type: 'open', path, expectedId: projectId })).toMatchObject({ ok: true });
  const posts = fixture.posts.length;
  fixture.rotateDownload();
  expect((await fetch(String(a.locator))).status).toBe(410);

  if (stageState === 'missing') {
    fixture.outcomes.set(taskId, 'missing');
    await recover(id);
    await expect.poll(() => rows('image_attempts')[0].error).toContain('两小时');
    expect(rows('image_results')).toEqual([]);
    fixture.outcomes.set(taskId, 'succeeded');
  } else {
    fixture.rotateDownload(await sharp(fixture.bytes).negate().png().toBuffer());
    await recover(id);
    await expect.poll(() => rows('image_attempts')[0].error).toContain('摘要');
    expect(rows('image_results')).toEqual([]);
    fixture.rotateDownload();
  }
  const queries = fixture.queries.length;
  await Promise.all([recover(id), recover(id)]);
  await results(1);
  expect(fixture.queries.slice(queries)).toEqual([taskId]);
  expect(fixture.posts).toHaveLength(posts);
  expect(rows('image_attempts')).toEqual([expect.objectContaining({ id, taskId, digest: a.digest, error: null })]);
  expect(rows('image_attempts')[0].locator).not.toBe(a.locator);
  expect(rows('image_results')).toEqual([expect.objectContaining({ attemptId: id, objectId: a.objectId, assetId: a.assetId })]);
  expect(rows('objects')).toHaveLength(1);
  expect(rows('instances')).toHaveLength(1);
  expect(rows('assets')).toHaveLength(1);
  expect(await readdir(join(path, 'generated'))).toEqual([name]);
  expect(await readFile(join(path, 'generated', name))).toEqual(fixture.bytes);
});
it('V04/V06 retains an uncommitted provider ID and blocks further payment until the local receipt is saved', async () => {
  p().db.exec(
    "CREATE TRIGGER reject_id BEFORE UPDATE OF taskId ON image_attempts BEGIN SELECT RAISE(FAIL,'receipt'); END"
  );
  await direct();
  await expect.poll(() => p().imageRescue.size).toBe(1);
  const a = rows('image_attempts')[0];
  expect(a.remote).toBe('intent');
  expect(a.taskId).toBeNull();
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.queries).toHaveLength(0);
  await expect(direct()).rejects.toThrow();
  await expect(images.pause(p())).rejects.toThrow();
  p().db.exec('DROP TRIGGER reject_id');
  await recover(String(a.id));
  await results(1);
  expect(rows('image_attempts')[0].taskId).toBe([...fixture.outcomes.keys()][0]);
  expect(fixture.posts).toHaveLength(1);
});
it('V04/V07 does not replay interrupted intent or unsubmitted slots and allows partial cancellation', async () => {
  fixture.setNext('running');
  await direct(2);
  await expect.poll(() => rows('image_attempts').filter((a) => a.taskId).length).toBe(2);
  await images.pause(p());
  const path = p().info.path,
    opId = String(rows('image_operations')[0].id),
    a = rows('image_attempts')[0],
    unused = randomUUID();
  p().db.prepare("UPDATE image_attempts SET taskId=NULL,remote='intent' WHERE id=?").run(a.id);
  p().db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,2)').run(unused, opId);
  await projects.request({ type: 'close', projectId });
  await projects.request({ type: 'open', path, expectedId: projectId });
  images.resume(p());
  expect(rows('image_attempts')[0].remote).toBe('unknown');
  await request({ type: 'cancel', projectId, operationId: opId });
  expect(rows('image_slots').map((s) => s.cancelled)).toEqual([0, 0, 1]);
  expect(fixture.posts).toHaveLength(2);
});
it('V03/V05 rejects incompatible references before paying and retries only the failed slot', async () => {
  await direct();
  await results(1);
  const instanceId = String(rows('instances')[0].id),
    model = config.read().models[0];
  if (model.kind !== 'image') throw new Error();
  config.change({ type: 'model', model: { ...model, maxReferences: null } });
  await expect(direct(1, randomUUID(), instanceId)).rejects.toThrow();
  expect(fixture.posts).toHaveLength(1);
  fixture.setNext('failed');
  await direct();
  await expect.poll(() => rows('image_attempts')[1]?.remote).toBe('failed');
  fixture.setNext('succeeded');
  const id = String(rows('image_attempts')[1].id);
  await Promise.all([1, 2].map(() => request({ type: 'regenerate', projectId, attemptId: id })));
  await results(2);
  expect(fixture.posts).toHaveLength(3);
});
it('F01/F02 ends observation at 120 running receipts and recovers the same attempt once', async () => {
  let notified: ImageEvent | undefined;
  wire((event) => {
    if (rows('image_attempts')[0]?.error) notified = event;
  });
  const operationId = randomUUID();
  fixture.setNext('running');
  await direct(1, operationId);
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const original = rows('image_attempts')[0], taskId = String(original.taskId), id = String(original.id);
  const stopped = '本轮查询已结束，服务商最后报告仍在生成。';
  const list = () => request({ type: 'list', projectId });
  await expect.poll(list, { timeout: 10000 }).toMatchObject({ cards: [{ id: operationId, status: 'approved', slots: [{
    id: original.slotId, cancelled: false, attempts: [{ id, remote: 'submitted', saved: false, error: stopped }]
  }] }] });
  expect(notified).toEqual({ projectId, operationId });
  expect(rows('image_attempts')).toEqual([{ ...original, error: stopped }]);
  expect(rows('image_results')).toHaveLength(0);
  await expect(request({ type: 'regenerate', projectId, attemptId: id })).rejects.toThrow('请先查询或恢复原结果');

  fixture.outcomes.set(taskId, 'succeeded');
  await delay(100);
  expect(fixture.queries).toEqual(Array(120).fill(taskId));
  expect(fixture.posts).toHaveLength(1);
  await Promise.all([recover(id), recover(id)]);
  await results(1);
  await recover(id);
  expect(await list()).toMatchObject({ cards: [{ id: operationId, slots: [{ id: original.slotId, attempts: [{
    id, remote: 'succeeded', saved: true, error: null, assetId: original.assetId, objectId: original.objectId
  }] }] }] });
  expect(rows('image_attempts')).toHaveLength(1);
  expect(rows('image_results')).toMatchObject([{ attemptId: id, assetId: original.assetId, objectId: original.objectId, revisionId: original.revisionId }]);
  expect(fixture.queries.slice(120)).toEqual([taskId]);
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.downloads).toHaveLength(1);
}, 15000);
it('V07 restores a known ID in its registered background project, checks credential identity and never pays on reopen', async () => {
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const a = rows('image_attempts')[0];
  await request({ type: 'cancel', projectId, operationId: String(rows('image_operations')[0].id) });
  expect(rows('image_attempts')[0].remote).toBe('submitted');
  await images.pause(p());
  expect(rows('image_attempts')[0]).toMatchObject({ remote: 'submitted', error: null });
  await projects.shutdown();
  const n = fixture.queries.length;
  key = 'changed-account';
  projects = new ProjectService(join(root, 'catalog'));
  wire();
  expect(await projects.openPendingImages()).toEqual([projectId]);
  images.resume(p());
  await expect.poll(() => rows('image_attempts')[0].error).toBeTruthy();
  expect(fixture.queries).toHaveLength(n);
  expect(await projects.request({ type: 'list' })).toMatchObject({ ok: true, value: { opened: [] } });
  await projects.request({ type: 'open', path: p().info.path, expectedId: projectId });
  key = canary;
  fixture.outcomes.set(String(a.taskId), 'succeeded');
  await recover(String(a.id));
  await results(1);
  expect(fixture.posts).toHaveLength(1);
  expect(rows('objects')[0].id).toBe(a.objectId);
});
it('V05/V06 recovers failed downloads and preserves a late prior attempt as a separate result', async () => {
  fixture.setNext('running');
  await direct();
  await expect.poll(() => fixture.queries.length).toBeGreaterThan(0);
  const old = rows('image_attempts')[0];
  fixture.outcomes.set(String(old.taskId), 'missing');
  await expect.poll(() => rows('image_attempts')[0].remote).toBe('unknown');
  fixture.setNext('succeeded');
  fixture.setDownloadable(false);
  await request({ type: 'regenerate', projectId, attemptId: String(old.id) });
  await expect.poll(() => fixture.downloads.length).toBe(1);
  expect(rows('image_attempts')[1].remote).toBe('succeeded');
  fixture.setDownloadable(true);
  await recover(String(rows('image_attempts')[1].id));
  await results(1);
  fixture.outcomes.set(String(old.taskId), 'succeeded');
  await recover(String(old.id));
  await results(2);
  expect(rows('instances')).toHaveLength(1);
  expect(rows('instances')[0].object_id).not.toBe(old.objectId);
  expect(fixture.posts).toHaveLength(2);
});
