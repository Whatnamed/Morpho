import { test, expect, _electron as electron, type Locator } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeWorkbench, createProject } from './project-ui';
import { ProjectService } from '../src/backend/projects/service';
import { AssetService } from '../src/backend/assets/service';
import type { WorkspaceAction } from '../src/shared/projects';

test('PM-11 canvas organization, system clipboard, focus and isolated registered HTML', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged host acceptance');
  test.setTimeout(120_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm11-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const page = await app.firstWindow(),
      bench = activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);
    await createProject(page, 'Canvas11', true);
    await bench.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await bench.getByLabel('主题卡标题', { exact: true }).fill('材料');
    await bench.getByRole('button', { name: '保存修改' }).click();
    const nodes = bench.getByTestId('canvas-node');
    await expect(nodes.first()).toContainText('材料');
    await nodes.first().click();
    await page.keyboard.press('Control+c');
    await page.keyboard.press('Control+v');
    await expect(nodes).toHaveCount(2);
    await page.keyboard.press('Control+a');
    await bench.getByRole('button', { name: '更多', exact: true }).click();
    await bench.getByRole('button', { name: '包入分区' }).click();
    await expect(bench.locator('.m-group header')).toContainText('普通分区');
    await nodes.last().click();
    await page.keyboard.press('Control+h');
    await expect(nodes).toHaveCount(1);
    await bench.getByRole('button', { name: /^资料/ }).click();
    await bench.getByRole('tab', { name: /^隐藏/ }).click();
    await bench.getByRole('button', { name: '原位恢复' }).click();
    await expect(nodes).toHaveCount(2);
    await page.keyboard.press('Delete');
    await expect(nodes).toHaveCount(2);
    await bench.getByTestId('resources-panel').getByRole('button', { name: '收起', exact: true }).click();
    await expect(bench.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();
    await nodes.last().click();
    await bench.getByRole('button', { name: '详情', exact: true }).click();
    const details = bench.getByRole('complementary', { name: '对象详情' });
    await details.getByRole('button', { name: '来源与关联' }).click();
    await expect(details.getByRole('button', { name: '定位', exact: true })).toBeVisible();
    await expect(bench.locator('line[stroke-dasharray="6 4"]')).toHaveCount(1);
    await details.getByRole('button', { name: '概览' }).click();
    await expect(bench.locator('line[stroke-dasharray="6 4"]')).toHaveCount(0);
    const title = details.getByRole('textbox', { name: '显示名称' });
    await title.fill('独立副本');
    await title.press('Tab');
    await expect(nodes.last()).toContainText('独立副本');
    await expect(nodes.first()).toContainText('材料');
    await details.getByRole('button', { name: '来源与关联' }).click();
    const prior = details.getByRole('listitem').filter({ hasText: '修改前修订' });
    await prior.getByRole('button', { name: /历史详情/ }).click();
    await expect(details.getByRole('heading', { name: '材料' })).toBeVisible();
    await expect(details.getByRole('listitem').filter({ hasText: '材料 · source' })
      .getByRole('button', { name: '定位', exact: true })).toBeVisible();
    await details.getByRole('button', { name: '返回所选对象' }).click();
    await details.getByRole('button', { name: '概览' }).click();
    await bench.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(title).toHaveValue('材料');
    await title.press('Control+a');
    await title.press('I');
    await title.press('Backspace');
    await title.press('Alt+ArrowLeft');
    await expect(title).toBeFocused();
    await expect(title).toHaveValue('');
    await expect(nodes).toHaveCount(2);
    await title.fill('材料');
    await details.getByRole('button', { name: '来源与关联' }).click();
    await page.keyboard.press('i');
    await expect(details).toHaveCount(0);
    await expect(bench.getByTestId('canvas-host')).toBeFocused();
    await page.keyboard.press('i');
    await expect(details).toBeVisible();
    await expect(bench.locator('line[stroke-dasharray="6 4"]')).toHaveCount(0);
    await bench.getByTestId('selection-bar').getByRole('button', { name: '更多' }).click();
    await page.keyboard.press('Escape');
    await expect(bench.getByRole('menu')).toHaveCount(0);
    await expect(details).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(details).toHaveCount(0);
    await expect(bench.getByTestId('selection-bar')).toBeVisible();

    const entries = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!entries.ok) throw Error(entries.error.message);
    const project = entries.value.opened![0],
      dir = join(project.path, 'deliverables');
    await mkdir(dir, { recursive: true });
    const html =
      '<!doctype html><link rel="stylesheet" href="slides.css"><img alt="样片" src="sample.png"><button>第一页</button><script src="slides.js"></script>';
    await sharp({ create: { width: 12, height: 8, channels: 3, background: '#387' } })
      .png()
      .toFile(join(dir, 'sample.png'));
    await writeFile(join(dir, 'deck.html'), html);
    await writeFile(join(dir, 'slides.css'), 'button { color: rgb(1, 2, 3) }');
    await writeFile(
      join(dir, 'slides.js'),
      "document.querySelector('button').onclick=e=>e.target.textContent='第二页'"
    );
    await writeFile(join(dir, 'private.txt'), 'unregistered');
    await writeFile(join(dir, 'other.html'), '<h1>独立页面</h1>');
    await bench.getByRole('button', { name: /^资料/ }).click();
    await bench.getByRole('tab', { name: /^文件/ }).click();
    await bench.getByRole('button', { name: '刷新文件' }).click();
    async function register(name: string, attachments: boolean) {
      await bench
        .getByTestId('project-files-list')
        .locator('li')
        .filter({ hasText: name })
        .getByRole('button', { name: '放上画布' })
        .click();
      const form = bench.getByRole('dialog', { name: '登记 HTML 交付物' });
      if (attachments) {
        await form.getByLabel(/slides.css/).check();
        await form.getByLabel(/slides.js/).check();
        await form.getByLabel(/sample.png/).check();
      }
      await form.getByRole('button', { name: '建立交付物' }).click();
      await expect(form).toHaveCount(0);
    }
    await register('deck.html', true);
    const projected = await page.evaluate(projectId => window.morpho.project({ type: 'canvas', projectId }), project.id);
    expect(projected).toMatchObject({ ok: true, value: { canvas: { nodes: expect.arrayContaining([
      expect.objectContaining({ content: expect.objectContaining({ title: 'deck.html' }), sectionId: expect.any(String), stackId: null })
    ]) } } });
    await register('other.html', false);
    await bench.getByTestId('resources-panel').getByRole('button', { name: '收起', exact: true }).click();
    async function preview(name: string) {
      const [preview] = await Promise.all([
        app.waitForEvent('window'),
        bench
          .getByTestId('canvas-node')
          .filter({ hasText: name })
          .getByRole('button', { name: '安全预览' })
          .click({ timeout: 5000 })
      ]);
      await preview.waitForURL('morpho-delivery://**');
      return preview;
    }
    const first = await preview('deck.html');
    expect(await first.getByRole('img', { name: '样片' }).evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(
      12
    );
    await expect(first.getByRole('button')).toHaveCSS('color', 'rgb(1, 2, 3)');
    await first.getByRole('button').click();
    await expect(first.getByRole('button')).toHaveText('第二页');
    expect(await first.evaluate(() => [typeof window.morpho, typeof window.require, typeof window.process])).toEqual([
      'undefined',
      'undefined',
      'undefined'
    ]);
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('loopback unavailable');
    for (const url of [
      'http://127.0.0.1:' + address.port,
      'private.txt',
      '../private.txt',
      '%2e%2e/private.txt',
      'file:///unregistered',
      'morpho-asset://original/x/y'
    ]) {
      expect(
        await first.evaluate(async (url) => {
          try {
            return (await fetch(url)).ok;
          } catch {
            return false;
          }
        }, url)
      ).toBe(false);
    }
    expect(await first.evaluate(() => window.open('about:blank') === null)).toBe(true);
    const url = first.url();
    await first.evaluate(() => {
      location.href = 'https://example.invalid';
    });
    expect(first.url()).toBe(url);
    expect(requests).toBe(0);
    const partition = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => [w.webContents.session.isPersistent(), w.webContents.getURL()])
    );
    expect(
      partition.some(([persistent, url]) => persistent === false && String(url).startsWith('morpho-delivery:'))
    ).toBe(true);
    await Promise.all([
      first.waitForEvent('close'),
      app.evaluate(({ BrowserWindow }, url) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!;
        win.focus();
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      }, url)
    ]);
    await expect(bench.getByTestId('canvas-node').filter({ hasText: 'deck.html' }).locator('canvas')).toBeVisible();
    const second = await preview('other.html');
    await expect(second.getByRole('heading')).toHaveText('独立页面');
    expect(new URL(second.url()).host).not.toBe(new URL(url).host);
    await Promise.all([
      second.waitForEvent('close'),
      bench.getByRole('button', { name: '关闭项目', exact: true }).click()
    ]);
    expect(await readFile(join(dir, 'deck.html'), 'utf8')).toBe(html);
  } finally {
    await app.close();
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('PM-11 persists stack and section member positions, isolates two projects and restores navigation', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Full organization scenario uses built and packaged hosts');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm11-stack-')),
    packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  try {
    const page = await app.firstWindow(),
      bench = activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    async function pick(paths: string[]) {
      await app.evaluate(({ dialog }, filePaths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths });
      }, paths);
    }
    await pick([profile]);
    await createProject(page, '组织 A', true);
    const paths = [];
    for (let i = 0; i < 3; i++) {
      const path = join(profile, 'image' + i + '.png');
      await sharp({ create: { width: 80, height: 60, channels: 3, background: '#368' } })
        .png()
        .toFile(path);
      paths.push(path);
    }
    await pick(paths);
    await bench.getByRole('button', { name: '导入', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    const host = bench.getByTestId('canvas-host');
    await expect(bench.getByRole('button', { name: '收成叠卡', exact: true })).toBeVisible();
    await host.focus();
    await page.keyboard.press('Control+Shift+g');
    const stack = bench
      .locator('.m-group')
      .filter({ has: page.getByRole('button', { name: '图片叠卡', exact: true }) });
    await expect(stack.getByText('1/3')).toBeVisible();
    await expect(bench.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();
    await page.keyboard.press('Control+Shift+g');
    await expect(stack).toHaveCount(0);
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    await bench.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(stack.getByText('1/3')).toBeVisible();
    await stack.getByText('1/3').click();
    await expect(stack.getByText('2/3')).toBeVisible();
    await stack.getByRole('button', { name: '设为主显' }).click();
    await stack.getByRole('button', { name: '展开' }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(3);
    const member=(index:number)=>bench.getByTestId('canvas-node').filter({hasText:'image'+index});
    await member(0).locator('.m-node-caption').click();
    await bench.getByRole('button',{name:'详情',exact:true}).click();
    const details=bench.getByRole('complementary',{name:'对象详情'});
    await details.getByRole('button',{name:'来源与关联'}).click();
    await details.getByRole('button',{name:/image2/}).click();
    await expect(member(2)).toHaveClass(/is-selected/);
    await expect(member(0)).not.toHaveClass(/is-selected/);
    await expect(member(1)).not.toHaveClass(/is-selected/);
    await bench.getByRole('button',{name:/^问 AI \(/}).click();
    const draft=bench.getByRole('textbox',{name:'问 AI 输入'});
    await draft.fill('Image I');
    await draft.press('Alt+ArrowLeft');
    await expect(draft).toHaveValue('Image I');
    await expect(member(2)).toHaveClass(/is-selected/);
    await draft.press('Escape');
    await expect(draft).toHaveCount(0);
    await expect(member(2)).toHaveClass(/is-selected/);
    await host.press('Alt+ArrowLeft');
    await expect(member(0)).toHaveClass(/is-selected/);
    await details.getByRole('button',{name:'关闭',exact:true}).click();
    await expect(bench.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();
    await bench.getByTestId('canvas-host').focus();
    await page.keyboard.press('Control+a');
    await bench.getByRole('button', { name: '更多', exact: true }).click();
    await bench.getByRole('button', { name: '包入分区' }).click();
    const frame = bench.getByRole('button', { name: '普通分区', exact: true });
    const id = (await bench.getAttribute('data-project-id'))!;
    const canvas = () =>
      page.evaluate(async (id) => {
        const r = await window.morpho.project({ type: 'canvas', projectId: id });
        if (!r.ok || !r.value.canvas) throw Error('Missing canvas');
        return r.value.canvas;
      }, id);
    const original = await canvas();
    expect(original.nodes.every((n) => n.sectionId && n.stackId)).toBe(true);
    async function drag(alt: boolean) {
      const box = (await frame.boundingBox())!;
      if (alt) await page.keyboard.down('Alt');
      await page.mouse.move(box.x + 8, box.y + 8);
      await page.mouse.down();
      await page.mouse.move(box.x + 48, box.y + 38, { steps: 5 });
      await page.mouse.up();
      if (alt) await page.keyboard.up('Alt');
    }
    await drag(false);
    await expect.poll(async () => (await canvas()).nodes[0].geometry.x).toBe(original.nodes[0].geometry.x + 40);
    const moved = await canvas();
    expect(moved.nodes.every((n, i) => n.geometry.y === original.nodes[i].geometry.y + 30)).toBe(true);
    await drag(true);
    await expect
      .poll(async () => (await canvas()).groups!.find((g) => g.kind === 'section')!.geometry.x)
      .toBe(moved.groups!.find((g) => g.kind === 'section')!.geometry.x + 40);
    expect((await canvas()).nodes).toEqual(moved.nodes);
    await bench.getByRole('button', { name: '撤销', exact: true }).click();
    await bench.getByRole('button', { name: '撤销', exact: true }).click();
    await expect.poll(async () => (await canvas()).nodes[0].geometry.x).toBe(original.nodes[0].geometry.x);
    await host.focus();
    await page.keyboard.press('s');
    const box = (await host.boundingBox())!;
    await page.mouse.move(box.x + 15, box.y + 90);
    await page.mouse.down();
    await page.mouse.move(box.x + 105, box.y + 155, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await canvas()).groups!.filter(g => g.kind === 'section').length).toBe(2);
    await expect(bench.locator('.m-group.section.selected')).toHaveCount(1);
    await expect(bench.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();
    await expect(host).toBeFocused();
    await page.keyboard.press('Control+Shift+g');
    expect((await canvas()).groups!.filter(g => g.kind === 'section')).toHaveLength(2);
    await page.evaluate(() => {
      window.confirm = message => { Reflect.set(window,'removeGroupQuestion',message);return false; };
    });
    await page.keyboard.press('Shift+Delete');
    expect(await page.evaluate(()=>Reflect.get(window,'removeGroupQuestion'))).toContain('全部成员');
    expect((await canvas()).groups!.filter(g => g.kind === 'section')).toHaveLength(2);
    await page.keyboard.press('Backspace');
    await expect.poll(async () => (await canvas()).groups!.filter(g => g.kind === 'section').length).toBe(1);
    expect((await canvas()).nodes).toHaveLength(3);
    await page.keyboard.press('Control+l');
    const aiInput = bench.getByRole('textbox', { name: '问 AI 输入' });
    await expect(aiInput).toBeFocused();
    await host.focus();
    await page.keyboard.press('Control+l');
    await expect(aiInput).toBeFocused();
    await page.keyboard.press('Control+l');
    await expect(aiInput).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(aiInput).toHaveCount(0);
    await bench.getByRole('button', { name: '主页', exact: true }).click();
    await pick([profile]);
    await createProject(page, '组织 B', true);
    await expect(bench.getByRole('button', { name: '撤销', exact: true })).toBeDisabled();
    await expect(bench.getByRole('button', { name: '重做', exact: true })).toBeDisabled();
    await bench.getByTestId('canvas-host').focus();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Delete');
    await expect(bench.getByTestId('canvas-node')).toHaveCount(0);
    expect((await canvas()).nodes).toHaveLength(3);
    await page
      .getByRole('navigation', { name: '应用导航' })
      .getByRole('button', { name: '组织 A', exact: true })
      .click();
    await expect(frame).toBeVisible();
    await bench.getByRole('button', { name: /^资料/ }).click();
    await bench.getByRole('tab', { name: /^内容/ }).click();
    await bench.getByRole('button', { name: '定位摆放' }).first().click();
    await bench.getByRole('button', { name: '返回上一位置' }).click();
    await expect(bench.getByRole('tab', { name: /^内容/ })).toBeVisible();
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('GR-07a reframes a real section and carries its new hidden, locked and stacked members', async ({}, info) => {
  test.skip(info.project.name==='dev','Built and packaged canvas gesture acceptance');
  const profile=await mkdtemp(join(tmpdir(),'morpho-gr07a-section-')),data=join(profile,'catalog');
  const projects=new ProjectService(data);
  let app;
  try {
    const created=await projects.request({type:'create',parent:profile,name:'Frame Studio'});
    if (!created.ok) throw new Error(created.error.message);
    const projectId=created.value.project!.id;
    const {workspace}=projects.context(projectId);
    const source=join(profile,'sample.png');
    await sharp({create:{width:120,height:80,channels:3,background:'#538'}}).png().toFile(source);
    const {asset}=await new AssetService(projects).publish(projectId,source,'sample.png','.morpho/snapshots');
    const section='00000000-0000-4000-8000-000000000001',stack='00000000-0000-4000-8000-000000000002';
    const overlap=randomUUID(),delivery=randomUUID();
    const geometry={x:60,y:170,width:240,height:235,order:2};
    const card=(title:string,x:number,y:number)=> {
      const instanceId=randomUUID(),objectId=randomUUID(),revisionId=randomUUID();
      const actions:WorkspaceAction[]=[
        {type:'create',kind:'image',objectId,revisionId,content:{version:1,title,text:''},assets:[{role:'entry',assetId:asset.id}],inputs:[]},
        {type:'place',instanceId,objectId,geometry:{x,y,width:70,height:65,order:3}}
      ];
      return {instanceId,actions};
    };
    const old=card('Original',90,225), single=card('Hidden and locked',386,225);
    const a=card('Stack left',400,310), b=card('Stack right',585,310);
    const fixed=card('Fixed delivery',540,225);
    const fixedPlace=fixed.actions[1];
    if (fixedPlace.type!=='place'||fixed.actions[0].type!=='create') throw new Error('Invalid fixture');
    workspace.execute({type:'batch',actions:[
      {type:'group',groupId:section,kind:'section',title:'Working area',geometry},
      ...old.actions,
      {type:'group',groupId:overlap,kind:'section',title:'Existing area',geometry:{x:45,y:210,width:140,height:155,order:1}},
      {type:'group',groupId:delivery,kind:'section',delivery:true,title:'Delivery area',geometry:{x:524,y:194,width:116,height:136,order:4}},
      {type:'group',groupId:stack,kind:'stack',title:'Images together',geometry:{x:440,y:300,width:100,height:99,order:5}},
      ...single.actions,...a.actions,...b.actions,fixed.actions[0],{...fixedPlace,fixedRevisionId:fixed.actions[0].revisionId},
      {type:'organize',instanceId:single.instanceId,expectedRowVersion:1,locked:true,hidden:true},
      ...[a,b].map(({instanceId})=>({type:'organize' as const,instanceId,expectedRowVersion:1,stackId:stack}))
    ]},undefined,{deliveryPlacements:new Map([[fixed.instanceId,delivery]])});
    await projects.shutdown();
    const packaged=info.project.name==='packaged';
    app=await electron.launch({...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
      args:[...(packaged?[]:['.']),'--user-data-dir='+profile],env:{...process.env,MORPHO_DATA_DIRECTORY:data,ELECTRON_RENDERER_URL:''}});
    const page=await app.firstWindow(),bench=activeWorkbench(page);
    await page.getByRole('button',{name:'Frame Studio',exact:true}).click();
    const canvas=()=>page.evaluate(async projectId=>{
      const result=await window.morpho.project({type:'canvas',projectId});
      if (!result.ok || !result.value.canvas) throw new Error('Missing canvas');
      return result.value.canvas;
    },projectId);
    const space=bench.locator('.m-group.section').filter({has:page.getByRole('button',{name:'Working area',exact:true})});
    const title=space.getByRole('button',{name:'Working area',exact:true});
    await expect(title).toBeVisible();
    const before=await canvas();
    const initial=(await space.boundingBox())!;
    const zoom=initial.width/geometry.width;
    const drag=async (handle:Locator,dx:number,dy:number,alt=false)=>{
      await handle.click({trial:true});
      const box=(await handle.boundingBox())!;
      const x=box.x+box.width/2,y=box.y+box.height/2;
      if (alt) await page.keyboard.down('Alt');
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx*zoom,y+dy*zoom,{steps:5});
      await page.mouse.up();
      if (alt) await page.keyboard.up('Alt');
    };
    let state=before;
    const snapshotMembers=async ()=>{
      state=await canvas();
      return [old,single,a,b,fixed].map(({instanceId})=>state.nodes.find(n=>n.instanceId===instanceId)?.sectionId);
    };
    await drag(title,320,0,true);
    await expect.poll(snapshotMembers).toEqual([overlap,section,section,section,delivery]);
    await expect(space).toHaveCSS('left','380px');
    expect(state.nodes.map(n=>n.geometry)).toEqual(before.nodes.map(n=>n.geometry));
    expect(state.nodes.find(n=>n.instanceId===fixed.instanceId)).toEqual(before.nodes.find(n=>n.instanceId===fixed.instanceId));
    await drag(title,28,24);
    await expect.poll(async()=>(await canvas()).nodes.find(n=>n.instanceId===single.instanceId)?.geometry.x).toBe(414);
    await expect(space).toHaveCSS('left','408px');
    const carried=await canvas();
    for (const item of [single,a,b]) {
      const prior=before.nodes.find(n=>n.instanceId===item.instanceId)!;
      expect(carried.nodes.find(n=>n.instanceId===item.instanceId)?.geometry).toEqual({...prior.geometry,x:prior.geometry.x+28,y:prior.geometry.y+24});
    }
    expect(carried.groups?.find(g=>g.id===stack)?.geometry.x).toBe(468);
    expect(carried.nodes.find(n=>n.instanceId===old.instanceId)?.geometry.x).toBe(90);
    const resize=space.getByRole('button',{name:'调整分区大小'});
    await drag(resize,-155,0);
    await expect.poll(snapshotMembers).toEqual([overlap,section,null,null,delivery]);
    await expect(space).toHaveCSS('width','100px');
    expect(state.nodes.map(n=>n.geometry)).toEqual(carried.nodes.map(n=>n.geometry));
    await bench.getByRole('button',{name:'撤销',exact:true}).click();
    await expect.poll(snapshotMembers).toEqual([overlap,section,section,section,delivery]);
    await expect(space).toHaveCSS('width','240px');
    await bench.getByRole('button',{name:'重做',exact:true}).click();
    await expect.poll(snapshotMembers).toEqual([overlap,section,null,null,delivery]);
    await expect(space).toHaveCSS('width','100px');
    await drag(resize,155,0);
    await expect.poll(snapshotMembers).toEqual([overlap,section,section,section,delivery]);

    // GR-08: Wrapping delivery members in a normal section or mixing them into a stack must not strip delivery membership.
    const fixedCard = bench.locator(`[data-instance-id="${fixed.instanceId}"]`);
    const oldCard = bench.locator(`[data-instance-id="${old.instanceId}"]`);
    await fixedCard.click({button:'right'});
    await bench.getByRole('button',{name:'包入分区',exact:true}).click();
    await expect(page.getByText('普通分区不影响已选用的交付区成员')).toBeVisible();
    expect((await canvas()).nodes.find(n=>n.instanceId===fixed.instanceId)?.sectionId).toBe(delivery);
    await fixedCard.click();
    await oldCard.click({modifiers:['Shift']});
    await bench.getByTestId('selection-bar').getByRole('button',{name:'收成叠卡',exact:true}).click();
    await expect(page.getByText('交付区成员不能与区外内容混成叠卡。')).toBeVisible();
    expect((await canvas()).nodes.find(n=>n.instanceId===fixed.instanceId)?.sectionId).toBe(delivery);
  } finally {
    await app?.close();
    await projects.shutdown();
    await rm(profile,{recursive:true,force:true,maxRetries:5});
  }
});
