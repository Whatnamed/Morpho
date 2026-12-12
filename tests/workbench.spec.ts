import { activeWorkbench, createProject, importProjectFolder } from './project-ui';
import { test, expect, _electron as electron } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { materialFixtures } from './material-fixtures';

function launchElectron(profile: string, packaged: boolean) {
  return electron.launch({
    ...(packaged ? { executablePath: resolve('dist/win-unpacked/Morpho.exe') } : {}),
    args: [...(packaged ? [] : ['.']), `--user-data-dir=${profile}`],
    env: { ...process.env, MORPHO_DATA_DIRECTORY: join(profile, 'catalog'), ELECTRON_RENDERER_URL: '' }
  });
}

test('PM-04 I0 workbench loop: projects, nodes, imports, drag/resize, edit/remove, undo/redo, Ask AI and viewport restart', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Full I0 workbench suite runs in built and packaged Windows hosts');
  test.setTimeout(180_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-workbench-'));
  const packaged = testInfo.project.name === 'packaged';
  let app = await launchElectron(profile, packaged);
  try {
    let page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const selectDialog = async (paths: string[]) => {
      await app.evaluate(({ dialog }, filePaths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths });
      }, paths);
    };

    // V01: Create Project A + initialize existing ordinary material folder as Project B
    await selectDialog([profile]);
    await createProject(page, 'StudioA', true);
    await expect(activeWorkbench(page)).toContainText('StudioA');

    const folderB = join(profile, 'FolderB');
    await mkdir(folderB, { recursive: true });
    const smallPng = await sharp({ create: { width: 480, height: 240, channels: 3, background: '#265442' } }).png().toBuffer();
    await writeFile(join(folderB, 'existing-sketch.png'), smallPng);
    await writeFile(join(folderB, 'brief.md'), '# FolderB Brief\n\nExisting ordinary material');

    await page.getByRole('button', { name: '主页', exact: true }).first().click();
    await selectDialog([folderB]);
    await importProjectFolder(page);
    const initialize = page.getByRole('dialog', { name: '初始化本地文件夹' });
    await initialize.getByLabel('项目名称').fill('StudioB');
    await initialize.getByRole('button', { name: '确认初始化' }).click();
    await expect(activeWorkbench(page)).toContainText('StudioB');

    // Place ordinary ProjectFile in StudioB without forcing permanent snapshot/asset copy
    await page.getByRole('button', { name: /^资料/ }).click();
    await page.getByRole('tab', { name: /^文件/ }).click();
    await expect(activeWorkbench(page).getByTestId('project-files-list')).toContainText('existing-sketch.png');
    await activeWorkbench(page).locator('[data-testid="project-files-list"] li').filter({ hasText: 'existing-sketch.png' }).getByRole('button', { name: '放上画布', exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(1);
    const listBoth = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!listBoth.ok) throw new Error(listBoth.error.message);
    const projectA = listBoth.value.opened!.find(p => p.name === 'StudioA')!;
    const projectB = listBoth.value.opened!.find(p => p.name === 'StudioB')!;

    // Verify ordinary file placement created ZERO forced asset copy in StudioB
    const dbB = new DatabaseSync(join(projectB.path, '.morpho', 'project.sqlite'));
    try {
      expect(dbB.prepare('SELECT count(*) AS n FROM assets').get()!.n).toBe(0);
      expect(dbB.prepare('SELECT count(*) AS n FROM revision_files').get()!.n).toBe(1);
    } finally { dbB.close(); }

    // Set a distinct viewport on StudioB via pan/zoom so we verify A vs B isolation in V09
    await page.getByRole('button', { name: '抓手 (H)', exact: true }).click();
    const canvasB = activeWorkbench(page).getByTestId('canvas-host');
    const boxB = (await canvasB.boundingBox())!;
    await page.mouse.move(boxB.x + boxB.width / 2, boxB.y + boxB.height / 2);
    await page.mouse.down();
    await page.mouse.move(boxB.x + boxB.width / 2 + 120, boxB.y + boxB.height / 2 + 70, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    // Switch to StudioA
    await page.getByRole('navigation', { name: '应用导航' }).getByRole('button', { name: 'StudioA', exact: true }).click();
    await expect(activeWorkbench(page)).toContainText('StudioA');

    // V03: Real file import (JPEG + 3-page PDF + Markdown) + partial failure + placement failure boundary
    const fixture = await materialFixtures();
    const extImg = join(profile, 'concept.png');
    const extPdf = join(profile, 'spec.pdf');
    const extMd = join(profile, 'notes.md');
    const extBad = join(profile, 'corrupt.jpg');
    await writeFile(extImg, smallPng);
    await writeFile(extPdf, fixture.pdf);
    await writeFile(extMd, fixture.markdown);
    await writeFile(extBad, 'not-a-valid-jpeg');

    await selectDialog([extImg, extPdf, extBad]);
    await activeWorkbench(page).getByTestId('canvas-toolbar').getByRole('button', { name: '导入', exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(2);
    // Original external files remain untouched
    expect(await readFile(extImg)).toEqual(smallPng);
    expect(await readFile(extPdf)).toEqual(fixture.pdf);

    // Open Resources drawer to verify partial import failure reported alongside successes
    await page.getByRole('button', { name: /^资料/ }).click();
    await page.getByRole('tab', { name: /^文件/ }).click();
    await expect(page.getByRole('list', { name: '导入结果' })).toContainText('导入成功：sources/concept.png');
    await expect(page.getByRole('list', { name: '导入结果' })).toContainText('导入成功：sources/spec.pdf');
    await expect(page.getByRole('list', { name: '导入结果' })).toContainText('导入失败：');

    // Placement failure after asset publish: published file remains in Resources and can be placed without re-copying
    // Trigger DDL uses another connection and can coincide with a workbench write.
    const dbA = new DatabaseSync(join(projectA.path, '.morpho', 'project.sqlite'), { timeout: 2000 });
    try {
      dbA.exec("CREATE TRIGGER fail_place_obj BEFORE INSERT ON objects BEGIN SELECT RAISE(FAIL,'placement blocked after publish'); END");
      await selectDialog([extMd]);
      await activeWorkbench(page).getByTestId('canvas-toolbar').getByRole('button', { name: '导入', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('save-failure')).toContainText('placement blocked after publish');
      await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(2);
      expect(await readFile(join(projectA.path, 'sources', 'notes.md'))).toEqual(fixture.markdown);
      const assetCountAfterPublish = Number(dbA.prepare('SELECT count(*) AS n FROM assets').get()!.n);
      dbA.exec('DROP TRIGGER fail_place_obj');
      // Discard the failed placement command, then place the already-published file from Resources without re-copying
      await page.getByRole('button', { name: '放弃此未保存操作', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('save-failure')).toHaveCount(0);
      await activeWorkbench(page).locator('[data-testid="project-files-list"] li').filter({ hasText: 'sources/notes.md' }).getByRole('button', { name: '放上画布', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(3);
      expect(Number(dbA.prepare('SELECT count(*) AS n FROM assets').get()!.n)).toBe(assetCountAfterPublish);

      // Verify PDF document card shows real page count and basic PM-03 reader opens
      const pdfNode = activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="document"]').filter({ hasText: 'spec.pdf' });
      await expect(pdfNode).toContainText('3 页');
      await pdfNode.getByRole('button', { name: '查看文档', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('document-reader')).toContainText('First real page');
      await page.getByRole('button', { name: '关闭查看', exact: true }).click();
      await activeWorkbench(page).getByTestId('resources-panel').getByRole('button', { name: '收起', exact: true }).click();

      // V07: Create Topic card via T tool click on canvas, edit text, verify immutable revision & rowVersion separation
      await page.getByRole('button', { name: '主题卡 (T)', exact: true }).click();
      const canvasA = activeWorkbench(page).getByTestId('canvas-host');
      const boxA = (await canvasA.boundingBox())!;
      await page.mouse.click(boxA.x + 140, boxA.y + 120);
      await expect(activeWorkbench(page).getByLabel('主题卡标题', { exact: true })).toBeVisible();
      await activeWorkbench(page).getByLabel('主题卡标题', { exact: true }).fill('Design Direction');
      await activeWorkbench(page).getByLabel('主题卡正文', { exact: true }).fill('Compact desktop form factor');
      // V08 focus guard: Ctrl+A and Delete inside textarea must NOT affect canvas nodes!
      await activeWorkbench(page).getByLabel('主题卡正文', { exact: true }).focus();
      await page.keyboard.press('Control+a');
      await page.keyboard.type('Edited inside input safely');
      await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(4);
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveCount(0);
      const topicNode = activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="topic"]');
      await expect(topicNode).toContainText('Edited inside input safely');
      const topicObjId = (await topicNode.getAttribute('data-object-id'))!;
      const topicInstId = (await topicNode.getAttribute('data-instance-id'))!;
      const headTopicNode = activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${topicInstId}"]`);
      // V02: React Flow node.id == instanceId, NOT objectId
      expect(topicInstId).not.toBe(topicObjId);
      const rfNodeAttr = await page.locator(`.react-flow__node[data-id="${topicInstId}"]`).count();
      expect(rfNodeAttr).toBe(1);
      expect(Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(topicObjId)!.row_version)).toBe(2);

      // V02 & V10: Create a fixed historical placement via domain command (also proves cross-caller live React Flow sync!)
      const firstTopicRev = String(dbA.prepare('SELECT id FROM revisions WHERE object_id=? ORDER BY rowid ASC LIMIT 1').get(topicObjId)!.id);
      const fixedInstId = randomUUID();
      const fixedRes = await page.evaluate(({ projectId, instanceId, objectId, fixedRevisionId }) => window.morpho.project({
        type: 'command', projectId, command: { type: 'batch', actions: [{ type: 'place', instanceId, objectId, fixedRevisionId, geometry: { x: 40, y: 360, width: 240, height: 120, order: 10 } }] }
      }), { projectId: projectA.id, instanceId: fixedInstId, objectId: topicObjId, fixedRevisionId: firstTopicRev });
      expect(fixedRes.ok).toBe(true);
      await expect(activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`)).toContainText('固定版本');
      await expect(activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`)).toHaveAttribute('data-revision-id', firstTopicRev);

      // V06: Real single-node drag + multi-node drag (zero per-frame commits) + proportional image resize
      const changeCounter = await page.evaluateHandle(() => {
        let count = 0;
        const stop = window.morpho.onProjectChange(() => { count += 1; });
        return { get: () => count, stop };
      });
      const imgNode = activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="image"]');
      const imgInstId = (await imgNode.getAttribute('data-instance-id'))!;
      const imgObjId = (await imgNode.getAttribute('data-object-id'))!;
      const imgBeforeGeom = JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(imgInstId)!.geometry));
      const imgBeforeObjVer = Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(imgObjId)!.row_version);
      const imgBeforeBytes = await readFile(join(projectA.path, 'sources', 'concept.png'));

      const imgBox = (await imgNode.boundingBox())!;
      await page.mouse.move(imgBox.x + 24, imgBox.y + 24);
      await page.mouse.down();
      await page.mouse.move(imgBox.x + 24 + 80, imgBox.y + 24 + 50, { steps: 10 });
      // During drag: zero DB commits!
      expect(await changeCounter.evaluate(c => c.get())).toBe(0);
      await page.mouse.up();
      await expect.poll(() => changeCounter.evaluate(c => c.get())).toBe(1);
      const imgAfterDragGeom = JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(imgInstId)!.geometry));
      expect(imgAfterDragGeom.x).not.toBe(imgBeforeGeom.x);
      expect(Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(imgObjId)!.row_version)).toBe(imgBeforeObjVer);

      // Proportional corner resize on selected image node
      const bottomRightHandle = page.locator(`.react-flow__node[data-id="${imgInstId}"] .react-flow__resize-control.bottom.right`);
      await expect(bottomRightHandle).toBeVisible();
      const handleBox = (await bottomRightHandle.boundingBox())!;
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(handleBox.x + handleBox.width / 2 + 60, handleBox.y + handleBox.height / 2 + 45, { steps: 8 });
      await page.mouse.up();
      await expect.poll(() => changeCounter.evaluate(c => c.get())).toBe(2);
      const imgResizedGeom = JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(imgInstId)!.geometry));
      expect(imgResizedGeom.width).toBeGreaterThan(imgAfterDragGeom.width);
      // Aspect ratio ~2:1 (480x240) preserved within rounding tolerance
      const ratioBefore = imgAfterDragGeom.width / imgAfterDragGeom.height;
      const ratioAfter = imgResizedGeom.width / imgResizedGeom.height;
      expect(Math.abs(ratioAfter - ratioBefore)).toBeLessThan(0.15);
      expect(await readFile(join(projectA.path, 'sources', 'concept.png'))).toEqual(imgBeforeBytes);
      expect(Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(imgObjId)!.row_version)).toBe(imgBeforeObjVer);

      // Multi-select drag (Ctrl+A -> drag -> 1 atomic commit -> 1 Ctrl+Z undo)
      await page.keyboard.press('Control+a');
      await expect(activeWorkbench(page).getByTestId('selection-bar')).toContainText('已选 5 项');
      const topicBox = (await headTopicNode.boundingBox())!;
      const topicBeforeMulti = JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(topicInstId)!.geometry));
      await page.mouse.move(topicBox.x + topicBox.width / 2, topicBox.y + topicBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(topicBox.x + topicBox.width / 2 + 40, topicBox.y + topicBox.height / 2 + 30, { steps: 6 });
      await page.mouse.up();
      await expect.poll(() => changeCounter.evaluate(c => c.get())).toBe(3);
      const topicAfterMulti = JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(topicInstId)!.geometry));
      expect(topicAfterMulti.x).not.toBe(topicBeforeMulti.x);

      // V08: Pan viewport, then Undo -> viewport does NOT enter undo stack; single Ctrl+Z reverts the entire multi-drag!
      await page.getByRole('button', { name: '抓手 (H)', exact: true }).click();
      await page.mouse.move(boxA.x + 60, boxA.y + 60);
      await page.mouse.down();
      await page.mouse.move(boxA.x + 150, boxA.y + 110, { steps: 5 });
      await page.mouse.up();
      await page.getByRole('button', { name: '选择 (V)', exact: true }).click();
      await page.keyboard.press('Control+z');
      await expect.poll(() => JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(topicInstId)!.geometry)).x).toBe(topicBeforeMulti.x);
      await page.keyboard.press('Control+Shift+z');
      await expect.poll(() => JSON.parse(String(dbA.prepare('SELECT geometry FROM instances WHERE id=?').get(topicInstId)!.geometry)).x).toBe(topicAfterMulti.x);
      await changeCounter.evaluate(c => c.stop());

      // V10: Explicit Ask AI — clicking nodes never auto-injects; explicit Ask AI preserves fixed revision & draft
      await page.keyboard.press('Escape');
      await expect(activeWorkbench(page).getByTestId('selection-bar')).toHaveCount(0);
      await page.getByRole('button', { name: /^问 AI \(/ }).click();
      await expect(activeWorkbench(page).getByTestId('ai-refs-empty')).toBeVisible();
      await activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`).click();
      await expect(activeWorkbench(page).getByTestId('ai-refs-empty')).toBeVisible();
      await activeWorkbench(page).getByTestId('selection-bar').getByRole('button', { name: '问 AI', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveCount(1);
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toContainText('固定版本');
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveAttribute('data-revision-id', firstTopicRev);
      await activeWorkbench(page).getByLabel('问 AI 输入', { exact: true }).fill('Compare this historical version');
      // Changing selection does NOT replace already brought-in ref
      await headTopicNode.click();
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveCount(1);
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveAttribute('data-revision-id', firstTopicRev);
      await expect(activeWorkbench(page).getByLabel('问 AI 输入', { exact: true })).toHaveValue('Compare this historical version');
      await expect(activeWorkbench(page).getByTestId('ai-not-connected')).toBeVisible();
      await expect(page.getByRole('button', { name: '发送（未接入模型）', exact: true })).toBeDisabled();
      // Remove ref
      await activeWorkbench(page).getByTestId('ai-ref-item').getByRole('button', { name: /^移除/ }).click();
      await expect(activeWorkbench(page).getByTestId('ai-refs-empty')).toBeVisible();
      await activeWorkbench(page).getByTestId('ask-ai-panel').getByRole('button', { name: '收起', exact: true }).click();

      // V07: Delete removes placement only; object & asset stay; re-place from Resources reuses same objectId
      await headTopicNode.click();
      await page.keyboard.press('Delete');
      await expect(activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${topicInstId}"]`)).toHaveCount(0);
      expect(Number(dbA.prepare('SELECT active FROM objects WHERE id=?').get(topicObjId)!.active)).toBe(1);
      // Remove fixed placement too so topicObj has 0 placed instances, then re-place reusing exact same objectId
      await activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`).click();
      await page.keyboard.press('Delete');
      await expect(activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`)).toHaveCount(0);
      await page.getByRole('button', { name: /^资料/ }).click();
      await page.getByRole('tab', { name: /^内容/ }).click();
      await activeWorkbench(page).locator(`[data-testid="workspace-object"][data-object-id="${topicObjId}"]`).getByRole('button', { name: '重新放上画布', exact: true }).click();
      await expect(activeWorkbench(page).locator(`[data-testid="canvas-node"][data-object-id="${topicObjId}"]`)).toHaveCount(1);
      await activeWorkbench(page).getByTestId('resources-panel').getByRole('button', { name: '收起', exact: true }).click();

      // V02: Missing material state after deleting file on disk + scan
      await rm(join(projectA.path, 'sources', 'notes.md'));
      await page.getByRole('button', { name: /^资料/ }).click();
      await page.getByRole('tab', { name: /^文件/ }).click();
      await page.getByRole('button', { name: '刷新文件', exact: true }).click();
      await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="document"]').filter({ hasText: 'notes.md' })).toContainText('缺失');
      await activeWorkbench(page).getByTestId('resources-panel').getByRole('button', { name: '收起', exact: true }).click();

      // V09: Save distinct viewport on StudioA (via 100% + pan), verify rowVersions untouched, close & restart entire app
      await page.getByRole('button', { name: '100%', exact: true }).click();
      await page.getByRole('button', { name: '抓手 (H)', exact: true }).click();
      await page.mouse.move(boxA.x + 200, boxA.y + 200);
      await page.mouse.down();
      await page.mouse.move(boxA.x + 310, boxA.y + 290, { steps: 5 });
      await page.mouse.up();
      await page.waitForTimeout(300);
      const savedViewA = JSON.parse(String(dbA.prepare("SELECT value FROM view_settings WHERE key='canvas'").get()!.value));
      expect(savedViewA.viewport.x).not.toBe(40);
      const versionsBeforeClose = dbA.prepare('SELECT id, row_version FROM objects ORDER BY id').all();

      await page.getByRole('button', { name: '关闭项目', exact: true }).click();
      expect(dbA.prepare('SELECT id, row_version FROM objects ORDER BY id').all()).toEqual(versionsBeforeClose);
    } finally { dbA.close(); }

    // Close entire Electron app and relaunch
    await app.close();
    app = await launchElectron(profile, packaged);
    page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');

    // Reopen StudioA & StudioB and verify content + distinct viewports restored without cross-contamination
    await page.getByRole('button', { name: 'StudioA', exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(4);
    const canvasAState = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectA.id);
    if (!canvasAState.ok) throw new Error(canvasAState.error.message);
    const vpA = canvasAState.value.canvas!.viewState!.viewport;
    await expect.poll(async () => page.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform)).toContain(String(Math.round(vpA.x)));

    await page.getByRole('button', { name: '主页', exact: true }).first().click();
    await page.getByRole('button', { name: 'StudioB', exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('canvas-node')).toHaveCount(1);
    const canvasBState = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), projectB.id);
    if (!canvasBState.ok) throw new Error(canvasBState.error.message);
    const vpB = canvasBState.value.canvas!.viewState!.viewport;
    expect(vpB.x).not.toBe(vpA.x);
    await page.screenshot({ path: testInfo.outputPath('workbench-i0.png') });
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('PM-04 external drop, smart clipboard paste and 24MP high-res image canvas in real Windows host', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Drop/paste/24MP canvas verification runs in built and packaged Windows hosts');
  test.setTimeout(180_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-drop-paste-'));
  const packaged = testInfo.project.name === 'packaged';
  const app = await launchElectron(profile, packaged);
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, profile);
    await createProject(page, 'DropPaste', true);
    await expect(activeWorkbench(page)).toContainText('DropPaste');
    const list = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!list.ok) throw new Error(list.error.message);
    const project = list.value.opened![0];

    // V04: Unauthorized drop & unsafe external link must be rejected
    await expect(page.evaluate(id => window.morpho.importDroppedFiles(id, ['C:/Windows/win.ini'] as unknown as File[]), project.id)).rejects.toThrow(/real File|Unauthorized/);
    await expect(page.evaluate(id => window.morpho.importDroppedFiles(id, [new File(['secret'], 'secret.md')]), project.id)).rejects.toThrow(/Unauthorized/);
    await expect(page.evaluate(() => window.morpho.openExternal('file:///C:/Windows/win.ini'))).rejects.toThrow(/http/);

    // Pan & zoom to a non-default viewport before real external 3-image drop
    const canvas = activeWorkbench(page).getByTestId('canvas-host');
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
    await page.getByRole('button', { name: '抓手 (H)', exact: true }).click();
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 100, box.y + box.height / 2 + 60, { steps: 5 });
    await page.mouse.up();
    await page.getByRole('button', { name: '选择 (V)', exact: true }).click();
    await expect(activeWorkbench(page).getByTestId('zoom-readout')).not.toHaveText('100%');

    // Prepare 3 real external JPEG images + dispatch genuine browser-level drag/drop via CDP
    const dropFiles: string[] = [];
    for (const [idx, color] of (['#265442', '#7a3e2e', '#324b7a'] as const).entries()) {
      const p = join(profile, `drop-${idx + 1}.jpg`);
      await writeFile(p, await sharp({ create: { width: 640, height: 480, channels: 3, background: color } }).jpeg().toBuffer());
      dropFiles.push(p);
    }
    const cdp = await page.context().newCDPSession(page);
    const dropX = Math.round(box.x + box.width * 0.6);
    const dropY = Math.round(box.y + box.height * 0.5);
    const dragData = { items: [], files: dropFiles, dragOperationsMask: 1 };
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: dropX, y: dropY, data: dragData });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: dropX, y: dropY, data: dragData });
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: dropX, y: dropY, data: dragData });
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="image"]')).toHaveCount(3, { timeout: 20_000 });

    // Verify compact grid non-overlapping placement at non-default viewport
    const afterDrop = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), project.id);
    if (!afterDrop.ok) throw new Error(afterDrop.error.message);
    const droppedNodes = afterDrop.value.canvas!.nodes;
    expect(droppedNodes).toHaveLength(3);
    for (let i = 0; i < droppedNodes.length; i++) {
      for (let j = i + 1; j < droppedNodes.length; j++) {
        const a = droppedNodes[i].geometry, b = droppedNodes[j].geometry;
        const separated = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(separated).toBe(true);
      }
    }

    // V05: Smart clipboard paste — image, URL, plain text, and input focus protection
    const clipPng = await sharp({ create: { width: 320, height: 200, channels: 3, background: '#c48a2c' } }).png().toBuffer();
    await app.evaluate(async ({ clipboard, ClipboardItem }, bytes) => {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(bytes)], { type: 'image/png' }) })]);
    }, Array.from(clipPng));
    await page.locator('.react-flow__pane').click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('Control+v');
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="image"]')).toHaveCount(4);

    await app.evaluate(async ({ clipboard }) => { await clipboard.writeText('https://example.com/morpho-design'); });
    await page.keyboard.press('Control+v');
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="link"]')).toHaveCount(1);
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="link"]')).toContainText('example.com');

    await app.evaluate(async ({ clipboard }) => { await clipboard.writeText('Brief Summary\nPasted body paragraph'); });
    await page.keyboard.press('Control+v');
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="topic"]')).toHaveCount(1);
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="topic"]')).toContainText('Pasted body paragraph');

    // Paste inside Ask AI textarea must paste text into textarea and NOT create another canvas node
    await page.getByRole('button', { name: /^问 AI \(/ }).click();
    const aiInput = activeWorkbench(page).getByLabel('问 AI 输入', { exact: true });
    await aiInput.focus();
    await page.keyboard.press('Control+v');
    await expect(aiInput).toContainText('Pasted body paragraph');
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="topic"]')).toHaveCount(1);
    await activeWorkbench(page).getByTestId('ask-ai-panel').getByRole('button', { name: '收起', exact: true }).click();

    // V12: Real 24MP JPEG (6000x4000, EXIF orientation=6 -> effective 4000x6000) on canvas
    const fixture = await materialFixtures();
    const hiresPath = join(profile, 'hires-24mp.jpg');
    await writeFile(hiresPath, fixture.image);
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, hiresPath);
    await activeWorkbench(page).getByTestId('canvas-toolbar').getByRole('button', { name: '导入', exact: true }).click();
    await expect(activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="image"]')).toHaveCount(5, { timeout: 30_000 });
    const hiresNode = activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="image"]').filter({ hasText: 'hires-24mp.jpg' });
    await expect(hiresNode).toBeVisible();
    const hiresImg = hiresNode.locator('img');
    await expect.poll(() => hiresImg.evaluate(el => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBe(341);
    expect(await hiresImg.evaluate(el => (el as HTMLImageElement).naturalHeight)).toBe(512);
    // Verify EVERY canvas image uses thumb protocol (never original or Base64)
    const imgSrcs = await activeWorkbench(page).locator('[data-testid="canvas-node"] img').evaluateAll(els => els.map(el => (el as HTMLImageElement).src));
    expect(imgSrcs.length).toBeGreaterThanOrEqual(5);
    for (const src of imgSrcs) {
      expect(src).toMatch(/^morpho-asset:\/\/(file-)?thumb\//);
      expect(src).not.toContain('data:image');
      expect(src).not.toContain('original');
    }
    // Verify portrait initial geometry (height > width) matching orientation=6
    const afterHires = await page.evaluate(id => window.morpho.project({ type: 'canvas', projectId: id }), project.id);
    if (!afterHires.ok) throw new Error(afterHires.error.message);
    const hiresProj = afterHires.value.canvas!.nodes.find(n => n.content.title === 'hires-24mp.jpg')!;
    expect(hiresProj.geometry.height).toBeGreaterThan(hiresProj.geometry.width);

    // Verify no Base64 image data stored in SQLite
    const db = new DatabaseSync(join(project.path, '.morpho', 'project.sqlite'));
    try {
      const base64Count = db.prepare("SELECT count(*) AS n FROM revisions WHERE content LIKE '%data:image%'").get()!.n;
      expect(base64Count).toBe(0);
    } finally { db.close(); }

    const evidence = {
      host: testInfo.project.name,
      totalCanvasImages: imgSrcs.length,
      hiresDimensions: [6000, 4000],
      hiresEffectiveOrientation: [4000, 6000],
      hiresBytes: fixture.image.length,
      hiresThumbDecoded: [341, 512],
      hiresInitialGeometry: hiresProj.geometry
    };
    await mkdir(testInfo.outputDir, { recursive: true });
    await writeFile(testInfo.outputPath('workbench-evidence.json'), JSON.stringify(evidence, null, 2));
    await testInfo.attach('workbench-evidence', { path: testInfo.outputPath('workbench-evidence.json'), contentType: 'application/json' });
    await page.screenshot({ path: testInfo.outputPath('workbench-drop-paste-24mp.png') });
    console.log('PM-04 workbench evidence', JSON.stringify(evidence));
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('PM-04 review fixes: fixed-revision read-only, close failure & per-project draft retention, edit OCC lock, redo & cache protocol guard', async ({}, testInfo) => {
  test.skip(testInfo.project.name === 'dev', 'Review regression runs in built and packaged Windows hosts');
  test.setTimeout(180_000);
  const profile = await mkdtemp(join(tmpdir(), 'morpho-pm04-review-'));
  const packaged = testInfo.project.name === 'packaged';
  const app = await launchElectron(profile, packaged);
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('status')).toHaveAttribute('data-status', 'ready');
    const selectDialog = async (paths: string[]) => {
      await app.evaluate(({ dialog }, filePaths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths });
      }, paths);
    };

    // Create Project A and Project B
    await selectDialog([profile]);
    await createProject(page, 'ReviewA', true);
    await expect(activeWorkbench(page)).toContainText('ReviewA');
    await page.getByRole('button', { name: '主页', exact: true }).first().click();
    await createProject(page, 'ReviewB', false);
    await expect(activeWorkbench(page)).toContainText('ReviewB');

    const listed = await page.evaluate(() => window.morpho.project({ type: 'list' }));
    if (!listed.ok) throw new Error(listed.error.message);
    const projectA = listed.value.opened!.find(p => p.name === 'ReviewA')!;

    // Switch back to ReviewA
    await page.getByRole('navigation', { name: '应用导航' }).getByRole('button', { name: 'ReviewA', exact: true }).click();
    await expect(activeWorkbench(page)).toContainText('ReviewA');

    // 1. Fixed historical topic card must be strictly read-only while normal head placement remains editable
    await page.getByRole('button', { name: '新建主题卡', exact: true }).click();
    await activeWorkbench(page).getByLabel('主题卡标题', { exact: true }).fill('Topic Head');
    await activeWorkbench(page).getByLabel('主题卡正文', { exact: true }).fill('Current v2 body');
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveCount(0);

    const dbA = new DatabaseSync(join(projectA.path, '.morpho', 'project.sqlite'));
    try {
      const headNode = activeWorkbench(page).locator('[data-testid="canvas-node"][data-node-kind="topic"]').first();
      const objId = (await headNode.getAttribute('data-object-id'))!;
      const headInstId = (await headNode.getAttribute('data-instance-id'))!;
      const firstRev = String(dbA.prepare('SELECT id FROM revisions WHERE object_id=? ORDER BY rowid ASC LIMIT 1').get(objId)!.id);
      const fixedInstId = randomUUID();
      const placed = await page.evaluate(({ projectId, instanceId, objectId, fixedRevisionId }) => window.morpho.project({
        type: 'command', projectId, command: { type: 'batch', actions: [{ type: 'place', instanceId, objectId, fixedRevisionId, geometry: { x: 40, y: 40, width: 240, height: 120, order: 5 } }] }
      }), { projectId: projectA.id, instanceId: fixedInstId, objectId: objId, fixedRevisionId: firstRev });
      expect(placed.ok).toBe(true);

      const fixedNode = activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${fixedInstId}"]`);
      await expect(fixedNode).toContainText('固定版本');
      // Selecting fixed placement must NOT expose an Edit button, and double-clicking must NOT enter edit mode
      await fixedNode.click();
      await expect(activeWorkbench(page).getByTestId('selection-bar')).toBeVisible();
      await expect(activeWorkbench(page).getByTestId('selection-bar').getByRole('button', { name: '编辑', exact: true })).toHaveCount(0);
      await fixedNode.dblclick();
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveCount(0);
      const beforeObj = dbA.prepare('SELECT head_revision_id, row_version FROM objects WHERE id=?').get(objId)!;
      expect(Number(beforeObj.row_version)).toBe(2);

      // Normal head placement remains editable; rapid double-submit commits exactly once (saving lock prevents duplicate edits)
      const headLocator = activeWorkbench(page).locator(`[data-testid="canvas-node"][data-instance-id="${headInstId}"]`);
      await headLocator.dblclick();
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toBeVisible();
      await activeWorkbench(page).getByLabel('主题卡正文', { exact: true }).fill('Edited v3 body');
      const saveBtn = page.getByRole('button', { name: '保存修改', exact: true });
      await saveBtn.evaluate(btn => { (btn as HTMLButtonElement).click(); (btn as HTMLButtonElement).click(); });
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveCount(0);
      expect(Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(objId)!.row_version)).toBe(3);

      // 4.1 Pure asset registration after Undo must NOT clear Redo
      await expect(activeWorkbench(page).getByTestId('canvas-host')).toBeFocused();
      await page.keyboard.press('Control+z');
      await expect(headLocator).toContainText('Current v2 body');
      const samplePng = await sharp({ create: { width: 160, height: 120, channels: 3, background: '#265442' } }).png().toBuffer();
      const pngPath = join(profile, 'pure-asset.png');
      await writeFile(pngPath, samplePng);
      await selectDialog([pngPath]);
      const imported = await page.evaluate(id => window.morpho.importFiles(id), projectA.id);
      expect(imported[0].ok).toBe(true);
      if (!imported[0].ok) throw new Error(imported[0].error);
      const assetId = imported[0].value.asset!.id;
      const assetSha = imported[0].value.asset!.sha256;
      await page.keyboard.press('Control+Shift+z');
      await expect(headLocator).toContainText('Edited v3 body');

      // 4.3 Cache symlink to project.sqlite must be blocked over morpho-asset:// thumb protocol
      expect(await page.evaluate(async u => (await fetch(u)).status, `morpho-asset://thumb/${projectA.id}/${assetId}`)).toBe(200);
      const cacheFile = join(projectA.path, '.morpho', 'cache', `${assetSha}-thumb-1.png`);
      await rm(cacheFile);
      const { symlink } = await import('node:fs/promises');
      await symlink(join(projectA.path, '.morpho', 'project.sqlite'), cacheFile, 'file');
      expect(await page.evaluate(async u => (await fetch(u)).status, `morpho-asset://thumb/${projectA.id}/${assetId}`)).toBe(403);
      await rm(cacheFile);
      expect(await page.evaluate(async u => (await fetch(u)).status, `morpho-asset://thumb/${projectA.id}/${assetId}`)).toBe(200);

      // 3. Edit commit OCC baseline preservation: concurrent external edit must trigger conflict and keep draft
      await headLocator.dblclick();
      await activeWorkbench(page).getByLabel('主题卡正文', { exact: true }).fill('Draft based on stale rowVersion');
      const currentVer = Number(dbA.prepare('SELECT row_version FROM objects WHERE id=?').get(objId)!.row_version);
      const concurrent = await page.evaluate(({ projectId, objectId, rowVersion }) => window.morpho.project({
        type: 'command', projectId, command: { type: 'batch', actions: [{ type: 'edit', objectId, revisionId: crypto.randomUUID(), expectedRowVersion: rowVersion, content: { version: 1, title: 'Topic Head', text: 'Concurrent external v+1' }, assets: [], inputs: [] }] }
      }), { projectId: projectA.id, objectId: objId, rowVersion: currentVer });
      expect(concurrent.ok).toBe(true);
      // Saving user draft must fail with OCC conflict (NOT silently overwrite using newer projection version!)
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(page.getByTestId('project-message')).toContainText('conflict:');
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveValue('Draft based on stale rowVersion');

      // 2. Per-project draft & Ask AI retention across switching + real close failure preserves open project & rescue draft
      await activeWorkbench(page).getByTestId('selection-bar').getByRole('button', { name: '问 AI', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveCount(1);
      await activeWorkbench(page).getByLabel('问 AI 输入', { exact: true }).fill('ReviewA retained AI draft');

      // Switch to ReviewB -> ReviewB must NOT see ReviewA's drafts or refs
      await page.getByRole('navigation', { name: '应用导航' }).getByRole('button', { name: 'ReviewB', exact: true }).click();
      await expect(activeWorkbench(page)).toContainText('ReviewB');
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: /^问 AI \(/ }).click();
      await expect(activeWorkbench(page).getByTestId('ai-refs-empty')).toBeVisible();
      await expect(activeWorkbench(page).getByLabel('问 AI 输入', { exact: true })).toHaveValue('');

      // Switch back to Home, then back to ReviewA -> ReviewA drafts & refs intact!
      await page.getByRole('button', { name: '主页', exact: true }).first().click();
      await page.getByRole('navigation', { name: '应用导航' }).getByRole('button', { name: 'ReviewA', exact: true }).click();
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveValue('Draft based on stale rowVersion');
      await expect(activeWorkbench(page).getByLabel('问 AI 输入', { exact: true })).toHaveValue('ReviewA retained AI draft');
      await expect(activeWorkbench(page).getByTestId('ai-ref-item')).toHaveCount(1);

      // Clicking close with unsaved edit shows explicit confirmation (does not claim saved)
      await page.getByRole('button', { name: '关闭项目', exact: true }).click();
      await expect(page.getByTestId('unsaved-close-confirm')).toBeVisible();

      // Hold a real SQLite read transaction on ReviewA so PRAGMA wal_checkpoint(TRUNCATE) returns busy
      dbA.exec('BEGIN');
      dbA.prepare('SELECT count(*) FROM objects').get();
      await page.getByRole('button', { name: '确认仍关闭', exact: true }).click();
      // Close MUST fail, keep ReviewA open & active, and preserve its unsaved draft for rescue!
      await expect(activeWorkbench(page).getByTestId('save-failure')).toContainText('仍有读取者');
      expect(await page.evaluate(projectId => window.morpho.project({type:'canvas', projectId}), projectA.id))
        .toMatchObject({ok:true,value:{project:{saveError:null}}});
      await expect(activeWorkbench(page)).toContainText('ReviewA');
      await expect(activeWorkbench(page).getByLabel('主题卡正文', { exact: true })).toHaveValue('Draft based on stale rowVersion');

      // Export both unsaved drafts even when the chat draft cannot pass normal save validation.
      const sessionId = await activeWorkbench(page).getByLabel('当前会话').inputValue();
      const aiDraft = 'ReviewA retained AI draft ' + 'x'.repeat(64000);
      await activeWorkbench(page).getByLabel('问 AI 输入', { exact: true }).fill(aiDraft);
      await expect(page.getByRole('alert').filter({ hasText: '64000' })).toBeVisible();
      await selectDialog([profile]);
      await page.getByRole('button', { name: '抢救导出', exact: true }).click();
      await expect(page.getByTestId('project-message')).toContainText('已导出可抢救数据：');
      const rescueDir = (await page.getByTestId('project-message').textContent())!.replace('已导出可抢救数据：', '');
      const uncommitted = JSON.parse(await readFile(join(rescueDir, 'uncommitted.json'), 'utf8'));
      expect(uncommitted.draft.text).toBe('Draft based on stale rowVersion');
      expect(uncommitted.chatDraft).toEqual({ sessionId, draft: {
        text: aiDraft,
        refs: [expect.objectContaining({ objectId: objId, instanceId: headInstId, kind: 'topic', revisionId: expect.any(String) })]
      } });
      await activeWorkbench(page).getByLabel('问 AI 输入', { exact: true }).fill('ReviewA retained AI draft');

      // Release SQLite reader transaction -> real close now succeeds and removes ReviewA from opened
      dbA.exec('COMMIT');
      await activeWorkbench(page).getByRole('button', { name: '关闭提示', exact: true }).click();
      await expect(activeWorkbench(page).getByTestId('save-failure')).toHaveCount(0);
      await page.getByRole('button', { name: '关闭项目', exact: true }).click();
      await expect(page.getByTestId('unsaved-close-confirm')).toBeVisible();
      await page.getByRole('button', { name: '确认仍关闭', exact: true }).click();
      await expect(activeWorkbench(page)).toContainText('ReviewB');
      const afterClose = await page.evaluate(() => window.morpho.project({ type: 'list' }));
      if (!afterClose.ok) throw new Error(afterClose.error.message);
      expect(afterClose.value.opened!.map(p => p.name)).toEqual(['ReviewB']);
    } finally { dbA.close(); }
  } finally {
    await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});
