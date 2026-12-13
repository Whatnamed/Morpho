import { activeWorkbench, createProject, delayProjectWrite, importProjectFolder } from './project-ui';
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { insertPlan } from '../src/backend/images/store';
import { ProjectService } from '../src/backend/projects/service';
import type { ProjectInfo } from '../src/shared/projects';

async function seedProject(projects: ProjectService, parent: string, name: string) {
  const result = await projects.request({ type: 'create', parent, name });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.project!;
}

async function launch(profile: string, packaged: boolean) {
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  await app.evaluate(({ dialog }) => {
    const observed: string[] = [];
    Reflect.set(globalThis, 'testedCloseDialogs', observed);
    Reflect.set(globalThis, 'testedCloseResponse', 0);
    dialog.showMessageBox = async (windowOrOptions: Electron.BaseWindow | Electron.MessageBoxOptions, options?: Electron.MessageBoxOptions) => {
      const box = options ?? windowOrOptions as Electron.MessageBoxOptions;
      observed.push(box.detail ?? box.message);
      return { response: Reflect.get(globalThis, 'testedCloseResponse'), checkboxChecked: false };
    };
    dialog.showErrorBox = (_title, message) => { observed.push(message); };
  });
  return app;
}

const dialogs = (app: ElectronApplication) => app.evaluate(() => Reflect.get(globalThis, 'testedCloseDialogs') as string[]);
const closeWindow = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => {
  setImmediate(() => BrowserWindow.getAllWindows()[0].close());
});
const openProject = (page: Page, name: string) => page.getByTestId('project-catalog').getByRole('button', { name, exact: true }).click();

