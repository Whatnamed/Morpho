import { expect, test, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { ProjectService } from '../src/backend/projects/service';
import { activeWorkbench, createProject, importProjectFolder, openSettingsWindow } from './project-ui';

const sampleName = '示例 · 便携工作灯';
const location = (profile: string) => join(profile, 'catalog');
const env = (profile: string) => ({ ...process.env, MORPHO_DATA_DIRECTORY: location(profile), ELECTRON_RENDERER_URL: '' });
const temporaryProfile = async (label: string) => realpath(await mkdtemp(join(tmpdir(), label)));
const installed = () => resolve('dist/win-unpacked/Morpho.exe');
const appArgs = (profile: string, packaged: boolean, args: string[] = []) => [
  ...(packaged ? [] : ['.']), '--user-data-dir=' + profile, ...args
];
const launch = (profile: string, packaged: boolean, args: string[] = []) => electron.launch({
  ...(packaged ? { executablePath: installed() } : {}), args: appArgs(profile, packaged, args), env: env(profile)
});
const nativeSelection = (app: ElectronApplication, path: string) => app.evaluate(({ dialog }, selected) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
}, path);
const home = (page: Page) => page.getByTestId('home-view');
const tabBar = (page: Page) => page.getByRole('navigation', { name: '应用导航' });
const showHome = (page: Page) => tabBar(page).getByRole('button', { name: '主页', exact: true }).click();
const card = (page: Page, name: string) => home(page).getByRole('button', { name, exact: true });
const menu = (page: Page, action: string) => page.getByRole('menu', { name: '项目操作' }).getByRole('menuitem', { name: action, exact: true });
async function cardAction(page: Page, name: string, action: string) {
  await card(page, name).click({ button: 'right' });
  await menu(page, action).click();
}
async function listProjects(page: Page) {
  const result = await page.evaluate(() => window.morpho.project({ type: 'list' }));
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}
async function ready(app: ElectronApplication) {
  const page = await app.firstWindow();
  await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
  return page;
}

