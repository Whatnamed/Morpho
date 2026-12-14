import { createProject, openSettingsWindow } from './project-ui';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { ModelConfigService } from '../src/backend/config/model-config';
import { append } from '../src/backend/agent/store';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { endpoint, modelIds, paths, protocols, protocolFixture } from './protocol-fixture';
import { canary, httpProxy, modelId, responseFixture } from './model-fixtures';

async function enterKey(app: ElectronApplication, page: Page, temporary: boolean) {
  const passwordWindow = app.waitForEvent('window');
  await page.getByRole('button', { name: '录入凭证', exact: true }).click();
  const form = await passwordWindow;
  expect(await form.evaluate(() => typeof window.morpho)).toBe('undefined');
  const input = form.getByLabel('API Key', { exact: true });
  await expect(input).toHaveAttribute('type', 'password');
  await input.fill(canary);
  if (temporary) await form.getByLabel('仅当次使用').check();
  await form.getByRole('button', { name: '保存凭证' }).click();
  await expect(page.getByTestId('credential-status')).toContainText(temporary ? '仅当次使用' : '已加密保存');
}

async function noKeyInFiles(directory: string) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await noKeyInFiles(path);
    else expect((await readFile(path)).includes(Buffer.from(canary)), 'synthetic key found in ' + entry.name).toBe(false);
  }
}

