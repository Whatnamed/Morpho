import { afterEach, beforeEach, expect, it } from 'vitest';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, cpSync, existsSync, readdirSync, realpathSync, symlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectService } from './service';
import { applicationId, consistentBackup, initialSchema, migrate, projectMigrations } from '../storage/database';
import { AppPreferencesService } from '../config/app-preferences';
import { insertPlan } from '../images/store';
import sharp from 'sharp';
import type { ProjectRequest, ProjectValue, WorkspaceAction, Change } from '../../shared/projects';

let root: string, service: ProjectService, id: string, projectPath: string;
async function ok(request: ProjectRequest): Promise<ProjectValue> {
  const result = await service.request(request); if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value;
}
const content = (text = 'first') => ({ version: 1 as const, title: 'Card', text });
const geometry = { x: 0, y: 0, width: 200, height: 100, order: 0 };
const create = (): Extract<WorkspaceAction, { type: 'create' }> => ({ type: 'create', objectId: randomUUID(), revisionId: randomUUID(), kind: 'topic', content: content(), assets: [], inputs: [] });
const batch = (actions: WorkspaceAction[]) => ok({ type: 'command', projectId: id, command: { type: 'batch', actions } });
const state = async () => (await ok({ type: 'workspace', projectId: id })).workspace!;
const file = () => join(projectPath, '.morpho', 'project.sqlite');
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'morpho-storage-'));
  service = new ProjectService(join(root, 'app'));
  const result = await ok({ type: 'create', parent: root, name: 'Project' });
  id = result.project!.id; projectPath = result.project!.path;
});
afterEach(async () => { await service.shutdown(); rmSync(root, { recursive: true, force: true }); });

it('V01/V03: persists across close and service restart, reuses aliases and checkpoints real WAL', async () => {
  const action = create(); await batch([action]);
  const events: Change[] = []; service.subscribe(event => events.push(event));
  await ok({ type: 'open', path: projectPath + '/.' });
  if (process.platform === 'win32') await ok({ type: 'open', path: projectPath.toUpperCase() });
  expect((await ok({ type: 'list' })).opened).toHaveLength(1);
  const reader = new DatabaseSync(file());
  expect(reader.prepare('PRAGMA journal_mode').get()!.journal_mode).toBe('wal'); reader.close();
  await ok({ type: 'close', projectId: id });
  expect(!existsSync(file() + '-wal') || readFileSync(file() + '-wal').length === 0).toBe(true);
  expect((await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [create()] } })).ok).toBe(false);
  await service.shutdown(); service = new ProjectService(join(root, 'app'));
  expect((await ok({ type: 'list' })).catalog![0].id).toBe(id);
  await ok({ type: 'open', path: projectPath });
  expect((await state()).objects[0].id).toBe((action as { objectId: string }).objectId);
  expect(events).toHaveLength(0);
  expect((await service.request({ type: 'command', projectId: id, command: { type: 'undo' } })).ok).toBe(false);
});
it('V02: preserves existing directories, materials and reserved internal data', async () => {
  expect((await service.request({ type: 'create', parent: root, name: 'Project' })).ok).toBe(false);
  for (const name of ['CON', '../bad', 'bad.', 'NUL.txt']) expect((await service.request({ type: 'create', parent: root, name })).ok).toBe(false);
  const materials = join(root, 'materials'); mkdirSync(materials); writeFileSync(join(materials, 'brief.txt'), 'original');
  expect(await service.request({ type: 'open', path: materials })).toMatchObject({ ok: false, error: { code: 'not-project' } });
  await ok({ type: 'initialize', path: materials, name: 'Materials' });
  expect(readFileSync(join(materials, 'brief.txt'), 'utf8')).toBe('original');
  const occupied = join(root, 'occupied'); mkdirSync(join(occupied, '.morpho'), { recursive: true }); writeFileSync(join(occupied, '.morpho', 'mine'), 'keep');
  expect((await service.request({ type: 'initialize', path: occupied, name: 'Keep' })).ok).toBe(false);
  expect(readFileSync(join(occupied, '.morpho', 'mine'), 'utf8')).toBe('keep');
});
it('V02: moved roots retain identity, duplicate identities refuse activation, relocation checks IDs and entries rebuild', async () => {
  await ok({ type: 'close', projectId: id });
  const duplicate = join(root, 'duplicate'); cpSync(projectPath, duplicate, { recursive: true });
  const moved = join(root, 'moved'); renameSync(projectPath, moved);
  expect((await ok({ type: 'list' })).catalog![0].availability).toBe('missing');
  const entry = join(moved, 'Project.morpho'); rmSync(entry);
  const opened = await ok({ type: 'relocate', projectId: id, path: moved }); expect(opened.project!.id).toBe(id); expect(existsSync(entry)).toBe(true);
  expect(await service.request({ type: 'open', path: duplicate })).toMatchObject({ ok: false, error: { code: 'identity' } });
  expect((await ok({ type: 'list' })).catalog).toHaveLength(1);
  const other = (await ok({ type: 'create', parent: root, name: 'Other' })).project!;
  expect(await service.request({ type: 'relocate', projectId: id, path: other.path })).toMatchObject({ ok: false, error: { code: 'identity' } });
  await ok({ type: 'close', projectId: id });
  expect((await ok({ type: 'open', path: entry })).project!.id).toBe(id);
});
it('V02/V04: occupied entry, damaged database and newer schemas are preserved byte for byte', async () => {
  await ok({ type: 'close', projectId: id });
  writeFileSync(join(projectPath, 'Project.morpho'), 'private');
  expect((await service.request({ type: 'open', path: projectPath })).ok).toBe(false);
  expect(readFileSync(join(projectPath, 'Project.morpho'), 'utf8')).toBe('private');
  rmSync(join(projectPath, 'Project.morpho'));
  const db = new DatabaseSync(file()); db.exec('PRAGMA user_version=99'); db.close();
  let bytes = readFileSync(file());
  expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'newer-schema' } });
  expect(readFileSync(file())).toEqual(bytes);
  writeFileSync(file(), 'damaged original database'); bytes = readFileSync(file());
  expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'corrupt' } });
  expect((await service.request({ type: 'initialize', path: projectPath, name: 'Project' })).ok).toBe(false);
  const rescued = await ok({ type: 'rescueRaw', path: projectPath, directory: root });
  expect(readFileSync(join(rescued.exportPath!, 'project.sqlite'))).toEqual(bytes); expect(readFileSync(file())).toEqual(bytes);
});
it('V04: sequential migrations use consistent pre-upgrade backups; a failed step never advances version', async () => {
  const db = new DatabaseSync(join(root, 'fixture.sqlite'));
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE example(value TEXT); INSERT INTO example VALUES (\'committed\'); PRAGMA user_version=1');
    const destination = join(root, 'before.sqlite');
    await migrate(db, [{ version: 2, irreversible: true, sql: 'ALTER TABLE example ADD COLUMN extra TEXT' }, { version: 3, irreversible: false, sql: 'CREATE TABLE third(id INTEGER)' }], destination);
    expect(db.prepare('PRAGMA user_version').get()!.user_version).toBe(3);
    const copy = new DatabaseSync(destination, { readOnly: true });
    expect(copy.prepare('SELECT value FROM example').get()!.value).toBe('committed'); expect(copy.prepare('PRAGMA user_version').get()!.user_version).toBe(1); copy.close();
    await expect(migrate(db, [{ version: 4, irreversible: false, sql: 'CREATE TABLE rolled_back(id); INSERT INTO nonexistent VALUES (1)' }], '')).rejects.toThrow();
    expect(db.prepare('PRAGMA user_version').get()!.user_version).toBe(3);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='rolled_back'").get()).toBeUndefined();
    await expect(migrate(db, [{ version: 5, irreversible: false, sql: '' }], '')).rejects.toThrow('gap');
  } finally { db.close(); }
});
it('V05: immutable history, fixed sources, owned heads and independent copies share only immutable assets', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>;
  const assetId = randomUUID(), bytes = Buffer.from('actual published bytes'); writeFileSync(join(projectPath, 'generated', 'asset.bin'), bytes);
  await batch([{ type: 'asset', asset: { id: assetId, path: 'generated/asset.bin', ownership: 'morpho_output', mime: 'application/octet-stream', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }, { ...a, assets: [{ assetId, role: 'original' }] }]);
  const b = randomUUID(), br = randomUUID();
  await batch([{ type: 'copy', objectId: b, revisionId: br, sourceRevisionId: a.revisionId }]);
  await batch([{ type: 'edit', objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content('second'), assets: [{ assetId, role: 'original' }], inputs: [] }]);
  const s = await state(); expect(s.objects).toHaveLength(2); expect(s.revisions).toHaveLength(3); expect(s.assets).toHaveLength(1);
  expect(s.revisions.find(r => r.id === a.revisionId)!.content.text).toBe('first');
  expect(s.revisions.find(r => r.id === br)!.inputs[0].revisionId).toBe(a.revisionId);
  expect(s.objects.find(o => o.id === b)!.headRevisionId).toBe(br);
  const db = new DatabaseSync(file()); db.exec('PRAGMA foreign_keys=ON');
  expect(() => db.prepare('UPDATE objects SET head_revision_id=? WHERE id=?').run(br, a.objectId)).toThrow();
  expect(() => db.prepare('UPDATE revisions SET content=? WHERE id=?').run('{}', a.revisionId)).toThrow('Immutable'); db.close();
  const instanceId = randomUUID();
  await batch([{ type: 'place', instanceId, objectId: a.objectId, fixedRevisionId: a.revisionId, geometry }]);
  await batch([{ type: 'remove', instanceId, expectedRowVersion: 1 }]);
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect((await state()).instances[0].fixedRevisionId).toBe(a.revisionId);
  expect((await state()).assets).toHaveLength(1); expect(readFileSync(join(projectPath, 'generated', 'asset.bin'))).toEqual(bytes);
});
it('V06/V07: object OCC is independent across objects and layout, stale writes return current baseline', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>, b = create() as Extract<WorkspaceAction, { type: 'create' }>;
  const instanceId = randomUUID(); await batch([a, b, { type: 'place', instanceId, objectId: a.objectId, geometry }]);
  const edit = (objectId: string): WorkspaceAction => ({ type: 'edit', objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content('new'), assets: [], inputs: [] });
  const results = await Promise.all([service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [edit(a.objectId)] } }), service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [edit(a.objectId)] } })]);
  expect(results.map(r => r.ok)).toEqual([true, false]); expect(results[1]).toMatchObject({ ok: false, error: { code: 'conflict', baseline: 1, current: { rowVersion: 2 } } });
  await batch([edit(b.objectId), { type: 'layout', instanceId, expectedRowVersion: 1, geometry: { ...geometry, x: 10 } }]);
  const before = await state();
  await batch([{ type: 'remove', instanceId, expectedRowVersion: 2 }]);
  expect((await state()).objects).toEqual(before.objects); expect((await state()).instances[0].removed).toBe(true);
});
it('V08/V10: mid-batch conflict rolls back revisions, heads, versions and all events', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>;
  await batch([a]); const before = await state(), events: Change[] = []; service.subscribe(event => events.push(event));
  const result = await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [
    { type: 'edit', objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content('rolled back'), assets: [], inputs: [] },
    { type: 'edit', objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content('conflict'), assets: [], inputs: [] }
  ] } });
  expect(result).toMatchObject({ ok: false, error: { code: 'conflict', current: before.objects[0] } }); expect(events).toHaveLength(0); expect(await state()).toEqual(before);
});
it('GR-01 binds failed undo and redo to one turn of the selected history entry', async () => {
  const p = service.context(id), a = create(), b = create();
  const canvas = () => ok({ type: 'canvas', projectId: id });
  const move = (type: 'undo' | 'redo') => ok({ type: 'command', projectId: id, command: { type } });
  const fail = async (type: 'undo' | 'redo') => {
    p.db.exec('PRAGMA query_only=ON');
    expect(await service.request({ type: 'command', projectId: id, command: { type } })).toMatchObject({ ok: false, error: { code: 'storage' } });
    p.db.exec('PRAGMA query_only=OFF');
    const command = (await canvas()).failedCommands!.at(-1)!.command;
    return { type: 'command' as const, projectId: id, command, retry: true };
  };
  await batch([a]);
  const undo = await fail('undo');
  await batch([b]);
  expect(await service.request(undo)).toMatchObject({ ok: false, error: { code: 'conflict' } });
  expect(p.workspace.object(b.objectId).active).toBe(true);
  expect(p.workspace.object(a.objectId).active).toBe(true);
  await move('undo');
  const redo = await fail('redo');
  await ok(undo);
  expect(p.workspace.object(a.objectId).active).toBe(false);
  expect(await service.request(redo)).toMatchObject({ ok: false, error: { code: 'conflict' } });
  await move('redo');
  await ok(redo);
  expect((await canvas()).failedCommands).toEqual([]);
  expect(p.workspace.object(b.objectId).active).toBe(true);
  const old = await fail('undo');
  await move('undo');
  await move('redo');
  expect(await service.request(old)).toMatchObject({ ok: false, error: { code: 'conflict' } });
  await ok({ type: 'discardFailedCommand', projectId: id, command: old.command });
  await ok({ type: 'close', projectId: id });
  await ok({ type: 'open', path: projectPath });
  expect((await canvas()).canvas).toMatchObject({ canUndo: false, canRedo: false });
  await expect(move('undo')).rejects.toThrow('没有可撤销');
  const fresh = create();
  await batch([fresh]);
  expect((await service.request(old)).ok).toBe(false);
  expect((await service.request({ ...old, command: { type: 'undo' } })).ok).toBe(false);
  expect(service.context(id).workspace.object(fresh.objectId).active).toBe(true);
});

