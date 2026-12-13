import { test, expect, _electron as electron, type Page, type Locator, type ElectronApplication } from '@playwright/test';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ProjectService } from '../src/backend/projects/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import { activeWorkbench, openSettingsWindow } from './project-ui';
import { imageFixture } from './image-fixture';
import { canary } from './model-fixtures';

const tabs = (page: Page) => page.getByTestId('project-tab');
const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
const card = (page: Page, name: string) => page.getByTestId('home-view').getByRole('button', { name, exact: true });
const menu = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true }).click();
const home = async (page: Page) => {
  await page.getByLabel('应用导航').getByRole('button', { name: '主页' }).click();
  await expect(page.getByTestId('home-view')).toBeVisible();
};
const dialogs = (app: ElectronApplication) => app.evaluate(() => Reflect.get(globalThis, 'closeMessages') as string[]);
const answer = (app: ElectronApplication, value: number) => app.evaluate((_electron, response) => {
  Reflect.set(globalThis, 'closeResponse', response);
}, value);

async function setup(packaged: boolean, imageOrigin?: string) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm28-'))), data = join(profile, 'catalog');
  const projects = new ProjectService(data);
  const create = async (name: string) => {
    const result = await projects.request({ type: 'create', name, parent: profile });
    if (!result.ok) throw new Error(result.error.message);
    return result.value.project!;
  };
  const a = await create('Alpha'), b = await create('Beta'), c = await create('Gamma');
  await projects.shutdown();
  const config = new ModelConfigService(data);
  if (imageOrigin) {
    const provider = config.change({ type: 'provider', provider: { protocol: 'grsai', name: 'Offline', baseUrl: imageOrigin } }).providers[0];
    const id = randomUUID();
    config.change({ type: 'model', model: {
      kind: 'image', id, providerId: provider.id, modelId: 'nano-banana-2.1', edits: true, maxReferences: 2,
      ratios: ['1:1','4:3'], resolutions: ['1K','2K'], mask: null, outpaint: null
    } });
    config.change({ type: 'network', network: { mode: 'direct' } });
  }
  const args = [...(packaged ? [] : ['.']), '--user-data-dir=' + profile];
  const env = { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '', MORPHO_TEST_IMAGE_ORIGIN: imageOrigin ?? '' };
  const app = await electron.launch({ ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}), args, env });
  await app.evaluate(({ dialog }) => {
    const observed: string[] = [];
    Reflect.set(globalThis, 'closeMessages', observed);
    Reflect.set(globalThis, 'closeResponse', 0);
    dialog.showMessageBox = async (parent, options?: Electron.MessageBoxOptions) => {
      observed.push((options ?? parent as Electron.MessageBoxOptions).detail ?? '');
      return { response: Reflect.get(globalThis, 'closeResponse'), checkboxChecked: false };
    };
    dialog.showErrorBox = (_title, message) => { observed.push(message); };
    dialog.showOpenDialog = async parent => {
      Reflect.set(globalThis, 'pickerParent', (parent as Electron.BrowserWindow).webContents.id);
      return { canceled: true, filePaths: [] };
    };
  });
  const page = await app.firstWindow();
  await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
  const child = app.process();
  const cleanup = async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      await app.evaluate(({ app }) => { setImmediate(() => app.exit(0)); }).catch(() => child.kill());
      await exit;
    }
    await rm(profile, { recursive: true, force: true });
  };
  return { app, page, a, b, c, cleanup, args, env };
}

async function openWindow(app: ElectronApplication, page: Page, name: string) {
  await card(page, name).click({ button: 'right' });
  const opened = app.waitForEvent('window');
  await menu(page, '在新窗口打开');
  const target = await opened;
  await expect(activeWorkbench(target).getByTestId('canvas-host')).toBeVisible();
  return target;
}

