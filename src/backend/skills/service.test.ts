import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MAX_SKILL_FILE_BYTES, type SkillChangeEvent, type SkillManagementRequest } from '../../shared/skills';
import { AppPreferencesService } from '../config/app-preferences';
import { ProjectService } from '../projects/service';
import { SkillService } from './service';

let root: string;
let data: string;
let builtin: string;
let preferences: AppPreferencesService;
let projects: ProjectService;
let skills: SkillService;
let events: SkillChangeEvent[];

async function startProject(name: string) {
  const result = await projects.request({ type: 'create', parent: root, name });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.project!;
}

async function pack(dir: string, name = 'source-skill', description = 'Trigger source') {
  await mkdir(join(dir, 'references', 'nested'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\n---\n# Original body\n');
  await writeFile(join(dir, 'references', 'nested', 'notes.md'), '# Original reference\n');
}

function value(request: SkillManagementRequest) {
  const result = skills.manage(request);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

function editable(skillId: string, projectId?: string, file = 'SKILL.md') {
  const detail = value({ type: 'detail', projectId, skillId, file });
  if (detail.kind !== 'detail' || detail.preview.kind !== 'text' || !detail.preview.editVersion) {
    throw new Error('Expected editable text');
  }
  return { type: 'save' as const, projectId, skillId, file, expectedVersion: detail.preview.editVersion, text: detail.preview.text };
}

function changed(request: SkillManagementRequest) {
  const result = value(request);
  if (result.kind !== 'changed') throw new Error('Expected changed result');
  return result.skillId;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm17-service-')));
  data = join(root, 'data');
  builtin = join(root, 'builtin');
  projects = new ProjectService(data);
  preferences = new AppPreferencesService(data, projects);
  events = [];
  skills = new SkillService(data, projects, preferences, { builtinDir: builtin, emit: event => events.push(event) });
});

afterEach(async () => {
  skills.shutdown();
  await projects.shutdown();
  await rm(root, { recursive: true, force: true });
});

it('notifies the requested scope after manual refresh and keeps list queries silent', async () => {
  const project = await startProject('Manual refresh');
  await pack(join(builtin, 'original'));
  const skillId = 'builtin:original';
  expect(skills.request({ type: 'list', projectId: project.id })).toMatchObject({ ok: true, value: { effectiveIds: [skillId] } });
  // Preferences are outside the watched Skill roots.
  preferences.updateGlobal(current => {
    current.skills.states[skillId] = 'disabled';
    return current;
  });
  expect(events).toEqual([]);
  expect(skills.request({ type: 'refresh', projectId: project.id })).toMatchObject({ ok: true, value: { effectiveIds: [] } });
  expect(skills.request({ type: 'list', projectId: project.id })).toMatchObject({ ok: true, value: { effectiveIds: [] } });
  expect(events).toEqual([{ projectId: project.id }]);
  expect(skills.request({ type: 'refresh' })).toMatchObject({ ok: true, value: { effectiveIds: [] } });
  expect(skills.request({ type: 'list' })).toMatchObject({ ok: true, value: { effectiveIds: [] } });
  expect(skills.request({ type: 'refresh', projectId: randomUUID() })).toMatchObject({ ok: false, error: { code: 'closed' } });
  expect(events).toEqual([{ projectId: project.id }, {}]);
});

it('creates distinct disabled packages before preferences exist, persists scoped config, and removes only the selected package', async () => {
  const create = { type: 'create', name: '结构方案: A + B?', description: 'when: aliases *name\n---\n触发' } as const;
  const user = changed(create);
  const other = changed(create);
  expect(user).not.toBe(other);
  expect(skills.catalog().effectiveIds).toEqual([]);
  expect(skills.catalog().skills.find(item => item.id === user)).toMatchObject({ status: 'valid', name:create.name, description: create.description });
  const alpha = await startProject('Alpha');
  const beta = await startProject('Beta');
  const project = changed({ ...create, projectId: alpha.id, name: 'Local alpha' });
  expect(skills.catalog().skills.map(item => item.id)).toEqual(expect.arrayContaining([user, other]));
  expect(skills.catalog().skills.map(item => item.id)).not.toContain(project);
  expect(skills.catalog(beta.id).skills.map(item => item.id)).not.toContain(project);
  expect(skills.catalog(alpha.id).effectiveIds).toEqual([]);

  for (const invalid of ['../../outside', 'NUL.md', 'COM1.txt', 'name.', 'name ', '\\\\server\\share', 'D:\\alt']) {
    expect(skills.manage({ ...create, name: invalid })).toMatchObject({ ok: false });
  }
  expect((await readdir(join(data, 'skills'))).sort()).toEqual([user.slice(5), other.slice(5)].sort());

  expect(skills.request({ type: 'setGlobal', skillId: 'user:unknown', enabled: true })).toMatchObject({ ok: false });
  expect(skills.request({ type: 'setProject', projectId: beta.id, skillId: project, mode: 'enable' })).toMatchObject({ ok: false });
  expect(skills.request({ type: 'setProject', projectId: alpha.id, skillId: project, mode: 'inherit' })).toMatchObject({ ok: false });
  expect(preferences.readGlobal().skills.states).toEqual({});
  expect(projects.context(beta.id).db.prepare('SELECT * FROM project_skill_overrides').all()).toEqual([]);
  skills.setGlobalState(user, true);
  skills.setProjectOverride(alpha.id, project, 'enable');
  skills.setProjectOverride(beta.id, user, 'disable');
  expect(skills.catalog(alpha.id).effectiveIds).toEqual(expect.arrayContaining([user, project]));
  expect(skills.catalog(beta.id).effectiveIds).toEqual([]);
  expect((await projects.request({ type: 'close', projectId: beta.id })).ok).toBe(true);
  skills.closeProject(beta.id);
  expect(skills.manage({ type: 'detail', projectId: beta.id, skillId: user })).toMatchObject({ ok: false, error: { code: 'closed' } });
  expect((await projects.request({ type: 'open', path: beta.path })).ok).toBe(true);
  expect(skills.catalog(beta.id).skills.find(item => item.id === user)).toMatchObject({ projectOverride: 'disable' });
  skills.setProjectOverride(beta.id, user, 'inherit');
  expect(skills.catalog(beta.id).effectiveIds).toContain(user);

  skills.setProjectOverride(alpha.id, user, 'enable');
  skills.setProjectOverride(beta.id, user, 'enable');
  expect((await projects.request({ type: 'close', projectId: beta.id })).ok).toBe(true);
  skills.closeProject(beta.id);
  changed({ type: 'delete', skillId: user });
  expect(preferences.readGlobal().skills.states).toEqual({});
  expect(projects.context(alpha.id).db.prepare('SELECT skill_id FROM project_skill_overrides').all()).toEqual([{ skill_id: project }]);
  const replacement = changed(create);
  expect(replacement).not.toBe(user);
  expect((await projects.request({ type: 'open', path: beta.path })).ok).toBe(true);
  expect(skills.catalog(beta.id).effectiveIds).toEqual([]);
  expect(projects.context(beta.id).db.prepare('SELECT skill_id FROM project_skill_overrides').all()).toEqual([{ skill_id: user }]);
  expect(await readdir(join(data, 'skills'))).toHaveLength(2);

  skills.shutdown();
  skills = new SkillService(data, projects, preferences, { builtinDir: builtin });
  expect(skills.catalog(alpha.id).effectiveIds).toEqual([project]);
  changed({ type: 'delete', projectId: alpha.id, skillId: project });
  expect(skills.catalog(alpha.id).effectiveIds).toEqual([]);
});

it('copies a complete pack, keeps identical names independent until enabled, and distinguishes preview from Agent permissions', async () => {
  const source = join(builtin, 'original');
  await pack(source);
  await writeFile(join(source, 'script.ps1'), 'script bytes');
  await writeFile(join(source, 'raw.html'), '<script>this is previewed as text</script>');
  await writeFile(join(source, 'references', 'diagram.pdf'), Buffer.from([9, 2, 7]));
  const original = 'builtin:original';
  const pid = (await startProject('Copy project')).id;
  const id = changed({ type: 'copy', skillId: original, projectId: pid });
  const directory = join(data, 'skills', id.slice(5));
  expect(await readFile(join(directory, 'SKILL.md'))).toEqual(await readFile(join(source, 'SKILL.md')));
  expect(await readFile(join(directory, 'script.ps1'), 'utf8')).toBe('script bytes');
  expect(await readFile(join(directory, 'references', 'diagram.pdf'))).toEqual(Buffer.from([9, 2, 7]));
  expect(value({ type: 'detail', skillId: id, file: 'references/nested/notes.md' })).toMatchObject({
    canOpen: true, canDelete: true, file: 'references/nested/notes.md', preview: { kind: 'text', text: '# Original reference\n' }
  });
  expect(value({ type: 'detail', skillId: id, file: 'raw.html' })).toMatchObject({
    preview: { kind: 'text', markdown: false }, files: expect.arrayContaining([{ path: 'raw.html', previewable: true, openable: false }])
  });
  expect(skills.openTarget({ type: 'file', skillId: id, file: 'references/diagram.pdf', action: 'open' })).toMatchObject({
    ok: true, value: { path: join(directory, 'references', 'diagram.pdf'), action: 'open' }
  });
  for (const file of ['script.ps1', 'raw.html']) {
    expect(skills.openTarget({ type: 'file', skillId: id, file, action: 'open' })).toMatchObject({ ok: false });
    expect(skills.openTarget({ type: 'file', skillId: id, file, action: 'locate' })).toMatchObject({ ok: true });
  }
  expect(skills.openTarget({ type: 'file', skillId: original, file: 'SKILL.md', action: 'open' })).toMatchObject({ ok: false });
  expect(skills.openTarget({ type: 'package', skillId: original })).toMatchObject({ ok: true });
  expect(skills.validateSelection(pid, [id])).toMatchObject({ ok: false });
  expect(() => skills.readSkillFile(pid, id)).toThrow('未启用');
  skills.setGlobalState(id, true);
  expect(skills.catalog(pid).effectiveIds).toEqual([]);
  expect(skills.catalog(pid).skills.filter(item => item.conflict).map(item => item.id)).toEqual([original, id]);
  expect(() => skills.readSkillFile(pid, id)).toThrow('冲突');
  skills.setGlobalState(original, false);
  expect(skills.readSkillFile(pid, id).text).toContain('Original body');
  expect(skills.manage({ type: 'delete', skillId: original })).toMatchObject({ ok: false });
  await writeFile(join(directory, 'SKILL.md'), '# Broken but safe');
  expect(value({ type: 'detail', skillId: id })).toMatchObject({ preview: { kind: 'text', text: '# Broken but safe', markdown: false } });
  changed({ type: 'delete', skillId: id });
  expect(await readFile(join(source, 'SKILL.md'), 'utf8')).toContain('Original body');
});

it('rejects junctions and escaped targets, bounds preview and copy, and leaves original bytes on storage failures', async () => {
  const userRoot = join(data, 'skills');
  const outside = join(root, 'outside');
  await pack(outside, 'secret');
  const other = join(userRoot, 'good');
  await pack(other, 'good');
  const directory = join(userRoot, 'suspicious');
  await pack(directory, 'suspicious');
  await symlink(outside, join(directory, 'references', 'redirect'), 'junction');
  await symlink(other, join(userRoot, 'sibling'), 'junction');
  await link(join(outside, 'SKILL.md'), join(directory, 'hard.md'));
  const skillId = 'user:suspicious';
  for (const file of ['references/redirect/SKILL.md', '../good/SKILL.md', 'C:/Windows/file.md', '//server/share', 'hard.md']) {
    expect(value({ type: 'detail', skillId, file })).toMatchObject({
      canLocate: false, omittedFiles: true, preview: { kind: 'unavailable' }
    });
    expect(skills.openTarget({ type: 'file', skillId, file, action: 'locate' })).toMatchObject({ ok: false });
  }
  expect(skills.manage({ type: 'copy', skillId })).toMatchObject({ ok: false });
  expect(skills.manage({ type: 'delete', skillId })).toMatchObject({ ok: false });
  expect(skills.manage({ type: 'delete', skillId: 'user:sibling' })).toMatchObject({ ok: false });
  expect(await readdir(userRoot)).toEqual(['good', 'sibling', 'suspicious']);

  await writeFile(join(other, 'size.txt'), Buffer.alloc(256 * 1024 + 1, 65));
  expect(value({ type: 'detail', skillId: 'user:good', file: 'size.txt' })).toMatchObject({
    canLocate: true, preview: { kind: 'unavailable', message: expect.stringContaining('256 KB') }
  });
  await writeFile(join(other, 'size.txt'), Buffer.alloc(64 * 1024 * 1024 + 1));
  expect(skills.manage({ type: 'copy', skillId: 'user:good' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('64 MB') } });
  expect(await readdir(userRoot)).toEqual(['good', 'sibling', 'suspicious']);

  const missing = join(root, 'blocked-data');
  const badSkills = new SkillService(missing, projects, new AppPreferencesService(missing), { builtinDir: builtin });
  try {
    await mkdir(missing);
    await writeFile(join(missing, 'skills'), 'Existing file, never overwrite');
    expect(badSkills.manage({ type: 'create', name: 'Create denied', description: 'Trigger' })).toMatchObject({ ok: false });
    expect(await readFile(join(missing, 'skills'), 'utf8')).toBe('Existing file, never overwrite');
  } finally { badSkills.shutdown(); }

  await rename(userRoot, join(data, 'moved'));
  await symlink(outside, userRoot, 'junction');
  expect(skills.catalog().skills).toEqual([expect.objectContaining({ id: 'user:_root', status: 'invalid' })]);
  expect(value({ type: 'detail', skillId: 'user:_root' })).toMatchObject({ canOpen: false, canDelete: false, canLocate: false });
  expect(skills.openTarget({ type: 'root' })).toMatchObject({ ok: false });
  expect(skills.manage({ type: 'create', name: 'New', description: 'Trigger' })).toMatchObject({ ok: false });
  expect(await readFile(join(outside, 'SKILL.md'), 'utf8')).toContain('name: secret');
});

it('saves self-managed text with scoped version checks and refreshes Agent eligibility without enabling copies', async () => {
  const alpha = await startProject('Skill edit alpha');
  const beta = await startProject('Skill edit beta');
  await pack(join(builtin, 'original'));
  const external = join(root, 'mounted');
  await pack(external, 'Mounted source');
  const mount = skills.mountDirectory(external).mountedDirs[0];
  const user = changed({ type: 'copy', skillId: 'builtin:original', projectId: alpha.id });
  const folder = join(data, 'skills', user.slice(5));
  const globalEdit = editable(user, alpha.id);
  for (const skillId of ['builtin:original', 'external:' + mount.id + ':.']) {
    const view = value({ type: 'detail', skillId });
    expect(view).toMatchObject({ preview: { kind: 'text' } });
    if (view.kind !== 'detail' || view.preview.kind !== 'text') throw new Error('Expected read-only preview');
    expect(view.preview.editVersion).toBeUndefined();
    expect(skills.manage({ ...globalEdit, skillId })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  }

  events.length = 0;
  expect(skills.manage({ ...globalEdit, text: globalEdit.text.replace('Trigger source', 'Fresh trigger') })).toEqual({
    ok: true, value: { kind: 'saved' }
  });
  expect(events).toEqual([{}]);
  expect(skills.catalog(beta.id).skills.find(skill => skill.id === user)).toMatchObject({
    description: 'Fresh trigger', globalEnabled: false, effectiveEnabled: false
  });
  expect(await readFile(join(builtin, 'original', 'SKILL.md'), 'utf8')).toContain('Trigger source');
  expect(skills.manage({ ...globalEdit, text: 'Stale draft from the original window' }))
    .toMatchObject({ ok: false, error: { code: 'conflict' } });

  const own = changed({ type: 'create', projectId: alpha.id, name: 'Alpha editable', description: 'Local trigger' });
  const edit = editable(own, alpha.id);
  const valid = edit.text;
  skills.setProjectOverride(alpha.id, own, 'enable');
  expect(skills.effectiveSkills(alpha.id).some(skill => skill.id === own)).toBe(true);
  expect(skills.manage({ ...edit, projectId: beta.id, text: '# Wrong scope' })).toMatchObject({ ok: false });
  events.length = 0;
  expect(skills.manage({ ...edit, text: '# Invalid but safe text' })).toMatchObject({ ok: true });
  expect(events).toEqual([{ projectId: alpha.id }]);
  expect(skills.effectiveSkills(alpha.id).some(skill => skill.id === own)).toBe(false);
  expect(() => skills.readSkillFile(alpha.id, own)).toThrow();
  const repair = editable(own, alpha.id);
  expect(skills.manage({ ...repair, text: valid })).toMatchObject({ ok: true });
  expect(skills.readSkillFile(alpha.id, own).text).toBe(valid);
  expect(skills.effectiveSkills(beta.id).some(skill => skill.id === own)).toBe(false);
  expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toContain('Fresh trigger');
});

it('rejects changed file contents and replacement identity, and preserves BOM and other on-disk bytes when rejecting a save', async () => {
  const own = 'user:own';
  const dir = join(data, 'skills', 'own');
  await pack(dir);
  const file = 'references/nested/notes.md';
  const target = join(dir, file);
  await writeFile(target, '\ufeffOld\r\n');
  const base = editable(own, undefined, file);
  expect(base.text).toBe('Old\r\n');
  await writeFile(target, '\ufeffNew\r\n');
  expect(skills.manage({ ...base, text: 'Mine' })).toMatchObject({ ok: false, error: { code: 'conflict' } });
  const sameBody = editable(own, undefined, file);
  const replacement = join(dir, 'replacement.md');
  await writeFile(replacement, '\ufeffNew\r\n');
  await rename(replacement, target);
  expect(skills.manage({ ...sameBody, text: 'Mine' })).toMatchObject({ ok: false, error: { code: 'conflict' } });
  const fresh = editable(own, undefined, file);
  expect(fresh.expectedVersion).not.toBe(sameBody.expectedVersion);
  for (const text of ['\0', '\ud800', '写'.repeat(MAX_SKILL_FILE_BYTES / 2)]) {
    expect(skills.manage({ ...fresh, text })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  }
  await writeFile(join(dir, 'image.png'), Buffer.from([0, 1]));
  expect(skills.manage({ ...fresh, file: 'image.png' })).toMatchObject({ ok: false, error: { code: 'invalid' } });
  expect(await readFile(target, 'utf8')).toBe('\ufeffNew\r\n');
  expect(skills.manage({ ...fresh, text: 'Safe replacement\r\n' })).toMatchObject({ ok: true });
  expect(await readFile(target, 'utf8')).toBe('\ufeffSafe replacement\r\n');
  expect(await readdir(join(dir, 'references', 'nested'))).toEqual(['notes.md']);
});

it('mounts single packages and parent directories once, protects source roots, and reports redirect or disappearance', async () => {
  const rootPack = join(data, 'skills');
  await pack(rootPack, 'Root pack');
  const user = 'user:skills';
  expect(value({ type: 'detail', skillId: user })).toMatchObject({ canOpen: true, canDelete: false });
  expect(skills.manage({ type: 'delete', skillId: user })).toMatchObject({ ok: false });
  expect(skills.manage({ type: 'create', name: 'New', description: 'Trigger' })).toMatchObject({ ok: false });
  const external = join(root, 'external');
  const child = join(external, 'child');
  await pack(child, 'External name');
  const mountA = skills.mountDirectory(external, 'Parent').mountedDirs[0];
  const mounts = skills.mountDirectory(child, 'Single').mountedDirs;
  expect(skills.mountDirectory(child, 'Duplicate').mountedDirs).toEqual(mounts);
  const mountB = mounts[1];
  expect(skills.catalog().skills.map(item => item.id)).toEqual(expect.arrayContaining([
    'external:' + mountA.id + ':child', 'external:' + mountB.id + ':.'
  ]));
  expect(skills.openTarget({ type: 'mount', mountId: randomUUID() })).toMatchObject({ ok: false });
  expect(skills.manage({ type: 'delete', skillId: 'external:' + mountB.id + ':.' })).toMatchObject({ ok: false });
  skills.unmountDirectory(mountB.id);
  expect(await stat(child)).toBeTruthy();
  await rename(external, external + '-moved');
  const missing = 'external:' + mountA.id + ':_root';
  expect(skills.catalog().skills.find(item => item.id === missing)).toMatchObject({ status: 'invalid', error: expect.stringContaining('移除') });
  expect(skills.openTarget({ type: 'mount', mountId: mountA.id })).toMatchObject({ ok: false });
  await symlink(external + '-moved', external, 'junction');
  expect(skills.catalog().skills.find(item => item.id === missing)).toMatchObject({ status: 'invalid', error: expect.stringContaining('重定向') });
  skills.unmountDirectory(mountA.id);
  expect(await stat(external + '-moved')).toBeTruthy();
});

it('coalesces disk events by scope and rebuilds watchers for late files, replaced roots and shared mounts', async () => {
  const alpha = await startProject('Watch alpha');
  const beta = await startProject('Watch beta');
  const external = join(root, 'external');
  await mkdir(external);
  const mount = skills.mountDirectory(external).mountedDirs[0];
  skills.catalog(alpha.id);
  skills.catalog(beta.id);
  const only = async (scope: SkillChangeEvent) => {
    await expect.poll(() => events, { timeout: 5000 }).toContainEqual(scope);
    expect(events.filter(event => event.projectId !== scope.projectId)).toEqual([]);
    events.length = 0;
  };

  const externalPack = join(external, 'late-pack');
  await mkdir(externalPack);
  await only({});
  skills.catalog(alpha.id);
  await pack(externalPack, 'Late file');
  await only({});
  expect(skills.catalog(beta.id).skills.map(item => item.name)).toContain('Late file');
  const nested = join(externalPack, 'references', 'nested');
  await writeFile(join(nested, 'replacement.md'), '# Replacement');
  await rename(join(nested, 'replacement.md'), join(nested, 'notes.md'));
  await only({});
  const skillId = 'external:' + mount.id + ':late-pack';
  expect(value({ type: 'detail', projectId: beta.id, skillId, file: 'references/nested/notes.md' })).toMatchObject({
    preview: { kind: 'text', text: '# Replacement' }
  });

  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(nested, 'junction'), 'junction');
  await only({});
  skills.catalog(alpha.id);
  await writeFile(join(outside, 'unobserved.md'), 'Unobserved');
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(events).toEqual([]);

  const local = join(alpha.path, '.morpho', 'skills');
  await pack(join(local, 'alpha-pack'), 'Alpha only');
  await only({ projectId: alpha.id });
  expect(skills.catalog(alpha.id).skills.map(item => item.name)).toContain('Alpha only');
  expect(skills.catalog(beta.id).skills.map(item => item.name)).not.toContain('Alpha only');

  await rename(external, external + '-moved');
  await only({});
  expect(skills.catalog(alpha.id).skills.find(item => item.mountId === mount.id)).toMatchObject({ status: 'invalid' });
  await rename(external + '-moved', external);
  await only({});
  expect(skills.catalog(beta.id).skills.find(item => item.id === skillId)).toMatchObject({ status: 'valid' });

  // A project source and a registered mount may legitimately refer to the same local root.
  const shared = skills.mountDirectory(local).mountedDirs.find(item => item.path === local)!;
  skills.unmountDirectory(shared.id);
  events.length = 0;
  await writeFile(join(local, 'alpha-pack', 'SKILL.md'), '---\nname: Alpha after unmount\ndescription: Project\n---\n');
  await only({ projectId: alpha.id });
  expect(skills.catalog(alpha.id).skills.map(item => item.name)).toContain('Alpha after unmount');
  skills.closeProject(alpha.id);
  await writeFile(join(local, 'alpha-pack', 'SKILL.md'), 'Closed');
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(events).toEqual([]);
}, 20_000);
