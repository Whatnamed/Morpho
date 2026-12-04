import { _electron as electron, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeWorkbench, createProject } from './project-ui';
import { pdfFixture } from './material-fixtures';
import { officeZip, slideParts, wordParts } from './office-fixtures';

test('P14 real host project search, versioned document hits and return to the working location',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged cover the complete search chain.');
  test.setTimeout(150_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm14-host-')),packaged=info.project.name==='packaged';
  const app=await electron.launch({...(packaged?{executablePath:join(process.cwd(),'dist/win-unpacked/Morpho.exe')}:{}),
    args:[...(packaged?[]:['.']),`--user-data-dir=${profile}`],
    env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}});
  try {
    const page=await app.firstWindow(), bench=activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});},profile);
    await createProject(page,'Search14',true);
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Search14');
    const opened=await page.evaluate(()=>window.morpho.project({type:'list'}));
    if(!opened.ok||!opened.value.opened?.length)throw new Error('Search project is unavailable');
    const {path:root,id:projectId}=opened.value.opened[0];
    const long='a'.repeat(4200)+' 后部磁吸壳确认';
    await Promise.all([writeFile(join(root,'Product design.pdf'),await pdfFixture(true)),
      writeFile(join(root,'规格 100%_V2.md'),`# 中文规格\n\n${long}`),writeFile(join(root,'Report.docx'),officeZip(wordParts())),
      writeFile(join(root,'Slides.pptx'),officeZip(slideParts())),writeFile(join(root,'Unparsed.txt'),'普通文本名称检索')]);
    const first=randomUUID(), other=randomUUID(), hidden=randomUUID(), section=randomUUID(), firstPlace=randomUUID(), hiddenPlace=randomUUID();
    const seed=await page.evaluate(async ({projectId,ids})=>{
      const {first,other,hidden,section,firstPlace,hiddenPlace}=ids;
      const geometry={x:90,y:100,width:280,height:180,order:1};
      const cards=[{id:first,title:'工业磁吸主题'},{id:other,title:'工业磁吸主题'},{id:hidden,title:'隐藏用例'}];
      const work=await window.morpho.project({type:'command',projectId,command:{type:'batch',actions:[
        ...cards.map(({id,title})=>({type:'create' as const,kind:'topic' as const,objectId:id,revisionId:crypto.randomUUID(),
          content:{version:1 as const,title,text:'示例磁吸加湿器 10cm'},assets:[],inputs:[]})),
        {type:'group',groupId:section,kind:'section',title:'概念分区',geometry:{...geometry,width:800,height:440}},
        {type:'place',objectId:first,instanceId:firstPlace,geometry},
        {type:'place',objectId:first,instanceId:crypto.randomUUID(),geometry:{...geometry,x:410}},
        {type:'place',objectId:hidden,instanceId:hiddenPlace,geometry:{...geometry,y:300}},
        {type:'organize',instanceId:hiddenPlace,expectedRowVersion:1,hidden:true}]}});
      const memory=await window.morpho.memory({type:'save',projectId,expectedVersion:0,content:'记录\n\n'+('旧阶段\n'.repeat(45))+'顺滑记忆定位'});
      return {work,memory};
    },{projectId,ids:{first,other,hidden,section,firstPlace,hiddenPlace}});
    expect(seed.work.ok).toBe(true);expect(seed.memory.ok).toBe(true);

    const dialog=page.getByRole('dialog',{name:'项目搜索'}), input=dialog.getByRole('combobox',{name:'搜索项目'});
    const hits=dialog.getByRole('listbox',{name:'搜索结果'});
    const option=(text:string)=>hits.getByRole('option').filter({hasText:text}).first();
    const reader=bench.getByTestId('document-reader'), node=bench.getByTestId('canvas-node');
    await bench.getByRole('button',{name:/^问 AI/}).click();
    const draft=bench.getByRole('textbox',{name:'问 AI 输入'});
    await draft.fill('已有 AI 草稿');
    await draft.press('Control+k');
    await expect(input).toBeFocused();
    await input.fill('工业磁吸主题');
    await expect(hits.getByRole('option')).toHaveCount(2);
    await input.press('ArrowDown');
    await expect(hits.getByRole('option').nth(1)).toHaveAttribute('aria-selected','true');
    await input.dispatchEvent('compositionstart',{data:'工'});
    await input.dispatchEvent('keydown',{key:'Enter',isComposing:true});
    await expect(dialog).toBeVisible();
    await input.dispatchEvent('compositionend',{data:'工'});
    await input.press('Control+a');await input.press('Backspace');await input.press('Escape');
    await expect(draft).toBeFocused();await expect(draft).toHaveValue('已有 AI 草稿');

    await bench.getByRole('button',{name:'搜索',exact:true}).click();
    await input.fill('Second distinct');
    await expect(option('第 2 页')).toBeVisible();
    await input.press('Enter');
    await expect(reader.locator('[data-reader-unit="2"] mark[data-reader-hit="active"]')).toContainText('Second distinct');
    await reader.getByRole('button',{name:'全屏',exact:true}).click();
    await reader.press('Control+k');
    await input.fill('后部磁吸壳确认');
    await expect(option('第 2 段')).toBeVisible();
    await input.press('Enter');
    await expect(reader.locator('[data-reader-unit="2"] mark[data-reader-hit="active"]')).toContainText('后部磁吸壳确认');
    await reader.press('Alt+ArrowLeft');
    await expect(reader).toHaveClass(/is-full/);
    await expect(reader.getByRole('spinbutton',{name:'页码'})).toHaveValue('2');
    await reader.press('Control+f');
    await expect(reader.getByRole('textbox',{name:'文内搜索'})).toBeFocused();
    await reader.getByRole('button',{name:'关闭查看'}).click();

    for(const [text,label] of [['Cell in table','第 3 段'],['First in relationship order','第 1 幻灯片']]) {
      await page.keyboard.press('Control+k');await input.fill(text);
      await dialog.getByRole('button',{name:'资源',exact:true}).click();
      await expect(option(label)).toBeVisible();await input.press('Enter');
      await expect(reader.locator('mark[data-reader-hit="active"]')).toContainText(text);
      await reader.getByRole('button',{name:'关闭查看'}).click();
    }
    await page.keyboard.press('Control+k');await input.fill('顺滑记忆定位');
    await expect(option('项目记忆')).toBeVisible();await input.press('Enter');
    await expect(bench.getByTestId('memory-content').locator('mark')).toHaveText('顺滑记忆定位');
    await bench.locator('button[title="Alt+←"]').click();
    await expect(bench.getByTestId('memory-panel')).toHaveCount(0);
    await expect(draft).toHaveValue('已有 AI 草稿');

    await page.keyboard.press('Control+k');await input.fill('概念分区');
    await expect(option('概念分区')).toBeVisible();await input.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(bench.getByText('概念分区',{exact:true}).first()).toBeVisible();
    await page.keyboard.press('Control+k');await input.fill('隐藏用例');
    await expect(option('已隐藏')).toBeVisible();
    await expect(node.filter({hasText:'隐藏用例'})).toHaveCount(0);
    await option('已隐藏').getByRole('button',{name:'恢复并定位'}).click();
    await expect(dialog).toBeHidden();
    await expect(node.filter({hasText:'隐藏用例'})).toBeVisible();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(node.filter({hasText:'隐藏用例'})).toBeVisible();

    await page.keyboard.press('Control+k');await input.fill('Unparsed');
    await expect(option('Unparsed.txt')).toBeVisible();await input.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(bench.locator('[data-resource-id]').filter({hasText:'Unparsed.txt'})).toBeFocused();
    await page.keyboard.press('Control+k');await dialog.getByRole('button',{name:'命令',exact:true}).click();
    await expect(hits.getByRole('option')).toHaveCount(4);
    await input.fill('绘制分区');await input.press('Enter');
    await expect(bench.getByTestId('canvas-toolbar').getByRole('button',{name:'分区 (S)'})).toHaveAttribute('aria-pressed','true');

    await page.getByRole('button',{name:'主页',exact:true}).first().click();
    await createProject(page,'Other14',true);
    await expect(bench).toHaveAttribute('aria-label','项目工作台：Other14');
    await page.keyboard.press('Control+k');await input.fill('工业磁吸主题');
    await expect(dialog.getByText('未找到匹配结果。')).toBeVisible();
    await expect(hits.getByRole('option')).toHaveCount(0);
    await input.press('Escape');
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:150});
  }
});