test('PM-15 windows, independent drafts, explicit imports, IME, message sources and deletion', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'The dev runner checks the development utilityProcess.');
  test.setTimeout(150_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm15-'));
  const data = join(profile, 'catalog');
  const fixture = await responseFixture();
  const packaged = testInfo.project.name === 'packaged';
  let app: ElectronApplication | undefined;
  const source = join(profile, 'project brief.md');
  const launch = () => electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '' }
  });
  try {
    const config = new ModelConfigService(data);
    const provider = config.change({ type:'provider', provider:{
      name:'PM15 local', protocol:'openai-responses', baseUrl:fixture.baseUrl
    }}).providers[0];
    const model = { id:randomUUID(), providerId:provider.id, kind:'reasoning' as const, modelId:'pm15-vision',
      contextWindow:32000, maxOutputTokens:1024, supportsVision:true, supportsReasoning:true,
      thinkingLevels:['low' as const], supportsToolResultImages:false, promptCacheMode:'implicit' as const };
    const textModel = { ...model, id:randomUUID(), modelId:'pm15-text', supportsVision:false };
    config.change({ type:'model', model });
    config.change({ type:'model', model:textModel });
    config.change({ type:'defaults', defaults:{ ...config.read().defaults, chat:model.id } });
    config.change({ type:'network', network:{ mode:'direct' } });
    await writeFile(join(data,'preferences.json'), JSON.stringify({ version:1 }));
    await writeFile(source, '# Original source\n\nPM15 fixed reading bytes.');
    app = await launch();
    let page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog}, directory) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[directory] });
    }, profile);
    await createProject(page,'Conversation Studio',true);
    const settings = await openSettingsWindow(page, app);
    await enterKey(app,settings,false);
    await settings.getByRole('button',{name:'关闭设置',exact:true}).click();
    const panel = () => page.getByTestId('ask-ai-panel');
    const input = () => panel().getByLabel('问 AI 输入',{exact:true});
    const button = (name:string) => panel().getByRole('button',{name,exact:true});
    const current = () => panel().getByLabel('当前会话');
    const layout = async (name:string) => { await button('布局').click(); await button(name).click(); };
    await page.keyboard.press('Control+l');
    await expect(input()).toBeFocused();
    const first = await current().inputValue();
    const initial = (await panel().boundingBox())!;
    const drag = async (x:number,y:number,dx:number,dy:number) => {
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx,y+dy,{steps:5});
      await page.mouse.up();
    };
    const header = (await panel().getByTestId('ai-drag-handle').boundingBox())!;
    await drag(header.x+header.width/2,header.y+header.height/2,-90,-25);
    await expect.poll(async () => (await panel().boundingBox())!.x).toBeLessThan(initial.x-50);
    for (const [edge, dx, dy] of [['nw',8,8],['ne',-8,8],['sw',8,-8],['se',-8,-8],
      ['n',0,8],['s',0,-8],['e',-8,0],['w',8,0]] as const) {
      const rect = (await panel().boundingBox())!;
      const handle = (await panel().locator(`[data-resize-edge="${edge}"]`).boundingBox())!;
      await drag(handle.x+handle.width/2,handle.y+handle.height/2,dx,dy);
      const resized = (await panel().boundingBox())!;
      if (dx) expect(resized.width,edge).toBeLessThan(rect.width);
      if (dy) expect(resized.height,edge).toBeLessThan(rect.height);
    }
    const restored = (await panel().boundingBox())!;
    const body = (await page.locator('.m-workbench-body').boundingBox())!;
    const movedHeader = (await panel().getByTestId('ai-drag-handle').boundingBox())!;
    await drag(movedHeader.x+movedHeader.width/2,movedHeader.y+movedHeader.height/2,body.x+12-(movedHeader.x+movedHeader.width/2),0);
    await expect(panel()).toHaveAttribute('data-layout','dock-left');
    await layout('左半屏');
    await expect(panel()).toHaveAttribute('data-layout','half-left');
    await layout('全屏');
    await expect(panel().getByLabel('搜索会话名')).toBeVisible();
    await layout('自由浮窗');
    expect(await panel().boundingBox()).toEqual(restored);
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(940,650));
    await expect.poll(async () => {
      const area = (await page.locator('.m-workbench-body').boundingBox())!, rect = (await panel().boundingBox())!;
      return rect.x >= area.x && rect.y >= area.y && rect.x+rect.width <= area.x+area.width && rect.y+rect.height <= area.y+area.height;
    }).toBe(true);
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1280,800));
    await input().fill('独立草稿 A');
    await app.evaluate(({dialog}, path) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[path] });
    }, source);
    await button('添加内容').click();
    await button('本地文件').click();
    await expect(panel().getByTestId('ai-ref-item')).toContainText('整份文档');
    await expect(page.getByTestId('canvas-node')).toHaveCount(0);
    await button('添加内容').click();
    await panel().getByText('项目资源',{exact:true}).click();
    await panel().getByLabel('project brief.md',{exact:true}).check();
    await button('添加所选资源').click();
    await expect(panel().getByTestId('ai-ref-item')).toHaveCount(1);
    const dropped = join(profile,'dropped brief.md');
    await writeFile(dropped,'# Dropped into chat');
    const cdp = await page.context().newCDPSession(page);
    const position = (await input().boundingBox())!;
    const x = Math.round(position.x+position.width/2), y = Math.round(position.y+position.height/2);
    for (const type of ['dragEnter','dragOver','drop'] as const)
      await cdp.send('Input.dispatchDragEvent',{ type,x,y,data:{items:[],files:[dropped],dragOperationsMask:1} });
    await cdp.detach();
    await expect(panel().getByTestId('ai-ref-item')).toHaveCount(2);
    await expect(page.getByTestId('canvas-node')).toHaveCount(0);
    await button('移除 dropped brief.md').click();
    await button('新建会话').click();
    await expect(current()).not.toHaveValue(first);
    const second = await current().inputValue();
    await panel().getByLabel('对话模型').selectOption(textModel.id);
    await input().fill('第二会话草稿');
    await current().selectOption(first);
    await expect(input()).toHaveValue('独立草稿 A');
    await expect(panel().getByTestId('ai-ref-item')).toHaveCount(1);
    await expect(panel().getByLabel('对话模型')).toHaveValue('');

    await panel().getByLabel('发送快捷键').selectOption('ctrl-enter');
    await input().dispatchEvent('compositionstart');
    await input().press('Control+Enter');
    await input().dispatchEvent('compositionend');
    await input().press('Enter');
    expect(fixture.requests).toHaveLength(0);
    const projectId = (await page.getByTestId('project-workbench').getAttribute('data-project-id'))!;
    const files = await page.evaluate(projectId=>window.morpho.asset({type:'listFiles',projectId}),projectId);
    if (!files.ok) throw new Error(files.error);
    const file = files.value.files!.find(f=>f.name==='project brief.md')!;
    fixture.tool('read_material',{fileId:file.id,start:2,count:1});
    await input().press('Control+Enter');
    const history = () => panel().getByLabel('消息历史');
    await expect(history()).toContainText('已完成');
    expect(JSON.stringify(fixture.requests[1].body?.input)).toContain('PM15 fixed reading bytes');
    await input().press('Control+f');
    await panel().getByLabel('查找当前会话').fill('fixed reading bytes');
    await expect(history().locator('mark').first()).toBeVisible();
    await expect(history().getByText('已送达模型',{exact:true})).toBeVisible();
    await button('关闭查找').click();
    await history().getByRole('button',{name:/^查看来源 · 第/}).click();
    await expect(page.getByTestId('document-reader')).toContainText('PM15 fixed reading bytes');
    const readerSettings = await openSettingsWindow(page, app, () => page.keyboard.press('Control+,'));
    await readerSettings.getByRole('button', { name: '关闭设置' }).click();
    await expect(page.getByTestId('document-reader')).toContainText('PM15 fixed reading bytes');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(page.getByTestId('document-reader')).toHaveCount(0);
    await expect(input()).toHaveValue('');
    const viewport = page.locator('.react-flow__viewport');
    const transform = () => viewport.evaluate(node => (node as HTMLElement).style.transform);
    const originalWork = await transform();
    const canvas = (await page.locator('.m-canvas-host').boundingBox())!;
    await page.mouse.move(canvas.x+180,canvas.y+200);
    await page.mouse.wheel(0,-100);
    await expect.poll(transform).not.toBe(originalWork);
    await button('回到工作位置').click();
    await expect(panel()).toBeHidden();
    await expect.poll(transform).toBe(originalWork);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(panel()).toBeVisible();
    await expect.poll(transform).not.toBe(originalWork);
    const assistant = history().locator('article[data-entry-role=assistant]').filter({hasText:'fixture completed'}).first();
    await assistant.getByRole('button',{name:'复制',exact:true}).click();
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText())).toBe('fixture completed');
    await assistant.getByRole('button',{name:'放上画布',exact:true}).click();
    await expect(page.getByTestId('canvas-node')).toContainText('fixture completed');
    await assistant.getByRole('button',{name:'记入记忆',exact:true}).click();
    await expect(panel().getByTestId('memory-receipt')).toContainText('已显式记入项目记忆');

    const dbPath = join(profile,'Conversation Studio','.morpho','project.sqlite');
    const node = page.getByTestId('canvas-node');
    const objectId = (await node.getAttribute('data-object-id'))!, instanceId = (await node.getAttribute('data-instance-id'))!;
    const baseline = new DatabaseSync(dbPath,{readOnly:true});
    const revisionId = String(baseline.prepare('SELECT head_revision_id FROM objects WHERE id=?').get(objectId)?.head_revision_id);
    baseline.close();
    const starting = fixture.requests.length;
    fixture.tool('read_object',{objectId,instanceId});
    fixture.tool('read_material',{fileId:file.id,start:2,count:1});
    fixture.gateTool('edit_topic',{objectId,revisionId,expectedRowVersion:1,title:'拟议内容',text:'真实拟议修改'});
    const shortcut = panel().getByLabel('发送快捷键');
    await shortcut.selectOption('enter');
    await expect(shortcut).toHaveValue('enter');
    await input().fill('并发修改这张主题卡');
    await input().press('Shift+Enter');
    await expect(input()).toHaveValue('并发修改这张主题卡\n');
    expect(fixture.requests).toHaveLength(starting);
    await input().press('Enter');
    await expect.poll(() => fixture.requests.length).toBe(starting+3);
    expect(JSON.stringify(fixture.requests.at(-1)?.body?.input)).toContain('fixture completed');
    const edit = await page.evaluate(({projectId,objectId,revisionId}) => window.morpho.project({
      type:'command',projectId,command:{type:'batch',actions:[{
        type:'editText',objectId,revisionId,expectedRowVersion:1,title:'手动新版',text:'手动保存的当前内容'
      }]}
    }),{projectId,objectId,revisionId:randomUUID()});
    expect(edit).toMatchObject({ok:true});
    fixture.release();
    const compare = history().getByText('已有新版 · 对比 / 另存',{exact:true});
    await compare.click();
    await expect(history().getByText('手动保存的当前内容',{exact:true})).toBeVisible();
    await expect(history().getByText('真实拟议修改',{exact:true})).toBeVisible();
    await button('另存为独立主题卡').click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(2);
    await expect(page.getByTestId('canvas-node').filter({hasText:'手动新版'})).toBeVisible();
    await expect(page.getByTestId('canvas-node').filter({hasText:'拟议内容'})).toBeVisible();
    const separate=await page.evaluate(id=>window.morpho.project({type:'canvas',projectId:id}),projectId);
    if (!separate.ok) throw Error(separate.error.message);
    const copy=separate.value.canvas!.nodes.find(n=>n.content.title==='拟议内容')!;
    expect(copy.objectId).not.toBe(objectId);
    expect(copy.inputs).toContainEqual({revisionId,purpose:'编辑基线',intent:'derived_from'});
    expect(copy.inputs.some(i=>i.purpose==='previous_revision')).toBe(false);
    await writeFile(join(profile,'Conversation Studio',file.path),'# Original source\n\nReplaced bytes.');
    await history().getByRole('button',{name:/^查看来源 · 第/}).last().click();
    const oldSource = page.locator('.m-chat-source');
    await expect(oldSource).toContainText('原文件已变化');
    await expect(oldSource).toContainText('PM15 fixed reading bytes');
    await expect(oldSource).not.toContainText('Replaced bytes');
    await oldSource.getByRole('button',{name:'关闭来源'}).click();
    await shortcut.selectOption('ctrl-enter');
    await expect(shortcut).toHaveValue('ctrl-enter');
    await layout('贴靠左侧');
    await page.getByTestId('canvas-node').filter({hasText:'手动新版'}).click();
    await button('添加内容').click();
    await button('当前画布选区').click();
    await expect(panel().getByTestId('ai-ref-item')).toContainText('手动新版');
    await button('移除 手动新版').click();
    const transfer = await page.evaluateHandle(() => new DataTransfer());
    await page.getByTitle('拖到 AI 输入区').dispatchEvent('dragstart',{dataTransfer:transfer});
    await input().dispatchEvent('drop',{dataTransfer:transfer});
    await transfer.dispose();
    await expect(panel().getByTestId('ai-ref-item')).toContainText('手动新版');
    await button('移除 手动新版').click();

    const scrollBottom = () => history().evaluate(node => node.scrollHeight-node.clientHeight-node.scrollTop);
    const backToBottom = panel().getByRole('button',{name:/回到底部/});
    if (await backToBottom.isVisible()) await backToBottom.click();
    await expect.poll(scrollBottom).toBeLessThan(30);
    fixture.setMode('gate');
    const long = ('历史段落 PM15 '.repeat(16)+'\n').repeat(36);
    await input().fill(long);
    await input().press('Control+Enter');
    await expect(panel().getByTestId('chat-live')).toContainText('fixture ');
    await expect.poll(scrollBottom).toBeLessThan(30);
    await history().evaluate(node => { node.scrollTop=85; });
    await expect(panel().getByRole('button',{name:/回到底部/})).toBeVisible();
    fixture.setMode('normal'); fixture.release();
    await expect(panel().getByRole('button',{name:'有新消息 · 回到底部'})).toBeVisible();
    expect(await history().evaluate(node => node.scrollTop)).toBeLessThan(350);
    await panel().getByRole('button',{name:/回到底部/}).click();
    await expect.poll(scrollBottom).toBeLessThan(30);

    await current().selectOption(second);
    await expect(input()).toHaveValue('第二会话草稿');
    await layout('全屏');
    await panel().locator(`[data-session-id="${second}"]`).getByRole('button',{name:'重命名'}).click();
    await panel().getByLabel('新会话名').fill('独立 Draft B');
    await button('保存名称').click();
    await panel().getByLabel('搜索会话名').fill('独立 draft');
    await expect(panel().locator('[data-session-id]')).toHaveCount(1);
    await panel().getByLabel('搜索会话名').fill('');
    await panel().locator(`[data-session-id="${first}"]`).getByRole('button',{name:'删除',exact:true}).click();
    await button('确认删除').click();
    await expect(panel().locator(`[data-session-id="${first}"]`)).toHaveCount(0);
    await expect(current()).toHaveValue(second);
    await expect(input()).toHaveValue('第二会话草稿');
    const db = new DatabaseSync(dbPath,{readOnly:true});
    try {
      expect(db.prepare('SELECT deleted FROM sessions WHERE id=?').get(first)?.deleted).toBe(1);
      expect(db.prepare('SELECT * FROM session_entries WHERE sessionId=?').all(first)).toEqual([]);
      expect(db.prepare('SELECT source_excerpt FROM memory_revisions WHERE source_session_id=?').get(first)?.source_excerpt).toBe('fixture completed');
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { db.close(); }
    await page.getByRole('button',{name:'关闭项目',exact:true}).click();
    await expect(page.getByTestId('home-view')).toBeVisible();
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.getByTestId('project-catalog').getByRole('button',{name:'Conversation Studio',exact:true}).click();
    await expect(panel()).toHaveAttribute('data-layout','full');
    await expect(input()).toHaveValue('第二会话草稿');
    await expect(panel().getByLabel('对话模型')).toHaveValue(textModel.id);
    await expect(panel().getByLabel('发送快捷键')).toHaveValue('ctrl-enter');
    await expect(page.getByTestId('canvas-node')).toHaveCount(2);
  } finally {
    if (app && app.process().exitCode === null && app.process().signalCode === null) {
      const child = app.process();
      const exit = once(child,'exit');
      await app.evaluate(({app:host}) => { setImmediate(() => host.exit(0)); }).catch(() => child.kill());
      await exit;
    }
    await fixture.close();
    await rm(profile,{recursive:true,force:true});
  }
});

