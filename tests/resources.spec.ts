import { test, expect, _electron as electron } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeWorkbench, createProject } from './project-ui';

test('P12-02/05 resources watch, file tree, grouped placement and both trash lifecycles in Electron', async ({}, info) => {
  test.skip(info.project.name==='dev','Built and packaged resource acceptance');
  test.setTimeout(120_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm12-host-'));
  const packaged=info.project.name==='packaged';
  const app=await electron.launch({
    ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
    args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
    env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}
  });
  try {
    const page=await app.firstWindow(), bench=activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog},directory)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});
    },profile);
    await createProject(page,'Resources12',true);
    const root=join(profile,'Resources12');
    const panel=bench.getByTestId('resources-panel');
    await bench.getByRole('button',{name:/^资料/}).click();
    await expect(panel.getByRole('tab',{name:/^内容/})).toHaveAttribute('aria-selected','true');
    await panel.getByRole('tab',{name:/^文件/}).click();
    await panel.getByRole('button',{name:'新建文件夹',exact:true}).click();
    const create=page.getByRole('dialog',{name:'新建文件夹'});
    await create.getByLabel('名称').fill('图纸');
    await create.getByRole('button',{name:'确认新建文件夹'}).click();
    await expect(panel.getByRole('button',{name:'收起 图纸'})).toBeVisible();
    await mkdir(join(root,'空目录'));
    await writeFile(join(root,'图纸','A.md'),'# Watch A');
    await writeFile(join(root,'图纸','B.md'),'# Watch B');
    await writeFile(join(root,'loose.md'),'# Loose file');
    const list=panel.getByTestId('project-files-list');
    await expect(list).toContainText('图纸/A.md');
    await expect(list).toContainText('空目录');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);
    const row=(path:string)=>list.getByRole('listitem').filter({has:page.getByText(path,{exact:true})});
    await panel.getByRole('button',{name:'收起 图纸'}).click();
    await expect(row('图纸/A.md')).toHaveCount(0);
    await panel.getByRole('button',{name:'展开 图纸'}).click();
    await panel.getByLabel('搜索文件').fill('loose');
    await expect(row('图纸/A.md')).toHaveCount(0);
    const loose=row('loose.md');
    await loose.getByText('文件操作',{exact:true}).click();
    await loose.getByRole('button',{name:'重命名'}).click();
    const rename=page.getByRole('dialog',{name:'重命名',exact:true});
    await rename.getByLabel('名称').fill('renamed.md');
    await rename.getByRole('button',{name:'确认重命名'}).click();
    await expect(rename).toHaveCount(0);
    expect(await readFile(join(root,'renamed.md'),'utf8')).toBe('# Loose file');
    await panel.getByRole('button',{name:'清除搜索'}).click();
    await row('renamed.md').getByRole('button',{name:'问 AI'}).click();
    await expect(bench.getByTestId('ai-ref-item')).toContainText('renamed.md');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);
    await row('renamed.md').getByRole('button',{name:'读取'}).click();
    await expect(panel.getByTestId('basic-reader')).toContainText('Loose file');
    await panel.getByRole('button',{name:'关闭查看'}).click();
    await row('renamed.md').getByText('文件操作',{exact:true}).click();
    await row('renamed.md').getByRole('button',{name:'移入回收站'}).click();
    await page.getByRole('button',{name:'确认移入回收站'}).click();
    await expect(row('renamed.md')).toHaveCount(0);
    await panel.getByRole('button',{name:'回收站',exact:true}).click();
    const trash=panel.getByTestId('resource-trash');
    await expect(trash).toContainText('renamed.md');
    await trash.getByRole('button',{name:'还原'}).click();
    await page.getByRole('button',{name:'确认还原回收项'}).click();
    await expect(trash.getByRole('listitem')).toHaveCount(0);
    expect(await readFile(join(root,'renamed.md'),'utf8')).toBe('# Loose file');

    await panel.getByRole('tab',{name:/^文件/}).click();
    const canvas=bench.getByTestId('canvas-host');
    const area=await canvas.boundingBox();
    if(!area)throw new Error('Canvas is missing');
    const target={x:Math.floor(area.width*0.57),y:Math.floor(area.height*0.55)};
    await list.getByRole('listitem').filter({has:page.getByRole('button',{name:'收起 图纸'})})
      .dragTo(canvas,{targetPosition:target});
    await expect(bench.getByTestId('canvas-node')).toHaveCount(2);
    await panel.getByRole('tab',{name:/^内容/}).click();
    await panel.getByLabel('内容类型').selectOption('document');
    await panel.getByLabel('内容来源').selectOption('import');
    await panel.getByLabel('内容排序').selectOption('name');
    await panel.getByRole('button',{name:'切换网格'}).click();
    const contents=panel.getByTestId('workspace-contents-list');
    await expect(contents).toHaveClass(/m-resource-grid/);
    await expect(contents.getByTestId('workspace-object').first()).toContainText('A.md');
    await panel.getByLabel('选择 A.md',{exact:true}).check();
    await panel.getByLabel('选择 B.md',{exact:true}).check();
    await contents.getByTestId('workspace-object').first().dragTo(canvas,{targetPosition:{...target,y:target.y+90}});
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);
    await expect(contents.getByTestId('workspace-object')).toHaveCount(4);
    const item=contents.getByTestId('workspace-object').filter({hasText:'A.md'}).first();
    await item.getByText('内容操作',{exact:true}).click();
    await item.getByRole('button',{name:'移入回收站'}).click();
    await page.getByRole('button',{name:'确认移入回收站'}).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    await panel.getByRole('button',{name:'回收站',exact:true}).click();
    await expect(trash).toContainText('A.md');
    await trash.getByRole('button',{name:'还原'}).click();
    await page.getByRole('button',{name:'确认还原回收项'}).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);
    expect(await readFile(join(root,'图纸','A.md'),'utf8')).toBe('# Watch A');
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:5});
  }
});