it('V09: continuous undo and redo advance versions and retain immutable history', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>; await batch([a]);
  for (const version of [1, 2]) await batch([{ type: 'edit', objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: version, content: content(String(version)), assets: [], inputs: [] }]);
  for (let n = 0; n < 3; n++) await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect((await state()).objects[0]).toMatchObject({ active: false, rowVersion: 6 });
  for (let n = 0; n < 3; n++) await ok({ type: 'command', projectId: id, command: { type: 'redo' } });
  expect((await state()).objects[0]).toMatchObject({ active: true, rowVersion: 9 }); expect((await state()).revisions).toHaveLength(3);
});
it('V09: token undo conflicts roll back the entire group and leave stacks usable', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>, b = create() as Extract<WorkspaceAction, { type: 'create' }>;
  const first = await batch([a, b]); const second = await batch([{ type: 'edit', objectId: b.objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content('later'), assets: [], inputs: [] }]);
  const before = await state();
  expect(await service.request({ type: 'command', projectId: id, command: { type: 'undo', token: first.undoToken } })).toMatchObject({ ok: false, error: { code: 'conflict' } }); expect(await state()).toEqual(before);
  await ok({ type: 'command', projectId: id, command: { type: 'undo', token: second.undoToken } });
  await ok({ type: 'command', projectId: id, command: { type: 'undo', token: first.undoToken } });
  expect((await state()).objects.every(o => !o.active)).toBe(true);
});
it('V10: subscribers read committed versions through an independent real DB, unsubscribe and close clean up', async () => {
  const observed: number[] = [];
  const stop = service.subscribe(event => {
    const reader = new DatabaseSync(file(), { readOnly: true });
    observed.push(Number(reader.prepare('SELECT row_version FROM objects WHERE id=?').get(event.objects[0].id)!.row_version)); reader.close();
  });
  await batch([create()]); expect(observed).toEqual([1]); stop(); await batch([create()]); expect(observed).toEqual([1]);
});
it('V09: later placement blocks undo of object creation; grouped layout undo/redo is atomic', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>, instanceId = randomUUID();
  const first = await batch([a]); await batch([{ type: 'place', instanceId, objectId: a.objectId, geometry }]);
  expect(await service.request({ type: 'command', projectId: id, command: { type: 'undo', token: first.undoToken } })).toMatchObject({ ok: false, error: { code: 'conflict' } });
  expect((await state()).objects[0].active).toBe(true);
  await batch([{ type: 'layout', instanceId, expectedRowVersion: 1, geometry: { ...geometry, x: 20 } }, { type: 'layout', instanceId, expectedRowVersion: 2, geometry: { ...geometry, x: 40 } }]);
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } }); expect((await state()).instances[0]).toMatchObject({ rowVersion: 4, geometry: { x: 0 } });
  await ok({ type: 'command', projectId: id, command: { type: 'redo' } }); expect((await state()).instances[0]).toMatchObject({ rowVersion: 5, geometry: { x: 40 } });
});
it('V11: actual SQLite write failure preserves committed data, exposes persistent error and rescues readable content', async () => {
  await batch([create()]); const before = await state(), events: Change[] = []; service.subscribe(change => events.push(change));
  const db = new DatabaseSync(file()); db.exec("CREATE TRIGGER fail_save BEFORE INSERT ON objects BEGIN SELECT RAISE(FAIL,'fixture storage write failed'); END");
  const failedCommand = { type: 'batch' as const, actions: [create()] };
  const result = await service.request({ type: 'command', projectId: id, command: failedCommand });
  expect(result).toMatchObject({ ok: false, error: { code: 'storage' } }); expect(events).toHaveLength(0); expect(await state()).toEqual(before);
  expect((await ok({ type: 'workspace', projectId: id })).project!.saveError).toContain('fixture storage write failed');
  const rescued = await ok({ type: 'rescue', projectId: id, directory: root });
  expect(JSON.parse(readFileSync(join(rescued.exportPath!, 'workspace.json'), 'utf8'))).toEqual(before);
  const backup = new DatabaseSync(join(rescued.exportPath!, 'project.sqlite')); expect(backup.prepare('SELECT count(*) AS n FROM objects').get()!.n).toBe(1); backup.close();
  db.exec('DROP TRIGGER fail_save'); db.close(); await ok({ type: 'command', projectId: id, command: failedCommand, retry: true }); expect((await ok({ type: 'workspace', projectId: id })).project!.saveError).toBeNull();
});
it('P10: a damaged index stays visible while an explicitly selected real project can open', async () => {
  await ok({ type: 'close', projectId: id });
  const path = join(root, 'app', 'projects.json'); const saved = readFileSync(path); rmSync(path); mkdirSync(path);
  expect((await ok({ type: 'open', path: projectPath })).project!.id).toBe(id);
  expect(await ok({ type: 'list' })).toMatchObject({ opened: [{ id }], catalogError: expect.stringContaining('无法读取项目目录') });
  await ok({ type: 'close', projectId: id });
  rmSync(path, { recursive: true }); writeFileSync(path, saved); expect((await ok({ type: 'list' })).opened).toHaveLength(0);
  expect((await ok({ type: 'open', path: projectPath })).project!.id).toBe(id);
});

