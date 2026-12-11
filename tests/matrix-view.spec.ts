import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AssetService } from '../src/backend/assets/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import { ProjectService } from '../src/backend/projects/service';
import type { DesignClassification, WorkspaceAction } from '../src/shared/projects';
import { imageFixture } from './image-fixture';
import { canary } from './model-fixtures';
import { activeWorkbench, openSettingsWindow } from './project-ui';

test('PM-25 matrix edits real objects, compares current bytes, fills gaps, and restores the view',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged Electron validation');
  test.setTimeout(110_000);
  const profile = await mkdtemp(join(tmpdir(),'morpho-pm25-ui-')), data = join(profile,'catalog');
  const projects = new ProjectService(data), fixture = await imageFixture();
  let app:ElectronApplication|undefined;
  try {
    const created = await projects.request({type:'create',parent:profile,name:'Matrix Studio'});
    if (!created.ok) throw new Error(created.error.message);
    const projectId=created.value.project!.id, {workspace} = projects.context(projectId);
    const assets = new AssetService(projects);
    const seed = async (title:string,width:number,color:string,attributes:DesignClassification,place?:'visible'|'hidden'|'removed')=>{
      const bytes = await sharp({create:{width,height:40,channels:3,background:color}}).png().toBuffer();
      const path = join(profile,title+'.png');
      await writeFile(path,bytes);
      const {asset,file} = await assets.publish(projectId,path,title+'.png',title==='Alpha reference'?'sources':'.morpho/snapshots');
      const objectId = randomUUID(), revisionId = randomUUID(), instanceId = randomUUID();
      const actions:WorkspaceAction[] = [{type:'create',objectId,revisionId,kind:'image',content:{version:1,title,text:''},
        assets:[{assetId:asset.id,role:'entry'}],files:file?[{fileId:file.id,role:'entry'}]:undefined,inputs:[],attributes}];
      if (place) actions.push({type:'place',objectId,instanceId,geometry:{x:width*6,y:40,width:180,height:150,order:width}});
      workspace.execute({type:'batch',actions});
      if (place==='hidden') workspace.execute({type:'batch',actions:[{type:'organize',instanceId,expectedRowVersion:1,hidden:true}]});
      if (place==='removed') workspace.execute({type:'batch',actions:[{type:'remove',instanceId,expectedRowVersion:1}]});
      return {objectId,revisionId,instanceId,bytes};
    };
    const alpha = await seed('Alpha reference',80,'red',{route:'Alpha',role:'主视图',cmf:'木材'},'visible');
    const beta = await seed('Beta reference',60,'green',{route:'Beta',role:'主视图',cmf:'木材'},'visible');
    await seed('Alpha alternate',52,'orange',{route:'Alpha',role:'主视图'});
    const hidden = await seed('Hidden side',42,'purple',{route:'Alpha',role:'细节'},'hidden');
    await seed('Removed view',44,'gray',{route:'Alpha',role:'使用场景'},'removed');
    const loose = await seed('New reference',72,'blue',{round:'V1'});
    const secondLoose = await seed('Another reference',70,'yellow',{});
    await projects.shutdown();

    const config = new ModelConfigService(data), profileId = randomUUID();
    const provider = config.change({type:'provider',provider:{name:'Matrix fixture',protocol:'grsai',baseUrl:fixture.origin}}).providers[0];
    config.change({type:'model',model:{id:profileId,providerId:provider.id,kind:'image',modelId:'gpt-image-2.6',edits:true,
      maxReferences:2,ratios:['1:1'],resolutions:['1K'],mask:null,outpaint:null}});
    config.change({type:'defaults',defaults:{...config.read().defaults,image:profileId,ratio:'1:1',resolution:'1K'}});
    config.change({type:'network',network:{mode:'direct'}});
    const packaged = info.project.name==='packaged';
    app = await electron.launch({
      ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
      env:{...process.env,MORPHO_DATA_DIRECTORY:data,MORPHO_TEST_IMAGE_ORIGIN:fixture.origin,ELECTRON_RENDERER_URL:''}
    });
    const page=await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const settings = await openSettingsWindow(page,app);
    const popup = app.waitForEvent('window');
    const saved = settings.evaluate(id=>window.morpho.credential({providerId:id,action:'enter'}),provider.id);
    const credential = await popup;
    await credential.getByLabel('API Key',{exact:true}).fill(canary);
    await credential.getByLabel('仅当次使用').check();
    await credential.getByRole('button',{name:'保存凭证'}).click();
    expect(await saved).toMatchObject({kind:'settings',settings:{credentials:{[provider.id]:'temporary'}}});
    await settings.close();
    await page.bringToFront();
    const catalogProject = page.getByTestId('project-catalog').getByRole('button',{name:'Matrix Studio',exact:true});
    await catalogProject.click();
    const bench = activeWorkbench(page), matrix = bench.getByRole('region',{name:'方案矩阵'});
    const view = (name:string) => bench.getByRole('navigation',{name:'工作台视图'}).getByRole('button',{name,exact:true});
    const button = (name:string) => matrix.getByRole('button',{name,exact:true});
    const cell = (name:string) => matrix.locator('.m-matrix-cell').filter({visible:true}).and(matrix.getByRole('article',{name,exact:true}));
    const read = () => page.evaluate(id=>window.morpho.project({type:'matrix',projectId:id}),projectId);
    await view('矩阵').click();
    await expect(button('待归位 (2)')).toBeVisible();
    await expect(bench.locator('.m-canvas-layer')).toHaveAttribute('inert','');
    await expect(cell('Alpha · 细节')).toContainText('筛选隐藏');
    await expect(cell('Alpha · 细节').getByRole('button',{name:/补图/})).toHaveCount(0);
    await expect(cell('Alpha · 使用场景')).toContainText('筛选隐藏');
    await cell('Alpha · 主视图').getByRole('button',{name:'全部'}).click();
    await button('Alpha reference').click();
    await button('视觉基准').click();
    await expect(button('视觉基准')).toHaveAttribute('aria-pressed','true');
    await button('Alpha alternate').click();
    await button('设为主显').click();
    await cell('Alpha · 主视图').getByRole('button',{name:'收起'}).click();
    await expect(button('Alpha alternate')).toBeVisible();
    await button('Alpha alternate').click();
    await button('Beta reference').click({modifiers:['Control']});
    await button('对比').click();
    const viewer = bench.getByTestId('image-viewer');
    await expect(viewer).toHaveAttribute('data-mode','compare');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(2);
    await expect.poll(()=>viewer.locator('img').evaluateAll(images=>images.map(image=>(image as HTMLImageElement).naturalWidth))).toEqual([52,60]);
    await page.keyboard.press('Escape');
    await expect(button('Alpha alternate')).toHaveAttribute('aria-pressed','true');
    await button('Beta reference').click();
    await page.keyboard.press('i');
    await expect(bench.getByRole('complementary',{name:'对象详情'})).toContainText('Beta reference');
    await page.keyboard.press('Escape');
    await button('编辑').click();
    const editor = bench.getByRole('dialog',{name:'图像编辑器'});
    await expect(editor).toContainText('60 × 40 px');
    await editor.getByRole('button',{name:'返回矩阵'}).click();
    await button('画布定位').click();
    await expect(view('主画布')).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(button('Beta reference')).toHaveAttribute('aria-pressed','true');
    await view('演进').click();
    await expect(bench.getByTestId('evolution-view')).toBeVisible();
    await view('矩阵').click();

    await button('待归位 (2)').click();
    await button('全选待归位图片').click();
    await button('New reference').dragTo(cell('Beta · 使用场景'));
    await expect.poll(async()=>{
      const result = await read();
      return result.ok && result.value.matrix?.images.filter(image=>image.objectId===loose.objectId || image.objectId===secondLoose.objectId)
        .map(image=>image.attributes?.role);
    }).toEqual(['使用场景','使用场景']);
    await button('CMF').click();
    await button('+ CMF').click();
    await matrix.getByLabel('行列名称').fill('暖木');
    await button('添加').click();
    await expect(button('暖木')).toBeVisible();
    await button('编辑路线 Alpha').click();
    await button('固定为基准路线').click();
    await matrix.getByText('显示',{exact:true}).click();
    await matrix.getByLabel('互换行列').check();
    await matrix.getByText('显示',{exact:true}).click();
    await expect(matrix.locator('.m-matrix-colhead.is-pinned')).toContainText('Alpha');
    await button('缩小矩阵').click();
    await expect(matrix.getByLabel('矩阵缩放')).toHaveText('83%');
    await button('视角').click();
    await expect(matrix.locator('.m-matrix-rowhead.is-pinned')).toContainText('Alpha');
    await expect(matrix.getByLabel('矩阵缩放')).toHaveText('100%');

    await cell('Alpha · 背面').hover();
    await button('补图 Alpha · 背面').click();
    const fill = matrix.getByRole('form',{name:'矩阵补图'});
    await expect(fill.getByLabel('Alpha · 背面 参考图')).toHaveValue(alpha.objectId);
    await fill.getByLabel('补充生成指令').fill('保留红色金属外壳');
    await fill.getByRole('button',{name:'生成 1 张',exact:true}).click();
    await expect(cell('Alpha · 背面')).toContainText('1/1 已保存');
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.posts[0].images).toEqual(['data:image/png;base64,'+alpha.bytes.toString('base64')]);

    await button('细节').click();
    await button('补图 (1 格)').click();
    await expect(fill.getByLabel('Beta · 细节 参考图')).toHaveValue(beta.objectId);
    await fill.getByRole('button',{name:'关闭',exact:true}).click();
    await expect(cell('Alpha · 细节').getByRole('button',{name:/补图/})).toHaveCount(0);
    await matrix.getByText('显示',{exact:true}).click();
    await matrix.getByLabel('显示已隐藏').check();
    await matrix.getByText('显示',{exact:true}).click();
    await button('Hidden side').click();
    await button('移出矩阵').click();
    await expect(button('Hidden side')).toHaveCount(0);
    await bench.getByRole('button',{name:/^资料 \(/}).click();
    await bench.getByRole('tab',{name:/^隐藏 \(/}).click();
    const resource = bench.locator(`[data-resource-id="${hidden.instanceId}"]`);
    await resource.getByRole('button',{name:'加入矩阵',exact:true}).click();
    await expect(button('Hidden side')).toHaveAttribute('aria-pressed','true');

    await button('CMF').click();
    await bench.getByRole('button',{name:'关闭项目',exact:true}).click();
    await expect(bench).toHaveCount(0);
    await catalogProject.click();
    await expect(view('矩阵')).toHaveAttribute('aria-pressed','true');
    await expect(button('CMF')).toHaveAttribute('aria-pressed','true');
    await expect(matrix.getByLabel('矩阵缩放')).toHaveText('83%');
    await expect(matrix.locator('.m-matrix-colhead.is-pinned')).toContainText('Alpha');
    expect(fixture.posts).toHaveLength(1);
  } finally {
    await app?.close();
    await projects.shutdown();
    await fixture.close();
    await rm(profile,{recursive:true,force:true});
  }
});
