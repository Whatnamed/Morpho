import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AssetService } from '../src/backend/assets/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import { MemoryService } from '../src/backend/memory/service';
import { ProjectService } from '../src/backend/projects/service';
import { PREVIOUS_REVISION_PURPOSE } from '../src/shared/projects';
import { canary, modelId, responseFixture } from './model-fixtures';
import { activeWorkbench,openSettingsWindow } from './project-ui';

test('PM-24 evolution keeps its own view and uses actual old pixels, memory, placements and sources',async({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged host acceptance');
  test.setTimeout(120_000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-pm24-ui-')), data=join(profile,'catalog');
  const fixture=await responseFixture(), projects=new ProjectService(data);
  let app:ElectronApplication|undefined;
  try {
    const created=await projects.request({type:'create',parent:profile,name:'Evolution Studio'});
    if(!created.ok)throw new Error(created.error.message);
    const projectId=created.value.project!.id;
    const {workspace,db}=projects.context(projectId);
    const assets=new AssetService(projects);
    const oldFile=join(profile,'Historic.jpg'), newFile=join(profile,'Current.png'), docFile=join(profile,'Original.md');
    await writeFile(oldFile,await sharp({create:{width:64,height:38,channels:3,background:'red'}}).jpeg().toBuffer());
    await writeFile(newFile,await sharp({create:{width:29,height:48,channels:3,background:'blue'}}).png().toBuffer());
    await writeFile(docFile,'# Original brief\n\nRed prototype required.');
    const [oldAsset,newAsset,docAsset]=await Promise.all([
      assets.publish(projectId,oldFile,'Historic.jpg','.morpho/snapshots'),
      assets.publish(projectId,newFile,'Current.png','.morpho/snapshots'),
      assets.publish(projectId,docFile,'Original.md','.morpho/snapshots')
    ]);
    const memory=new MemoryService(projects);
    expect(memory.request({type:'save',projectId,expectedVersion:0,content:'Original memory: red prototype.'}).ok).toBe(true);
    const memoryId=memory.get(projectId).revisionId!;
    expect(memory.request({type:'save',projectId,expectedVersion:1,content:'Current memory: blue prototype.'}).ok).toBe(true);
    const objectId=randomUUID(), old=randomUUID(), head=randomUUID(), instanceId=randomUUID(), child=randomUUID();
    const docId=randomUUID(), docRev=randomUUID(), docHead=randomUUID(), batchId=randomUUID(), sampleId=randomUUID(), sampleRev=randomUUID();
    const content=(title:string,text='')=>({version:1 as const,title,text});
    const geometry={x:10,y:20,width:220,height:150,order:0};
    workspace.execute({type:'batch',actions:[
      {type:'create',kind:'image',objectId,revisionId:old,content:content('Red historical JPEG'),assets:[{assetId:oldAsset.asset.id,role:'entry'}],inputs:[]},
      {type:'create',kind:'document',objectId:docId,revisionId:docRev,content:content('Original brief'),assets:[{assetId:docAsset.asset.id,role:'entry'}],inputs:[]},
      {type:'create',kind:'topic',objectId:randomUUID(),revisionId:child,content:content('Prior concept','Notes'),assets:[],
        inputs:[{revisionId:old,purpose:'source',intent:'sourced_from'}],
        memoryRef:{memoryRevisionId:memoryId,memoryVersion:1,coverage:'full',deliveredChars:30,totalChars:30}},
      {type:'create',kind:'topic',objectId:sampleId,revisionId:sampleRev,content:content('Unplaced exploration candidate'),assets:[],inputs:[]}
    ]});
    workspace.execute({type:'batch',actions:[
      {type:'edit',objectId,revisionId:head,expectedRowVersion:1,content:content('Blue current PNG'),assets:[{assetId:newAsset.asset.id,role:'entry'}],
        inputs:[{revisionId:old,purpose:PREVIOUS_REVISION_PURPOSE,intent:'derived_from'}]},
      {type:'edit',objectId:docId,revisionId:docHead,expectedRowVersion:1,content:content('Current brief'),assets:[],
        inputs:[{revisionId:docRev,purpose:PREVIOUS_REVISION_PURPOSE,intent:'derived_from'}]},
      {type:'place',objectId,instanceId,geometry}
    ]});
    db.prepare('INSERT INTO exploration_batches(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(batchId,'Prototype directions',190,191);
    db.prepare('INSERT INTO exploration_sources VALUES(?,?)').run(batchId,old);
    db.prepare('INSERT INTO exploration_items(object_id,batch_id,revision_id,position) VALUES(?,?,?,0)').run(sampleId,batchId,sampleRev);
    for (const [id,time] of [[old,100],[head,200],[child,140],[docRev,110],[sampleRev,190]] as const)
      db.prepare('UPDATE revision_activity SET created_at=? WHERE revision_id=?').run(time,id);
    await projects.shutdown();

    const config=new ModelConfigService(data);
    const provider=config.change({type:'provider',provider:{name:'P24 loopback',protocol:'openai-responses',baseUrl:fixture.baseUrl}}).providers[0];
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
    const page=await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const settings=await openSettingsWindow(page,app);
    const popup=app.waitForEvent('window');
    const saved=settings.evaluate(id=>window.morpho.credential({providerId:id,action:'enter'}),provider.id);
    const form=await popup;
    await form.getByLabel('API Key',{exact:true}).fill(canary);
    await form.getByLabel('仅当次使用').check();
    await form.getByRole('button',{name:'保存凭证'}).click();
    await saved;
    await settings.getByRole('button',{name:'关闭设置'}).click();

    await page.getByRole('button',{name:'Evolution Studio',exact:true}).click();
    const bench=activeWorkbench(page), canvas=bench.getByTestId('canvas-host');
    const graph=bench.getByTestId('evolution-view');
    const button=(name:string)=>bench.getByRole('button',{name,exact:true});
    const graphButton=(name:string)=>graph.getByRole('button',{name,exact:true});
    const node=(id:string)=>graph.locator(`[data-id="${id}"]`);
    const read=()=>page.evaluate(async id=>{
      const canvas=await window.morpho.project({type:'canvas',projectId:id});
      const evolution=await window.morpho.project({type:'evolution',projectId:id});
      if(!canvas.ok||!evolution.ok)throw new Error('Missing project projection');
      return {canvas:canvas.value.canvas!,graph:evolution.value.evolution!,view:evolution.value.evolutionView};
    },projectId);
    await expect(canvas.getByTestId('canvas-node')).toHaveCount(1);
    const before=await read();
    await button('演进').click();
    await expect(graphButton('自动')).toHaveAttribute('aria-pressed','true');
    await expect(node(old)).toBeVisible();
    expect(fixture.requests).toHaveLength(0);
    for(let index=0;index<5;index++) await graph.getByRole('button',{name:'放大',exact:true}).click();
    await expect.poll(async()=>(await read()).view?.detail).toBe(true);
    await graphButton('适应画面').click();
    await expect.poll(async()=>(await read()).view?.viewport?.zoom ?? Infinity).toBeLessThanOrEqual(.8);
    await graphButton('明细').click();
    await node(old).dblclick();
    const viewer=bench.getByTestId('image-viewer');
    await expect(viewer).toBeVisible();
    await expect.poll(()=>viewer.locator('img').first().evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(64);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(node(old).locator('article')).toHaveAttribute('data-selected','true');
    await graphButton('定位当前版本').click();
    await expect(canvas).toBeVisible();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(node(old).locator('article')).toHaveAttribute('data-selected','true');
    await node(head).click({modifiers:['Control']});
    await graphButton('对比所选 (2)').click();
    await expect(viewer).toHaveAttribute('data-mode','compare');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await graphButton('清空选区').click();

    await node(docHead).click();
    await graphButton('展开修订').click();
    await node(docRev).dblclick();
    await expect(bench.getByTestId('document-reader')).toContainText('Red prototype required.');
    await page.keyboard.press('Escape');
    await expect(node(docRev).locator('article')).toHaveAttribute('data-selected','true');
    await node(child).click();
    await graphButton('记忆 v1').click();
    await expect(graph.getByLabel('历史记忆正文')).toContainText('Original memory: red prototype.');
    await graphButton('关闭历史记忆').click();
    await graphButton('时间轴').click();
    await graph.getByLabel('演进时间点').press('Home');
    await expect(node(head).locator('article')).toHaveAttribute('data-future','true');
    await graphButton('回到当前').click();
    await graph.getByText('探索',{exact:true}).click();
    await graphButton('Prototype directions').click();
    await expect(bench.locator('.m-exploration-tray')).toContainText('Unplaced exploration candidate');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(graph).toBeVisible();
    expect((await read()).canvas.nodes).toEqual(before.canvas.nodes);
    expect((await read()).graph.batches[0].items[0].promotedAt).toBeNull();

    await node(old).click();
    const polish=async()=>{
      const display=graph.getByText('显示',{exact:true}).locator('..');
      if(!await display.evaluate(element=>(element as HTMLDetailsElement).open))await display.locator('summary').click();
      await graphButton('润色脉络标题').click();
      await bench.getByRole('dialog',{name:'润色脉络标题'}).getByRole('button',{name:'确认调用模型'}).click();
    };
    fixture.setText(JSON.stringify({titles:{[old]:'Red trimmed'},edges:{}}));
    await polish();
    await expect(node(old)).toContainText('Red trimmed');
    await polish();
    await expect(graph.getByText('已更新展示标签。')).toBeVisible();
    expect(fixture.requests).toHaveLength(1);
    expect(JSON.stringify(fixture.requests[0].body)).not.toMatch(/image_url|Original memory|Current memory/);
    expect((await read()).graph.nodes.find(n=>n.id===old)?.title).toBe('Red historical JPEG');
    await node(head).click();
    fixture.setText(JSON.stringify({titles:{[randomUUID()]:'Unknown'},edges:{}}));
    await polish();
    await expect(graph.getByText(/未知修订或关系/)).toBeVisible();
    await expect(node(head)).toContainText('Blue current PNG');

    fixture.setText();
    fixture.tool('create_topic',{title:'From the red revision',text:'Historical input',x:500,y:280,sources:[old]});
    await node(old).click();
    await graphButton('问 AI').click();
    const ai=bench.getByTestId('ask-ai-panel');
    await expect(ai.getByTestId('ai-ref-list')).toContainText('Red historical JPEG');
    await ai.getByLabel('问 AI 输入',{exact:true}).fill('Create a new topic based on this exact revision.');
    await ai.getByRole('button',{name:'发送',exact:true}).click();
    await expect(ai.getByLabel('消息历史')).toContainText('已完成');
    await expect.poll(async()=>{const current=await read();
      const result=current.graph.nodes.find(n=>n.title==='From the red revision');
      return current.graph.edges.find(edge=>edge.targetId===result?.id)?.revisionId;
    }).toBe(old);
    expect(fixture.requests.slice(2).some(call=>JSON.stringify(call.body).includes('原图 64×38'))).toBe(true);
    await expect.poll(async()=>(await read()).view?.selection).toEqual([old]);
    await graphButton('放上画布').click();
    await expect.poll(async()=>(await read()).canvas.nodes.some(n=>n.fixedRevisionId===old)).toBe(true);
    await button('关闭项目').click();
    await expect(bench).toHaveCount(0);
    await page.getByTestId('home-view').getByRole('button',{name:'Evolution Studio',exact:true}).click();
    await button('演进').click();
    await expect(graphButton('明细')).toHaveAttribute('aria-pressed','true');
    await expect(node(old).locator('article')).toHaveAttribute('data-selected','true');
    const after=await read();
    expect(after.canvas.nodes.find(n=>n.instanceId===instanceId)?.geometry).toEqual(geometry);
    expect(after.canvas.nodes.find(n=>n.instanceId===instanceId)?.revisionId).toBe(head);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]?.setSize(900,600));
    await expect(graph.getByRole('toolbar',{name:'演进工具'})).toBeInViewport();
  } finally {
    await app?.close();
    await projects.shutdown();
    await fixture.close();
    await rm(profile,{recursive:true,force:true});
  }
});