test('PM-15 attachments use adopted document and image bytes after the files change or go missing', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged attachment acceptance.');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm15-attachments-'));
  const data = join(profile, 'catalog');
  const fixture = await responseFixture();
  const packaged = info.project.name === 'packaged';
  let app: ElectronApplication | undefined;
  try {
    const config = new ModelConfigService(data);
    const provider = config.change({ type:'provider', provider:{ name:'Offline', protocol:'openai-responses', baseUrl:fixture.baseUrl } }).providers[0];
    const model = { id:randomUUID(), providerId:provider.id, kind:'reasoning' as const, modelId,
      contextWindow:32000, maxOutputTokens:1024, supportsVision:true, supportsReasoning:false,
      thinkingLevels:[], supportsToolResultImages:false, promptCacheMode:'implicit' as const };
    config.change({ type:'model', model });
    const textOnly = { ...model, id: randomUUID(), modelId: 'text-only', supportsVision: false };
    config.change({ type: 'model', model: textOnly });
    const missing = config.change({ type:'provider', provider:{ name:'No credential', protocol:'openai-completions', baseUrl:fixture.baseUrl } }).providers[1];
    config.change({ type:'model', model:{ ...model, id:randomUUID(), providerId:missing.id } });
    config.change({ type:'defaults', defaults:{ ...config.read().defaults, chat:model.id } });
    config.change({ type:'network', network:{ mode:'direct' } });
    app = await electron.launch({ ...(packaged ? { executablePath:resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args:[...(packaged ? [] : ['.']), '--user-data-dir='+profile],
      env:{ ...process.env, MORPHO_DATA_DIRECTORY:data, ELECTRON_RENDERER_URL:'' } });
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog}, directory) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[directory] });
    }, profile);
    await createProject(page, 'Attachment Versions', true);
    const settings = await openSettingsWindow(page, app);
    await enterKey(app, settings, true);
    await settings.getByRole('button',{ name:'关闭设置', exact:true }).click();

    const bench = page.getByTestId('project-workbench');
    const projectId = (await bench.getAttribute('data-project-id'))!;
    const root = join(profile,'Attachment Versions');
    const documentPath = join(root,'brief.md'), imagePath = join(root,'reference.png');
    const writeVersion = async (text: string, width: number) => {
      await writeFile(documentPath, text);
      await sharp({ create:{ width, height:18, channels:3, background:'#344d7b' } }).png().toFile(imagePath);
    };
    await writeVersion('Source V1', 19);
    const seed = [
      { name:'brief.md', title:'Adopted brief', kind:'document', objectId:randomUUID() },
      { name:'reference.png', title:'Adopted image', kind:'image', objectId:randomUUID() }
    ] as const;
    const bound = await page.evaluate(async ({ projectId, seed }) => {
      const scan = await window.morpho.asset({ type:'scan', projectId });
      if (!scan.ok) throw new Error(scan.error);
      const bound = seed.map(item => ({ ...item, fileId:scan.value.files!.find(file => file.name === item.name)!.id }));
      const change = await window.morpho.project({ type:'command', projectId, command:{ type:'batch', actions:bound.map(item => ({
        type:'create', kind:item.kind, objectId:item.objectId, revisionId:crypto.randomUUID(),
        content:{ version:1, title:item.title, text:'' }, inputs:[], assets:[], files:[{ fileId:item.fileId, role:'source' }]
      })) } });
      if (!change.ok) throw new Error(change.error.message);
      return bound;
    }, { projectId, seed });
    const adoptedText = 'Adopted V2 document bytes';
    const adoptedDocumentVersion = createHash('sha256').update(adoptedText).digest('hex');
    await writeVersion(adoptedText, 31);
    const adopted = await page.evaluate(async ({ projectId, bound }) => {
      for (const { objectId, fileId } of bound) {
        const version = await window.morpho.asset({ type:'fileVersion', projectId, fileId });
        if (!version.ok) throw new Error(version.error);
        const binding = version.value.fileVersion!.bindings.find(item => item.objectId === objectId)!;
        const result = await window.morpho.asset({ type:'adopt', projectId, fileId, objectId, expectedRowVersion:binding.rowVersion,
          sha256:version.value.fileVersion!.current!.sha256 });
        if (!result.ok) throw new Error(result.error);
      }
      const result = await window.morpho.project({ type:'canvas', projectId });
      if (!result.ok) throw new Error(result.error.message);
      return bound.map(item => {
        const content = result.value.canvas!.contents.find(content => content.objectId === item.objectId)!;
        return { ...item, revisionId:content.headRevisionId, assetId:content.primaryAsset!.id };
      });
    }, { projectId, bound });
    const [doc, image] = adopted;
    await writeVersion('Different V3 bytes on disk', 57);

    const panel = bench.getByTestId('ask-ai-panel');
    const input = panel.getByLabel('问 AI 输入');
    const button = (name: string) => panel.getByRole('button',{ name, exact:true });
    const refs = panel.getByTestId('ai-ref-item');
    const checkAttachments = async () => {
      await expect(refs).toHaveCount(2);
      const thumbnail = refs.filter({ hasText:image.title }).locator('img');
      await expect(thumbnail).toHaveAttribute('src', `morpho-asset://thumb/${projectId}/${image.assetId}`);
      await expect.poll(() => thumbnail.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(31);
      await button(doc.title).click();
      const reader = bench.getByTestId('document-reader');
      await expect(reader).toContainText(adoptedText);
      await expect(reader).toContainText('固定版本');
      await reader.getByRole('button',{ name:'关闭查看', exact:true }).click();
      await button(image.title).click();
      const viewer = bench.getByTestId('image-viewer');
      const preview = viewer.locator('img');
      await expect.poll(() => preview.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(31);
      await viewer.getByRole('button',{ name:'关闭查看', exact:true }).click();
      await expect(viewer).toHaveCount(0);
      await page.keyboard.press('Control+l');
      await expect(input).toBeFocused();
    };
    const openPicker = async () => {
      await button('添加内容').click();
      await panel.getByText('项目资源',{ exact:true }).click();
    };
    await page.keyboard.press('Control+l');
    await expect(input).toBeFocused();
    await openPicker();
    await panel.getByLabel(doc.title,{ exact:true }).check();
    await panel.getByLabel(image.title,{ exact:true }).check();
    await button('添加所选资源').click();
    await checkAttachments();
    await button('移除 '+doc.title).click();
    await button('移除 '+image.title).click();

    await rm(documentPath);
    await rm(imagePath);
    await openPicker();
    await expect(panel.getByLabel(doc.name+' · 文件缺失',{ exact:true })).toBeDisabled();
    await expect(panel.getByLabel(image.name+' · 文件缺失',{ exact:true })).toBeDisabled();
    await expect(panel.getByLabel(doc.title,{ exact:true })).toBeEnabled();
    await expect(panel.getByLabel(image.title,{ exact:true })).toBeEnabled();
    await button('添加内容').click();
    await bench.getByRole('button',{name:/^资料 \(/}).click();
    const resources=bench.getByTestId('resources-panel');
    const row=(id:string)=>resources.locator('[data-object-id="'+id+'"]');
    for(const item of [doc,image])await row(item.objectId).getByRole('checkbox').check();
    await row(doc.objectId).dragTo(input);
    await resources.getByRole('button',{name:'收起',exact:true}).first().click();
    await checkAttachments();

    const sessionId = await panel.getByLabel('当前会话').inputValue();
    const session = () => page.evaluate(async ({ projectId, sessionId }) => {
      const result = await window.morpho.session({ type:'get', projectId, sessionId });
      if (result.kind !== 'session') throw new Error(JSON.stringify(result));
      return result.view;
    }, { projectId, sessionId });
    await expect.poll(async () => (await session()).session.draft.refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId:doc.assetId, fileId:doc.fileId, revisionId:doc.revisionId,
        documentVersion:adoptedDocumentVersion, documentScope:{ kind:'whole' }, isFixedRevision:true }),
      expect.objectContaining({ assetId:image.assetId, revisionId:image.revisionId })
    ]));
    fixture.tool('read_material',{ fileId:doc.fileId, start:1, count:1 });
    await panel.getByLabel('对话模型', { exact: true }).selectOption(textOnly.id);
    await input.fill('Read the adopted brief and reference image');
    await expect(button('发送')).toBeDisabled();
    const switcher = panel.getByLabel('切换视觉对话模型', { exact: true });
    await expect(switcher.locator('option')).toHaveCount(2);
    await switcher.selectOption(model.id);
    await expect(panel.getByLabel('对话模型', { exact: true })).toHaveValue(model.id);
    await expect(input).toHaveValue('Read the adopted brief and reference image');
    await checkAttachments();
    expect(await panel.getByLabel('当前会话').inputValue()).toBe(sessionId);
    expect(fixture.requests).toHaveLength(0);
    await button('发送').click();
    await expect.poll(async () => (await session()).runs.at(-1)?.status).toBe('completed');
    expect((await session()).entries.find(entry => entry.role === 'user')?.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ assetId:doc.assetId, fileId:doc.fileId, revisionId:doc.revisionId,
        version:adoptedDocumentVersion, scope:{ kind:'whole' } }),
      expect.objectContaining({ assetId:image.assetId, revisionId:image.revisionId, image:true })
    ]));
    expect(fixture.requests).toHaveLength(2);
    expect(JSON.stringify(fixture.requests[1].body?.input)).toContain(adoptedText);
    const pixel = fixture.requests[0].body?.input.find(item => item.role === 'user')?.content?.find(part => part.type === 'input_image');
    const delivered = await sharp(Buffer.from(pixel!.image_url!.split(',')[1],'base64')).metadata();
    expect(delivered.width).toBe(31);
    fixture.tool('propose_image', { prompt:'青色外壳', refs:[], count:1, review:false });
    await input.fill('生成图片');
    await button('发送').click();
    await expect(button('配置图像生成模型')).toBeVisible();
    await expect.poll(async () => (await session()).runs.at(-1)?.status).toBe('completed');
    expect((await session()).entries.at(-2)).toMatchObject({ tool:'propose_image', isError:true, modelRequired:'image' });
    expect(JSON.stringify(fixture.requests.at(-1)?.body)).toContain('未生成图片');
    const configPage = await openSettingsWindow(page, app, () => button('配置图像生成模型').click());
    await expect(configPage.getByRole('button', { name:'添加服务商', exact:true })).toBeVisible();
    await configPage.getByRole('button', { name:'关闭设置', exact:true }).click();
    expect(fixture.requests).toHaveLength(4);
  } finally {
    await app?.close();
    await fixture.close();
    await rm(profile,{ recursive:true, force:true, maxRetries:5 });
  }
});

