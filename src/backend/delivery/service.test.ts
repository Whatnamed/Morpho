import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { openPromise } from 'yauzl';
import type { ExportSelection, ShareScope } from '../../shared/exports';
import type { Revision } from '../../shared/projects';
import { AssetService } from '../assets/service';
import { append, createSession, deleteSession } from '../agent/store';
import { MemoryService } from '../memory/service';
import { ProjectService } from '../projects/service';
import { ExportService } from './service';

let root: string, projectId: string, path: string, projects: ProjectService, assets: AssetService, service: ExportService;
const project = () => projects.context(projectId);
const scope: ShareScope = { outputs: true, topics: true, images: 'visible', sources: 'all', memory: false, conversations: false };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'morpho-export-'));
  projects = new ProjectService(join(root, 'catalog'));
  const created = await projects.request({ type: 'create', parent: root, name: 'Studio' });
  if (!created.ok) throw Error(created.error.message);
  ({ id: projectId, path } = created.value.project!);
  assets = new AssetService(projects);
  service = new ExportService(projects, assets);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await projects.shutdown();
  await rm(root, { recursive: true, force: true });
});

function object(kind: 'topic' | 'deliverable', title: string, text: string, assets: Revision['assets'] = []): ExportSelection {
  const objectId = randomUUID(), revisionId = randomUUID();
  project().workspace.execute({ type: 'batch', actions: [{
    type: 'create', objectId, revisionId, kind, content: { version: 1, title, text }, assets, inputs: []
  }] });
  return { kind: 'object', objectId, revisionId };
}
async function releaseFile(name: string, text: string) {
  const source = join(root, name);
  await writeFile(source, text);
  return (await assets.publish(projectId, source, name, 'deliverables')).asset;
}
async function zipContents(path: string) {
  const zip = await openPromise(path, { lazyEntries: true, autoClose: false });
  const entries = new Map<string, string>();
  try {
    for await (const entry of zip.eachEntry()) entries.set(entry.fileName, (await buffer(await zip.openReadStreamPromise(entry))).toString());
  } finally { zip.close(); }
  return Object.fromEntries(entries);
}

it('P21-03 publishes independent HTML and Markdown into ZIP, reports missing groups and refuses overwrite or internal destinations', async () => {
  const html = '<link rel="stylesheet" href="assets/slides.css"><h1>Welcome</h1>';
  const entry = await releaseFile('deck.html', html);
  const css = await releaseFile('slides.css', 'h1{color:navy}');
  const deck = object('deliverable', '展板', '', [{ assetId: entry.id, role: 'entry' }, { assetId: css.id, role: 'attachment:assets/slides.css' }]);
  const deckWithoutCss = object('deliverable', '缺附件展板', '', [{ assetId: entry.id, role: 'entry' }]);
  const topic = object('topic', 'Design', 'A **brief**');
  const duplicate = object('topic', 'design', 'A second revision context');
  const destination = join(root, 'bundle.zip');
  const write = (items: ExportSelection[], target = destination, format: 'directory' | 'zip' = 'zip') =>
    service.request({ type: 'write', projectId, format, destination: target, selection: { kind: 'selection', items } });
  const result = await write([deck, deckWithoutCss, topic, duplicate, topic]);
  expect(result).toMatchObject({ status: 'partial', missing: [expect.stringContaining('assets/slides.css')] });
  expect(await zipContents(destination)).toEqual({
    '展板/index.html': html, '展板/assets/slides.css': 'h1{color:navy}',
    'Design.md': '# Design\n\nA **brief**', 'design (2).md': '# design\n\nA second revision context',
    '导出说明.md': expect.stringContaining('缺附件展板')
  });
  const previous = await readFile(destination);
  expect(await write([topic])).toMatchObject({ status: 'failed', message: expect.stringContaining('已存在') });
  expect(await readFile(destination)).toEqual(previous);
  expect(await write([topic], join(path, 'nested.zip'))).toMatchObject({ status: 'failed' });
  const directory = await write([deck], root, 'directory');
  if (directory.status !== 'complete') throw Error(JSON.stringify(directory));
  expect(await readFile(join(directory.path, '展板', 'assets', 'slides.css'), 'utf8')).toBe('h1{color:navy}');
  const invalid = [
    object('deliverable', '越界', '', [{ assetId: entry.id, role: 'entry' }, { assetId: css.id, role: 'attachment:../slides.css' }]),
    object('deliverable', 'Windows 保留名称', '', [{ assetId: entry.id, role: 'entry' }, { assetId: css.id, role: 'attachment:COM¹.css' }]),
    object('deliverable', '大小写重名', '', [{ assetId: entry.id, role: 'entry' }, { assetId: css.id, role: 'attachment:assets/slides.css' }, { assetId: css.id, role: 'attachment:assets/SLIDES.css' }])
  ];
  for (const [index, unsafe] of invalid.entries()) {
    expect(await write([unsafe], join(root, 'invalid-' + index + '.zip'))).toMatchObject({ status: 'failed' });
  }
  expect((await readdir(root)).some(name => name.startsWith('.morpho-export-') || name.startsWith('invalid-'))).toBe(false);
});

