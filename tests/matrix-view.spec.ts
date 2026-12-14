import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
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

test('GR-06 matrix consumes the committed placement once and refreshes for an independent change',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged Electron validation');
  const profile = await mkdtemp(join(tmpdir(),'morpho-gr06-ui-')), data = join(profile,'catalog');
  const projects = new ProjectService(data);
  let app:ElectronApplication|undefined;
  try {
    const created = await projects.request({type:'create',parent:profile,name:'Refresh Studio'});
    if (!created.ok) throw new Error(created.error.message);
    const projectId = created.value.project!.id, {workspace} = projects.context(projectId);
    const objectId = randomUUID(), revisionId = randomUUID();
    workspace.execute({type:'batch',actions:[
      {type:'create',kind:'image',objectId:randomUUID(),revisionId:randomUUID(),content:{version:1,title:'Anchor',text:''},
        attributes:{route:'Route',role:'主视图'},assets:[],inputs:[]},
      {type:'create',kind:'image',objectId,revisionId,content:{version:1,title:'Pending',text:''},assets:[],inputs:[]}
    ]});
    await projects.shutdown();
    const packaged = info.project.name==='packaged';
    app = await electron.launch({
      ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
      env:{...process.env,MORPHO_DATA_DIRECTORY:data,ELECTRON_RENDERER_URL:''}
    });
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    // Observe Main IPC without replacing authorization, forwarding or validation.
    await app.evaluate(({ipcMain},id)=>{
      type Handler = (event:Electron.IpcMainInvokeEvent,request:{type:string;projectId?:string})=>unknown;
      const channel = 'project:request';
      const handler = (ipcMain as typeof ipcMain & {_invokeHandlers:Map<string,Handler>})._invokeHandlers.get(channel)!;
      const calls: string[] = [];
      Object.assign(globalThis,{matrixPlacementCalls:calls});
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel,(event,request:{type:string;projectId?:string})=>{
        if (request.projectId===id && ['canvas','matrix','matrixCommand'].includes(request.type)) calls.push(request.type);
        return handler(event,request);
      });
    },projectId);
    const drain = ()=>app!.evaluate(()=>{
      const calls = (globalThis as typeof globalThis & {matrixPlacementCalls:string[]}).matrixPlacementCalls;
      return calls.splice(0);
    });
    await page.getByTestId('project-catalog').getByRole('button',{name:'Refresh Studio',exact:true}).click();
    await activeWorkbench(page).getByRole('navigation',{name:'工作台视图'}).getByRole('button',{name:'矩阵',exact:true}).click();
    const matrix = activeWorkbench(page).getByRole('region',{name:'方案矩阵'});
    const tray = matrix.getByRole('button',{name:'待归位 (1)',exact:true});
    await tray.click();
    const initial = await drain();
    expect(initial.filter(type=>type==='matrix')).toEqual(['matrix']);
    const cell = (role:string)=>matrix.getByRole('article',{name:'Route · '+role,exact:true});
    await matrix.getByRole('button',{name:'Pending',exact:true}).dragTo(cell('背面'));
    await expect(cell('背面').getByRole('button',{name:'Pending',exact:true})).toBeVisible();
    // Allow the notice debounce to fire if the same commit incorrectly triggers a read.
    await page.waitForTimeout(250);
    const placement = await drain();
    await info.attach('matrix-placement-ipc',{body:JSON.stringify({initial,placement}),contentType:'application/json'});
    if (!process.env.MORPHO_PROJECTION_RECORD_BASELINE) expect(placement.sort()).toEqual(['canvas','matrixCommand']);

    const external = await page.evaluate(({projectId,objectId})=>window.morpho.project({type:'command',projectId,
      command:{type:'batch',actions:[{type:'attributes',objectId,expectedRowVersion:2,attributes:{role:'细节'}}]}
    }),{projectId,objectId});
    expect(external).toMatchObject({ok:true});
    await expect(cell('细节').getByRole('button',{name:'Pending',exact:true})).toBeVisible();
    await expect(cell('背面')).toHaveAttribute('data-empty','true');
    expect((await drain()).sort()).toEqual(['canvas','matrix']);
  } finally {
    await app?.close();
    await projects.shutdown();
    await rm(profile,{recursive:true,force:true});
  }
});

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
      const {asset,file} = await assets.publish(projectId,path,title+'.png',title.endsWith('reference') && place==='visible'?'sources':'.morpho/snapshots');
      const objectId = randomUUID(), revisionId = randomUUID(), instanceId = randomUUID();
      const actions:WorkspaceAction[] = [{type:'create',objectId,revisionId,kind:'image',content:{version:1,title,text:''},
        assets:[{assetId:asset.id,role:'entry'}],files:file?[{fileId:file.id,role:'entry'}]:undefined,inputs:[],attributes}];
      if (place) actions.push({type:'place',objectId,instanceId,geometry:{x:width*6,y:40,width:180,height:150,order:width}});
      workspace.execute({type:'batch',actions});
      if (place==='hidden') workspace.execute({type:'batch',actions:[{type:'organize',instanceId,expectedRowVersion:1,hidden:true}]});
      if (place==='removed') workspace.execute({type:'batch',actions:[{type:'remove',instanceId,expectedRowVersion:1}]});
      return {objectId,revisionId,instanceId,bytes,file};
    };
    const alpha = await seed('Alpha reference',80,'red',{route:'Alpha',role:'主视图',cmf:'木材'},'visible');
    const beta = await seed('Beta reference',88,'red',{route:'Beta',role:'主视图',cmf:'木材'},'visible');
    const betaPath=join(created.value.project!.path,beta.file!.path);
    const green=await sharp({create:{width:60,height:40,channels:3,background:'green'}}).png().toBuffer();
    await writeFile(betaPath,green);
    await assets.scan(projectId);
    expect(await assets.request({type:'adopt',projectId,fileId:beta.file!.id,objectId:beta.objectId,expectedRowVersion:1,
      sha256:createHash('sha256').update(green).digest('hex')})).toMatchObject({ok:true});
    await rm(betaPath);
    await assets.scan(projectId);
    expect(workspace.canvas().nodes.find(n=>n.instanceId===beta.instanceId)).toMatchObject({
      primaryFile:{status:'missing'},primaryAsset:{ownership:'snapshot',width:60}});
    const alternate=await seed('Alpha alternate',52,'orange',{route:'Alpha',role:'主视图'});
    const hidden = await seed('Hidden side',42,'purple',{route:'Alpha',role:'细节'},'hidden');
    await seed('Removed view',44,'gray',{route:'Alpha',role:'使用场景'},'removed');
    const loose = await seed('New reference',72,'blue',{round:'V1'});
    const secondLoose = await seed('Another reference',70,'yellow',{});
    await projects.shutdown();

    const config = new ModelConfigService(data), profileId = randomUUID();
    const provider = config.change({type:'provider',provider:{name:'Matrix fixture',protocol:'grsai',baseUrl:fixture.origin}}).providers[0];
    config.change({type:'network',network:{mode:'direct'}});
    const packaged = info.project.name==='packaged';
    app = await electron.launch({
      ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
      env:{...process.env,MORPHO_DATA_DIRECTORY:data,MORPHO_TEST_IMAGE_ORIGIN:fixture.origin,ELECTRON_RENDERER_URL:''}
    });
    const page=await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const catalog = page.getByTestId('project-catalog').getByRole('button',{name:'Matrix Studio',exact:true});
    await catalog.click();
    const source = activeWorkbench(page).locator(`[data-instance-id="${alpha.instanceId}"]`);
    await source.dblclick({position:{x:22,y:72}});
    const edit = activeWorkbench(page).getByRole('dialog',{name:'图像编辑器'});
    const stage = edit.getByTestId('image-editor-stage');
    await expect(stage).toHaveAttribute('data-image-ready','true');
    await edit.getByText('旋转 90°',{exact:true}).click();
    await edit.getByText('框选',{exact:true}).click();
    const box=(await stage.boundingBox())!;
    await page.mouse.move(box.x+box.width/2-10,box.y+box.height/2-10);
    await page.mouse.down();
    await page.mouse.move(box.x+box.width/2+10,box.y+box.height/2+10,{steps:4});
    await page.mouse.up();
    await expect(edit.getByText('清空选区')).toBeEnabled();
    await edit.getByLabel('编辑指令').fill('保留选区');
    await edit.getByText('批注',{exact:true}).click();
    await stage.click();
    await edit.getByLabel('批注 1',{exact:true}).fill('焦点批注');
    await edit.getByText('扩图',{exact:true}).click();
    await edit.getByRole('spinbutton',{name:'右',exact:true}).fill('19');
    const reconnect = async (replace?:Buffer) => {
      process.kill((await page.evaluate(()=>window.morpho.getRuntime())).pid);
      await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','disconnected');
      if (replace) await writeFile(join(created.value.project!.path,alpha.file!.path),replace);
      await page.getByRole('button',{name:'重新连接'}).click();
      await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
      await catalog.click();
    };
    await reconnect();
    await expect(stage).toHaveAttribute('data-image-ready','true');
    await expect(edit).toContainText('40 × 80 px');
    await expect(edit.getByRole('spinbutton',{name:'右',exact:true})).toHaveValue('19');
    await expect(edit.getByText('清空选区')).toBeEnabled();
    await expect(edit.getByLabel('编辑指令')).toHaveValue('保留选区');
    await expect(edit.getByLabel('批注 1',{exact:true})).toHaveValue('焦点批注');
    await reconnect(green);
    await expect(edit.getByRole('alert')).toContainText('文件内容已变化');
    await expect(edit).toContainText('焦点批注');
    await expect(stage).toHaveCount(0);
    await writeFile(join(created.value.project!.path,alpha.file!.path),alpha.bytes);
    await edit.getByText('刷新原图').click();
    await expect(stage).toHaveAttribute('data-image-ready','true');
    await expect(edit.getByLabel('编辑指令')).toHaveValue('保留选区');
    await expect(edit.getByText('生成',{exact:true})).toBeDisabled();
    const settings = await openSettingsWindow(page,app,()=>edit.getByText('模型设置',{exact:true}).click());
    const defaults = {image:profileId,ratio:'1:1',resolution:'1K',chat:null,auxiliary:null};
    expect(await settings.evaluate(model=>window.morpho.model({type:'model',model}),{
      id:profileId,providerId:provider.id,kind:'image' as const,modelId:'gpt-image-2.6',edits:true,
      maxReferences:2,ratios:['1:1','4:3'],resolutions:['1K','2K'],mask:null,outpaint:null
    })).toMatchObject({kind:'settings'});
    expect(await settings.evaluate(defaults=>window.morpho.model({type:'defaults',defaults}),defaults)).toMatchObject({kind:'settings'});
    const popup = app.waitForEvent('window');
    const saved = settings.evaluate(id=>window.morpho.credential({providerId:id,action:'enter'}),provider.id);
    const credential = await popup;
    await credential.getByLabel('API Key',{exact:true}).fill(canary);
    await credential.getByLabel('仅当次使用').check();
    await credential.getByRole('button',{name:'保存凭证'}).click();
    expect(await saved).toMatchObject({kind:'settings',settings:{credentials:{[provider.id]:'temporary'}}});
    await expect(edit.getByText('生成',{exact:true})).toBeEnabled();
    await expect(edit.getByLabel('编辑指令')).toHaveValue('保留选区');
    await expect(edit.getByText('清空选区')).toBeEnabled();
    await settings.close();
    await expect(edit).toContainText('目标画幅 80 × 80 px');
    await edit.getByText('重置扩图',{exact:true}).click();
    await edit.getByText('保存本地编辑').click();
    await expect(edit.getByText('保存本地编辑')).toHaveCount(0);
    const edited = await page.evaluate(projectId=>window.morpho.project({type:'canvas',projectId}),projectId);
    if(!edited.ok) throw new Error(edited.error.message);
    const rotated = edited.value.canvas!.nodes.find(node=>node.instanceId===alpha.instanceId)!;
    expect(rotated.revisionId).not.toBe(alpha.revisionId);
    expect(rotated.primaryAsset).toMatchObject({width:40,height:80});
    expect(rotated.content.imageEdit?.notes[0].text).toBe('焦点批注');
    await edit.getByText('返回画布').click();
    await expect(edit.getByText('保存本地调整并放弃生成输入')).toHaveCount(0);
    await edit.getByText('取消调整并退出').click();
    await activeWorkbench(page).getByRole('button',{name:'撤销',exact:true}).click();
    await expect(source).toHaveAttribute('data-revision-id',alpha.revisionId);
    expect(fixture.posts).toHaveLength(0);
    const clearDefault = async () => {
      const settings=await openSettingsWindow(page,app,async()=>{await page.evaluate(()=>window.morpho.settingsWindow({type:'open',section:'ai'}));});
      expect(await settings.evaluate(()=>window.morpho.model({type:'defaults',defaults:{image:null,ratio:null,resolution:null,chat:null,auxiliary:null}}))).toMatchObject({kind:'settings'});
      await settings.close();
    };
    await clearDefault();
    await page.bringToFront();
    const catalogProject = page.getByTestId('project-catalog').getByRole('button',{name:'Matrix Studio',exact:true});
    const bench = activeWorkbench(page), matrix = bench.getByRole('region',{name:'方案矩阵'});
    const view = (name:string) => bench.getByRole('navigation',{name:'工作台视图'}).getByRole('button',{name,exact:true});
    const button = (name:string) => matrix.getByRole('button',{name,exact:true});
    const cell = (name:string) => matrix.locator('.m-matrix-cell').filter({visible:true}).and(matrix.getByRole('article',{name,exact:true}));
    const read = () => page.evaluate(id=>window.morpho.project({type:'matrix',projectId:id}),projectId);
    const adopted=bench.locator(`[data-instance-id="${beta.instanceId}"]`);
    await expect.poll(()=>adopted.locator('img').evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(60);
    await adopted.dblclick();
    const editor = bench.getByRole('dialog',{name:'图像编辑器'});
    await expect(editor.getByTestId('image-editor-stage')).toHaveAttribute('data-image-ready','true');
    await expect(editor).toContainText('60 × 40 px');
    await editor.getByRole('button',{name:'返回画布',exact:true}).click();
    await view('矩阵').click();
    const viewer = bench.getByTestId('image-viewer');
    await button('Beta reference').dblclick();
    await expect.poll(()=>viewer.locator('img').evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(60);
    await page.keyboard.press('Escape');
    await expect(button('待归位 (2)')).toBeVisible();
    await expect(bench.locator('.m-canvas-layer')).toHaveAttribute('inert','');
    await matrix.getByText('显示',{exact:true}).click();
    await matrix.getByLabel('仅看星标').check();
    await expect(matrix.getByText('暂无方案图片',{exact:true})).toBeVisible();
    await matrix.getByLabel('仅看星标').uncheck();
    await matrix.getByText('显示',{exact:true}).click();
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
    await expect(viewer).toHaveAttribute('data-mode','compare');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(2);
    await expect.poll(()=>viewer.locator('img').evaluateAll(images=>images.map(image=>(image as HTMLImageElement).naturalWidth))).toEqual([52,60]);
    await page.keyboard.press('Escape');
    await expect(button('Alpha alternate')).toHaveAttribute('aria-pressed','true');
    await page.keyboard.press('Control+l');
    const panel=bench.getByTestId('ask-ai-panel'),input=panel.getByTestId('chat-input');
    const refs=panel.getByTestId('ai-ref-item');
    await button('Alpha alternate').dragTo(input);
    await expect(refs).toHaveCount(2);
    const adoptedHead=(await read());
    if(!adoptedHead.ok)throw Error(adoptedHead.error.message);
    const actual=adoptedHead.value.matrix!.images.find(i=>i.objectId===beta.objectId)!;
    await expect(panel.locator(`[data-object-id="${beta.objectId}"][data-revision-id="${actual.headRevisionId}"]`)).toHaveCount(1);
    await expect(panel.locator(`[data-object-id="${alternate.objectId}"][data-revision-id="${alternate.revisionId}"]`)).toHaveCount(1);
    for(const name of ['Alpha alternate','Beta reference'])await panel.getByRole('button',{name:'移除 '+name,exact:true}).click();
    await button('Alpha alternate').click();
    await button('Beta reference').dragTo(input);
    await expect(refs).toHaveCount(1);
    await expect(refs).toHaveAttribute('data-object-id',beta.objectId);
    await panel.getByRole('button',{name:'移除 Beta reference',exact:true}).click();
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    await button('Beta reference').click();
    await page.keyboard.press('i');
    await expect(bench.getByRole('complementary',{name:'对象详情'})).toContainText('Beta reference');
    await page.keyboard.press('Escape');
    await button('编辑').click();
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
    const placedAttributes = async()=>{
      const result = await read();
      return result.ok && result.value.matrix?.images.filter(image=>image.objectId===loose.objectId || image.objectId===secondLoose.objectId)
        .map(image=>image.attributes);
    };
    const assigned = [{route:'Beta',role:'使用场景',round:'V1'},{route:'Beta',role:'使用场景'}];
    await expect(cell('Beta · 使用场景')).toHaveAttribute('data-empty','false');
    expect(await placedAttributes()).toEqual(assigned);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cell('Beta · 使用场景')).toHaveAttribute('data-empty','true');
    await expect(button('待归位 (2)')).toBeVisible();
    expect(await placedAttributes()).toEqual([{round:'V1'},{}]);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(cell('Beta · 使用场景')).toHaveAttribute('data-empty','false');
    await expect(button('待归位 (2)')).toHaveCount(0);
    expect(await placedAttributes()).toEqual(assigned);
    await button('CMF').click();
    await button('+ CMF').click();
    const axisName = matrix.getByLabel('行列名称');
    await axisName.pressSequentially('x');
    await axisName.press('ControlOrMeta+z');
    await expect(axisName).toHaveValue('');
    expect(await placedAttributes()).toEqual(assigned);
    await axisName.fill('暖木');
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
    await expect.poll(async()=>{
      const result=await read();
      return result.ok && result.value.matrixView?.displays.cmf.viewport.zoom;
    }).toBeCloseTo(.83);
    await button('视角').click();
    await expect(matrix.locator('.m-matrix-rowhead.is-pinned')).toContainText('Alpha');
    await expect(matrix.getByLabel('矩阵缩放')).toHaveText('100%');

    await cell('Alpha · 背面').hover();
    await button('补图 Alpha · 背面').click();
    const fill = matrix.getByRole('form',{name:'矩阵补图'});
    await expect(fill.getByLabel('Alpha · 背面 参考图')).toHaveValue(alpha.objectId);
    await fill.getByLabel('补充生成指令').fill('保留红色金属外壳');
    await reconnect();
    await expect(fill.getByLabel('补充生成指令')).toHaveValue('保留红色金属外壳');
    await expect(fill.getByLabel('Alpha · 背面 参考图')).toHaveValue(alpha.objectId);
    expect(fixture.posts).toHaveLength(0);
    const configure = await openSettingsWindow(page,app,()=>fill.getByText('配置模型').click());
    expect(await configure.evaluate(defaults=>window.morpho.model({type:'defaults',defaults}),defaults)).toMatchObject({kind:'settings'});
    await configure.close();
    await expect(fill.getByLabel('补充生成指令')).toHaveValue('保留红色金属外壳');
    await expect(fill.getByLabel('Alpha · 背面 参考图')).toHaveValue(alpha.objectId);
    await fill.getByRole('button',{name:'生成 1 张',exact:true}).click();
    await expect(cell('Alpha · 背面')).toContainText('1/1 已保存');
    await page.evaluate(()=>window.morpho.preferences({type:'setLocale',locale:'en'}));
    await expect(bench.getByRole('article',{name:'Alpha · 背面',exact:true})).toContainText('1/1 Saved');
    await page.evaluate(()=>window.morpho.preferences({type:'setLocale',locale:'zh-CN'}));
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