async function moveTab(app: ElectronApplication, page: Page, name: string) {
  await tabs(page).filter({ hasText: name }).click({ button: 'right' });
  const opened = app.waitForEvent('window');
  await menu(page, '移至新窗口');
  const target = await opened;
  await expect(activeWorkbench(target)).toContainText(name);
  return target;
}

test('PM-28 routes real entries and live preferences, moves a single workbench with history and protects drafts on quit', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  test.setTimeout(100_000);
  const { app, page, a, b, c, cleanup, args, env } = await setup(info.project.name === 'packaged');
  try {
    const other = await openWindow(app, page, b.name);
    const otherWindow = await app.browserWindow(other);
    await other.evaluate(() => window.morpho.chooseDirectory());
    expect(await app.evaluate(() => Reflect.get(globalThis, 'pickerParent'))).toBe(await otherWindow.evaluate(w => w.webContents.id));
    await home(other);
    await otherWindow.evaluate(w => w.minimize());
    await expect.poll(() => otherWindow.evaluate(w => w.isMinimized())).toBe(true);
    await card(page, b.name).click({ button: 'right' });
    await menu(page, '在新窗口打开');
    await expect(activeWorkbench(other)).toContainText(b.name);
    await expect.poll(() => otherWindow.evaluate(w => w.isMinimized())).toBe(false);
    await home(other);
    await card(page, b.name).click();
    await expect(activeWorkbench(other)).toContainText(b.name);
    await home(other);
    await page.bringToFront();
    const childEnv: NodeJS.ProcessEnv = { ...env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const binary = info.project.name === 'packaged' ? resolve('dist/win-unpacked/Morpho.exe') : createRequire(import.meta.url)('electron') as string;
    const second = spawn(binary, [...args, join(b.path, 'Beta.morpho')], { env: childEnv, windowsHide: true, stdio: 'ignore' });
    expect((await once(second, 'exit'))[0]).toBe(0);
    await expect(activeWorkbench(other)).toContainText(b.name);
    expect(app.windows()).toHaveLength(2);
    await expect(tabs(page)).toHaveCount(0);
    await Promise.all([page, other].map(w => w.evaluate(project => window.morpho.project({
      type: 'open', path: project.path, expectedId: project.id
    }), c)));
    const lists = await Promise.all([page, other].map(w => w.evaluate(() => window.morpho.project({ type: 'list' }))));
    expect(lists.flatMap(r => r.ok ? r.value.opened!.map(p => p.id) : []).sort()).toEqual([b.id, c.id].sort());
    await expect(tabs(page).filter({ hasText: c.name })).toHaveCount(lists[0].ok ? lists[0].value.opened!.length : 0);
    await expect(tabs(other)).toHaveCount(lists[1].ok ? lists[1].value.opened!.length : 0);
    for (const w of [page, other]) {
      if (await tabs(w).filter({ hasText: c.name }).count()) await button(w, '关闭标签：Gamma').click();
    }
    await expect(tabs(page)).toHaveCount(0);
    await expect(tabs(other)).toHaveCount(1);
    await tabs(other).getByRole('button', { name: b.name, exact: true }).click();
    await card(page, a.name).click();
    for (const w of [page, other]) {
      await w.getByRole('button', { name: /^问 AI \(/ }).click();
      await expect(w.getByLabel('当前会话')).not.toHaveValue('');
    }
    const settings = await openSettingsWindow(page, app);
    await other.evaluate(() => window.morpho.settingsWindow({ type: 'open', section: 'operation' }));
    expect(app.windows().filter(w => w.url().endsWith('#settings'))).toEqual([settings]);
    await expect(settings.evaluate(id => window.morpho.desktopProject({ type: 'move', projectId: id }), a.id)).rejects.toThrow('unavailable');
    await settings.evaluate(() => window.morpho.preferences({ type: 'setSendShortcut', shortcut: 'ctrl-enter' }));
    for (const w of [page, other]) await expect(w.getByLabel('发送快捷键')).toHaveValue('ctrl-enter');
    await button(settings, 'Skills').click();
    await expect(other.getByTestId('home-view')).toBeVisible();
    await expect(activeWorkbench(page)).toContainText(a.name);
    const zip = info.outputPath('Alpha.zip');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => new Promise(resolve => {
        Reflect.set(globalThis, 'confirmBackup', () => resolve({ canceled: false, filePath }));
      });
    }, zip);
    const backup = other.evaluate(projectId => window.morpho.backup({
      type: 'backup', projectId, name: 'Alpha', includesChat: true
    }), a.id);
    await expect.poll(() => app.evaluate(() => Reflect.has(globalThis, 'confirmBackup'))).toBe(true);
    await button(page, '项目设置').click();
    const panel = activeWorkbench(page).getByTestId('project-settings-panel');
    await panel.getByLabel('项目名称').fill('Local title');
    await button(panel, '收起').click();
    await button(page, '新建主题卡').click();
    await page.getByLabel('主题卡正文').fill('Keep local edits');
    await app.evaluate(() => Reflect.get(globalThis, 'confirmBackup')());
    expect(await backup).toMatchObject({ status: 'failed', message: expect.stringMatching(/主题卡编辑.*项目设置/) });
    await expect(stat(zip)).rejects.toMatchObject({ code: 'ENOENT' });
    await tabs(page).click({ button: 'right' });
    await menu(page, '移至新窗口');
    await expect(page.getByTestId('project-message')).toContainText('主题卡编辑');
    await expect(page.getByTestId('project-message')).toContainText('项目设置');
    await expect(page.getByLabel('主题卡正文')).toHaveValue('Keep local edits');
    await button(page, '项目设置').click();
    await expect(panel.getByLabel('项目名称')).toHaveValue('Local title');
    await button(panel,'放弃名称修改').click();
    await button(panel,'收起').click();
    const location = await other.evaluate(() => window.morpho.backup({ type: 'location', name: 'Alpha Copy' }));
    if (location.status !== 'location') throw new Error('Expected copy location');
    expect(await other.evaluate(({ projectId, parent, name }) => window.morpho.backup({
      type: 'copy', projectId, parent, name, includesChat: true
    }), { projectId: a.id, parent: location.parent, name: location.name })).toMatchObject({
      status: 'failed', message: expect.stringContaining('主题卡编辑')
    });
    await expect(other.evaluate(project => window.morpho.project({
      type: 'remove', projectId: project.id, expectedPath: project.path, trash: false, checkOnly: true
    }), a)).rejects.toThrow('所属窗口');
    await button(page, '保存修改').click();
    await expect(page.getByLabel('主题卡正文')).toHaveCount(0);
    await page.getByTestId('canvas-node').click();
    await page.getByRole('button', { name: /^资料/ }).click();
    await button(page, '布局').click();
    await button(page, '贴靠右侧').click();
    const sessionId = await page.getByLabel('当前会话').inputValue();
    await page.getByLabel('问 AI 输入').fill('Continue here');
    await button(page, '矩阵').click();
    await button(page, '放大矩阵').press('Enter');
    await expect(page.getByLabel('矩阵缩放')).toHaveText('120%');
    await app.evaluate(({ app }) => {
      app.once('browser-window-created', (_event, win) => setImmediate(() => { if (!win.isDestroyed()) win.destroy(); }));
    });
    await tabs(page).click({ button: 'right' });
    await menu(page, '移至新窗口');
    await expect(page.getByTestId('project-message')).toContainText(/新窗口|ERR_ABORTED/);
    await expect(page.getByLabel('问 AI 输入')).toHaveValue('Continue here');
    await home(page);
    let moved = await moveTab(app, page, a.name);
    await expect(tabs(page)).toHaveCount(0);
    await expect(page.getByTestId('home-view')).toBeVisible();
    await expect(moved.getByLabel('矩阵缩放')).toHaveText('120%');
    await expect(moved.getByLabel('当前会话')).toHaveValue(sessionId);
    await expect(moved.getByLabel('问 AI 输入')).toHaveValue('Continue here');
    await expect(moved.getByTestId('ask-ai-panel')).toHaveAttribute('data-layout', 'dock-right');
    await expect(moved.getByRole('button', { name: /^资料/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.evaluate(projectId => window.morpho.project({ type: 'command', projectId, command: { type: 'undo' } }), a.id)).rejects.toThrow('所属');
    await expect(page.evaluate(projectId => window.morpho.project({ type: 'close', projectId }), a.id)).rejects.toThrow('所属');
    await moved.getByTestId('ask-ai-panel').getByRole('button', { name: '收起', exact: true }).click();
    await button(moved, '主画布').click();
    await expect(moved.locator('.react-flow__node.selected')).toHaveCount(1);
    await button(moved, '撤销').click();
    await expect(moved.getByTestId('canvas-node')).not.toContainText('Keep local edits');
    await button(moved, '重做').click();
    await expect(moved.getByTestId('canvas-node')).toContainText('Keep local edits');
    await button(moved, '演进').click();
    const graph = moved.getByTestId('evolution-view');
    await graph.getByRole('button', { name: '明细', exact: true }).click();
    await graph.locator('.react-flow__node').first().click();
    await expect(graph.locator('.react-flow__node.selected')).toHaveCount(1);
    const transform = await graph.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform);
    const previous = moved;
    moved = await moveTab(app, previous, a.name);
    const restored = moved.getByTestId('evolution-view');
    await expect(restored.locator('.react-flow__node.selected')).toHaveCount(1);
    await expect.poll(() => restored.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform)).toBe(transform);
    await button(moved, '主画布').click();
    const globalSettings = await openSettingsWindow(previous, app);
    await previous.evaluate(() => window.close());
    await expect.poll(() => previous.isClosed()).toBe(true);
    await expect(globalSettings.getByRole('main', { name: 'Morpho 设置' })).toBeVisible();
    await button(globalSettings, '关闭设置').click();
    await tabs(other).getByRole('button', { name: b.name, exact: true }).click();
    for (const w of [other, moved]) {
      await button(w, '新建主题卡').click();
      await w.getByLabel('主题卡正文').fill('Quit draft');
    }
    const quit = () => app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
    await quit();
    await expect.poll(() => dialogs(app)).toEqual([expect.stringMatching(/Beta.*主题卡编辑[\s\S]*Alpha.*主题卡编辑/)]);
    for (const w of [other, moved]) await expect(w.getByLabel('主题卡正文')).toHaveValue('Quit draft');
    const reader = new DatabaseSync(join(a.path, '.morpho', 'project.sqlite'), { readOnly: true });
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM objects').get();
      await quit();
      await expect.poll(async () => (await dialogs(app)).at(-1)).toContain('仍有读取者');
      await expect(moved.getByLabel('主题卡正文')).toHaveValue('Quit draft');
    } finally { reader.close(); }
    await answer(app, 1);
    const exit = once(app.process(), 'exit');
    await quit();
    expect((await exit)[0]).toBe(0);
  } finally { await cleanup(); }
});

