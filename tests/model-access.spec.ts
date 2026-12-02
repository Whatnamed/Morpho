import { createProject } from './project-ui';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ModelConfigService } from '../src/backend/config/model-config';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { canary, httpProxy, modelId, responseFixture } from './model-fixtures';

async function openSettings(page: Page) {
  await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status', 'ready');
  await page.getByRole('button', { name: '模型设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '模型设置' });
  await expect(settings).toBeVisible();
  return settings;
}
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
    let settings = await openSettings(page);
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
      await label('服务商').selectOption({ label: name });
    }
    async function run() { await button('运行模型测试').click(); }
    async function confirm(name: string) {
      page.once('dialog', dialog => dialog.accept());
      await button(name).click();
    }
    await addProvider('Fixture Responses', fixture.baseUrl + '/', 'openai-responses');
    const before = await page.evaluate(() => window.morpho.model({ type: 'get' }));
    expect(before).toMatchObject({ kind: 'settings', settings: { config: { providers: [{ baseUrl: fixture.baseUrl }] } } });
    await label('出站模式').selectOption('direct');
    await button('保存代理').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { network: { mode: 'direct' } } }
    });
    await enterKey(app!, page, false);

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
    await label('默认对话模型').selectOption({ label: modelId + ' · Fixture Responses' });
    await button('保存默认角色').click();

    await addProvider('Fixture GrsAI', 'https://grs.example.test', 'grsai');
    await button('添加模型').click();
    await label('模型 ID').fill('manual-image-id');
    await label('传图编辑').selectOption('true');
    await label('参考图上限').fill('2');
    await label('比例（逗号分隔）').fill('1:1, 4:3');
    await label('分辨率（逗号分隔）').fill('1024, 2048');
    await button('保存模型').click();
    await expect(button('编辑 manual-image-id')).toBeVisible();
    await label('默认图像模型').selectOption({ label: 'manual-image-id · Fixture GrsAI' });
    await label('默认图像比例').selectOption('4:3');
    await label('默认图像分辨率').selectOption('2048');
    await button('保存默认角色').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { defaults: { ratio: '4:3', resolution: '2048' } } }
    });
    await label('服务商').selectOption({ label: 'Fixture Responses' });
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
    settings = await openSettings(page);
    await expect(settings.getByTestId('credential-status')).toContainText('已加密保存');
    await expect(label('默认对话模型')).not.toHaveValue('');
    await expect(label('默认图像比例')).toHaveValue('4:3');
    await expect(label('默认图像分辨率')).toHaveValue('2048');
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
    settings = await openSettings(page);

    await app!.evaluate(async ({ session }, address) => {
      await session.fromPartition('morpho-model-network').setProxy({
        mode: 'fixed_servers', proxyRules: address, proxyBypassRules: '<-loopback>'
      });
    }, proxy.address);
    await label('出站模式').selectOption('system');
    await button('保存代理').click();
    await expect.poll(async () => page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({
      kind: 'settings', settings: { config: { network: { mode: 'system' } } }
    });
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
    expect(await label('默认对话模型').inputValue()).toBe('');
    const previous = fixture.requests.length;
    await run();
    await expect(status()).toContainText('缺少此服务商的凭证');
    expect(fixture.requests).toHaveLength(previous);

    await button('编辑服务商').click();
    await label('服务商名称').fill('Edited Responses');
    await label('Base URL').fill(fixture.baseUrl);
    await button('保存服务商').click();
    await button('确认清除并保存').click();
    await expect(label('服务商').locator('option:checked')).toHaveText('Edited Responses');
    await enterKey(app!, page, true);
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
    settings = await openSettings(page);
    await expect(settings.getByTestId('credential-status')).toHaveText('凭证 · 未录入');
    await confirm('删除 ' + modelId);
    await expect(button('编辑 ' + modelId)).toHaveCount(0);
    await confirm('删除服务商');
    await expect(label('服务商').locator('option:checked')).toHaveText('Fixture GrsAI');
    await confirm('删除服务商');
    await expect(settings.getByRole('group', { name: '确认配置变更' })).toContainText('图像');
    await button('确认清除并保存').click();
    await expect(label('服务商').locator('option:checked')).toHaveText('未配置');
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
    await button('配置模型').click();await enterKey(app,page,true);
    await expect(page.getByRole('checkbox', { name: '启用调试记录' })).not.toBeChecked();
    await button('关闭设置').click();
    await expect(input).toHaveValue('Create the target topic');
    fixture.tool('create_topic',{title:'Workbench topic',text:'through Responses',x:120,y:140});fixture.setMode('gate');
    await button('发送').click();await expect(page.getByTestId('chat-live')).toContainText('fixture ');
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
    let traceSettings = await openSettings(page);
    await traceSettings.getByRole('checkbox', { name: '启用调试记录' }).check();
    await expect.poll(async () => JSON.parse(await readFile(join(data, 'preferences.json'), 'utf8')).debugTraces).toBe(true);
    await button('关闭设置').click();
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
    await input.fill('');
    fixture.setMode('length');fixture.setUsage({input_tokens:12,output_tokens:1024,total_tokens:1036});
    await input.fill('A short output limit test');await button('发送').click();
    const truncated=history.locator('section').filter({hasText:'A short output limit test'});
    await expect(truncated).toContainText('fixture cut off at');
    await expect(truncated).toContainText('服务商用量 · 输入 12 / 输出 1024');
    await expect(truncated).toContainText('失败 length · 已达到模型输出 Token 上限');
    await expect(truncated).not.toContainText('已完成');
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
    traceSettings = await openSettings(page);
    const checkbox = traceSettings.getByRole('checkbox', { name: '启用调试记录' });
    await expect(checkbox).toBeChecked();
    await traceSettings.getByRole('button', { name: '打开调试目录' }).click();
    await expect(await page.evaluate(() => window.morpho.preferences({ type: 'openDebugTraces' }))).toEqual({ ok: true, value: {} });
    expect(await page.evaluate(async () => window.morpho.preferences(
      { type: 'openDebugTraces', path: 'C:\\' } as Parameters<typeof window.morpho.preferences>[0]
    ).then(() => true, () => false))).toBe(false);
    await checkbox.uncheck();
    await expect.poll(async () => JSON.parse(await readFile(join(data, 'preferences.json'), 'utf8')).debugTraces).toBe(false);
    await button('关闭设置').click();
    fixture.setMode('normal');
    await input.fill('Trace switched off');
    await button('发送').click();
    await expect(history.locator('section').filter({ hasText: 'Trace switched off' })).toContainText('已完成');
    expect(await readdir(traces)).toEqual(traceFiles);
    await noKeyInFiles(traces);
    await noKeyInFiles(join(profile,'Agent Studio'));
    await app.close();
    app = await launch();
    const restarted = await openSettings(await app.firstWindow());
    await expect(restarted.getByRole('checkbox', { name: '启用调试记录' })).not.toBeChecked();
    expect(await readdir(traces)).toEqual(traceFiles);
  } finally {await app?.close();await fixture.close();await rm(profile,{recursive:true,force:true});}
});
