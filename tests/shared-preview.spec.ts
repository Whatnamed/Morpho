import { test, expect, _electron as electron } from '@playwright/test';
import sharp from 'sharp';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { activeWorkbench, createProject, openSettingsWindow } from './project-ui';

async function makePng(path: string, width: number, height: number, color: string) {
  await sharp({ create: { width, height, channels: 3, background: color } }).png().toFile(path);
}

test('PM-20 shared preview, synchronized multi-image coordinates, selection, attributes and recovery', async ({}, info) => {
  test.skip(info.project.name === 'dev', 'Built and packaged host acceptance');
  test.setTimeout(150_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm20-'));
  const packaged = info.project.name === 'packaged';
  const app = await electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), '--user-data-dir=' + profile],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
  try {
    const page = await app.firstWindow();
    const bench = activeWorkbench(page);
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);
    await createProject(page, 'Preview20', true);
    await expect(bench).toHaveAttribute('aria-label', '项目工作台：Preview20');

    const listed = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!listed.ok) throw new Error(listed.error.message);
    const project = listed.value.opened![0];
    const projectId = project.id;

    // Create distinct resolution & aspect ratio images plus a doc & folder.
    await mkdir(join(project.path, 'refs'), { recursive: true });
    const outsideWideHi = join(profile, 'wide-hi.png');
    await makePng(outsideWideHi, 1600, 900, '#2b5f7a');
    await makePng(join(project.path, 'wide-lo.png'), 800, 450, '#5a8f69');
    await makePng(join(project.path, 'tall.png'), 600, 900, '#9c5a3c');
    await makePng(join(project.path, 'square.png'), 500, 500, '#72568a');
    await makePng(join(project.path, 'extra.png'), 400, 300, '#b58d3d');
    await makePng(join(project.path, 'refs', 'plain-a.png'), 640, 360, '#336699');
    await makePng(join(project.path, 'refs', 'plain-b.png'), 320, 180, '#996633');
    await makePng(join(project.path, 'missing-pic.png'), 300, 200, '#444444');
    await writeFile(join(project.path, 'brief.md'), '# Brief\n\nMixed selection document.');

    // Import wide-hi.png via real import dialog so it gets a published asset for fixed-revision comparison.
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, outsideWideHi);
    await bench.getByRole('button', { name: '导入', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);

    const state = async () => {
      const res = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectId);
      if (!res.ok || !res.value.canvas) throw new Error('Canvas unavailable');
      return res.value.canvas;
    };
    const workspace = async () => {
      const res = await page.evaluate(id => window.morpho.project({ type: 'workspace', projectId: id }), projectId);
      if (!res.ok || !res.value.workspace) throw new Error('Workspace unavailable');
      return res.value.workspace;
    };

    const panel = bench.getByTestId('resources-panel');
    const viewer = bench.getByTestId('image-viewer');
    const host = bench.getByTestId('canvas-host');
    await bench.getByRole('button', { name: /^资料/ }).click();
    await panel.getByRole('tab', { name: /^文件/ }).click();
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    const fileRow = (name: string) => panel.getByTestId('project-files-list').getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
    await expect(fileRow('wide-lo.png')).toBeVisible();

    // Place 6 remaining items onto canvas as a clean non-overlapping grid (keep refs/plain-a & plain-b unplaced).
    for (const name of ['wide-lo.png', 'tall.png', 'square.png', 'extra.png', 'brief.md', 'missing-pic.png']) {
      await panel.getByLabel('选择 ' + name, { exact: true }).check();
    }
    await panel.getByRole('button', { name: '放置所选', exact: true }).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(7);
    await panel.getByRole('button', { name: '取消选择', exact: true }).click();

    // P20-01 + P20-03 (Resources Files): plain unplaced image files compare, folder/mixed block, no object created, frozen temp released.
    const objectsBeforePlain = (await workspace()).objects.length;
    const assetsBeforePlain = (await workspace()).assets.length;
    await panel.getByLabel('选择 refs/plain-a.png', { exact: true }).check();
    await panel.getByLabel('选择 refs/plain-b.png', { exact: true }).check();
    await panel.getByRole('button', { name: '对比', exact: true }).click();
    await expect(viewer).toHaveAttribute('data-mode', 'compare');
    await expect(viewer.getByTestId('image-viewer-pane')).toHaveCount(2);
    // Plain unplaced files must NOT fabricate writable star/benchmark controls.
    await expect(viewer.getByRole('button', { name: /星标|基准/ })).toHaveCount(0);
    await expect.poll(() => viewer.locator('img').nth(0).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(640);
    await expect.poll(() => viewer.locator('img').nth(1).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(panel.getByLabel('选择 refs/plain-a.png', { exact: true })).toBeChecked();
    expect((await workspace()).objects.length).toBe(objectsBeforePlain);
    expect((await workspace()).assets.length).toBe(assetsBeforePlain);
    // Temporary frozen files in .morpho/tmp must be released after closing.
    await expect.poll(async () => {
      try { return (await readdir(join(project.path, '.morpho', 'tmp'))).length; } catch { return 0; }
    }).toBe(0);

    // Mixed file + folder selection blocks compare.
    await panel.getByLabel('选择 refs', { exact: true }).check();
    await expect(panel.getByRole('button', { name: '对比', exact: true })).toBeDisabled();
    await panel.getByRole('button', { name: '取消选择', exact: true }).click();

    // Missing ordinary file shows real error in shared viewer and exits cleanly.
    await rm(join(project.path, 'missing-pic.png'));
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();
    await expect(fileRow('missing-pic.png')).toContainText('缺失');
    await panel.getByRole('tab', { name: /^内容/ }).click();
    await panel.getByTestId('workspace-object').filter({ hasText: 'missing-pic.png' }).getByRole('button', { name: '预览', exact: true }).click();
    await expect(viewer).toHaveAttribute('data-mode', 'single');
    await expect(viewer.getByRole('alert')).toContainText(/缺失|不可用/);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await panel.getByRole('tab', { name: /^文件/ }).click();

    // Externally edit ordinary file square.png (500 -> 620) to prove current-file semantics.
    await makePng(join(project.path, 'square.png'), 620, 620, '#885599');
    await panel.getByRole('button', { name: '刷新文件', exact: true }).click();

    // Create a fixed historical placement of wide-hi.png BEFORE locally editing wide-hi.png in PM-18.
    const beforeEdit = await state();
    const wideHiNode = beforeEdit.nodes.find(n => n.content.title === 'wide-hi.png')!;
    const fixedInstanceId = randomUUID();
    const fixedRes = await page.evaluate(
      ({ pid, oid, revId, instId }) => window.morpho.project({
        type: 'command',
        projectId: pid,
        command: {
          type: 'batch',
          actions: [{
            type: 'place',
            instanceId: instId,
            objectId: oid,
            fixedRevisionId: revId,
            geometry: { x: 980, y: 120, width: 220, height: 124, order: 20 }
          }]
        }
      }),
      { pid: projectId, oid: wideHiNode.objectId, revId: wideHiNode.revisionId, instId: fixedInstanceId }
    );
    expect(fixedRes.ok).toBe(true);

    // Arrange all canvas nodes in a clean non-overlapping grid so clicks & dblclicks never collide.
    const layoutNodes = (await state()).nodes;
    const spreadRes = await page.evaluate(
      ({ pid, nodes }) => window.morpho.project({
        type: 'command',
        projectId: pid,
        command: {
          type: 'batch',
          actions: nodes.map((n, i) => ({
            type: 'layout' as const,
            instanceId: n.instanceId,
            expectedRowVersion: n.instanceRowVersion,
            geometry: {
              x: (i % 4) * 280,
              y: Math.floor(i / 4) * 240,
              width: 220,
              height: 160,
              order: i + 1
            }
          }))
        }
      }),
      { pid: projectId, nodes: layoutNodes }
    );
    expect(spreadRes.ok).toBe(true);

    // P20-01: Create a real PM-18 rotated revision on wide-hi.png (1600x900 -> 900x1600 effective pixels) while fixedInstanceId keeps 1600x900!
    await panel.getByRole('button', { name: '收起', exact: true }).click();
    await bench.getByRole('button', { name: '适应全画布', exact: true }).click();
    const wideNodeEl = bench.locator(`[data-testid="canvas-node"][data-instance-id="${wideHiNode.instanceId}"]`);
    await wideNodeEl.dblclick();
    const editorDialog = bench.getByRole('dialog', { name: '图像编辑器' });
    await expect(editorDialog).toBeVisible();
    const editorStage = editorDialog.getByTestId('image-editor-stage');
    await expect(editorStage).toHaveAttribute('data-image-ready', 'true');
    await editorDialog.getByRole('button', { name: '旋转 90°', exact: true }).click();
    await editorDialog.getByRole('button', { name: '保存本地编辑', exact: true }).click();
    await expect.poll(async () => (await state()).nodes.find(n => n.instanceId === wideHiNode.instanceId)?.primaryAsset?.width).toBe(900);
    await expect(editorDialog.getByRole('button', { name: '保存本地编辑', exact: true })).toHaveCount(0);
    await expect(editorDialog.getByRole('button', { name: '旋转 90°', exact: true })).toBeEnabled();
    await editorDialog.getByRole('button', { name: '返回画布', exact: true }).click();
    await expect(editorDialog).toHaveCount(0);

    const afterEdit = await state();
    const editedWideNode = afterEdit.nodes.find(n => n.instanceId === wideHiNode.instanceId)!;
    const fixedWideNode = afterEdit.nodes.find(n => n.instanceId === fixedInstanceId)!;
    expect(editedWideNode.revisionId).not.toBe(fixedWideNode.revisionId);
    expect(editedWideNode.primaryAsset!.width).toBe(900);
    expect(editedWideNode.primaryAsset!.height).toBe(1600);
    expect(fixedWideNode.primaryAsset!.width).toBe(1600);

    // P20-01: Space single-press preview vs Space+drag pan on canvas.
    await bench.getByRole('button', { name: '适应全画布', exact: true }).click();
    const squareNode = afterEdit.nodes.find(n => n.content.title === 'square.png')!;
    const squareEl = bench.locator(`[data-testid="canvas-node"][data-instance-id="${squareNode.instanceId}"]`);
    await squareEl.click();
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '基准', exact: true })).toBeVisible();
    // Single image selection bar must NOT add a top-level preview button.
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: /预览/ })).toHaveCount(0);

    const readCanvasTransform = () => host.evaluate(el => getComputedStyle(el.querySelector('.react-flow__viewport')!).transform);
    const vpBeforeSpace = await readCanvasTransform();

    // Space + drag pans canvas and MUST NOT open preview.
    const hostBox = (await host.boundingBox())!;
    await page.keyboard.down('Space');
    await page.mouse.move(hostBox.x + hostBox.width * 0.5, hostBox.y + hostBox.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(hostBox.x + hostBox.width * 0.5 + 80, hostBox.y + hostBox.height * 0.5 + 40, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.up('Space');
    await expect(viewer).toHaveCount(0);
    const vpAfterSpacePan = await readCanvasTransform();
    expect(vpAfterSpacePan).not.toBe(vpBeforeSpace);

    // Single Space tap opens shared viewer showing ordinary updated square.png (620x620).
    await page.keyboard.press('Space');
    await expect(viewer).toHaveAttribute('data-mode', 'single');
    await expect.poll(() => viewer.locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(620);
    // Background Delete / Ctrl+Z and workbench/app shortcuts (Ctrl+K, Ctrl+L, Ctrl+,) must NOT fire while viewer is open.
    const nodeCountWhileViewing = (await state()).nodes.length;
    await page.keyboard.press('Delete');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+k');
    await expect(bench.getByRole('dialog', { name: '项目搜索' })).toHaveCount(0);
    await page.keyboard.press('Control+l');
    await expect(bench.getByTestId('ask-ai-panel')).toBeHidden();
    await page.keyboard.press('Control+,');
    await page.waitForTimeout(250);
    expect(app.windows()).toHaveLength(1);
    expect((await state()).nodes.length).toBe(nodeCountWhileViewing);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    expect(await readCanvasTransform()).toBe(vpAfterSpacePan);
    await expect(bench.getByTestId('selection-bar')).toContainText('已选 1 项');
    // After Esc closes viewer, Ctrl+K, Ctrl+L, Ctrl+, and focus recovery work immediately.
    await page.keyboard.press('Control+k');
    const searchDialog = bench.getByRole('dialog', { name: '项目搜索' });
    await expect(searchDialog).toBeVisible();
    await expect(searchDialog.getByLabel('搜索项目')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(searchDialog).toHaveCount(0);
    await page.keyboard.press('Control+l');
    await expect(bench.getByTestId('ask-ai-panel')).toBeVisible();
    await expect(bench.getByLabel('问 AI 输入')).toBeFocused();
    await bench.getByTestId('ask-ai-panel').getByRole('button', { name: '收起', exact: true }).click();
    await expect(bench.getByTestId('ask-ai-panel')).toBeHidden();
    const settingsWin = await openSettingsWindow(page, app, () => page.keyboard.press('Control+,'));
    await settingsWin.getByRole('button', { name: '关闭设置' }).click();
    await expect.poll(() => app.windows().length).toBe(1);

    // P20-02 + P20-03: Compare 4 images of different resolutions & aspect ratios from Canvas!
    const tallNode = afterEdit.nodes.find(n => n.content.title === 'tall.png')!;
    const wideLoNode = afterEdit.nodes.find(n => n.content.title === 'wide-lo.png')!;
    await bench.getByRole('button', { name: '适应全画布', exact: true }).click();
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstanceId}"]`).click();
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${wideLoNode.instanceId}"]`).click({ modifiers: ['Shift'] });
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${tallNode.instanceId}"]`).click({ modifiers: ['Shift'] });
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${squareNode.instanceId}"]`).click({ modifiers: ['Shift'] });
    await bench.getByTestId('selection-bar').getByRole('button', { name: '对比', exact: true }).click();
    await expect(viewer).toHaveAttribute('data-mode', 'compare');
    const panes = viewer.getByTestId('image-viewer-pane');
    await expect(panes).toHaveCount(4);

    // Wait for all 4 real decoded sizes to load (1600x900, 800x450, 600x900, 620x620).
    const stages = viewer.getByTestId('image-viewer-stage');
    await expect(stages.nth(0)).toHaveAttribute('data-natural-width', '1600');
    await expect(stages.nth(1)).toHaveAttribute('data-natural-width', '800');
    await expect(stages.nth(2)).toHaveAttribute('data-natural-width', '600');
    await expect(stages.nth(3)).toHaveAttribute('data-natural-width', '620');

    // Verify rendered aspect ratios match natural aspect ratios (no CSS stretching) and relative scaling.
    const metrics0 = await stages.evaluateAll(els => els.map(el => {
      const img = el.querySelector('img')!;
      const r = img.getBoundingClientRect();
      return {
        w: r.width, h: r.height,
        scale: Number(el.getAttribute('data-scale')),
        cu: Number(el.getAttribute('data-center-u')),
        cv: Number(el.getAttribute('data-center-v')),
        ou: Number(el.getAttribute('data-offset-u')),
        ov: Number(el.getAttribute('data-offset-v'))
      };
    }));
    expect(metrics0[0].w / metrics0[0].h).toBeCloseTo(1600 / 900, 2);
    expect(metrics0[1].w / metrics0[1].h).toBeCloseTo(800 / 450, 2);
    expect(metrics0[2].w / metrics0[2].h).toBeCloseTo(600 / 900, 2);
    expect(metrics0[3].w / metrics0[3].h).toBeCloseTo(1, 2);
    // 800x450 has ~2x the pixel scale of 1600x900 so both occupy the same relative framing!
    expect(metrics0[1].scale / metrics0[0].scale).toBeCloseTo(2, 1);

    // Wheel-zoom in pane 0 off-center -> both 1600x900 and 800x450 share the exact same normalized center!
    const stage0Box = (await stages.nth(0).boundingBox())!;
    await page.mouse.move(stage0Box.x + stage0Box.width * 0.75, stage0Box.y + stage0Box.height * 0.35);
    await page.mouse.wheel(0, -320);
    await expect(viewer.getByTestId('viewer-zoom-readout')).not.toHaveText('100%');
    const afterZoom = await stages.evaluateAll(els => els.map(el => ({
      cu: Number(el.getAttribute('data-center-u')),
      cv: Number(el.getAttribute('data-center-v')),
      scale: Number(el.getAttribute('data-scale'))
    })));
    expect(afterZoom[0].cu).toBeCloseTo(afterZoom[1].cu, 3);
    expect(afterZoom[0].cv).toBeCloseTo(afterZoom[1].cv, 3);
    expect(afterZoom[0].cu).toBeGreaterThan(0.5);
    expect(afterZoom[1].scale / afterZoom[0].scale).toBeCloseTo(2, 1);

    // Shared drag-pan in pane 1 shifts all panes by the same normalized delta.
    const stage1Box = (await stages.nth(1).boundingBox())!;
    await page.mouse.move(stage1Box.x + stage1Box.width * 0.5, stage1Box.y + stage1Box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(stage1Box.x + stage1Box.width * 0.5 - 90, stage1Box.y + stage1Box.height * 0.5 + 50, { steps: 5 });
    await page.mouse.up();
    const afterPan = await stages.evaluateAll(els => els.map(el => ({
      cu: Number(el.getAttribute('data-center-u')),
      cv: Number(el.getAttribute('data-center-v'))
    })));
    expect(afterPan[0].cu).toBeGreaterThan(afterZoom[0].cu);
    expect(afterPan[0].cu).toBeCloseTo(afterPan[1].cu, 3);
    expect(afterPan[0].cu).toBeCloseTo(afterPan[2].cu, 3);

    // Alt+drag in pane 0 offsets ONLY pane 0; releasing Alt resumes shared pan while keeping offset.
    await page.keyboard.down('Alt');
    await page.mouse.move(stage0Box.x + stage0Box.width * 0.5, stage0Box.y + stage0Box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(stage0Box.x + stage0Box.width * 0.5 + 75, stage0Box.y + stage0Box.height * 0.5, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    const afterAlt = await stages.evaluateAll(els => els.map(el => ({
      ou: Number(el.getAttribute('data-offset-u')),
      cu: Number(el.getAttribute('data-center-u'))
    })));
    expect(Math.abs(afterAlt[0].ou)).toBeGreaterThan(0.05);
    expect(afterAlt[1].ou).toBe(0);

    // Fit resets shared zoom to 100% while keeping Alt offset independent; Reset Alignment clears offset!
    await viewer.getByRole('button', { name: '适应画面', exact: true }).click();
    await expect(viewer.getByTestId('viewer-zoom-readout')).toHaveText('100%');
    expect(Math.abs(Number(await stages.nth(0).getAttribute('data-offset-u')))).toBeGreaterThan(0.05);
    await viewer.getByRole('button', { name: '重置对齐', exact: true }).click();
    expect(Number(await stages.nth(0).getAttribute('data-offset-u'))).toBe(0);

    // P20-03: Reflow 4 -> 3 -> 2 -> 1 via pane remove without any workspace writes;
    // when an Alt-offsetted pane remains as the sole image, reset alignment must remain available and independent of Fit.
    await viewer.getByRole('button', { name: '放大', exact: true }).click();
    await page.keyboard.down('Alt');
    await page.mouse.move(stage0Box.x + stage0Box.width * 0.5, stage0Box.y + stage0Box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(stage0Box.x + stage0Box.width * 0.5 + 75, stage0Box.y + stage0Box.height * 0.5, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    expect(Math.abs(Number(await stages.nth(0).getAttribute('data-offset-u')))).toBeGreaterThan(0.05);

    const rowVersionsBeforeReflow = (await state()).nodes.map(n => [n.instanceId, n.objectRowVersion, n.instanceRowVersion]);
    await panes.nth(3).locator('.m-viewer-remove').click();
    await expect(panes).toHaveCount(3);
    await panes.nth(2).locator('.m-viewer-remove').click();
    await expect(panes).toHaveCount(2);
    await panes.nth(1).locator('.m-viewer-remove').click();
    await expect(panes).toHaveCount(1);
    await expect(viewer).toHaveAttribute('data-mode', 'single');
    expect(Math.abs(Number(await stages.nth(0).getAttribute('data-offset-u')))).toBeGreaterThan(0.05);
    await expect(panes.nth(0)).toContainText('已微调');
    const resetAlignSingle = viewer.getByRole('button', { name: '重置对齐', exact: true });
    await expect(resetAlignSingle).toBeVisible();
    await expect(resetAlignSingle).toBeEnabled();
    await viewer.getByRole('button', { name: '适应画面', exact: true }).click();
    await expect(viewer.getByTestId('viewer-zoom-readout')).toHaveText('100%');
    expect(Math.abs(Number(await stages.nth(0).getAttribute('data-offset-u')))).toBeGreaterThan(0.05);
    await resetAlignSingle.click();
    expect(Number(await stages.nth(0).getAttribute('data-offset-u'))).toBe(0);
    await expect(panes.nth(0)).not.toContainText('已微调');
    await expect(resetAlignSingle).toHaveCount(0);
    expect((await state()).nodes.map(n => [n.instanceId, n.objectRowVersion, n.instanceRowVersion])).toEqual(rowVersionsBeforeReflow);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // P20-03: >4 pure images shows explicit narrow-selection message; mixed selection disables compare.
    const extraNode = afterEdit.nodes.find(n => n.content.title === 'extra.png')!;
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${extraNode.instanceId}"]`).click({ modifiers: ['Shift'] });
    await expect(bench.getByTestId('selection-bar')).toContainText('已选 5 项');
    await bench.getByTestId('selection-bar').getByRole('button', { name: '对比', exact: true }).click();
    await expect(page.getByTestId('project-message')).toContainText('最多支持 4 张图片');
    await expect(viewer).toHaveCount(0);

    const docNode = afterEdit.nodes.find(n => n.kind === 'document')!;
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${wideLoNode.instanceId}"]`).click();
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${docNode.instanceId}"]`).click({ modifiers: ['Shift'] });
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '对比', exact: true })).toBeDisabled();

    // P20-04: Compare same object's ordinary edited placement vs fixed historical placement (NOT merged by object/SHA!).
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${editedWideNode.instanceId}"]`).click();
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstanceId}"]`).click({ modifiers: ['Shift'] });
    await bench.getByTestId('selection-bar').getByRole('button', { name: '对比', exact: true }).click();
    await expect(panes).toHaveCount(2);
    // Ordinary edited pane shows rotated 900x1600, fixed historical pane shows original 1600x900!
    await expect(stages.nth(0)).toHaveAttribute('data-natural-width', '900');
    await expect(stages.nth(0)).toHaveAttribute('data-natural-height', '1600');
    await expect(stages.nth(1)).toHaveAttribute('data-natural-width', '1600');
    await expect(stages.nth(1)).toHaveAttribute('data-natural-height', '900');
    // Toggling star on pane 0 syncs immediately to pane 1 (shared object attribute) without changing fixed pixels!
    await panes.nth(0).getByRole('button', { name: /星标/ }).click();
    await expect(panes.nth(0).getByRole('button', { name: /已星标/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(panes.nth(1).getByRole('button', { name: /已星标/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(stages.nth(1)).toHaveAttribute('data-natural-width', '1600');
    await panes.nth(0).getByRole('button', { name: /基准/ }).click();
    await expect(panes.nth(1).getByRole('button', { name: /已设基准/ })).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // Synced badges appear on Canvas, Selection Bar, ObjectDetails, and Resources Contents, and survive undo/redo + reopen!
    await expect(wideNodeEl).toContainText('星标');
    await expect(wideNodeEl).toContainText('视觉基准');
    // Closing viewer preserved the 2-item canvas selection; press Esc on canvas to clear it before selecting single image.
    await expect(bench.getByTestId('selection-bar')).toContainText('已选 2 项');
    await page.keyboard.press('Escape');
    await bench.locator(`[data-testid="canvas-node"][data-instance-id="${editedWideNode.instanceId}"]`).click();
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '基准', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Control+z');
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '基准', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(wideNodeEl).toContainText('星标');
    await page.keyboard.press('Control+Shift+z');
    await expect(bench.getByTestId('selection-bar').getByRole('button', { name: '基准', exact: true })).toHaveAttribute('aria-pressed', 'true');

    // Resources Contents multi-select compare & filter/checkbox preservation.
    await bench.getByRole('button', { name: /^资料/ }).click();
    await panel.getByRole('tab', { name: /^内容/ }).click();
    await expect(panel.locator(`[data-object-id="${editedWideNode.objectId}"]`)).toContainText('星标');
    await expect(panel.locator(`[data-object-id="${editedWideNode.objectId}"]`)).toContainText('视觉基准');
    const contentsList = panel.getByTestId('workspace-contents-list');
    await panel.getByLabel('搜索内容').fill('wide');
    await contentsList.getByLabel('选择 wide-hi.png', { exact: true }).check();
    await contentsList.getByLabel('选择 wide-lo.png', { exact: true }).check();
    await panel.getByRole('button', { name: '对比', exact: true }).click();
    await expect(viewer).toHaveAttribute('data-mode', 'compare');
    await expect(panes).toHaveCount(2);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(panel.getByLabel('搜索内容')).toHaveValue('wide');
    await expect(contentsList.getByLabel('选择 wide-hi.png', { exact: true })).toBeChecked();

    // Close project and reopen -> verify starred & benchmark persisted in SQLite!
    await bench.getByRole('button', { name: '关闭项目', exact: true }).click();
    await expect(page.getByTestId('home-view')).toBeVisible();
    await page.getByTestId('home-view').getByRole('button', { name: 'Preview20', exact: true }).click();
    await expect(bench).toHaveAttribute('aria-label', '项目工作台：Preview20');
    const reopened = await state();
    expect(reopened.contents.find(c => c.objectId === editedWideNode.objectId)?.attributes).toMatchObject({
      starred: true,
      benchmark: true
    });
    expect(reopened.nodes.find(n => n.instanceId === fixedInstanceId)?.attributes).toMatchObject({
      starred: true,
      benchmark: true
    });
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('GR-02 reads a pinned brief and locates an extracted region and notes in original pixels', async ({},info)=>{
  test.skip(info.project.name==='dev','Built and packaged host acceptance');
  const profile=await mkdtemp(join(tmpdir(),'morpho-gr02-'));
  const packaged=info.project.name==='packaged';
  const app=await electron.launch({
    ...(packaged?{executablePath:resolve('dist/win-unpacked/Morpho.exe')}:{}),
    args:[...(packaged?[]:['.']),'--user-data-dir='+profile],
    env:{...process.env,MORPHO_DATA_DIRECTORY:join(profile,'catalog'),ELECTRON_RENDERER_URL:''}
  });
  try {
    const page=await app.firstWindow(), bench=activeWorkbench(page);
    await expect(page.locator('.m-status-pill')).toHaveAttribute('data-status','ready');
    const pick=(path:string)=>app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},path);
    await pick(profile);
    await createProject(page,'Origins',true);
    const source=join(profile,'root.png');
    await makePng(source,240,180,'red');
    await pick(source);
    await bench.getByRole('button',{name:'导入',exact:true}).click();
    await expect(bench.getByTestId('canvas-node')).toHaveCount(1);
    const projectId=(await bench.getAttribute('data-project-id'))!;
    const text='历史简报'.repeat(170)+'不可丢失的结尾';
    const {topic,edited,extracted}=await page.evaluate(async ({projectId,text})=>{
      const canvas=await window.morpho.project({type:'canvas',projectId});
      if (!canvas.ok) throw Error(canvas.error.message);
      const {objectId,instanceId,revisionId}=canvas.value.canvas!.nodes[0];
      const topic=crypto.randomUUID(),v1=crypto.randomUUID(),pin=crypto.randomUUID();
      const saved=await window.morpho.project({type:'command',projectId,command:{type:'batch',actions:[
        {type:'create',objectId:topic,revisionId:v1,kind:'topic',content:{version:1,title:'长文',text},inputs:[],assets:[]},
        // Lay out the brief beside the images so the bottom toolbar cannot cover the extracted image's source button.
        {type:'place',objectId:topic,instanceId:pin,fixedRevisionId:v1,geometry:{x:640,y:300,width:360,height:360,order:1}},
        {type:'editText',objectId:topic,expectedRowVersion:1,revisionId:crypto.randomUUID(),title:'新版',text:'已修改'},
        {type:'attributes',objectId,expectedRowVersion:1,attributes:{route:'Sketch',role:'主视图'}},
        {type:'layout',instanceId,expectedRowVersion:1,geometry:{x:50,y:300,width:240,height:200,order:2}}
      ]}});
      if (!saved.ok) throw Error(saved.error.message);
      const transform={crop:{x:20,y:30,width:130,height:80},turn:1,mirror:true};
      const note={number:1,id:crypto.randomUUID(),text:'检查转角',at:{x:60,y:50}};
      const edit=async (revisionId:string,extract:boolean)=>{
        const open=await window.morpho.image({type:'editOpen',projectId,target:{objectId,revisionId,instanceId}});
        if(open.kind!=='editor')throw Error(JSON.stringify(open));
        const editorId=open.editor.id;
        const result=await window.morpho.image({type:extract?'editExtract':'editApply',projectId,editorId,transform,
          notes:[note],selectedNotes:[note.id],strokes:extract?[{kind:'rectangle',box:{x:40,y:44,width:52,height:32}}]:[]});
        await window.morpho.image({type:'editRelease',projectId,editorId});
        if(result.kind!=='editApplied'||!result.target)throw Error(JSON.stringify(result));
        return result.target;
      };
      const edited=await edit(revisionId,false);
      return {topic,edited,extracted:await edit(edited.revisionId,true)};
    },{projectId,text});
    await bench.getByRole('button',{name:'适应全画布',exact:true}).click();
    const pinned=bench.locator(`[data-object-id="${topic}"][data-node-kind="topic"]`);
    await pinned.getByRole('button',{name:'阅读全文'}).click();
    await expect(bench.locator('.m-chat-source pre')).toHaveText(text);
    await expect(bench.getByLabel('主题卡全文')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(bench.locator('.m-chat-source')).toHaveCount(0);
    await pinned.locator('.m-topic-body').dblclick();
    await expect(bench.locator('.m-chat-source pre')).toHaveText(text);
    await page.keyboard.press('Escape');
    const local=bench.locator(`[data-instance-id="${extracted.instanceId}"]`);
    await local.getByRole('button',{name:'局部来源'}).click();
    const details=bench.getByRole('complementary',{name:'对象详情'});
    await details.getByRole('button',{name:'定位原图'}).click();
    const original=bench.getByRole('dialog',{name:'定位原图'});
    await expect(original).toHaveAttribute('data-revision-id',edited.revisionId);
    await expect(original.locator('svg')).toHaveAttribute('viewBox','0 0 240 180');
    await expect(original).toContainText('检查转角');
    await expect(original.locator('circle')).toHaveAttribute('cx','60');
    await expect(original.locator('circle')).toHaveAttribute('cy','50');
    expect(await original.locator('rect').evaluate(rect=>['x','y','width','height'].map(key=>rect.getAttribute(key)))).toEqual(['40','44','52','32']);
    await original.getByRole('button',{name:'关闭'}).click();
    await details.getByRole('button',{name:'关闭',exact:true}).click();
    await bench.getByRole('button',{name:'矩阵',exact:true}).click();
    const matrix=bench.getByRole('region',{name:'方案矩阵'});
    await matrix.locator(`.m-matrix-image[data-object-id="${edited.objectId}"]`).click();
    await page.keyboard.press('i');
    await details.getByRole('button',{name:'重置裁剪'}).click();
    const editor=bench.getByRole('dialog',{name:'图像编辑器'});
    await expect(editor.locator('header small')).toHaveText('180 × 240 px');
    await editor.getByRole('button',{name:'保存本地编辑',exact:true}).click();
    await expect(editor.getByRole('button',{name:'保存本地编辑',exact:true})).toHaveCount(0);
    await editor.getByRole('button',{name:'返回矩阵'}).click();
    const final=await page.evaluate(id=>window.morpho.project({type:'canvas',projectId:id}),projectId);
    if (!final.ok) throw Error(final.error.message);
    expect(final.value.canvas!.nodes.find(n=>n.instanceId===edited.instanceId)).toMatchObject({
      content:{imageEdit:{transform:{crop:null,turn:1,mirror:true},notes:[{text:'检查转角'}]}},
      primaryAsset:{width:180,height:240},inputs:[{revisionId:edited.revisionId,purpose:'previous_revision'}]});
  } finally {
    await app.close();
    await rm(profile,{recursive:true,force:true,maxRetries:3});
  }
});