test('PM-15 restores an older message anchor after switching sessions and reopening a project', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged history acceptance.');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm15-history-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({ ...(packaged ? { executablePath:resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args:[...(packaged ? [] : ['.']), '--user-data-dir='+profile],
    env:{ ...process.env, MORPHO_DATA_DIRECTORY:join(profile,'catalog'), ELECTRON_RENDERER_URL:'' } });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog}, directory) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[directory] });
    }, profile);
    await createProject(page,'Long History',true);
    const bench = page.getByTestId('project-workbench');
    const projectId = (await bench.getAttribute('data-project-id'))!;
    const panel = bench.getByTestId('ask-ai-panel');
    const current = panel.getByLabel('当前会话');
    await page.keyboard.press('Control+l');
    await expect(current).toBeEnabled();
    const first = await current.inputValue();
    await panel.getByRole('button',{ name:'新建会话' }).click();
    await expect(current).not.toHaveValue(first);
    const second = await current.inputValue();
    await current.selectOption(first);
    const home = page.getByTestId('home-view');
    const closeProject = async () => {
      await page.getByRole('button',{ name:'关闭项目', exact:true }).click();
      await expect(home).toBeVisible();
    };
    const reopenProject = async () => {
      await page.getByTestId('project-catalog').getByRole('button',{ name:'Long History', exact:true }).click();
      await expect(current).toHaveValue(first);
    };
    await closeProject();
    const db = new DatabaseSync(join(profile,'Long History','.morpho','project.sqlite'));
    let seq = 0, toolSeq = 0;
    try {
      const insert = db.prepare("INSERT INTO runs(id,sessionId,started,ended,status) VALUES(?,?,?,?,'completed')");
      for (let index = 1; index <= 30; index++) {
        const runId = randomUUID();
        insert.run(runId,first,index,index);
        const next = append(db,first,runId,{ message:{ role:'user', content:`Historical message ${index}`, timestamp:index } });
        if (index === 4) seq = next;
        if (index === 3) toolSeq = append(db,first,runId,{ message:{ role:'toolResult', toolCallId:'history-test',
          toolName:'read_material', content:[{ type:'text', text:'Historical tool result' }], isError:false, timestamp:index } });
      }
    } finally { db.close(); }

    await reopenProject();
    const history = panel.getByLabel('消息历史');
    const row = history.locator(`[data-entry-seq="${seq}"]`);
    await expect(history.locator('[data-chat-run]')).toHaveCount(24);
    await expect(row).toHaveCount(0);
    await history.getByRole('button',{ name:'加载更早轮次' }).click();
    await expect(row).toContainText('Historical message 4');
    const offset = (entry: typeof row) => entry.evaluate(el => Math.round(el.getBoundingClientRect().top - el.closest('.m-chat-history')!.getBoundingClientRect().top));
    const anchor = async (entry: typeof row, seq: number) => {
      await entry.evaluate(el => {
        const scroller = el.closest('.m-chat-history')!;
        scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 8;
      });
      await expect.poll(() => offset(entry)).toBe(-8);
      await expect.poll(() => page.evaluate(async ({ projectId, sessionId }) => {
        const result = await window.morpho.session({ type:'get', projectId, sessionId });
        const scroll = result.kind === 'session' ? result.view.session.position?.scroll : undefined;
        return scroll && { ...scroll, offset:Math.round(scroll.offset ?? Infinity) };
      }, { projectId, sessionId:first })).toMatchObject({ bottom:false, seq, offset:-8 });
    };
    await anchor(row,seq);
    await current.selectOption(second);
    await expect(history.locator('[data-chat-run]')).toHaveCount(0);
    await current.selectOption(first);
    await expect(row).toHaveText(/Historical message 4/);
    await expect.poll(() => offset(row)).toBe(-8);
    await history.getByRole('button',{ name:'加载更早轮次' }).click();
    await history.getByText('执行过程 · 1 项工具结果').click();
    const toolRow = history.locator(`[data-entry-seq="${toolSeq}"]`);
    await anchor(toolRow,toolSeq);
    await closeProject();
    await reopenProject();
    await expect(toolRow).toBeVisible();
    await expect(toolRow).toHaveText(/Historical tool result/);
    await expect.poll(() => offset(toolRow)).toBe(-8);
  } finally {
    await app.close();
    await rm(profile,{ recursive:true, force:true, maxRetries:5 });
  }
});

