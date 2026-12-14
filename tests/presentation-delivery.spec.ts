import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AssetService } from '../src/backend/assets/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import { ProjectService } from '../src/backend/projects/service';
import type { ProjectRequest } from '../src/shared/projects';
import { pdfFixture } from './material-fixtures';
import { canary, modelId, responseFixture } from './model-fixtures';
import { activeWorkbench, openSettingsWindow } from './project-ui';

test('PM-26 joins through real canvas and matrix, exports the area, and plays a persistent presentation without changing the work scene',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged host acceptance');
  test.setTimeout(120_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm26-ui-')),data=join(profile,'catalog');
  const projects=new ProjectService(data),fixture=await responseFixture();
  let app:ElectronApplication|undefined;
  try {
    const created=await projects.request({type:'create',name:'PM26 Studio',parent:profile});
    if(!created.ok)throw new Error(created.error.message);
    const projectId=created.value.project!.id,p=projects.context(projectId),assets=new AssetService(projects);
    const imageFile=join(profile,'Sketch.png'),docFile=join(profile,'Brief.pdf');
    const original=await sharp({create:{width:64,height:48,channels:3,background:'#507da4'}}).png().toBuffer();
    const pdf=await pdfFixture(true);
    await Promise.all([writeFile(imageFile,original),writeFile(docFile,pdf)]);
    const image=(await assets.publish(projectId,imageFile,'Sketch.png','.morpho/snapshots')).asset;
    const briefAsset=(await assets.publish(projectId,docFile,'Brief.pdf','.morpho/snapshots')).asset;
    const objectId=randomUUID(),revisionId=randomUUID(),instanceId=randomUUID();
    const docId=randomUUID(),docRevision=randomUUID(),docInstance=randomUUID(),sectionId=randomUUID();
    const unplaced=randomUUID(),unplacedRevision=randomUUID();
    const geometry={x:80,y:95,width:195,height:150,order:1};
    p.workspace.execute({type:'batch',actions:[
      {type:'create',kind:'image',objectId,revisionId,content:{version:1,title:'Sketch',text:''},assets:[{assetId:image.id,role:'original'}],inputs:[]},
      {type:'place',objectId,instanceId,geometry},
      {type:'create',kind:'image',objectId:unplaced,revisionId:unplacedRevision,content:{version:1,title:'Matrix Study',text:''},
        assets:[{assetId:image.id,role:'original'}],inputs:[{revisionId,purpose:'视觉路线',intent:'derived_from'}]},
      {type:'create',kind:'document',objectId:docId,revisionId:docRevision,content:{version:1,title:'Brief',text:''},
        assets:[{assetId:briefAsset.id,role:'original'}],inputs:[]},
      {type:'place',objectId:docId,instanceId:docInstance,geometry:{...geometry,y:300,width:230}},
      {type:'group',groupId:sectionId,geometry:{x:470,y:100,width:340,height:510,order:3},kind:'section',delivery:true,title:'Design Review'}
    ]});
    await projects.shutdown();
    const config=new ModelConfigService(data);
    const provider=config.change({type:'provider',provider:{name:'PM26 Loopback',protocol:'openai-responses',baseUrl:fixture.baseUrl}}).providers[0];
    const model=randomUUID();
    config.change({type:'model',model:{id:model,providerId:provider.id,modelId,kind:'reasoning',contextWindow:32_000,maxOutputTokens:4096,
      supportsVision:true,supportsToolResultImages:false,supportsReasoning:false,thinkingLevels:[],promptCacheMode:'unknown'}});
    config.change({type:'defaults',defaults:{...config.read().defaults,chat:model,auxiliary:model}});
    config.change({type:'network',network:{mode:'direct'}});
    const packaged=info.project.name==='packaged';
    app=await electron.launch({
      ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
      env:{...process.env,MORPHO_DATA_DIRECTORY:data,ELECTRON_RENDERER_URL:''}
    });
    const page=await app.firstWindow(), bench=activeWorkbench(page);
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const settings=await openSettingsWindow(page,app);
    const popup=app.waitForEvent('window');
    const saved=settings.evaluate(id=>window.morpho.credential({providerId:id,action:'enter'}),provider.id);
    const form=await popup;
    await form.getByLabel('API Key',{exact:true}).fill(canary);
    await form.getByLabel('仅当次使用').check();
    await form.getByRole('button',{name:'保存凭证'}).click();
    expect(await saved).toMatchObject({kind:'settings',settings:{credentials:{[provider.id]:'temporary'}}});
    await settings.close();
    await page.bringToFront();
    await page.getByRole('button',{name:'PM26 Studio',exact:true}).click();
    const project=async (request:ProjectRequest)=>{
      const result=await page.evaluate(input=>window.morpho.project(input),request);
      if(!result.ok)throw new Error(result.error.message);
      return result.value;
    };
    const canvas=async ()=>(await project({type:'canvas',projectId})).canvas!;
    const card=(id:string)=>bench.locator(`[data-instance-id="${id}"]`);
    const section=bench.locator(`[data-delivery-section="${sectionId}"]`);
    await expect(card(instanceId)).toBeVisible();
    const from=await card(instanceId).boundingBox(), to=await section.boundingBox();
    expect(from&&to).toBeTruthy();
    await page.mouse.move(from!.x+70,from!.y+55);
    await page.mouse.down();
    await page.mouse.move(to!.x+120,to!.y+110,{steps:14});
    await page.mouse.up();
    await expect.poll(async()=>(await canvas()).nodes.filter(node=>node.sectionId===sectionId).length).toBe(1);
    const first=(await canvas()).nodes.find(node=>node.sectionId===sectionId)!;
    expect(first.deliverySource).toMatchObject({objectId,revisionId,instanceId});
    expect((await canvas()).nodes.find(node=>node.instanceId===instanceId)?.geometry).toEqual(geometry);
    expect(first.objectId).not.toBe(objectId);
    const next=randomUUID();
    await project({type:'command',projectId,command:{type:'batch',actions:[
      {type:'editText',objectId,revisionId:next,expectedRowVersion:1,title:'Sketch 2'}
    ]}});
    await expect(card(first.instanceId)).toContainText('有新版');
    await expect(card(first.instanceId)).toHaveAttribute('data-revision-id',first.revisionId);
    await card(first.instanceId).click();
    await bench.getByRole('button',{name:'详情',exact:true}).click();
    const details=bench.getByRole('complementary',{name:'对象详情'});
    await details.getByRole('button',{name:'采用新版'}).click();
    await expect(card(first.instanceId)).toContainText('Sketch 2');
    const adopted=(await canvas()).nodes.find(n=>n.instanceId===first.instanceId)!;
    expect(adopted.inputs).toEqual(expect.arrayContaining([
      {purpose:'previous_revision',revisionId:first.revisionId,intent:'derived_from'},
      {purpose:'delivery_source',revisionId:next,intent:'derived_from'}]));
    await expect(details).toContainText('已采用当前来源版本');
    await details.getByRole('button',{name:'关闭',exact:true}).click();
    await project({type:'command',projectId,command:{type:'undo'}});
    await expect(card(first.instanceId)).toHaveAttribute('data-revision-id',first.revisionId);
    await project({type:'command',projectId,command:{type:'undo'}});
    await expect(card(first.instanceId)).not.toContainText('有新版');
    const originalBounds=await app.evaluate(({BrowserWindow})=>{
      const window=BrowserWindow.getAllWindows()[0], bounds=window.getBounds();
      window.setSize(900,700);
      return bounds;
    });
    await card(instanceId).click();
    await card(first.instanceId).click({modifiers:['Shift']});
    await bench.getByRole('button',{name:/^资料/}).click();
    const resources=bench.getByTestId('resources-panel'), selection=bench.getByTestId('selection-bar');
    await expect(selection.getByRole('button',{name:'加入交付区'})).toBeVisible();
    await expect.poll(async()=>{
      const [bar,panel]=await Promise.all([selection.boundingBox(),resources.boundingBox()]);
      return !!bar&&!!panel&&bar.x>=panel.x+panel.width;
    }).toBe(true);
    await resources.getByRole('button',{name:'收起',exact:true}).click();
    await app.evaluate(({BrowserWindow},bounds)=>BrowserWindow.getAllWindows()[0].setBounds(bounds),originalBounds);
    await section.getByRole('button',{name:'问 AI',exact:true}).click();
    const ai=bench.getByTestId('ask-ai-panel');
    await expect(ai).toBeVisible();
    await expect(ai.getByText('Sketch',{exact:true})).toBeVisible();
    expect(fixture.requests.filter(request=>request.url==='/v1/responses')).toHaveLength(0);
    await page.evaluate(()=>document.activeElement instanceof HTMLElement&&document.activeElement.blur());
    await bench.getByRole('button',{name:/^问 AI \(/}).click();
    const exportButton=section.getByRole('button',{name:'导出此区'});
    await exportButton.click();
    const exporter=bench.getByRole('dialog',{name:'导出交付区 · Design Review'});
    await expect(exporter.getByText('1 项选用内容。')).toBeVisible();
    await app.evaluate(({dialog})=>{dialog.showOpenDialog=async()=>({canceled:true,filePaths:[]});});
    await exporter.getByRole('button',{name:'选择位置并导出'}).click();
    await expect(exporter.getByText('已取消导出。')).toBeVisible();
    await app.evaluate(({dialog},dir)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[dir]});},profile);
    await exporter.getByRole('button',{name:'选择位置并导出'}).click();
    await expect(exporter.getByText('已导出 · Design Review')).toBeVisible();
    const exported=(await readdir(profile)).find(name=>name.startsWith('Design Review - '));
    expect(exported).toBeTruthy();
    expect(await readdir(join(profile,exported!))).toEqual(['Sketch.png']);
    expect(await readFile(join(profile,exported!,'Sketch.png'))).toEqual(original);
    await exporter.getByRole('button',{name:'关闭',exact:true}).click();

    await bench.getByRole('button',{name:'矩阵',exact:true}).click();
    await bench.getByRole('button',{name:/待归位/}).first().click();
    const study=bench.locator(`.m-matrix-image[data-object-id="${unplaced}"]`);
    await study.click();
    await bench.getByRole('button',{name:'加入交付区',exact:true}).click();
    await bench.getByRole('dialog',{name:'加入交付区'}).getByRole('button',{name:'加入',exact:true}).click();
    await expect.poll(async()=>(await canvas()).nodes.filter(node=>node.sectionId===sectionId).length).toBe(2);
    expect((await canvas()).nodes.some(node=>node.objectId===unplaced)).toBe(false);
    await expect(study).toHaveAttribute('aria-pressed','true');

    const viewport=bench.locator('.react-flow__viewport');
    const camera=()=>viewport.evaluate(el=>(el as HTMLElement).style.transform);
    const originalTransform=await camera();
    await bench.getByRole('button',{name:'演示',exact:true}).click();
    const composer=bench.getByLabel('演示编排',{exact:true});
    await expect(composer).toBeVisible();
    await card(instanceId).click();
    await card(docInstance).click();
    await section.getByRole('button',{name:'Design Review',exact:true}).click();
    await composer.getByRole('button',{name:'上移步骤 3'}).click();
    await composer.getByRole('textbox',{name:'步骤 2 提词'}).fill('Section cue');
    await expect.poll(async()=>(await project({type:'presentation',projectId})).presentation?.[1]?.cue).toBe('Section cue');
    const prior=(await project({type:'presentation',projectId})).presentation;
    fixture.setText(JSON.stringify({steps:[{id:instanceId,cue:'Review the sketch'},{id:docInstance},{id:sectionId}]}));
    await composer.getByRole('button',{name:'AI 建议顺序'}).click();
    await expect(composer.getByText('AI 建议顺序',{exact:true})).toBeVisible();
    await expect(composer.getByText(/模型用量/)).toBeVisible();
    expect((await project({type:'presentation',projectId})).presentation).toEqual(prior);
    expect(JSON.stringify(fixture.requests.find(request=>request.url==='/v1/responses')?.body)).toContain(sectionId);
    await composer.getByRole('button',{name:'采用此建议'}).click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button',{name:'开始演示'}).click();
    const player=bench.getByLabel('演示控制',{exact:true});
    await expect(player.getByText('Review the sketch')).toBeVisible();
    await expect.poll(camera).not.toBe(originalTransform);
    await player.getByRole('button',{name:'自由查看'}).click();
    await card(instanceId).dblclick();
    await expect(bench.getByTestId('image-viewer')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(bench.getByTestId('image-viewer')).toHaveCount(0);
    await expect(player.getByRole('button',{name:'返回演示'})).toBeVisible();
    await player.getByRole('button',{name:'返回演示'}).click();
    await page.keyboard.press('ArrowRight');
    await expect(player.getByRole('button',{name:'2 / 3'})).toBeVisible();
    await player.getByRole('button',{name:'自由查看'}).click();
    await card(docInstance).getByRole('button',{name:'查看文档'}).click();
    const reader=bench.getByTestId('document-reader');
    await expect(reader).toBeVisible();
    await expect(reader.getByRole('spinbutton',{name:'页码'})).toHaveValue('1');
    await page.keyboard.press('Escape');
    await expect(reader).toHaveCount(0);
    await player.getByRole('button',{name:'返回演示'}).click();
    const doc=(await canvas()).nodes.find(node=>node.instanceId===docInstance)!;
    await project({type:'command',projectId,command:{type:'batch',actions:[
      {type:'organize',instanceId:docInstance,expectedRowVersion:doc.instanceRowVersion,hidden:true}
    ]}});
    await expect(player.getByText('此步骤不可定位')).toBeVisible();
    await player.getByRole('button',{name:'2 / 3'}).click();
    await player.getByRole('button',{name:'3 · Design Review'}).click();
    await expect(player.getByRole('button',{name:'3 / 3'})).toBeVisible();
    await player.getByRole('button',{name:'退出演示'}).click();
    await expect(bench.getByRole('button',{name:'矩阵',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(study).toHaveAttribute('aria-pressed','true');
    await expect.poll(camera).toBe(originalTransform);
    expect((await canvas()).nodes.find(node=>node.instanceId===instanceId)?.geometry).toEqual(geometry);
    await bench.getByRole('button',{name:'演示',exact:true}).click();
    await expect(composer.getByText('步骤不可定位')).toBeVisible();
    await composer.getByRole('button',{name:'退出编排'}).click();
    await page.keyboard.press('Control+k');
    const search=page.getByRole('dialog',{name:'项目搜索'});
    await search.getByRole('button',{name:'交付',exact:true}).click();
    await search.getByRole('combobox').fill('画布演示');
    await search.getByRole('option').filter({hasText:'Design Review'}).getByRole('button').click();
    await expect(composer.getByRole('textbox',{name:'步骤 1 提词'})).toHaveValue('Review the sketch');
    await composer.getByRole('button',{name:'退出编排'}).click();
    await expect(bench.getByRole('button',{name:'矩阵',exact:true})).toHaveAttribute('aria-pressed','true');

    // GR-08: Locating a delivery section from Matrix details must switch back to Canvas and support Alt+Left return.
    await bench.getByRole('button',{name:'详情 (I)',exact:true}).click();
    const matrixDetails=bench.getByRole('complementary',{name:'对象详情'});
    await matrixDetails.getByRole('button',{name:'定位交付区',exact:true}).click();
    await expect(bench.getByRole('button',{name:'主画布',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(section).toHaveClass(/selected/);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(bench.getByRole('button',{name:'矩阵',exact:true})).toHaveAttribute('aria-pressed','true');
    await matrixDetails.getByRole('button',{name:'关闭',exact:true}).click();

    await test.step('close and reopen the project through the desktop UI',async()=>{
      const close=page.getByRole('button',{name:'关闭标签：PM26 Studio'});
      await close.click();
      await expect(close).toHaveCount(0);
      await page.getByTestId('home-view').getByRole('button',{name:'PM26 Studio',exact:true}).click();
      await bench.getByRole('button',{name:'演示',exact:true}).click();
      await expect(composer.getByRole('textbox',{name:'步骤 1 提词'})).toHaveValue('Review the sketch');
      await composer.getByRole('button',{name:'退出编排'}).click();
      await close.click();
      await expect(close).toHaveCount(0);
    });
    expect(fixture.requests.filter(request=>request.url==='/v1/responses')).toHaveLength(1);
  } finally {
    if(app) {
      // Cleanup the isolated fixture even when a failed assertion leaves unsaved test data.
      await app.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});}).catch(()=>{});
      await app.close();
    }
    await projects.shutdown();
    await fixture.close();
    await rm(profile,{recursive:true,force:true,maxRetries:4});
  }
});
