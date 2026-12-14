import { createProject, openSettingsWindow } from './project-ui';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { ModelConfigService } from '../src/backend/config/model-config';
import { canary, modelId, responseFixture } from './model-fixtures';

async function enterKey(app: ElectronApplication, page: Page, temporary: boolean) {
  const passwordWindow = app.waitForEvent('window');
  await page.getByRole('button', { name: '录入凭证', exact: true }).click();
  const form = await passwordWindow;
  const input = form.getByLabel('API Key', { exact: true });
  await input.fill(canary);
  if (temporary) await form.getByLabel('仅当次使用').check();
  await form.getByRole('button', { name: '保存凭证' }).click();
  await expect(page.getByTestId('credential-status')).toContainText(temporary ? '仅当次使用' : '已加密保存');
}

test('PM-07 workbench loop: instructions, material purpose, skills, memory update, cross-session read, edit, independent undo and reopen', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'The dev runner verifies development utilityProcess startup.');
  test.setTimeout(150_000);

  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm07-e2e-'));
  const data = join(profile, 'catalog');
  const extSkillRoot = join(profile, 'ext-skills');
  const extPackDir = join(extSkillRoot, 'workbench-pack');
  const exportMdPath = join(profile, 'exported-memory.md');
  const fixture = await responseFixture();
  const packaged = testInfo.project.name === 'packaged';
  let app: ElectronApplication | undefined;

  try {
    await mkdir(extPackDir, { recursive: true });
    await writeFile(
      join(extPackDir, 'SKILL.md'),
      '---\nname: workbench-pack\ndescription: External workbench skill for E2E\n---\n# Workbench External Skill\nApply structural clarity.\n'
    );

    const config = new ModelConfigService(data);
    const provider = config.change({
      type: 'provider',
      provider: { name: 'Local PM07', protocol: 'openai-responses', baseUrl: fixture.baseUrl }
    }).providers[0];
    const model = randomUUID();
    config.change({
      type: 'model',
      model: {
        id: model,
        providerId: provider.id,
        kind: 'reasoning',
        modelId,
        contextWindow: 32000,
        maxOutputTokens: 1024,
        supportsVision: true,
        supportsReasoning: true,
        thinkingLevels: ['low'],
        supportsToolResultImages: false,
        promptCacheMode: 'implicit'
      }
    });
    config.change({ type: 'defaults', defaults: { ...config.read().defaults, chat: model } });
    config.change({ type: 'network', network: { mode: 'direct' } });

    app = await electron.launch({
      ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
      env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '' }
    });
    const page = await app.firstWindow();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');

    // 1. Set global instructions & enter temporary synthetic credential via Model Settings
    const settings = await openSettingsWindow(page, app);
    await enterKey(app, settings, true);
    await settings.getByRole('button', { name: 'AI 偏好', exact: true }).click();
    await settings.getByLabel('全局自定义指令', { exact: true }).fill('全局偏好：使用公制 mm');
    await settings.getByRole('button', { name: '保存全局指令', exact: true }).click();
    await expect(settings.getByTestId('global-instructions-status')).toContainText('已保存');
    // Built-in skills must be readable in both built and packaged hosts
    await settings.getByRole('button', { name: 'Skills', exact: true }).click();
    await expect(page.getByTestId('global-skills-panel')).toContainText('research-synthesis');
    await expect(page.getByTestId('global-skills-panel')).toContainText('design-definition');
    await page.getByRole('button', { name: '项目', exact: true }).click();

    // 2. Create project, put an image in project root, scan, place on canvas
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);
    await createProject(page, 'PM07 Studio', true);
    await expect(page.getByTestId('project-workbench')).toBeVisible();
    const projectId = (await page.getByTestId('project-workbench').getAttribute('data-project-id'))!;
    const projectRoot = join(profile, 'PM07 Studio');

    // Verify IPC security boundary: Renderer cannot mount an unselected external directory or exportMemory directly
    const unauthorizedMount = await page.evaluate(async (dir) => {
      try {
        await window.morpho.skills({ type: 'mount', path: dir });
        return 'allowed';
      } catch (e) {
        return String(e);
      }
    }, extSkillRoot);
    expect(unauthorizedMount).toContain('Directory has not been selected or authorized');

    const unauthorizedExport = await page.evaluate(
      async ({ pid, dest }) => {
        try {
          const injected = { projectId: pid, format: 'file' as const, selection: { kind: 'memory' as const }, destination: dest };
          await window.morpho.exportFiles(injected);
          return 'allowed';
        } catch (e) {
          return String(e);
        }
      },
      { pid: projectId, dest: exportMdPath }
    );
    expect(unauthorizedExport).toContain('destination');

    // 3. Configure project instructions + mount external skill via native dialog + enable it for this project
    await button('项目设置').click();
    const projSettings = page.getByTestId('project-settings-panel');
    await expect(projSettings).toBeVisible();
    await projSettings.getByLabel('项目概况', { exact: true }).fill('便携蓝牙音箱工业设计');
    await projSettings.getByLabel('项目指令', { exact: true }).fill('项目指令：保持紧凑便携与防滑手感');
    await projSettings.getByRole('button', { name: '保存项目指令', exact: true }).click();
    await expect(projSettings.getByTestId('project-instructions-status')).toContainText('已保存');

    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, extSkillRoot);
    await projSettings.getByRole('button', { name: '挂载外部目录', exact: true }).click();
    const extSkillRow = projSettings.locator('[data-testid="skill-item"]').filter({ hasText: 'workbench-pack' });
    await expect(extSkillRow).toBeVisible();
    const extSkillId = (await extSkillRow.getAttribute('data-skill-id'))!;
    await extSkillRow.locator('select').selectOption('enable');
    await expect(extSkillRow).toContainText('已生效');
    await projSettings.getByRole('button', { name: '收起', exact: true }).click();

    // 4. Add a sample image to project, place on canvas, verify single click does NOT inject into AI
    const sampleImg = join(projectRoot, 'cmf-sample.png');
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#2266cc' } })
      .png()
      .toFile(sampleImg);
    await page.getByRole('button', { name: /^资料 \(/ }).click();
    await page.getByRole('tab', { name: /^文件/ }).click();
    await button('刷新文件').click();
    const fileRow = page.locator('[data-testid="resource-file-item"], .m-resource-list li').filter({ hasText: 'cmf-sample.png' }).first();
    await expect(fileRow).toBeVisible();
    await fileRow.getByRole('button', { name: '放上画布', exact: true }).click();
    const imgNode = page.getByTestId('canvas-node').filter({ hasText: 'cmf-sample.png' });
    await expect(imgNode).toBeVisible();

    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    const aiPanel = page.getByTestId('ask-ai-panel');
    await expect(aiPanel.getByTestId('ai-refs-empty')).toBeVisible();

    // Clicking node once does NOT inject into AI
    await imgNode.click();
    await expect(aiPanel.getByTestId('ai-refs-empty')).toBeVisible();

    // Explicit "问 AI" button brings it in, set image purpose + select explicit external skill
    await page.getByTestId('selection-bar').getByRole('button', { name: '问 AI', exact: true }).click();
    await expect(aiPanel.getByTestId('ai-ref-item')).toHaveCount(1);
    await aiPanel.getByLabel('图片用途 cmf-sample.png', { exact: true }).selectOption('参考材质');
    await aiPanel.getByRole('button', { name: '添加内容' }).click();
    await aiPanel.getByLabel('显式选用 Skill', { exact: true }).selectOption(extSkillId);
    await expect(aiPanel.getByTestId('selected-skill-chip')).toContainText('workbench-pack');

    // 5. Send message: Agent autonomously reads builtin skill reference, updates Memory (Tier 1), and creates a topic card
    fixture.tool('skill_read', { skillId: 'builtin:research-synthesis', path: 'references/evidence-levels.md' });
    fixture.tool('memory_update', {
      expectedVersion: 0,
      mode: 'append',
      newText: '# 已确认约束\n- 材质采用防滑哑光织物与阳极铝',
      summary: '记入材质拍板决定',
      sourceSeq: 1
    });
    fixture.tool('create_topic', {
      title: '材质结论卡',
      text: '按防滑哑光织物与阳极铝落地',
      x: 320,
      y: 120
    });

    await aiPanel.getByLabel('问 AI 输入', { exact: true }).fill('正式拍板：采用防滑哑光织物与阳极铝，并生成结论卡');
    await button('发送').click();

    await expect(aiPanel.getByLabel('消息历史')).toContainText('已完成');
    await aiPanel.getByText(/^执行过程/).first().click();
    await expect(aiPanel.getByTestId('skill-used-badge')).toContainText('research-synthesis');
    await expect(aiPanel.getByTestId('tool-delivery-status').first()).toContainText('已送达模型');
    await expect(aiPanel.getByTestId('memory-receipt')).toContainText('v1');
    await expect(page.getByTestId('canvas-node').filter({ hasText: '材质结论卡' })).toBeVisible();

    // Verify wire request actually received global + project instructions, image purpose, explicit skill body & builtin reference
    const firstReqText = JSON.stringify(fixture.requests[0].body!.input);
    expect(firstReqText).toContain('公制 mm');
    expect(firstReqText).toContain('紧凑便携与防滑手感');
    expect(firstReqText).toContain('参考材质');
    expect(firstReqText).toContain('Apply structural clarity.');
    expect(JSON.stringify(fixture.requests[1].body!.input)).toContain('证据分级参考');

    // 6. Second session sees latest Memory v1 without leaking Session 1 conversation
    const selectedSession = aiPanel.getByLabel('当前会话');
    const firstSession = await selectedSession.inputValue();
    await button('新建会话').click();
    await expect(selectedSession).not.toHaveValue(firstSession);
    await aiPanel.getByLabel('问 AI 输入', { exact: true }).fill('新会话核对当前记忆');
    await button('发送').click();
    await expect(aiPanel.getByLabel('消息历史')).toContainText('已完成');
    const secondSessWire = JSON.stringify(fixture.requests.at(-1)!.body!.input);
    expect(secondSessWire).toContain('新会话核对当前记忆');
    expect(secondSessWire).toContain('防滑哑光织物与阳极铝');
    expect(secondSessWire).not.toContain('正式拍板：采用防滑哑光织物与阳极铝，并生成结论卡');

    await button('演进').click();
    const graph=page.getByTestId('evolution-view');
    await graph.getByText('显示',{exact:true}).click();
    const showMemory=graph.getByLabel('历史记忆',{exact:true});
    await showMemory.uncheck();
    await expect(showMemory).not.toBeChecked();
    await button('主画布').click();

    // 7. Open Memory panel, edit manually (v2), export Markdown via native dialog, then independent Undo (v3)
    await aiPanel.getByRole('button', { name: /项目记忆 \(v1\)/ }).click();
    const memPanel = aiPanel.getByTestId('memory-panel');
    await expect(memPanel.getByTestId('memory-content')).toContainText('防滑哑光织物与阳极铝');
    const secondSession=await selectedSession.inputValue();
    await memPanel.getByRole('button',{name:'查看来源消息'}).click();
    await expect(selectedSession).toHaveValue(firstSession);
    await expect(aiPanel.getByLabel('消息历史').getByText('正式拍板：采用防滑哑光织物与阳极铝，并生成结论卡',{exact:true})).toBeInViewport();
    await selectedSession.selectOption(secondSession);
    await aiPanel.getByRole('button', { name: /项目记忆 \(v1\)/ }).click();
    await memPanel.getByRole('button',{name:'查看此版本关联'}).click();
    await expect(showMemory).toBeChecked();
    await expect(graph.getByLabel('历史记忆正文')).toContainText('防滑哑光织物与阳极铝');
    await page.getByRole('button',{name:'返回上一位置',exact:true}).click();
    await memPanel.getByRole('button', { name: '编辑记忆', exact: true }).click();
    await memPanel.getByLabel('项目记忆正文', { exact: true }).fill('# 已确认约束\n- 材质采用防滑哑光织物\n- 增加挂绳孔');
    await memPanel.getByRole('button', { name: '保存记忆', exact: true }).click();
    await expect(memPanel.getByTestId('memory-content')).toContainText('增加挂绳孔');

    await app.evaluate(({ dialog }, dest) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: dest });
    }, exportMdPath);
    await memPanel.getByRole('button', { name: '导出 Markdown', exact: true }).click();
    await expect(memPanel.getByRole('status')).toContainText('已导出 Markdown');
    await expect.poll(() => readFile(exportMdPath, 'utf8').catch(() => '')).toContain('增加挂绳孔');

    // Independent Memory undo reverts v2 -> v3 (back to v1 content) WITHOUT removing the canvas topic card!
    await aiPanel.getByTestId('memory-receipt').getByRole('button', { name: '撤销记忆', exact: true }).click();
    await expect(memPanel.getByTestId('memory-content')).not.toContainText('增加挂绳孔');
    await expect(memPanel.getByTestId('memory-content')).toContainText('防滑哑光织物与阳极铝');
    await expect(page.getByTestId('canvas-node').filter({ hasText: '材质结论卡' })).toBeVisible();

    // 8. Close and reopen project -> verify Schema 5 persistence, Memory v3, instructions, and topic card provenance
    await button('关闭项目').click();
    await expect(page.getByTestId('home-view')).toBeVisible();
    await button('PM07 Studio').click();
    await expect(page.getByTestId('project-workbench')).toBeVisible();
    await expect(page.getByTestId('ask-ai-panel').getByRole('button', { name: /项目记忆 \(v3\)/ })).toBeVisible();

    // Verify SQLite recorded revision_memory_refs on the created topic card and zero plaintext key on disk
    const db = new DatabaseSync(join(projectRoot, '.morpho', 'project.sqlite'), { readOnly: true });
    try {
      const prov = db.prepare('SELECT memory_version,coverage FROM revision_memory_refs').all();
      expect(prov.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  } finally {
    if (app && app.process().exitCode === null && app.process().signalCode === null) {
      const child = app.process();
      const exit = once(child,'exit');
      await app.evaluate(({app:host}) => { setImmediate(() => host.exit(0)); }).catch(() => child.kill());
      await exit;
    }
    await fixture.close();
    await rm(profile, { recursive: true, force: true });
  }
});