test('PM-05 settings, OS credential restart, Responses stream and system proxy', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'The dev runner covers the real development utilityProcess startup.');
  test.setTimeout(150_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-model-e2e-'));
  const data = join(profile, 'catalog');
  const fixture = await responseFixture();
  const proxy = await httpProxy();
  const packaged = testInfo.project.name === 'packaged';
  let app: ElectronApplication | undefined;
  const logs: string[] = [];
  async function launch() {
    app = await electron.launch({
      ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile, '--disable-background-networking', '--disable-component-update'],
      env: { ...process.env, MORPHO_DATA_DIRECTORY: data, ELECTRON_RENDERER_URL: '', OPENAI_LOG: 'debug', OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer ignored-external-credential' }
    });
    app.process().stderr?.on('data', chunk => logs.push(String(chunk)));
    app.process().stdout?.on('data', chunk => logs.push(String(chunk)));
    const page = await app.firstWindow();
    page.on('console', message => logs.push(message.text()));
    return page;
  }
  try {
    let page = await launch();
    let settings = await openSettingsWindow(page, app);
    const button = (name: string) => settings.getByRole('button', { name, exact: true });
    const label = (name: string) => settings.getByLabel(name, { exact: true });
    const status = () => settings.getByTestId('model-diagnostic-status');
    async function addProvider(name: string, url: string, protocol: 'openai-responses' | 'grsai') {
      await button('添加服务商').click();
      await label('服务商名称').fill(name);
      await label('协议').selectOption(protocol);
      await label('Base URL').fill(url);
      await button('保存服务商').click();
      await expect(button('保存服务商')).toHaveCount(0);
      await expect(button(name)).toHaveAttribute('aria-pressed', 'true');
    }
    async function run() { await button('运行模型测试').click(); }
    async function confirm(name: string) {
      settings.once('dialog', dialog => dialog.accept());
      await button(name).click();
    }
    await addProvider('Fixture Responses', fixture.baseUrl + '/', 'openai-responses');
    const before = await page.evaluate(() => window.morpho.model({ type: 'get' }));
    expect(before).toMatchObject({ kind: 'settings', settings: { config: { providers: [{ baseUrl: fixture.baseUrl }] } } });
    await button('网络与搜索').click();
    await label('出站模式').selectOption('direct');
    await button('保存代理').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { network: { mode: 'direct' } } }
    });
    await button('模型与服务').click();
    await enterKey(app!, settings, false);

    await button('添加模型').click();
    await label('模型 ID').fill('gpt-5');
    await button('套用目录能力').click();
    await expect(settings.getByText('已套用 pi-ai 目录参考值，请按实际端点核对。')).toBeVisible();
    await expect(label('上下文窗口')).toHaveValue('400000');
    expect(fixture.requests).toHaveLength(0);
    await button('获取模型列表').click();
    await label('服务商模型').selectOption(modelId);
    await expect(label('上下文窗口')).toHaveValue('8192');
    await label('支持视觉').check();
    await label('原生支持工具结果带图').check();
    await label('支持思考').check();
    await settings.getByRole('checkbox', { name: 'low', exact: true }).check();
    await button('保存模型').click();
    await expect(button('编辑 ' + modelId)).toBeVisible();
    expect(fixture.requests[0]).toMatchObject({ url: '/v1/models', authorization: 'Bearer ' + canary });
    await button('AI 偏好').click();
    await label('默认对话模型').selectOption({ label: modelId + ' · Fixture Responses' });
    await button('保存默认角色').click();

    await button('模型与服务').click();
    await addProvider('Fixture GrsAI', 'https://grs.example.test', 'grsai');
    await button('添加模型').click();
    await label('模型 ID').fill('manual-image-id');
    await label('传图编辑').selectOption('true');
    await label('参考图上限').fill('2');
    await label('比例（逗号分隔）').fill('1:1, 4:3');
    await label('分辨率（逗号分隔）').fill('1024, 2048');
    await button('保存模型').click();
    await expect(button('编辑 manual-image-id')).toBeVisible();
    await button('AI 偏好').click();
    await label('默认图像模型').selectOption({ label: 'manual-image-id · Fixture GrsAI' });
    await label('默认图像比例').selectOption('4:3');
    await label('默认图像分辨率').selectOption('2048');
    await button('保存默认角色').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { defaults: { ratio: '4:3', resolution: '2048' } } }
    });
    await button('模型与服务').click();
    await button('Fixture Responses').click();
    await button('编辑 ' + modelId).click();
    await label('模型显示名（可选）').fill('Offline fixture');
    await button('保存模型').click();
    await expect(settings.getByText('Offline fixture', { exact: true }).first()).toBeVisible();
    await label('思考档位').selectOption('low');
    fixture.setMode('gate');
    await run();
    await expect(settings.getByTestId('model-diagnostic-text')).toHaveText('fixture');
    await expect(status()).toHaveText('正在等待响应…');
    fixture.release();
    await expect(settings.getByTestId('model-diagnostic-text')).toHaveText('fixture completed');
    await expect(settings.getByTestId('model-diagnostic-reasoning')).toHaveText('fixture reasoning');
    await expect(status()).toContainText('缓存读取 3');
    expect(fixture.requests.at(-1)).toMatchObject({ url: '/v1/responses', body: { model: modelId, reasoning: { effort: 'low' } } });
    await noKeyInFiles(data);
    const credentialFiles = await readdir(join(data, 'credentials'));
    expect(credentialFiles).toHaveLength(1);
    const record = JSON.parse(await readFile(join(data, 'credentials', credentialFiles[0]), 'utf8'));
    expect(record).toMatchObject({ version: 1, ciphertext: expect.any(String) });
    expect(Object.keys(record).sort()).toEqual(['ciphertext', 'version']);
    expect(JSON.stringify(await page.evaluate(() => window.morpho.model({ type: 'get' })))).not.toMatch(/ciphertext|morpho-offline-canary/);
    expect(await page.locator('input[type=password]').count()).toBe(0);

    await app!.close();
    page = await launch();
    settings = await openSettingsWindow(page, app);
    await expect(settings.getByTestId('credential-status')).toContainText('已加密保存');
    await button('AI 偏好').click();
    await expect(label('默认对话模型')).not.toHaveValue('');
    await expect(label('默认图像比例')).toHaveValue('4:3');
    await expect(label('默认图像分辨率')).toHaveValue('2048');
    await button('模型与服务').click();
    fixture.setMode('normal');
    await run();
    await expect(status()).toContainText('已结束');
    expect(fixture.requests.at(-1)?.authorization).toBe('Bearer ' + canary);

    const projectRoot = join(profile, 'project-root');
    await mkdir(projectRoot);
    await app!.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, projectRoot);
    await button('关闭设置').click();
    await createProject(page, 'PM05 I0', true);
    await page.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    await expect(page.getByTestId('ai-not-connected')).toContainText('Offline fixture 已配置');
    await page.getByTestId('canvas-node').click();
    await page.getByTestId('selection-bar').getByRole('button', { name: '问 AI', exact: true }).click();
    await expect(page.getByTestId('ai-ref-item')).toHaveCount(1);
    await page.getByLabel('问 AI 输入', { exact: true }).fill('I0 draft survives model settings');
    settings = await openSettingsWindow(page, app);

    await app!.evaluate(async ({ session }, address) => {
      await session.fromPartition('morpho-model-network').setProxy({
        mode: 'fixed_servers', proxyRules: address, proxyBypassRules: '<-loopback>'
      });
    }, proxy.address);
    await button('网络与搜索').click();
    await label('出站模式').selectOption('system');
    await button('保存代理').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { network: { mode: 'system' } } }
    });
    await button('模型与服务').click();
    await run();
    await expect(status()).toContainText('已结束');
    expect(proxy.targets).toEqual([fixture.address]);
    await app!.evaluate(async ({ session }, address) => {
      await session.fromPartition('morpho-model-network').setProxy({
        mode: 'fixed_servers', proxyRules: address, proxyBypassRules: '127.0.0.1'
      });
    }, proxy.address);
    await run();
    await expect(status()).toContainText('已结束');
    expect(proxy.targets).toEqual([fixture.address]);

    fixture.setMode('hang');
    await run();
    await expect(settings.getByTestId('model-diagnostic-text')).toHaveText('fixture');
    await button('停止请求').click();
    await expect(status()).toContainText('输出中断 · 已停止本地请求');
    fixture.setMode('auth');
    await run();
    await expect(status()).toContainText('检查密钥');
    fixture.setMode('normal');

    await button('编辑服务商').click();
    await label('Base URL').fill(fixture.baseUrl.replace('127.0.0.1', 'localhost'));
    await button('保存服务商').click();
    await expect(settings.getByRole('group', { name: '确认配置变更' })).toContainText('旧凭证');
    await button('确认清除并保存').click();
    await expect(settings.getByRole('group', { name: '确认配置变更' })).toContainText('默认角色');
    await button('确认清除并保存').click();
    await expect(settings.getByTestId('credential-status')).toHaveText('凭证 · 未录入');
    expect(await readdir(join(data, 'credentials'))).toHaveLength(0);
    await button('AI 偏好').click();
    await expect(label('默认对话模型')).toHaveValue('');
    await button('模型与服务').click();
    const previous = fixture.requests.length;
    await run();
    await expect(status()).toContainText('缺少此服务商的凭证');
    expect(fixture.requests).toHaveLength(previous);

    await button('编辑服务商').click();
    await label('服务商名称').fill('Edited Responses');
    await label('Base URL').fill(fixture.baseUrl);
    await button('保存服务商').click();
    await button('确认清除并保存').click();
    await expect(button('Edited Responses')).toHaveAttribute('aria-pressed', 'true');
    await enterKey(app!, settings, true);
    await run();
    await expect(status()).toContainText('已结束');
    expect(await readdir(join(data, 'credentials'))).toHaveLength(0);

    await button('关闭设置').click();
    await expect(page.getByLabel('问 AI 输入', { exact: true })).toHaveValue('I0 draft survives model settings');
    await expect(page.getByTestId('ai-ref-item')).toHaveCount(1);
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    await expect(page.getByRole('button', { name: '发送（未接入模型）', exact: true })).toBeDisabled();
    await noKeyInFiles(projectRoot);
    await app!.close();

    page = await launch();
    settings = await openSettingsWindow(page, app);
    await expect(settings.getByTestId('credential-status')).toHaveText('凭证 · 未录入');
    await confirm('删除 ' + modelId);
    await expect(button('编辑 ' + modelId)).toHaveCount(0);
    await confirm('删除服务商');
    await expect(button('Fixture GrsAI')).toHaveAttribute('aria-pressed', 'true');
    await confirm('删除服务商');
    await expect(settings.getByRole('group', { name: '确认配置变更' })).toContainText('图像');
    await button('确认清除并保存').click();
    await expect(settings.getByTestId('credential-status')).toHaveCount(0);
    const configPath = join(data, 'model-config.json');
    await writeFile(configPath, 'corrupted config fixture');
    await button('重新查询模型设置').click();
    await expect(settings.getByRole('alert')).toContainText('无法读取模型配置');
    expect(await readFile(configPath, 'utf8')).toBe('corrupted config fixture');
    await button('关闭设置').click();
    await page.getByRole('button', { name: 'PM05 I0', exact: true }).click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    expect(logs.join('')).not.toContain(canary);
  } finally {
    if (app) await app.close().catch(() => undefined);
    await Promise.all([fixture.close(), proxy.close()]);
    await rm(profile, { recursive: true, force: true });
  }
});