async function cleanup(app: ElectronApplication | undefined, child: ChildProcess | undefined, profile: string) {
  if (app && child?.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit');
    await app.evaluate(({ app }) => { setImmediate(() => app.exit(0)); }).catch(() => child.kill());
    await exit;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}

test('GR-03 project drafts survive collapse, tabs, disconnect and independent saves with OCC', async ({}, info) => {
  test.skip(info.project.name === 'dev');
  const profile = await mkdtemp(join(tmpdir(),'morpho-gr03-'));
  const projects = new ProjectService(join(profile,'catalog'));
  const {id:projectId} = await seedProject(projects,profile,'Draft');
  await projects.shutdown();
  const app = await launch(profile,info.project.name==='packaged');
  try {
    const page = await app.firstWindow(), bench = activeWorkbench(page);
    const panel = bench.getByTestId('project-settings-panel');
    const open = () => bench.getByRole('button',{name:'项目设置',exact:true}).click();
    const name = panel.getByLabel('项目名称'), overview = panel.getByLabel('项目概况');
    const instructions = panel.getByLabel('项目指令',{exact:true});
    await openProject(page,'Draft');
    await open();
    await name.fill('Keep name');
    await overview.fill('Keep overview');
    await instructions.fill('Keep instructions');
    await panel.getByText('收起',{exact:true}).click();
    await open();
    await expect(overview).toHaveValue('Keep overview');
    await bench.getByTestId('canvas-host').press('Escape');
    await expect(panel).toBeHidden();
    await page.getByRole('navigation',{name:'应用导航'}).getByText('主页',{exact:true}).click();
    await page.getByTestId('project-tab').getByText('Draft',{exact:true}).click();
    await open();
    await expect(name).toHaveValue('Keep name');
    await expect(instructions).toHaveValue('Keep instructions');
    await panel.getByText('收起',{exact:true}).click();
    await bench.getByRole('button',{name:'文字生图'}).click();
    const quick = bench.getByRole('form',{name:'快速生图'});
    await quick.getByLabel('生成指令').fill('Keep prompt');
    await quick.getByText('生成参数',{exact:true}).click();
    await quick.getByRole('spinbutton',{name:'张数'}).fill('3');
    const initial = await page.evaluate(projectId=>window.morpho.preferences({type:'getProject',projectId}),projectId);
    if (!initial.ok) throw new Error(initial.error.message);
    expect(await page.evaluate(input=>window.morpho.preferences(input),{type:'setProjectInstructions' as const,
      projectId,expectedRowVersion:initial.value.project!.rowVersion,overview:'External',instructions:'New rules'})).toMatchObject({ok:true});
    process.kill((await page.evaluate(()=>window.morpho.getRuntime())).pid);
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','disconnected');
    await closeWindow(app);
    await expect.poll(()=>dialogs(app)).toEqual([expect.stringMatching(/Draft.*项目设置/)]);
    await page.getByRole('button',{name:'重新连接'}).click();
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    await openProject(page,'Draft');
    await expect(bench.getByTestId('canvas-host')).toBeVisible();
    await expect(quick.getByLabel('生成指令')).toHaveValue('Keep prompt');
    await quick.getByText('生成参数',{exact:true}).click();
    await expect(quick.getByRole('spinbutton',{name:'张数'})).toHaveValue('3');
    await quick.getByText('生成参数',{exact:true}).click();
    await quick.getByLabel('生成指令').fill('');
    await quick.getByText('收起').click();
    if (!await panel.isVisible()) await open();
    await expect(panel).toContainText('New rules');
    await expect(name).toHaveValue('Keep name');
    await expect(overview).toHaveValue('Keep overview');
    await expect(instructions).toHaveValue('Keep instructions');
    await expect(panel.getByText('保存项目指令',{exact:true})).toBeDisabled();
    await panel.getByText('保存名称').click();
    await expect(page.getByTestId('project-tab')).toContainText('Keep name');
    await expect(panel.getByText('放弃名称修改')).toHaveCount(0);
    await expect(instructions).toHaveValue('Keep instructions');
    await page.getByRole('button',{name:'关闭标签：Keep name'}).click();
    await expect(page.getByTestId('unsaved-close-confirm')).toContainText('项目设置');
    await page.getByText('取消关闭',{exact:true}).click();
    await panel.getByText('已核对，保留输入').click();
    await panel.getByText('保存项目指令').click();
    await expect(panel.getByTestId('project-instructions-status')).toContainText('已保存');
    expect(await page.evaluate(projectId=>window.morpho.preferences({type:'getProject',projectId}),projectId))
      .toMatchObject({ok:true,value:{project:{overview:'Keep overview',instructions:'Keep instructions'}}});
    await page.getByRole('button',{name:'关闭标签：Keep name'}).click();
    await expect(bench).toHaveCount(0);
  } finally {await cleanup(app,app.process(),profile);}
});

test('GR-01 keeps the original undo target and clears only the retried save warning', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged workbench');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-history-'));
  const projects = new ProjectService(join(profile, 'catalog'));
  const project = await seedProject(projects,profile,'History');
  const {id:projectId,path} = project;
  await seedImage(projects, project);
  await projects.shutdown();
  let app: ElectronApplication | undefined;
  const db = new DatabaseSync(join(path,'.morpho','project.sqlite'),{timeout:2000});
  try {
    app = await launch(profile,info.project.name === 'packaged');
    const page = await app.firstWindow(), bench = activeWorkbench(page);
    await delayProjectWrite(page,app,'redo');
    await openProject(page,'History');
    const undo = bench.getByRole('button',{name:'撤销',exact:true}), redo = bench.getByRole('button',{name:'重做',exact:true});
    const warning = bench.getByTestId('save-failure');
    const retry = warning.getByRole('button',{name:'重试保存',exact:true});
    const create = async (title:string) => {
      const objectId=randomUUID();
      const result=await page.evaluate(({projectId,title,objectId})=>window.morpho.project({type:'command',projectId,
        command:{type:'batch',actions:[{type:'create',objectId,revisionId:crypto.randomUUID(),kind:'topic',
          content:{version:1,title,text:''},assets:[],inputs:[]},
          {type:'place',objectId,instanceId:crypto.randomUUID(),geometry:{x:80,y:80,width:200,height:110,order:0}}]}}),
        {projectId,title,objectId});
      expect(result.ok).toBe(true);
      const node=bench.locator(`[data-object-id="${objectId}"][data-node-kind="topic"]`);
      await expect(node).toBeVisible();
      return node;
    };
    await expect(undo).toBeDisabled();
    await expect(redo).toBeDisabled();
    const results=bench.getByText('生图结果',{exact:true});
    await results.click();
    const card=bench.locator('.m-image-results').getByRole('article',{name:'图像任务'});
    await expect(card).toContainText('没有任务 ID，无法查询原任务');
    await expect(card.getByRole('button',{name:/查询原任务|恢复保存/})).toHaveCount(0);
    await expect(card.getByRole('button',{name:/确认重新生成/})).toBeVisible();
    await results.click();
    const a=await create('A');
    const blockUndo="CREATE TRIGGER reject_undo BEFORE UPDATE ON objects BEGIN SELECT RAISE(FAIL,'undo blocked'); END";
    db.exec(blockUndo);
    await undo.click();
    await expect(warning).toContainText('undo blocked');
    db.exec("CREATE TRIGGER reject_view BEFORE INSERT ON view_settings WHEN NEW.key='canvas' BEGIN SELECT RAISE(FAIL,'view blocked'); END");
    await bench.getByRole('button',{name:'100%',exact:true}).click();
    const viewRetry=warning.getByRole('button',{name:'重试保存视口'});
    await expect(viewRetry).toBeVisible();
    db.exec('DROP TRIGGER reject_view; DROP TRIGGER reject_undo');
    await viewRetry.click();
    await expect(viewRetry).toHaveCount(0);
    await expect(warning).toContainText('undo blocked');
    const b=await create('B');
    await retry.click();
    await expect(page.getByTestId('project-message')).toContainText('放弃此项后重新操作');
    await expect(a).toBeVisible();
    await expect(b).toBeVisible();
    await warning.getByRole('button',{name:'放弃此未保存操作'}).click();
    await expect(warning).toHaveCount(0);
    db.exec(blockUndo);
    await undo.click();
    await expect(retry).toBeVisible();
    db.exec('DROP TRIGGER reject_undo');
    await retry.click();
    await expect(warning).toHaveCount(0);
    await expect(b).toHaveCount(0);
    await expect(a).toBeVisible();
    await expect(redo).toBeEnabled();
    await redo.click();
    await expect(warning).toContainText('操作结果未确认');
    await expect(b).toBeVisible();
    await expect(retry).toHaveCount(0);
    await expect(redo).toBeDisabled();
    // A new failure in the same direction cannot confirm the earlier attempt.
    await undo.click();
    await expect(b).toHaveCount(0);
    db.exec(blockUndo);
    await redo.click();
    await expect(retry).toHaveCount(1);
    await warning.getByRole('button',{name:'已核对，移除提示'}).click();
    await expect(retry).toHaveCount(1);
    expect(await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectId))
      .toMatchObject({ ok: true, value: { failedCommands: [{ command: { type: 'redo', historyId: expect.any(String) } }] } });
    await warning.getByRole('button',{name:'放弃此未保存操作'}).click();
    await expect(warning).toHaveCount(0);
    await expect(redo).toBeEnabled();
    await expect(b).toHaveCount(0);
  } finally {
    db.close();
    await cleanup(app,app?.process(),profile);
  }
});

