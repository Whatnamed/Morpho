import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AppPreferencesService } from '../src/backend/config/app-preferences';
import { ProjectService } from '../src/backend/projects/service';
import { activeWorkbench } from './project-ui';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const tabs = (page: Page) => page.getByTestId('project-tab');
const home = (page: Page) => page.getByTestId('home-view');
const card = (page: Page, name: string) => home(page).getByRole('button', { name, exact: true });
const homeTab = (page: Page, locale = 'zh-CN') => page.locator('.m-top-shell')
  .getByRole('button', { name: locale === 'en' ? 'Home' : '主页', exact: true });

async function fixture(packaged: boolean) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm30-')));
  const data = join(profile, 'catalog');
  const projects = new ProjectService(data);
  const prefs = new AppPreferencesService(data);
  async function create(name: string) {
    const result = await projects.request({ type: 'create', name, parent: profile });
    if (!result.ok) throw new Error(result.error.message);
    return result.value.project!;
  }
  const first = await create('甲 · Alpha'), second = await create('Beta'), third = await create('Gamma'), missing = await create('Missing');
  await projects.shutdown();
  prefs.updateGlobal(value => ({ ...value, sampleCreated: true, projectParent: profile, globalInstructions: 'Agent controls only' }));
  let app: ElectronApplication | undefined;
  let child: ChildProcess | undefined;
  async function launch(entry?: string) {
    app = await electron.launch({
      ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile, ...(entry ? [entry] : [])],
      env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '' }
    });
    child = app.process();
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    return { app, page };
  }
  async function quit() {
    const process = child!;
    const finished = once(process, 'exit');
    await app!.evaluate(({ app }) => { setImmediate(() => app.quit()); }).catch(error => {
      if (process.exitCode === null) throw error;
    });
    const [code] = await finished;
    expect(code).toBe(0);
  }
  async function cleanup() {
    const process = child;
    if (process && process.exitCode === null && !process.signalCode) {
      const exited = once(process, 'exit');
      await app!.evaluate(({ app }) => { setImmediate(() => app.exit(0)); }).catch(() => process.kill());
      await exited;
    }
    await rm(profile, { recursive: true, force: true });
  }
  return { profile, data, prefs, first, second, third, missing, launch, quit, cleanup };
}

async function openAnotherWindow(app: ElectronApplication, page: Page, name: string) {
  await card(page, name).click({ button: 'right' });
  const opened = app.waitForEvent('window');
  await page.getByRole('menuitem', { name: '在新窗口打开', exact: true }).click();
  const other = await opened;
  await expect(activeWorkbench(other).getByTestId('canvas-host')).toBeVisible();
  return other;
}

