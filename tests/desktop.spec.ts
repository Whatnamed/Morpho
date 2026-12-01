import { test, expect, _electron as electron, chromium, type ElectronApplication, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile, readFile, mkdir, rename, symlink, readdir } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

async function storageLifecycle(page: Page, app: ElectronApplication, profile: string) {
  // Native dialog selection is controlled in Main; all business writes use the release IPC/service.
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
  }, profile);
  await expect(page.evaluate(() => window.morpho.project({ type: 'open', path: 'C:/Windows' }))).rejects.toThrow('Directory has not been selected');
  await page.getByLabel('项目名称', { exact: true }).fill('Persisted');
  await page.getByRole('button', { name: '选择父目录并新建' }).click();
  await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toBeVisible();
  const list = await page.evaluate(() => window.morpho.project({ type: 'list' }));
  if (!list.ok) throw new Error(list.error.message);
  const project = list.value.opened![0];
  const file = join(project.path, '.morpho', 'project.sqlite');
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare('SELECT id FROM project').get()!.id).toBe(project.id);
    const events = await page.evaluateHandle(() => {
      const changes: string[] = []; const stop = window.morpho.onProjectChange(change => changes.push(change.projectId));
      return { changes, stop };
    });
    await page.getByLabel('卡片标题', { exact: true }).fill('Real SQLite card');
    await page.getByLabel(/^卡片正文/).fill('Committed in utilityProcess');
    await page.getByRole('button', { name: '创建主题卡及摆放' }).click();
    await expect(page.getByTestId('workspace-object')).toHaveCount(1);
    expect(db.prepare('SELECT count(*) AS n FROM objects').get()!.n).toBe(1);
    expect(await events.evaluate(value => value.changes)).toEqual([project.id]);
    db.exec("CREATE TRIGGER fail_save BEFORE INSERT ON objects BEGIN SELECT RAISE(FAIL,'real SQLite fixture failure'); END");
    await page.getByLabel('卡片标题', { exact: true }).fill('First unsaved');
    await page.getByLabel(/^卡片正文/).fill('unsaved first content');
    await page.getByRole('button', { name: '创建主题卡及摆放' }).click();
    await expect(page.getByTestId('save-failure')).toContainText('real SQLite fixture failure');
    await page.getByLabel('卡片标题', { exact: true }).fill('Second unsaved');
    await page.getByLabel(/^卡片正文/).fill('unsaved second content');
    await page.getByRole('button', { name: '创建主题卡及摆放' }).click();
    await expect(page.getByRole('button', { name: '重试保存', exact: true })).toHaveCount(2);
    db.exec('DROP TRIGGER fail_save');
    await page.getByRole('button', { name: '右移 20', exact: true }).click();
    await page.getByRole('button', { name: '刷新目录', exact: true }).click();
    await expect(page.getByTestId('save-failure')).toBeVisible();
    expect(db.prepare('SELECT count(*) AS n FROM revisions').get()!.n).toBe(1);
    expect(await events.evaluate(value => value.changes)).toHaveLength(2);
    await page.getByLabel(/^卡片正文/).fill('draft typed after both failures');
    await page.getByRole('button', { name: '抢救导出', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('已导出可抢救数据');
    const destination = (await page.getByTestId('project-message').textContent())!.replace('已导出可抢救数据：', '');
    const rescued = JSON.parse(await readFile(join(destination, 'uncommitted.json'), 'utf8'));
    expect(rescued.status).toBe('uncommitted');
    expect(rescued.commands.map((command: { actions: { content: { text: string } }[] }) => command.actions[0].content.text)).toEqual(['unsaved first content', 'unsaved second content']);
    expect(rescued.draft.text).toBe('draft typed after both failures');
    const committed = JSON.parse(await readFile(join(destination, 'workspace.json'), 'utf8'));
    expect(committed.revisions).toHaveLength(1); expect(committed.revisions[0].content.text).toBe('Committed in utilityProcess');
    await page.getByRole('button', { name: '放弃此未保存操作', exact: true }).nth(1).click();
    await expect(page.getByRole('button', { name: '重试保存', exact: true })).toHaveCount(1);
    await page.getByRole('button', { name: '重试保存', exact: true }).click();
    await expect(page.getByTestId('workspace-object')).toHaveCount(2);
    await expect(page.getByTestId('workspace-object').filter({ hasText: 'First unsaved' })).toContainText('unsaved first content');
    await expect(page.getByLabel(/^卡片正文/)).toHaveValue('draft typed after both failures');
    await expect(page.getByTestId('save-failure')).toHaveCount(0);
    await events.evaluate(value => value.stop());
    } finally { db.close(); }
  await page.getByRole('button', { name: '关闭项目', exact: true }).click();
  const denied = await page.evaluate(id => window.morpho.project({ type: 'workspace', projectId: id }), project.id);
  expect(denied).toMatchObject({ ok: false, error: { code: 'closed' } });
  await page.getByRole('button', { name: 'Persisted', exact: true }).click();
  await expect(page.getByTestId('workspace-object')).toHaveCount(2);
  // Kill/reconnect does not replay unknown writes; the catalog survives the real host restart.
  const pid = (await page.evaluate(() => window.morpho.getRuntime())).pid;
  process.kill(pid);
  await expect(page.getByRole('status')).toHaveAttribute('data-status', 'disconnected');
  await page.getByRole('button', { name: '重新连接', exact: true }).click();
  await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
  await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Persisted', exact: true }).click();
  await expect(page.getByTestId('workspace-object')).toHaveCount(2);
  // Leave it open: normal application shutdown must checkpoint and close this database.
}