test('GR-01 exposes a late redo storage failure alongside an independent batch failure', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged workbench');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-late-failure-'));
  const projects = new ProjectService(join(profile, 'catalog'));
  const { id, path } = await seedProject(projects, profile, 'Late');
  await projects.shutdown();
  let app: ElectronApplication | undefined;
  const db = new DatabaseSync(join(path, '.morpho', 'project.sqlite'), { timeout: 2000 });
  try {
    app = await launch(profile, info.project.name === 'packaged');
    const page = await app.firstWindow(), bench = activeWorkbench(page);
    await delayProjectWrite(page, app, 'redo');
    await openProject(page, 'Late');
    const button = (name: string) => bench.getByRole('button', { name, exact: true });
    const warning = bench.getByTestId('save-failure');
    const canvas = () => page.evaluate(projectId => window.morpho.project({ type: 'canvas', projectId }), id);
    await button('新建主题卡').click();
    await bench.getByLabel('主题卡正文').fill('redo target');
    await button('保存修改').click();
    await expect(bench.getByTestId('canvas-node')).toContainText('redo target');
    await button('撤销').click();
    await expect(button('重做')).toBeEnabled();
    db.exec(`CREATE TRIGGER reject_batch BEFORE INSERT ON revisions BEGIN SELECT RAISE(FAIL,'batch blocked'); END;
      CREATE TRIGGER reject_redo BEFORE UPDATE ON objects BEGIN SELECT RAISE(FAIL,'redo blocked'); END`);
    await button('新建主题卡').click();
    await expect(warning).toContainText('batch blocked');
    await button('重做').click();
    await expect(warning).toContainText('操作结果未确认');
    await expect(warning).toContainText('redo blocked');
    expect(await canvas()).toMatchObject({ ok: true, value: { failedCommands: [
      { command: { type: 'batch' } }, { command: { type: 'redo', historyId: expect.any(String) } }
    ] } });
    await expect(button('重试保存')).toHaveCount(2);
    await expect(button('已核对，移除提示')).toHaveCount(0);
    db.exec('DROP TRIGGER reject_redo; DROP TRIGGER reject_batch');
    await button('重试保存').last().click();
    await expect(bench.getByTestId('canvas-node')).toContainText('redo target');
    await expect(warning).toContainText('batch blocked');
    await button('放弃此未保存操作').click();
    await expect(warning).toHaveCount(0);
    expect(await canvas()).toMatchObject({ ok: true, value: { failedCommands: [], project: { saveError: null } } });
  } finally {
    db.close();
    await cleanup(app, app?.process(), profile);
  }
});

