import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test, _electron as electron, type Locator, type Page } from '@playwright/test';
import { ProjectService } from '../src/backend/projects/service';
import { activeWorkbench } from './project-ui';

const button = (root: Locator | Page, name: string | RegExp) => root.getByRole('button', { name, exact: true });
const rows = (panel: Locator, name: RegExp) => panel.getByTestId('skill-item').filter({ has: button(panel.page(), name) });
const globalPanel = (page: Page) => page.getByTestId('global-skills-panel');
const projectPanel = (page: Page) => activeWorkbench(page).getByTestId('project-settings-panel');
const editor = (panel: Locator) => panel.getByRole('textbox', { name: 'Skill 文件内容' });
const preview = (panel: Locator) => panel.getByTestId('skill-preview');
const home = (page: Page) => page.getByTestId('home-view');
const goHome = (page: Page) => button(page.getByRole('navigation', { name: '应用导航' }), '主页').click();

async function setup(packaged: boolean, names: string[] = []) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm29-')));
  const data = join(profile, 'catalog');
  const projects = new ProjectService(data);
  const seeded = [];
  try {
    for (const name of names) {
      const result = await projects.request({ type: 'create', name, parent: profile });
      if (!result.ok) throw new Error(result.error.message);
      seeded.push(result.value.project!);
    }
  } finally { await projects.shutdown(); }
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '' }
  });
  const page = await app.firstWindow();
  const cleanup = async () => {
    const child = app.process();
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, 'exit');
      await app.evaluate(({ app }) => { setImmediate(() => app.exit(0)); }).catch(() => child.kill());
      await exit;
    }
    await rm(profile, { recursive: true, force: true });
  };
  return { app, page, data, seeded, cleanup };
}

async function confirm(page: Page, action: () => Promise<void>, accept: boolean) {
  await Promise.all([page.waitForEvent('dialog').then(async prompt => {
    expect(prompt.message()).toContain('未保存的编辑');
    if (accept) await prompt.accept();
    else await prompt.dismiss();
  }), action()]);
}

async function create(panel: Locator, name: string, description: string) {
  await button(panel, '新建').click();
  await panel.getByLabel('名称', { exact: true }).fill(name);
  await panel.getByLabel('触发描述', { exact: true }).fill(description);
  await button(panel, '创建 Skill').click();
  await expect(editor(panel)).toHaveValue(new RegExp('name: ' + name));
}