test('real utilityProcess loads Pi and validates file SQLite', async ({}, testInfo) => {
  const profile = await mkdtemp(join(tmpdir(), 'morpho-e2e-'));
  const packaged = testInfo.project.name === 'packaged';
  const dev = testInfo.project.name === 'dev';
  const browser = dev ? await chromium.connectOverCDP(process.env.MORPHO_CDP_URL!) : undefined;
  const app = dev ? undefined : await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--compatibility-probe', `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: dev ? process.env.ELECTRON_RENDERER_URL ?? '' : '' }
  });
  app?.process().stderr?.on('data', (data) => console.log(String(data)));
  let backendPid: number | undefined;
  try {
    const page = app ? await app.firstWindow() : browser!.contexts()[0].pages()[0];
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const info = await page.evaluate(() => window.morpho.getRuntime());
    console.log(JSON.stringify(info, null, 2));
    expect(info.probe).toMatchObject({ piCore: '1.6.1', piAi: '1.6.1', journalMode: 'wal', synchronous: 2, foreignKeys: 1, ftsMatches: 1, backupRows: 1 });
    backendPid = info.pid;
    if (app) expect(info.pid).not.toBe(app.process().pid);
    if (packaged) {
      expect(info.entry).toContain('app.asar');
      expect(info.probe!.piCorePath).toContain('app.asar');
      expect(info.probe!.piAiPath).toContain('app.asar');
    }

    const results = await page.evaluate(() => Promise.all(Array.from({ length: 24 }, () => window.morpho.getRuntime())));
    expect(results.every(result => result.pid === info.pid)).toBe(true);
    const subscriptions = await page.evaluateHandle(() => {
      const kept: string[] = [], removed: string[] = [];
      const stop = window.morpho.onState(state => kept.push(state.status));
      window.morpho.onState(state => removed.push(state.status))();
      return { kept, removed, stop };
    });
    process.kill(info.pid);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'disconnected');
    await expect(page.evaluate(() => window.morpho.getRuntime())).rejects.toThrow(/unavailable/);
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const next = await page.evaluate(() => window.morpho.getRuntime());
    backendPid = next.pid;
    expect(next.pid).not.toBe(info.pid);
    expect(await subscriptions.evaluate(value => value.kept)).toEqual(['disconnected', 'connecting', 'ready']);
    expect(await subscriptions.evaluate(value => value.removed)).toEqual([]);
    await subscriptions.evaluate(value => value.stop());
    await page.evaluate(() => Promise.all([window.morpho.reconnect(), window.morpho.reconnect()]));
    expect((await page.evaluate(() => window.morpho.getRuntime())).pid).toBe(next.pid);

    expect(await page.evaluate(() => ({ node: typeof Reflect.get(window, 'require'), process: typeof Reflect.get(window, 'process'), ipc: typeof Reflect.get(window, 'ipcRenderer'), keys: Object.keys(window.morpho).sort() }))).toEqual({ node: 'undefined', process: 'undefined', ipc: 'undefined', keys: ['asset', 'chooseDirectory', 'getRuntime', 'getState', 'importFiles', 'onProjectChange', 'onState', 'project', 'reconnect'] });
    const privateFile = join(profile, 'private-fixture.txt');
    await writeFile(privateFile, 'must-not-be-readable-from-renderer');
    await expect(page.evaluate(url => fetch(url).then(response => response.status), pathToFileURL(privateFile).href)).rejects.toThrow();
    for (const [url, status] of [
      ['morpho-asset://original/project/asset', 403],
      ['morpho-asset://thumb/project/asset?path=C:/Windows/win.ini', 400],
      ['morpho-asset://original/C:/Windows/win.ini', 400]
    ] as const) {
      expect(await page.evaluate(async url => (await fetch(url)).status, url)).toBe(status);
    }
    if (app) {
      expect(await app.evaluate(({ BrowserWindow }) => {
        const prefs = (BrowserWindow.getAllWindows()[0].webContents as unknown as { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences();
        return { sandbox: prefs.sandbox, isolation: prefs.contextIsolation, node: prefs.nodeIntegration };
      })).toEqual({ sandbox: true, isolation: true, node: false });
      // A test-owned preload exercises malformed input through real ipcRenderer.invoke.
      const testPreload = join(profile, 'test-bridge.cjs');
      await writeFile(testPreload, "const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('testIpc',{invoke:(channel,input)=>ipcRenderer.invoke(channel,input)});");
      await app.evaluate(({ BrowserWindow }, filePath) => {
        BrowserWindow.getAllWindows()[0].webContents.session.registerPreloadScript({ type: 'frame', filePath });
      }, testPreload);
      await page.reload();
      await expect(page.evaluate(() => (window as unknown as { testIpc: { invoke: (channel: string, input: unknown) => Promise<unknown> } }).testIpc.invoke('backend:runtime', { sql: 'SELECT 1' }))).rejects.toThrow();
      expect(await app.evaluate(async ({ BrowserWindow }, preload) => {
        const trusted = BrowserWindow.getAllWindows()[0];
        const other = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false } });
        await other.loadURL('data:text/html,untrusted');
        try { await other.webContents.executeJavaScript("testIpc.invoke('backend:state', {})"); return 'unexpected success'; }
        catch (error) { return String(error); }
        finally { other.destroy(); trusted.focus(); }
      }, testPreload)).toContain('Untrusted IPC sender');
      const entry = page.url();
      await page.evaluate(() => { window.open('https://example.com'); location.href = 'https://example.com'; });
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getURL())).toBe(entry);
      expect((await page.evaluate(() => window.morpho.getRuntime())).pid).toBe(next.pid);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
      if (packaged) {
        expect(await page.evaluate(() => new Promise(resolve => {
          const script = document.createElement('script');
          script.textContent = 'window.inlineScriptExecuted = true'; document.body.append(script);
          resolve(Reflect.get(window, 'inlineScriptExecuted') === true);
        }))).toBe(false);
      }
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
      const executable = packaged ? resolve('dist/win-unpacked/Morpho.exe') : createRequire(import.meta.url)('electron') as string;
      const secondEnv = { ...process.env };
      delete secondEnv.ELECTRON_RUN_AS_NODE;
      const second = spawn(executable, [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: secondEnv });
      second.stderr?.on('data', data => console.log('Second instance:', String(data)));
      const exited = once(second, 'exit');
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(false);
      expect((await exited)[0]).toBe(0);
      expect(await app.evaluate(({ app }) => app.getAppMetrics().filter(metric => metric.name === 'Morpho Backend').length)).toBe(1);
      expect((await page.evaluate(() => window.morpho.getRuntime())).pid).toBe(next.pid);
      await page.screenshot({ path: testInfo.outputPath('desktop.png') });
    }
    if (dev) await page.evaluate(() => window.close());
  } finally {
    await app?.close();
    await browser?.close();
    if (backendPid) await expect.poll(() => { try { process.kill(backendPid!, 0); return true; } catch { return false; } }).toBe(false);
    await rm(profile, { recursive: true, force: true });
  }
});

