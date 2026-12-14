import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import sharp from 'sharp';
import { ProjectService } from '../src/backend/projects/service';
import { ModelConfigService } from '../src/backend/config/model-config';
import type { imageFixture } from './image-fixture';
import { canary, responseFixture } from './model-fixtures';
import { openSettingsWindow } from './project-ui';

export async function imageDesktop(
  page: Page,
  app: ElectronApplication | undefined,
  profile: string,
  fixture: Awaited<ReturnType<typeof imageFixture>>
) {
  const data = join(profile, 'catalog'),
    projects = new ProjectService(data),
    config = new ModelConfigService(data);
  const result = await projects.request({ type: 'create', name: 'Image Studio', parent: profile });
  if (!result.ok) throw new Error(result.error.message);
  const projectId = result.value.project!.id;
  await projects.shutdown();
  const text = await responseFixture();
  try {
    const grs = config.change({
      type: 'provider',
      provider: { protocol: 'grsai', name: 'Test images', baseUrl: fixture.origin }
    }).providers[0];
    const llm = config
      .change({
        type: 'provider',
        provider: { protocol: 'openai-responses', name: 'Test text', baseUrl: text.baseUrl }
      })
      .providers.at(-1)!;
    const profileId = randomUUID(),
      chat = randomUUID();
    config.change({
      type: 'model',
      model: {
        kind: 'image',
        id: profileId,
        modelId: 'gpt-image-2.6',
        providerId: grs.id,
        edits: true,
        maxReferences: 2,
        ratios: ['1:1','16:9'],
        resolutions: ['1K'],
        mask: null,
        outpaint: null
      }
    });
    const moreRefs = randomUUID();
    config.change({ type:'model', model:{ id:moreRefs,kind:'image',modelId:'nano-banana-2.1',providerId:grs.id,edits:true,
      maxReferences:3,ratios:['1:1','16:9'],resolutions:['1K'],mask:true,outpaint:true } });
    config.change({
      type: 'model',
      model: {
        kind: 'reasoning',
        id: chat,
        modelId: 'offline-responses',
        providerId: llm.id,
        contextWindow: 64000,
        maxOutputTokens: 8192,
        supportsVision: true,
        supportsToolResultImages: true,
        supportsReasoning: false,
        thinkingLevels: [],
        promptCacheMode: 'unknown'
      }
    });
    config.change({
      type: 'defaults',
      defaults: { image: profileId, ratio: '1:1', resolution: '1K', chat, auxiliary: null }
    });
    config.change({ type: 'network', network: { mode: 'direct' } });
    const openModelSettings = () => page.evaluate(() => window.morpho.settingsWindow({ type: 'open', section: 'models' })).then(() => {});
    const settings = await openSettingsWindow(page, app, openModelSettings);
    for (const provider of [grs, llm]) {
      const popup = app ? app.waitForEvent('window') : page.context().waitForEvent('page');
      const saved = settings.evaluate((id) => window.morpho.credential({ providerId: id, action: 'enter' }), provider.id);
      const form = await popup;
      await form.getByLabel('API Key', { exact: true }).fill(canary);
      await form.getByLabel('仅当次使用').check();
      await form.getByRole('button', { name: '保存凭证' }).click();
      await saved;
    }
    await settings.getByRole('button', { name: '关闭设置' }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Image Studio', exact: true }).click();
    const canvas = page.getByTestId('canvas-host');
    const stopped = '本轮查询已结束，服务商最后报告仍在生成。';
    const recoverAfterObservation = async (slot: Locator, postIndex: number) => {
      await expect(slot).toContainText(stopped, { timeout: 15000 });
      await expect(slot).not.toContainText(/生成失败|已取消/);
      await expect(slot.getByRole('button', { name: /重新生成/ })).toHaveCount(0);
      const taskId = [...fixture.outcomes.keys()][postIndex];
      expect(fixture.queries.filter(id => id === taskId)).toHaveLength(120);
      fixture.outcomes.set(taskId, 'succeeded');
      await slot.getByRole('button', { name: '继续查询原任务' }).click();
      return taskId;
    };
    const state = async () => {
      const result = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectId);
      if (!result.ok || !result.value.canvas) throw new Error('Canvas projection unavailable');
      return result.value.canvas;
    };
    const workLocation = () => canvas.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const transform = getComputedStyle(el.querySelector('.react-flow__viewport')!).transform;
      const { a: zoom, e: x, f: y } = new DOMMatrixReadOnly(transform);
      return { transform, point: { x: Math.round((rect.width / 2 - x) / zoom), y: Math.round((rect.height / 2 - y) / zoom) } };
    });
    await page.getByRole('button', { name: '抓手 (H)', exact: true }).click();
    const box = (await canvas.boundingBox())!;
    const beforePan = await workLocation();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 220, box.y + box.height / 2 + 100, { steps: 5 });
    await page.mouse.up();
    await page.getByRole('button', { name: '选择 (V)', exact: true }).click();
    const { transform, point } = await workLocation();
    expect(transform).not.toBe(beforePan.transform);
    fixture.setNext('running');
    await page.getByRole('button', { name: '文字生图', exact: true }).click();
    await page.getByLabel('生成指令').fill('生成一把蓝色水壶');
    await page.getByRole('button', { name: '生成', exact: true }).click();
    const navigation = page.getByRole('navigation', { name: '应用导航' });
    await navigation.getByRole('button', { name: '主页', exact: true }).click();
    const imageTab = navigation.getByTestId('project-tab');
    await expect(imageTab).toContainText('运行中');
    await expect(imageTab).toContainText('待处理', { timeout: 15_000 });
    await navigation.getByRole('button', { name: 'Image Studio', exact: true }).click();
    const connectionSettings = await openSettingsWindow(page, app, openModelSettings);
    await connectionSettings.getByRole('button', { name: '编辑服务商', exact: true }).click();
    await connectionSettings.getByLabel('Base URL').fill(fixture.origin.replace('127.0.0.1', 'localhost'));
    await connectionSettings.getByRole('button', { name: '保存服务商', exact: true }).click();
    await expect(connectionSettings.getByRole('group', { name: '确认配置变更' })).toContainText('尚未取回的图像结果：「Image Studio」1 项');
    await connectionSettings.getByRole('button', { name: '取消确认', exact: true }).click();
    expect(config.read().providers[0].baseUrl).toBe(fixture.origin);
    await expect(connectionSettings.getByLabel('Base URL')).toHaveValue(fixture.origin.replace('127.0.0.1', 'localhost'));
    await connectionSettings.getByRole('button', { name: '取消编辑' }).click();
    await connectionSettings.getByRole('button', { name: '关闭设置' }).click();
    const quickTask = await recoverAfterObservation(canvas.locator('.m-image-placeholder'), 0);
    await expect(page.getByTestId('canvas-node')).toHaveCount(1);
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.queries.filter(id => id === quickTask)).toHaveLength(121);
    const original = (await state()).nodes[0];
    expect(original.geometry).toMatchObject({ x: point.x - 120, y: point.y - 120 });
    expect((await workLocation()).transform).toBe(transform);
    await page.getByTestId('canvas-node').click();
    fixture.setNext('succeeded');
    await page.getByRole('button', { name: '生图', exact: true }).click();
    await page.getByLabel('生成指令').fill('将水壶改为银色');
    await page.getByRole('button', { name: '生成', exact: true }).click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(2);
    const nodes = (await state()).nodes;
    expect(nodes.find(n => n.instanceId === original.instanceId)?.geometry).toEqual(original.geometry);
    expect(nodes.find(n => n.instanceId !== original.instanceId)?.geometry).toMatchObject({
      x: original.geometry.x + original.geometry.width + 32, y: original.geometry.y
    });
    expect((await workLocation()).transform).toBe(transform);
    expect(fixture.posts[1].images).toHaveLength(1);
    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    text.tool('propose_image', { prompt: '绿色外壳', refs: [], count: 1, review: false, output: 'deliverable' });
    await page.getByLabel('问 AI 输入').fill('生成绿色外壳成品图');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const card = page.getByTestId('ask-ai-panel').getByRole('article', { name: '图像任务' });
    await expect(card).toContainText('绿色外壳');
    await expect(card).toContainText('成品图 · 主画布');
    expect(fixture.posts).toHaveLength(2);
    const sessionId = await page.getByLabel('当前会话').inputValue();
    const remove = () => page.evaluate(({projectId,sessionId}) =>
      window.morpho.session({type:'delete',projectId,sessionId}), {projectId,sessionId});
    expect(await remove()).toMatchObject({kind:'sessionError',code:'busy',message:expect.stringContaining('未确认')});
    const store = new DatabaseSync(join(result.value.project!.path, '.morpho', 'project.sqlite'));
    fixture.setNext('running');
    try {
      store.exec(
        "CREATE TRIGGER pm08_fixture BEFORE INSERT ON image_results BEGIN SELECT RAISE(FAIL,'fixture storage failure'); END"
      );
      await card.getByRole('button', { name: '生成', exact: true }).click();
      const agentTask = await recoverAfterObservation(card, 2);
      await expect(page.getByTestId('save-failure')).toContainText('图像保存失败');
      await expect(card).toContainText('生成成功，等待保存');
      expect(await remove()).toMatchObject({kind:'sessionError',code:'busy',message:expect.stringContaining('未决')});
      await expect(card).not.toContainText(stopped);
      expect(store.prepare('SELECT count(*) n FROM image_results').get()?.n).toBe(2);
      const pending = store.prepare('SELECT a.stem,o.approved FROM image_attempts a JOIN image_slots s ON s.id=a.slotId JOIN image_operations o ON o.id=s.operationId WHERE a.taskId=?').get(agentTask)!;
      const name = JSON.parse(String(pending.approved)).resultName;
      expect(name).toBeTruthy();
      expect(String(pending.stem).startsWith('deliverables/' + name + '-')).toBe(true);
      expect(await readFile(join(result.value.project!.path, pending.stem + '.png'))).toEqual(fixture.bytes);
      expect(fixture.queries.filter(id => id === agentTask)).toHaveLength(121);
      store.exec('DROP TRIGGER pm08_fixture');
      await card.getByRole('button', { name: '恢复保存' }).click();
    } finally {
      store.close();
    }
    await expect(card).toContainText('已保存');
    await expect(card.getByRole('img')).toBeVisible();
    expect(fixture.posts).toHaveLength(3);
    if (app) {
      const output = join(profile, 'receipt-original.png');
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath });
      }, output);
      await card.getByRole('button', { name: '导出成品原图' }).click();
      const exported = page.getByRole('dialog', { name: '导出所选成果' });
      await expect(exported.getByRole('status')).toContainText('已导出');
      expect(await readFile(output)).toEqual(fixture.bytes);
      await exported.getByRole('button', { name: '关闭', exact: true }).click();
    }
    expect(text.requests.filter((r) => r.url === '/v1/responses')).toHaveLength(1);
    const panel = page.getByTestId('ask-ai-panel');
    await panel.getByRole('button',{name:'管理会话'}).click();
    await panel.locator(`[data-session-id="${sessionId}"]`).getByRole('button',{name:'删除',exact:true}).click();
    await panel.getByRole('button',{name:'确认删除'}).click();
    await expect(panel.getByLabel('当前会话')).not.toHaveValue(sessionId);
    await expect(page.getByTestId('canvas-node')).toHaveCount(3);
    const initialSize = await app?.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const size = window.getSize();
      window.setSize(900, 650);
      return size;
    });
    await page.getByText('生图结果',{exact:true}).click();
    const resultMenu = page.locator('.m-image-results > div');
    await expect(resultMenu.getByText('绿色外壳',{exact:true})).toBeVisible();
    const closeProject = page.getByRole('button', { name: '关闭项目', exact: true });
    await expect.poll(async () => {
      const [menu, close] = await Promise.all([resultMenu.boundingBox(), closeProject.boundingBox()]);
      return !!menu && !!close && menu.y >= close.y + close.height;
    }).toBe(true);
    await closeProject.click();
    const home = page.getByTestId('home-view');
    await expect(home).toBeVisible();
    if (initialSize) await app?.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0].setSize(width, height);
    }, initialSize);
    expect(await page.evaluate(() => window.morpho.project({ type: 'list' }))).toMatchObject({
      ok: true, value: { opened: [] }
    });
    await home.getByTestId('project-catalog').getByRole('button', { name: 'Image Studio', exact: true }).click();
    await expect(page.getByTestId('canvas-node')).toHaveCount(3);
    expect(
      await page.evaluate((projectId) => window.morpho.image({ type: 'list', projectId }), projectId)
    ).toMatchObject({ kind: 'images', cards: [{}, {}, { status: 'approved', sessionDeleted: true }] });
    expect(fixture.posts).toHaveLength(3);
    expect(fixture.downloads).toEqual([undefined, undefined, undefined]);

    const sourceNode = page.locator('[data-instance-id="' + original.instanceId + '"][data-testid="canvas-node"]');
    const editor = page.getByRole('dialog', { name: '图像编辑器' });
    const editorStage = page.getByTestId('image-editor-stage');
    const beforeEditor = await workLocation();
    await sourceNode.dblclick();
    await expect(editorStage).toHaveAttribute('data-image-ready', 'true');
    await expect(page.locator('.m-workbench-underlay[inert]')).toHaveCount(1);
    await editor.getByRole('button', { name: '100%', exact: true }).click();
    await expect(editorStage).toHaveAttribute('data-image-zoom', '1');
    const stagePoint = async (x: number, y: number) => {
      let point!: { x: number; y: number };
      await expect.poll(async () => {
        const located = await editorStage.evaluate((el, pixel) => {
          const host = el as HTMLElement, stage = host.querySelector<HTMLElement>('.konvajs-content');
          if (!stage || stage.clientWidth !== host.clientWidth || stage.clientHeight !== host.clientHeight) return null;
          const rect = stage.getBoundingClientRect(), zoom = Number(host.dataset.imageZoom);
          return { x: rect.x + Number(host.dataset.imageX) + pixel.x * zoom, y: rect.y + Number(host.dataset.imageY) + pixel.y * zoom };
        }, { x, y });
        if (!located) return false;
        point = located;
        return true;
      }).toBe(true);
      return point;
    };
    const dragPixels = async (x1: number, y1: number, x2: number, y2: number, button: 'left' | 'right' = 'left') => {
      const a = await stagePoint(x1, y1), b = await stagePoint(x2, y2);
      await page.mouse.move(a.x, a.y);
      await page.mouse.down({ button });
      await page.mouse.move(b.x, b.y, { steps: 8 });
      await page.mouse.up({ button });
    };
    const beforeEditorPan = await stagePoint(0, 0);
    await dragPixels(40, 30, 61, 38, 'right');
    await expect.poll(async () => (await stagePoint(0, 0)).x - beforeEditorPan.x).toBeCloseTo(21, 0);
    await editor.getByRole('button', { name: '框选', exact: true }).click();
    await dragPixels(12, 10, 42, 32);
    await editor.getByRole('button', { name: '画笔', exact: true }).click();
    await editor.getByRole('slider', { name: '画笔大小' }).fill('8');
    await dragPixels(45, 36, 52, 42);
    await page.keyboard.press('BracketRight');
    await expect(editor.getByRole('slider', { name: '画笔大小' })).toHaveValue('12');
    await editor.getByRole('button', { name: '橡皮', exact: true }).click();
    await dragPixels(25, 21, 26, 21);
    await editor.getByRole('button', { name: '隐藏选区', exact: true }).click();
    await editor.getByRole('button', { name: '批注', exact: true }).click();
    await dragPixels(43, 21, 43, 21);
    await editor.getByRole('textbox', { name: '批注 1', exact: true }).fill('保留窗台形状');
    await editor.getByRole('textbox', { name: '编辑指令' }).fill('局部调整金属纹理');
    const editorPrompt=editor.getByRole('textbox',{name:'编辑指令'});
    await editorPrompt.press('Escape');
    await expect(editor.getByRole('button',{name:'选择',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(editor.getByRole('button',{name:'继续编辑'})).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(editor.getByRole('button',{name:'继续编辑'})).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(editor).toBeFocused();
    await expect(editorPrompt).toHaveValue('局部调整金属纹理');
    await editorPrompt.focus();
    await page.keyboard.press('Delete');
    await expect(sourceNode).toHaveCount(1);
    fixture.setNext('succeeded');
    const textBeforeEdit = text.requests.filter(r => r.url === '/v1/responses').length;
    await editor.getByRole('button', { name: '生成', exact: true }).click();
    const comparison = page.getByRole('dialog', { name: '编辑结果' });
    await expect(comparison.getByRole('img', { name: '编辑生成结果' })).toBeVisible();
    expect(fixture.posts).toHaveLength(4);
    expect(text.requests.filter(r => r.url === '/v1/responses')).toHaveLength(textBeforeEdit);
    expect(fixture.posts[3].prompt).toContain('保留窗台形状');
    expect(fixture.posts[3].images).toHaveLength(2);
    const edits = await page.evaluate(id => window.morpho.image({ type: 'list', projectId: id }), projectId);
    if (edits.kind !== 'images') throw new Error('Expected saved edit task.');
    const edited = edits.cards.find(c => c.plan.editor)!;
    const maskDb = new DatabaseSync(join(result.value.project!.path, '.morpho', 'project.sqlite'), { readOnly: true });
    try {
      const row = maskDb.prepare('SELECT path FROM assets WHERE id=?').get(edited.plan.editor!.maskAssetId!);
      const mask = await sharp(join(result.value.project!.path, String(row!.path))).toColourspace('b-w').raw().toBuffer();
      expect(mask[13 * 96 + 16]).toBe(255);
      expect(mask[20 * 96 + 25]).toBe(0);
      expect(mask[39 * 96 + 49]).toBe(255);
      expect(mask[55 * 96 + 59]).toBe(0);
    } finally { maskDb.close(); }
    await comparison.getByRole('slider', { name: '原图与结果对比' }).fill('75');
    await comparison.getByLabel('已对照并确认像素位置对应').check();
    await comparison.getByRole('button', { name: '预览保留未选区域' }).click();
    await expect(comparison.getByRole('img', { name: '保留未选区域预览' })).toBeVisible();
    await comparison.getByRole('button', { name: '采用局部保留' }).click();
    await expect(comparison.getByRole('img', { name: '已采用局部保留结果' })).toBeVisible();
    await comparison.getByRole('button', { name: '恢复生成原版' }).click();
    await expect(comparison.getByRole('img', { name: '编辑生成结果' })).toBeVisible();
    await comparison.getByRole('button', { name: '完成', exact: true }).click();
    await expect(comparison).toHaveCount(0);
    expect((await workLocation()).transform).toBe(beforeEditor.transform);
    expect(fixture.posts).toHaveLength(4);

    await sourceNode.dblclick();
    await expect(editorStage).toHaveAttribute('data-image-ready', 'true');
    await editor.getByRole('button', { name: '框选', exact: true }).click();
    await dragPixels(15, 12, 71, 48);
    const batchPrompt = '比较两种金属处理';
    await editor.getByRole('textbox', { name: '编辑指令' }).fill(batchPrompt);
    await editor.getByText('生成参数', { exact: true }).click();
    await editor.getByRole('button', { name: '2 张', exact: true }).click();
    await editor.getByRole('button', { name: '生成', exact: true }).click();
    const film = comparison.locator('[aria-label="生成胶片条"]');
    const first = film.getByRole('button', { name: '第 1 张', exact: true });
    const second = film.getByRole('button', { name: '第 2 张', exact: true });
    const aligned = comparison.getByLabel('已对照并确认像素位置对应');
    const feather = comparison.getByLabel('羽化像素');
    const preview = comparison.getByRole('img', { name: '保留未选区域预览' });
    const apply = comparison.getByRole('button', { name: '采用局部保留' });
    await expect(second).toBeEnabled();
    await expect(aligned).toBeEnabled();
    await aligned.check();
    await feather.fill('4');
    // Both clicks happen before the genuine preview IPC can resolve.
    await comparison.evaluate(dialog => {
      const buttons = [...dialog.querySelectorAll('button')];
      buttons.find(b => b.textContent === '预览保留未选区域')!.click();
      buttons.find(b => b.textContent === '第 2 张')!.click();
    });
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    await expect(preview).toBeVisible();
    await expect(apply).toBeEnabled();
    const tempId = new URL((await preview.getAttribute('src'))!).pathname.split('/').at(-1)!;
    const tempPreview = join(result.value.project!.path, '.morpho', 'tmp', tempId + '.png');
    expect((await stat(tempPreview)).isFile()).toBe(true);
    await second.click();
    await expect(second).toHaveAttribute('aria-pressed', 'true');
    await expect(preview).toHaveCount(0);
    await expect(aligned).not.toBeChecked();
    await expect(feather).toHaveValue('0');
    await expect(apply).toBeDisabled();
    await expect.poll(async () => stat(tempPreview).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    })).toBe(false);
    const listed = await page.evaluate(id => window.morpho.image({ type: 'list', projectId: id }), projectId);
    if (listed.kind !== 'images') throw new Error('Expected saved two-image task.');
    const batch = listed.cards.find(card => card.plan.editor?.userPrompt === batchPrompt)!;
    const [pickedResult, unplacedResult] = batch.slots.map(slot => slot.attempts.at(-1)!);
    expect(pickedResult.objectId).not.toBe(unplacedResult.objectId);
    expect((await state()).nodes.some(node => [pickedResult.objectId, unplacedResult.objectId].includes(node.objectId))).toBe(false);
    await first.locator('..').getByRole('checkbox', { name: '选中' }).check();
    await comparison.getByRole('button', { name: '放置所选' }).click();
    await expect.poll(async () => (await state()).nodes.some(node => node.objectId === pickedResult.objectId)).toBe(true);
    expect((await state()).exploration?.find(b=>b.id===batch.id)?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({objectId:pickedResult.objectId,promotedAt:expect.any(Number)}),
      expect.objectContaining({objectId:unplacedResult.objectId,promotedAt:null})
    ]));
    await comparison.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByText('生图结果', { exact: true }).click();
    await page.getByRole('article', { name: '图像任务' }).filter({ hasText: batchPrompt })
      .getByRole('button', { name: '查看编辑结果' }).click();
    await second.click();
    await expect(comparison.getByRole('img', { name: '编辑生成结果' }))
      .toHaveAttribute('src', 'morpho-asset://original/' + projectId + '/' + unplacedResult.assetId);
    expect((await state()).nodes.some(node => node.objectId === unplacedResult.objectId)).toBe(false);
    expect(fixture.posts).toHaveLength(6);
    await comparison.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByText('生图结果', { exact: true }).click();

    await sourceNode.click();
    await page.getByTestId('selection-bar').getByRole('button', { name: '编辑', exact: true }).click();
    await expect(editorStage).toHaveAttribute('data-image-ready', 'true');
    await editor.getByRole('button', { name: '100%', exact: true }).click();
    await expect(editorStage).toHaveAttribute('data-image-zoom', '1');
    await editor.getByRole('button', { name: '批注', exact: true }).click();
    await dragPixels(89, 55, 89, 55);
    await editor.getByRole('textbox', { name: '批注 2', exact: true }).fill('只保留在裁剪外的原图批注');
    await editor.getByRole('button', { name: '裁剪', exact: true }).click();
    await editor.getByRole('button', { name: '100%', exact: true }).click();
    await expect(editorStage).toHaveAttribute('data-image-zoom', '1');
    await dragPixels(10, 8, 82, 52);
    await editor.getByRole('button', { name: '应用裁剪' }).click();
    await expect(editor.getByText('72 × 44 px', { exact: true })).toBeVisible();
    await editor.getByRole('button', { name: '旋转 90°' }).click();
    await editor.getByRole('button', { name: '水平镜像' }).click();
    await editor.getByRole('button', { name: '保存本地编辑' }).click();
    await expect.poll(async () => (await state()).nodes.find(node => node.instanceId === original.instanceId)?.primaryAsset?.width).toBe(44);
    await editor.getByRole('button', { name: '批注列表', exact: false }).click();
    await expect(editor.getByRole('textbox', { name: '批注 1', exact: true })).toHaveValue('保留窗台形状');
    await expect(editor.getByRole('textbox', { name: '批注 2', exact: true })).toHaveValue('只保留在裁剪外的原图批注');
    await expect(editor.getByRole('checkbox', { name: '带入批注 2' })).toBeDisabled();
    await expect(editor.getByText('在当前裁剪范围外，无法带入。')).toBeVisible();
    const inFrame = editor.getByRole('checkbox', { name: '带入批注 1' });
    await inFrame.uncheck();
    await editor.getByRole('button', { name: '生成', exact: true }).click();
    await expect(editor.getByRole('alert')).toContainText('裁剪范围内有文字');
    expect(fixture.posts).toHaveLength(6);
    await inFrame.check();
    await editor.getByRole('textbox', { name: '编辑指令' }).fill('讨论这个局部的修改方向');
    await editor.getByRole('button', { name: '问 AI', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(panel.getByLabel('问 AI 输入')).toHaveValue(/讨论这个局部的修改方向/);
    await expect(panel.getByLabel('问 AI 输入')).not.toHaveValue(/只保留在裁剪外的原图批注/);
    expect(fixture.posts).toHaveLength(6);
    expect(text.requests.filter(r => r.url === '/v1/responses')).toHaveLength(textBeforeEdit);

    // Exercise the same exploration actions with the real renderer and isolated providers in all three hosts.
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    const canvasBox=(await canvas.boundingBox())!;
    await page.mouse.move(canvasBox.x+canvasBox.width/2,canvasBox.y+canvasBox.height/2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0,180);
    await page.keyboard.up('Control');
    await expect(page.getByTestId('zoom-readout')).not.toHaveText('100%');
    await page.getByRole('button',{name:'抓手 (H)',exact:true}).click();
    for (let i=0;i<2;i++) {
      await page.mouse.move(canvasBox.x+45,canvasBox.y+55);
      await page.mouse.down();
      await page.mouse.move(canvasBox.x+45,canvasBox.y+canvasBox.height-90,{steps:4});
      await page.mouse.up();
    }
    await page.getByRole('button',{name:'选择 (V)',exact:true}).click();
    const scene=await workLocation();
    const operationId=randomUUID();
    fixture.setNext('running');
    const submit=await page.evaluate(input=>window.morpho.image({type:'direct',...input}),{
      projectId,operationId,prompt:'样品盘逐槽验收',workPoint:{x:scene.point.x-100,y:scene.point.y-110},
      parameters:{profileId,ratio:'1:1',resolution:'1K',count:3}
    });
    expect(submit.kind).toBe('images');
    await expect.poll(()=>fixture.posts.length).toBe(9);
    const tasks=[...fixture.outcomes.keys()].slice(-3);
    fixture.outcomes.set(tasks[0],'succeeded');
    const tray=page.getByTestId('exploration-tray');
    await expect(tray).toHaveAttribute('data-mode','inline');
    await expect(tray.locator('[data-object-id]')).toHaveCount(1);
    const before=await state(), local=before.exploration!.find(b=>b.id===operationId)!;
    const x=await tray.evaluate(el=>Number.parseFloat(el.style.left));
    expect((await tray.boundingBox())!.width).toBeLessThan(530);
    expect(before.nodes.some(n=>n.objectId===local.items[0].objectId)).toBe(false);
    await page.mouse.click(canvasBox.x+16,canvasBox.y+16);
    await expect(tray).toHaveCount(0);
    await expect.poll(async()=> (await state()).nodes.find(n=>n.objectId===local.items[0].objectId)?.geometry.x).toBe(x);
    for(const task of tasks.slice(1))fixture.outcomes.set(task,'succeeded');
    await expect.poll(async()=> (await state()).exploration!.find(b=>b.id===operationId)!.items.filter(i=>i.promotedAt!==null).length).toBe(3);
    expect((await workLocation()).transform).toBe(scene.transform);

    await page.getByRole('button',{name:/^问 AI \(/}).click();
    await panel.getByLabel('问 AI 输入').fill('给出两个文字方向');
    text.tool('create_exploration',{title:'真实方向样品盘',directions:[
      {title:'木纹方向',summary:'用竖纹控制重心。',text:'保留长纹走向与边缘厚度。'},
      {title:'金属方向',summary:'用平面光泽保留轮廓。',text:'局部拉丝，边缘维持亮面。'}
    ]});
    await panel.getByRole('button',{name:'发送',exact:true}).click();
    const receipt=panel.getByRole('button',{name:/打开样品盘 · 已保存探索「真实方向样品盘」/});
    await expect(receipt).toBeVisible();
    await expect(tray).toHaveAttribute('data-mode','inline');
    const wood=(await state()).exploration!.find(batch=>batch.title==='真实方向样品盘')!.items[0];
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    const beforePick=(await state()).nodes.map(n=>n.instanceId);
    await tray.getByRole('button',{name:/金属方向/}).click();
    await page.mouse.click(canvasBox.x+16,canvasBox.y+16);
    await expect(tray).toHaveCount(0);
    expect((await state()).nodes.map(n=>n.instanceId)).toEqual(beforePick);
    await page.getByRole('button',{name:/^问 AI \(/}).click();
    await page.getByRole('button',{name:'演进',exact:true}).click();
    const evolution=page.getByTestId('evolution-view');
    await expect(evolution).toBeVisible();
    await receipt.click();
    await expect(canvas).toBeVisible();
    await expect(tray).toHaveAttribute('data-mode','float');
    await expect(tray).toContainText('真实方向样品盘');
    await canvas.press('Alt+ArrowLeft');
    await expect(evolution).toBeVisible();
    await expect(tray).toHaveCount(0);
    await receipt.click();
    await expect(tray).toHaveAttribute('data-mode','float');
    await tray.locator(`article[data-object-id="${wood.objectId}"] .m-exploration-candidate`).dragTo(panel.getByTestId('chat-input'));
    await expect(panel.getByTestId('ai-ref-item')).toHaveAttribute('data-object-id',wood.objectId);
    await expect(panel.getByTestId('ai-ref-item')).toHaveAttribute('data-revision-id',wood.originalRevisionId);
    await panel.getByRole('button',{name:'移除 木纹方向',exact:true}).click();
    expect((await state()).nodes.some(n=>n.objectId===wood.objectId)).toBe(false);
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    const floatBox=(await tray.boundingBox())!;
    await page.mouse.move(floatBox.x+80,floatBox.y+19);
    await page.mouse.down();
    await page.mouse.move(floatBox.x+132,floatBox.y+56,{steps:6});
    await page.mouse.up();
    await expect.poll(async()=> (await tray.boundingBox())!.x).toBeGreaterThan(floatBox.x+30);
    const direction=tray.getByRole('button',{name:/木纹方向/});
    await direction.click();
    await expect(direction).toHaveAttribute('aria-pressed','true');
    await direction.dblclick();
    await expect(tray.getByText(/保留长纹走向与边缘厚度/)).toBeVisible();
    await tray.getByText('生成方向预览',{exact:true}).click();
    fixture.setNext('succeeded');
    await tray.getByRole('button',{name:'生成一张预览',exact:true}).click();
    await expect(tray.getByRole('img',{name:'已生成的方向预览'})).toBeVisible();
    expect(fixture.posts.at(-1)?.prompt).toContain('保留长纹走向与边缘厚度');
    const directions=(await state()).exploration!.find(b=>b.title==='真实方向样品盘')!;
    const picked=directions.items[0].objectId;
    expect(directions.images[0].directionId).toBe(picked);
    expect((await state()).nodes.some(n=>directions.items.some(i=>i.objectId===n.objectId))).toBe(false);
    await tray.getByRole('button',{name:'放上画布',exact:true}).click();
    await expect(tray).toHaveCount(0);
    expect((await state()).nodes.filter(n=>directions.items.some(i=>i.objectId===n.objectId)).map(n=>n.objectId)).toEqual([picked]);
    expect(fixture.posts).toHaveLength(10);

    const other=directions.items[1].objectId;
    await page.getByRole('button',{name:/^资料 \(/}).click();
    const resources=page.getByTestId('resources-panel');
    await expect(resources.locator(`[data-object-id="${other}"]`)).toHaveCount(0);
    await resources.getByRole('tab',{name:'探索',exact:true}).click();
    await resources.getByLabel('搜索探索历史').fill('金属方向');
    const history=resources.locator(`[data-resource-id="${directions.id}"]`);
    await expect(history).toContainText('2 项未放置');
    await history.getByText('更多',{exact:true}).click();
    await history.getByRole('button',{name:'重命名',exact:true}).click();
    await history.getByLabel('批次名称').fill('表面工艺方向');
    await history.getByRole('button',{name:'保存',exact:true}).click();
    await expect(history.getByRole('button',{name:'表面工艺方向',exact:true})).toBeVisible();
    await page.getByRole('button',{name:'搜索',exact:true}).click();
    const search=page.getByRole('dialog',{name:'项目搜索'});
    await search.getByRole('button',{name:'探索',exact:true}).click();
    await search.getByLabel('搜索项目').fill('金属方向');
    await search.getByRole('button',{name:/金属方向/}).click();
    const candidate=tray.locator(`[data-object-id="${other}"]`);
    await expect(candidate).toHaveAttribute('data-focused','true');
    await candidate.dragTo(tray.locator(`[data-object-id="${picked}"]`));
    await expect.poll(async()=> (await state()).exploration!.find(b=>b.id===directions.id)!.items[0].objectId).toBe(other);
    await candidate.getByRole('button',{name:/金属方向/}).click();
    await tray.getByRole('button',{name:'问 AI',exact:true}).click();
    await expect(panel.getByText('金属方向',{exact:true}).first()).toBeVisible();
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    await tray.focus();
    await page.keyboard.press('Escape');
    await expect(tray).toHaveCount(0);
    expect((await state()).nodes.some(n=>n.objectId===other)).toBe(false);
    const target={x:(await canvas.boundingBox())!.width-56,y:110};
    const dropTransform=(await workLocation()).transform;
    const world=await canvas.evaluate((_el,{target,transform})=>{
      const matrix=new DOMMatrixReadOnly(transform);
      return {x:Math.round((target.x-matrix.e)/matrix.a),y:Math.round((target.y-matrix.f)/matrix.a)};
    },{target,transform:dropTransform});
    await history.dragTo(canvas,{targetPosition:target});
    await expect.poll(async()=>{
      const placed=(await state()).nodes.find(n=>n.objectId===other)?.geometry;
      return placed ? Math.hypot(placed.x-world.x,placed.y-world.y) : Infinity;
    }).toBeLessThanOrEqual(2);
    expect((await state()).nodes.filter(n=>directions.items.some(i=>i.objectId===n.objectId))).toHaveLength(3);
    expect(fixture.posts).toHaveLength(10);

    const createDirections = async (title:string) => {
      await panel.getByLabel('问 AI 输入').fill('给出两个文字方向');
      text.tool('create_exploration',{title,directions:[
        {title:'折线方向',summary:'折面组织。',text:'保留几何折线。'},
        {title:'曲线方向',summary:'曲面组织。',text:'保留连续曲面。'}
      ]});
      await panel.getByRole('button',{name:'发送',exact:true}).click();
      await expect(panel.getByRole('button',{name:`打开样品盘 · 已保存探索「${title}」`})).toBeVisible();
      await expect(tray).toHaveAttribute('data-mode','inline');
      await expect(tray).toContainText(title);
    };
    await page.getByRole('button',{name:/^问 AI \(/}).click();
    const historicalTitle='未收起的历史探索';
    await createDirections(historicalTitle);
    const historical=(await state()).exploration!.find(b=>b.title===historicalTitle)!;
    expect(historical.closed).toBe(false);
    await closeProject.click();
    await expect(canvas).toHaveCount(0);
    await page.getByRole('button',{name:'Image Studio',exact:true}).click();
    const readyHint=page.getByRole('button',{name:'探索结果已就绪 · 打开样品盘'});
    await expect(readyHint).toBeVisible();
    await expect(tray).toHaveCount(0);
    const reopenedBox=(await canvas.boundingBox())!;
    await page.mouse.click(reopenedBox.x+16,reopenedBox.y+16);
    const reopened=await state();
    expect(reopened.exploration!.find(b=>b.id===historical.id)?.closed).toBe(false);
    expect(reopened.nodes.some(n=>historical.items.some(i=>i.objectId===n.objectId))).toBe(false);
    await readyHint.click();
    await expect(tray).toHaveAttribute('data-mode','float');
    await expect(tray).toContainText(historicalTitle);
    await tray.getByRole('button',{name:'收起样品盘'}).click();
    expect((await state()).nodes.some(n=>historical.items.some(i=>i.objectId===n.objectId))).toBe(false);

    if (!await panel.isVisible()) await page.getByRole('button',{name:/^问 AI \(/}).click();
    const currentTitle='重开后的现场探索';
    await createDirections(currentTitle);
    const historicalReceipt=panel.getByRole('button',{name:`打开样品盘 · 已保存探索「${historicalTitle}」`});
    await canvas.evaluate((el,receipt)=>{
      el.querySelector<HTMLElement>('.react-flow__node')!.click();
      (receipt as HTMLElement).click();
    },await historicalReceipt.elementHandle());
    // This used to allow a pending node-click callback to outlive the inline tray.
    await page.waitForTimeout(400);
    await expect(tray).toHaveAttribute('data-mode','float');
    await expect(tray).toContainText(historicalTitle);
    const current=(await state()).exploration!.find(b=>b.title===currentTitle)!;
    expect(current.closed).toBe(false);
    expect((await state()).nodes.some(n=>current.items.some(i=>i.objectId===n.objectId))).toBe(false);
    expect(fixture.posts).toHaveLength(10);

    // P20-05: Shared preview & compare inside exploration tray without triggering natural retain.
    await tray.getByRole('button',{name:'收起样品盘'}).click();
    if (await panel.isVisible()) await panel.getByRole('button',{name:'收起',exact:true}).click();
    const compareOpId=randomUUID();
    const comparePoint=(await workLocation()).point;
    fixture.setNext('succeeded');
    const compareSubmit=await page.evaluate(input=>window.morpho.image({type:'direct',...input}),{
      projectId,operationId:compareOpId,prompt:'同步看图探索批次',workPoint:comparePoint,
      parameters:{profileId,ratio:'1:1',resolution:'1K',count:3}
    });
    expect(compareSubmit.kind).toBe('images');
    await expect.poll(()=>fixture.posts.length).toBe(13);
    await expect(tray).toHaveAttribute('data-mode','inline');
    await expect(tray.locator('[data-object-id]')).toHaveCount(3);
    const compareBatch=(await state()).exploration!.find(b=>b.id===compareOpId)!;
    const candidateIds=compareBatch.items.map(i=>i.objectId);
    const viewer=page.getByTestId('image-viewer');
    const sceneBox=(await canvas.boundingBox())!;
    const browse=async (key?:'Space')=>{
      await page.mouse.move(sceneBox.x+22,sceneBox.y+120);
      if (key) await page.keyboard.down(key);
      await page.mouse.down({button:key?'left':'middle'});
      await page.mouse.move(sceneBox.x+52,sceneBox.y+145,{steps:5});
      await page.mouse.up({button:key?'left':'middle'});
      if (key) await page.keyboard.up(key);
      await expect(tray).toHaveAttribute('data-mode','inline');
    };
    await browse();
    await browse('Space');
    await page.mouse.move(sceneBox.x+50,sceneBox.y+150);
    await page.mouse.wheel(0,60);
    await expect(tray).toHaveAttribute('data-mode','inline');
    await canvas.getByRole('button',{name:'适应全画布'}).click();
    await expect(tray).toHaveAttribute('data-mode','inline');
    expect((await state()).nodes.some(n=>candidateIds.includes(n.objectId))).toBe(false);

    // Single preview from inline tray keeps inline mode and does NOT retain candidates.
    await tray.locator(`[data-object-id="${candidateIds[0]}"]`).getByRole('button',{name:'预览',exact:true}).click();
    await expect(viewer).toHaveAttribute('data-mode','single');
    await expect(tray).toHaveAttribute('data-mode','inline');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(tray).toHaveAttribute('data-mode','inline');
    expect((await state()).nodes.some(n=>candidateIds.includes(n.objectId))).toBe(false);

    // Multi-select compare (3 images): star/benchmark + remove pane + Esc keeps inline tray & zero retain.
    for (const [index,id] of candidateIds.entries()) {
      const choice=tray.locator(`[data-object-id="${id}"] .m-exploration-candidate`);
      await choice.click({modifiers:index?['Shift']:[]});
      await expect(choice).toHaveAttribute('aria-pressed','true');
    }
    await tray.getByRole('button',{name:'对比',exact:true}).click();
    await expect(viewer).toHaveAttribute('data-mode','compare');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(3);
    await expect(tray).toHaveAttribute('data-mode','inline');
    const pane0=viewer.locator(`[data-testid="image-viewer-pane"][data-object-id="${candidateIds[0]}"]`);
    await pane0.getByRole('button',{name:/星标/}).click();
    await expect(pane0.getByRole('button',{name:/已星标/})).toHaveAttribute('aria-pressed','true');
    await pane0.getByRole('button',{name:/基准/}).click();
    await expect(pane0.getByRole('button',{name:/已设基准/})).toHaveAttribute('aria-pressed','true');
    await viewer.locator(`[data-testid="image-viewer-pane"][data-object-id="${candidateIds[2]}"] .m-viewer-remove`).click();
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(tray).toHaveAttribute('data-mode','inline');
    await expect(tray.locator(`[data-object-id="${candidateIds[0]}"]`)).toContainText('星标');
    await expect(tray.locator(`[data-object-id="${candidateIds[0]}"]`)).toContainText('视觉基准');
    expect((await state()).nodes.some(n=>candidateIds.includes(n.objectId))).toBe(false);

    const requestsBeforeAsk=text.requests.length;
    await tray.getByRole('button',{name:'问 AI',exact:true}).click();
    for (const id of candidateIds)
      await expect(panel.locator(`[data-testid="ai-ref-item"][data-object-id="${id}"]`)).toBeVisible();
    expect(text.requests).toHaveLength(requestsBeforeAsk);
    await panel.getByRole('button',{name:'收起',exact:true}).click();
    await expect(tray).toHaveAttribute('data-mode','inline');

    // Explicit placement from inside compare places ONLY chosen candidate with original identity & 0 extra POSTs.
    await tray.getByRole('button',{name:'对比',exact:true}).click();
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(3);
    const pane1=viewer.locator(`[data-testid="image-viewer-pane"][data-object-id="${candidateIds[1]}"]`);
    await pane1.getByRole('button',{name:'放上画布',exact:true}).click();
    await expect(pane1.getByRole('button',{name:'已在画布 · 定位',exact:true})).toBeVisible();
    await expect(tray).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(tray).toHaveCount(0);
    const afterPlace=await state();
    expect(afterPlace.nodes.filter(n=>candidateIds.includes(n.objectId)).map(n=>n.objectId)).toEqual([candidateIds[1]]);
    expect(afterPlace.exploration!.find(b=>b.id===compareOpId)!.items.find(i=>i.objectId===candidateIds[1])!.promotedAt).not.toBeNull();

    // Image task result preview must honor explicit attempt assetId instead of silently switching to a later-edited head,
    // while object locate and current content preview keep following the live edited object.
    const taskList=await page.evaluate(id=>window.morpho.image({type:'list',projectId:id}),projectId);
    if (taskList.kind!=='images') throw new Error('Expected image cards.');
    const firstGenAttempt=taskList.cards.find(c=>c.plan.prompt==='生成一把蓝色水壶')!.slots[0].attempts.at(-1)!;
    const editedOriginalNode=afterPlace.nodes.find(n=>n.instanceId===original.instanceId)!;
    expect(firstGenAttempt.assetId).toBeTruthy();
    expect(editedOriginalNode.primaryAsset?.id).not.toBe(firstGenAttempt.assetId);
    expect(editedOriginalNode.primaryAsset?.width).toBe(44);
    expect(editedOriginalNode.primaryAsset?.height).toBe(72);

    const resultsSummary=page.getByText('生图结果',{exact:true});
    await resultsSummary.click();
    const firstGenCard=page.locator('.m-image-results').getByRole('article',{name:'图像任务'}).filter({has:page.getByText('生成一把蓝色水壶',{exact:true})});
    await firstGenCard.getByRole('button',{name:'预览结果',exact:true}).click();
    await expect(viewer).toHaveAttribute('data-mode','single');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveAttribute('data-fixed','true');
    await expect(viewer.getByTestId('image-viewer-stage')).toHaveAttribute('data-natural-width','96');
    await expect(viewer.getByTestId('image-viewer-stage')).toHaveAttribute('data-natural-height','64');
    await expect(viewer.locator('img')).toHaveAttribute('src',new RegExp('/'+firstGenAttempt.assetId+'\\b'));
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    await firstGenCard.getByRole('button',{name:'定位结果',exact:true}).click();
    await expect(viewer).toHaveCount(0);
    await resultsSummary.click();
    await sourceNode.click();
    await page.keyboard.press('Space');
    await expect(viewer).toHaveAttribute('data-mode','single');
    await expect(viewer.getByTestId('image-viewer-pane')).not.toHaveAttribute('data-fixed','true');
    await expect(viewer.getByTestId('image-viewer-stage')).toHaveAttribute('data-natural-width','44');
    await expect(viewer.getByTestId('image-viewer-stage')).toHaveAttribute('data-natural-height','72');
    await expect(viewer.locator('img')).toHaveAttribute('src',new RegExp('/'+editedOriginalNode.primaryAsset!.id+'\\b'));
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    expect(fixture.posts).toHaveLength(13);

    await sourceNode.dblclick();
    await expect(editorStage).toHaveAttribute('data-image-ready','true');
    await editor.getByRole('button',{name:'100%',exact:true}).click();
    await editor.getByRole('button',{name:'扩图',exact:true}).click();
    const right = editor.getByRole('spinbutton',{name:'右',exact:true});
    await expect(editor).toContainText('边界按模型比例联动');
    await dragPixels(44,36,84,36);
    await expect(right).toHaveValue('40');
    await expect(editor).toContainText('目标画幅 84 × 84 px');
    await editor.getByRole('button',{name:'16:9'}).click();
    await expect(editor).toContainText('目标画幅 128 × 72 px');
    await expect(editor).toContainText('模型画幅 16:9');
    await editor.getByRole('button',{name:'1:1',exact:true}).click();
    await right.fill('36');
    await expect(editor).toContainText('目标画幅 94 × 94 px');
    await editor.getByText('生成参数',{exact:true}).click();
    const models = editor.getByRole('combobox',{name:'图像模型',exact:true});
    await models.selectOption(moreRefs);
    await expect(editor).toContainText('未接入原生蒙版');
    await expect(editor).toContainText('内置参考 2 / 3');
    await editor.getByText('参考图',{exact:true}).click();
    await editor.getByLabel('项目参考图').selectOption({index:1});
    await editor.getByText('添加参考',{exact:true}).click();
    await models.selectOption(profileId);
    const generate = editor.getByRole('button',{name:'生成',exact:true});
    await expect(generate).toBeDisabled();
    await expect(editor).toContainText('参考图超限');
    await expect(editor.locator('.m-edit-reference')).toHaveCount(1);
    await editor.getByText('移除',{exact:true}).click();
    await expect(generate).toBeEnabled();
    expect(fixture.posts).toHaveLength(13);
    const sample = await sharp(fixture.bytes).resize(144,144,{fit:'contain'}).png().toBuffer();
    fixture.rotateDownload(sample);
    await generate.click();
    const output = comparison.getByRole('img',{name:'编辑生成结果'});
    await expect(output).toBeVisible();
    await expect.poll(()=>output.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(144);
    expect(fixture.posts).toHaveLength(14);
    expect(fixture.posts[13].aspectRatio).toBe('1024x1024');
    expect(await sharp(Buffer.from(fixture.posts[13].images[0].split(',')[1],'base64')).metadata()).toMatchObject({width:94,height:94});
    const expanded = (await state()).nodes.find(node=>node.primaryAsset?.width===144)!;
    await expect(output).toHaveAttribute('src',new RegExp('/'+expanded.primaryAsset!.id+'\\b'));
    await expect(comparison.getByLabel('已对照并确认像素位置对应')).toHaveCount(0);
    await comparison.getByRole('button',{name:'完成',exact:true}).click();
  } finally {
    await text.close();
  }
}
