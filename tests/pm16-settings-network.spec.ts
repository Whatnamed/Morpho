import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, _electron as electron, type Locator, type Page } from '@playwright/test';
import { ModelConfigService } from '../src/backend/config/model-config';
import { canary, httpProxy, responseFixture, tavilyFixture } from './model-fixtures';
import { createProject, openSettingsWindow } from './project-ui';

const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true });
const appLaunch = (profile: string, packaged: boolean, extra: Record<string, string> = {}) => electron.launch({
  ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
  args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
  env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '', ...extra }
});

test('GR-03 settings preserve actual forms across external navigation, reconnect, Skills and cancelled quit', async ({}, info) => {
  test.skip(info.project.name==='dev');
  const profile = await mkdtemp(join(tmpdir(),'morpho-settings-edits-'));
  const config = new ModelConfigService(join(profile,'catalog'));
  const provider = config.change({type:'provider',provider:{protocol:'grsai',name:'Offline',baseUrl:'https://grs.example.test'}}).providers[0];
  const id = randomUUID();
  config.change({type:'model',model:{id,providerId:provider.id,kind:'image',modelId:'manual',edits:true,
    maxReferences:2,ratios:['1:1'],resolutions:['1K'],mask:null,outpaint:null}});
  const app = await appLaunch(profile,info.project.name==='packaged');
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const settings=await openSettingsWindow(page,app);
    await app.evaluate(({dialog})=>{
      const messages:string[]=[];
      Reflect.set(globalThis,'settingsMessages',messages);
      dialog.showMessageBoxSync=(_parent,options?:Electron.MessageBoxSyncOptions)=>{
        messages.push(options!.message);
        return Reflect.get(globalThis,'discardSettings') ? 1 : 0;
      };
      dialog.showMessageBox=async (_parent,options?:Electron.MessageBoxOptions)=>{
        messages.push(options!.detail!);
        return {response:0,checkboxChecked:false};
      };
    });
    const messages = ()=>app.evaluate(()=>Reflect.get(globalThis,'settingsMessages') as string[]);
    const click = (name:string)=>button(settings,name).click();
    await click('操作与快捷键');
    await click('触控板预设');
    await settings.getByLabel('搜索项目',{exact:true}).press('Alt+q');
    await click('AI 偏好');
    await settings.getByLabel('全局自定义指令').fill('Private notes');
    await settings.getByLabel('默认图像模型').selectOption(id);
    await click('网络与搜索');
    await settings.getByLabel('出站模式').selectOption('http');
    await settings.getByLabel('代理地址').fill('127.0.0.1:3210');
    await click('模型与服务');
    await click('编辑服务商');
    await settings.getByLabel('服务商名称').fill('Unsaved provider');
    await settings.keyboard.press('Escape');
    await expect.poll(messages).toHaveLength(1);
    for(const scope of ['服务商','全局自定义指令','默认角色','画布导航','快捷键','网络代理'])
      expect((await messages())[0]).toContain(scope);
    expect((await messages())[0]).not.toContain('Private notes');
    await settings.evaluate(()=>{
      window.confirm = message=>{Reflect.set(window,'editorQuestion',message);return false;};
    });
    await click('编辑 manual');
    expect(await settings.evaluate(()=>Reflect.get(window,'editorQuestion'))).toContain('放弃未保存');
    await expect(settings.getByLabel('服务商名称')).toHaveValue('Unsaved provider');
    await click('取消编辑');
    await click('编辑 manual');
    await settings.getByText('高级能力',{exact:true}).click();
    await settings.getByLabel('参考图上限').fill('4');
    await click('重新查询模型设置');
    await page.evaluate(()=>window.morpho.settingsWindow({type:'open',section:'ai'}));
    await expect(settings.getByLabel('默认图像模型')).toHaveValue(id);
    await expect(settings.getByLabel('全局自定义指令')).toHaveValue('Private notes');
    await click('保存全局指令');
    await expect(settings.getByTestId('global-instructions-status')).toContainText('已保存');
    await click('Skills');
    await expect.poll(messages).toHaveLength(2);
    expect((await messages())[1]).not.toMatch(/服务商|全局自定义指令/);
    expect((await messages())[1]).toContain('模型档案');
    process.kill((await page.evaluate(()=>window.morpho.getRuntime())).pid);
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','disconnected');
    await button(page,'重新连接').click();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await click('操作与快捷键');
    await expect(settings.getByLabel('滚轮')).toHaveValue('pan');
    await expect(settings.getByLabel('搜索项目',{exact:true})).toHaveValue('Alt+Q');
    await click('保存导航偏好');
    await expect(settings.getByText('已保存。',{exact:true})).toBeVisible();
    await click('网络与搜索');
    await expect(settings.getByLabel('代理地址')).toHaveValue('127.0.0.1:3210');
    await click('模型与服务');
    await expect(settings.getByLabel('参考图上限')).toHaveValue('4');
    await app.evaluate(({app})=>{setImmediate(()=>app.quit());});
    await expect.poll(messages).toHaveLength(3);
    const quit=(await messages())[2];
    expect(quit).not.toContain('画布导航');
    for(const scope of ['模型档案','快捷键','默认角色','网络代理']) expect(quit).toContain(scope);
    await expect(settings.getByLabel('参考图上限')).toHaveValue('4');
    await app.evaluate(()=>{Reflect.set(globalThis,'discardSettings',true);});
    await click('Skills');
    await expect.poll(()=>settings.isClosed()).toBe(true);
    await expect(page.getByTestId('global-skills-panel')).toBeVisible();
    expect(await messages()).toHaveLength(4);
  } finally {
    await app.evaluate(({app})=>{setImmediate(()=>app.exit(0));}).catch(()=>{});
    await rm(profile,{recursive:true,force:true,maxRetries:5});
  }
});

