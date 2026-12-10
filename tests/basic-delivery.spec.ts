import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import sharp from 'sharp';
import { openPromise } from 'yauzl';
import { activeWorkbench, createProject } from './project-ui';

test('PM-21 exports real canvas and resource selections and shares an open or closed project', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses native dialog substitutes in the built and packaged host');
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), 'morpho-pm21-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + root],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(root, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  const pickFile = (path: string | null) => app.evaluate(({ dialog }, target) => {
    const show = async () => {
      Reflect.set(show, 'called', true);
      return { canceled: target === null, filePath: target ?? '' };
    };
    dialog.showSaveDialog = show;
  }, path);
  try {
    const page = await app.firstWindow(), bench = activeWorkbench(page);
    const status = page.getByRole('status');
    await expect(status).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, root);
    await createProject(page, 'Output Studio', true);
    await expect(bench).toHaveAttribute('aria-label', '项目工作台：Output Studio');
    const list = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!list.ok) throw Error(list.error.message);
    const projectPath = list.value.opened![0].path;
    const projectId = list.value.opened![0].id;
    const jpeg = await sharp({ create: { width: 711, height: 439, channels: 3, background: '#385080' } }).jpeg().toBuffer();
    await writeFile(join(projectPath, 'Reference.jpg'), jpeg);
    await writeFile(join(projectPath, 'Notes.md'), '# Source notes');

    await bench.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await bench.getByLabel('主题卡正文').fill('实际成果 **正文**');
    await bench.getByRole('button', { name: '保存修改' }).click();
    await expect(bench.getByRole('button', { name: '保存修改' })).toHaveCount(0);
    const node = bench.getByTestId('canvas-node').filter({ hasText: '实际成果' });
    await expect(node).toBeVisible();
    const updated = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectId);
    if (!updated.ok) throw Error(updated.error.message);
    await expect(node).toHaveAttribute('data-revision-id', updated.value.canvas!.nodes[0].revisionId);
    await node.click({ button: 'right' });
    const selected = bench.getByRole('dialog', { name: '导出所选成果' });
    await pickFile(null);
    await bench.getByRole('menu').getByRole('button', { name: '导出所选' }).click();
    await expect.poll(() => app.evaluate(({ dialog }) => Reflect.get(dialog.showSaveDialog, 'called'))).toBe(true);
    await expect(selected).toHaveCount(0);
    expect((await readdir(root)).some(name => name.startsWith('.morpho-export-'))).toBe(false);
    const exportedTopic = join(root, 'Actual topic.md');
    await pickFile(exportedTopic);
    await node.click({ button: 'right' });
    await bench.getByRole('menu').getByRole('button', { name: '导出所选' }).click();
    await expect(selected.getByRole('status')).toContainText('已导出');
    expect(await readFile(exportedTopic, 'utf8')).toMatch(/^# .+\n\n实际成果 \*\*正文\*\*/);
    await selected.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(node).toBeVisible();

    await bench.getByRole('button', { name: /^资料/ }).click();
    const resources = bench.getByTestId('resources-panel');
    await resources.getByRole('tab', { name: /^文件/ }).click();
    await resources.getByRole('button', { name: '刷新文件' }).click();
    await resources.getByRole('checkbox', { name: '选择 Reference.jpg' }).check();
    await resources.getByRole('checkbox', { name: '选择 Notes.md' }).check();
    const zipPath = join(root, 'Selection.zip');
    await pickFile(zipPath);
    await resources.getByRole('button', { name: '导出所选', exact: true }).click();
    await selected.getByLabel('输出格式').selectOption('zip');
    await selected.getByRole('button', { name: '选择位置并导出' }).click();
    await expect(selected.getByRole('status')).toContainText('已导出');
    const zip = await openPromise(zipPath, { lazyEntries: true, autoClose: false });
    try {
      const files = new Map<string, Buffer>();
      for await (const item of zip.eachEntry()) files.set(item.fileName, await buffer(await zip.openReadStreamPromise(item)));
      expect(files).toEqual(new Map([['Reference.jpg', jpeg], ['Notes.md', Buffer.from('# Source notes')]]));
    } finally { zip.close(); }
    await selected.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(resources.getByRole('checkbox', { name: '选择 Reference.jpg' })).toBeChecked();
    await expect(resources.getByRole('checkbox', { name: '选择 Notes.md' })).toBeChecked();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    await bench.getByRole('button', { name: '项目设置', exact: true }).click();
    await bench.getByTestId('project-settings-panel').getByRole('button', { name: '打包导出' }).click();
    const share = page.getByRole('dialog', { name: '打包导出' });
    await expect(share.getByRole('checkbox', { name: '项目记忆' })).not.toBeChecked();
    await expect(share.getByRole('checkbox', { name: '对话整理' })).not.toBeChecked();
    await share.getByRole('button', { name: '选择位置并导出' }).click();
    await expect(share.getByRole('status')).toContainText('已导出');
    const [directory] = (await readdir(root)).filter(name => name.startsWith('Output Studio - 分享包 - '));
    expect(await readFile(join(root, directory, '原始资料', 'Reference.jpg'))).toEqual(jpeg);
    await share.getByRole('button', { name: '关闭', exact: true }).click();

    await bench.getByRole('button', { name: '关闭项目', exact: true }).click();
    const home = page.getByTestId('home-view');
    await home.getByRole('button', { name: 'Output Studio', exact: true }).click({ button: 'right' });
    await page.getByRole('menu', { name: '项目操作' }).getByRole('menuitem', { name: '打包导出' }).click();
    await share.getByLabel('原始资料').selectOption('selected');
    await share.getByRole('checkbox', { name: 'Reference.jpg' }).check();
    await share.getByRole('button', { name: '选择位置并导出' }).click();
    await expect(share.getByRole('status')).toContainText('已导出');
    const listAfter = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    expect(listAfter).toMatchObject({ ok: true, value: { opened: [] } });
    const shares = (await readdir(root)).filter(name => name.startsWith('Output Studio - 分享包 - '));
    expect(shares).toHaveLength(2);
    expect(await readdir(join(root, shares.find(name => name !== directory)!, '原始资料'))).toEqual(['Reference.jpg']);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