test('PM-30 applies profile, language, appearance, home preferences and scoped diagnostics in Electron', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  test.setTimeout(95_000);
  const env = await fixture(info.project.name === 'packaged');
  try {
    const { app, page } = await env.launch();
    const other = await openAnotherWindow(app, page, env.first.name);
    const avatarPath = join(env.profile, 'photo.png'), badPath = join(env.profile, 'photo.svg');
    await sharp({ create: { width: 420, height: 260, channels: 3, background: '#c55935' } }).png().toFile(avatarPath);
    await writeFile(badPath, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async parent => {
        Reflect.set(globalThis, 'profilePickerParent', (parent as Electron.BrowserWindow).webContents.id);
        return { canceled: false, filePaths: [Reflect.get(globalThis, 'profilePickerPath') ?? path] };
      };
    }, badPath);
    await button(page, '本地用户').click();
    const newSettings = app.waitForEvent('window');
    await button(page, '编辑个人资料').click();
    const settings = await newSettings;
    const name = settings.getByRole('textbox', { name: '昵称' });
    await expect(name).toBeFocused();
    await name.fill('本地 · Riley');
    await settings.getByRole('textbox', { name: '个人简介（可选）' }).fill('Private bio');
    await button(settings, '选择头像').click();
    await expect(settings.getByRole('alert')).toContainText('无法读取头像');
    await app.evaluate((_electron, path) => { Reflect.set(globalThis, 'profilePickerPath', path); }, avatarPath);
    await button(settings, '选择头像').click();
    await expect(settings.locator('img.m-profile-avatar')).toHaveAttribute('src', /^data:image\/webp;base64,/);
    const settingsWindow = await app.browserWindow(settings);
    expect(await app.evaluate(() => Reflect.get(globalThis, 'profilePickerParent'))).toBe(await settingsWindow.evaluate(win => win.webContents.id));
    await button(settings, '保存个人资料').click();
    await expect(button(page, '本地 · Riley')).toBeVisible();
    const encoded = env.prefs.readGlobal().profile.avatar!;
    expect(await sharp(Buffer.from(encoded.split(',')[1], 'base64')).metadata()).toMatchObject({ width: 128, height: 128, format: 'webp' });
    expect(env.prefs.getGlobalInstructions()).toBe('Agent controls only');

    await button(settings, '编辑个人资料').click();
    await button(settings, '恢复默认头像').click();
    await button(settings, '取消编辑').click();
    expect(env.prefs.readGlobal().profile.avatar).toBe(encoded);
    const order = page.getByLabel('项目排序', { exact: true });
    await order.selectOption('name');
    await button(page, '列表').click();
    await homeTab(other).click();
    await expect(other.getByLabel('项目排序', { exact: true })).toHaveValue('name');
    await expect(other.getByTestId('project-catalog')).toHaveClass(/is-compact/);

    // The profile draft stays open while unrelated settings change across windows.
    await button(settings, '编辑个人资料').click();
    await name.fill('Unsaved name');
    for (const surface of [page, other, settings]) await surface.emulateMedia({ colorScheme: null });
    const light = await page.locator('body').evaluate(body => getComputedStyle(body).backgroundColor);
    await settings.getByLabel('主题', { exact: true }).selectOption('dark');
    await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark');
    for (const surface of [page, other, settings]) {
      await expect.poll(() => surface.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true);
      await expect.poll(() => surface.locator('body').evaluate(body => getComputedStyle(body).backgroundColor)).not.toBe(light);
    }
    await expect(name).toHaveValue('Unsaved name');
    await button(settings, '取消编辑').click();
    await settings.getByLabel('主题', { exact: true }).selectOption('system');
    await expect.poll(() => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system');
    for (const surface of [page, other, settings]) {
      await expect.poll(() => surface.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches))
        .toBe(await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors));
    }
    await settings.emulateMedia({ colorScheme: 'light' });
    const systemLight = await settings.locator('body').evaluate(body => getComputedStyle(body).backgroundColor);
    await settings.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => settings.locator('body').evaluate(body => getComputedStyle(body).backgroundColor)).not.toBe(systemLight);
    await settings.screenshot({ path: info.outputPath('settings-dark.png') });
    await settings.emulateMedia({ colorScheme: null });
    await settings.getByLabel('界面语言', { exact: true }).selectOption('en');
    await expect(homeTab(page, 'en')).toBeVisible();
    await expect(button(settings, 'Storage and diagnostics')).toBeVisible();
    await card(other, env.first.name).click();
    const workbench = activeWorkbench(other);
    await expect(workbench.getByRole('navigation', { name: 'Workspace views' })).toBeVisible();
    await workbench.getByRole('button',{name:'Project settings',exact:true}).click();
    await expect(workbench.getByTestId('project-settings-panel').getByRole('button',{name:'Trash',exact:true})).toBeEnabled();
    await workbench.getByTestId('project-settings-panel').getByRole('button',{name:'Collapse',exact:true}).first().click();
    await other.keyboard.press('Control+k');
    const search=other.getByRole('dialog',{name:'Project search'});
    await search.getByRole('button',{name:'Commands',exact:true}).click();
    await search.getByRole('combobox').fill('matrix');
    await search.getByRole('button',{name:/Switch to matrix/}).click();
    const matrix=workbench.getByRole('region',{name:'Design matrix'});
    await matrix.getByText('Display',{exact:true}).click();
    await expect(matrix.getByLabel('Show exploration previews')).toBeVisible();
    await workbench.getByRole('button',{name:'Main canvas',exact:true}).click();
    await other.getByRole('button', { name: /^Ask AI/ }).click();
    await expect(other.getByRole('textbox', { name: 'Ask AI', exact: true })).toBeVisible();
    await expect(tabs(other)).toContainText(env.first.name);

    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/plain' });
      response.end('cacheable content '.repeat(2000));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      await app.evaluate(async ({ session }, url) => {
        await (await session.fromPartition('persist:morpho-workbench').fetch(url)).text();
      }, 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/cache-fixture');
    } finally { server.close(); }
    const cacheSize = () => app.evaluate(({ session }) => session.fromPartition('persist:morpho-workbench').getCacheSize());
    await expect.poll(cacheSize).toBeGreaterThan(0);
    const bytesBefore = await cacheSize();
    await settingsWindow.evaluate(win => win.setSize(540, 500));
    await button(settings, 'Storage and diagnostics').click();
    await expect(button(settings, 'Clear application cache')).toBeEnabled();
    expect(await settings.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(540);
    const diagnostic = await settings.evaluate(() => window.morpho.preferences({ type: 'getDiagnostics' }));
    expect(diagnostic).toMatchObject({ ok: true, value: { diagnostics: await app.evaluate(async ({ app, session }) => ({
      version: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome,
      cacheBytes: await session.fromPartition('persist:morpho-workbench').getCacheSize()
    })) } });
    const protectedPaths = [join(env.first.path, '.morpho', 'cache', 'keep.txt'), join(env.data, 'skills', 'keep.txt'),
      join(env.data, 'debug-traces', 'keep.txt'), join(env.data, 'credentials', 'keep.json')];
    for (const path of protectedPaths) {
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, 'keep');
    }
    await button(settings, 'Clear application cache').click();
    await expect(button(settings, 'Clear application cache')).toBeEnabled();
    expect(await cacheSize()).toBeLessThan(bytesBefore);
    for (const path of protectedPaths) {
      expect(await readFile(path, 'utf8')).toBe('keep');
    }
    expect(env.prefs.readGlobal().profile.avatar).toBe(encoded);
    await app.evaluate(({ session }) => {
      const workbench = session.fromPartition('persist:morpho-workbench');
      workbench.clearCache = async () => { throw new Error('Cache unavailable in test'); };
    });
    await button(settings, 'Clear application cache').click();
    await expect(settings.getByRole('alert')).toContainText('Cache unavailable in test');
    await button(settings, 'General').click();
    await settings.getByLabel('Language', { exact: true }).selectOption('zh-CN');
    await expect(homeTab(page)).toBeVisible();
    await button(settings, '编辑个人资料').click();
    await button(settings, '恢复默认头像').click();
    await button(settings, '保存个人资料').click();
    await expect.poll(() => env.prefs.readGlobal().profile.avatar).toBeNull();
    await env.quit();

    const reopened = await env.launch();
    await expect(button(reopened.page, '本地 · Riley')).toBeVisible();
    await expect(reopened.page.getByTestId('project-catalog')).toHaveClass(/is-compact/);
    expect(await reopened.app.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('system');
    await expect(tabs(reopened.page)).toHaveCount(0);
  } finally { await env.cleanup(); }
});