it('P10: migrates an old index and schema 6, keeps closed-project facts and preserves flags on relocation', async () => {
  await ok({ type: 'close', projectId: id });
  const oldRoot = join(root, 'Legacy'); mkdirSync(join(oldRoot, '.morpho'), { recursive: true });
  const legacyDb = new DatabaseSync(join(oldRoot, '.morpho', 'project.sqlite'));
  const oldId = randomUUID(), lastOpened = '2025-01-01T00:00:00.000Z';
  legacyDb.exec(initialSchema + projectMigrations.filter(m => m.version <= 6).map(m => m.sql).join(''));
  legacyDb.prepare('INSERT INTO project VALUES (?,?)').run(oldId, 'Legacy');
  legacyDb.prepare('INSERT INTO project_settings(project_id,overview,updated_at) VALUES (?,?,?)').run(oldId, 'Old portable overview', Date.parse(lastOpened));
  legacyDb.exec('PRAGMA application_id=' + applicationId + '; PRAGMA user_version=6'); legacyDb.close();
  writeFileSync(join(root, 'app', 'projects.json'), JSON.stringify([{ id: oldId, name: 'Legacy', path: oldRoot, lastOpened }]));
  expect((await ok({ type: 'list' })).catalog![0]).toMatchObject({ id: oldId, lastOpened, overview: 'Old portable overview', updatedAt: Date.parse(lastOpened), pinned: false, archived: false, cover: null });
  expect((await ok({ type: 'open', path: oldRoot, expectedId: oldId })).project).toMatchObject({ id: oldId, schemaVersion: 18 });
  expect((await ok({ type: 'list' })).catalog![0].updatedAt).toBe(Date.parse(lastOpened));
  const prefs = new AppPreferencesService(service.dataDirectory, service);
  expect(prefs.setProjectInstructions(oldId, 1, 'Portable overview', 'Current instructions').rowVersion).toBe(2);
  expect(() => prefs.setProjectInstructions(oldId, 1, 'Stale', '')).toThrow();
  await ok({ type: 'catalogFlags', projectId: oldId, pinned: true, archived: true });
  const afterEdit = (await ok({ type: 'list' })).catalog![0];
  expect(afterEdit).toMatchObject({ overview: 'Portable overview', updatedAt: expect.any(Number), pinned: true, archived: true });
  const viewport = { x: 50, y: 5, zoom: 2 };
  await ok({ type: 'saveViewState', projectId: oldId, viewState: { version: 1, viewport, workLocation: { view: 'canvas', viewport, focusInstanceId: null }, tool: 'select', resourcesOpen: true } });
  expect((await ok({ type: 'list' })).catalog![0].updatedAt).toBe(afterEdit.updatedAt);
  await ok({ type: 'close', projectId: oldId });
  writeFileSync(join(oldRoot, 'New name.morpho'), 'unrelated file');
  expect((await ok({ type: 'rename', projectId: oldId, name: 'New name' })).project).toMatchObject({ id: oldId, path: oldRoot, name: 'New name' });
  expect((await ok({ type: 'list' })).opened).toHaveLength(0);
  await service.shutdown(); service = new ProjectService(join(root, 'app'));
  const moved = join(root, 'moved legacy'); renameSync(oldRoot, moved);
  expect((await ok({ type: 'list' })).catalog![0]).toMatchObject({ id: oldId, name: 'New name', overview: 'Portable overview', availability: 'missing' });
  expect((await ok({ type: 'relocate', projectId: oldId, path: moved })).project!.id).toBe(oldId);
  expect((await ok({ type: 'list' })).catalog![0]).toMatchObject({ id: oldId, path: moved, pinned: true, archived: true });
  expect(readFileSync(join(moved, 'New name.morpho'), 'utf8')).toBe('unrelated file');
});