test('PM-10 home manages real local projects, covers, retained tabs and Recycle Bin', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses independent built and packaged profiles');
  test.setTimeout(120_000);
  const profile = await temporaryProfile('morpho-project-ui-');
  const packaged = info.project.name === 'packaged';
  let app = await launch(profile, packaged);
  try {
    let page = await ready(app);
    await expect(card(page, sampleName)).toBeVisible();
    expect(await page.evaluate(() => window.morpho.preferences({ type: 'getGlobal' }))).toMatchObject({
      ok: true, value: { projectParent: join(location(profile), 'Morpho Projects') }
    });
    const sampleId = (await listProjects(page)).catalog!.find(item => item.example)!.id;
    await card(page, sampleName).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(2);
    await activeWorkbench(page).getByTestId('canvas-node').filter({ hasText: '设计约束' }).dblclick();
    await activeWorkbench(page).getByLabel('主题卡正文').fill('已编辑的真实示例');
    await activeWorkbench(page).getByRole('button', { name: '保存修改' }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node').filter({ hasText: '已编辑的真实示例' })).toBeVisible();
    await activeWorkbench(page).getByRole('button', { name: '关闭项目' }).click();

    await nativeSelection(app, profile);
    await createProject(page, 'Alpha content', true);
    await expect(activeWorkbench(page).getByTestId('canvas-empty')).toBeVisible();
    await activeWorkbench(page).getByRole('button', { name: '新建主题卡', exact: true }).click();
    await activeWorkbench(page).getByLabel('主题卡正文').fill('Committed project card');
    await activeWorkbench(page).getByRole('button', { name: '保存修改' }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toContainText('Committed project card');
    await activeWorkbench(page).getByRole('button', { name: '项目设置' }).click();
    await activeWorkbench(page).getByLabel('项目概况').fill('Studio detail searchable only by overview');
    await activeWorkbench(page).getByRole('button', { name: '保存项目指令' }).click();
    await expect(activeWorkbench(page).getByTestId('project-instructions-status')).toContainText('已保存');
    await activeWorkbench(page).getByLabel('项目名称').fill('Renamed Alpha');
    await activeWorkbench(page).getByRole('button', { name: '保存名称' }).click();
    await expect(tabBar(page).getByRole('button', { name: 'Renamed Alpha', exact: true })).toBeVisible();
    const settings = await openSettingsWindow(page, app, () => page.keyboard.press('Control+,'));
    await settings.getByRole('button', { name: '关闭设置' }).click();
    await expect(activeWorkbench(page).getByTestId('project-settings-panel')).toBeVisible();
    await activeWorkbench(page).getByTestId('project-settings-panel').getByRole('button', { name: '收起' }).click();
    await activeWorkbench(page).getByRole('button', { name: /^问 AI \(/ }).click();
    await activeWorkbench(page).getByLabel('问 AI 输入').fill('Alpha draft');
    await tabBar(page).getByRole('button', { name: '标签栏新建项目' }).click();
    const form = page.getByRole('dialog', { name: '新建项目' });
    await form.getByLabel('项目名称').fill('Alpha content');
    await form.getByRole('button', { name: '新建项目', exact: true }).click();
    await expect(form.getByRole('alert')).toBeVisible();
    await form.getByLabel('项目名称').fill('Beta recycled');
    await expect(form.getByTestId('project-target-path')).toHaveText(join(profile, 'Beta recycled'));
    await form.getByLabel('项目名称').press('Enter');
    await expect(activeWorkbench(page)).toContainText('Beta recycled');
    const tabs = tabBar(page).getByTestId('project-tab');
    await tabs.nth(1).dragTo(tabs.nth(0));
    await expect(tabs.nth(0)).toContainText('Beta recycled');
    await tabBar(page).getByRole('button', { name: 'Renamed Alpha', exact: true }).click();
    await expect(activeWorkbench(page).getByLabel('问 AI 输入')).toHaveValue('Alpha draft');
    await showHome(page);
    await expect(tabs.nth(0)).toContainText('Beta recycled');

    const search = home(page).getByLabel('搜索项目');
    await search.fill('only by overview');
    await expect(card(page, 'Renamed Alpha')).toBeVisible();
    await expect(card(page, 'Beta recycled')).toHaveCount(0);
    await search.fill('Alpha content');
    await expect(card(page, 'Renamed Alpha')).toBeVisible();
    await search.fill('missing query');
    await expect(home(page).getByText('未找到匹配的项目。')).toBeVisible();
    await home(page).getByRole('button', { name: '清空搜索' }).click();
    await search.fill('Renamed');
    await expect(card(page, 'Renamed Alpha')).toBeVisible();
    await search.clear();
    const sort = home(page).getByLabel('项目排序');
    await sort.selectOption('updated');
    await expect(home(page).getByTestId('project-catalog').getByRole('listitem').first()).toContainText('Renamed Alpha');
    await sort.selectOption('name');
    await expect(home(page).getByTestId('project-catalog').locator('.m-project-card-open')).toHaveText([
      new RegExp(sampleName), /Beta recycled/, /Renamed Alpha/
    ]);
    await sort.selectOption('opened');
    await expect(home(page).getByTestId('project-catalog').getByRole('listitem').first()).toContainText('Beta recycled');
    await home(page).getByRole('button', { name: '列表', exact: true }).click();
    await expect(home(page).getByTestId('project-catalog')).toHaveClass(/is-compact/);
    await home(page).getByRole('button', { name: '网格', exact: true }).click();
    await cardAction(page, 'Renamed Alpha', '置顶');
    await expect(home(page).getByTestId('project-catalog').getByRole('listitem').first()).toContainText('Renamed Alpha');
    await expect(tabs.nth(0)).toContainText('Beta recycled');
    await cardAction(page, 'Renamed Alpha', '归档');
    await expect(card(page, 'Renamed Alpha')).toHaveCount(0);
    await home(page).getByRole('button', { name: '已归档', exact: true }).click();
    await cardAction(page, 'Renamed Alpha', '取消归档');
    await home(page).getByRole('button', { name: '项目', exact: true }).click();

    await tabBar(page).getByRole('button', { name: 'Beta recycled', exact: true }).click({ button: 'right' });
    await menu(page, '关闭右侧标签页').click();
    await expect(tabs).toHaveCount(1);
    await expect(home(page)).toBeVisible();
    const automatic = await card(page, 'Renamed Alpha').locator('img').getAttribute('src');
    await expect.poll(() => card(page, 'Renamed Alpha').locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(512);
    const coverSource = join(profile, 'cover.png');
    await sharp({ create: { width: 160, height: 90, channels: 3, background: '#f15bb5' } }).png().toFile(coverSource);
    await nativeSelection(app, coverSource);
    await cardAction(page, 'Renamed Alpha', '更换封面');
    await expect(card(page, 'Renamed Alpha').locator('img')).not.toHaveAttribute('src', automatic!);
    const manual = await card(page, 'Renamed Alpha').locator('img').getAttribute('src');
    await rm(coverSource);
    await cardAction(page, 'Beta recycled', '删除项目');
    let remove = page.getByRole('dialog', { name: '删除项目' });
    await expect(remove).toContainText(join(profile, 'Beta recycled'));
    await remove.getByRole('button', { name: '取消', exact: true }).click();
    expect((await stat(join(profile, 'Beta recycled'))).isDirectory()).toBe(true);
    await app.evaluate(({ shell }) => {
      const trash = shell.trashItem;
      shell.trashItem = async path => {
        if (!Reflect.get(globalThis, 'trashAttempt')) {
          Reflect.set(globalThis, 'trashAttempt', path);
          throw new Error('offline shell failure');
        }
        await trash(path);
      };
    });
    await cardAction(page, 'Beta recycled', '删除项目');
    remove = page.getByRole('dialog', { name: '删除项目' });
    await remove.getByRole('button', { name: '移到系统回收站' }).click();
    await expect(remove.getByRole('alert')).toContainText('offline shell failure');
    expect((await stat(join(profile, 'Beta recycled'))).isDirectory()).toBe(true);
    await remove.getByRole('button', { name: '移到系统回收站' }).click();
    await expect(card(page, 'Beta recycled')).toHaveCount(0);
    await expect(stat(join(profile, 'Beta recycled'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await app.evaluate(() => Reflect.get(globalThis, 'trashAttempt'))).toBe(join(profile, 'Beta recycled'));

    await app.close();
    app = await launch(profile, packaged);
    page = await ready(app);
    await expect(card(page, 'Renamed Alpha').locator('img')).toHaveAttribute('src', manual!);
    await expect.poll(() => card(page, 'Renamed Alpha').locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(512);
    expect(await page.evaluate(() => window.morpho.desktopProject({ type: 'location' }))).toMatchObject({ parent: profile });
    expect((await listProjects(page)).catalog!.filter(item => item.example).map(item => item.id)).toEqual([sampleId]);
    await cardAction(page, 'Renamed Alpha', '恢复自动预览');
    await expect(card(page, 'Renamed Alpha').locator('img')).toHaveAttribute('src', automatic!);
    await card(page, 'Renamed Alpha').click();
    await expect(activeWorkbench(page).getByLabel('问 AI 输入')).toHaveValue('Alpha draft');
    await activeWorkbench(page).getByRole('button', { name: '关闭项目', exact: true }).click();
    await expect(home(page)).toBeVisible();
    await info.attach('PM-10 home', { body: await page.screenshot(), contentType: 'image/png' });
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }); }
});

test('PM-10 opens Chinese and spaced entry paths at cold start and in the running window, plus real directory drop', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Launches two full Electron processes with isolated Windows argv');
  const profile = await temporaryProfile('morpho-project-entry-');
  const packaged = info.project.name === 'packaged';
  const seed = new ProjectService(location(profile));
  const first = '前置 方案', second = '后续 参考';
  for (const name of [first, second]) {
    const result = await seed.request({ type: 'create', name, parent: profile });
    if (!result.ok) throw new Error(result.error.message);
  }
  await seed.shutdown();
  const entry = (name: string) => join(profile, name, name + '.morpho');
  const app = await launch(profile, packaged, [entry(first)]);
  try {
    const page = await ready(app);
    await expect(activeWorkbench(page)).toContainText(first);
    const binary = packaged ? installed() : createRequire(import.meta.url)('electron') as string;
    async function openInRunningApp(path: string) {
      const childEnv = env(profile);
      delete (childEnv as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE;
      const process = spawn(binary, appArgs(profile, packaged, [path]), { windowsHide: true, env: childEnv, stdio: 'ignore' });
      expect((await once(process, 'exit'))[0]).toBe(0);
    }
    await openInRunningApp(entry(second));
    await expect(activeWorkbench(page)).toContainText(second);
    await openInRunningApp(entry(first));
    await expect(activeWorkbench(page)).toContainText(first);
    expect((await listProjects(page)).opened).toHaveLength(2);
    const invalid = join(profile, '非 Morpho 入口.morpho');
    await writeFile(invalid, 'original content');
    await openInRunningApp(invalid);
    await expect(page.getByTestId('project-message')).toContainText('不是有效');
    expect(await readFile(invalid, 'utf8')).toBe('original content');

    await showHome(page);
    await expect(home(page)).toBeVisible();
    const folder = join(profile, '拖入的 资料'); await mkdir(folder); await writeFile(join(folder, 'brief.md'), '# Existing material');
    const cdp = await page.context().newCDPSession(page);
    const drag = { x: 680, y: 260, data: { items: [], files: [folder], dragOperationsMask: 1 } };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await cdp.send('Input.dispatchDragEvent', { type, ...drag });
    const dialog = page.getByRole('dialog', { name: '初始化本地文件夹' });
    await expect(dialog).toContainText(folder);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(stat(join(folder, '.morpho'))).rejects.toMatchObject({ code: 'ENOENT' });
    await nativeSelection(app, folder);
    await importProjectFolder(page);
    await dialog.getByRole('button', { name: '确认初始化' }).click();
    await expect(activeWorkbench(page)).toContainText('拖入的 资料');
    await activeWorkbench(page).getByRole('button', { name: /^资料/ }).click();
    await activeWorkbench(page).getByRole('tab', { name: /^文件/ }).click();
    await expect(activeWorkbench(page).getByTestId('project-files-list')).toContainText('brief.md');
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(0);
    await tabBar(page).getByRole('button', { name: '拖入的 资料', exact: true }).click({ button: 'right' });
    await menu(page, '关闭其他标签页').click();
    await expect(tabBar(page).getByTestId('project-tab')).toHaveCount(1);
    await activeWorkbench(page).getByRole('button', { name: '关闭项目' }).click();
    await expect(home(page)).toBeVisible();
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }); }
});

test('PM-10 sample startup failure leaves the home usable and manual creation can be retried', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses an independent first-start profile');
  const profile = await temporaryProfile('morpho-sample-failure-');
  const packaged = info.project.name === 'packaged';
  await mkdir(location(profile)); await writeFile(join(location(profile), 'Morpho Projects'), 'occupied');
  const app = await launch(profile, packaged);
  try {
    const page = await ready(app);
    await expect(home(page).getByRole('alert')).toContainText('示例项目未能创建');
    await nativeSelection(app, profile);
    await createProject(page, 'Independent work', true);
    await expect(activeWorkbench(page)).toContainText('Independent work');
    await showHome(page);
    await home(page).getByRole('button', { name: '重新创建示例项目' }).click();
    await expect(card(page, sampleName)).toBeVisible();
    const saved = (await listProjects(page)).catalog!.find(item => item.example)!;
    await card(page,sampleName).click({button:'right'});
    await expect(menu(page,'打包导出')).toBeEnabled();
    await page.keyboard.press('Escape');
    const moved = join(profile, 'moved-example');
    await rename(saved.path, moved);
    await mkdir(saved.path);
    await cardAction(page, sampleName, '删除项目');
    const deletion = page.getByRole('dialog', { name: '删除项目' });
    await deletion.getByRole('button', { name: '移到系统回收站' }).click();
    await expect(deletion.getByRole('alert')).toContainText('No project database');
    await deletion.getByRole('button', { name: '取消', exact: true }).click();
    await rename(saved.path,join(profile,'empty-placeholder'));
    await home(page).getByRole('button',{name:'刷新目录'}).click();
    await expect(home(page).getByText('路径未找到',{exact:true})).toBeVisible();
    await card(page,sampleName).click({button:'right'});
    await expect(menu(page,'打包导出')).toBeDisabled();
    await page.keyboard.press('Escape');
    await rename(join(profile,'empty-placeholder'),saved.path);
    await cardAction(page, sampleName, '从列表移除');
    await page.getByRole('button', { name: '确认移除' }).click();
    await expect(card(page, sampleName)).toHaveCount(0);
    expect(await readdir(saved.path)).toEqual([]);
    expect((await stat(join(moved, '.morpho', 'project.sqlite'))).isFile()).toBe(true);
    await page.reload();
    await expect(card(page, 'Independent work')).toBeVisible();
    await expect(card(page, sampleName)).toHaveCount(0);
    const settings = await openSettingsWindow(page, app, () => home(page).getByRole('button', { name: '设置', exact: true }).click());
    await settings.getByRole('button', { name: '重新创建示例项目' }).click();
    await expect(settings.getByText('已创建独立的示例项目。')).toBeVisible();
    await settings.getByRole('button', { name: '关闭设置' }).click();
    const recreated = (await listProjects(page)).catalog!.find(item => item.example)!;
    expect(recreated.id).not.toBe(saved.id);
    expect(recreated.path).not.toBe(saved.path);
    expect((await stat(saved.path)).isDirectory()).toBe(true);
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }); }
});