test('PM-28 moves selected matrix images and cells without persisting the selection', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  const { app, page, cleanup } = await setup(info.project.name === 'packaged');
  try {
    const name = '示例 · 便携工作灯';
    const image = (w: Page) => w.getByRole('region', { name: '方案矩阵' }).getByRole('button', { name: '可折叠工作灯 · 侧视草图' });
    const cell = (w: Page, role: string) => w.getByRole('article', { name: '灯臂 · ' + role });
    await card(page, name).click();
    await button(page, '矩阵').click();
    await button(page, '+ 路线').click();
    await page.getByLabel('行列名称').fill('灯臂');
    await button(page, '添加').click();
    await button(page, '待归位 (1)').click();
    await image(page).dragTo(cell(page, '背面'));
    await expect(cell(page, '背面')).toHaveAttribute('data-empty', 'false');
    await button(page, '灯臂').click();
    const checkSelection = async (w: Page, selected: 'true' | 'false') => {
      await expect(image(w)).toHaveAttribute('aria-pressed', selected);
      await expect(cell(w, '背面')).toHaveAttribute('data-selected', selected);
      await expect(cell(w, '细节')).toHaveAttribute('data-selected', selected);
    };
    await checkSelection(page, 'true');
    const moved = await moveTab(app, page, name);
    await checkSelection(moved, 'true');
    await button(moved, '关闭项目').click();
    await card(moved, name).click();
    await checkSelection(moved, 'false');
  } finally { await cleanup(); }
});