test('PM-06 desktop sessions stream, update the canvas with OCC, undo layout, stop and reopen',async({},testInfo)=>{
  test.skip(testInfo.project.name==='dev','Development startup has its own host check.');
  test.setTimeout(120000);
  const profile=await mkdtemp(join(tmpdir(),'morpho-runtime-e2e-')),data=join(profile,'catalog'),fixture=await responseFixture();
  let app:ElectronApplication|undefined;
  const packaged=testInfo.project.name==='packaged';
  try {
    const config=new ModelConfigService(data);
    const provider=config.change({type:'provider',provider:{name:'Local Runtime',protocol:'openai-responses',baseUrl:fixture.baseUrl}}).providers[0];
    const model=randomUUID();
    config.change({type:'model',model:{id:model,providerId:provider.id,kind:'reasoning',modelId,contextWindow:32000,maxOutputTokens:1024,supportsVision:true,supportsReasoning:true,thinkingLevels:['low'],supportsToolResultImages:false,promptCacheMode:'implicit'}});
    config.change({type:'defaults',defaults:{...config.read().defaults,chat:model}});config.change({type:'network',network:{mode:'direct'}});
    await writeFile(join(data,'preferences.json'), JSON.stringify({ version: 1 }));
    const launch = () => electron.launch({...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
      env:{...process.env,MORPHO_DATA_DIRECTORY:data,ELECTRON_RENDERER_URL:''}});
    app=await launch();
    const page=await app.firstWindow();const button=(name:string)=>page.getByRole('button',{name,exact:true});
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await app.evaluate(({dialog},directory)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[directory]});},profile);
    await createProject(page, 'Agent Studio', true);
    await page.getByRole('button',{name:/^问 AI \(/}).click();
    const input=page.getByLabel('问 AI 输入',{exact:true}),current=page.getByLabel('当前会话'),history=page.getByLabel('消息历史');
    await input.fill('Create the target topic');await expect(button('发送（未接入模型）')).toBeDisabled();
    const settings = await openSettingsWindow(page, app, () => button('配置模型').click());
    await enterKey(app,settings,true);
    await settings.getByRole('button', { name: '存储与诊断' }).click();
    await expect(settings.getByRole('checkbox', { name: '启用调试记录' })).not.toBeChecked();
    await settings.getByRole('button', { name: '关闭设置' }).click();
    await expect(input).toHaveValue('Create the target topic');
    fixture.tool('create_topic',{title:'Workbench topic',text:'through Responses',x:120,y:140});fixture.setMode('gate');
    await button('发送').click();await expect(page.getByTestId('chat-live')).toContainText('fixture ');
    const runningSettings = await openSettingsWindow(page, app);
    await runningSettings.getByRole('button', { name: '关闭设置' }).click();
    await expect(page.getByTestId('chat-live')).toContainText('fixture ');
    const navigation = page.getByRole('navigation', { name: '应用导航' });
    await navigation.getByRole('button', { name: '主页', exact: true }).click();
    await expect(navigation.getByTestId('project-tab')).toContainText('运行中');
    await navigation.getByRole('button', { name: 'Agent Studio', exact: true }).click();
    await expect(page.getByTestId('canvas-node')).toContainText('Workbench topic');
    const first=await current.inputValue();
    await button('新建会话').click();await expect(current).not.toHaveValue(first);const second=await current.inputValue();
    await input.fill('unsent independent draft');await expect(history).not.toContainText('Workbench topic');
    await current.selectOption(first);await expect(page.getByTestId('chat-live')).toContainText('fixture');
    await input.fill('continue at the next boundary');await button('补充').click();await expect(input).toHaveValue('');
    await navigation.getByRole('button', { name: '主页', exact: true }).click();
    await expect(page.getByTestId('home-view')).toBeVisible();
    fixture.setMode('normal');fixture.release();
    await expect(navigation.getByTestId('project-tab')).toContainText('就绪');
    await navigation.getByRole('button', { name: 'Agent Studio', exact: true }).click();
    await expect(history).toContainText('已完成');expect(JSON.stringify(fixture.requests.at(-1)?.body)).toContain('continue at the next boundary');
    const traces = join(data, 'debug-traces');
    await expect(readdir(traces)).rejects.toMatchObject({ code: 'ENOENT' });
    let traceSettings = await openSettingsWindow(page, app);
    await traceSettings.getByRole('button', { name: '存储与诊断' }).click();
    await traceSettings.getByRole('checkbox', { name: '启用调试记录' }).click();
    await expect(traceSettings.getByRole('checkbox', { name: '启用调试记录' })).toBeChecked();
    await expect.poll(async () => JSON.parse(await readFile(join(data, 'preferences.json'), 'utf8')).debugTraces).toBe(true);
    await traceSettings.getByRole('button', { name: '关闭设置' }).click();
    const node=page.getByTestId('canvas-node'),objectId=(await node.getAttribute('data-object-id'))!,instanceId=(await node.getAttribute('data-instance-id'))!;
    const db=new DatabaseSync(join(profile,'Agent Studio','.morpho','project.sqlite'),{readOnly:true});
    try {
      const object=db.prepare('SELECT head_revision_id AS rev,row_version AS v FROM objects WHERE id=?').get(objectId)!;
      fixture.tool('read_object',{objectId,instanceId});
      fixture.tool('edit_topic',{objectId,revisionId:object.rev,expectedRowVersion:object.v,title:'Edited by Agent',text:'persisted'});
      fixture.tool('layout_canvas',{items:[{instanceId,expectedRowVersion:1,geometry:{x:310,y:80,width:260,height:150,order:0}}]});
      await input.fill('Edit and move the card');await button('发送').click();
      await expect(node).toContainText('Edited by Agent');
      const x=()=>JSON.parse(String(db.prepare('SELECT geometry FROM instances WHERE id=?').get(instanceId)?.geometry)).x;
      await expect.poll(x).toBe(310);await expect(history.getByText('已完成',{exact:true})).toHaveCount(2);
      await button('撤销').click();await expect.poll(x).toBe(120);await button('重做').click();await expect.poll(x).toBe(310);
      await button('撤销').click();await button('撤销').click();await expect(node).toContainText('Workbench topic');await button('重做').click();await expect(node).toContainText('Edited by Agent');
    } finally {db.close();}
    fixture.tool('create_topic',{title:'Committed before Stop',text:'keep this',x:450,y:120});
    fixture.setMode('hang');await input.fill('Stop this stream');await button('发送').click();await expect(page.getByTestId('chat-live')).toContainText('fixture');
    const invalidDraft='Unsent while running ' + 'x'.repeat(64000);
    await input.fill(invalidDraft);
    await expect(page.getByRole('alert').filter({hasText:'64000'})).toBeVisible();
    const stoppedRequestCount=fixture.requests.length, closed=fixture.closed;
    await button('停止').click();await expect(history).toContainText('已停止');
    await expect.poll(()=>fixture.closed).toBe(closed+1);
    await expect(input).toHaveValue(invalidDraft);
    await expect(page.getByTestId('canvas-node').filter({hasText:'Committed before Stop'})).toBeVisible();
    expect(fixture.requests).toHaveLength(stoppedRequestCount);
    const stoppedId=await history.locator('section').last().getAttribute('data-chat-run');
    await input.fill('Keep my draft');
    await button('准备继续对话').click();
    await expect(input).toHaveValue(/^Keep my draft\n\n请基于已有结果继续/);
    expect(fixture.requests).toHaveLength(stoppedRequestCount);
    await expect(page.getByTestId('canvas-node').filter({hasText:'Committed before Stop'})).toHaveCount(1);
    fixture.setMode('length');fixture.setUsage({input_tokens:12,output_tokens:1024,total_tokens:1036});
    await input.fill((await input.inputValue())+' A short output limit test');await button('发送').click();
    const truncated=history.locator('section').filter({hasText:'A short output limit test'});
    await expect(truncated).toContainText('fixture cut off at');
    await expect(truncated).toContainText('服务商用量 · 输入 12 / 输出 1024');
    await expect(truncated).toContainText('失败 length · 已达到模型输出 Token 上限');
    await expect(truncated).not.toContainText('已完成');
    expect(await truncated.getAttribute('data-chat-run')).not.toBe(stoppedId);
    expect(fixture.requests).toHaveLength(stoppedRequestCount+1);
    expect(JSON.stringify(fixture.requests.at(-1)!.body)).toContain('Committed before Stop');
    await button('准备继续对话').click();
    await expect(input).toHaveValue(/^请基于已有结果继续/);
    expect(fixture.requests).toHaveLength(stoppedRequestCount+1);
    await expect(page.getByTestId('canvas-node').filter({hasText:'Committed before Stop'})).toHaveCount(1);
    await current.selectOption(second);await expect(input).toHaveValue('unsent independent draft');
    await button('关闭项目').click();await expect(page.getByTestId('home-view')).toBeVisible();await button('Agent Studio').click();
    await expect(current).toHaveValue(second);await expect(input).toHaveValue('unsent independent draft');
    await current.selectOption(first);await expect(history).toContainText('Edited by Agent');await expect(history).toContainText('已停止');
    const traceFiles = await readdir(traces);
    const recorded = await Promise.all(traceFiles.map(async name => JSON.parse(await readFile(join(traces, name), 'utf8'))));
    expect(recorded.some(r => r.http.accepted && r.response.usage?.source === 'provider' &&
      r.wire.input.some((i: { type?: string }) => i.type === 'function_call_output') &&
      JSON.stringify(r.wire).includes('Edit and move the card'))).toBe(true);
    expect(recorded.some(r => r.outcome.state === 'cancelled' && r.runOutcome.status === 'stopped')).toBe(true);
    await app.evaluate(({ shell }, expected) => {
      shell.openPath = async path => path === expected ? '' : 'unexpected path';
    }, traces);
    traceSettings = await openSettingsWindow(page, app);
    await traceSettings.getByRole('button', { name: '存储与诊断' }).click();
    const checkbox = traceSettings.getByRole('checkbox', { name: '启用调试记录' });
    await expect(checkbox).toBeChecked();
    await traceSettings.getByRole('button', { name: '打开调试目录' }).click();
    await expect(await page.evaluate(() => window.morpho.preferences({ type: 'openDebugTraces' }))).toEqual({ ok: true, value: {} });
    expect(await page.evaluate(async () => window.morpho.preferences(
      { type: 'openDebugTraces', path: 'C:\\' } as Parameters<typeof window.morpho.preferences>[0]
    ).then(() => true, () => false))).toBe(false);
    await checkbox.click();
    await expect(checkbox).not.toBeChecked();
    await expect.poll(async () => JSON.parse(await readFile(join(data, 'preferences.json'), 'utf8')).debugTraces).toBe(false);
    await traceSettings.getByRole('button', { name: '关闭设置' }).click();
    fixture.setMode('normal');
    await input.fill('Trace switched off');
    await button('发送').click();
    await expect(history.locator('section').filter({ hasText: 'Trace switched off' })).toContainText('已完成');

    fixture.tool('create_topic',{title:'Committed before disconnect',text:'keep this too'});
    fixture.setMode('hang');
    await input.fill('Disconnect this stream');
    await button('发送').click();
    await expect(page.getByTestId('chat-live')).toContainText('fixture');
    const committed=page.getByTestId('canvas-node').filter({hasText:'Committed before disconnect'});
    await expect(committed).toHaveCount(1);
    const requestsAtDisconnect=fixture.requests.length;
    process.kill((await page.evaluate(()=>window.morpho.getRuntime())).pid);
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','disconnected');
    await button('重新连接').click();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await button('Agent Studio').click();
    await expect(current).toHaveValue(first);
    const interrupted=history.locator('section').filter({hasText:'Disconnect this stream'});
    await expect(interrupted).toContainText('已中断');
    const interruptedId=await interrupted.getAttribute('data-chat-run');
    await button('准备继续对话').click();
    await expect(input).toHaveValue(/^请基于已有结果继续/);
    expect(fixture.requests).toHaveLength(requestsAtDisconnect);
    await expect(committed).toHaveCount(1);
    if (await button('发送（未接入模型）').isVisible()) {
      const restored=await openSettingsWindow(page,app,()=>button('配置模型').click());
      await enterKey(app,restored,true);
      await restored.getByRole('button',{name:'关闭设置'}).click();
    }
    fixture.setMode('normal');
    await input.fill('Continue after disconnect');
    await button('发送').click();
    const continued=history.locator('section').filter({hasText:'Continue after disconnect'});
    await expect(continued).toContainText('已完成');
    expect(await continued.getAttribute('data-chat-run')).not.toBe(interruptedId);
    expect(fixture.requests).toHaveLength(requestsAtDisconnect+1);
    expect(JSON.stringify(fixture.requests.at(-1)!.body)).toContain('Committed before disconnect');
    await expect(committed).toHaveCount(1);
    expect(await readdir(traces)).toEqual(traceFiles);
    await noKeyInFiles(traces);
    await noKeyInFiles(join(profile,'Agent Studio'));
    await app.close();
    app = await launch();
    const restarted = await openSettingsWindow(await app.firstWindow(), app);
    await restarted.getByRole('button', { name: '存储与诊断' }).click();
    await expect(restarted.getByRole('checkbox', { name: '启用调试记录' })).not.toBeChecked();
    expect(await readdir(traces)).toEqual(traceFiles);
  } finally {await app?.close();await fixture.close();await rm(profile,{recursive:true,force:true});}
});