test('M0-Fix-01 keeps project drafts through close cancellation, switching and real host disconnect', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses the real built and packaged Electron window close');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-close-'));
  const projects = new ProjectService(join(profile, 'catalog'));
  await seedProject(projects, profile, 'Sketch');
  const notes = await seedProject(projects, profile, 'Notes');
  await projects.shutdown();
  let app: ElectronApplication | undefined;
  let child: ChildProcess | undefined;
  try {
    app = await launch(profile, info.project.name === 'packaged');
    child = app.process();
    const page = await app.firstWindow();
    const nav = page.getByRole('navigation', { name: '应用导航' });
    const confirm = page.getByTestId('unsaved-close-confirm');
    const closeProject = page.getByRole('button', { name: '关闭项目', exact: true });
    const back = () => nav.getByRole('button', { name: '主页', exact: true }).click();
    const cancel = () => confirm.getByRole('button', { name: '取消关闭' }).click();
    await openProject(page, 'Sketch');
    await page.getByRole('button', { name: '新建主题卡', exact: true }).click();
    const topic = page.getByLabel('主题卡正文', { exact: true });
    const chat = page.getByLabel('问 AI 输入', { exact: true });
    await topic.fill('Uncommitted topic');
    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    await expect(page.getByLabel('当前会话')).not.toHaveValue('');
    await chat.fill('Saved chat draft');
    await closeProject.click();
    await expect(confirm).toContainText('主题卡编辑');
    await expect(confirm).not.toContainText('聊天草稿');
    await cancel();
    await expect(topic).toHaveValue('Uncommitted topic');
    await back();
    await openProject(page, 'Sketch');
    await expect(chat).toHaveValue('Saved chat draft');
    await expect(page.getByLabel('当前会话')).not.toHaveValue('');
    await chat.fill('x'.repeat(64001));
    await back();

    await openProject(page, 'Notes');
    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    await page.getByRole('button', { name: /项目记忆 \(v0\)/ }).click();
    await page.getByRole('button', { name: '编辑记忆' }).click();
    const memory = page.getByLabel('项目记忆正文');
    await memory.fill('Uncommitted memory');
    const db = new DatabaseSync(join(notes.path, '.morpho', 'project.sqlite'));
    try {
      db.exec("CREATE TRIGGER fail_command BEFORE INSERT ON revisions BEGIN SELECT RAISE(FAIL,'UI command write failed'); END");
      await page.getByRole('button', { name: '新建主题卡', exact: true }).click();
      await expect(page.getByTestId('save-failure')).toContainText('UI command write failed');
    } finally { db.close(); }
    await closeProject.click();
    await expect(confirm).toContainText('项目记忆草稿、1 条失败命令');
    await expect(confirm).not.toContainText('Sketch');
    await cancel();
    await expect(memory).toHaveValue('Uncommitted memory');
    const allRisks = expect.stringMatching(/Sketch[^\n]+主题卡编辑、聊天草稿\n.*Notes.*项目记忆草稿、1 条失败命令/);
    await closeWindow(app);
    await expect.poll(() => dialogs(app!)).toEqual([allRisks]);
    await back();
    const closeFromHome = (name: string) => nav.getByRole('button', { name: '关闭标签：' + name, exact: true }).click();
    await closeFromHome('Sketch');
    await expect(confirm).toContainText('主题卡编辑、聊天草稿');
    await expect(confirm).not.toContainText('Notes');
    await cancel();
    await closeWindow(app);
    await expect.poll(() => dialogs(app!)).toEqual([allRisks, allRisks]);
    await closeFromHome('Notes');
    await confirm.getByRole('button', { name: '确认仍关闭' }).click();
    await expect(nav.getByRole('button', { name: '关闭标签：Notes', exact: true })).toHaveCount(0);

    process.kill((await page.evaluate(() => window.morpho.getRuntime())).pid);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'disconnected');
    await closeWindow(app);
    await expect.poll(() => dialogs(app!)).toHaveLength(3);
    expect((await dialogs(app))[2]).toMatch(/Sketch.*主题卡编辑、聊天草稿/);
    expect(page.isClosed()).toBe(false);
    await app.evaluate(() => { Reflect.set(globalThis, 'testedCloseResponse', 1); });
    const exited = once(child, 'exit');
    await closeWindow(app);
    expect((await exited)[0]).toBe(0);
  } finally { await cleanup(app, child, profile); }
});