it('P21-03 blocks project file purge during an export and refuses changed fixed bytes', async () => {
  const entry = await releaseFile('deck.html', '<h1>Original</h1>');
  const deck = object('deliverable', '固定交付物', '', [{ assetId: entry.id, role: 'entry' }]);
  let sourceFound!: () => void, continueReading!: () => void;
  const found = new Promise<void>(resolve => { sourceFound = resolve; });
  const resume = new Promise<void>(resolve => { continueReading = resolve; });
  const realSource = assets.projectSource.bind(assets);
  vi.spyOn(assets, 'projectSource').mockImplementationOnce(async (p, source) => {
    const material = await realSource(p, source);
    sourceFound();
    await resume;
    return material;
  });
  const writing = service.request({ type: 'write', projectId, format: 'directory', destination: root,
    selection: { kind: 'selection', items: [deck] } });
  await Promise.race([found, writing.then(() => { throw new Error('没有读取所选资产。'); })]);
  try {
    const purging = await assets.request({ type: 'purgeTrash', projectId, ids: [randomUUID()], confirmed: true });
    expect(purging).toMatchObject({ ok: false, error: expect.stringContaining('正在打开或读取资料') });
    await writeFile(join(path, entry.path), '<h1>Replaced</h1>');
  } finally { continueReading(); }
  expect(await writing).toMatchObject({ status: 'failed', message: expect.stringContaining('fixed version') });
  expect(await readFile(join(path, entry.path), 'utf8')).toBe('<h1>Replaced</h1>');
  expect((await readdir(root)).some(name => name.startsWith('.morpho-export-'))).toBe(false);
});

it('P21-04 shares a closed project from indexed facts and includes only opted-in saved conversation and Memory text', async () => {
  object('topic', 'Brief', 'Real project Markdown');
  const source = join(root, 'deck.html');
  await writeFile(source, '<h1>Ready</h1>');
  const entry = (await assets.publish(projectId, source, 'deck.html', '.morpho/snapshots')).asset;
  object('deliverable', 'Slides', '', [{ assetId: entry.id, role: 'entry' }]);
  const dir = join(path, 'Reference');
  await mkdir(dir);
  await writeFile(join(dir, 'existing.md'), 'Reference material');
  await writeFile(join(dir, 'missing.md'), 'Deleted externally');
  await assets.scan(projectId);
  await unlink(join(dir, 'missing.md'));
  const memory = new MemoryService(projects);
  memory.saveManual(projectId, 0, '## 决策\n\n已保存文本');
  const db = project().db;
  const session = createSession(db, projectId), deleted = createSession(db, projectId), runId = randomUUID();
  db.prepare("UPDATE sessions SET name='Conversation',draft=? WHERE id=?").run('{"text":"private-draft","refs":[]}', session);
  db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES(?,?,0,'completed')").run(runId, session);
  append(db, session, runId, { message: { role: 'user', content: 'A public message', timestamp: 1 } });
  const saveEntry = (seq: number, message: object) =>
    db.prepare('INSERT INTO session_entries VALUES(?,?,?,?)').run(session, seq, runId, JSON.stringify({ message }));
  saveEntry(2, { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden-thinking' }, { type: 'text', text: 'A visible reply' },
    { type: 'toolCall', name: 'read_material', arguments: { secret: 'hidden-tool-arguments' } }] });
  saveEntry(3, { role: 'toolResult', toolName: 'internal_fixture', content: 'hidden-tool-result' });
  deleteSession(db, projectId, deleted);
  const before = project().workspace.state();
  expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
  const share = (name: string, settings: ShareScope) => service.request({ type: 'write', projectId, format: 'zip',
    destination: join(root, name), selection: { kind: 'share', scope: settings } });
  const shared = await share('default.zip', scope);
  if (shared.status === 'failed') throw new Error(shared.message);
  expect(shared).toMatchObject({ status: 'partial', missing: [expect.stringContaining('missing.md')] });
  expect(await zipContents(join(root, 'default.zip'))).toEqual({
    '文案/Brief.md': '# Brief\n\nReal project Markdown', '成品/Slides/index.html': '<h1>Ready</h1>',
    '原始资料/Reference/existing.md': 'Reference material', '导出说明.md': expect.stringContaining('missing.md')
  });
  expect(await share('expanded.zip', { ...scope, sources: 'none', memory: true, conversations: true })).toMatchObject({ status: 'complete' });
  const exported = await zipContents(join(root, 'expanded.zip'));
  expect(exported['项目记忆.md']).toBe('## 决策\n\n已保存文本');
  expect(exported['对话整理/Conversation.md']).toBe('# Conversation\n\n## 用户\n\nA public message\n\n## 助手\n\nA visible reply\n');
  expect(Object.keys(exported)).toHaveLength(4);
  expect(projects.connections()).toEqual([]);
  expect(await projects.request({ type: 'open', path, expectedId: projectId })).toMatchObject({ ok: true });
  expect(project().workspace.state()).toEqual(before);
});
