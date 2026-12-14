import { test, expect, _electron as electron } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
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
    await rm(join(root,'renamed.md'));
    await expect(row('renamed.md')).toContainText('缺失');
    await app.evaluate(({dialog})=>{
      dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});
    });
    await row('renamed.md').getByRole('button',{name:'重新关联'}).click();
    const relink=page.getByRole('dialog',{name:'重新关联'});
    await relink.getByRole('button',{name:'选择外部文件并导入'}).click();
    await expect(relink).toBeVisible();
    await relink.getByRole('button',{name:'取消',exact:true}).click();
    await expect(row('renamed.md')).toContainText('缺失');
    await row('renamed.md').getByRole('button',{name:'移出记录'}).click();
    await page.getByRole('button',{name:'确认移出缺失记录'}).click();
    await expect(row('renamed.md')).toHaveCount(0);
    await writeFile(join(root,'renamed.md'),'# Loose file');
    await row('renamed.md').getByRole('button',{name:'问 AI'}).click();
    await expect(bench.getByTestId('ai-ref-item')).toContainText('renamed.md');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);
    const chat=bench.getByTestId('ask-ai-panel');
    await chat.getByRole('button',{name:'收起',exact:true}).click();
    await expect(chat).toBeHidden();
    await row('renamed.md').getByRole('button',{name:'读取'}).click();
    await expect(bench.getByTestId('document-reader')).toContainText('Loose file');
    await bench.getByTestId('document-reader').getByRole('button',{name:'关闭查看'}).click();
    await row('renamed.md').getByText('文件操作',{exact:true}).click();
    await row('renamed.md').getByRole('button',{name:'移入回收站'}).click();
    await page.getByRole('button',{name:'确认移入回收站'}).click();
    await expect(row('renamed.md')).toHaveCount(0);
    await bench.getByRole('button',{name:'项目设置',exact:true}).click();
    await bench.getByTestId('project-settings-panel').getByRole('button',{name:'回收站',exact:true}).click();
    const trash=panel.getByTestId('resource-trash');
    await expect(trash).toContainText('renamed.md');
    await panel.getByRole('button',{name:'收起',exact:true}).first().click();
    await bench.getByRole('button',{name:/^资料/}).click();
    await expect(trash).toContainText('renamed.md');
    await trash.getByRole('button',{name:'还原'}).click();
    await page.getByRole('button',{name:'确认还原回收项'}).click();
    await expect(trash.getByRole('listitem')).toHaveCount(0);
    await expect(row('renamed.md')).toBeFocused();
    expect(await readFile(join(root,'renamed.md'),'utf8')).toBe('# Loose file');

    await panel.getByRole('tab',{name:/^文件/}).click();
    const from=row('renamed.md').getByText('renamed.md',{exact:true});
    const to=list.getByRole('button',{name:'收起 空目录'});
    await from.scrollIntoViewIfNeeded();
    const start=await from.boundingBox();
    if(!start)throw new Error('Source file row is not visible');
    await page.mouse.move(start.x+start.width/2,start.y+start.height/2);
    await page.mouse.down();
    await page.mouse.move(start.x+start.width/2+12,start.y+start.height/2,{steps:4});
    await to.scrollIntoViewIfNeeded();
    const end=await to.boundingBox();
    if(!end)throw new Error('Target folder row is not visible');
    await page.mouse.move(end.x+end.width/2,end.y+end.height/2,{steps:6});
    await page.mouse.up();
    await expect(row('空目录/renamed.md')).toBeVisible();
    await row('空目录/renamed.md').getByText('文件操作',{exact:true}).click();
    await row('空目录/renamed.md').getByRole('button',{name:'移入回收站'}).click();
    await page.getByRole('button',{name:'确认移入回收站'}).click();
    await panel.getByRole('button',{name:'回收站',exact:true}).click();
    await trash.getByRole('button',{name:'永久删除'}).click();
    await page.getByRole('button',{name:'确认永久删除'}).click();
    await expect(trash.getByRole('listitem')).toHaveCount(0);
    await expect(readFile(join(root,'空目录','renamed.md'))).rejects.toMatchObject({code:'ENOENT'});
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
    await panel.getByRole('button',{name:'问 AI (2)',exact:true}).click();
    const refs=chat.getByTestId('ai-ref-item');
    await expect(refs.filter({hasText:/A\.md|B\.md/})).toHaveCount(2);
    expect(await chat.evaluate(el=>['axis','folder'].map(type=>{
      const dataTransfer=new DataTransfer();
      dataTransfer.setData('application/x-morpho-'+type,'ignored');
      return el.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer}));
    }))).toEqual([true,true]);
    await chat.getByRole('button',{name:'收起',exact:true}).click();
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
    await panel.getByRole('tab',{name:/^内容/}).click();
    const copy=contents.getByTestId('workspace-object').filter({hasText:'B.md'}).first();
    await copy.getByText('内容操作',{exact:true}).click();
    await copy.getByRole('button',{name:'移入回收站'}).click();
    await page.getByRole('button',{name:'确认移入回收站'}).click();
    await panel.getByRole('button',{name:'回收站',exact:true}).click();
    await trash.getByRole('button',{name:'永久删除'}).click();
    await page.getByRole('button',{name:'确认永久删除'}).click();
    await expect(trash.getByRole('listitem')).toHaveCount(0);
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    expect(await readFile(join(root,'图纸','B.md'),'utf8')).toBe('# Watch B');

    const png=await sharp({create:{width:48,height:36,channels:3,background:'teal'}}).png().toBuffer();
    await app.evaluate(async({clipboard,ClipboardItem},bytes)=>{
      await clipboard.write([new ClipboardItem({'image/png':new Blob([new Uint8Array(bytes)],{type:'image/png'})})]);
    },Array.from(png));
    const pane=bench.locator('.react-flow__pane');
    await pane.click({position:{x:(await pane.boundingBox())!.width-56,y:32}});
    await page.keyboard.press('Control+v');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(4);
    await expect.poll(()=>bench.getByRole('img',{name:'pasted-image.png'}).evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(48);
    const clipboardFile=await readFile(join(root,'sources','pasted-image.png'));
    expect(await sharp(clipboardFile).removeAlpha().raw().toBuffer()).toEqual(await sharp(png).raw().toBuffer());
    await panel.getByRole('tab',{name:/^文件/}).click();
    const pasted=row('sources/pasted-image.png');
    await pasted.getByText('文件操作',{exact:true}).click();
    await pasted.getByRole('button',{name:'重命名'}).click();
    await rename.getByLabel('名称').fill('材质色板.png');
    await rename.getByRole('button',{name:'确认重命名'}).click();
    await expect(row('sources/材质色板.png')).toBeVisible();
    expect(await readFile(join(root,'sources','材质色板.png'))).toEqual(clipboardFile);
    await panel.getByLabel('选择 图纸/A.md',{exact:true}).check();
    await panel.getByLabel('选择 图纸/B.md',{exact:true}).check();
    await panel.getByRole('button',{name:'问 AI (2)',exact:true}).click();
    await expect(refs.filter({hasText:/A\.md|B\.md/})).toHaveCount(4);
    await chat.getByRole('button',{name:'收起',exact:true}).click();
    await panel.getByRole('tab',{name:/^内容/}).click();
    const clear=panel.getByRole('button',{name:'取消选择',exact:true});
    if(await clear.isVisible())await clear.click();
    const rows=contents.getByTestId('workspace-object');
    await expect(rows).toHaveCount(3);
    const [stale,valid,untouched]=await rows.evaluateAll(items=>items.map(item=>item.dataset.objectId!));
    for(const id of [stale,valid])await contents.locator('[data-object-id="'+id+'"]').getByRole('checkbox').check();
    await panel.getByRole('button',{name:'回收所选',exact:true}).click();
    const confirmation=page.getByRole('dialog',{name:'移入回收站',exact:true});
    await expect(confirmation).toContainText('2 项内容');
    const projectId=(await bench.getAttribute('data-project-id'))!;
    expect(await page.evaluate(async({projectId,stale})=>{
      const result=await window.morpho.project({type:'canvas',projectId});
      if(!result.ok)throw new Error(result.error.message);
      const item=result.value.canvas!.contents.find(item=>item.objectId===stale)!;
      return window.morpho.project({type:'command',projectId,command:{type:'batch',actions:[{
        type:'editText',objectId:stale,revisionId:crypto.randomUUID(),title:'Updated elsewhere',expectedRowVersion:item.rowVersion
      }]}});
    },{projectId,stale})).toMatchObject({ok:true});
    await confirmation.getByRole('button',{name:'确认移入回收站'}).click();
    await expect(contents.locator('[data-object-id="'+valid+'"]')).toHaveCount(0);
    await expect(contents.locator('[data-object-id="'+stale+'"]').getByRole('checkbox')).toBeChecked();
    await expect(contents.locator('[data-object-id="'+untouched+'"]')).toBeVisible();
    await panel.getByRole('button',{name:'回收站',exact:true}).click();
    await expect(trash.locator('[data-resource-id="'+valid+'"]')).toBeVisible();
    await expect(trash.getByRole('listitem')).toHaveCount(1);
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:5});
  }
});