it('P10: preflights conflicting layout items without creating a database or changing original files', async () => {
  const materials = join(root, 'material layout'); mkdirSync(materials);
  writeFileSync(join(materials, 'sources'), 'original source inventory');
  expect(await service.request({ type: 'classify', path: materials })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(await service.request({ type: 'initialize', path: materials, name: 'Materials' })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(readdirSync(materials)).toEqual(['sources']);
  expect(readFileSync(join(materials, 'sources'), 'utf8')).toBe('original source inventory');
  rmSync(join(materials, 'sources')); mkdirSync(join(materials, 'sources'));
  symlinkSync(projectPath, join(materials, 'generated'), 'junction');
  expect(await service.request({ type: 'initialize', path: materials, name: 'Materials' })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(existsSync(join(materials, '.morpho'))).toBe(false);
});

it('P10: persists distinct automatic and manual covers while keeping closed projects closed', async () => {
  const action = create() as Extract<WorkspaceAction, { type: 'create' }>;
  expect((await ok({ type: 'list' })).catalog![0].cover).toBeNull();
  await batch([action, { type: 'place', instanceId: randomUUID(), objectId: action.objectId, geometry }]);
  const automatic = (await ok({ type: 'list' })).catalog![0].cover!;
  const original = (await ok({ type: 'cover', projectId: id, revision: automatic })).coverData!;
  expect(await sharp(Buffer.from(original, 'base64')).metadata()).toMatchObject({ format: 'png', width: 512, height: 288 });
  await ok({ type: 'close', projectId: id });
  const source = join(root, 'cover.png');
  await sharp({ create: { width: 200, height: 100, channels: 3, background: '#ec3a83' } }).png().toFile(source);
  await ok({ type: 'setCover', projectId: id, source }); rmSync(source);
  const manual = (await ok({ type: 'list' })).catalog![0];
  expect(manual.manualCover).toBe(true);
  expect((await ok({ type: 'cover', projectId: id, revision: manual.cover! })).coverData).not.toBe(original);
  await service.shutdown(); service = new ProjectService(join(root, 'app'));
  expect((await ok({ type: 'list' })).catalog![0].cover).toBe(manual.cover);
  await ok({ type: 'setCover', projectId: id, source: null });
  expect(await ok({ type: 'list' })).toMatchObject({ opened: [], catalog: [{ cover: automatic, manualCover: false }] });
});

it('P10: protects a closed project with a persisted paid receipt and permits removal when the provider confirmed failure', async () => {
  const db = service.context(id).db, operation = randomUUID(), slot = randomUUID();
  insertPlan(db, operation, id, { prompt: 'Offline recovery', refs: [], review: false,
    parameters: { profileId: randomUUID(), ratio: '1:1', resolution: '1K', count: 1 } });
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,0)').run(slot, operation);
  db.prepare("INSERT INTO image_attempts(id,slotId,identity,taskId,remote,assetId,objectId,revisionId,instanceId) VALUES(?,?,'offline','old-task','submitted',?,?,?,?)")
    .run(randomUUID(), slot, randomUUID(), randomUUID(), randomUUID(), randomUUID());
  db.prepare("INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId) VALUES(?,?,'offline','unknown',?,?,?,?)")
    .run(randomUUID(), slot, randomUUID(), randomUUID(), randomUUID(), randomUUID());
  await ok({ type: 'close', projectId: id });
  const remove = { type: 'remove', projectId: id, expectedPath: projectPath, trash: false } as const;
  expect(await service.request(remove)).toMatchObject({ ok: false, error: { message: expect.stringContaining('继续查询') } });
  expect(await service.request({ ...remove, trash: true })).toMatchObject({ ok: false, error: { message: expect.stringContaining('继续查询') } });
  const moved = join(root, 'moved-with-receipt');
  renameSync(projectPath, moved); mkdirSync(projectPath);
  expect(await service.request(remove)).toMatchObject({ ok: false, error: { message: expect.stringContaining('继续查询') } });
  rmdirSync(projectPath); renameSync(moved, projectPath);
  const closed = new DatabaseSync(file()); closed.exec("UPDATE image_attempts SET remote='failed' WHERE taskId='old-task'"); closed.close();
  await ok(remove);
  expect(existsSync(file())).toBe(true);
  expect((await ok({ type: 'list' })).catalog).toEqual([]);
});
it('PM-10 only list removal can clear records whose original directory is empty or holds a different project', async () => {
  await ok({ type: 'close', projectId: id });
  const moved = join(realpathSync(root), 'moved-original');
  renameSync(projectPath, moved); mkdirSync(projectPath);
  const remove = { type: 'remove', projectId: id, expectedPath: projectPath, trash: false } as const;
  expect(await service.request({ ...remove, trash: true })).toMatchObject({ ok: false, error: { code: 'not-project' } });
  await ok({ ...remove, checkOnly: true });
  await ok(remove);
  expect(readdirSync(projectPath)).toEqual([]);
  expect(existsSync(join(moved, '.morpho', 'project.sqlite'))).toBe(true);

  await ok({ type: 'open', path: moved });
  await ok({ type: 'close', projectId: id });
  const other = (await ok({ type: 'create', parent: root, name: 'Other' })).project!;
  await ok({ type: 'close', projectId: other.id });
  const original = join(root, 'original');
  renameSync(moved, original); renameSync(other.path, moved);
  await ok({ type: 'relocate', projectId: other.id, path: moved });
  const replacement = { ...remove, expectedPath: moved };
  expect(await service.request({ ...replacement, trash: true })).toMatchObject({ ok: false, error: { code: 'identity' } });
  await ok(replacement);
  expect((await ok({ type: 'list' })).catalog).toMatchObject([{ id: other.id, path: moved }]);
  expect((await ok({ type: 'workspace', projectId: other.id })).project?.id).toBe(other.id);
  expect(existsSync(join(original, '.morpho', 'project.sqlite'))).toBe(true);
});
it('PM-10 protects registered and open nested projects before closing or trashing a parent', async () => {
  const registered = (await ok({ type: 'create', parent: projectPath, name: 'Registered child' })).project!;
  const open = (await ok({ type: 'create', parent: projectPath, name: 'Open child' })).project!;
  const sibling = (await ok({ type: 'create', parent: root, name: 'Project sibling' })).project!;
  await service.shutdown();
  const index = join(root, 'app', 'projects.json');
  const records = JSON.parse(readFileSync(index, 'utf8')) as { id: string; path: string }[];
  const child = records.find(record => record.id === registered.id)!;
  if (process.platform === 'win32') child.path = child.path.toUpperCase();
  const trashed: string[] = [];
  service = new ProjectService(join(root, 'app'), async path => { trashed.push(path); });
  writeFileSync(index, '{broken index');
  await ok({ type: 'open', path: open.path });
  writeFileSync(index, JSON.stringify(records.filter(record => record.id !== open.id)));

  const remove = { type: 'remove', projectId: id, expectedPath: projectPath, trash: true } as const;
  for (const checkOnly of [true, false]) {
    const result = await service.request({ ...remove, checkOnly });
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Registered child.+Open child/) } });
    if (!result.ok) expect(result.error.message).not.toContain(sibling.name);
  }
  expect(trashed).toEqual([]);
  await ok({ ...remove, trash: false });
  expect(existsSync(file())).toBe(true);
  expect(existsSync(join(registered.path, '.morpho', 'project.sqlite'))).toBe(true);
  expect((await ok({ type: 'workspace', projectId: open.id })).project?.id).toBe(open.id);

});
it('V08/V10: COMMIT-time deferred FK failure rolls back all data and publishes nothing', async () => {
  const events: Change[] = []; service.subscribe(change => events.push(change));
  const db = new DatabaseSync(file());
  db.exec(`CREATE TRIGGER break_head AFTER INSERT ON objects BEGIN UPDATE objects SET head_revision_id='${randomUUID()}' WHERE id=NEW.id; END`);
  expect(await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [create()] } })).toMatchObject({ ok: false, error: { code: 'storage' } });
  expect((await state()).objects).toHaveLength(0); expect((await state()).revisions).toHaveLength(0); expect(events).toHaveLength(0);
  db.exec('DROP TRIGGER break_head'); db.close();
  expect(await service.request({ type: 'command', projectId: id, command: { type: 'undo' } })).toMatchObject({ ok: false, error: { code: 'invalid' } });
});
it('rejects unknown, escaping, unpublished and changed asset references without partial writes', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>;
  expect((await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{ ...a, assets: [{ assetId: randomUUID(), role: 'original' }] }] } })).ok).toBe(false);
  for (const path of ['../outside', 'C:/Windows/win.ini', '.morpho/tmp/pending', 'generated\\bad']) {
    expect((await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{ type: 'asset', asset: { id: randomUUID(), path, ownership: 'snapshot', mime: 'image/png', bytes: 1, sha256: 'a'.repeat(64) } }] } })).ok).toBe(false);
  }
  expect((await state()).objects).toHaveLength(0); expect((await state()).assets).toHaveLength(0);
});
it('project backups contain actual identity and are independently readable', async () => {
  const reader = new DatabaseSync(file()); const destination = join(root, 'snapshot.sqlite');
  await consistentBackup(reader, destination); reader.close();
  const copy = new DatabaseSync(destination); expect(copy.prepare('SELECT id FROM project').get()!.id).toBe(id); expect(copy.prepare('PRAGMA application_id').get()!.application_id).toBe(applicationId); copy.close();
  expect(readdirSync(join(projectPath, '.morpho'))).toContain('project.sqlite');
});
it('rejects restoring a placement of an inactive object without changing versions or undo history', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>, instanceId = randomUUID();
  const creation = await batch([a]);
  await batch([{ type: 'place', instanceId, objectId: a.objectId, geometry }]);
  const unrelated = create() as Extract<WorkspaceAction, { type: 'create' }>, unrelatedInstance = randomUUID();
  await batch([unrelated, { type: 'place', instanceId: unrelatedInstance, objectId: unrelated.objectId, geometry }]);
  const removal = await batch([{ type: 'layout', instanceId: unrelatedInstance, expectedRowVersion: 1, geometry: { ...geometry, x: 20 } }, { type: 'remove', instanceId, expectedRowVersion: 1 }]);
  await ok({ type: 'command', projectId: id, command: { type: 'undo', token: creation.undoToken } });
  const before = await state();
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await service.request({ type: 'command', projectId: id, command: { type: 'undo', token: removal.undoToken } })).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(await state()).toEqual(before);
  }
  await ok({ type: 'command', projectId: id, command: { type: 'redo' } });
  await ok({ type: 'command', projectId: id, command: { type: 'undo', token: removal.undoToken } });
  expect((await state()).instances[0]).toMatchObject({ removed: false, rowVersion: 3 });
  const b = create() as Extract<WorkspaceAction, { type: 'create' }>, second = randomUUID();
  await batch([b, { type: 'place', instanceId: second, objectId: b.objectId, geometry }]);
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  await ok({ type: 'command', projectId: id, command: { type: 'redo' } });
  expect((await state()).objects.find(o => o.id === b.objectId)!.active).toBe(true);
  expect((await state()).instances.find(i => i.id === second)!.removed).toBe(false);
});
it.runIf(process.platform === 'win32')('Windows junctions cannot expose external database files through open or raw rescue', async () => {
  await ok({ type: 'close', projectId: id });
  const outside = join(root, 'outside'); renameSync(join(projectPath, '.morpho'), outside);
  symlinkSync(outside, join(projectPath, '.morpho'), 'junction');
  const original = readFileSync(join(outside, 'project.sqlite'));
  expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(await service.request({ type: 'rescueRaw', path: projectPath, directory: root })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(readFileSync(join(outside, 'project.sqlite'))).toEqual(original);
});
it.runIf(process.platform === 'win32')('Windows assets reject case aliases and junction aliases of temp files and databases', async () => {
  mkdirSync(join(projectPath, '.morpho', 'tmp')); writeFileSync(join(projectPath, '.morpho', 'tmp', 'draft.bin'), 'draft');
  symlinkSync(join(projectPath, '.morpho'), join(projectPath, 'alias'), 'junction');
  for (const path of ['.MORPHO/TMP/draft.bin', 'alias/tmp/draft.bin', '.MORPHO/PROJECT.SQLITE', 'alias/project.sqlite']) {
    const bytes = readFileSync(join(projectPath, path));
    expect(await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{ type: 'asset', asset: { id: randomUUID(), path, ownership: 'internal', mime: 'application/octet-stream', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }] } })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  }
  expect((await state()).assets).toHaveLength(0);
  const journal = join(projectPath, 'journal.bin'); writeFileSync(journal, 'journal');
  symlinkSync(journal, file() + '-journal', 'file');
  try {
    expect(await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{ type: 'asset', asset: { id: randomUUID(), path: 'journal.bin', ownership: 'internal', mime: 'application/octet-stream', bytes: 7, sha256: createHash('sha256').update('journal').digest('hex') } }] } })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  } finally { rmSync(file() + '-journal'); }
  const bytes = Buffer.from('published'); writeFileSync(join(projectPath, 'generated', 'valid.bin'), bytes);
  symlinkSync(join(projectPath, 'generated'), join(projectPath, 'output-alias'), 'junction');
  await batch([{ type: 'asset', asset: { id: randomUUID(), path: 'output-alias/valid.bin', ownership: 'morpho_output', mime: 'application/octet-stream', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }]);
  expect((await state()).assets).toHaveLength(1);
});
it('catalog opens check the expected identity after another project replaces the directory', async () => {
  await ok({ type: 'close', projectId: id });
  const other = (await ok({ type: 'create', parent: root, name: 'Other' })).project!;
  await ok({ type: 'close', projectId: other.id });
  renameSync(projectPath, join(root, 'moved-original')); renameSync(other.path, projectPath);
  expect(await service.request({ type: 'open', path: projectPath, expectedId: id })).toMatchObject({ ok: false, error: { code: 'identity' } });
  expect((await ok({ type: 'list' })).opened).toHaveLength(0);
  expect((await ok({ type: 'open', path: projectPath })).project!.id).toBe(other.id);
});
it('rescues distinct uncommitted edits and keeps failures until each exact retry or explicit discard', async () => {
  const a = create() as Extract<WorkspaceAction, { type: 'create' }>;
  await batch([a]);
  const db = new DatabaseSync(file()); db.exec("CREATE TRIGGER fail_edit BEFORE INSERT ON revisions BEGIN SELECT RAISE(FAIL,'failed edit'); END");
  const commands = ['unsaved first', 'unsaved second'].map(text => ({ type: 'batch' as const, actions: [{ type: 'edit' as const, objectId: a.objectId, revisionId: randomUUID(), expectedRowVersion: 1, content: content(text), assets: [], inputs: [] }] }));
  for (const command of commands) expect(await service.request({ type: 'command', projectId: id, command })).toMatchObject({ ok: false, error: { code: 'storage' } });
  db.exec('DROP TRIGGER fail_edit'); db.close();
  await batch([{ type: 'place', objectId: a.objectId, instanceId: randomUUID(), geometry }]);
  expect((await ok({ type: 'workspace', projectId: id })).project!.saveError).toBe('failed edit');
  const uncommitted = { commands, draft: content('still typing after failure') };
  const rescued = await ok({ type: 'rescue', projectId: id, directory: root, uncommitted });
  expect(JSON.parse(readFileSync(join(rescued.exportPath!, 'uncommitted.json'), 'utf8'))).toEqual({ status: 'uncommitted', ...uncommitted });
  expect(JSON.parse(readFileSync(join(rescued.exportPath!, 'workspace.json'), 'utf8')).revisions[0].content.text).toBe('first');
  await ok({ type: 'discardFailedCommand', projectId: id, command: commands[1] });
  expect((await ok({ type: 'workspace', projectId: id })).project!.saveError).toBe('failed edit');
  await ok({ type: 'command', projectId: id, command: commands[0], retry: true });
  expect((await ok({ type: 'workspace', projectId: id })).project!.saveError).toBeNull();
});
it.runIf(process.platform === 'win32')('Windows file symlinks cannot redirect the database or its SQLite sidecars', async () => {
  await ok({ type: 'close', projectId: id });
  const outside = join(root, 'outside.sqlite'); cpSync(file(), outside);
  const bytes = readFileSync(outside);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (!suffix) renameSync(file(), file() + '.original');
    symlinkSync(outside, file() + suffix, 'file');
    try {
      expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'invalid' } });
      expect(await service.request({ type: 'rescueRaw', path: projectPath, directory: root })).toMatchObject({ ok: false, error: { code: 'invalid' } });
      expect(readFileSync(outside)).toEqual(bytes);
    } finally { rmSync(file() + suffix); if (!suffix) renameSync(file() + '.original', file()); }
  }
  const entry = join(projectPath, 'Project.morpho'); renameSync(entry, entry + '.original'); symlinkSync(outside, entry, 'file');
  try {
    expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(readFileSync(outside)).toEqual(bytes);
  } finally { rmSync(entry); renameSync(entry + '.original', entry); }
  const actual = join(projectPath, 'database.sqlite'); renameSync(file(), actual); symlinkSync(actual, file(), 'file');
  await ok({ type: 'open', path: projectPath }); await ok({ type: 'close', projectId: id });
  const rescued = await ok({ type: 'rescueRaw', path: projectPath, directory: root });
  const copy = new DatabaseSync(join(rescued.exportPath!, 'project.sqlite'), { readOnly: true });
  try { expect(copy.prepare('SELECT id FROM project').get()!.id).toBe(id); } finally { copy.close(); }
  symlinkSync(outside, actual + '-wal', 'file');
  try {
    expect(await service.request({ type: 'open', path: projectPath })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(await service.request({ type: 'rescueRaw', path: projectPath, directory: root })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(readFileSync(outside)).toEqual(bytes);
  } finally { rmSync(actual + '-wal'); rmSync(file()); renameSync(actual, file()); }
}, 15000);
it.runIf(process.platform === 'win32')('an open project rejects internal junction retargeting and remains usable after restoring the path', async () => {
  await ok({ type: 'close', projectId: id });
  const internal = join(projectPath, '.morpho'), store = join(projectPath, 'store'), outside = join(root, 'outside');
  renameSync(internal, store); mkdirSync(outside); cpSync(join(store, 'project.sqlite'), join(outside, 'project.sqlite'));
  const bytes = readFileSync(join(outside, 'project.sqlite'));
  symlinkSync(store, internal, 'junction'); await ok({ type: 'open', path: projectPath });
  rmdirSync(internal); symlinkSync(outside, internal, 'junction');
  try {
    expect(await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [create()] } })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    const uncommitted = { commands: [], draft: content('recoverable draft') };
    const rescued = await ok({ type: 'rescue', projectId: id, directory: root, uncommitted });
    expect(JSON.parse(readFileSync(join(rescued.exportPath!, 'uncommitted.json'), 'utf8'))).toEqual({ status: 'uncommitted', ...uncommitted });
    expect(JSON.parse(readFileSync(join(rescued.exportPath!, 'report.json'), 'utf8')).missing)
      .toEqual(expect.arrayContaining([expect.stringContaining('Workspace unreadable'), expect.stringContaining('SQLite backup failed')]));
    expect(readFileSync(join(outside, 'project.sqlite'))).toEqual(bytes);
  } finally { rmdirSync(internal); symlinkSync(store, internal, 'junction'); }
  expect((await state()).objects).toHaveLength(0);
  await batch([create()]);
});
it('PM-04: persists revision_files, compact canvas projection and isolated view_settings without touching versions or undo', async () => {
  const db = new DatabaseSync(file());
  const fileId = randomUUID();
  db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,NULL)').run(fileId, 'notes.md', 'notes.md', 'md', 12, 100, 'available');
  db.close();
  const objId = randomUUID(), rev1 = randomUUID(), rev2 = randomUUID(), instHead = randomUUID(), instFixed = randomUUID(), copyId = randomUUID(), copyRev = randomUUID();
  await batch([
    { type: 'create', objectId: objId, revisionId: rev1, kind: 'document', content: content('v1 text'), assets: [], inputs: [], files: [{ fileId, role: 'source' }] },
    { type: 'place', instanceId: instHead, objectId: objId, geometry },
    { type: 'place', instanceId: instFixed, objectId: objId, fixedRevisionId: rev1, geometry: { ...geometry, x: 300, order: 1 } }
  ]);
  await batch([{ type: 'edit', objectId: objId, revisionId: rev2, expectedRowVersion: 1, content: content('v2 text'), assets: [], inputs: [], files: [{ fileId, role: 'source' }] }]);
  await batch([{ type: 'copy', sourceRevisionId: rev2, objectId: copyId, revisionId: copyRev }]);
  const projected = (await ok({ type: 'canvas', projectId: id })).canvas!;
  expect(projected.nodes).toHaveLength(2);
  expect(projected.nodes.find(n => n.instanceId === instHead)).toMatchObject({ revisionId: rev2, content: { text: 'v2 text' }, primaryFile: { id: fileId, status: 'available' } });
  expect(projected.nodes.find(n => n.instanceId === instFixed)).toMatchObject({ revisionId: rev1, fixedRevisionId: rev1, content: { text: 'v1 text' }, primaryFile: null });
  expect(projected.contents.find(c => c.objectId === copyId)).toMatchObject({ placedCount: 0, primaryFile: { id: fileId } });
  expect(await service.request({ type: 'command', projectId: id, command: { type: 'batch', actions: [{ type: 'create', objectId: randomUUID(), revisionId: randomUUID(), kind: 'document', content: content('bad'), assets: [], inputs: [], files: [{ fileId: randomUUID(), role: 'source' }] }] } })).toMatchObject({ ok: false, error: { code: 'invalid' } });

  const beforeState = await state();
  const viewStateA = { version: 1 as const, viewport: { x: -125.5, y: 88.25, zoom: 1.4 }, workLocation: { view: 'canvas' as const, viewport: { x: -125.5, y: 88.25, zoom: 1.4 }, focusInstanceId: instHead }, tool: 'hand' as const, resourcesOpen: true };
  await ok({ type: 'saveViewState', projectId: id, viewState: viewStateA });
  // Saving viewState does not mutate object/instance rowVersion or undo stack.
  expect(await state()).toEqual(beforeState);
  const projectB = (await ok({ type: 'create', parent: root, name: 'ProjectB' })).project!;
  const viewStateB = { version: 1 as const, viewport: { x: 420, y: -90, zoom: 0.75 }, workLocation: { view: 'canvas' as const, viewport: { x: 420, y: -90, zoom: 0.75 }, focusInstanceId: null }, tool: 'select' as const, resourcesOpen: false };
  await ok({ type: 'saveViewState', projectId: projectB.id, viewState: viewStateB });
  await ok({ type: 'close', projectId: id });
  await ok({ type: 'close', projectId: projectB.id });
  await ok({ type: 'open', path: projectPath });
  await ok({ type: 'open', path: projectB.path });
  expect((await ok({ type: 'canvas', projectId: id })).canvas!.viewState).toEqual(viewStateA);
  expect((await ok({ type: 'canvas', projectId: projectB.id })).canvas!.viewState).toEqual(viewStateB);
});

