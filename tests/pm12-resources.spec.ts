import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { activeWorkbench, createProject } from './project-ui';

async function pngBytes(color: string, w = 160, h = 120) {
  return sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();
}

test('PM-12 P12-05: real Electron resources UI, file tree/ops, folder drop, adopt/relink, hidden restore, and file+object trash lifecycle', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Runs in isolated built/packaged desktop');
  test.setTimeout(120_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm12-e2e-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: join(process.cwd(), 'dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });

  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);
    await createProject(page, 'PM12Studio', true);
    const bench = activeWorkbench(page);
    await expect(bench).toContainText('PM12Studio');

    const listed = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!listed.ok) throw new Error(listed.error.message);
    const project = listed.value.opened!.find(p => p.name === 'PM12Studio')!;

    // Seed real project files, folders, empty folder, and unsupported file on disk
    await mkdir(join(project.path, 'refs'), { recursive: true });
    await mkdir(join(project.path, 'empty-box'), { recursive: true });
    const img1 = await pngBytes('#226655');
    const img2 = await pngBytes('#3355aa');
    const img3 = await pngBytes('#aa5522');
    const img1Updated = await pngBytes('#dd2244', 200, 120);
    await writeFile(join(project.path, 'refs', 'img-1.png'), img1);
    await writeFile(join(project.path, 'refs', 'img-2.png'), img2);
    await writeFile(join(project.path, 'refs', 'img-3.png'), img3);
    await writeFile(join(project.path, 'refs', 'ignore.xyz'), 'unsupported payload');
    await writeFile(join(project.path, 'brief.md'), '# Design Brief\n\nInitial paragraph');

    // Open Resources panel -> default tab MUST be 内容, footer has 回收站 & 打开项目目录
    await bench.getByRole('button', { name: /^资料/ }).click();
    const panel = bench.getByTestId('resources-panel');
    await expect(panel.getByRole('tab', { name: /^内容/ })).toHaveAttribute('aria-selected', 'true');
    await expect(panel.getByRole('button', { name: /^回收站/ })).toBeVisible();
    await expect(panel.getByRole('button', { name: '打开项目目录', exact: true })).toBeVisible();

    // Switch to 文件 tab: directory tree + empty folder + folder create/rename/move + unplaced file Ask AI
    await panel.getByRole('tab', { name: /^文件/ }).click();
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    const filesList = panel.getByTestId('project-files-list');
    await expect(filesList).toContainText('empty-box/');
    await expect(filesList).toContainText('空目录');
    await expect(filesList).toContainText('refs/img-1.png');
    await expect(filesList).toContainText('brief.md');

    // Create new folder via UI
    await panel.getByRole('button', { name: '新建文件夹', exact: true }).click();
    const createBox = panel.getByTestId('create-folder-box');
    await createBox.getByLabel('文件夹名称').fill('notes');
    await createBox.getByRole('button', { name: '确认新建', exact: true }).click();
    await expect(filesList).toContainText('notes/');

    // Rename brief.md -> design-brief.md via UI
    const briefRow = filesList.locator('li').filter({ hasText: 'brief.md' });
    await briefRow.getByRole('button', { name: '重命名', exact: true }).click();
    const renameBox = panel.getByTestId('rename-entry-box');
    await renameBox.getByLabel('新名称').fill('design-brief.md');
    await renameBox.getByRole('button', { name: '确认重命名', exact: true }).click();
    await expect(filesList).toContainText('design-brief.md');

    // Move design-brief.md into notes/ via UI
    const renamedRow = filesList.locator('li').filter({ hasText: 'design-brief.md' });
    await renamedRow.getByRole('button', { name: '移动', exact: true }).click();
    const moveBox = panel.getByTestId('move-entries-box');
    await moveBox.getByLabel('目标目录').selectOption('notes');
    await moveBox.getByRole('button', { name: '确认移动', exact: true }).click();
    await expect(filesList).toContainText('notes/design-brief.md');
    expect(await readFile(join(project.path, 'notes', 'design-brief.md'), 'utf8')).toContain('Design Brief');

    // Ask AI directly on unplaced file -> brings into AI draft without creating canvas placement!
    await filesList.locator('li').filter({ hasText: 'notes/design-brief.md' }).getByRole('button', { name: '问 AI', exact: true }).click();
    const aiPanel = bench.getByTestId('ask-ai-panel');
    await expect(aiPanel).toBeVisible();
    await expect(aiPanel).toContainText('design-brief.md');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);
    await aiPanel.getByRole('button', { name: '收起', exact: true }).click();

    // Place empty folder -> no fake object created
    await filesList.locator('li[data-dir-path="empty-box"]').getByRole('button', { name: '放上画布', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);

    // Place folder refs/ onto canvas -> places 3 real images (skipping unsupported.xyz), selects >=3 for stack entry
    await filesList.locator('li[data-dir-path="refs"]').getByRole('button', { name: '放上画布', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);

    // External modify refs/img-1.png -> 刷新文件 -> 已更新 -> 采用新版
    await writeFile(join(project.path, 'refs', 'img-1.png'), img1Updated);
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    const img1Row = filesList.locator('li').filter({ hasText: 'refs/img-1.png' });
    await expect(img1Row).toContainText('已更新');
    await img1Row.getByRole('button', { name: '采用新版', exact: true }).click();
    const adoptBox = panel.getByTestId('adopt-version-box');
    await expect(adoptBox).toContainText('无旧版快照');
    await adoptBox.getByRole('button', { name: '确认采用新版', exact: true }).click();
    await expect(adoptBox).toHaveCount(0);
    await expect(img1Row).not.toContainText('已更新');

    // External delete notes/design-brief.md -> 刷新文件 -> 缺失 -> 重新关联 (to a new replacement md file)
    await writeFile(join(project.path, 'notes', 'replacement.md'), '# Replacement Brief');
    await rm(join(project.path, 'notes', 'design-brief.md'));
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    const missingRow = filesList.locator('li').filter({ hasText: 'notes/design-brief.md' });
    await expect(missingRow).toContainText('缺失');
    await missingRow.getByRole('button', { name: '重新关联', exact: true }).click();
    const relinkBox = panel.getByTestId('relink-file-box');
    const replacementOption = await relinkBox.locator('option').filter({ hasText: 'notes/replacement.md' }).getAttribute('value');
    expect(replacementOption).toBeTruthy();
    await relinkBox.getByLabel('选择项目内文件').selectOption(replacementOption!);
    await relinkBox.getByRole('button', { name: '关联所选项目文件', exact: true }).click();
    await expect(relinkBox).toHaveCount(0);

    // Create a manual topic card so 内容 tab has multiple types & origins
    await panel.getByRole('button', { name: '收起', exact: true }).click();
    await bench.getByRole('button', { name: '主题卡 (T)', exact: true }).click();
    const canvasHost = bench.getByTestId('canvas-host');
    const box = (await canvasHost.boundingBox())!;
    await page.mouse.click(box.x + 120, box.y + 120);
    await bench.getByLabel('主题卡标题', { exact: true }).fill('Design Goal');
    await bench.getByRole('button', { name: '保存修改' }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);

    // Reopen Resources -> 内容 tab: search, type/origin/state filter, clear filter, grid/list, inline rename, details, locate
    await bench.getByRole('button', { name: /^资料/ }).click();
    await panel.getByRole('tab', { name: /^内容/ }).click();
    const contentsList = panel.getByTestId('workspace-contents-list');
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(4);

    // Filter by type 主题卡 & origin 手动创建
    await panel.getByRole('group', { name: '类型筛选' }).getByRole('button', { name: '主题卡', exact: true }).click();
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(1);
    await expect(contentsList).toContainText('Design Goal');
    await panel.getByLabel('来源筛选').selectOption('manual');
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(1);
    await panel.getByRole('button', { name: '清除筛选', exact: true }).click();
    await expect(contentsList.getByTestId('workspace-object')).toHaveCount(4);

    // Switch grid/list view
    await panel.getByRole('button', { name: '网格视图', exact: true }).click();
    await expect(contentsList).toHaveAttribute('data-view', 'grid');
    await panel.getByRole('button', { name: '列表视图', exact: true }).click();
    await expect(contentsList).toHaveAttribute('data-view', 'list');

    // Rename topic card inline via 内容 tab (uses PM-11 editText)
    const topicItem = contentsList.getByTestId('workspace-object').filter({ hasText: 'Design Goal' });
    await topicItem.getByRole('button', { name: '重命名', exact: true }).click();
    await topicItem.getByLabel('新显示名称').fill('Design Goal v2');
    await topicItem.getByRole('button', { name: '保存名称', exact: true }).click();
    await expect(contentsList).toContainText('Design Goal v2');

    // Open independent resource object details
    await contentsList.getByTestId('workspace-object').filter({ hasText: 'Design Goal v2' }).getByRole('button', { name: '详情', exact: true }).click();
    await expect(panel.getByTestId('resource-object-details')).toContainText('Design Goal v2');
    await panel.getByTestId('resource-object-details').getByRole('button', { name: '关闭详情', exact: true }).click();

    // Hide topic node on canvas -> restore via 隐藏 tab batch restore
    await panel.getByRole('button', { name: '收起', exact: true }).click();
    const topicNode = bench.getByTestId('canvas-node').filter({ hasText: 'Design Goal v2' });
    await topicNode.click();
    await page.keyboard.press('Control+h');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    await bench.getByRole('button', { name: /^资料/ }).click();
    await panel.getByRole('tab', { name: /^隐藏/ }).click();
    const hiddenList = panel.getByTestId('hidden-nodes-list');
    await expect(hiddenList).toContainText('Design Goal v2');
    await hiddenList.getByLabel('选择隐藏项 Design Goal v2').check();
    await panel.getByRole('button', { name: '批量原位恢复', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);

    // Full Object Trash -> Restore -> Trash -> Permanent Delete flow via UI
    await panel.getByRole('tab', { name: /^内容/ }).click();
    await contentsList.getByTestId('workspace-object').filter({ hasText: 'Design Goal v2' }).getByRole('button', { name: '移入回收站', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    await panel.getByRole('button', { name: /^回收站/ }).click();
    const trashList = panel.getByTestId('trash-items-list');
    await expect(trashList).toContainText('Design Goal v2');
    await trashList.getByTestId('trash-item').filter({ hasText: 'Design Goal v2' }).getByRole('button', { name: '还原', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);

    // Trash object again and permanently delete with explicit confirmation
    await panel.getByRole('tab', { name: /^内容/ }).click();
    await contentsList.getByTestId('workspace-object').filter({ hasText: 'Design Goal v2' }).getByRole('button', { name: '移入回收站', exact: true }).click();
    await panel.getByRole('button', { name: /^回收站/ }).click();
    await trashList.getByTestId('trash-item').filter({ hasText: 'Design Goal v2' }).getByRole('button', { name: '永久删除', exact: true }).click();
    await panel.getByTestId('confirm-purge-box').getByRole('button', { name: '确认永久删除', exact: true }).click();
    await expect(trashList).toContainText('项目回收站为空');

    // Full Real File Trash -> Restricted Protocol & Trash Thumb -> Conflict Restore -> Empty Trash flow via UI
    const trashImgBytes = await pngBytes('#8844aa');
    await writeFile(join(project.path, 'temp-trash.png'), trashImgBytes);
    await panel.getByRole('tab', { name: /^文件/ }).click();
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    const tempRow = filesList.locator('li').filter({ hasText: 'temp-trash.png' });
    const tempFileId = await tempRow.getAttribute('data-file-id');
    expect(tempFileId).toBeTruthy();
    await tempRow.getByRole('button', { name: '移入回收站', exact: true }).click();
    await expect(filesList).not.toContainText('temp-trash.png');

    // Ordinary file-original protocol MUST reject trashed file (403)
    expect(await page.evaluate(async u => (await fetch(u)).status, `morpho-asset://file-original/${project.id}/${tempFileId}`)).toBe(403);

    // Trash panel shows file + loads restricted trash-thumb preview
    await panel.getByRole('button', { name: /^回收站/ }).click();
    const fileTrashCard = trashList.getByTestId('trash-item').filter({ hasText: 'temp-trash.png' });
    await expect(fileTrashCard).toBeVisible();
    await expect.poll(() =>
      fileTrashCard.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)
    ).toBeGreaterThan(0);

    // Create a conflict at original path -> Restore prompts new path without overwriting!
    await writeFile(join(project.path, 'temp-trash.png'), Buffer.from('existing file content'));
    await fileTrashCard.getByRole('button', { name: '还原', exact: true }).click();
    const conflictBox = panel.getByTestId('restore-conflict-box');
    await expect(conflictBox).toBeVisible();
    await conflictBox.getByRole('button', { name: '还原到新路径', exact: true }).click();
    await expect(conflictBox).toHaveCount(0);
    expect(await readFile(join(project.path, 'temp-trash.png'), 'utf8')).toBe('existing file content');
    expect(await readFile(join(project.path, 'temp-trash (1).png'))).toEqual(trashImgBytes);

    // Trash restored file and empty trash via UI -> physically deletes .morpho/trash entry!
    await panel.getByRole('tab', { name: /^文件/ }).click();
    await filesList.locator('li').filter({ hasText: 'temp-trash (1).png' }).getByRole('button', { name: '移入回收站', exact: true }).click();
    await panel.getByRole('button', { name: /^回收站/ }).click();
    await panel.getByRole('button', { name: '清空回收站', exact: true }).click();
    await panel.getByTestId('confirm-purge-box').getByRole('button', { name: '确认永久删除', exact: true }).click();
    await expect(trashList).toContainText('项目回收站为空');
    const trashDirRemaining = await readdir(join(project.path, '.morpho', 'trash')).catch(() => []);
    expect(trashDirRemaining).toEqual([]);
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});