test('GR-04 configures and diagnoses the three Pi protocols in the desktop backend', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Production hosts');
  const dir = await mkdtemp(join(tmpdir(), 'morpho-gr04-'));
  const data = join(dir, 'catalog');
  const config = new ModelConfigService(data);
  config.change({ type:'network', network:{ mode:'direct' } });
  const fixture = await protocolFixture();
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({ ...(info.project.name === 'packaged' ? { executablePath:resolve('dist/win-unpacked/Morpho.exe') } : {}),
      args:[...(info.project.name === 'packaged' ? [] : ['.']), '--user-data-dir=' + dir],
      env:{ ...process.env, MORPHO_DATA_DIRECTORY:data, ELECTRON_RENDERER_URL:'', GOOGLE_GENAI_USE_VERTEXAI:'true',
        ANTHROPIC_AUTH_TOKEN:'ignored-test-value', ANTHROPIC_LOG:'debug' } });
    const page = await app.firstWindow();
    const settings = await openSettingsWindow(page, app);
    const button = (name: string) => settings.getByRole('button', { name, exact:true });
    const field = (name: string) => settings.getByLabel(name, { exact:true });
    for (const protocol of [...protocols, 'fal'] as const) {
      await button('添加服务商').click();
      await field('服务商名称').fill(protocol);
      await field('协议').selectOption(protocol);
      await field('Base URL').fill(protocol === 'fal' ? fixture.origin : endpoint(fixture.origin, protocol));
      await button('保存服务商').click();
      await expect(button(protocol)).toHaveAttribute('aria-pressed','true');
      await enterKey(app, settings, true);
      await button('添加模型').click();
      if (protocol === 'fal') {
        await button('套用 fal 接口参数').click();
        await expect(field('参考图上限')).toHaveValue('8');
        await button('保存模型').click();
        await expect(button('编辑 fal-ai/nano-banana-2')).toBeVisible();
        await expect(button('运行模型测试')).toHaveCount(0);
        continue;
      }
      const id = modelIds[protocol];
      if (protocol === 'openai-completions') {
        await button('获取模型列表').click();
        await field('服务商模型').selectOption(id);
        await field('支持视觉').check();
        await field('支持思考').check();
        await settings.getByRole('checkbox', { name:'low', exact:true }).check();
      } else {
        await expect(button('获取模型列表')).toHaveCount(0);
        await field('模型 ID').fill(id);
        await button('套用目录能力').click();
        await expect(field('支持视觉')).toBeChecked();
      }
      await button('保存模型').click();
      await expect(button('编辑 ' + id)).toBeVisible();
      await button('编辑 ' + id).click();
      await field('模型显示名（可选）').fill('Test ' + id);
      await button('保存模型').click();
      await expect(button('保存模型')).toHaveCount(0);
      await field('样本').selectOption('tool-image');
      await field('思考档位').selectOption('low');
      await button('运行模型测试').click();
      await expect(settings.getByTestId('model-diagnostic-status')).toContainText('缓存读取 0');
      await expect(settings.getByTestId('model-diagnostic-text')).toHaveText('protocol complete');
      expect(fixture.requests.at(-1)?.url).toBe(paths[protocol]);
      expect(JSON.stringify(fixture.requests.at(-1)?.body)).toContain('iVBOR');
    }
    await button('AI 偏好').click();
    const lastChat = config.read().models[2];
    await field('默认对话模型').selectOption(lastChat.id);
    await field('默认图像模型').selectOption(config.read().models[3].id);
    await button('保存默认角色').click();
    await expect.poll(() => config.read().defaults.chat).toBe(lastChat.id);
    expect(fixture.requests.map(req => req.method)).toEqual(['GET','POST','POST','POST']);
    await noKeyInFiles(data);
  } finally {
    await app?.close();
    await fixture.close();
    await rm(dir, { recursive:true, force:true, maxRetries:5 });
  }
});