test('PM-28 pointer drag, live image handoff, isolated window close and original task recovery', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  test.setTimeout(90_000);
  const fixture = await imageFixture();
  const { app, page, a, b, cleanup } = await setup(info.project.name === 'packaged', fixture.origin);
  try {
    await expect(card(page, '示例 · 便携工作灯')).toBeVisible();
    const start = async (w: Page) => {
      const index = fixture.posts.length;
      fixture.setNext('running');
      await button(w, '文字生图').click();
      await w.getByLabel('生成指令').fill('Local receipt ' + index);
      await button(w, '生成').click();
      await expect.poll(() => fixture.posts.length).toBe(index + 1);
      const id = [...fixture.outcomes.keys()][index];
      await expect.poll(() => fixture.queries.includes(id)).toBe(true);
      return id;
    };
    await card(page, a.name).click();
    const canvas = page.getByTestId('canvas-host');
    await expect(canvas).toBeVisible();
    const drag = async (cancel: boolean) => {
      const bounds = (await tabs(page).boundingBox())!;
      await page.mouse.move(bounds.x + bounds.width / 3, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x + 45, bounds.y + 50, { steps: 5 });
      await page.mouse.move(-100, 160, { steps: 10 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    };
    await drag(true);
    await expect(tabs(page)).toHaveCount(1);
    expect(app.windows()).toHaveLength(1);
    const pid = (await page.evaluate(() => window.morpho.getRuntime())).pid;
    const bounds = (await canvas.boundingBox())!;
    await button(page, '抓手 (H)').click();
    await page.mouse.move(bounds.x + 300, bounds.y + 240);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 450, bounds.y + 370, { steps: 6 });
    await page.mouse.up();
    await button(page, '选择 (V)').click();
    const transform = await canvas.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform);
    await button(page, '文字生图').click();
    const form = page.getByRole('form',{name:'快速生图'});
    await form.getByLabel('生成指令').fill('Local receipt 0');
    await expect(button(form,'生成')).toBeDisabled();
    const settings = await openSettingsWindow(page, app, async () => {
      await page.evaluate(()=>window.morpho.settingsWindow({type:'open',section:'models'}));
    });
    await expect(settings.getByTestId('credential-status')).toContainText('未录入');
    const [credential] = await Promise.all([
      app.waitForEvent('window'), button(settings, '录入凭证').click()
    ]);
    await credential.getByLabel('API Key', { exact: true }).fill(canary);
    await credential.getByLabel('仅当次使用').check();
    await button(credential, '保存凭证').click();
    await expect(settings.getByTestId('credential-status')).toContainText('仅当次使用');
    const configure = async (ratio:string,resolution:string) => {
      expect(await settings.evaluate(async ({ratio,resolution})=>{
        const config = await window.morpho.model({type:'get'});
        if(config.kind!=='settings') throw new Error('No config');
        return window.morpho.model({type:'defaults',defaults:{...config.settings.config.defaults,
          image:config.settings.config.models[0].id,ratio,resolution}});
      },{ratio,resolution})).toMatchObject({kind:'settings'});
    };
    await configure('4:3','2K');
    await expect(button(form,'生成')).toBeEnabled();
    await form.getByText('生成参数',{exact:true}).click();
    await expect(form.getByRole('combobox',{name:'比例',exact:true})).toHaveValue('4:3');
    await form.getByRole('combobox',{name:'比例',exact:true}).selectOption('1:1');
    await form.getByRole('combobox',{name:'分辨率'}).selectOption('1K');
    await form.getByRole('spinbutton',{name:'张数'}).fill('2');
    await configure('4:3','1K');
    await configure('4:3','2K');
    await button(settings, '关闭设置').click();
    await expect(form.getByRole('combobox',{name:'比例',exact:true})).toHaveValue('1:1');
    await expect(form.getByRole('combobox',{name:'分辨率'})).toHaveValue('1K');
    await expect(form.getByRole('spinbutton',{name:'张数'})).toHaveValue('2');
    await form.getByRole('spinbutton',{name:'张数'}).fill('1');
    await form.getByText('生成参数',{exact:true}).click();
    await expect(form.getByLabel('生成指令')).toHaveValue('Local receipt 0');
    fixture.setNext('running');
    await button(form,'生成').click();
    await expect.poll(()=>fixture.posts.length).toBe(1);
    expect(fixture.posts[0]).toMatchObject({prompt:'Local receipt 0',aspectRatio:'1:1',imageSize:'1K'});
    const first = [...fixture.outcomes.keys()][0];
    await expect.poll(()=>fixture.queries.includes(first)).toBe(true);

    const opened = app.waitForEvent('window', { timeout: 8000 });
    await drag(false);
    const moved = await opened;
    await expect(page.getByTestId('home-view')).toBeVisible();
    await expect(tabs(page)).toHaveCount(0);
    await expect(moved.locator('.m-image-placeholder')).toBeVisible();
    await expect.poll(() => moved.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform)).toBe(transform);
    expect((await moved.evaluate(() => window.morpho.getRuntime())).pid).toBe(pid);
    fixture.outcomes.set(first, 'succeeded');
    await expect(moved.getByTestId('canvas-node')).toHaveCount(1);
    expect(fixture.posts).toHaveLength(1);
    await card(page, b.name).click();
    const interrupted = await start(moved);
    const survivor = await start(page);
    await button(moved, '项目设置').click();
    const panel = activeWorkbench(moved).getByTestId('project-settings-panel');
    await panel.getByLabel('项目名称').fill('Uncommitted');
    await button(moved,'关闭标签：Alpha').click();
    const confirmation = moved.getByTestId('unsaved-close-confirm');
    await expect(confirmation).toContainText('项目设置');
    await expect(confirmation).toContainText('已提交的付费任务');
    await button(confirmation,'取消关闭').click();
    await expect(panel.getByLabel('项目名称')).toHaveValue('Uncommitted');
    const win = await app.browserWindow(moved);
    const close = () => win.evaluate(w => { setImmediate(() => w.close()); });
    await close();
    await expect.poll(() => dialogs(app)).toEqual([expect.stringMatching(/Alpha.*项目设置[\s\S]*Alpha.*已提交的付费任务.*不会重新提交/)]);
    expect(moved.isClosed()).toBe(false);
    await answer(app, 1);
    const closed = moved.waitForEvent('close');
    await close();
    await closed;
    fixture.outcomes.set(survivor, 'succeeded');
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    expect((await page.evaluate(() => window.morpho.getRuntime())).pid).toBe(pid);
    const db = new DatabaseSync(join(a.path, '.morpho', 'project.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT id FROM image_attempts WHERE taskId=?').get(interrupted)!;
      fixture.outcomes.set(interrupted, 'succeeded');
      await home(page);
      await card(page, a.name).click();
      await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(2);
      expect(db.prepare('SELECT attemptId FROM image_results WHERE attemptId=?').get(row.id)).toMatchObject({ attemptId: row.id });
      expect(fixture.posts).toHaveLength(3);
    } finally { db.close(); }
  } finally { await cleanup(); await fixture.close(); }
});