test('project storage, persistent failure feedback, rescue and restart in the real desktop host', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Storage flow runs in built and packaged hosts; dev retains the PM-01 compatibility probe');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-project-e2e-'));
  const packaged = testInfo.project.name === 'packaged';
  const launch = () => electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  let app = await launch();
  try {
    let page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await storageLifecycle(page, app, profile);
    await page.screenshot({ path: testInfo.outputPath('project-storage.png') });
    let pid = (await page.evaluate(() => window.morpho.getRuntime())).pid;
    await app.close();
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
    const db = new DatabaseSync(join(profile, 'Persisted', '.morpho', 'project.sqlite'));
    expect(db.prepare('PRAGMA quick_check').get()!.quick_check).toBe('ok');
    expect(db.prepare('SELECT count(*) AS n FROM objects').get()!.n).toBe(2); db.close();
    app = await launch(); page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await page.getByRole('button', { name: 'Persisted', exact: true }).click();
    await expect(page.getByTestId('workspace-object')).toHaveCount(2);
    pid = (await page.evaluate(() => window.morpho.getRuntime())).pid;
    await app.close();
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }); }
});

test('registered identity and internal path boundaries in the real desktop host', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Path and identity regression uses built and packaged Windows hosts');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-path-e2e-'));
  const packaged = testInfo.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    async function select(path: string) { await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, path); }
    await select(profile);
    for (const name of ['Original', 'Replacement']) {
      await page.getByLabel('项目名称', { exact: true }).fill(name);
      await page.getByRole('button', { name: '选择父目录并新建', exact: true }).click();
      await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toBeVisible();
      await page.getByRole('button', { name: '关闭项目', exact: true }).click();
      await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toHaveCount(0);
    }
    const original = join(profile, 'Original'), moved = join(profile, 'Moved');
    await rename(original, moved); await rename(join(profile, 'Replacement'), original);
    await page.getByRole('button', { name: 'Original', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('identity:');
    await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toHaveCount(0);
    await select(original); await page.getByRole('button', { name: '打开项目目录', exact: true }).click();
    await expect(page.getByRole('group', { name: 'Replacement', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '关闭项目', exact: true }).click();
    await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toHaveCount(0);

    const malicious = join(profile, 'redirected'); await mkdir(malicious);
    await symlink(join(moved, '.morpho'), join(malicious, '.morpho'), 'junction');
    const outside = await readFile(join(moved, '.morpho', 'project.sqlite'));
    await select(malicious); await page.getByRole('button', { name: '打开项目目录', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('invalid:');
    await select(profile); await page.getByRole('button', { name: '导出所选目录原始数据库', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('invalid:');
    expect((await readdir(profile)).filter(name => name.startsWith('morpho-raw-rescue-'))).toHaveLength(0);
    expect(await readFile(join(moved, '.morpho', 'project.sqlite'))).toEqual(outside);

    await select(moved); await page.getByRole('button', { name: '打开项目目录', exact: true }).click();
    await expect(page.getByRole('button', { name: '关闭项目', exact: true })).toBeVisible();
    const list = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!list.ok) throw new Error(list.error.message);
    const project = list.value.opened![0];
    await mkdir(join(moved, '.morpho', 'tmp')); await writeFile(join(moved, '.morpho', 'tmp', 'input.bin'), 'temporary');
    await symlink(join(moved, '.morpho'), join(moved, 'alias'), 'junction');
    for (const path of ['.MORPHO/TMP/input.bin', 'alias/tmp/input.bin', '.MORPHO/PROJECT.SQLITE', 'alias/project.sqlite']) {
      const bytes = await readFile(join(moved, path));
      const asset = { id: randomUUID(), path, ownership: 'internal' as const, mime: 'application/octet-stream', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      expect(await page.evaluate(({ projectId, asset }) => window.morpho.project({ type: 'command', projectId, command: { type: 'batch', actions: [{ type: 'asset', asset }] } }), { projectId: project.id, asset })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    }
  } finally { await app.close(); await rm(profile, { recursive: true, force: true }); }
});

test('normal startup, real host launch failure and pending-request interruption', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Dev is launched once by npm run dev; fault injection uses Main debugger in built/packaged hosts');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-faults-'));
  const packaged = testInfo.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  let pid: number | undefined;
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const runtime = await page.evaluate(() => window.morpho.getRuntime());
    pid = runtime.pid;
    expect(runtime.probe).toBeUndefined();
    // Intercept only the test process's next fork; the actual utilityProcess still launches and fails.
    await app.evaluate(({ utilityProcess }, badPath) => {
      const fork = utilityProcess.fork;
      utilityProcess.fork = (...args) => { utilityProcess.fork = fork; args[0] = badPath; return fork(...args); };
    }, join(profile, 'missing-backend.js'));
    process.kill(pid);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'disconnected');
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect(page.getByRole('alert')).toContainText(/Backend exited/);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', /disconnected|error/);
    await app.evaluate(({ utilityProcess }) => {
      const fork = utilityProcess.fork;
      utilityProcess.fork = (...args) => {
        utilityProcess.fork = fork;
        const child = fork(...args);
        Reflect.set(utilityProcess, 'testChild', child);
        return child;
      };
    });
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    pid = (await page.evaluate(() => window.morpho.getRuntime())).pid;
    await expect(page.getByRole('alert')).toHaveCount(0);
    // Terminate the real child exactly as Main posts an admitted request, before a reply is possible.
    await app.evaluate(({ utilityProcess }) => {
      const child = Reflect.get(utilityProcess, 'testChild') as Electron.UtilityProcess;
      const post = child.postMessage.bind(child);
      child.postMessage = (...args) => { child.postMessage = post; child.kill(); post(...args); };
    });
    await expect(page.evaluate(() => window.morpho.getRuntime())).rejects.toThrow(/disconnected|closed|exited/i);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'disconnected');
    await page.getByRole('button', { name: '重新连接' }).click();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const recovered = await page.evaluate(() => window.morpho.getRuntime());
    expect(recovered.pid).not.toBe(pid);
    pid = recovered.pid;
    expect(await app.evaluate(({ app }) => app.getAppMetrics().filter(metric => metric.name === 'Morpho Backend').length)).toBe(1);
  } finally {
    await app.close();
    if (pid) await expect.poll(() => { try { process.kill(pid!, 0); return true; } catch { return false; } }).toBe(false);
    await rm(profile, { recursive: true, force: true });
  }
});