test('PM-16 settings window, project location and live navigation/shortcut preferences', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged settings surfaces');
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm16-operation-')));
  const app = await appLaunch(profile, info.project.name === 'packaged');
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    const settings = await openSettingsWindow(page, app, () => button(page.getByTestId('home-view'), '设置').click());
    await expect(settings.getByRole('heading', { name: '通用', exact: true })).toBeVisible();
    const keys = await settings.evaluate(() => Object.keys(window.morpho));
    expect(keys).not.toContain('project');
    expect(keys).not.toContain('asset');
    expect(keys).not.toContain('openExternal');
    await expect(settings.evaluate(() => window.morpho.preferences({ type: 'getProject', projectId: crypto.randomUUID() }))).rejects.toThrow('unavailable in settings');
    await expect(settings.evaluate(() => window.morpho.desktopProject({ type: 'folder', projectId: crypto.randomUUID() }))).rejects.toThrow('unavailable in settings');

    await page.evaluate(() => window.morpho.settingsWindow({ type: 'open', section: 'storage' }));
    await expect(settings.getByRole('heading', { name: '存储与诊断', exact: true })).toBeVisible();
    expect(app.windows().filter(window => window.url().endsWith('#settings'))).toEqual([settings]);
    const parent = join(profile, 'Projects for this profile');
    await mkdir(parent);
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, parent);
    await button(settings, '修改默认项目位置').click();
    await expect(settings.getByText(parent, { exact: true })).toBeVisible();
    await settings.keyboard.press('Escape').catch(error => { if (!settings.isClosed()) throw error; });
    await expect.poll(() => settings.isClosed()).toBe(true);
    await createProject(page, 'Settings Studio');
    await expect(page.getByTestId('canvas-host')).toBeVisible();

    const viewport = page.locator('.react-flow__viewport');
    const transform = () => viewport.evaluate(node => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
      return { zoom: matrix.a, x: matrix.e, y: matrix.f };
    });
    const canvas = (await page.getByTestId('canvas-host').boundingBox())!;
    const anchor = { x: canvas.x + 160, y: canvas.y + 180 };
    await button(page, '新建主题卡').click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    await page.getByTestId('canvas-node').click();
    await expect(page.getByTestId('selection-bar')).toBeVisible();
    const start = await transform();

    const operation = await openSettingsWindow(page, app, () => page.keyboard.press('Control+,'));
    await button(operation, '操作与快捷键').click();
    await button(operation, '触控板预设').click();
    await operation.getByLabel('框选方式').selectOption('full');
    await button(operation, '保存导航偏好').click();
    await expect(operation.getByText('已保存。', { exact: true })).toBeVisible();
    await operation.getByLabel('搜索项目', { exact: true }).press('Control+l');
    await expect(operation.getByRole('alert')).toContainText('均使用 Ctrl+L');
    await expect(button(operation, '保存快捷键')).toBeDisabled();
    await operation.getByLabel('搜索项目', { exact: true }).press('Alt+q');
    await operation.getByLabel('打开设置', { exact: true }).press('Control+j');
    await operation.getByLabel('手形工具', { exact: true }).press('j');
    await button(operation, '保存快捷键').click();
    await expect(operation.getByText('已保存。', { exact: true })).toBeVisible();
    await expect(operation.getByLabel('手形工具', { exact: true })).toHaveValue('J');
    await expect(operation.getByText(/I 开关对象详情.*Shift\+Delete/)).toBeVisible();
    await expect(operation.getByText(/Space.*Alt \+ 拖普通分区标题/)).toBeVisible();
    await button(operation, '关闭设置').click();
    await expect(page.getByTestId('selection-bar')).toBeVisible();
    expect(await transform()).toEqual(start);

    async function intersectCard() {
      const node = (await page.getByTestId('canvas-node').boundingBox())!;
      await page.mouse.move(node.x - 25, node.y + 40);
      await page.mouse.down();
      await page.mouse.move(node.x + 25, node.y + 80, { steps: 5 });
      await page.mouse.up();
    }
    await intersectCard();
    await expect(page.getByTestId('selection-bar')).toHaveCount(0);
    await page.mouse.move(anchor.x, anchor.y);
    await page.mouse.wheel(0, 130);
    await expect.poll(async () => (await transform()).y).not.toBe(start.y);
    expect((await transform()).zoom).toBe(start.zoom);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -130);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await transform()).zoom).toBeGreaterThan(start.zoom);
    await page.mouse.click(anchor.x, anchor.y, { button: 'right' });
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.keyboard.press('j');
    await expect(button(page, '抓手 (J)')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Alt+q');
    await expect(page.getByRole('dialog', { name: '项目搜索' })).toBeVisible();
    await page.keyboard.press('Escape');

    const restored = await openSettingsWindow(page, app, () => page.keyboard.press('Control+j'));
    await button(restored, '操作与快捷键').click();
    await expect(restored.getByLabel('滚轮')).toHaveValue('pan');
    await expect(restored.getByLabel('框选方式')).toHaveValue('full');
    await expect(restored.getByLabel('搜索项目', { exact: true })).toHaveValue('Alt+Q');
    await button(restored, '鼠标预设').click();
    await button(restored, '保存导航偏好').click();
    await button(restored, '恢复全部默认').click();
    await button(restored, '保存快捷键').click();
    await expect(restored.getByText('已保存。', { exact: true })).toBeVisible();
    await button(restored, '关闭设置').click();
    await button(page, '选择 (V)').click();
    await intersectCard();
    await expect(page.getByTestId('selection-bar')).toBeVisible();
    const beforeDrag = await transform();
    await page.mouse.move(anchor.x, anchor.y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(anchor.x + 65, anchor.y + 25, { steps: 5 });
    await page.mouse.up({ button: 'right' });
    await expect.poll(async () => (await transform()).x).not.toBe(beforeDrag.x);
    await expect(page.getByRole('menu')).toHaveCount(0);

    const sectionTool = button(page, '分区 (S)');
    const sections = page.getByTestId('canvas-host').locator('.m-group.section');
    await sectionTool.click();
    const beforeSpacePan = await transform();
    await page.mouse.move(anchor.x, anchor.y);
    await page.keyboard.down('Space');
    await page.mouse.down();
    await page.mouse.move(anchor.x + 90, anchor.y + 60, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up('Space');
    await expect(sectionTool).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await transform()).x).toBeGreaterThan(beforeSpacePan.x);
    const afterSpacePan = await transform();
    expect(afterSpacePan.y).toBeGreaterThan(beforeSpacePan.y);
    expect(afterSpacePan.zoom).toBe(beforeSpacePan.zoom);
    await expect(sections).toHaveCount(0);

    await page.mouse.move(anchor.x, anchor.y);
    await page.mouse.down();
    await page.mouse.move(anchor.x + 90, anchor.y + 60, { steps: 5 });
    await page.mouse.up();
    await expect(sections).toHaveCount(1);
    expect(await transform()).toEqual(afterSpacePan);

    await page.keyboard.press('Control+k');
    await expect(page.getByRole('dialog', { name: '项目搜索' })).toBeVisible();
    expect(await realpath(join(parent, 'Settings Studio'))).toBe(join(parent, 'Settings Studio'));
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('PM-16 Tavily uses the selected proxy and delivers bounded source text to the real model transcript', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged settings surfaces');
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'morpho-pm16-network-')));
  const data = join(profile, 'catalog');
  const [model, web, proxy] = await Promise.all([responseFixture(), tavilyFixture(), httpProxy()]);
  const config = new ModelConfigService(data);
  const provider = config.change({ type: 'provider', provider: {
    name: 'Loopback model', protocol: 'openai-responses', baseUrl: model.baseUrl
  } }).providers[0];
  const id = randomUUID();
  config.change({ type: 'model', model: { id, providerId: provider.id, modelId: 'fixture-chat', kind: 'reasoning',
    contextWindow: 64_000, maxOutputTokens: 1024, supportsVision: false, supportsToolResultImages: false,
    supportsReasoning: false, thinkingLevels: [], promptCacheMode: 'unknown' } });
  config.change({ type: 'defaults', defaults: { ...config.read().defaults, chat: id } });
  await writeFile(join(data, 'preferences.json'), JSON.stringify({ version: 1, sendShortcut: 'enter', debugTraces: true, projectParent: profile }));
  const app = await appLaunch(profile, info.project.name === 'packaged', { MORPHO_TEST_SEARCH_ORIGIN: web.origin });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
    await createProject(page, 'Network Studio');
    await expect(page.getByTestId('canvas-host')).toBeVisible();
    await page.keyboard.press('Control+l');
    const input = page.getByLabel('问 AI 输入');
    const panel = page.getByTestId('ask-ai-panel');
    const history = panel.getByLabel('消息历史');
    await input.fill('Draft remains while credentials are configured.');
    const settings = await openSettingsWindow(page, app, () => button(page, '配置模型').click());
    async function key(name: string, value: string) {
      const newWindow = app.waitForEvent('window');
      await button(settings, name).click();
      const password = await newWindow;
      await expect(password.getByLabel('API Key')).toBeVisible();
      await password.getByLabel('API Key').fill(value);
      await password.getByLabel('仅当次使用').check();
      await button(password, '保存凭证').click();
    }
    await key('录入凭证', canary);
    await button(settings, '网络与搜索').click();
    await settings.getByLabel('出站模式').selectOption('http');
    await settings.getByLabel('代理地址').fill(proxy.address);
    await button(settings, '保存代理').click();
    await expect.poll(() => config.read().network).toEqual({ mode: 'http', address: proxy.address });
    const enabled = settings.getByLabel('启用 Morpho 联网工具');
    await enabled.click();
    await expect(enabled).toBeChecked();
    await expect(settings.getByText('录入可用的 Tavily 凭证后，会话才会获得联网工具。')).toBeVisible();
    await button(settings, '操作与快捷键').click();
    await settings.getByLabel('发送方式').selectOption('ctrl-enter');
    await expect(settings.getByText('已保存。', { exact: true })).toBeVisible();
    await button(settings, '关闭设置').click();
    await expect(input).toHaveValue('Draft remains while credentials are configured.');
    await expect(panel.getByLabel('发送快捷键')).toHaveValue('ctrl-enter');
    await input.press('Enter');
    expect(model.requests).toHaveLength(0);
    await input.press('Control+Enter');
    await expect(history).toContainText('已完成');
    expect(model.requests.at(-1)?.body?.tools?.map(tool => tool.name)).not.toContain('search_web');
    expect(web.requests).toHaveLength(0);

    const search = await openSettingsWindow(page, app);
    await button(search, '网络与搜索').click();
    const popup = app.waitForEvent('window');
    await button(search, '录入 Tavily 凭证').click();
    const password = await popup;
    await password.getByLabel('API Key').fill(web.key);
    await password.getByLabel('仅当次使用').check();
    await button(password, '保存凭证').click();
    await expect(search.getByTestId('search-credential-status')).toContainText('仅当次使用');
    expect(web.requests).toHaveLength(0);
    await button(search, '测试 Tavily 连接').click();
    await expect(search.getByText('Tavily 搜索端点已响应。')).toBeVisible();
    expect(web.requests[0].body).toEqual({ query: 'Tavily', max_results: 1, search_depth: 'basic' });
    await button(search, '关闭设置').click();

    model.tool('search_web', { query: 'public design sources' });
    model.tool('read_link', { url: web.link });
    await input.fill('Read the public source.');
    await input.press('Control+Enter');
    await expect(history.getByText('已完成', { exact: true })).toHaveCount(2);
    const sent = JSON.stringify(model.requests.at(-1)?.body?.input);
    expect(sent).toContain('Search summary only');
    expect(sent).toContain('Markdown article body');
    expect(sent).toContain('正文已截断');
    expect(sent).not.toContain(web.key);
    expect(web.requests.slice(1).map(request => request.body)).toEqual([
      { query: 'public design sources', max_results: 5, search_depth: 'basic' },
      { urls: web.link, format: 'markdown', extract_depth: 'basic' }
    ]);
    expect(web.requests.every(request => request.authorization === 'Bearer ' + web.key)).toBe(true);
    expect(proxy.targets.filter(target => target === web.address)).toHaveLength(3);
    await history.locator('summary').filter({ hasText: '执行过程' }).last().click();
    await expect(history.getByLabel('网页地址').last()).toHaveValue(web.link);
    await expect(history.getByTestId('tool-delivery-status')).toHaveCount(2);

    model.tool('read_link', { url: 'http://127.1/private' });
    web.setMode('empty');
    model.tool('read_link', { url: web.link });
    await input.fill('Try two links.');
    await input.press('Control+Enter');
    await expect(history.getByText('已完成', { exact: true })).toHaveCount(3);
    const failures = JSON.stringify(model.requests.at(-1)?.body?.input);
    expect(failures).toContain('公开 HTTP(S)');
    expect(failures).toContain('未能提取正文');
    expect(failures).not.toContain(web.key);
    expect(web.requests).toHaveLength(4);

    web.setMode('hang');
    model.tool('read_link', { url: web.link });
    await input.fill('Cancel while extracting.');
    await input.press('Control+Enter');
    await expect.poll(() => web.requests.length).toBe(5);
    const calls = model.requests.length;
    await button(page, '停止').click();
    await expect(history).toContainText('已停止');
    await expect.poll(() => web.aborted).toBe(1);
    expect(model.requests).toHaveLength(calls);

    model.gateTool('read_link', { url: web.link });
    await input.fill('Disable web while the model is preparing a tool call.');
    await input.press('Control+Enter');
    await expect.poll(() => model.requests.length).toBe(calls + 1);
    const disabled = await openSettingsWindow(page, app);
    await button(disabled, '网络与搜索').click();
    await disabled.getByLabel('启用 Morpho 联网工具').click();
    await expect(disabled.getByLabel('启用 Morpho 联网工具')).not.toBeChecked();
    await expect.poll(() => config.read().search?.enabled).toBe(false);
    await button(disabled, '删除 Tavily 凭证').click();
    await expect(disabled.getByTestId('search-credential-status')).toContainText('未录入');
    expect(JSON.stringify(await disabled.evaluate(() => window.morpho.model({ type: 'get' })))).not.toContain(web.key);
    await button(disabled, '关闭设置').click();
    model.release();
    await expect(history.getByText('已完成', { exact: true })).toHaveCount(4);
    expect(model.requests.at(-1)?.body?.tools?.map(tool => tool.name)).not.toContain('read_link');
    expect(web.requests).toHaveLength(5);
    expect((await readFile(join(data, 'model-config.json'), 'utf8'))).not.toContain(web.key);
    const database = join(profile, 'Network Studio', '.morpho', 'project.sqlite');
    for (const file of [database, database + '-wal']) {
      expect((await readFile(file)).includes(Buffer.from(web.key))).toBe(false);
    }
    const traces = join(data, 'debug-traces');
    const traceFiles = await readdir(traces);
    expect(traceFiles.length).toBeGreaterThan(0);
    for (const file of traceFiles) expect((await readFile(join(traces, file), 'utf8'))).not.toContain(web.key);
  } finally {
    await app.close();
    await Promise.all([model.close(), web.close(), proxy.close()]);
    await rm(profile, { recursive: true, force: true });
  }
});