test('PM-30 restores the real tab order and active page at cold start and prioritizes explicit entries', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  test.setTimeout(95_000);
  const env = await fixture(info.project.name === 'packaged');
  try {
    let { app, page } = await env.launch();
    await page.evaluate(() => window.morpho.preferences({ type: 'setStartup', startup: 'restore' }));
    await card(page, env.second.name).click();
    await expect(tabs(page)).toHaveCount(1);
    await homeTab(page).click();
    await card(page, env.missing.name).click();
    await expect(tabs(page)).toHaveCount(2);
    await homeTab(page).click();
    await card(page, env.third.name).click();
    await expect(tabs(page)).toHaveCount(3);
    await tabs(page).filter({ hasText: env.third.name }).getByRole('button', { name: /关闭标签/ }).click();
    await expect(tabs(page)).toHaveCount(2);
    await homeTab(page).click();
    await openAnotherWindow(app, page, env.first.name);
    const workbenchWindow = await app.browserWindow(page);
    await workbenchWindow.evaluate(win => win.focus());
    await expect(home(page)).toBeVisible();
    await env.quit();
    expect(env.prefs.readGlobal().startupTabs).toEqual({
      tabs: [env.second.id, env.missing.id, env.first.id], activeId: null
    });
    ({ app, page } = await env.launch());
    await expect(tabs(page)).toHaveCount(3);
    await expect(home(page)).toBeVisible();
    expect(await tabs(page).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-project'))))
      .toEqual([env.second.id, env.missing.id, env.first.id]);
    await tabs(page).filter({ hasText: env.first.name }).getByRole('button', { name: env.first.name, exact: true }).click();
    await expect(activeWorkbench(page)).toContainText(env.first.name);
    const firstBench = activeWorkbench(page);
    await firstBench.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await firstBench.getByLabel('主题卡标题', { exact: true }).fill('保留的主题卡');
    await firstBench.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(firstBench.getByTestId('canvas-node')).toContainText('保留的主题卡');
    await env.quit();
    const previous = env.prefs.readGlobal().startupTabs;
    expect(previous?.activeId).toBe(env.first.id);
    await rename(env.missing.path, join(env.profile, 'offline'));
    ({ app, page } = await env.launch(join(env.second.path, 'Beta.morpho')));
    await expect(tabs(page)).toHaveCount(2);
    await expect(activeWorkbench(page)).toContainText(env.second.name);
    await expect(tabs(page).filter({ hasText: env.second.name })).toHaveCount(1);
    await tabs(page).filter({ hasText: env.first.name }).getByRole('button', { name: env.first.name, exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toContainText('保留的主题卡');
    await homeTab(page).click();
    await expect(home(page).getByText('路径未找到')).toBeVisible();
    expect(env.prefs.readGlobal().startupTabs).toEqual(previous);
    const opened = app.waitForEvent('window');
    await button(page, '本地用户').click();
    await button(page, '编辑个人资料').click();
    const settings = await opened;
    await settings.getByRole('textbox', { name: '昵称', exact: true }).fill('Keep editing');
    await app.evaluate(({ app, dialog }) => {
      dialog.showMessageBox = async (_parent, options?: Electron.MessageBoxOptions) => {
        Reflect.set(globalThis, 'cancelledQuit', options?.detail);
        return { response: 0, checkboxChecked: false };
      };
      setImmediate(() => app.quit());
    });
    await expect.poll(() => app.evaluate(() => Reflect.get(globalThis, 'cancelledQuit'))).toContain('个人资料有未保存的编辑');
    await expect(settings.getByRole('textbox', { name: '昵称', exact: true })).toHaveValue('Keep editing');
    expect(env.prefs.readGlobal().startupTabs).toEqual(previous);
    await button(settings, '取消编辑').click();
    await env.quit();
    expect(env.prefs.readGlobal().startupTabs).toEqual({ tabs: [env.second.id, env.first.id], activeId: null });
  } finally { await env.cleanup(); }
});
