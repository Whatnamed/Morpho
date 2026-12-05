import { expect, type ElectronApplication, type Page } from '@playwright/test';

export async function openSettingsWindow(page: Page, app: ElectronApplication | undefined,
  open = () => page.getByRole('button', { name: '模型设置', exact: true }).click()) {
  const find = () => (app?.windows() ?? page.context().pages()).find(window => window.url().endsWith('#settings') && !window.isClosed());
  await open();
  await expect.poll(() => Boolean(find())).toBe(true);
  const settings = find()!;
  await expect(settings.getByRole('main', { name: 'Morpho 设置' })).toBeVisible();
  return settings;
}

export async function createProject(page: Page, name: string, chooseLocation = false) {
  await page.getByRole('button', { name: '＋ 新建项目', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建项目', exact: true });
  if (chooseLocation) await form.getByRole('button', { name: '选择保存位置', exact: true }).click();
  await form.getByLabel('项目名称', { exact: true }).fill(name);
  await form.getByRole('button', { name: '新建项目', exact: true }).click();
}

export async function importProjectFolder(page: Page) {
  const home = page.getByTestId('home-view');
  await home.getByRole('button', { name: '导入', exact: true }).click();
  await home.getByRole('button', { name: '本地文件夹', exact: true }).click();
}

export const activeWorkbench = (page: Page) => page.locator('.m-project-surface[data-active="true"]').getByTestId('project-workbench');