it('PM-11 commits 51 independent placements and rolls back stale group edits with one history step',async()=>{
  const groupId=randomUUID();
  const actions:WorkspaceAction[]=[{type:'group',groupId,kind:'section',title:'材料',geometry}];
  for(let i=0;i<51;i++){
    const objectId=randomUUID(), instanceId=randomUUID();
    actions.push({type:'create',objectId,revisionId:randomUUID(),kind:'topic',content:content(),assets:[],inputs:[]},
      {type:'place',instanceId,objectId,geometry},{type:'organize',instanceId,expectedRowVersion:1,sectionId:groupId,hidden:true,locked:true});
  }
  await batch(actions);
  const canvas=async()=>(await ok({type:'canvas',projectId:id})).canvas!;
  const snapshot=await canvas();
  expect(snapshot.nodes).toHaveLength(51);
  const member=snapshot.nodes[0];
  const db=service.context(id).db;
  expect(db.prepare('SELECT count(*) AS n FROM discoverable_objects').get()?.n).toBe(0);
  await expect(batch([{type:'layout',instanceId:member.instanceId,expectedRowVersion:member.instanceRowVersion,geometry}])).rejects.toThrow('锁定');
  await expect(batch([{type:'organize',instanceId:member.instanceId,expectedRowVersion:member.instanceRowVersion,hidden:false},
    {type:'updateGroup',groupId,expectedRowVersion:99,title:'未提交'}])).rejects.toThrow('conflict');
  expect(await canvas()).toEqual(snapshot);
  await ok({type:'command',projectId:id,command:{type:'undo'}});
  expect((await canvas()).nodes).toHaveLength(0);
  await ok({type:'command',projectId:id,command:{type:'redo'}});
  expect((await canvas()).nodes).toHaveLength(51);
  expect((await service.request({type:'command',projectId:id,command:{type:'batch',actions:Array(2049).fill(actions[0])}})).ok).toBe(false);
});

