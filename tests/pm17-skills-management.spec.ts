import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, test, _electron as electron, type Locator, type Page } from '@playwright/test';
import { AppPreferencesService } from '../src/backend/config/app-preferences';
import { ModelConfigService } from '../src/backend/config/model-config';
import { canary, modelId, responseFixture } from './model-fixtures';
import { activeWorkbench, createProject, openSettingsWindow } from './project-ui';

const button = (root: Locator | Page, name: string | RegExp) => root.getByRole('button', { name, exact: true });
const row = (panel: Locator, name: string) => panel.getByTestId('skill-item').filter({ has: button(panel.page(), new RegExp('^' + name)) });

test('PM-17 manages and previews Skill packages and streams scoped invalidation to open workbenches', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses isolated built and packaged application profiles');
  test.setTimeout(120_000);
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm17-e2e-')));
  const data = join(profile, 'catalog');
  const external = join(profile, 'Mounted PM17 methods');
  const diskPack = join(external, 'external-pack');
  const reference = join(diskPack, 'references', 'nested', 'context.md');
  const file = join(diskPack, 'SKILL.md');
  const homeProjectNames = ['First studio', 'Second studio'];
  const packaged = info.project.name === 'packaged';
  const fixture = await responseFixture();
  const modelConfig = new ModelConfigService(data);
  const provider = modelConfig.change({
    type: 'provider', provider: { name: 'PM17 Loopback', protocol: 'openai-responses', baseUrl: fixture.baseUrl }
  }).providers[0];
  const model = randomUUID();
  modelConfig.change({
    type: 'model', model: {
      id: model, providerId: provider.id, kind: 'reasoning', modelId, contextWindow: 32_000, maxOutputTokens: 1024,
      supportsVision: false, supportsReasoning: true, thinkingLevels: ['low'], supportsToolResultImages: false, promptCacheMode: 'implicit'
    }
  });
  modelConfig.change({ type: 'defaults', defaults: { ...modelConfig.read().defaults, chat: model } });
  modelConfig.change({ type: 'network', network: { mode: 'direct' } });
  await mkdir(dirname(reference), { recursive: true });
  const content = (desc: string, body: string) => ['---', 'name: external-pack', 'description: ' + desc, '---', '# External Method', body, ''].join('\n');
  await writeFile(file, content('Original trigger', 'First Disk Body'));
  await writeFile(reference, '# Initial Reference');
  await writeFile(join(diskPack, 'unsafe.html'), '<script>document.body.dataset.pm17Test = "executed"</script>');
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '' }
  });
  app.process().stderr?.on('data', data => process.stderr.write(data));

  try {
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    const nav = page.getByRole('navigation', { name: '应用导航' });
    const home = page.getByTestId('home-view');
    const global = home.getByTestId('global-skills-panel');
    const detail = global.getByTestId('skill-detail');
    const preview = global.getByTestId('skill-preview');
    const refresh = async (panel: Locator) => {
      const action = button(panel, '刷新 Skills');
      if (!await action.isVisible()) await panel.getByText('更多', { exact: true }).click();
      await action.click();
    };
    const selectDirectory = (path: string | null) => app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: path === null, filePaths: path === null ? [] : [path] });
    }, path);

    const settings = await openSettingsWindow(page, app);
    expect(await settings.evaluate(() => [typeof window.morpho.manageSkill, typeof window.morpho.openSkill, typeof window.morpho.onSkillChange]))
      .toEqual(['undefined', 'undefined', 'undefined']);
    const credentialWindow = app.waitForEvent('window');
    await button(settings, '录入凭证').click();
    const credential = await credentialWindow;
    await credential.getByLabel('API Key', { exact: true }).fill(canary);
    await credential.getByLabel('仅当次使用').check();
    await button(credential, '保存凭证').click();
    await expect(settings.getByTestId('credential-status')).toContainText('仅当次使用');
    await button(settings, 'Skills').click();
    await expect(global.getByRole('heading', { name: '内置', exact: true })).toBeVisible();

    const search = global.getByRole('searchbox', { name: '搜索 Skills' });
    await search.fill('something no skill matches');
    await expect(global.getByText('没有匹配的 Skills。')).toBeVisible();
    await search.fill('research-synthesis');
    await button(row(global, 'research-synthesis'), /^research-synthesis/).click();
    await expect(preview.getByRole('heading', { name: '研究综合' })).toBeVisible();
    await button(detail, 'evidence-levels.md').click();
    await expect(preview).toContainText('证据分级参考');
    await button(detail, '复制到我的 Skills').click();
    await expect(detail).toContainText('我的 Skills');
    await expect(detail).toContainText('全局停用');
    await expect(global.getByRole('heading', { name: '我的 Skills', exact: true })).toBeVisible();
    const copies = row(global, 'research-synthesis');
    await expect(copies).toHaveCount(2);
    expect(await copies.nth(0).getAttribute('data-skill-id')).not.toBe(await copies.nth(1).getAttribute('data-skill-id'));

    await search.clear();
    await button(global, '新建').click();
    await global.getByLabel('名称', { exact: true }).fill('UI Managed');
    await global.getByLabel('触发描述', { exact: true }).fill('Look up by this trigger');
    await button(global, '创建 Skill').click();
    await expect(detail.getByRole('heading', { name: 'UI Managed', exact: true }).first()).toBeVisible();
    await button(detail, '删除 Skill').click();
    const confirmation = detail.getByRole('group', { name: '确认删除 Skill' });
    await expect(confirmation).toContainText('文件删除后无法恢复');
    await expect(confirmation).toContainText(join(data, 'skills'));
    await button(confirmation, '取消删除').click();
    await expect(row(global, 'UI Managed')).toHaveCount(1);
    await button(detail, '删除 Skill').click();
    await button(confirmation, '确认删除').click();
    await expect(row(global, 'UI Managed')).toHaveCount(0);

    await selectDirectory(null);
    await button(global, '挂载外部目录').click();
    await expect(global.getByRole('heading', { name: '外部目录' })).toHaveCount(0);
    await selectDirectory(external);
    await button(global, '挂载外部目录').click();
    const diskRow = row(global, 'external-pack');
    await expect(diskRow).toContainText('未生效');
    const skillId = (await diskRow.getAttribute('data-skill-id'))!;
    await button(diskRow, /^external-pack/).click();
    await expect(preview).toContainText('First Disk Body');
    await button(detail, 'unsafe.html').click();
    await expect(preview).toContainText('<script>');
    await expect(page.locator('body')).not.toHaveAttribute('data-pm17-test', 'executed');
    await expect(button(detail, '外部打开')).toHaveCount(0);
    expect(await page.evaluate(id => window.morpho.openSkill({ type: 'file', skillId: id, file: 'unsafe.html', action: 'open' }), skillId))
      .toMatchObject({ ok: false });
    await expect(page.evaluate(id => window.morpho.openSkill({ type: 'package', skillId: id, path: 'C:\\' } as never), skillId)).rejects.toThrow();

    await button(detail, 'context.md').click();
    await expect(preview).toContainText('Initial Reference');
    await app.evaluate(({ shell }, path) => {
      shell.openPath = async value => value === path ? 'fixture association unavailable' : 'unexpected target';
      shell.showItemInFolder = value => { if (value !== path) throw new Error('unexpected target'); };
    }, reference);
    await button(detail, '定位文件').click();
    expect(await page.evaluate(id => window.morpho.openSkill({ type: 'file', skillId: id,
      file: 'references/nested/context.md', action: 'locate' }), skillId)).toEqual({ ok: true });
    await button(detail, '外部打开').click();
    await expect(global.getByRole('alert')).toContainText('fixture association unavailable');

    await search.fill('external-pack');
    const temporary = join(dirname(reference), 'new.md');
    await writeFile(temporary, '# Replaced reference');
    await rename(temporary, reference);
    await expect(preview).toContainText('Replaced reference');
    await writeFile(file, content('Changed trigger signature', 'Updated Disk Body'));
    await expect(detail).toContainText('Changed trigger signature');
    await expect(search).toHaveValue('external-pack');
    await button(detail, '返回 SKILL.md').click();
    await expect(preview).toContainText('Updated Disk Body');
    await refresh(global);
    await expect(preview).toContainText('Updated Disk Body');
    await button(home, '项目').click();
    await button(home, 'Skills').click();
    await expect(search).toHaveValue('external-pack');
    await expect(preview).toContainText('Updated Disk Body');
    await search.clear();

    await button(home, '项目').click();
    await selectDirectory(profile);
    await createProject(page, homeProjectNames[0], true);
    await expect(activeWorkbench(page)).toBeVisible();
    const alpha = (await activeWorkbench(page).getAttribute('data-project-id'))!;
    await button(nav, '标签栏新建项目').click();
    const form = page.getByRole('dialog', { name: '新建项目' });
    await form.getByLabel('项目名称', { exact: true }).fill(homeProjectNames[1]);
    await button(form, '新建项目').click();
    await expect(activeWorkbench(page)).toHaveAttribute('data-project-id', notAlpha(alpha));
    const beta = (await activeWorkbench(page).getAttribute('data-project-id'))!;
    expect(beta).not.toBe(alpha);

    const workbenchFor = (id: string) => page.getByTestId('project-workbench').and(page.locator('[data-project-id="' + id + '"]'));
    const switchProject = async (name: string, projectId: string) => {
      await button(nav, name).click();
      await expect(activeWorkbench(page)).toHaveAttribute('data-project-id', projectId);
    };
    const openChat = async () => {
      const workbench = activeWorkbench(page);
      const panel = workbench.getByTestId('ask-ai-panel');
      if (!await panel.isVisible()) await button(workbench, /^问 AI \(/).click();
      return panel;
    };
    const menu = async (panel: Locator) => {
      const select = panel.getByLabel('显式选用 Skill');
      if (!await select.isVisible()) await button(panel, '添加内容').click();
      return select;
    };
    for (const [index, projectId] of [alpha, beta].entries()) {
      await switchProject(homeProjectNames[index], projectId);
      const catalog = await menu(await openChat());
      await expect(catalog.locator('option[value="' + skillId + '"]')).toHaveCount(0);
    }

    await button(nav, '主页').click();
    await button(home, 'Skills').click();
    await diskRow.getByRole('checkbox').click();
    await expect(diskRow.getByRole('checkbox')).toBeChecked();
    for (const [index, projectId] of [alpha, beta].entries()) {
      await switchProject(homeProjectNames[index], projectId);
      const catalog = await menu(await openChat());
      await expect(catalog.locator('option[value="' + skillId + '"]')).toHaveCount(1);
    }
    const chat = workbenchFor(beta).getByTestId('ask-ai-panel');
    await (await menu(chat)).selectOption(skillId);
    await chat.getByLabel('问 AI 输入').fill('Keep this draft while Skill changes');

    // Write outside the watched Skill roots, bypassing SkillService configuration events.
    const preferences = new AppPreferencesService(data);
    const changeOnDisk = (state: 'enabled' | 'disabled') => preferences.updateGlobal(current => {
      current.skills.states[skillId] = state;
      return current;
    });
    await button(nav, '主页').click();
    changeOnDisk('disabled');
    await expect(diskRow.getByRole('checkbox')).toBeChecked();
    await expect(chat.getByTestId('selected-skill-chip')).not.toContainText('当前不可用');
    await refresh(global);
    await expect(chat.getByTestId('selected-skill-chip')).toContainText('当前不可用');
    await expect(chat.getByLabel('问 AI 输入')).toHaveValue('Keep this draft while Skill changes');

    await switchProject(homeProjectNames[0], alpha);
    const alphaWorkbench = workbenchFor(alpha);
    await button(alphaWorkbench, '项目设置').click();
    const project = alphaWorkbench.getByTestId('project-skills-panel');
    const projectSkill = project.getByTestId('skill-item').and(project.locator('[data-skill-id="' + skillId + '"]'));
    const alphaExternalOption = (await menu(await openChat())).locator('option[value="' + skillId + '"]');
    await expect(alphaExternalOption).toHaveCount(0);
    // Wait for the newly opened settings panel's own initial read before bypassing notifications.
    await expect(projectSkill).toContainText('未生效');
    changeOnDisk('enabled');
    await expect(projectSkill).toContainText('未生效');
    await refresh(project);
    await expect(alphaExternalOption).toHaveCount(1);
    await expect(chat.getByTestId('selected-skill-chip')).toContainText('当前不可用');

    changeOnDisk('disabled');
    await expect(projectSkill).toContainText('已生效');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(projectSkill).toContainText('未生效');
    await expect(alphaExternalOption).toHaveCount(0);

    await button(nav, '主页').click();
    await diskRow.getByRole('checkbox').click();
    await expect(projectSkill).toContainText('已生效');
    await expect(chat.getByTestId('selected-skill-chip')).not.toContainText('当前不可用');
    await switchProject(homeProjectNames[0], alpha);
    await projectSkill.locator('select').selectOption('disable');
    await expect(projectSkill).toContainText('未生效');
    await button(row(project,'research-synthesis').first(),/^research-synthesis/).click();
    const projectDetail=project.getByTestId('skill-detail');
    await expect(project.getByTestId('skill-preview').getByRole('heading',{name:'研究综合'})).toBeVisible();
    await button(projectDetail,'复制到我的 Skills').click();
    await expect(projectDetail).toContainText('我的 Skills');
    await expect(projectDetail).toContainText('全局停用');
    await button(projectDetail,'evidence-levels.md').click();
    await expect(project.getByTestId('skill-preview')).toContainText('证据分级参考');
    await button(project, '新建').click();
    await project.getByLabel('名称', { exact: true }).fill('项目: Project Only?');
    await project.getByLabel('触发描述').fill('Only the first studio may use this');
    await button(project, '创建 Skill').click();
    const own = row(project, '项目: Project Only?');
    await expect(own).toContainText('未生效');
    const ownId = (await own.getAttribute('data-skill-id'))!;
    await own.locator('select').selectOption('enable');
    await expect(own).toContainText('已生效');
    await button(alphaWorkbench.getByTestId('project-settings-panel'), '收起').click();
    const alphaOptions = await menu(await openChat());
    await expect(alphaOptions.locator('option[value="' + ownId + '"]')).toHaveCount(1);
    await expect(alphaOptions.locator('option[value="' + skillId + '"]')).toHaveCount(0);
    await switchProject(homeProjectNames[1], beta);
    await expect(chat.getByTestId('selected-skill-chip')).not.toContainText('当前不可用');
    await expect((await menu(chat)).locator('option[value="' + ownId + '"]')).toHaveCount(0);

    await button(nav, '主页').click();
    await expect(row(global, '项目: Project Only?')).toHaveCount(0);
    await rename(diskPack, join(profile, 'parked-pack'));
    await expect(diskRow).toHaveCount(0);
    await mkdir(diskPack);
    await expect(diskRow).toHaveCount(0);
    await writeFile(file, content('Back on disk', 'Replacement body'));
    await expect(diskRow).toHaveCount(1);
    // Windows may briefly deny the fixture rename while another workbench reads the replacement.
    await expect.poll(async () => {
      try { await rename(external, external + '-moved'); return true; }
      catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return false;
        throw error;
      }
    }, { timeout: 2000 }).toBe(true);
    await expect(global.getByText(/挂载目录已移除/).first()).toBeVisible();
    await switchProject(homeProjectNames[1], beta);
    await expect(chat.getByTestId('selected-skill-chip')).toContainText('当前不可用');
    await button(chat, '发送').click();
    await expect(chat.getByText(/所选 Skill 不可用或已移除/).first()).toBeVisible();
    await expect(chat.getByLabel('问 AI 输入')).toHaveValue('Keep this draft while Skill changes');
    expect(fixture.requests).toHaveLength(0);
    await button(nav, '主页').click();
    await button(global, '解除挂载 Mounted PM17 methods').click();
    await expect(global.getByRole('heading', { name: '外部目录' })).toHaveCount(0);
    expect(await readFile(join(external + '-moved', 'external-pack', 'SKILL.md'), 'utf8')).toContain('Replacement body');
    await switchProject(homeProjectNames[1], beta);
    await button(activeWorkbench(page), '关闭项目').click();
    await expect.poll(() => page.evaluate(id => window.morpho.manageSkill({
      type: 'detail', projectId: id, skillId: 'builtin:design-definition'
    }), beta)).toMatchObject({ ok: false, error: { code: 'closed' } });
  } finally {
    await app.close();
    await fixture.close();
    await rm(profile, { recursive: true, force: true });
  }
});

function notAlpha(alpha: string) { return new RegExp('^(?!' + alpha + '$).+'); }
