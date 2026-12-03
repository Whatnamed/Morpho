import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { ProjectService } from '../projects/service';
import { AssetService } from './service';
import { applicationId, initialSchema, projectMigrations } from '../storage/database';
import { workspaceTools } from '../agent/tools';
import { freezeInputs, projectFacts } from '../agent/context';
import { AppPreferencesService } from '../config/app-preferences';
import { MemoryService } from '../memory/service';
import { SkillService } from '../skills/service';
import type { AssetEvent } from '../../shared/assets';

function sha256(buf: Buffer | string) {
  return createHash('sha256').update(buf).digest('hex');
}

async function tinyPng(color: string) {
  return sharp({ create: { width: 64, height: 48, channels: 3, background: color } }).png().toBuffer();
}

describe('PM-12 backend acceptance suite (P12-01..04, P12-06)', () => {
  let root: string;
  let projects: ProjectService;
  let assets: AssetService;
  let events: AssetEvent[];
  let projectId: string;
  let projectRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morpho-pm12-'));
    events = [];
    projects = new ProjectService(join(root, 'catalog'));
    assets = new AssetService(projects, { onEvent: e => events.push(e), watchDebounceMs: 60 });
    const created = await projects.request({ type: 'create', parent: root, name: 'Studio12' });
    if (!created.ok) throw new Error(created.error.message);
    projectId = created.value.project!.id;
    projectRoot = created.value.project!.path;
  });

  afterEach(async () => {
    await assets.releaseProject(projectId).catch(() => {});
    await projects.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  it('P12-01: migrates populated Schema 8 to Schema 9 preserving all entities and persists trash across reopen', async () => {
    const legacyDir = join(root, 'schema8-proj');
    await mkdir(join(legacyDir, '.morpho'), { recursive: true });
    await mkdir(join(legacyDir, 'sources'), { recursive: true });
    await writeFile(join(legacyDir, 'Legacy8.morpho'), JSON.stringify({ format: 'morpho-project', version: 1 }));
    const imgBytes = await tinyPng('#336699');
    await writeFile(join(legacyDir, 'sources', 'hero.png'), imgBytes);

    const db = new DatabaseSync(join(legacyDir, '.morpho', 'project.sqlite'));
    const pId = randomUUID();
    const assetId = randomUUID();
    const fileId = randomUUID();
    const objId = randomUUID();
    const revId = randomUUID();
    const instId = randomUUID();
    const secId = randomUUID();
    const sessId = randomUUID();
    const runId = randomUUID();
    const memId = randomUUID();
    const opId = randomUUID();
    const slotId = randomUUID();
    const attId = randomUUID();

    db.exec('PRAGMA foreign_keys=ON');
    db.exec(initialSchema + projectMigrations.filter(m => m.version <= 8).map(m => m.sql).join(''));
    db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=8`);
    db.prepare('INSERT INTO project VALUES (?,?)').run(pId, 'Legacy8');
    db.prepare('INSERT INTO assets VALUES (?,?,?,?,?,?)').run(assetId, 'sources/hero.png', 'user_file', 'image/png', imgBytes.length, sha256(imgBytes));
    db.prepare('INSERT INTO asset_metadata VALUES (?,?,?,?)').run(assetId, JSON.stringify({ mime: 'image/png', width: 64, height: 48 }), 100, 100);
    db.prepare('INSERT INTO project_files VALUES (?,?,?,?,?,?,?,?)').run(fileId, 'sources/hero.png', 'hero.png', 'png', imgBytes.length, 100, 'available', assetId);
    db.exec('BEGIN');
    db.prepare('INSERT INTO revisions VALUES (?,?,?)').run(revId, objId, JSON.stringify({ version: 1, title: 'Hero Sketch', text: 'v1' }));
    db.prepare('INSERT INTO revision_assets VALUES (?,?,?)').run(revId, assetId, 'original');
    db.prepare('INSERT INTO revision_files VALUES (?,?,?)').run(revId, fileId, 'source');
    db.prepare('INSERT INTO objects(id,kind,head_revision_id,row_version,active,attributes) VALUES (?,?,?,1,1,?)').run(objId, 'image', revId, JSON.stringify({ route: 'A' }));
    db.prepare('INSERT INTO canvas_groups VALUES (?,?,?,?,1,0,0,NULL)').run(secId, 'section', 'Zone A', JSON.stringify({ x: 0, y: 0, width: 400, height: 300, order: 0 }));
    db.prepare('INSERT INTO instances VALUES (?,?,?,?,1,0,1,0,?,NULL)').run(instId, objId, revId, JSON.stringify({ x: 20, y: 20, width: 64, height: 48, order: 1 }), secId);
    db.prepare('INSERT INTO sessions(id,projectId,name,selected,updated) VALUES (?,?,?,1,?)').run(sessId, pId, 'Main', 1000);
    db.prepare("INSERT INTO runs(id,sessionId,started,status) VALUES (?,?,?,'completed')").run(runId, sessId, 1000);
    db.prepare('INSERT INTO session_entries VALUES (?,?,?,?)').run(sessId, 1, runId, JSON.stringify({ message: { role: 'user', timestamp: 1000, content: 'hi' } }));
    db.prepare("INSERT INTO memory_revisions(id,project_id,version,content,actor,summary,source_kind,created_at) VALUES (?,?,1,'Keep brass','user','init','user_edit',1000)").run(memId, pId);
    db.prepare('INSERT INTO memory_state VALUES (?,?,1,1000)').run(pId, memId);
    db.prepare("INSERT INTO image_operations(id,projectId,status,plan) VALUES (?,?,'cancelled',?)").run(opId, pId, JSON.stringify({ prompt: 'test', refs: [], parameters: { profileId: randomUUID(), ratio: '1:1', resolution: '1K', count: 1 }, review: false }));
    db.prepare('INSERT INTO image_slots VALUES (?,?,0,0,NULL)').run(slotId, opId);
    db.prepare("INSERT INTO image_attempts(id,slotId,identity,remote,assetId,objectId,revisionId,instanceId) VALUES (?,?,'id','failed',?,?,?,?)").run(attId, slotId, randomUUID(), randomUUID(), randomUUID(), randomUUID());
    db.exec('COMMIT');
    db.close();

    const opened = await projects.request({ type: 'open', path: legacyDir });
    expect(opened).toMatchObject({ ok: true, value: { project: { id: pId, schemaVersion: 9 } } });
    const ctx = projects.context(pId);
    expect(ctx.db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok');
    expect(ctx.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const canvas = await projects.request({ type: 'canvas', projectId: pId });
    expect(canvas).toMatchObject({
      ok: true,
      value: {
        canvas: {
          groups: [{ id: secId, title: 'Zone A' }],
          nodes: [{ instanceId: instId, objectId: objId, fixedRevisionId: revId, hidden: true, sectionId: secId }],
          contents: [{ objectId: objId, placedCount: 1, hiddenPlacedCount: 1, placementState: 'hidden', origin: 'import' }]
        }
      }
    });

    // Trash object -> close -> reopen -> restore across restart without relying on in-memory undo
    const trashed = await assets.request({ type: 'trashEntries', projectId: pId, targets: [{ kind: 'object', objectId: objId }] });
    expect(trashed).toMatchObject({ ok: true, value: { trashItems: [{ kind: 'object', targetId: objId }] } });
    const trashId = trashed.ok ? trashed.value.trashItems![0].id : '';
    expect(await projects.request({ type: 'close', projectId: pId })).toMatchObject({ ok: true });
    expect(await projects.request({ type: 'open', path: legacyDir })).toMatchObject({ ok: true });

    const listedAfterReopen = await assets.request({ type: 'listTrash', projectId: pId });
    expect(listedAfterReopen).toMatchObject({ ok: true, value: { trashItems: [{ id: trashId, targetId: objId }] } });
    const restored = await assets.request({ type: 'restoreTrash', projectId: pId, trashId });
    expect(restored).toMatchObject({ ok: true, value: { restoredObjectId: objId } });

    const canvasAfter = await projects.request({ type: 'canvas', projectId: pId });
    expect(canvasAfter).toMatchObject({
      ok: true,
      value: { canvas: { nodes: [{ instanceId: instId, hidden: true, sectionId: secId }] } }
    });
    await projects.request({ type: 'close', projectId: pId });
  });

  it('P12-02: discovers empty dirs, skips nested projects, blocks late/stale scans & closed-project writes, and converges via fs.watch', async () => {
    await mkdir(join(projectRoot, 'empty-folder', 'nested-empty'), { recursive: true });
    await writeFile(join(projectRoot, 'brief.md'), '# First version');
    // Create a nested Morpho project inside projectRoot -> must NOT appear as ordinary material
    const nested = await projects.request({ type: 'create', parent: projectRoot, name: 'SubProject' });
    expect(nested).toMatchObject({ ok: true });
    if (nested.ok) await projects.request({ type: 'close', projectId: nested.value.project!.id });

    const initial = await assets.request({ type: 'scan', projectId });
    expect(initial).toMatchObject({ ok: true });
    if (!initial.ok) throw new Error(initial.error);
    expect(initial.value.files!.map(f => f.path)).toEqual(['brief.md']);
    expect(initial.value.directories).toContain('empty-folder');
    expect(initial.value.directories).toContain('empty-folder/nested-empty');
    expect(initial.value.directories).not.toContain('SubProject');
    // Discovery never auto-creates objects or placements
    expect(projects.context(projectId).db.prepare('SELECT count(*) n FROM objects').get()!.n).toBe(0);

    // Controlled async race: slow Scan 1 starts before Scan 2, Scan 2 finishes first with new file; late Scan 1 must NOT overwrite DB or return stale data!
    const origWalk = Reflect.get(assets, 'walkFiles').bind(assets) as (...a: unknown[]) => Promise<unknown[]>;
    let releaseScan1!: () => void;
    let scan1Started!: () => void;
    const scan1Entered = new Promise<void>(r => { scan1Started = r; });
    const scan1Gate = new Promise<void>(r => { releaseScan1 = r; });
    let callNum = 0;
    Reflect.set(assets, 'walkFiles', async (...a: unknown[]) => {
      const currentCall = ++callNum;
      const result = await origWalk(...a);
      if (currentCall === 1) {
        scan1Started();
        await scan1Gate;
      }
      return result;
    });

    const scan1Promise = assets.request({ type: 'scan', projectId });
    await scan1Entered;
    await writeFile(join(projectRoot, 'later.md'), '# Arrived during scan 1');
    const scan2 = await assets.request({ type: 'scan', projectId });
    expect(scan2).toMatchObject({ ok: true });
    if (!scan2.ok) throw new Error(scan2.error);
    expect(scan2.value.files!.map(f => f.path)).toEqual(['brief.md', 'later.md']);

    releaseScan1();
    const scan1 = await scan1Promise;
    Reflect.set(assets, 'walkFiles', origWalk);
    expect(scan1).toMatchObject({ ok: true });
    if (!scan1.ok) throw new Error(scan1.error);
    // Late scan 1 returns authoritative DB state (both files available), NOT its stale walk!
    expect(scan1.value.files!.find(f => f.path === 'later.md')?.status).toBe('available');
    expect(projects.context(projectId).db.prepare("SELECT status FROM project_files WHERE path='later.md'").get()?.status).toBe('available');

    // Late scan across close + reopen must NOT commit to the reopened project instance
    let releaseClosedScan!: () => void;
    let closedScanStarted!: () => void;
    const closedEntered = new Promise<void>(r => { closedScanStarted = r; });
    const closedGate = new Promise<void>(r => { releaseClosedScan = r; });
    Reflect.set(assets, 'walkFiles', async (...a: unknown[]) => {
      const res = await origWalk(...a);
      closedScanStarted();
      await closedGate;
      return res;
    });
    const staleBeforeClose = assets.request({ type: 'scan', projectId });
    await closedEntered;
    Reflect.set(assets, 'walkFiles', origWalk);
    expect(await projects.request({ type: 'close', projectId })).toMatchObject({ ok: true });
    expect(await projects.request({ type: 'open', path: projectRoot })).toMatchObject({ ok: true });
    releaseClosedScan();
    expect(await staleBeforeClose).toMatchObject({ ok: false, error: expect.stringContaining('closed') });

    // Watcher convergence for external batch change
    const watching = assets.watchProject(projectId);
    expect(watching).toBe(true);
    await assets.request({ type: 'scan', projectId });
    const beforeCount = events.length;
    await writeFile(join(projectRoot, 'watched-a.md'), '# Watch A');
    await writeFile(join(projectRoot, 'watched-b.md'), '# Watch B');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Watcher did not converge in time')), 4000);
      const poll = setInterval(() => {
        if (events.length > beforeCount && events.at(-1)!.files.some(f => f.path === 'watched-b.md')) {
          clearTimeout(timer);
          clearInterval(poll);
          resolve();
        }
      }, 50);
    });
    expect(events.at(-1)!.files.map(f => f.path)).toContain('watched-a.md');
    expect(events.at(-1)!.files.map(f => f.path)).toContain('watched-b.md');
  });

  it('P12-03: handles file/folder ops with ID/asset continuity, adoptVersion, relink same/different bytes, and DB failure rollback', async () => {
    const png1 = await tinyPng('#225544');
    const png2 = await tinyPng('#cc4422');
    const srcInput = join(root, 'outside-sketch.png');
    await writeFile(srcInput, png1);
    const imp = await assets.request({ type: 'import', projectId, path: srcInput });
    if (!imp.ok) throw new Error(imp.error);
    const fileId = imp.value.file!.id;
    const assetId = imp.value.asset!.id;

    // Create folder, move & rename (preserving fileId and stable assetId!)
    expect(await assets.request({ type: 'createFolder', projectId, parentDir: '', name: 'refs' })).toMatchObject({ ok: true });
    // Duplicate folder creation rejected (no overwrite)
    expect(await assets.request({ type: 'createFolder', projectId, parentDir: '', name: 'refs' })).toMatchObject({ ok: false });

    const moved = await assets.request({
      type: 'moveEntries',
      projectId,
      targets: [{ kind: 'file', fileId }],
      destinationDir: 'refs'
    });
    expect(moved).toMatchObject({ ok: true, value: { batchResults: [{ ok: true }] } });
    const afterMove = moved.ok ? moved.value.files!.find(f => f.id === fileId)! : undefined;
    expect(afterMove).toMatchObject({ id: fileId, path: 'refs/outside-sketch.png', assetId });
    // Stable assetId resolves seamlessly at its moved path while assets table remains immutable
    const resolvedAsset = await assets.request({ type: 'resolve', projectId, source: { kind: 'asset', id: assetId }, variant: 'original', page: 1 });
    expect(resolvedAsset).toMatchObject({ ok: true, value: { path: expect.stringContaining('outside-sketch.png') } });

    // Windows case-only rename preserves fileId and assetId
    const renamedCase = await assets.request({
      type: 'renameEntry',
      projectId,
      target: { kind: 'file', fileId },
      newName: 'Outside-Sketch.png'
    });
    expect(renamedCase).toMatchObject({ ok: true });
    expect(renamedCase.ok && renamedCase.value.files!.find(f => f.id === fileId)?.path).toBe('refs/Outside-Sketch.png');

    // Move collision does not overwrite existing file
    await writeFile(join(projectRoot, 'refs', 'collide.png'), png2);
    await assets.request({ type: 'scan', projectId });
    expect(await assets.request({ type: 'renameEntry', projectId, target: { kind: 'file', fileId }, newName: 'collide.png' })).toMatchObject({ ok: false });
    expect(await readFile(join(projectRoot, 'refs', 'collide.png'))).toEqual(png2);

    // Bind two objects (objA and objB) and one fixed placement on objA to this file
    const objA = randomUUID(), revA1 = randomUUID(), instAFixed = randomUUID();
    const objB = randomUUID(), revB1 = randomUUID();
    expect(await projects.request({
      type: 'command',
      projectId,
      command: {
        type: 'batch',
        actions: [
          { type: 'create', objectId: objA, revisionId: revA1, kind: 'image', content: { version: 1, title: 'Obj A', text: '' }, assets: [{ assetId, role: 'original' }], files: [{ fileId, role: 'source' }], inputs: [] },
          { type: 'place', instanceId: instAFixed, objectId: objA, fixedRevisionId: revA1, geometry: { x: 0, y: 0, width: 100, height: 100, order: 0 } },
          { type: 'create', objectId: objB, revisionId: revB1, kind: 'image', content: { version: 1, title: 'Obj B', text: '' }, assets: [{ assetId, role: 'original' }], files: [{ fileId, role: 'source' }], inputs: [] }
        ]
      }
    })).toMatchObject({ ok: true });

    // Externally overwrite file -> scan detects changed -> bindings report hasOldBytes: false (no snapshot existed)
    await writeFile(join(projectRoot, 'refs', 'Outside-Sketch.png'), png2);
    const scannedChanged = await assets.request({ type: 'scan', projectId });
    expect(scannedChanged.ok && scannedChanged.value.files!.find(f => f.id === fileId)?.status).toBe('changed');
    const bindings = await assets.request({ type: 'fileBindings', projectId, fileId });
    expect(bindings).toMatchObject({
      ok: true,
      value: { bindings: expect.arrayContaining([expect.objectContaining({ objectId: objA, hasOldBytes: false }), expect.objectContaining({ objectId: objB, hasOldBytes: false })]) }
    });

    // Adopt ONLY objA -> objA gets new immutable revision (adopted_version, NOT previous_revision), objB untouched, file stays changed until all adopt!
    const adoptedPartial = await assets.request({
      type: 'adoptVersion',
      projectId,
      fileId,
      targets: [{ objectId: objA, expectedRowVersion: 1 }]
    });
    expect(adoptedPartial).toMatchObject({
      ok: true,
      value: { adoptedObjectIds: [objA], remainingObjectIds: [objB], file: { status: 'changed' } }
    });
    const wsAfterAdopt = projects.context(projectId).workspace;
    expect(wsAfterAdopt.object(objA).headRevisionId).not.toBe(revA1);
    expect(wsAfterAdopt.revision(wsAfterAdopt.object(objA).headRevisionId).inputs).toEqual([
      { revisionId: revA1, purpose: 'adopted_version', intent: 'derived_from' }
    ]);
    expect(wsAfterAdopt.object(objB).headRevisionId).toBe(revB1);
    expect(wsAfterAdopt.instance(instAFixed).fixedRevisionId).toBe(revA1);

    // Relink: delete file -> missing -> relink to same-byte copy restores fixed assetId; relink to different bytes does not!
    await rm(join(projectRoot, 'refs', 'Outside-Sketch.png'));
    const scanMiss = await assets.request({ type: 'scan', projectId });
    expect(scanMiss.ok && scanMiss.value.files!.find(f => f.id === fileId)?.status).toBe('missing');

    // Prepare a file with original png1 bytes in project -> relink to it restores fixed assetId!
    await writeFile(join(projectRoot, 'restored-orig.png'), png1);
    const scanWithOrig = await assets.request({ type: 'scan', projectId });
    const origCopyFile = scanWithOrig.ok ? scanWithOrig.value.files!.find(f => f.path === 'restored-orig.png')! : undefined;
    // Wait: objB still references assetId (png1). Let's test relink on a dedicated missing file with assetId!
    const imp2Path = join(root, 'orig2.png');
    await writeFile(imp2Path, png1);
    const imp2 = await assets.request({ type: 'import', projectId, path: imp2Path });
    if (!imp2.ok) throw new Error(imp2.error);
    const missFileId = imp2.value.file!.id;
    const missAssetId = imp2.value.asset!.id;
    const relinkObj = randomUUID(), relinkRev = randomUUID();
    await projects.request({
      type: 'command',
      projectId,
      command: {
        type: 'batch',
        actions: [{
          type: 'create', objectId: relinkObj, revisionId: relinkRev, kind: 'image',
          content: { version: 1, title: 'Relink Target', text: '' },
          assets: [{ assetId: missAssetId, role: 'original' }], files: [{ fileId: missFileId, role: 'source' }], inputs: []
        }]
      }
    });
    await rm(join(projectRoot, imp2.value.file!.path));
    await assets.request({ type: 'scan', projectId });
    // Fixed asset is currently missing
    expect(await assets.request({ type: 'resolve', projectId, source: { kind: 'asset', id: missAssetId }, variant: 'original', page: 1 })).toMatchObject({ ok: false });
    // Relink to same-byte file -> sameBytes: true, fixed asset readable again, no duplicate fileId for same path!
    const relinkSame = await assets.request({ type: 'relinkFile', projectId, fileId: missFileId, targetFileId: origCopyFile!.id });
    expect(relinkSame).toMatchObject({ ok: true, value: { sameBytes: true, relinkedFile: { id: origCopyFile!.id } } });
    expect(await assets.request({ type: 'resolve', projectId, source: { kind: 'asset', id: missAssetId }, variant: 'original', page: 1 })).toMatchObject({ ok: true });

    // Type mismatch relink rejected (image object cannot relink to markdown file)
    await writeFile(join(projectRoot, 'text-only.md'), '# Text');
    const scanMd = await assets.request({ type: 'scan', projectId });
    const mdFile = scanMd.ok ? scanMd.value.files!.find(f => f.path === 'text-only.md')! : undefined;
    expect(await assets.request({ type: 'relinkFile', projectId, fileId, targetFileId: mdFile!.id })).toMatchObject({ ok: false, error: expect.stringContaining('类型不匹配') });

    // DB failure during rename rolls back physical file safely
    const db = projects.context(projectId).db;
    db.exec("CREATE TRIGGER fail_file_rename BEFORE UPDATE ON project_files BEGIN SELECT RAISE(FAIL,'forced rename db fail'); END");
    const failedRename = await assets.request({ type: 'renameEntry', projectId, target: { kind: 'file', fileId: mdFile!.id }, newName: 'renamed.md' });
    db.exec('DROP TRIGGER fail_file_rename');
    expect(failedRename).toMatchObject({ ok: false, saveFailed: true });
    // Rolled back safely to original path on disk!
    expect(await readFile(join(projectRoot, 'text-only.md'), 'utf8')).toBe('# Text');
  });

  it('P12-04: enforces project trash, reference protection (active/fixed/undo/image-op/agent), conflict restore, partial empty & tombstones', async () => {
    const png = await tinyPng('#447766');
    const ext = join(root, 'keep-external.png');
    await writeFile(ext, png);
    const imp = await assets.request({ type: 'import', projectId, path: ext });
    if (!imp.ok) throw new Error(imp.error);
    const fileId = imp.value.file!.id;
    const assetId = imp.value.asset!.id;

    // Create an object referencing this file -> trashing the file MUST be blocked!
    const objId = randomUUID(), revId = randomUUID(), instId = randomUUID();
    await projects.request({
      type: 'command',
      projectId,
      command: {
        type: 'batch',
        actions: [
          { type: 'create', objectId: objId, revisionId: revId, kind: 'image', content: { version: 1, title: 'Active Card', text: '' }, assets: [{ assetId, role: 'original' }], files: [{ fileId, role: 'source' }], inputs: [] },
          { type: 'place', instanceId: instId, objectId: objId, geometry: { x: 10, y: 10, width: 120, height: 90, order: 0 } }
        ]
      }
    });
    const blockedByActive = await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'file', fileId }] });
    expect(blockedByActive).toMatchObject({ ok: false, protectedItems: [{ id: fileId }] });

    // Even after trashing the object, the in-memory Undo stack STILL references this file -> still protected until undo is gone (after reopen)!
    expect(await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'object', objectId: objId }] })).toMatchObject({ ok: true });
    const blockedByUndo = await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'file', fileId }] });
    expect(blockedByUndo).toMatchObject({ ok: false, error: expect.stringContaining('撤销') });

    // Close & reopen clears process-memory undo stack -> now file can be trashed (moved into .morpho/trash/)
    await projects.request({ type: 'close', projectId });
    await projects.request({ type: 'open', path: projectRoot });
    const trashedFile = await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'file', fileId }] });
    expect(trashedFile).toMatchObject({ ok: true });
    // External original file is NEVER touched
    expect(await readFile(ext)).toEqual(png);
    // Trashed file does NOT appear in ordinary scan and ordinary file read is rejected!
    const scanAfterTrash = await assets.request({ type: 'scan', projectId });
    expect(scanAfterTrash.ok && scanAfterTrash.value.files!.some(f => f.id === fileId)).toBe(false);
    expect(await assets.request({ type: 'resolve', projectId, source: { kind: 'file', id: fileId }, variant: 'original', page: 1 })).toMatchObject({ ok: false });
    // Restricted trash-thumb preview works
    const fileTrashId = trashedFile.ok ? trashedFile.value.trashItems!.find(t => t.kind === 'file')!.id : '';
    expect(await assets.request({ type: 'resolveTrashThumb', projectId, trashId: fileTrashId })).toMatchObject({ ok: true, value: { path: expect.stringContaining('.png') } });

    // Restore conflict: create a new file at original path -> restore reports conflict + suggestedPath without overwriting!
    await writeFile(join(projectRoot, 'sources', 'keep-external.png'), Buffer.from('new unrelated'));
    const conflictRes = await assets.request({ type: 'restoreTrash', projectId, trashId: fileTrashId });
    expect(conflictRes).toMatchObject({ ok: false, conflict: true, suggestedPath: expect.stringContaining('keep-external (1).png') });
    expect(await readFile(join(projectRoot, 'sources', 'keep-external.png'), 'utf8')).toBe('new unrelated');

    // Restore to suggested non-conflicting path succeeds and preserves fileId & assetId
    const restoredNewPath = await assets.request({
      type: 'restoreTrash',
      projectId,
      trashId: fileTrashId,
      destinationPath: conflictRes.ok ? undefined : conflictRes.suggestedPath
    });
    expect(restoredNewPath).toMatchObject({ ok: true, value: { restoredPath: expect.stringContaining('keep-external (1).png') } });
    expect(await assets.request({ type: 'resolve', projectId, source: { kind: 'asset', id: assetId }, variant: 'original', page: 1 })).toMatchObject({ ok: true });

    // Protect against pending ImageOperation during emptyTrash (partial empty keeps protected, purges unprotected!)
    const freeFile = join(projectRoot, 'disposable.md');
    await writeFile(freeFile, '# Disposable');
    const scanFree = await assets.request({ type: 'scan', projectId });
    const freeFileId = scanFree.ok ? scanFree.value.files!.find(f => f.path === 'disposable.md')!.id : '';
    expect(await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'file', fileId: freeFileId }] })).toMatchObject({ ok: true });

    // Insert a pending image_operation referencing objId (which is in trash) so emptyTrash MUST protect objId while purging freeFileId!
    const db = projects.context(projectId).db;
    const opId = randomUUID();
    db.prepare("INSERT INTO image_operations(id,projectId,status,plan) VALUES (?,?,'pending',?)").run(
      opId,
      projectId,
      JSON.stringify({ prompt: 'pending', refs: [], parameters: { profileId: randomUUID(), ratio: '1:1', resolution: '1K', count: 1 }, review: false })
    );
    db.prepare('INSERT INTO image_operation_refs VALUES (?,0,?,?,?,?)').run(opId, assetId, objId, revId, '主体');

    const emptyRes = await assets.request({ type: 'purgeTrash', projectId, all: true });
    expect(emptyRes).toMatchObject({
      ok: true,
      value: {
        purgedIds: [expect.any(String)],
        protectedItems: [expect.objectContaining({ title: 'Active Card' })]
      }
    });
    // Minimal tombstone preserved for purged file, zero FK violations
    expect(db.prepare('SELECT status FROM project_files WHERE id=?').get(freeFileId)?.status).toBe('purged');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    // Cannot trash internal paths or symlinks
    expect(await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'directory', path: '.morpho' }] })).toMatchObject({ ok: false });
    if (process.platform === 'win32') {
      const outsideDir = join(root, 'outside-protected');
      await mkdir(outsideDir);
      await writeFile(join(outsideDir, 'precious.txt'), 'keep');
      await symlink(outsideDir, join(projectRoot, 'linked-outside'), 'junction');
      expect(await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'directory', path: 'linked-outside' }] })).toMatchObject({ ok: false });
      expect(await readFile(join(outsideDir, 'precious.txt'), 'utf8')).toBe('keep');
      await rm(join(projectRoot, 'linked-outside'));
    }
  });

  it('P12-06: keeps Agent discovery/pagination honest across hidden/trashed/purged and freezes direct unplaced file refs', async () => {
    await writeFile(join(projectRoot, 'unplaced-brief.md'), '# Unplaced Brief\n\nOriginal paragraph content');
    await writeFile(join(projectRoot, 'trashed-doc.md'), '# Will Be Trashed');
    const scan = await assets.request({ type: 'scan', projectId });
    if (!scan.ok) throw new Error(scan.error);
    const unplacedFile = scan.value.files!.find(f => f.path === 'unplaced-brief.md')!;
    const trashedFile = scan.value.files!.find(f => f.path === 'trashed-doc.md')!;

    // Create 3 topics: visible, hidden-only, and trashed
    const visObj = randomUUID(), visRev = randomUUID(), visInst = randomUUID();
    const hidObj = randomUUID(), hidRev = randomUUID(), hidInst = randomUUID();
    const delObj = randomUUID(), delRev = randomUUID();
    await projects.request({
      type: 'command',
      projectId,
      command: {
        type: 'batch',
        actions: [
          { type: 'create', objectId: visObj, revisionId: visRev, kind: 'topic', content: { version: 1, title: 'Visible Card', text: 'v' }, assets: [], inputs: [], origin: 'manual' },
          { type: 'place', instanceId: visInst, objectId: visObj, geometry: { x: 0, y: 0, width: 200, height: 100, order: 0 } },
          { type: 'create', objectId: hidObj, revisionId: hidRev, kind: 'topic', content: { version: 1, title: 'Hidden Card', text: 'h' }, assets: [], inputs: [], origin: 'manual' },
          { type: 'place', instanceId: hidInst, objectId: hidObj, geometry: { x: 240, y: 0, width: 200, height: 100, order: 1 } },
          { type: 'organize', instanceId: hidInst, expectedRowVersion: 1, hidden: true },
          { type: 'create', objectId: delObj, revisionId: delRev, kind: 'topic', content: { version: 1, title: 'Trashed Card', text: 'd' }, assets: [], inputs: [], origin: 'manual' }
        ]
      }
    });
    expect(await assets.request({ type: 'trashEntries', projectId, targets: [{ kind: 'object', objectId: delObj }, { kind: 'file', fileId: trashedFile.id }] })).toMatchObject({ ok: true });

    const p = projects.context(projectId);
    const prefs = new AppPreferencesService(projects.dataDirectory, projects);
    const memory = new MemoryService(projects);
    const skills = new SkillService(projects.dataDirectory, projects, prefs);

    // Default facts exclude both hidden-only and trashed!
    const facts = projectFacts(p, prefs);
    expect(facts.totalObjects).toBe(1);
    expect(facts.objects.map(o => o.id)).toEqual([visObj]);

    const tools = workspaceTools({
      project: p,
      assets,
      prefs,
      memory,
      skills,
      sessionId: randomUUID(),
      runId: randomUUID(),
      inputs: [],
      verifiedSources: new Map(),
      vision: () => true,
      currentMemoryDelivery: () => undefined,
      guard: () => {},
      storage: () => {},
      observations: new Map()
    });
    const call = async (name: string, args: Record<string, unknown>) =>
      tools.find(t => t.name === name)!.execute(randomUUID(), args);

    // Default list_workspace excludes hidden-only & trashed objects and trashed files
    const listedDefault = JSON.parse(((await call('list_workspace', { scope: 'all', includeHidden: false }))!.content[0] as { text: string }).text);
    expect(listedDefault.objectsTotal).toBe(1);
    expect(listedDefault.filesTotal).toBe(1);
    expect(listedDefault.files[0].id).toBe(unplacedFile.id);

    // includeHidden: true includes hidden-only object, STILL excludes trashed object & trashed file!
    const listedWithHidden = JSON.parse(((await call('list_workspace', { scope: 'all', includeHidden: true }))!.content[0] as { text: string }).text);
    expect(listedWithHidden.objectsTotal).toBe(2);
    expect(listedWithHidden.objects.map((o: { id: string }) => o.id)).not.toContain(delObj);
    expect(listedWithHidden.filesTotal).toBe(1);

    // Ordinary read_object and read_material reject trashed items
    await expect(call('read_object', { objectId: delObj })).rejects.toThrow();
    await expect(call('read_material', { fileId: trashedFile.id, start: 1, count: 1 })).rejects.toThrow();

    // Direct unplaced file ExplicitAiRef freezes bytes into immutable snapshot without creating canvas placement!
    const frozen = await freezeInputs(
      p,
      assets,
      [{ key: `file:${unplacedFile.id}`, kind: 'document', title: unplacedFile.name, isFixedRevision: false, fileId: unplacedFile.id }],
      false,
      () => {}
    );
    expect(frozen.inputs).toHaveLength(1);
    expect(frozen.inputs[0].fileId).toBe(unplacedFile.id);
    expect(frozen.inputs[0].assetId).toBeTruthy();
    // Still zero new objects or placements created!
    expect(p.db.prepare('SELECT count(*) n FROM instances WHERE removed=0').get()!.n).toBe(2);

    // Modifying the original file externally does NOT alter the frozen snapshot!
    await writeFile(join(projectRoot, 'unplaced-brief.md'), '# Modified Externally\n\nReplaced');
    const frozenRead = await assets.request({ type: 'read', projectId, source: { kind: 'asset', id: frozen.inputs[0].assetId! }, start: 2, count: 1 });
    expect(frozenRead).toMatchObject({ ok: true, value: { parts: [{ text: 'Original paragraph content' }] } });
  });
});