it('PM-11 migrates populated Schema 7 without changing revision, layout, presentation or asset identity',async()=>{
  const location=join(root,'schema-seven');mkdirSync(join(location,'.morpho'),{recursive:true});
  const db=new DatabaseSync(join(location,'.morpho','project.sqlite'));
  const projectId=randomUUID(),objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID(),assetId=randomUUID();
  db.exec(initialSchema+projectMigrations.filter(m=>m.version<=7).map(m=>m.sql).join(''));
  db.prepare('INSERT INTO project VALUES(?,?)').run(projectId,'Schema seven');
  db.exec('BEGIN');
  db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(assetId,'sources/old.png','user_file','image/png',10,'a'.repeat(64));
  db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(revisionId,objectId,JSON.stringify(content()));
  db.prepare('INSERT INTO revision_assets VALUES(?,?,?)').run(revisionId,assetId,'original');
  db.prepare('INSERT INTO objects VALUES(?,?,?,4,1)').run(objectId,'image',revisionId);
  db.prepare('INSERT INTO instances VALUES(?,?,?,?,8,0)').run(instanceId,objectId,revisionId,JSON.stringify(geometry));
  db.exec('COMMIT');
  const stamp=db.prepare('SELECT * FROM project_presentation').get();
  db.exec('PRAGMA user_version=7; PRAGMA application_id='+applicationId);db.close();
  await ok({type:'open',path:location});
  const upgraded=service.context(projectId);
  expect(upgraded.db.prepare('SELECT * FROM project_presentation').get()).toEqual(stamp);
  expect(upgraded.workspace.canvas()).toMatchObject({groups:[],nodes:[{instanceId,objectId,revisionId,geometry,instanceRowVersion:8,objectRowVersion:4,
    locked:false,hidden:false,stackId:null,sectionId:null,primaryAsset:{id:assetId}}]});
});

