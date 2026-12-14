import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { openPromise } from 'yauzl';
import { AssetService } from '../src/backend/assets/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import { ProjectService } from '../src/backend/projects/service';
import { deliveryAction } from '../src/backend/workspace/delivery';
import type { ProjectRequest } from '../src/shared/projects';
import { canary, modelId, responseFixture } from './model-fixtures';
import { activeWorkbench, delayProjectWrite, openSettingsWindow } from './project-ui';

test('PM-27 makes and revises a real HTML deck and opens both exported revisions offline',async ({},info)=>{
  test.skip(info.project.name==='dev'||process.platform!=='win32','Windows built and packaged acceptance');
  test.setTimeout(120_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm27-ui-')),data=join(profile,'catalog');
  const projects=new ProjectService(data),fixture=await responseFixture();
  let app:ElectronApplication|undefined;
  try {
    const created=await projects.request({type:'create',name:'HTML Studio',parent:profile});
    if(!created.ok)throw new Error(created.error.message);
    const {id:projectId,path}=created.value.project!,p=projects.context(projectId),assets=new AssetService(projects);
    const original=await sharp({create:{width:28,height:15,channels:3,background:'#507da4'}}).png().toBuffer();
    const css='@font-face{font-family:DeckFixture;src:url("../fonts/fixture.ttf")}h1{color:rgb(1,2,3);font-family:DeckFixture,sans-serif}';
    await writeFile(join(profile,'Sketch.png'),original);
    await writeFile(join(path,'deck.css'),css);
    await copyFile(join(process.env.SystemRoot!,'Fonts','arial.ttf'),join(path,'fixture.ttf'));
    const image=(await assets.publish(projectId,join(profile,'Sketch.png'),'Sketch.png','.morpho/snapshots')).asset;
    const files=await assets.scan(projectId),styleId=files.find(file=>file.name==='deck.css')!.id,fontId=files.find(file=>file.name==='fixture.ttf')!.id;
    const sectionId=randomUUID(),topicId=randomUUID(),topicRevision=randomUUID(),imageId=randomUUID(),imageRevision=randomUUID();
    p.workspace.execute({type:'batch',actions:[
      {type:'group',groupId:sectionId,kind:'section',delivery:true,title:'设计评审',geometry:{x:30,y:30,width:550,height:510,order:0}},
      {type:'create',kind:'topic',objectId:topicId,revisionId:topicRevision,content:{version:1,title:'两页框架',text:'现状与结论'},assets:[],inputs:[]},
      {type:'place',objectId:topicId,instanceId:randomUUID(),geometry:{x:635,y:75,width:165,height:100,order:1}},
      {type:'create',kind:'image',objectId:imageId,revisionId:imageRevision,content:{version:1,title:'真实参考图',text:''},
        assets:[{assetId:image.id,role:'original'}],inputs:[]},
      {type:'place',objectId:imageId,instanceId:randomUUID(),geometry:{x:635,y:200,width:180,height:100,order:2}}
    ]});
    // Join the two source placements through the existing delivery command.
    const section=p.workspace.group(sectionId);
    await deliveryAction(p,assets,{type:'joinDelivery',projectId,joins:[{target:{id:sectionId,rowVersion:section.rowVersion},
      items:p.workspace.state().instances.map(instance=>({objectId:instance.objectId,instanceId:instance.id,
        revisionId:p.workspace.object(instance.objectId).headRevisionId}))}]});
    const picked=p.workspace.state().instances.filter(instance=>instance.sectionId===sectionId);
    const framework=p.workspace.object(picked.find(instance=>p.workspace.object(instance.objectId).kind==='topic')!.objectId).headRevisionId;
    const picture=p.workspace.object(picked.find(instance=>p.workspace.object(instance.objectId).kind==='image')!.objectId).headRevisionId;
    await projects.shutdown();

    const config=new ModelConfigService(data);
    const provider=config.change({type:'provider',provider:{name:'PM27 Loopback',protocol:'openai-responses',baseUrl:fixture.baseUrl}}).providers[0];
    const model=randomUUID();
    config.change({type:'model',model:{id:model,providerId:provider.id,modelId,kind:'reasoning',contextWindow:32_000,maxOutputTokens:4096,
      supportsVision:true,supportsToolResultImages:false,supportsReasoning:false,thinkingLevels:[],promptCacheMode:'unknown'}});
    config.change({type:'defaults',defaults:{...config.read().defaults,chat:model}});
    config.change({type:'network',network:{mode:'direct'}});
    const packaged=info.project.name==='packaged';
    app=await electron.launch({...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],env:{...process.env,MORPHO_DATA_DIRECTORY:data,ELECTRON_RENDERER_URL:''}});
    const page=await app.firstWindow(),bench=activeWorkbench(page);
    await delayProjectWrite(page,app,'saveHtmlText');
    const settings=await openSettingsWindow(page,app);
    const popup=app.waitForEvent('window');
    const saved=settings.evaluate(id=>window.morpho.credential({providerId:id,action:'enter'}),provider.id);
    const credential=await popup;
    await credential.getByLabel('API Key',{exact:true}).fill(canary);
    await credential.getByLabel('仅当次使用').check();
    await credential.getByRole('button',{name:'保存凭证'}).click();
    await saved;
    await settings.close();
    await page.bringToFront();
    await page.getByRole('button',{name:'HTML Studio',exact:true}).click();
    const project=async (request:ProjectRequest)=>{
      const result=await page.evaluate(input=>window.morpho.project(input),request);
      if(!result.ok)throw new Error(result.error.message);
      return result.value;
    };
    const area=bench.locator(`[data-delivery-section="${sectionId}"]`), ai=bench.getByTestId('ask-ai-panel');
    const composer=ai.getByLabel('问 AI 输入',{exact:true});
    await area.getByRole('button',{name:'问 AI',exact:true}).click();
    await expect(ai.getByText('两页框架',{exact:true})).toBeVisible();
    expect(fixture.requests.filter(request=>request.url==='/v1/responses')).toHaveLength(0);
    const html='<link rel="stylesheet" href="styles/deck.css"><section data-morpho-page><h1 data-morpho-text="title">第一页原稿</h1>'+
      '<img src="media/sketch.png?v=1" alt="设计图"></section><section data-morpho-page><p data-morpho-text="end">第二页结论</p></section>';
    fixture.tool('read_workspace',{html:true});
    fixture.tool('read_delivery_file',{fileId:styleId});
    fixture.tool('read_delivery_file',{fileId:fontId});
    fixture.tool('save_html_delivery',{title:'汇报',html,sectionId,sources:[framework],
      attachments:[{id:picture,path:'media/sketch.png'},{id:styleId,path:'styles/deck.css'},{id:fontId,path:'fonts/fixture.ttf'}]});
    await composer.press('End');
    await composer.fill((await composer.inputValue())+'\n确认框架，制作两页汇报。');
    await ai.getByRole('button',{name:'发送',exact:true}).click();
    const node=bench.locator('[data-node-kind="deliverable"]');
    await expect(node).toHaveCount(1);
    await expect(node.locator('canvas')).toBeVisible();
    const objectId=(await node.getAttribute('data-object-id'))!,instanceId=(await node.getAttribute('data-instance-id'))!,
      old=(await node.getAttribute('data-revision-id'))!;
    const canvas=(await project({type:'canvas',projectId})).canvas!;
    expect(canvas.nodes.find(item=>item.instanceId===instanceId)?.sectionId).toBe(sectionId);
    const cardGeometry=async ()=>(await project({type:'canvas',projectId})).canvas!.nodes
      .find(item=>item.instanceId===instanceId)!.geometry;
    const originalGeometry=await cardGeometry();
    await node.locator('.m-topic-title').click();
    const resizer=bench.locator(`.react-flow__node[data-id="${instanceId}"] .react-flow__resize-control.bottom.right`);
    await expect(resizer).toBeVisible();
    const resizeBox=(await resizer.boundingBox())!;
    const grab={x:resizeBox.x+resizeBox.width/2,y:resizeBox.y+resizeBox.height/2};
    await page.mouse.move(grab.x,grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x+42,grab.y+28,{steps:5});
    await page.mouse.up();
    await expect.poll(async()=>(await cardGeometry()).width).toBeGreaterThan(originalGeometry.width);
    const resized=await cardGeometry();
    await bench.getByRole('button',{name:'撤销',exact:true}).click();
    await expect.poll(cardGeometry).toEqual(originalGeometry);
    await bench.getByRole('button',{name:'重做',exact:true}).click();
    await expect.poll(cardGeometry).toEqual(resized);
    await expect(node.locator('canvas')).toBeVisible();
    await expect(node).toHaveAttribute('data-revision-id',old);
    const oldData=(await project({type:'revision',projectId,revisionId:old})).revision!;
    expect(oldData.inputs.map(source=>source.revisionId)).toEqual(expect.arrayContaining([framework,picture]));
    const receipt=ai.getByRole('button',{name:'预览交付稿'});
    await expect(receipt).toBeVisible();
    async function preview(open:()=>Promise<unknown>) {
      // The same revision may also be rendered in a short-lived hidden thumbnail window.
      await open();
      let surface: Page | undefined;
      await expect.poll(async()=>{
        const url=await app!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(win=>
          win.isVisible() && win.webContents.getURL().startsWith('morpho-delivery://'))?.webContents.getURL());
        surface=app!.windows().find(win=>win.url()===url && !win.isClosed());
        return !!surface;
      }).toBe(true);
      return surface!;
    }
    function hostShortcut(surface:Page,keyCode:string,modifiers:('control'|'shift')[]=['control','shift']) {
      return app!.evaluate(({BrowserWindow},{url,keyCode,modifiers})=>{
        const win=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL()===url)!;
        win.focus();
        win.webContents.sendInputEvent({type:'keyDown',keyCode,modifiers});
      },{url:surface.url(),keyCode,modifiers});
    }
    async function checkDeck(surface:Page,title:string) {
      await expect(surface.getByRole('heading',{name:title,exact:true})).toHaveCSS('color','rgb(1, 2, 3)');
      await expect.poll(()=>surface.getByRole('img',{name:'设计图'}).evaluate(img=>(img as HTMLImageElement).naturalWidth)).toBe(28);
      await expect.poll(()=>surface.evaluate(async()=>{
        await document.fonts.ready;
        return [...document.fonts].some(font=>font.family==='DeckFixture'&&font.status==='loaded');
      })).toBe(true);
      await surface.getByRole('button',{name:'下一页'}).click();
      await expect(surface.getByText('第二页结论')).toBeVisible();
      await expect(surface.getByRole('heading',{name:title,exact:true})).toBeHidden();
      await surface.keyboard.press('ArrowLeft');
      await expect(surface.getByRole('heading',{name:title,exact:true})).toBeVisible();
    }
    const first=await preview(()=>receipt.click());
    await checkDeck(first,'第一页原稿');
    expect(await first.evaluate(()=>[typeof window.morpho,typeof window.require,typeof window.process])).toEqual(['undefined','undefined','undefined']);
    expect(await first.evaluate(async url=>fetch(url).then(()=>true,()=>false),'http://'+fixture.address+'/image.png')).toBe(false);
    expect(fixture.requests.some(request=>request.url==='/image.png')).toBe(false);
    await hostShortcut(first,'Y');
    await expect.poll(()=>first.isClosed()).toBe(true);
    await expect(ai.getByText('汇报',{exact:true}).last()).toBeVisible();
    fixture.tool('read_html_delivery',{objectId,revisionId:old});
    fixture.tool('save_html_delivery',{title:'汇报',html:html.replace('第一页原稿','第一页 AI 修订'),
      target:{objectId,revisionId:old,expectedRowVersion:1}});
    await composer.fill('请把第一页标题改成「第一页 AI 修订」。');
    await ai.getByRole('button',{name:'发送',exact:true}).click();
    await expect(node).not.toHaveAttribute('data-revision-id',old);
    const second=(await node.getAttribute('data-revision-id'))!;
    expect(fixture.requests.some(request=>request.body?.input.some(item=>
      item.type==='function_call_output' && JSON.stringify(item.output).includes('第一页原稿')))).toBe(true);
    expect(await node.getAttribute('data-instance-id')).toBe(instanceId);
    await expect(receipt).toHaveCount(2);
    await expect(node.locator('canvas')).toBeVisible();
    const current=await preview(()=>node.locator('.m-topic-title').dblclick());
    await hostShortcut(current,'T');
    const editor=bench.getByRole('dialog',{name:'修改交付稿文字'});
    await expect(editor.getByLabel('第 1 页 · 文字 1')).toHaveValue('第一页 AI 修订');
    const editedTitle='轻改 <元素> & 中文';
    await editor.getByLabel('第 1 页 · 文字 1').fill(editedTitle);
    for (const action of ['取消','Escape','问 AI 修改']) {
      if (action==='Escape') await page.keyboard.press('Escape');
      else await editor.getByRole('button',{name:action,exact:true}).click();
      await editor.getByText('继续编辑',{exact:true}).click();
      await expect(editor.getByLabel('第 1 页 · 文字 1')).toHaveValue(editedTitle);
      await expect(ai.getByTestId('ai-ref-item')).toHaveCount(0);
    }
    await editor.getByRole('button',{name:'保存新修订'}).click();
    await expect(editor.getByRole('status')).toHaveText('正在保存新修订…');
    await expect(editor).toHaveCount(0);
    await expect(page.getByText('已保存新修订，可撤销。',{exact:true})).toBeVisible();
    await expect(node).not.toHaveAttribute('data-revision-id',second);
    const third=(await node.getAttribute('data-revision-id'))!;
    const delivery={projectId,objectId,instanceId,revisionId:third};
    const actual=(await project({type:'htmlText',...delivery})).htmlText!;
    expect(actual.rowVersion).toBe(3);
    expect(actual.blocks[0].text).toBe(editedTitle);
    const stale=await page.evaluate(input=>window.morpho.project(input),{...delivery,type:'saveHtmlText' as const,
      revisionId:second,expectedRowVersion:2,edits:[{id:'title',text:editedTitle}]});
    expect(stale).toMatchObject({ok:false,error:{code:'conflict'}});
    expect((await project({type:'htmlText',...delivery})).htmlText).toEqual(actual);
    await expect(node.locator('canvas')).toBeVisible();

    await app.evaluate(({dialog},directory)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});
    },profile);
    const final=await preview(()=>node.getByRole('button',{name:'安全预览'}).click());
    await checkDeck(final,editedTitle);
    await hostShortcut(final,'E');
    const exportDialog=bench.getByRole('dialog',{name:'导出所选成果'});
    await exportDialog.getByRole('button',{name:'选择位置并导出'}).click();
    await expect(exportDialog.getByRole('status')).toContainText('已导出');
    const directory=(await readdir(profile)).find(name=>name.startsWith('Morpho 成果 - '))!;
    const folderEntry=join(profile,directory,'汇报','index.html');
    await exportDialog.getByRole('button',{name:'关闭',exact:true}).click();
    const zipPath=join(profile,'original.zip');
    await app.evaluate(({dialog},file)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:file});},zipPath);
    await page.evaluate(()=>window.morpho.preferences({type:'setLocale',locale:'en'}));
    await app.evaluate(({BrowserWindow})=>{
      const original=BrowserWindow.prototype.setMenu;
      BrowserWindow.prototype.setMenu=function(menu) {
        if (menu) Reflect.set(this,'labels',menu.items[0]?.submenu?.items.map(item=>item.label));
        return original.call(this,menu);
      };
    });
    const oldPreview=await preview(()=>ai.getByRole('button',{name:'Preview deliverable'}).first().click());
    const host=await app.browserWindow(oldPreview);
    expect(await host.evaluate(win=>win.getTitle())).toMatch(/^Deliverable preview · /);
    if(process.platform!=='darwin') expect(await host.evaluate(win=>Reflect.get(win,'labels'))).toEqual([
      'Ask AI','Edit text','Open in browser','Export','Full screen (F11)','Close (Esc)'
    ]);
    await expect(oldPreview.getByRole('heading',{name:'第一页原稿'})).toBeVisible();
    await app.evaluate(({dialog,shell})=>{
      dialog.showMessageBox=async(...args:unknown[])=>{
        Reflect.set(dialog.showMessageBox,'options',args.at(-1));
        return {response:1,checkboxChecked:false};
      };
      shell.openPath=async path=>{Reflect.set(shell.openPath,'requested',path);return '';};
    });
    await hostShortcut(oldPreview,'B');
    const browserTarget=()=>app!.evaluate(({shell})=>Reflect.get(shell.openPath,'requested') as string|undefined);
    await expect.poll(browserTarget).toMatch(/index\.html$/);
    expect(await app.evaluate(({dialog})=>Reflect.get(dialog.showMessageBox,'options'))).toMatchObject({
      buttons:['Cancel','Open in browser'],detail:expect.stringContaining('outside the Morpho preview sandbox')
    });
    await page.evaluate(()=>window.morpho.preferences({type:'setLocale',locale:'zh-CN'}));
    const entryPath=(await browserTarget())!;
    expect(await readFile(entryPath,'utf8')).toContain('第一页原稿');
    expect(await readFile(join(dirname(entryPath),'media','sketch.png'))).toEqual(original);
    await hostShortcut(oldPreview,'E');
    await exportDialog.getByLabel('输出格式').selectOption('zip');
    await exportDialog.getByRole('button',{name:'选择位置并导出'}).click();
    await expect(exportDialog.getByRole('status')).toContainText('已导出');
    const zip=await openPromise(zipPath,{lazyEntries:true,autoClose:false}),unpacked=join(profile,'unpacked');
    try {
      for await (const entry of zip.eachEntry()) {
        const destination=join(unpacked,entry.fileName);
        await mkdir(dirname(destination),{recursive:true});
        await writeFile(destination,await buffer(await zip.openReadStreamPromise(entry)));
      }
    } finally {zip.close();}
    const zipEntry=join(unpacked,'汇报','index.html');
    for(const [file,title] of [[folderEntry,editedTitle],[zipEntry,'第一页原稿']]) {
      expect(await readFile(join(dirname(file),'media','sketch.png'))).toEqual(original);
      expect(await readFile(join(dirname(file),'styles','deck.css'),'utf8')).toBe(css);
      const offline=app.waitForEvent('window');
      await app.evaluate(async ({BrowserWindow,session},target)=>{
        const isolated=session.fromPartition('offline-export-'+target);
        isolated.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(_request,reply)=>reply({cancel:true}));
        const browser=new BrowserWindow({show:false,webPreferences:{session:isolated,sandbox:true}});
        await browser.loadURL(target);
      },pathToFileURL(file).href);
      const browser=await offline;
      await checkDeck(browser,title);
      await browser.close();
    }
    const requests=fixture.requests.filter(request=>request.url==='/v1/responses');
    expect(requests).toHaveLength(8);
    expect(requests[0].body?.tools?.some(tool=>tool.name==='save_html_delivery')).toBe(false);
    expect(requests[1].body?.tools?.some(tool=>tool.name==='save_html_delivery')).toBe(true);
    await exportDialog.getByRole('button',{name:'关闭',exact:true}).click();
    await page.bringToFront();
    const thirdData=(await project({type:'revision',projectId,revisionId:third})).revision!;
    expect(thirdData.inputs.filter(i=>i.purpose==='previous_revision').map(i=>i.revisionId)).toEqual([second]);
    expect(thirdData.inputs.find(i=>i.revisionId===picture)?.media?.[0].assetId)
      .toBe(thirdData.assets.find(a=>a.role==='attachment:media/sketch.png')?.assetId);
    await bench.getByRole('button',{name:'演进',exact:true}).click();
    const graph=bench.getByTestId('evolution-view');
    await graph.getByRole('button',{name:'明细',exact:true}).click();
    await graph.locator(`[data-id="${old}"]`).click();
    await graph.getByRole('button',{name:'问 AI',exact:true}).click();
    await expect(ai.getByTestId('ai-ref-item')).toHaveAttribute('data-revision-id',old);
    await expect(ai.getByTestId('ai-ref-item')).toContainText('固定版本');
    fixture.tool('read_html_delivery',{objectId,revisionId:old});
    fixture.setText('Read the original deck');
    await composer.fill('读取原稿');
    await ai.getByRole('button',{name:'发送',exact:true}).click();
    await expect(ai.getByLabel('消息历史')).toContainText('Read the original deck');
    const wire=JSON.stringify(fixture.requests.at(-1)?.body?.input);
    expect(wire).toContain('第一页原稿');
    expect(wire).toContain('media/sketch.png');
    expect(wire).toContain('editable\\":false');
    await expect(node).toHaveAttribute('data-revision-id',third);

    await bench.getByRole('navigation',{name:'工作台视图'}).getByText('主画布',{exact:true}).click();
    const changeTitle = async (text:string) => {
      const win=await preview(()=>node.getByRole('button',{name:'安全预览'}).click());
      await hostShortcut(win,'T');
      await editor.getByLabel('第 1 页 · 文字 1').fill(text);
    };
    const reconnect = async () => {
      process.kill((await page.evaluate(()=>window.morpho.getRuntime())).pid);
      await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','disconnected');
      await page.getByRole('button',{name:'重新连接'}).click();
      await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
      await page.getByTestId('project-catalog').getByText('HTML Studio',{exact:true}).click();
    };
    const count = fixture.requests.length;
    await changeTitle('GR03 saved');
    await reconnect();
    const title = editor.getByLabel('第 1 页 · 文字 1');
    await expect(title).toHaveValue('GR03 saved');
    await editor.getByText('问 AI 修改').click();
    await editor.getByText('保存新修订并带入').click();
    await expect(editor).toHaveCount(0);
    await expect(node).not.toHaveAttribute('data-revision-id',third);
    const fourth=(await node.getAttribute('data-revision-id'))!;
    await expect(ai.getByTestId('ai-ref-item')).toHaveAttribute('data-revision-id',fourth);
    const updated = {...delivery,revisionId:fourth};
    expect((await project({type:'htmlText',...updated})).htmlText).toMatchObject({rowVersion:4,blocks:[{text:'GR03 saved'},{}]});
    await changeTitle('GR03 unsaved');
    const external = await project({type:'saveHtmlText',...updated,expectedRowVersion:4,edits:[{id:'title',text:'External head'}]});
    await reconnect();
    await expect(title).toHaveValue('GR03 unsaved');
    await expect(editor.getByText('保存新修订',{exact:true})).toBeDisabled();
    await editor.getByText('取消',{exact:true}).click();
    await editor.getByText('放弃修改',{exact:true}).click();
    await expect(node).toHaveAttribute('data-revision-id',external.revision!.id);
    expect(fixture.requests).toHaveLength(count);

    const close=page.getByRole('button',{name:'关闭标签：HTML Studio'});
    await close.click();
    await expect(close).toHaveCount(0);
    await page.getByTestId('project-catalog').getByRole('button',{name:'HTML Studio',exact:true}).click();
    await expect(node).toHaveAttribute('data-revision-id',external.revision!.id);
    expect(await cardGeometry()).toEqual(resized);
    const toolbar=bench.getByTestId('canvas-toolbar');
    await toolbar.getByRole('button',{name:'适应全画布'}).click();
    const canvasHost=bench.getByTestId('canvas-host');
    const transform=()=>canvasHost.locator('.react-flow__viewport').evaluate((el:HTMLElement)=>el.style.transform);
    const editMenu=bench.getByRole('menu');
    await node.locator('.m-topic-title').click({button:'right'});
    await expect(editMenu.getByRole('button',{name:'浏览器打开'})).toBeVisible();
    await editMenu.getByRole('button',{name:'修改文字'}).click();
    await expect(editor.getByLabel('第 1 页 · 文字 1')).toHaveValue('External head');
    await page.keyboard.press('Escape');
    await expect(editor).toHaveCount(0);
    await node.locator('.m-topic-title').click({button:'right'});
    await editMenu.getByRole('button',{name:'锁定',exact:true}).click();
    await expect(resizer).toHaveCount(0);
    await expect.poll(async()=>(await project({type:'canvas',projectId})).canvas!.nodes.find(n=>n.instanceId===instanceId)?.locked).toBe(true);
    await node.locator('.m-topic-title').click({button:'right'});
    await editMenu.getByRole('button',{name:'解锁',exact:true}).click();
    await expect(resizer).toBeVisible();
    const workTransform=await transform();
    await bench.getByRole('button',{name:'演示',exact:true}).click();
    const compose=bench.getByLabel('演示编排');
    await node.locator('.m-topic-title').click();
    await area.getByRole('button',{name:'设计评审',exact:true}).click();
    await compose.getByRole('button',{name:'开始演示'}).click();
    const player=bench.getByLabel('演示控制');
    await expect(player.getByRole('button',{name:'1 / 2'})).toBeVisible();
    await expect(node.getByRole('button',{name:'安全预览'})).toHaveCount(0);
    await player.getByRole('button',{name:'自由查看'}).click();
    await expect(node.locator('canvas')).toBeVisible();
    const freeTransform=await transform();
    const free=await preview(()=>node.locator('.m-topic-title').dblclick());
    await checkDeck(free,'External head');
    expect(await free.evaluate(()=>[typeof window.morpho,typeof window.require,typeof window.process]))
      .toEqual(['undefined','undefined','undefined']);
    await hostShortcut(free,'T');
    await expect(free.getByRole('heading',{name:'External head'})).toBeVisible();
    await expect(editor).toHaveCount(0);
    await hostShortcut(free,'Escape',[]);
    await expect.poll(()=>free.isClosed()).toBe(true);
    await expect(player.getByRole('button',{name:'返回演示'})).toBeVisible();
    await expect.poll(transform).toBe(freeTransform);
    await expect(resizer).toHaveCount(0);
    expect(await cardGeometry()).toEqual(resized);
    await player.getByRole('button',{name:'返回演示'}).click();
    await expect(player.getByRole('button',{name:'1 / 2'})).toBeVisible();
    await player.getByRole('button',{name:'下一步'}).click();
    await expect(player.getByRole('button',{name:'2 / 2'})).toBeVisible();
    await player.getByRole('button',{name:'退出演示'}).click();
    await expect.poll(transform).toBe(workTransform);
    expect(await cardGeometry()).toEqual(resized);
  } finally {
    await app?.close().catch(()=>{});
    await fixture.close();
    await projects.shutdown();
    await rm(profile,{recursive:true,force:true,maxRetries:3});
  }
});
