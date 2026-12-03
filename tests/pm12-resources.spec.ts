import { test, expect, _electron as electron } from '@playwright/test';
import sharp from 'sharp';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeWorkbench, createProject } from './project-ui';

async function png(color: string, width = 80, height = 60) {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

test('PM-12 resources panel, real file tree, batch placement, adopt/relink, hidden restore and project trash UI', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged host acceptance');
  test.setTimeout(180_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm12-ui-'));
  const packaged = info.project.name === 'packaged';
  const launch = () =>
    electron.launch({
      ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
      env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
    });

  const app = await launch();
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);

    await createProject(page, 'PM12Desktop', true);
    let bench = activeWorkbench(page);

    // Create a manual Topic card first (so we have a manual object on canvas).
    await bench.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await bench.getByLabel('主题卡标题', { exact: true }).fill('手动灵感');
    await bench.getByLabel('主题卡正文', { exact: true }).fill('设计方向记录');
    await bench.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    // Prepare real files & empty directory on disk inside the opened project.
    const listed = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!listed.ok) throw new Error(listed.error.message);
    const project = listed.value.opened![0];

    await mkdir(join(project.path, 'EmptyBox'), { recursive: true });
    await mkdir(join(project.path, 'Gallery'), { recursive: true });
    await mkdir(join(project.path, 'Docs'), { recursive: true });
    await writeFile(join(project.path, 'Gallery', 'pic-1.png'), await png('#2255aa', 90, 60));
    await writeFile(join(project.path, 'Gallery', 'pic-2.png'), await png('#22aa55', 90, 60));
    await writeFile(join(project.path, 'Gallery', 'pic-3.png'), await png('#aa5522', 90, 60));
    await writeFile(join(project.path, 'Gallery', 'demo.html'), '<h1>Delivery</h1>');
    await writeFile(join(project.path, 'Docs', 'brief.md'), '# Project Brief\n\nKey requirement');
    await writeFile(join(project.path, 'orphan.md'), '# Orphan file');

    // 1. Open Resources drawer -> defaults to '内容' tab!
    await bench.getByRole('button', { name: /^资源/ }).click();
    const resources = bench.getByTestId('resources-panel');
    await expect(resources).toBeVisible();
    await expect(resources.getByRole('tab', { name: /^内容/ })).toHaveAttribute('aria-selected', 'true');
    await expect(resources.getByTestId('workspace-contents-list')).toContainText('手动灵感');
    await expect(resources.getByTestId('workspace-contents-list')).toContainText('手动创建');
    // External files added on disk NEVER auto-place on canvas!
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    // 2. Files tab: real tree, empty dir rejection, create folder, rename, move, direct file Ask AI!
    await resources.getByRole('tab', { name: /^文件/ }).click();
    await resources.getByRole('button', { name: '刷新文件', exact: true }).click();
    const filesList = resources.getByTestId('project-files-list');
    const emptyFolderRow = filesList.locator('[data-testid="resource-folder-item"][data-dir-path="EmptyBox"]');
    await expect(emptyFolderRow).toContainText('（空目录）');
    await emptyFolderRow.getByRole('button', { name: '整文件夹放上画布', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    // Create folder 'Organized' via UI dialog
    await resources.getByRole('button', { name: '新建文件夹', exact: true }).click();
    const createDlg = page.getByRole('dialog', { name: '新建文件夹' });
    await createDlg.getByLabel('文件夹名称').fill('Organized');
    await createDlg.getByRole('button', { name: '创建', exact: true }).click();
    await expect(filesList.locator('[data-testid="resource-folder-item"][data-dir-path="Organized"]')).toBeVisible();

    // Rename orphan.md -> orphan-renamed.md
    const orphanRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="orphan.md"]');
    await orphanRow.getByRole('button', { name: '重命名', exact: true }).click();
    const renameDlg = page.getByRole('dialog', { name: '重命名文件' });
    await renameDlg.getByLabel('新名称').fill('orphan-renamed.md');
    await renameDlg.getByRole('button', { name: '确认重命名', exact: true }).click();
    const renamedRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="orphan-renamed.md"]');
    await expect(renamedRow).toBeVisible();
    expect(await readFile(join(project.path, 'orphan-renamed.md'), 'utf8')).toBe('# Orphan file');

    // Move orphan-renamed.md -> Organized/orphan-renamed.md
    await renamedRow.getByRole('button', { name: '移动', exact: true }).click();
    const moveDlg = page.getByRole('dialog', { name: '移动到文件夹' });
    await moveDlg.getByLabel('目标文件夹').selectOption('Organized');
    await moveDlg.getByRole('button', { name: '确认移动', exact: true }).click();
    await expect(filesList.locator('[data-testid="resource-file-item"][data-file-path="Organized/orphan-renamed.md"]')).toBeVisible();
    expect(await readFile(join(project.path, 'Organized', 'orphan-renamed.md'), 'utf8')).toBe('# Orphan file');

    // Direct raw file Ask AI (Docs/brief.md) WITHOUT creating any canvas placement!
    const briefRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="Docs/brief.md"]');
    await briefRow.getByRole('button', { name: '问 AI', exact: true }).click();
    await expect(bench.getByTestId('ask-ai-panel')).toBeVisible();
    await expect(bench.getByTestId('ask-ai-panel')).toContainText('brief.md');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);
    await bench.getByRole('button', { name: /^问 AI \(/ }).click();

    // 3. Whole-folder placement (Gallery: 3 PNGs + 1 HTML -> skips HTML, places 3 images, enables PM-11 stack entry!)
    const galleryRow = filesList.locator('[data-testid="resource-folder-item"][data-dir-path="Gallery"]');
    await galleryRow.getByRole('button', { name: '整文件夹放上画布', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);
    // Selection bar offers stack entry for >= 3 placed images!
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '收成叠卡', exact: true })).toBeVisible();

    // Single HTML file still opens explicit HTML delivery registration dialog (cancel safely)
    const htmlRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="Gallery/demo.html"]');
    await htmlRow.getByRole('button', { name: '放上画布', exact: true }).click();
    const deliveryDlg = page.getByRole('dialog', { name: '登记 HTML 交付物' });
    await expect(deliveryDlg).toBeVisible();
    await deliveryDlg.getByRole('button', { name: '取消', exact: true }).click();

    // 4. Content tab: search, filters, sort, grid/list toggle, clear filters, details isolation, rename, copy, locate & return, focus guard!
    await resources.getByRole('tab', { name: /^内容/ }).click();
    const contentsList = resources.getByTestId('workspace-contents-list');
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(4);

    // Toggle grid / list view
    await resources.getByRole('button', { name: '网格视图', exact: true }).click();
    await expect(contentsList).toHaveAttribute('data-view-mode', 'grid');
    await resources.getByRole('button', { name: '列表视图', exact: true }).click();
    await expect(contentsList).toHaveAttribute('data-view-mode', 'list');

    // Type + origin + canvas status filter + search + clear filters
    await resources.getByLabel('类型筛选').selectOption('image');
    await resources.getByLabel('来源筛选').selectOption('imported');
    await resources.getByLabel('画布状态筛选').selectOption('placed');
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(3);
    await resources.getByLabel('搜索内容').fill('pic-1');
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(1);
    await resources.getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(4);

    // Resource details box opens without stealing canvas focus/selection
    const topicContentRow = contentsList.getByTestId('workspace-object').filter({ hasText: '手动灵感' });
    await topicContentRow.getByRole('button', { name: '详情', exact: true }).click();
    await expect(resources.getByTestId('resource-content-details')).toContainText('手动灵感');
    await resources.getByRole('button', { name: '关闭详情', exact: true }).click();

    // Rename content via editText OCC
    await topicContentRow.getByRole('button', { name: '重命名', exact: true }).click();
    const renameContentDlg = page.getByRole('dialog', { name: '重命名内容' });
    await renameContentDlg.getByLabel('显示名称').fill('新灵感标题');
    await renameContentDlg.getByRole('button', { name: '保存名称', exact: true }).click();
    await expect(bench.getByTestId('canvas-node').filter({ hasText: '新灵感标题' })).toHaveCount(1);

    // Independent copy creates an unplaced ('从未摆放') content item
    const renamedTopicRow = contentsList.getByTestId('workspace-object').filter({ hasText: '新灵感标题' });
    await renamedTopicRow.getByRole('button', { name: '独立复制', exact: true }).click();
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(5);
    await expect(contentsList.getByTestId('workspace-object').filter({ hasText: '从未摆放' })).toHaveCount(1);

    // Locate & return history
    const pic1Row = contentsList.getByTestId('workspace-object').filter({ hasText: 'pic-1.png' });
    await pic1Row.getByRole('button', { name: '定位摆放', exact: true }).click();
    await bench.getByRole('button', { name: '返回上一位置', exact: true }).click();

    // Focus guard: pressing Delete inside Resources search box MUST NOT remove canvas nodes!
    await resources.getByLabel('搜索内容').focus();
    await page.keyboard.press('Delete');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);

    // 5. Hidden tab: hide the 3 selected images via Ctrl+H, filter in Hidden tab, batch restore 2 + single restore 1!
    await resources.getByRole('button', { name: '收起', exact: true }).click();
    const imgNodes = bench.locator('[data-testid="canvas-node"][data-node-kind="image"]');
    await bench.getByTestId('canvas-host').focus();
    await page.keyboard.press('Control+h');
    await expect(imgNodes).toHaveCount(0);
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    await bench.getByRole('button', { name: /^资源/ }).click();
    await resources.getByRole('tab', { name: /^隐藏/ }).click();
    await resources.getByLabel('隐藏类型筛选').selectOption('image');
    const hiddenItems = resources.getByTestId('hidden-nodes-list').locator('li');
    await expect(hiddenItems).toHaveCount(3);
    await hiddenItems.nth(0).locator('input[type="checkbox"]').check();
    await hiddenItems.nth(1).locator('input[type="checkbox"]').check();
    await resources.getByRole('button', { name: '批量原位恢复', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    await expect(hiddenItems).toHaveCount(1);
    await hiddenItems.nth(0).getByRole('button', { name: '原位恢复', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);

    // 6. External file change -> '采用新版' UI flow, and Missing file -> '重新关联' UI flow!
    await writeFile(join(project.path, 'Gallery', 'pic-1.png'), await png('#dd3366', 120, 90));
    await resources.getByRole('tab', { name: /^文件/ }).click();
    await resources.getByRole('button', { name: '刷新文件', exact: true }).click();
    const changedPicRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="Gallery/pic-1.png"]');
    await expect(changedPicRow).toContainText('已更新');
    await changedPicRow.getByRole('button', { name: '采用新版', exact: true }).click();
    const adoptDlg = page.getByRole('dialog', { name: '采用文件新版' });
    await expect(adoptDlg).toContainText('pic-1.png');
    await adoptDlg.getByRole('button', { name: /^采用新版 \(/ }).click();
    await expect(changedPicRow).not.toContainText('已更新');

    // Delete Gallery/pic-2.png and provide Gallery/pic-2-new.png -> '重新关联'
    await rm(join(project.path, 'Gallery', 'pic-2.png'));
    await writeFile(join(project.path, 'Gallery', 'pic-2-new.png'), await png('#66aa33', 90, 60));
    await resources.getByRole('button', { name: '刷新文件', exact: true }).click();
    const missingPicRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="Gallery/pic-2.png"]');
    await expect(missingPicRow).toContainText('缺失');
    await missingPicRow.getByRole('button', { name: '重新关联', exact: true }).click();
    const relinkDlg = page.getByRole('dialog', { name: '重新关联缺失文件' });
    const targetOptionValue = await relinkDlg
      .getByLabel('项目内可用文件')
      .locator('option', { hasText: 'Gallery/pic-2-new.png' })
      .getAttribute('value');
    await relinkDlg.getByLabel('项目内可用文件').selectOption(targetOptionValue!);
    await relinkDlg.getByRole('button', { name: '关联所选项目文件', exact: true }).click();
    await expect(filesList.locator('[data-testid="resource-file-item"][data-file-path="Gallery/pic-2.png"]')).toHaveCount(0);

    // 7. Full Desktop Trash -> Restore Conflict -> Close & Reopen -> Permanent Delete / Empty Trash!
    const movedOrphanRow = filesList.locator('[data-testid="resource-file-item"][data-file-path="Organized/orphan-renamed.md"]');
    await movedOrphanRow.getByRole('button', { name: '移入回收站', exact: true }).click();
    await expect(filesList.locator('[data-testid="resource-file-item"][data-file-path="Organized/orphan-renamed.md"]')).toHaveCount(0);
    await expect(resources.getByRole('button', { name: '回收站 (1)', exact: true })).toBeVisible();

    // Create conflicting replacement file at original path, then restore from Trash -> Conflict dialog!
    await writeFile(join(project.path, 'Organized', 'orphan-renamed.md'), '# Conflict occupant');
    await resources.getByRole('button', { name: '回收站 (1)', exact: true }).click();
    const trashPanel = resources.getByTestId('trash-panel');
    await expect(trashPanel).toContainText('orphan-renamed.md');
    await trashPanel.getByTestId('trash-item').getByRole('button', { name: '还原', exact: true }).click();
    const conflictDlg = page.getByRole('dialog', { name: '还原路径冲突' });
    await expect(conflictDlg).toBeVisible();
    const suggestedVal = await conflictDlg.getByLabel('还原到项目相对路径').inputValue();
    await conflictDlg.getByRole('button', { name: '还原到新位置', exact: true }).click();
    await expect(resources.getByRole('button', { name: '回收站 (0)', exact: true })).toBeVisible();
    expect(await readFile(join(project.path, 'Organized', 'orphan-renamed.md'), 'utf8')).toBe('# Conflict occupant');
    expect(await readFile(join(project.path, suggestedVal), 'utf8')).toBe('# Orphan file');

    // Move non-file unplaced Topic copy + conflicting file to Trash, close & reopen project, then permanently delete & empty trash!
    await resources.getByRole('tab', { name: /^内容/ }).click();
    const unplacedCopyRow = contentsList.getByTestId('workspace-object').filter({ hasText: '从未摆放' });
    await unplacedCopyRow.getByRole('button', { name: '移入回收站', exact: true }).click();
    await expect(resources.getByRole('button', { name: '回收站 (1)', exact: true })).toBeVisible();

    await resources.getByRole('tab', { name: /^文件/ }).click();
    await resources.getByRole('button', { name: '刷新文件', exact: true }).click();
    await filesList
      .locator('[data-testid="resource-file-item"][data-file-path="Organized/orphan-renamed.md"]')
      .getByRole('button', { name: '移入回收站', exact: true })
      .click();
    await expect(resources.getByRole('button', { name: '回收站 (2)', exact: true })).toBeVisible();

    // Close project & reopen from Home -> verify resources drawer & both trash items persist!
    await bench.getByRole('button', { name: '关闭项目', exact: true }).click();
    await expect(page.getByTestId('home-view')).toBeVisible();
    await page.getByRole('button', { name: 'PM12Desktop', exact: true }).click();
    bench = activeWorkbench(page);
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);
    const resReopened = bench.getByTestId('resources-panel');
    await expect(resReopened).toBeVisible();
    await expect(resReopened.getByRole('button', { name: '回收站 (2)', exact: true })).toBeVisible();
    await resReopened.getByRole('button', { name: '回收站 (2)', exact: true }).click();

    const reopenedTrash = resReopened.getByTestId('trash-panel');
    const objTrashRow = reopenedTrash.getByTestId('trash-item').filter({ hasText: '新灵感标题' });
    await expect(objTrashRow).toBeVisible();
    await objTrashRow.getByRole('button', { name: '永久删除', exact: true }).click();
    const purgeOneDlg = page.getByRole('dialog', { name: '永久删除' });
    await purgeOneDlg.getByRole('button', { name: '确认永久清理', exact: true }).click();
    await expect(resReopened.getByRole('button', { name: '回收站 (1)', exact: true })).toBeVisible();

    // Empty remaining trash item
    await reopenedTrash.getByRole('button', { name: '清空回收站', exact: true }).click();
    const emptyDlg = page.getByRole('dialog', { name: '清空项目回收站' });
    await emptyDlg.getByRole('button', { name: '确认永久清理', exact: true }).click();
    await expect(resReopened.getByRole('button', { name: '回收站 (0)', exact: true })).toBeVisible();
    await expect(stat(join(project.path, 'Organized', 'orphan-renamed.md'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Preserve reader check & HTML5 drag-to-canvas on Docs/brief.md
    await resReopened.getByRole('tab', { name: /^文件/ }).click();
    const reopenedBriefRow = resReopened
      .getByTestId('project-files-list')
      .locator('[data-testid="resource-file-item"][data-file-path="Docs/brief.md"]');
    await reopenedBriefRow.getByRole('button', { name: '读取', exact: true }).click();
    await expect(resReopened.getByTestId('basic-reader')).toContainText('Project Brief');
    await resReopened.getByRole('button', { name: '关闭查看', exact: true }).click();
    await reopenedBriefRow.dragTo(bench.getByTestId('canvas-host'), { targetPosition: { x: 640, y: 260 } });
    await expect(bench.getByTestId('canvas-node')).toHaveCount(5);
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});