async function seedImage(projects: ProjectService, project: ProjectInfo, bytes?: Buffer) {
  const [operation, slot, attempt, asset, object, revision, instance] = Array.from({ length: 7 }, () => randomUUID());
  const db = projects.context(project.id).db;
  insertPlan(db, operation, project.id, {
    prompt: 'Offline image receipt', refs: [], review: false,
    parameters: { profileId: randomUUID(), ratio: '1:1', resolution: '1K', count: 1 }
  });
  db.prepare("UPDATE image_operations SET status='approved' WHERE id=?").run(operation);
  db.prepare('INSERT INTO image_slots(id,operationId,position) VALUES(?,?,0)').run(slot, operation);
  db.prepare(`INSERT INTO image_attempts(id,slotId,identity,taskId,remote,assetId,objectId,revisionId,instanceId,digest,format,credits)
    VALUES(?,?,'offline',?,?,?,?,?,?,?,?,?)`).run(attempt, slot, bytes ? 'original-task' : null, bytes ? 'succeeded' : 'unknown',
    asset, object, revision, instance, bytes ? createHash('sha256').update(bytes).digest('hex') : null, bytes ? 'png' : null, bytes ? 600 : null);
  if (bytes) {
    await mkdir(join(project.path, '.morpho', 'tmp'));
    await writeFile(join(project.path, '.morpho', 'tmp', asset), bytes);
    db.exec("CREATE TRIGGER fail_result BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'offline image result'); END");
  }
  return attempt;
}

