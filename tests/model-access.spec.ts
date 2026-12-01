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
    await page.getByLabel('项目名称', { exact: true }).fill('PM05 I0');
    await page.getByRole('button', { name: '选择父目录并新建' }).click();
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