test('PM-29 edits new or copied Skills and retains a draft after a disk conflict or canceled navigation', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  const { page, data, cleanup } = await setup(info.project.name === 'packaged');
  try {
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    await button(home(page), 'Skills').click();
    const panel = globalPanel(page), field = editor(panel), detail = panel.getByTestId('skill-detail');
    const builtin = rows(panel, /^research-synthesis/);
    await button(builtin, /^research-synthesis/).click();
    await expect(preview(panel)).toContainText('研究综合');
    await expect(button(detail, '编辑')).toHaveCount(0);
    await button(detail, '复制到我的 Skills').click();
    await expect(field).toHaveValue(/research-synthesis/);
    await expect(detail).toContainText('全局停用');
    await button(panel, '取消编辑').click();

    await create(panel, 'PM29 Personal', 'Old trigger');
    const item = rows(panel, /^PM29 Personal/);
    const id = (await item.getAttribute('data-skill-id'))!;
    const path = join(data, 'skills', id.slice(5), 'SKILL.md');
    const original = await field.inputValue();
    const saved = original.replace('Old trigger', 'New trigger') + '\nSaved through Ctrl+S\n';
    await field.fill(saved);
    await field.press('Control+s');
    await expect(field).toHaveCount(0);
    await expect(preview(panel)).toContainText('Saved through Ctrl+S');
    expect(await readFile(path, 'utf8')).toBe(saved);
    await expect(item.getByRole('checkbox')).not.toBeChecked();

    const reference = join(dirname(path), 'references', 'notes.md');
    await mkdir(dirname(reference));
    await writeFile(reference, 'First reference');
    await expect(button(detail, 'notes.md')).toBeVisible();
    await button(detail, '编辑').click();
    const local = saved + '\nRetained local draft';
    await field.fill(local);
    await writeFile(path, saved.replace('New trigger', 'External trigger'));
    await expect(detail).toContainText('External trigger');
    await expect(field).toHaveValue(local);
    await button(panel, '保存').click();
    await expect(panel.getByRole('alert').filter({ hasText: '草稿仍保留' })).toBeVisible();
    await expect(field).toHaveValue(local);
    expect(await readFile(path, 'utf8')).toContain('External trigger');

    await confirm(page, () => button(detail, 'notes.md').click(), false);
    await expect(field).toHaveValue(local);
    await confirm(page, () => button(builtin.first(), /^research-synthesis/).click(), false);
    await expect(field).toHaveValue(local);
    await confirm(page, () => button(home(page), '项目').click(), false);
    await expect(field).toHaveValue(local);
    await confirm(page, () => button(detail, 'notes.md').click(), true);
    await expect(preview(panel)).toHaveText('First reference');
    await button(detail, '编辑').click();
    await field.fill('Reference saved');
    await button(panel, '保存').click();
    await expect(preview(panel)).toHaveText('Reference saved');
    expect(await readFile(reference, 'utf8')).toBe('Reference saved');
    await button(detail, '编辑').click();
    await field.fill('Discard this draft');
    await confirm(page, () => field.press('Escape'), true);
    await expect(field).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(preview(panel)).toHaveText('Reference saved');

    // An open create form does not own the later edit to an existing file.
    await button(panel, '新建').click();
    const newName = panel.getByLabel('名称', { exact: true });
    await newName.fill('PM29 Pending');
    await panel.getByLabel('触发描述', { exact: true }).fill('Pending trigger');
    await button(detail, '编辑').click();
    await field.fill('Keep this existing file draft');
    await confirm(page, () => button(panel, '创建 Skill').click(), false);
    await expect(field).toHaveValue('Keep this existing file draft');
    await expect(newName).toHaveValue('PM29 Pending');
    await expect(rows(panel, /^PM29 Pending/)).toHaveCount(0);
    expect(await readFile(reference, 'utf8')).toBe('Reference saved');

    await confirm(page, () => button(panel, '创建 Skill').click(), true);
    await expect(field).toHaveValue(/name: PM29 Pending/);
    await expect(rows(panel, /^PM29 Pending/)).toHaveCount(1);
    expect(await readFile(reference, 'utf8')).toBe('Reference saved');
  } finally { await cleanup(); }
});

