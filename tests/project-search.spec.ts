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
    await expect(hits.getByRole('option')).toHaveCount(11);
    await input.fill('matrix');await input.press('Enter');
    await expect(bench.getByRole('button',{name:'矩阵',exact:true})).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(bench.getByRole('button',{name:'主画布',exact:true})).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('Control+k');await dialog.getByRole('button',{name:'命令',exact:true}).click();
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

test('P14 search excerpts preserve the real file binding of adopted and historical documents',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged cover the complete search chain.');
  test.setTimeout(100_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm14-excerpt-')),packaged=info.project.name==='packaged';
  const app=await electron.launch({...(packaged?{executablePath:join(process.cwd(),'dist/win-unpacked/Morpho.exe')}:{}),
    args:[...(packaged?[]:['.']),`--user-data-dir=${profile}`],
    env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}});
  try {
    const page=await app.firstWindow(), bench=activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});},profile);
    await createProject(page,'SearchExcerpts14',true);
    await expect(bench).toHaveAttribute('aria-label','项目工作台：SearchExcerpts14');
    const opened=await page.evaluate(()=>window.morpho.project({type:'list'}));
    if(!opened.ok||!opened.value.opened?.length)throw new Error('Search project is unavailable');
    const {path:root,id:projectId}=opened.value.opened[0], objectId=randomUUID(), unbound=randomUUID();
    const history='历史快照专有片段', adopted='采用新版专有片段', live='磁盘现版专有片段', independent='独立文档专有片段';
    await writeFile(join(root,'Bound.md'),history);await writeFile(join(root,'Independent.md'),independent);
    const fileId=await page.evaluate(async ({projectId,objectId,unbound})=>{
      const files=await window.morpho.asset({type:'scan',projectId});
      if(!files.ok)throw new Error(files.error);
      const bound=files.value.files!.find(f=>f.name==='Bound.md')!, separate=files.value.files!.find(f=>f.name==='Independent.md')!;
      const stored=await window.morpho.asset({type:'persist',projectId,source:{kind:'file',id:separate.id},reason:'derived-source'});
      if(!stored.ok)throw new Error(stored.error);
      const fixedRevisionId=crypto.randomUUID(), geometry={x:60,y:100,width:260,height:150,order:1};
      const result=await window.morpho.project({type:'command',projectId,command:{type:'batch',actions:[
        {type:'create',kind:'document',objectId,revisionId:crypto.randomUUID(),content:{version:1,title:'有文件来源',text:''},
          assets:[],inputs:[],files:[{fileId:bound.id,role:'source'}]},
        {type:'place',objectId,instanceId:crypto.randomUUID(),geometry},
        {type:'create',kind:'document',objectId:unbound,revisionId:fixedRevisionId,content:{version:1,title:'独立快照',text:''},
          assets:[{assetId:stored.value.asset!.id,role:'source'}],inputs:[]},
        {type:'place',objectId:unbound,instanceId:crypto.randomUUID(),fixedRevisionId,geometry:{...geometry,x:360,order:2}}
      ]}});
      if(!result.ok)throw new Error(result.error.message);
      return bound.id;
    },{projectId,objectId,unbound});
    const adopt=()=>page.evaluate(async ({projectId,fileId,objectId})=>{
      const scan=await window.morpho.asset({type:'scan',projectId});if(!scan.ok)throw new Error(scan.error);
      const version=await window.morpho.asset({type:'fileVersion',projectId,fileId});
      if(!version.ok)throw new Error(version.error);
      const binding=version.value.fileVersion!.bindings.find(b=>b.objectId===objectId)!;
      const result=await window.morpho.asset({type:'adopt',projectId,fileId,objectId,expectedRowVersion:binding.rowVersion,
        sha256:version.value.fileVersion!.current!.sha256});
      if(!result.ok)throw new Error(result.error);
      const canvas=await window.morpho.project({type:'canvas',projectId});
      if(!canvas.ok)throw new Error(canvas.error.message);
      return canvas.value.canvas!.contents.find(c=>c.objectId===objectId)!.headRevisionId;
    },{projectId,fileId,objectId});
    const historicalId=await adopt();
    const pin=(fixedRevisionId:string,order:number)=>page.evaluate(({projectId,objectId,fixedRevisionId,order})=>window.morpho.project({
      type:'command',projectId,command:{type:'batch',actions:[{type:'place',objectId,instanceId:crypto.randomUUID(),fixedRevisionId,
        geometry:{x:650,y:100*order,width:260,height:150,order}}]}}),{projectId,objectId,fixedRevisionId,order});
    expect((await pin(historicalId,3)).ok).toBe(true);
    await writeFile(join(root,'Bound.md'),adopted);const adoptedId=await adopt();
    expect(adoptedId).not.toBe(historicalId);
    expect((await pin(adoptedId,4)).ok).toBe(true);
    await writeFile(join(root,'Bound.md'),live);
    const scanned=await page.evaluate(projectId=>window.morpho.asset({type:'scan',projectId}),projectId);
    expect(scanned.ok).toBe(true);

    const dialog=page.getByRole('dialog',{name:'项目搜索'}), input=dialog.getByRole('combobox');
    const reader=bench.getByTestId('document-reader');
    for (const [term, revisionId, expectedFileId] of [
      [adopted,adoptedId,fileId],[history,historicalId,fileId],[independent,undefined,undefined],[live,undefined,fileId]
    ] as const) {
      await bench.getByRole('button',{name:'搜索',exact:true}).click();
      if(term!==live)await dialog.getByRole('button',{name:'画布',exact:true}).click();
      await input.fill(term);
      await expect(dialog.getByRole('option').filter({hasText:'第 1 段'})).toHaveCount(1);
      await input.press('Enter');
      const mark=reader.locator('mark[data-reader-hit="active"]');
      await expect(mark).toHaveText(term);
      await mark.evaluate(el=>{
        const range=document.createRange();range.selectNodeContents(el);window.getSelection()!.removeAllRanges();window.getSelection()!.addRange(range);
        el.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
      });
      await reader.getByRole('button',{name:'摘录到画布'}).click();
      await expect(reader.getByRole('status').filter({hasText:'已摘录到画布'})).toBeVisible();
      const excerpt=await page.evaluate(async ({projectId,term})=>{
        const canvas=await window.morpho.project({type:'canvas',projectId});
        if(!canvas.ok)throw new Error(canvas.error.message);
        return canvas.value.canvas!.contents.find(item=>item.title===term)?.excerpt;
      },{projectId,term});
      expect(excerpt?.fileId,term).toBe(expectedFileId);
      if(term!==independent)expect(excerpt?.revisionId,term).toBe(revisionId);
      else expect(excerpt?.revisionId).toBeDefined();
      await reader.getByRole('button',{name:'关闭查看'}).click();
    }
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:6,retryDelay:150});
  }
});