test('M0-Fix-01 reports background image rescue and keeps a corrupt catalog independent of shutdown', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Uses isolated cold startup and restart in built and packaged hosts');
  const profile = await mkdtemp(join(tmpdir(), 'morpho-close-catalog-'));
  const projects = new ProjectService(join(profile, 'catalog'));
  const index = join(projects.dataDirectory, 'projects.json');
  const visible = await seedProject(projects, profile, 'Visible');
  const recovering = await seedProject(projects, profile, 'Recovered');
  const background = await seedProject(projects, profile, 'Background');
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#486f63' } }).png().toBuffer();
  const attemptId = await seedImage(projects, recovering, image);
  await seedImage(projects, background);
  await writeFile(join(background.path, 'sources', 'note.md'), '# Background connection');
  await projects.shutdown();
  const valid = await readFile(index), broken = '{invalid projects index';
  const packaged = info.project.name === 'packaged';
  let app: ElectronApplication | undefined;
  let child: ChildProcess | undefined;
  try {
    app = await launch(profile, packaged);
    child = app.process();
    let page = await app.firstWindow();
    await openProject(page, visible.name);
    await expect(page.getByTestId('project-workbench')).toContainText(visible.name);
    await expect.poll(() => page.evaluate(id => window.morpho.project({ type: 'workspace', projectId: id }), recovering.id)).toMatchObject({
      ok: true, value: { project: { saveError: expect.stringContaining('图像保存失败') } }
    });
    expect(await page.evaluate(() => window.morpho.project({ type: 'list' }))).toMatchObject({ ok: true, value: { opened: [{ id: visible.id }] } });
    const frozen = await page.evaluate(async id => {
      const scan = await window.morpho.asset({ type: 'scan', projectId: id });
      if (!scan.ok) throw new Error(scan.error);
      const file = scan.value.files!.find(f => f.path === 'sources/note.md')!;
      return window.morpho.asset({ type: 'freeze', projectId: id, source: { kind: 'file', id: file.id } });
    }, background.id);
    if (!frozen.ok || frozen.value.source?.kind !== 'frozen') throw new Error('Background freeze failed');
    const temp = join(background.path, '.morpho', 'tmp', frozen.value.source.id);
    expect((await stat(temp)).isFile()).toBe(true);

    await closeWindow(app);
    await expect.poll(() => dialogs(app!)).toEqual([expect.stringContaining(`「Recovered」（${recovering.path}）`)]);
    await writeFile(index, broken);
    await page.getByRole('button', { name: '关闭项目', exact: true }).click();
    await expect(page.getByTestId('home-view').getByRole('alert').filter({ hasText: '无法读取项目目录（projects.json）' }).first()).toContainText('无法读取项目目录');
    expect(await page.evaluate(id => window.morpho.project({ type: 'workspace', projectId: id }), visible.id)).toMatchObject({ ok: false, error: { code: 'closed' } });
    await closeWindow(app);
    await expect.poll(() => dialogs(app!)).toEqual([expect.any(String), expect.stringMatching(/Recovered.+从主页打开对应项目.+无法读取项目目录/)]);
    await writeFile(index, valid);
    await page.getByRole('button', { name: '刷新目录', exact: true }).click();
    await openProject(page, recovering.name);
    await expect(activeWorkbench(page)).toContainText(recovering.name);
    const db = new DatabaseSync(join(recovering.path, '.morpho', 'project.sqlite'));
    try {
      db.exec('DROP TRIGGER fail_result');
      await page.evaluate(({ projectId, attemptId }) => window.morpho.image({ type: 'recover', projectId, attemptId }), { projectId: recovering.id, attemptId });
      await expect.poll(() => db.prepare('SELECT attemptId FROM image_results').get()?.attemptId).toBe(attemptId);
    } finally { db.close(); }
    await writeFile(index, broken);
    let exited = once(child, 'exit');
    await closeWindow(app);
    expect((await exited)[0]).toBe(0);
    await expect(stat(temp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(index, 'utf8')).toBe(broken);

    app = await launch(profile, packaged);
    child = app.process();
    page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const home = page.getByTestId('home-view');
    await expect(home.getByRole('alert').filter({ hasText: '无法读取项目目录（projects.json）' }).first()).toContainText('无法读取项目目录');
    await expect(home.getByText('暂无项目。')).toHaveCount(0);
    expect(await page.evaluate(() => window.morpho.model({ type: 'get' }))).toMatchObject({ kind: 'settings' });
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, profile);
    await createProject(page, 'Blocked', true);
    const create = page.getByRole('dialog', { name: '新建项目' });
    await expect(create.getByRole('alert')).toContainText('无法读取项目目录');
    await create.getByRole('button', { name: '取消', exact: true }).click();
    await expect(stat(join(profile, 'Blocked'))).rejects.toMatchObject({ code: 'ENOENT' });
    await importProjectFolder(page);
    const initialize = page.getByRole('dialog', { name: '初始化本地文件夹' });
    await initialize.getByRole('button', { name: '确认初始化' }).click();
    await expect(initialize.getByRole('alert')).toContainText('无法读取项目目录');
    await initialize.getByRole('button', { name: '取消', exact: true }).click();
    await expect(stat(join(profile, '.morpho'))).rejects.toMatchObject({ code: 'ENOENT' });
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, visible.path);
    await importProjectFolder(page);
    await expect(activeWorkbench(page)).toContainText(visible.name);
    await activeWorkbench(page).getByRole('button', { name: '关闭项目', exact: true }).click();
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, profile);
    await home.getByRole('button', { name: '导出所选目录原始数据库' }).click();
    await expect(page.getByTestId('project-message')).toContainText('已导出可抢救数据');
    expect(await readFile(index, 'utf8')).toBe(broken);
    expect(await dialogs(app)).toEqual([]);
    exited = once(child, 'exit');
    await closeWindow(app);
    expect((await exited)[0]).toBe(0);
  } finally { await cleanup(app, child, profile); }
});
