import { test, expect, _electron as electron } from '@playwright/test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeWorkbench, createProject } from './project-ui';
import { readBackupArchive } from '../src/backend/projects/backup-archive';

test('P22-07 backs up, restores and copies real projects from the desktop', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Substitutes the native dialogs in the built and packaged host');
  test.setTimeout(90_000);
  const root = await mkdtemp(join(tmpdir(), 'morpho-pm22-desktop-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + join(root, 'electron')],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(root, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  const openPicker = (target: string | null) => app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: !path, filePaths: path ? [path] : [] });
  }, target);
  const savePicker = (target: string | null) => app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: !path, filePath: path ?? '' });
  }, target);
  try {
    const page = await app.firstWindow(), bench = activeWorkbench(page), home = page.getByTestId('home-view');
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await openPicker(root);
    await createProject(page, 'Backup Studio', true);
    await expect(bench).toHaveAttribute('aria-label', '项目工作台：Backup Studio');
    const source=await page.evaluate(async () => {
      const result=await window.morpho.project({type:'list'});
      if (!result.ok) throw Error(result.error.message);
      const source = result.value.opened?.find(project => project.name === 'Backup Studio');
      if (!source) throw Error('Backup Studio was not present in the opened project list');
      return source;
    });
    await writeFile(join(source.path, 'Notes.md'), '# Backup notes');
    await bench.getByRole('button', { name:'新建主题卡', exact:true }).click();
    await bench.getByLabel('主题卡正文').fill('保持原项目内容');
    await bench.getByRole('button', { name:'保存修改' }).click();
    await expect(bench.getByTestId('canvas-node').filter({ hasText:'保持原项目内容' })).toBeVisible();
    await bench.getByRole('button', { name:'项目设置', exact:true }).click();
    const settings=bench.getByTestId('project-settings-panel');
    const backup=page.getByRole('dialog', { name:'项目备份', exact:true });
    await settings.getByRole('button', { name:'项目备份', exact:true }).click();
    await expect(backup.getByRole('checkbox', { name:'包含完整对话' })).toBeChecked();
    await savePicker(null);
    await backup.getByRole('button',{name:'选择位置并备份'}).click();
    await expect(backup).toHaveCount(0);
    expect((await readdir(root)).some(p=>p.endsWith('.zip')||p.startsWith('.morpho-backup-'))).toBe(false);
    const zip=join(root,'Studio.zip');
    await savePicker(zip);
    await settings.getByRole('button', { name:'项目备份', exact:true }).click();
    await backup.getByRole('checkbox',{name:'包含完整对话'}).uncheck();
    await backup.getByRole('button',{name:'选择位置并备份'}).click();
    await expect(backup.getByRole('status')).toContainText('已保存项目备份');
    const manifest=await readBackupArchive(zip);
    expect(manifest).toMatchObject({projectId:source.id,includesChat:false});
    expect(manifest.files.some(p=>p.path==='Notes.md')).toBe(true);
    await backup.getByRole('button',{name:'关闭',exact:true}).click();
    await settings.getByRole('button', {name:'复制项目',exact:true}).click();
    const copy=page.getByRole('dialog',{name:'复制项目'});
    await expect(copy.getByRole('textbox',{name:'项目名称'})).toHaveValue('Backup Studio 副本');
    await copy.getByRole('textbox',{name:'项目名称'}).fill('Backup Studio');
    await copy.getByRole('button',{name:'复制项目',exact:true}).click();
    await expect(copy.getByRole('alert')).toContainText('已有同名');
    await copy.getByRole('textbox',{name:'项目名称'}).fill('Independent copy');
    await copy.getByRole('button',{name:'复制项目',exact:true}).click();
    await expect(copy.getByRole('status')).toContainText('独立副本');
    await copy.getByRole('button',{name:'关闭',exact:true}).click();
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Independent copy');
    await expect(bench.getByTestId('canvas-node').filter({hasText:'保持原项目内容'})).toBeVisible();
    expect(await readFile(join(root,'Independent copy','Notes.md'),'utf8')).toBe('# Backup notes');

    await bench.getByRole('button',{name:'关闭项目',exact:true}).click();
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Backup Studio');
    await bench.getByRole('button',{name:'关闭项目',exact:true}).click();
    await expect(home).toBeVisible();
    const closedZip=join(root,'Closed.zip');
    await savePicker(closedZip);
    await home.getByRole('button',{name:'Backup Studio',exact:true}).click({button:'right'});
    await page.getByRole('menuitem',{name:'项目备份',exact:true}).click();
    await backup.getByRole('button',{name:'选择位置并备份'}).click();
    await expect(backup.getByRole('status')).toContainText('已保存项目备份');
    await backup.getByRole('button',{name:'关闭',exact:true}).click();
    expect((await readBackupArchive(closedZip)).includesChat).toBe(true);
    await home.getByRole('button',{name:'导入',exact:true}).click();
    await home.getByRole('button',{name:'项目备份',exact:true}).click();
    const restore=page.getByRole('dialog',{name:'恢复项目备份'});
    await openPicker(null);
    await restore.getByRole('button',{name:'选择备份 ZIP'}).click();
    await expect(restore.getByRole('textbox',{name:'项目名称'})).toHaveCount(0);
    await openPicker(zip);
    await restore.getByRole('button',{name:'选择备份 ZIP'}).click();
    await expect(restore).toContainText('完整对话未包含');
    await restore.getByRole('textbox',{name:'项目名称'}).fill('Restored Studio');
    await restore.getByRole('button',{name:'恢复项目',exact:true}).click();
    await expect(restore.getByRole('status')).toContainText('已恢复项目');
    await restore.getByRole('button',{name:'关闭',exact:true}).click();
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Restored Studio');
    const result=await page.evaluate(()=>window.morpho.project({type:'list'}));
    if (!result.ok) throw Error(result.error.message);
    const records=result.value.catalog!.filter(p=>['Backup Studio','Independent copy','Restored Studio'].includes(p.name));
    expect(new Set(records.map(p=>p.id)).size).toBe(3);
    expect(result.value.opened!.map(p=>p.name)).toEqual(['Restored Studio']);
    expect(await readFile(join(root,'Restored Studio','Notes.md'),'utf8')).toBe('# Backup notes');
  } finally {
    await app.close();
    await rm(root,{recursive:true,force:true});
  }
});