test('P12-03 adopted media stays on its revision after a second external edit and source removal',async ({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged resource acceptance');
  test.setTimeout(120_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm12-versions-'));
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
    await createProject(page,'Versions12',true);
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Versions12');
    const root=join(profile,'Versions12'), image=join(root,'version.png'), markdown=join(root,'notes.md');
    async function png(width:number) {
      await writeFile(image,await sharp({create:{width,height:20,channels:3,background:'#344d7b'}}).png().toBuffer());
    }
    await png(19);
    await writeFile(markdown,'# notes one');
    const panel=bench.getByTestId('resources-panel');
    const viewer=bench.getByTestId('image-viewer');
    const documentReader=bench.getByTestId('document-reader');
    const files=panel.getByRole('tab',{name:/^文件/}), contents=panel.getByRole('tab',{name:/^内容/});
    const file=(name:string)=>panel.getByTestId('project-files-list').getByRole('listitem').filter({has:page.getByText(name,{exact:true})});
    const item=(name:string)=>panel.getByTestId('workspace-object').filter({has:page.getByText(name,{exact:true})});
    const node=(id:string)=>bench.locator(`[data-testid="canvas-node"][data-object-id="${id}"]`);
    const width=(where:ReturnType<typeof page.locator>,value:number)=>expect.poll(()=>where.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(value);
    async function renameItem(from:string,to:string) {
      await item(from).getByText('内容操作',{exact:true}).click();
      await item(from).getByRole('button',{name:'重命名'}).click();
      const dialog=page.getByRole('dialog',{name:'重命名内容'});
      await dialog.getByLabel('名称').fill(to);
      await dialog.getByRole('button',{name:'确认重命名内容'}).click();
      await expect(item(to)).toBeVisible();
    }
    async function adopt(name:string,title:string) {
      await file(name).getByRole('button',{name:'采用新版'}).click();
      const dialog=page.getByRole('dialog',{name:'采用新版'});
      const select=dialog.getByLabel('采用新版的内容');
      await expect(select.locator('option').filter({hasText:title})).toHaveCount(1);
      await select.selectOption({label:title});
      await dialog.getByRole('button',{name:'确认采用新版'}).click();
      await expect(dialog).toHaveCount(0);
    }

    await bench.getByRole('button',{name:/^资料/}).click();
    await files.click();
    await file('version.png').getByRole('button',{name:'放上画布'}).click();
    await file('notes.md').getByRole('button',{name:'放上画布'}).click();
    await contents.click();
    await item('version.png').getByRole('button',{name:'独立复制'}).click();
    await expect(item('version.png')).toHaveCount(2);
    const duplicate=item('version.png').filter({hasText:'从未摆放'});
    await duplicate.getByText('内容操作',{exact:true}).click();
    await duplicate.getByRole('button',{name:'重命名'}).click();
    const rename=page.getByRole('dialog',{name:'重命名内容'});
    await rename.getByLabel('名称').fill('独立图');
    await rename.getByRole('button',{name:'确认重命名内容'}).click();
    await expect(item('独立图')).toBeVisible();
    await renameItem('version.png','采用图');
    const imageObject=(await item('采用图').getAttribute('data-object-id'))!;
    const docObject=(await item('notes.md').getAttribute('data-object-id'))!;
    await width(node(imageObject).locator('img'),19);
    await panel.getByRole('button',{name:'切换网格'}).click();
    await files.click();
    await png(31);
    await writeFile(markdown,'# notes two');
    await adopt('version.png','采用图');
    await expect(panel.getByRole('status').filter({hasText:'还有 1 个绑定内容待采用'})).toBeVisible();
    await file('version.png').getByRole('button',{name:'采用新版'}).click();
    const versions=page.getByRole('dialog',{name:'采用新版'});
    await expect(versions.getByRole('listitem').filter({hasText:'采用图'})).toContainText('已采用当前版本');
    await expect(versions.getByRole('listitem').filter({hasText:'独立图'})).toContainText('跟随原文件 · 待采用');
    await expect(versions.getByRole('button',{name:'查看保留版本'})).toHaveCount(0);
    await versions.getByRole('button',{name:'关闭',exact:true}).click();
    await adopt('version.png','独立图');
    await expect(panel.getByRole('status').filter({hasText:'全部绑定内容已采用当前版本'})).toBeVisible();
    await expect(file('version.png').getByRole('button',{name:'版本状态'})).toBeVisible();
    await adopt('notes.md','notes.md');

    await png(57);
    await writeFile(markdown,'# notes three, still on disk');
    await expect(file('version.png').getByRole('button',{name:'采用新版'})).toBeVisible();
    await file('version.png').getByRole('button',{name:'采用新版'}).click();
    await versions.getByRole('listitem').filter({hasText:'采用图'}).getByRole('button',{name:'查看保留版本'}).click();
    await width(viewer.locator('img'),31);
    await viewer.getByRole('button',{name:'关闭查看'}).click();
    await file('version.png').getByRole('button',{name:'读取'}).click();
    await width(viewer.locator('img'),57);
    await viewer.getByRole('button',{name:'关闭查看'}).click();
    await file('version.png').getByRole('button',{name:'放上画布'}).click();
    await contents.click();
    await expect(item('version.png').locator('img')).toHaveAttribute('src',/^morpho-asset:\/\/file-thumb\/.*\?v=\d+$/);
    await width(item('version.png').locator('img'),57);
    await width(item('采用图').locator('img'),31);
    await width(item('独立图').locator('img'),31);
    await width(node(imageObject).locator('img'),31);
    await item('采用图').getByRole('button',{name:'独立复制'}).click();
    await expect(item('采用图')).toHaveCount(2);
    await width(item('采用图').filter({hasText:'从未摆放'}).locator('img'),31);
    await item('notes.md').getByRole('button',{name:'阅读'}).click();
    await expect(documentReader).toContainText('notes two');
    await documentReader.getByRole('button',{name:'关闭查看'}).click();

    await rm(image);
    await rm(markdown);
    await files.click();
    await expect(file('version.png')).toContainText('缺失');
    await expect(file('notes.md')).toContainText('缺失');
    await width(node(imageObject).locator('img'),31);
    await node(docObject).getByRole('button',{name:'查看文档'}).press('Enter');
    await expect(documentReader).toContainText('notes two');
    await documentReader.getByRole('button',{name:'关闭查看'}).click();
    await contents.click();
    await width(item('采用图').filter({hasText:'从未摆放'}).locator('img'),31);
    await item('独立图').getByRole('button',{name:'预览'}).click();
    await width(viewer.locator('img'),31);
    await viewer.getByRole('button',{name:'关闭查看'}).click();
    await item('独立图').getByRole('button',{name:'问 AI'}).click();
    await expect(bench.getByTestId('ai-ref-item')).toContainText('独立图');
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:5});
  }
});