it('P12-01 migrates populated Schema 8 and preserves fixed links, hidden groups, cover, receipts, session and memory',async()=>{
  const location=join(root,'schema-eight');
  mkdirSync(join(location,'.morpho'),{recursive:true});
  const db=new DatabaseSync(join(location,'.morpho','project.sqlite'));
  const [projectId,objectId,revisionId,instanceId,assetId,fileId,sectionId,sessionId,runId,memoryId,op,slot,attempt]=Array.from({length:13},()=>randomUUID());
  const tables=['project_files','assets','revisions','objects','instances','canvas_groups','revision_assets','revision_files',
    'project_covers','image_operations','image_attempts','image_results','sessions','runs','session_entries','memory_revisions','memory_state'];
  db.exec(initialSchema+projectMigrations.filter(m=>m.version<=8).map(m=>m.sql).join(''));
  db.prepare('INSERT INTO project VALUES(?,?)').run(projectId,'Schema eight');
  db.exec('BEGIN');
  db.prepare('INSERT INTO assets VALUES(?,?,?,?,?,?)').run(assetId,'generated/old.png','morpho_output','image/png',10,'b'.repeat(64));
  db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?)').run(fileId,'generated/old.png','old.png','png',10,100,'available',assetId);
  db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(revisionId,objectId,JSON.stringify(content()));
  db.prepare('INSERT INTO revision_assets VALUES(?,?,?)').run(revisionId,assetId,'original');
  db.prepare('INSERT INTO revision_files VALUES(?,?,?)').run(revisionId,fileId,'source');
  db.prepare('INSERT INTO objects(id,kind,head_revision_id,row_version,active) VALUES (?,?,?,4,1)').run(objectId,'image',revisionId);
  db.prepare("INSERT INTO canvas_groups(id,kind,title,geometry,row_version,removed) VALUES (?,'section','Reference',?,2,0)").run(sectionId,JSON.stringify(geometry));
  db.prepare('INSERT INTO instances(id,object_id,fixed_revision_id,geometry,row_version,removed,hidden,sectionId) VALUES(?,?,?,?,8,0,1,?)').run(instanceId,objectId,revisionId,JSON.stringify(geometry),sectionId);
  db.prepare("INSERT INTO project_covers VALUES ('manual','keep-cover',?)").run(Buffer.from('same cover'));
  db.prepare("INSERT INTO sessions(id,projectId,name,selected,updated) VALUES (?,?,'Session',1,100)").run(sessionId,projectId);
  db.prepare("INSERT INTO runs(id,sessionId,started,ended,status) VALUES (?,?,1,2,'completed')").run(runId,sessionId);
  db.prepare("INSERT INTO session_entries VALUES (?,1,?,?)").run(sessionId,runId,JSON.stringify({message:{role:'user',content:'retained',timestamp:1}}));
  db.prepare("INSERT INTO memory_revisions(id,project_id,version,content,actor,source_kind,created_at) VALUES (?,?,1,'saved memory','user','user_edit',2)").run(memoryId,projectId);
  db.prepare('INSERT INTO memory_state VALUES (?,?,1,2)').run(projectId,memoryId);
  db.prepare("INSERT INTO image_operations(id,projectId,sessionId,runId,status,plan,authorizedAt) VALUES (?,?,?,?,'approved','{}',100)").run(op,projectId,sessionId,runId);
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES (?,?,0)').run(slot,op);
  db.prepare("INSERT INTO image_attempts(id,slotId,identity,taskId,remote,credits,assetId,objectId,revisionId,instanceId) VALUES (?,?,'fixture','retained-task','succeeded',3,?,?,?,?)").run(attempt,slot,assetId,objectId,revisionId,instanceId);
  db.prepare('INSERT INTO image_results VALUES (?,0,?,?,?)').run(attempt,assetId,objectId,revisionId);
  db.exec('COMMIT');
  const rows=tables.map(table=>db.prepare('SELECT * FROM '+table).all());
  db.exec('PRAGMA user_version=8; PRAGMA application_id='+applicationId);
  db.close();
  expect((await ok({type:'open',path:location})).project?.schemaVersion).toBe(18);
  const opened=service.context(projectId);
  const migrated = tables.map(table=>opened.db.prepare('SELECT * FROM '+table).all());
  const sessionRows = migrated[tables.indexOf('sessions')];
  expect(sessionRows).toMatchObject([{ named: 1, deleted: 0 }]);
  for (const row of sessionRows) { delete row.named; delete row.deleted; }
  for (const row of migrated[tables.indexOf('image_operations')]) {
    expect(row.archived).toBe(0);
    delete row.archived;
  }
  for (const row of migrated[tables.indexOf('canvas_groups')]) {
    expect(row.delivery).toBe(0);
    delete row.delivery;
  }
  Object.assign(rows[tables.indexOf('image_attempts')][0], { stem: null, finalDigest: null, finalFormat: null });
  expect(migrated).toEqual(rows);
  expect(opened.db.prepare('PRAGMA quick_check').get()).toMatchObject({quick_check:'ok'});
  expect(opened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(opened.workspace.canvas().nodes[0]).toMatchObject({instanceId,hidden:true,sectionId,fixedRevisionId:revisionId});
});

it('PM-11 keeps images moved inside an expanded stack and undoes detaching its last pair', async () => {
  const groupId = randomUUID();
  const actions: WorkspaceAction[] = [{ type: 'group', groupId, kind: 'stack', title: '选图', geometry: { ...geometry, width: 500 } }];
  for (const x of [0, 220]) {
    const objectId = randomUUID(), instanceId = randomUUID();
    actions.push(
      { type: 'create', objectId, revisionId: randomUUID(), kind: 'image', content: content(), assets: [], inputs: [] },
      { type: 'place', instanceId, objectId, geometry: { ...geometry, x } },
      { type: 'organize', instanceId, expectedRowVersion: 1, stackId: groupId }
    );
  }
  await batch(actions);
  const canvas = () => service.context(id).workspace.canvas();
  const instanceId = canvas().nodes.find(node => node.geometry.x === 0)!.instanceId;
  async function move(x: number) {
    const node = canvas().nodes.find(item => item.instanceId === instanceId)!;
    await batch([{ type: 'layout', instanceId, expectedRowVersion: node.instanceRowVersion, geometry: { ...geometry, x } }]);
  }
  await move(45);
  expect(canvas().nodes.every(node => node.stackId === groupId)).toBe(true);
  await move(600);
  expect(canvas().groups).toEqual([]);
  expect(canvas().nodes.every(node => node.stackId === null)).toBe(true);
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect(canvas().nodes.find(node => node.instanceId === instanceId)).toMatchObject({ stackId: groupId, geometry: { x: 45 } });
  expect(canvas().groups).toHaveLength(1);
});

it('PM-11 assigns new placements and ordinary moves by the same section rule and versions membership', async () => {
  const lower = randomUUID(), upper = randomUUID();
  const canvas = () => service.context(id).workspace.canvas();
  await batch([
    { type: 'group', groupId: lower, kind: 'section', title: '底层', geometry: { ...geometry, width: 420 } },
    { type: 'group', groupId: upper, kind: 'section', title: '上层', geometry: { ...geometry, x: 80, width: 240, order: 1 } }
  ]);
  const existing = create(), existingId = randomUUID();
  await batch([existing, { type: 'place', objectId: existing.objectId, instanceId: existingId, geometry: { ...geometry, x: 500 } }]);
  const placement = () => canvas().nodes.find(node => node.instanceId === existingId)!;
  const move = (x: number) => batch([{ type: 'layout', instanceId: existingId, expectedRowVersion: placement().instanceRowVersion, geometry: { ...geometry, x } }]);
  expect(placement().sectionId).toBeNull();
  await move(0);
  expect(placement().sectionId).toBe(upper);
  await move(-60);
  await move(0);
  expect(placement().sectionId).toBe(lower);

  const upperVersion = canvas().groups!.find(group => group.id === upper)!.rowVersion;
  const added = create(), addedId = randomUUID();
  const result = await batch([added, { type: 'place', objectId: added.objectId, instanceId: addedId, geometry }]);
  expect(result.change?.groups).toEqual([{ id: upper, rowVersion: upperVersion + 1 }]);
  expect(canvas().nodes.find(node => node.instanceId === addedId)).toMatchObject({ sectionId: upper, stackId: null });
  await expect(batch([{ type: 'updateGroup', groupId: upper, expectedRowVersion: upperVersion, title: '过期容器' }])).rejects.toThrow('conflict');
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect(canvas().nodes).toEqual([expect.objectContaining({ instanceId: existingId, sectionId: lower })]);
  expect(service.context(id).workspace.instance(addedId)).toMatchObject({ removed: true, sectionId: null });
  await ok({ type: 'command', projectId: id, command: { type: 'redo' } });
  expect(canvas().nodes.find(node => node.instanceId === addedId)?.sectionId).toBe(upper);
});

it('GR-07a reframe commits geometry and membership together, with rollback, undo and redo', async () => {
  const workspace = service.context(id).workspace;
  const frame = randomUUID(), fallback = randomUUID(), delivery = randomUUID(), stack = randomUUID();
  const group = (groupId:string, x:number, width:number, order:number, kind:'section'|'stack'='section'): WorkspaceAction =>
    ({type:'group',groupId,kind,title:groupId,geometry:{...geometry,x,width,order},...(groupId===delivery?{delivery:true}:{})});
  const card = (x:number, kind:'topic'|'image'='topic') => {
    const instanceId = randomUUID(), object = {...create(),kind};
    const place:WorkspaceAction = {type:'place',instanceId,objectId:object.objectId,geometry:{...geometry,x,width:80}};
    return {instanceId,object,place};
  };
  const original = card(20), kept = card(133), newMember = card(300,'image'), fixed = card(350);
  const left = card(155,'image'), right = card(500,'image'), unaffected = card(900);
  const cards = [original,kept,newMember,fixed,left,right,unaffected];
  // Create the overlapping frame after the original placement already has an owner.
  await batch([group(frame,0,180,3), original.object, original.place, group(fallback,0,85,1),
    group(delivery,375,70,5), group(stack,240,120,4,'stack'),
    ...[kept,newMember,left,right,unaffected].flatMap(({object,place})=>[object,place]),
    {type:'organize',instanceId:newMember.instanceId,expectedRowVersion:1,locked:true,hidden:true},
    ...[left,right].map(({instanceId})=>({type:'organize' as const,instanceId,expectedRowVersion:1,sectionId:null,stackId:stack}))
  ]);
  workspace.execute({type:'batch',actions:[fixed.object,
    {type:'place',instanceId:fixed.instanceId,objectId:fixed.object.objectId,fixedRevisionId:fixed.object.revisionId,
      geometry:{...geometry,x:350,width:80}}
  ]},undefined,{deliveryPlacements:new Map([[fixed.instanceId,delivery]])});
  expect(workspace.instance(fixed.instanceId).sectionId).toBe(delivery);
  const before = workspace.canvas();
  const beforeFrame = workspace.group(frame);
  const action: WorkspaceAction = {type:'reframeSection',groupId:frame,expectedRowVersion:beforeFrame.rowVersion,
    geometry:{...beforeFrame.geometry,x:130,width:290}};
  // The second action fails after reframe has written both the frame and members.
  await expect(batch([action,{type:'organize',instanceId:newMember.instanceId,expectedRowVersion:1,locked:false}]))
    .rejects.toThrow('conflict');
  expect(workspace.canvas()).toEqual(before);
  const result = await batch([action]);
  expect(result.change?.groups?.map(g=>g.id)).toEqual(expect.arrayContaining([frame,fallback,stack]));
  const actual = cards.map(({instanceId})=>workspace.instance(instanceId));
  expect(actual.map(n=>n.sectionId)).toEqual([fallback,frame,frame,delivery,frame,frame,null]);
  expect(actual[2]).toMatchObject({locked:true,hidden:true});
  expect(actual.map(n=>n.geometry)).toEqual(cards.map(({instanceId})=>before.nodes.find(n=>n.instanceId===instanceId)?.geometry));
  expect(actual[3].rowVersion).toBe(before.nodes.find(n=>n.instanceId===fixed.instanceId)?.instanceRowVersion);
  expect(actual[3].fixedRevisionId).toBe(fixed.object.revisionId);
  expect(workspace.group(stack).geometry).toEqual(before.groups!.find(g=>g.id===stack)?.geometry);
  await expect(batch([action])).rejects.toThrow('conflict');
  await ok({type:'command',projectId:id,command:{type:'undo'}});
  expect(workspace.group(frame).geometry).toEqual(beforeFrame.geometry);
  expect(cards.map(({instanceId})=>workspace.instance(instanceId).sectionId)).toEqual([frame,frame,null,delivery,null,null,null]);
  await ok({type:'command',projectId:id,command:{type:'redo'}});
  expect(cards.map(({instanceId})=>workspace.instance(instanceId).sectionId)).toEqual(actual.map(n=>n.sectionId));
  const current = workspace.group(frame);
  await batch([{type:'updateGroup',groupId:frame,expectedRowVersion:current.rowVersion,locked:true}]);
  await expect(batch([{...action,expectedRowVersion:current.rowVersion+1}])).rejects.toThrow('容器位置已锁定');
});

