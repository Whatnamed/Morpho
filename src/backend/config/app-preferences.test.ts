import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { AppPreferencesService } from './app-preferences';
import { defaultAppearance, defaultHomepage, defaultProfile } from '../../shared/preferences';

let directory: string;
let prefs: AppPreferencesService;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'morpho-preferences-'));
  prefs = new AppPreferencesService(directory);
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

test('extends a version 1 file and updates a single setting without overwriting other fields', async () => {
  const old = { version: 1, debugTraces: true, globalInstructions: 'Agent instruction', projectParent: directory,
    sendShortcut: 'ctrl-enter', skills: { states: { 'owned:research': 'disabled' }, mountedDirs: [] } };
  await writeFile(prefs.path, JSON.stringify(old));
  expect(prefs.readGlobal()).toMatchObject({ ...old, profile: defaultProfile, appearance: defaultAppearance,
    homepage: defaultHomepage, startup: 'home' });
  const profile = { nickname: 'Riley', bio: 'Local biography', avatar: null };
  expect(prefs.request({ type: 'setTheme', theme: 'dark' }).ok).toBe(true);
  expect(prefs.request({ type: 'setLocale', locale: 'en' }).ok).toBe(true);
  expect(prefs.request({ type: 'setHomeLayout', layout: 'compact' }).ok).toBe(true);
  expect(prefs.request({ type: 'setHomeOrder', order: 'name' }).ok).toBe(true);
  expect(prefs.request({ type: 'setProfile', profile, baselineProfile: defaultProfile }).ok).toBe(true);
  expect(prefs.request({ type: 'setProfile', profile: { ...profile, nickname: 'Stale draft' }, baselineProfile: defaultProfile }))
    .toMatchObject({ ok: false, error: { code: 'conflict' } });
  const reopened = new AppPreferencesService(directory);
  expect(reopened.readGlobal()).toMatchObject({ ...old, profile, appearance: { theme: 'dark', locale: 'en' },
    homepage: { order: 'name', layout: 'compact' } });
  expect(reopened.getGlobalInstructions()).toBe('Agent instruction');
});

test('preserves bad configuration and reports an unwritable preferences location', async () => {
  await writeFile(prefs.path, '{ broken');
  expect(prefs.request({ type: 'setStartup', startup: 'restore' })).toMatchObject({ ok: false, error: { code: 'storage' } });
  expect(await readFile(prefs.path, 'utf8')).toBe('{ broken');
  const unavailable = new AppPreferencesService(join(directory, 'missing', 'folder'));
  await writeFile(join(directory, 'missing'), 'A file occupies the parent path.');
  expect(unavailable.request({ type: 'setLocale', locale: 'en' })).toMatchObject({ ok: false, error: { code: 'storage' } });
});