test('PM-29 republishes saved Skills across windows and prevents losing local drafts during workbench or app close', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  test.setTimeout(90_000);
  const { app, page, seeded: [alpha, beta], cleanup } = await setup(info.project.name === 'packaged', ['PM29 Alpha', 'PM29 Beta']);
  try {
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }) => {
      const reports: string[] = [];
      Reflect.set(globalThis, 'pm29Reports', reports);
      dialog.showMessageBox = async (parent, options?: Electron.MessageBoxOptions) => {
        reports.push((options ?? parent as Electron.MessageBoxOptions).detail ?? '');
        return { response: 0, checkboxChecked: false };
      };
      dialog.showErrorBox = (_title, message) => { reports.push(message); };
    });
    const reports = () => app.evaluate(() => Reflect.get(globalThis, 'pm29Reports') as string[]);
    await button(home(page), 'Skills').click();
    const global = globalPanel(page);
    await create(global, 'PM29 Shared', 'Shared trigger');
    await button(global, '取消编辑').click();
    const item = rows(global, /^PM29 Shared/);
    const skillId = (await item.getAttribute('data-skill-id'))!;
    await item.getByRole('checkbox').click();
    await expect(item.getByRole('checkbox')).toBeChecked();
    await button(home(page), '项目').click();

    await button(home(page), beta.name).click({ button: 'right' });
    const pending = app.waitForEvent('window');
    await page.getByRole('menuitem', { name: '在新窗口打开', exact: true }).click();
    const other = await pending;
    await expect(activeWorkbench(other).getByTestId('canvas-host')).toBeVisible();
    await button(activeWorkbench(other), /^问 AI \(/).click();
    const chat = activeWorkbench(other).getByTestId('ask-ai-panel');
    await button(chat, '添加内容').click();
    const select = chat.getByLabel('显式选用 Skill');
    await expect(select.locator('option[value="' + skillId + '"]')).toContainText('PM29 Shared');

    await button(home(page), alpha.name).click();
    await button(activeWorkbench(page), '项目设置').click();
    const settings = projectPanel(page), panel = settings.getByTestId('project-skills-panel'), field = editor(panel);
    await button(rows(panel, /^PM29 Shared/), /^PM29 Shared/).click();
    await button(panel, '编辑').click();
    await field.fill((await field.inputValue()).replace('PM29 Shared', 'PM29 Renamed'));
    await button(panel, '保存').click();
    await expect(select.locator('option[value="' + skillId + '"]')).toContainText('PM29 Renamed');

    await create(panel, 'PM29 Project', 'Alpha-only trigger');
    const projectSkill = rows(panel, /^PM29 Project/);
    const ownId = (await projectSkill.getAttribute('data-skill-id'))!;
    await projectSkill.getByRole('combobox').selectOption('enable');
    await expect(select.locator('option[value="' + ownId + '"]')).toHaveCount(0);
    const draft = (await field.inputValue()) + '\nDo not lose this draft';
    await field.fill(draft);
    // A native confirm can close in a background Electron window before CDP can respond.
    // The single-window case above verifies the real dialog; here assert both workbench entry points.
    await page.evaluate(() => {
      const messages: string[] = [];
      Reflect.set(window, 'pm29Confirmations', messages);
      window.confirm = message => { messages.push(message ?? ''); return false; };
    });
    await button(settings, '收起').click();
    await field.press('Escape');
    expect(await page.evaluate(() => Reflect.get(window, 'pm29Confirmations'))).toEqual([
      expect.stringContaining('未保存的编辑'), expect.stringContaining('未保存的编辑')
    ]);
    await expect(field).toHaveValue(draft);
    await goHome(page);
    await button(page.getByTestId('project-tab'), alpha.name).click();
    await expect(field).toHaveValue(draft);
    await page.getByTestId('project-tab').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至新窗口', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('未保存的Skill 编辑');
    expect(app.windows()).toHaveLength(2);
    await expect(field).toHaveValue(draft);

    await button(page, '关闭标签：' + alpha.name).click();
    const closeConfirm = page.getByTestId('unsaved-close-confirm');
    await expect(closeConfirm).toContainText('Skill 编辑');
    await button(closeConfirm, '取消关闭').click();
    await expect(field).toHaveValue(draft);

    const win = await app.browserWindow(page);
    await win.evaluate(w => { setImmediate(() => w.close()); });
    await expect.poll(reports).toEqual([expect.stringMatching(/PM29 Alpha.*Skill 编辑/)]);
    await expect(field).toHaveValue(draft);
    expect(page.isClosed()).toBe(false);

    await goHome(other);
    await button(home(other), 'Skills').click();
    const otherGlobal = globalPanel(other);
    await button(rows(otherGlobal, /^PM29 Renamed/), /^PM29 Renamed/).click();
    await button(otherGlobal, '编辑').click();
    const homeDraft = (await editor(otherGlobal).inputValue()) + '\nAlso retain this home draft';
    await editor(otherGlobal).fill(homeDraft);
    await app.evaluate(({ app }) => { setImmediate(() => app.quit()); });
    await expect.poll(async () => (await reports()).at(-1)).toContain('主页有未保存的 Skill 编辑');
    await expect.poll(async () => (await reports()).at(-1)).toMatch(/PM29 Alpha.*Skill 编辑/);
    await expect(field).toHaveValue(draft);
    await expect(editor(otherGlobal)).toHaveValue(homeDraft);

    await button(panel, '保存').click();
    await expect(field).toHaveCount(0);
    const moved = app.waitForEvent('window');
    await page.getByTestId('project-tab').click({ button: 'right' });
    await page.getByRole('menuitem', { name: '移至新窗口', exact: true }).click();
    const target = await moved;
    await expect(activeWorkbench(target).getByTestId('canvas-host')).toBeVisible();
    const destination = projectPanel(target);
    if (!await destination.isVisible()) await button(activeWorkbench(target), '项目设置').click();
    await button(rows(destination, /^PM29 Project/), /^PM29 Project/).click();
    await expect(preview(destination)).toContainText('Do not lose this draft');
  } finally { await cleanup(); }
});