it('PM-20 persists independent starred and benchmark attributes with OCC, undo/redo, fixed placements and reopen', async () => {
  const objectId = randomUUID(), rev1 = randomUUID(), rev2 = randomUUID();
  const liveInstance = randomUUID(), fixedInstance = randomUUID();
  await batch([
    { type: 'create', objectId, revisionId: rev1, kind: 'image', content: content('v1'), assets: [], inputs: [] },
    { type: 'place', instanceId: liveInstance, objectId, geometry }
  ]);
  await batch([
    { type: 'editText', objectId, revisionId: rev2, expectedRowVersion: 1, title: 'Card v2', text: 'v2' },
    { type: 'place', instanceId: fixedInstance, objectId, fixedRevisionId: rev1, geometry: { ...geometry, x: 260 } }
  ]);
  const canvas = () => service.context(id).workspace.canvas();
  expect(canvas().contents.find(c => c.objectId === objectId)?.attributes).toEqual({});

  await batch([{ type: 'attributes', objectId, expectedRowVersion: 2, attributes: { starred: true } }]);
  await expect(batch([{ type: 'attributes', objectId, expectedRowVersion: 2, attributes: { benchmark: true } }])).rejects.toThrow('conflict');
  await batch([{ type: 'attributes', objectId, expectedRowVersion: 3, attributes: { benchmark: true } }]);

  const after = canvas();
  expect(after.contents.find(c => c.objectId === objectId)?.attributes).toEqual({ starred: true, benchmark: true });
  expect(after.nodes.find(n => n.instanceId === liveInstance)?.attributes).toEqual({ starred: true, benchmark: true });
  expect(after.nodes.find(n => n.instanceId === fixedInstance)).toMatchObject({
    revisionId: rev1,
    fixedRevisionId: rev1,
    attributes: { starred: true, benchmark: true }
  });

  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect(canvas().contents.find(c => c.objectId === objectId)?.attributes).toEqual({ starred: true });
  await ok({ type: 'command', projectId: id, command: { type: 'redo' } });
  expect(canvas().contents.find(c => c.objectId === objectId)?.attributes).toEqual({ starred: true, benchmark: true });

  await ok({ type: 'close', projectId: id });
  await ok({ type: 'open', path: projectPath });
  expect(canvas().contents.find(c => c.objectId === objectId)?.attributes).toEqual({ starred: true, benchmark: true });
});

it('GR-08 protects delivery members from stationary section reassignment and mixed stacking', async () => {
  const workspace = service.context(id).workspace;
  const delivery = randomUUID(), normal = randomUUID(), mixedStack = randomUUID(), deliveryStack = randomUUID();
  const make = (x: number) => {
    const instanceId = randomUUID(), obj = { ...create(), kind: 'image' as const };
    return { instanceId, obj, place: { type: 'place' as const, instanceId, objectId: obj.objectId, geometry: { ...geometry, x, width: 80 } } };
  };
  const d1 = make(40), d2 = make(140), outside = make(320);
  workspace.execute({ type: 'batch', actions: [
    { type: 'group', groupId: delivery, kind: 'section', delivery: true, title: 'Delivery', geometry: { ...geometry, x: 20, width: 220, order: 1 } },
    { type: 'group', groupId: normal, kind: 'section', title: 'Normal', geometry: { ...geometry, x: 300, width: 160, order: 2 } },
    d1.obj, { ...d1.place, fixedRevisionId: d1.obj.revisionId },
    d2.obj, { ...d2.place, fixedRevisionId: d2.obj.revisionId },
    outside.obj, outside.place
  ] }, undefined, { deliveryPlacements: new Map([[d1.instanceId, delivery], [d2.instanceId, delivery]]) });

  // Stationary organize into a normal section or mixed stack is rejected atomically.
  await expect(batch([
    { type: 'organize', instanceId: d1.instanceId, expectedRowVersion: 1, sectionId: normal }
  ])).rejects.toThrow('普通分区不影响已选用的交付区成员');
  await expect(batch([
    { type: 'group', groupId: mixedStack, kind: 'stack', title: 'Mixed', geometry: { ...geometry, x: 40, width: 120, order: 3 } },
    { type: 'organize', instanceId: d1.instanceId, expectedRowVersion: 1, stackId: mixedStack, sectionId: null },
    { type: 'organize', instanceId: outside.instanceId, expectedRowVersion: 1, stackId: mixedStack, sectionId: null }
  ])).rejects.toThrow('普通分区不影响已选用的交付区成员');
  expect(workspace.instance(d1.instanceId)).toMatchObject({ sectionId: delivery, stackId: null, rowVersion: 1 });

  // Stacking inside the same delivery section, carrying a stack out, and explicit removal remain valid.
  await batch([
    { type: 'group', groupId: deliveryStack, kind: 'stack', title: 'In Delivery', geometry: { ...geometry, x: 40, width: 120, order: 3 } },
    { type: 'organize', instanceId: d1.instanceId, expectedRowVersion: 1, stackId: deliveryStack, sectionId: delivery },
    { type: 'organize', instanceId: d2.instanceId, expectedRowVersion: 1, stackId: deliveryStack, sectionId: delivery }
  ]);
  expect(workspace.instance(d1.instanceId)).toMatchObject({ sectionId: delivery, stackId: deliveryStack });
  await batch([
    { type: 'updateGroup', groupId: deliveryStack, expectedRowVersion: 1, geometry: { ...geometry, x: 320, width: 120, order: 3 } },
    { type: 'carry', instanceId: d1.instanceId, expectedRowVersion: 2, groupId: deliveryStack, delta: { x: 280, y: 0 } },
    { type: 'carry', instanceId: d2.instanceId, expectedRowVersion: 2, groupId: deliveryStack, delta: { x: 280, y: 0 } },
    { type: 'organize', instanceId: d1.instanceId, expectedRowVersion: 3, sectionId: normal },
    { type: 'organize', instanceId: d2.instanceId, expectedRowVersion: 3, sectionId: normal }
  ]);
  expect(workspace.instance(d1.instanceId).sectionId).toBe(normal);
  await ok({ type: 'command', projectId: id, command: { type: 'undo' } });
  expect(workspace.instance(d1.instanceId).sectionId).toBe(delivery);
  await batch([
    { type: 'organize', instanceId: d1.instanceId, expectedRowVersion: 5, sectionId: null },
    { type: 'organize', instanceId: d2.instanceId, expectedRowVersion: 5, sectionId: null }
  ]);
  expect(workspace.instance(d1.instanceId).sectionId).toBeNull();
  expect(workspace.instance(d2.instanceId).sectionId).toBeNull();
});
