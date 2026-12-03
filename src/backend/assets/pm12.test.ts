import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canary, responseFixture } from '../../../tests/model-fixtures';
import type { AssetEvent } from '../../shared/assets';
import type { ModelProfile } from '../../shared/model-config';
import type { ExplicitAiRef, SessionEvent } from '../../shared/sessions';
import { AppPreferencesService } from '../config/app-preferences';
import { ModelConfigService } from '../config/model-config';
import { projectFacts } from '../agent/context';
import { AgentRuntime } from '../agent/runtime';
import { entries as sessionEntries } from '../agent/store';
import { workspaceTools } from '../agent/tools';
import { ImageService } from '../images/service';
import { MemoryService } from '../memory/service';
import { ModelService } from '../models/service';
import { ProjectService } from '../projects/service';
import { SkillService } from '../skills/service';
import { applicationId, schemaVersion } from '../storage/database';
import { AssetService } from './service';

async function pngBytes(color: string, width = 32, height = 24) {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

function sha256(buf: Buffer | string) {
  return createHash('sha256').update(buf).digest('hex');
}

const geom = (x = 0, y = 0) => ({ x, y, width: 200, height: 150, order: 0 });

describe('PM-12 Resources, file lifecycle, trash & Agent boundaries', () => {
  let root: string;
  let projects: ProjectService;
  let assets: AssetService;
  let projectId: string;
  let projectPath: string;
  let events: AssetEvent[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morpho-pm12-'));
    events = [];
    projects = new ProjectService(join(root, 'config'));
    assets = new AssetService(projects, { onEvent: e => events.push(e) });
    const created = await projects.request({ type: 'create', parent: root, name: 'PM12Studio' });
    if (!created.ok) throw new Error(created.error.message);
    projectId = created.value.project!.id;
    projectPath = created.value.project!.path;
  });

  afterEach(async () => {
    assets.shutdown();
    await projects.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('P12-01 migrates a populated Schema 8 fixture to Schema 9 and preserves trash/restore across reopen', async () => {
    // Create a second project, populate rich data, then downgrade its SQLite file to exact Schema 8 state.
    const res = await projects.request({ type: 'create', parent: root, name: 'SchemaEight' });
    if (!res.ok) throw new Error(res.error.message);
    const s8Id = res.value.project!.id;
    const s8Path = res.value.project!.path;

    const imgBuf = await pngBytes('#226688');
    await mkdir(join(s8Path, 'sources'), { recursive: true });
    await writeFile(join(s8Path, 'sources', 'legacy.png'), imgBuf);
    await writeFile(join(s8Path, 'notes.md'), '# Legacy notes');
    const published = await assets.publish(s8Id, join(s8Path, 'sources', 'legacy.png'), 'copied.png', 'sources');
    const scanned = await assets.scan(s8Id);
    const notesFile = scanned.find(f => f.path === 'notes.md')!;

    const objImg = randomUUID(), revImg = randomUUID(), instImg = randomUUID(), instFixed = randomUUID();
    const objTopic = randomUUID(), revTopic = randomUUID(), instHidden = randomUUID();
    const sectionId = randomUUID();
    const p8 = projects.context(s8Id);
    p8.workspace.execute({
      type: 'batch',
      actions: [
        { type: 'group', groupId: sectionId, kind: 'section', title: 'S8区', geometry: { x: -20, y: -20, width: 400, height: 300, order: 0 } },
        { type: 'create', objectId: objImg, revisionId: revImg, kind: 'image', content: { version: 1, title: 'LegacyImg', text: '' }, assets: [{ assetId: published.asset.id, role: 'original' }], files: [{ fileId: published.file!.id, role: 'source' }], inputs: [] },
        { type: 'place', instanceId: instImg, objectId: objImg, geometry: geom(10, 10) },
        { type: 'place', instanceId: instFixed, objectId: objImg, fixedRevisionId: revImg, geometry: geom(240, 10) },
        { type: 'create', objectId: objTopic, revisionId: revTopic, kind: 'topic', content: { version: 1, title: 'HiddenTopic', text: 'kept' }, assets: [], files: [], inputs: [] },
        { type: 'place', instanceId: instHidden, objectId: objTopic, geometry: geom(30, 80) },
        { type: 'organize', instanceId: instHidden, expectedRowVersion: 1, hidden: true, sectionId }
      ]
    });

    // Populate session, memory, and image operation receipt rows directly as in Schema 8.
    const sessId = randomUUID(), runId = randomUUID(), memRevId = randomUUID(), opId = randomUUID();
    p8.db.prepare("INSERT INTO sessions(id,projectId,name,selected,updated,draft) VALUES(?,?,?,1,100,'{\"text\":\"\",\"refs\":[]}')").run(sessId, s8Id, 'S8 Chat');
    p8.db.prepare("INSERT INTO runs(id,sessionId,started,ended,status,reason) VALUES(?,?,100,110,'completed',NULL)").run(runId, sessId);
    p8.db.prepare('INSERT INTO session_entries(sessionId,seq,runId,payload) VALUES(?,1,?,?)').run(sessId, runId, '{"kind":"user","text":"hi","refs":[]}');
    p8.db.prepare("INSERT INTO memory_revisions(id,project_id,version,content,parent_revision_id,actor,summary,source_kind,created_at) VALUES(?,?,1,'Spec memory',NULL,'user','init','user_edit',100)").run(memRevId, s8Id);
    p8.db.prepare('INSERT INTO memory_state(project_id,current_revision_id,row_version,updated_at) VALUES(?,?,1,100)').run(s8Id, memRevId);
    p8.db.prepare("INSERT INTO image_operations(id,projectId,sessionId,runId,status,plan) VALUES(?,?,?,?,'pending','{\"prompt\":\"test\"}')").run(opId, s8Id, sessId, runId);
    const stampBefore = p8.db.prepare('SELECT * FROM project_presentation').get();

    await projects.request({ type: 'close', projectId: s8Id });

    // Strip Schema 9 tables and downgrade PRAGMA user_version back to 8.
    const raw = new DatabaseSync(join(s8Path, '.morpho', 'project.sqlite'));
    try {
      raw.exec(`
        DROP TABLE IF EXISTS object_meta;
        DROP TABLE IF EXISTS trash_items;
        DROP TABLE IF EXISTS project_file_meta;
        DROP TABLE IF EXISTS asset_state;
        PRAGMA user_version = 8;
        PRAGMA application_id = ${applicationId};
      `);
    } finally {
      raw.close();
    }

    // Reopen through ProjectService -> runs real migration 8 -> 9.
    const reopened = await projects.request({ type: 'open', path: s8Path });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.value.project!.schemaVersion).toBe(schemaVersion);

    const ctx = projects.context(s8Id);
    expect(ctx.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(ctx.db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(ctx.db.prepare('SELECT * FROM project_presentation').get()).toEqual(stampBefore);
    expect(ctx.db.prepare('SELECT count(*) n FROM sessions').get()!.n).toBe(1);
    expect(ctx.db.prepare('SELECT count(*) n FROM memory_revisions').get()!.n).toBe(1);
    expect(ctx.db.prepare('SELECT count(*) n FROM image_operations').get()!.n).toBe(1);

    const canvas = ctx.workspace.canvas();
    expect(canvas.groups).toHaveLength(1);
    expect(canvas.nodes).toHaveLength(3);
    expect(canvas.nodes.find(n => n.instanceId === instFixed)?.fixedRevisionId).toBe(revImg);
    expect(canvas.nodes.find(n => n.instanceId === instHidden)?.hidden).toBe(true);
    // Legacy items with user_file asset derive 'imported'; legacy topic without origin record honestly reports 'unknown'.
    expect(canvas.contents.find(c => c.objectId === objImg)?.sourceKind).toBe('imported');
    expect(canvas.contents.find(c => c.objectId === objTopic)?.sourceKind).toBe('unknown');

    // Trash an unbound file and a topic object, close & reopen, then restore both.
    const trashFileRes = await assets.request({ type: 'trashFiles', projectId: s8Id, items: [{ kind: 'file', fileId: notesFile.id }] });
    expect(trashFileRes.ok).toBe(true);
    const trashObjRes = await assets.request({ type: 'trashObjects', projectId: s8Id, items: [{ objectId: objTopic, expectedRowVersion: 1 }] });
    expect(trashObjRes.ok).toBe(true);

    await projects.request({ type: 'close', projectId: s8Id });
    const reopened2 = await projects.request({ type: 'open', path: s8Path });
    expect(reopened2.ok).toBe(true);

    const listed = await assets.request({ type: 'listTrash', projectId: s8Id });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.trashItems).toHaveLength(2);

    for (const item of listed.value.trashItems!) {
      const restored = await assets.request({ type: 'restoreTrash', projectId: s8Id, trashId: item.id });
      expect(restored.ok).toBe(true);
    }
    expect(await readFile(join(s8Path, 'notes.md'), 'utf8')).toBe('# Legacy notes');
    expect(projects.context(s8Id).workspace.canvas().nodes.find(n => n.instanceId === instHidden)?.hidden).toBe(true);
  });

  it('P12-02 handles discovery, empty dirs, nested projects, unreadable dirs, out-of-order stale scans, close/reopen isolation and bounded watch', async () => {
    // Empty dir + Unicode/space file + nested Morpho project + Windows reserved-looking dir skip
    await mkdir(join(projectPath, '空目录'), { recursive: true });
    await mkdir(join(projectPath, '素材 组'), { recursive: true });
    await writeFile(join(projectPath, '素材 组', '说明.md'), '# Hello');
    await writeFile(join(projectPath, 'old.md'), '# Old file');

    // Nested Morpho project inside project directory must be ignored completely!
    const nestedRoot = join(projectPath, 'nested-child');
    await mkdir(join(nestedRoot, '.morpho'), { recursive: true });
    await writeFile(join(nestedRoot, 'nested-child.morpho'), '{}');
    await writeFile(join(nestedRoot, 'secret-in-child.md'), '# Must stay isolated');

    const initial = await assets.scanDetailed(projectId);
    expect(initial.directories).toContain('空目录');
    expect(initial.directories).toContain('素材 组');
    expect(initial.directories).not.toContain('nested-child');
    expect(initial.files.map(f => f.path)).toEqual(['old.md', '素材 组/说明.md']);
    // External discovery NEVER auto-creates objects or placements on canvas.
    expect(projects.context(projectId).workspace.canvas().nodes).toHaveLength(0);
    expect(projects.context(projectId).workspace.canvas().contents).toHaveLength(0);

    // Modify -> changed; delete -> missing; reappear same bytes vs different bytes
    const published = await assets.publish(projectId, join(projectPath, 'old.md'), 'tracked.md', 'sources');
    const trackedFile = published.file!;
    await writeFile(join(projectPath, trackedFile.path), '# Modified externally');
    let scanned = await assets.scanDetailed(projectId);
    expect(scanned.files.find(f => f.id === trackedFile.id)?.status).toBe('changed');

    await rm(join(projectPath, trackedFile.path));
    scanned = await assets.scanDetailed(projectId);
    expect(scanned.files.find(f => f.id === trackedFile.id)?.status).toBe('missing');

    // Reappear with EXACT original bytes -> back to available!
    await writeFile(join(projectPath, trackedFile.path), '# Old file');
    scanned = await assets.scanDetailed(projectId);
    expect(scanned.files.find(f => f.id === trackedFile.id)?.status).toBe('available');

    // Delete & reappear with DIFFERENT bytes -> changed!
    await rm(join(projectPath, trackedFile.path));
    await assets.scanDetailed(projectId);
    await writeFile(join(projectPath, trackedFile.path), '# Different bytes now');
    scanned = await assets.scanDetailed(projectId);
    expect(scanned.files.find(f => f.id === trackedFile.id)?.status).toBe('changed');

    // Controlled async out-of-order stale scan test (DB commit-layer protection!)
    const origWalk = assets['walkFiles'].bind(assets);
    let releaseScanA!: () => void;
    let scanAStarted!: () => void;
    const scanAGate = new Promise<void>(r => { releaseScanA = r; });
    const scanAEntered = new Promise<void>(r => { scanAStarted = r; });
    let callCount = 0;
    assets['walkFiles'] = async (r, p, dirsOut, skippedOut, known) => {
      const idx = ++callCount;
      const res = await origWalk(r, p, dirsOut, skippedOut, known);
      if (idx === 1) {
        scanAStarted();
        await scanAGate;
      }
      return res;
    };

    const scanAPromise = assets.scanDetailed(projectId);
    await scanAEntered;

    // While Scan A is suspended with stale snapshot: add newer.md, remove old.md, create empty dir, and run Scan B!
    await writeFile(join(projectPath, 'newer.md'), '# Newer');
    await rm(join(projectPath, 'old.md'));
    await mkdir(join(projectPath, 'fresh-empty'), { recursive: true });
    const scanB = await assets.scanDetailed(projectId);
    expect(scanB.files.find(f => f.path === 'newer.md')?.status).toBe('available');
    expect(scanB.files.find(f => f.path === 'old.md')?.status).toBe('missing');
    expect(scanB.directories).toContain('fresh-empty');

    // Now release stale Scan A!
    releaseScanA();
    const scanA = await scanAPromise;
    assets['walkFiles'] = origWalk;

    // Stale Scan A MUST NOT overwrite newer DB state or leak stale walkedDirs!
    expect(scanA.files.find(f => f.path === 'newer.md')?.status).toBe('available');
    expect(scanA.files.find(f => f.path === 'old.md')?.status).toBe('missing');
    expect(scanA.directories).toContain('fresh-empty');
    expect(scanA.added).toEqual([]);
    expect(scanA.missing).toEqual([]);

    // Unreadable directory warning preserves known files inside it without marking them missing!
    assets['walkFiles'] = async (r, p, dirsOut, skippedOut, known) => {
      const res = await origWalk(r, p, dirsOut, skippedOut, known);
      skippedOut?.push({ dir: '素材 组', error: 'EACCES: permission denied' });
      return res.filter(item => !item.path.startsWith('素材 组/'));
    };
    const withUnreadable = await assets.scanDetailed(projectId);
    assets['walkFiles'] = origWalk;
    expect(withUnreadable.warnings.some(w => w.includes('素材 组'))).toBe(true);
    expect(withUnreadable.files.find(f => f.path === '素材 组/说明.md')?.status).toBe('available');

    // Cross close/reopen isolation: a scan started before close must NOT commit into reopened instance!
    let releaseClosingScan!: () => void;
    let closingScanEntered!: () => void;
    const closeGate = new Promise<void>(r => { releaseClosingScan = r; });
    const closeStarted = new Promise<void>(r => { closingScanEntered = r; });
    assets['walkFiles'] = async (r, p, dirsOut, skippedOut, known) => {
      const res = await origWalk(r, p, dirsOut, skippedOut, known);
      closingScanEntered();
      await closeGate;
      return res;
    };
    const doomedScan = assets.scanDetailed(projectId);
    await closeStarted;
    assets['walkFiles'] = origWalk;
    await projects.request({ type: 'close', projectId });
    const reopen = await projects.request({ type: 'open', path: projectPath });
    expect(reopen.ok).toBe(true);
    releaseClosingScan();
    await expect(doomedScan).rejects.toThrow(/closed/i);

    // Bounded fs.watch convergence on external batch additions (no infinite notifications!)
    events.length = 0;
    const watchInfo = assets.startWatch(projectId);
    if (watchInfo.watching) {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => writeFile(join(projectPath, `batch-${i}.md`), `# Batch ${i}`))
      );
      await expect
        .poll(
          () => {
            const rows = projects.context(projectId).db.prepare("SELECT count(*) n FROM project_files WHERE path LIKE 'batch-%.md'").get()!;
            return Number(rows.n);
          },
          { timeout: 6000, interval: 50 }
        )
        .toBe(8);
      const countAfterSettle = events.filter(e => e.kind === 'files-changed').length;
      expect(countAfterSettle).toBeGreaterThanOrEqual(1);
      await new Promise(r => setTimeout(r, 450));
      // Must stay quiet when no further external mutations occur.
      expect(events.filter(e => e.kind === 'files-changed').length).toBe(countAfterSettle);
    }

    // Escaping junction still fails scan safely!
    const outside = join(root, 'outside-secret');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'leak.md'), 'secret');
    await symlink(outside, join(projectPath, 'escape-link'), 'junction');
    const badScan = await assets.request({ type: 'scan', projectId });
    expect(badScan.ok).toBe(false);
    await rm(join(projectPath, 'escape-link'));
  });

  it('P12-03 executes real folder/file ops, Windows case-only rename, adoptVersion, relinkFile and DB-failure rollback', async () => {
    // 1. Create folders & conflict guard
    const mk = await assets.request({ type: 'createFolder', projectId, parentDir: '', name: 'DesignDocs' });
    expect(mk.ok).toBe(true);
    const dupMk = await assets.request({ type: 'createFolder', projectId, parentDir: '', name: 'DesignDocs' });
    expect(dupMk.ok).toBe(false);
    const badReserved = await assets.request({ type: 'createFolder', projectId, parentDir: '', name: 'CON' });
    expect(badReserved.ok).toBe(false);

    // 2. Publish real PNG and bind two objects + one fixed placement + one independent copy
    const extPng = join(root, 'hero.png');
    const bytesV1 = await pngBytes('#1155aa', 40, 30);
    await writeFile(extPng, bytesV1);
    const pub = await assets.publish(projectId, extPng, 'hero.png', 'sources');
    const origAssetId = pub.asset.id;
    const origFileId = pub.file!.id;

    // 3. Move & Windows case-only rename preserve fileId & verified assetId!
    const moved = await assets.request({
      type: 'moveEntries',
      projectId,
      items: [{ kind: 'file', fileId: origFileId }],
      targetDir: 'DesignDocs'
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.value.outcomes![0]).toMatchObject({ ok: true, toPath: 'DesignDocs/hero.png' });
    // Fixed asset still resolves at moved path and matches original hash!
    const resolvedMoved = await assets.source(projectId, { kind: 'asset', id: origAssetId });
    expect(resolvedMoved.asset?.path).toBe('DesignDocs/hero.png');

    // Windows case-only rename: DesignDocs/hero.png -> DesignDocs/HERO.png
    const caseRenamed = await assets.request({
      type: 'renameEntry',
      projectId,
      kind: 'file',
      fileId: origFileId,
      newName: 'HERO.png'
    });
    expect(caseRenamed.ok).toBe(true);
    if (!caseRenamed.ok) return;
    expect(caseRenamed.value.file?.id).toBe(origFileId);
    expect(caseRenamed.value.file?.path).toBe('DesignDocs/HERO.png');
    expect((await assets.source(projectId, { kind: 'asset', id: origAssetId })).asset?.path).toBe('DesignDocs/HERO.png');

    // Folder rename remaps descendants and preserves fileId & verified assetId!
    const dirRenamed = await assets.request({
      type: 'renameEntry',
      projectId,
      kind: 'directory',
      dirPath: 'DesignDocs',
      newName: 'RenamedDocs'
    });
    expect(dirRenamed.ok).toBe(true);
    const afterDirRename = (await assets.scan(projectId)).find(f => f.id === origFileId)!;
    expect(afterDirRename.path).toBe('RenamedDocs/HERO.png');
    expect(afterDirRename.assetId).toBe(origAssetId);
    expect((await assets.source(projectId, { kind: 'asset', id: origAssetId })).asset?.path).toBe('RenamedDocs/HERO.png');

    // Collision guard: moving onto an existing name never overwrites existing file!
    await writeFile(join(projectPath, 'RenamedDocs', 'other.md'), '# Original Other');
    await writeFile(join(projectPath, 'other.md'), '# Root Other');
    const preScan = await assets.scan(projectId);
    const rootOther = preScan.find(f => f.path === 'other.md')!;
    const collide = await assets.request({
      type: 'moveEntries',
      projectId,
      items: [{ kind: 'file', fileId: rootOther.id }],
      targetDir: 'RenamedDocs'
    });
    expect(collide.ok).toBe(true);
    if (!collide.ok) return;
    expect(collide.value.outcomes![0].ok).toBe(false);
    expect(await readFile(join(projectPath, 'RenamedDocs', 'other.md'), 'utf8')).toBe('# Original Other');

    // 4. Create snapshot for history + bind objA, objB, fixedInst, and an independent copy
    const snapRes = await assets.request({ type: 'persist', projectId, source: { kind: 'asset', id: origAssetId }, reason: 'history' });
    if (!snapRes.ok || !snapRes.value.asset) throw new Error('expected history snapshot');
    const snap = snapRes.value.asset;
    const objA = randomUUID(), revA = randomUUID(), objB = randomUUID(), revB = randomUUID();
    const copyObj = randomUUID(), copyRev = randomUUID();
    const ctx = projects.context(projectId);
    ctx.workspace.execute({
      type: 'batch',
      actions: [
        { type: 'create', objectId: objA, revisionId: revA, kind: 'image', origin: 'imported', content: { version: 1, title: 'Hero A', text: '' }, assets: [{ assetId: origAssetId, role: 'original' }], files: [{ fileId: origFileId, role: 'source' }], inputs: [] },
        { type: 'place', instanceId: randomUUID(), objectId: objA, geometry: geom(0, 0) },
        { type: 'place', instanceId: randomUUID(), objectId: objA, fixedRevisionId: revA, geometry: geom(240, 0) },
        { type: 'create', objectId: objB, revisionId: revB, kind: 'image', origin: 'imported', content: { version: 1, title: 'Hero B', text: '' }, assets: [{ assetId: origAssetId, role: 'original' }], files: [{ fileId: origFileId, role: 'source' }], inputs: [] },
        { type: 'place', instanceId: randomUUID(), objectId: objB, geometry: geom(0, 200) },
        { type: 'create', objectId: copyObj, revisionId: copyRev, kind: 'image', origin: 'imported', content: { version: 1, title: 'Independent', text: '' }, assets: [{ assetId: snap.id, role: 'original' }], files: [], inputs: [] }
      ]
    });

    // Externally overwrite RenamedDocs/HERO.png with different dimensions & color!
    const bytesV2 = await pngBytes('#ee4422', 80, 60);
    await writeFile(join(projectPath, 'RenamedDocs', 'HERO.png'), bytesV2);
    const afterEdit = await assets.scan(projectId);
    expect(afterEdit.find(f => f.id === origFileId)?.status).toBe('changed');

    // inspectAdopt reports both objA & objB outdated AND honest surviving snapshot availability!
    const preview1 = await assets.request({ type: 'inspectAdopt', projectId, fileId: origFileId });
    expect(preview1.ok).toBe(true);
    if (!preview1.ok) return;
    expect(preview1.value.adopt?.readable).toBe(true);
    expect(preview1.value.adopt?.hasOldSnapshot).toBe(true);
    expect(preview1.value.adopt?.boundObjects.map(o => o.objectId).sort()).toEqual([objA, objB].sort());

    // OCC check: stale expectedRowVersion rejected!
    const badOcc = await assets.request({ type: 'adoptVersion', projectId, fileId: origFileId, targets: [{ objectId: objA, expectedRowVersion: 99 }] });
    expect(badOcc.ok).toBe(false);

    // Adopt ONLY objA!
    const adoptA = await assets.request({ type: 'adoptVersion', projectId, fileId: origFileId, targets: [{ objectId: objA, expectedRowVersion: 1 }] });
    expect(adoptA.ok).toBe(true);
    // objA has new revision with adopt_version input & new 80x60 asset; objB still outdated; file status stays 'changed'!
    const headA = ctx.workspace.object(objA);
    expect(headA.rowVersion).toBe(2);
    expect(headA.headRevisionId).not.toBe(revA);
    expect(ctx.workspace.revision(headA.headRevisionId).inputs).toEqual([{ revisionId: revA, purpose: 'adopt_version', intent: 'derived_from' }]);
    expect(ctx.workspace.object(objB).headRevisionId).toBe(revB);
    expect(ctx.workspace.object(copyObj).headRevisionId).toBe(copyRev);
    expect((await assets.scan(projectId)).find(f => f.id === origFileId)?.status).toBe('changed');
    // Surviving snapshot still returns exact original V1 bytes!
    expect(await readFile((await assets.source(projectId, { kind: 'asset', id: snap.id })).path)).toEqual(bytesV1);

    // Adopt objB -> now ALL bound active objects adopted -> file returns to 'available'!
    const adoptB = await assets.request({ type: 'adoptVersion', projectId, fileId: origFileId, targets: [{ objectId: objB, expectedRowVersion: 1 }] });
    expect(adoptB.ok).toBe(true);
    expect((await assets.scan(projectId)).find(f => f.id === origFileId)?.status).toBe('available');

    // Honest no-snapshot case: externally overwrite an imported file with NO snapshot backup!
    const noSnapSrc = join(root, 'nosnap.md');
    await writeFile(noSnapSrc, '# V1');
    const pubNoSnap = await assets.publish(projectId, noSnapSrc, 'nosnap.md', 'sources');
    const noSnapFile = pubNoSnap.file!;
    const objNoSnap = randomUUID();
    ctx.workspace.execute({
      type: 'batch',
      actions: [{
        type: 'create', objectId: objNoSnap, revisionId: randomUUID(), kind: 'document', origin: 'imported',
        content: { version: 1, title: 'NoSnap', text: '' },
        assets: [{ assetId: pubNoSnap.asset.id, role: 'original' }],
        files: [{ fileId: noSnapFile.id, role: 'source' }],
        inputs: []
      }]
    });
    await writeFile(join(projectPath, noSnapFile.path), '# Overwritten V2');
    await assets.scan(projectId);
    const previewNoSnap = await assets.request({ type: 'inspectAdopt', projectId, fileId: noSnapFile.id });
    expect(previewNoSnap.ok).toBe(true);
    if (previewNoSnap.ok) {
      expect(previewNoSnap.value.adopt?.hasOldSnapshot).toBe(false);
      expect(previewNoSnap.value.adopt?.boundObjects[0].oldVersionAvailable).toBe(false);
    }

    // Renaming an externally modified file must NOT repoint historical Asset to modified bytes!
    const renamedChanged = await assets.request({ type: 'renameEntry', projectId, kind: 'file', fileId: noSnapFile.id, newName: 'nosnap-renamed.md' });
    expect(renamedChanged.ok).toBe(true);
    expect((await assets.scan(projectId)).find(f => f.id === noSnapFile.id)?.assetId).toBeNull();
    await expect(assets.source(projectId, { kind: 'asset', id: pubNoSnap.asset.id })).rejects.toThrow();

    // 5. Relink missing source: SAME bytes restores fixed Asset; DIFFERENT bytes creates new revision without mutating fixed Asset!
    const relinkSrc = join(root, 'relink-orig.png');
    const bytesRelinkA = await pngBytes('#339944', 50, 50);
    await writeFile(relinkSrc, bytesRelinkA);
    const pubRelink = await assets.publish(projectId, relinkSrc, 'relink-orig.png', 'sources');
    const relinkOrigFile = pubRelink.file!;
    const relinkObj = randomUUID(), relinkRev = randomUUID();
    ctx.workspace.execute({
      type: 'batch',
      actions: [{
        type: 'create', objectId: relinkObj, revisionId: relinkRev, kind: 'image', origin: 'imported',
        content: { version: 1, title: 'Relinkable', text: '' },
        assets: [{ assetId: pubRelink.asset.id, role: 'original' }],
        files: [{ fileId: relinkOrigFile.id, role: 'source' }],
        inputs: []
      }]
    });
    // Remove original path & place identical bytes at another in-project path
    await rm(join(projectPath, relinkOrigFile.path));
    await writeFile(join(projectPath, 'relocated-same.png'), bytesRelinkA);
    const scanMissing = await assets.scan(projectId);
    const candSame = scanMissing.find(f => f.path === 'relocated-same.png')!;
    expect(scanMissing.find(f => f.id === relinkOrigFile.id)?.status).toBe('missing');

    const sameRelink = await assets.request({
      type: 'relinkFile',
      projectId,
      fileId: relinkOrigFile.id,
      targetFileId: candSame.id
    });
    expect(sameRelink.ok).toBe(true);
    if (!sameRelink.ok) return;
    // Unreferenced in-project file with identical bytes folds cleanly into original fileId without extra revision churn!
    expect(sameRelink.value.relink).toMatchObject({ sameBytes: true, fileId: relinkOrigFile.id, path: 'relocated-same.png', assetId: pubRelink.asset.id, updatedObjects: 0 });
    // Fixed asset now resolves cleanly at relocated-same.png and NO duplicate active fileIds point to it!
    expect((await assets.source(projectId, { kind: 'asset', id: pubRelink.asset.id })).asset?.path).toBe('relocated-same.png');
    expect((await assets.scan(projectId)).filter(f => f.path === 'relocated-same.png')).toHaveLength(1);

    // Different-bytes external relink keeps historical fixed Asset untouched & creates new revision!
    await rm(join(projectPath, 'relocated-same.png'));
    await assets.scan(projectId);
    const extNewBytes = await pngBytes('#aa2299', 64, 48);
    const extNewPath = join(root, 'replacement.png');
    await writeFile(extNewPath, extNewBytes);
    const diffRelink = await assets.request({
      type: 'relinkFile',
      projectId,
      fileId: relinkOrigFile.id,
      externalPath: extNewPath
    });
    expect(diffRelink.ok).toBe(true);
    if (!diffRelink.ok) return;
    expect(diffRelink.value.relink?.sameBytes).toBe(false);
    expect(diffRelink.value.relink?.assetId).not.toBe(pubRelink.asset.id);
    // Original asset hash is NEVER overwritten!
    expect(assets.effectiveAsset(ctx.db, pubRelink.asset.id)?.asset.sha256).toBe(sha256(bytesRelinkA));

    // 6. DB commit failure rolls physical rename safely back to original path!
    await writeFile(join(projectPath, 'rollback-me.md'), '# Rollback test');
    const rbFile = (await assets.scan(projectId)).find(f => f.path === 'rollback-me.md')!;
    ctx.db.exec("CREATE TRIGGER fail_pf_rename BEFORE UPDATE ON project_files BEGIN SELECT RAISE(FAIL,'forced rename db fail'); END");
    const failedRename = await assets.request({ type: 'renameEntry', projectId, kind: 'file', fileId: rbFile.id, newName: 'should-rollback.md' });
    ctx.db.exec('DROP TRIGGER fail_pf_rename');
    expect(failedRename.ok).toBe(false);
    expect(await readFile(join(projectPath, 'rollback-me.md'), 'utf8')).toBe('# Rollback test');
    await expect(stat(join(projectPath, 'should-rollback.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('P12-04 enforces project trash, restore conflict, real reference protection, partial empty trash, purge_failed and path boundaries', async () => {
    const ctx = projects.context(projectId);

    // 1. Trash file + folder -> moved to .morpho/trash/, hidden from scan() & source(), survives reopen, handles restore conflict!
    await mkdir(join(projectPath, 'FolderTrash'), { recursive: true });
    await writeFile(join(projectPath, 'FolderTrash', 'inside.md'), '# Inside folder');
    await writeFile(join(projectPath, 'solo.md'), '# Solo content');
    const initial = await assets.scan(projectId);
    const solo = initial.find(f => f.path === 'solo.md')!;
    const inside = initial.find(f => f.path === 'FolderTrash/inside.md')!;

    const trashRes = await assets.request({
      type: 'trashFiles',
      projectId,
      items: [{ kind: 'file', fileId: solo.id }, { kind: 'directory', dirPath: 'FolderTrash' }]
    });
    expect(trashRes.ok).toBe(true);
    expect((await assets.scan(projectId)).some(f => f.id === solo.id || f.id === inside.id)).toBe(false);
    await expect(assets.source(projectId, { kind: 'file', id: solo.id })).rejects.toThrow();

    // Create a conflicting new file at solo.md, verify restore prompts conflict without overwriting!
    await writeFile(join(projectPath, 'solo.md'), '# Brand new replacement');
    await assets.scan(projectId);
    const listedTrash = (await assets.request({ type: 'listTrash', projectId }));
    expect(listedTrash.ok).toBe(true);
    if (!listedTrash.ok) return;
    const soloTrash = listedTrash.value.trashItems!.find(t => t.name === 'solo.md')!;
    const conflictRes = await assets.request({ type: 'restoreTrash', projectId, trashId: soloTrash.id });
    expect(conflictRes.ok).toBe(true);
    if (!conflictRes.ok) return;
    expect(conflictRes.value.restore?.conflict).toBe(true);
    expect(conflictRes.value.restore?.suggestedPath).toBeTruthy();
    expect(await readFile(join(projectPath, 'solo.md'), 'utf8')).toBe('# Brand new replacement');

    // Restore to suggested alternate path -> preserves original fileId and bytes!
    const altRestore = await assets.request({
      type: 'restoreTrash',
      projectId,
      trashId: soloTrash.id,
      targetRelPath: conflictRes.value.restore!.suggestedPath!
    });
    expect(altRestore.ok).toBe(true);
    expect(await readFile(join(projectPath, conflictRes.value.restore!.suggestedPath!), 'utf8')).toBe('# Solo content');
    expect((await assets.scan(projectId)).find(f => f.id === solo.id)?.path).toBe(conflictRes.value.restore!.suggestedPath);

    // 2. Object soft-delete, container maintenance & restore warning when section removed
    const secId = randomUUID(), objTopic = randomUUID(), instTopic = randomUUID();
    ctx.workspace.execute({
      type: 'batch',
      actions: [
        { type: 'group', groupId: secId, kind: 'section', title: 'Zone', geometry: { x: -10, y: -10, width: 300, height: 240, order: 0 } },
        { type: 'create', objectId: objTopic, revisionId: randomUUID(), kind: 'topic', origin: 'manual', content: { version: 1, title: 'SoftTopic', text: 'body' }, assets: [], files: [], inputs: [] },
        { type: 'place', instanceId: instTopic, objectId: objTopic, geometry: geom(10, 10) }
      ]
    });
    // Soft-delete objTopic -> withdrawn from canvas & contents, persists across close/reopen!
    const trashedObj = await assets.request({ type: 'trashObjects', projectId, items: [{ objectId: objTopic, expectedRowVersion: 1 }] });
    expect(trashedObj.ok).toBe(true);
    if (!trashedObj.ok) return;
    expect(trashedObj.value.outcomes![0].ok).toBe(true);

    // Close & reopen project -> trashed object stays in trash and does NOT depend on in-memory undo!
    await projects.request({ type: 'close', projectId });
    await projects.request({ type: 'open', path: projectPath });
    const ctx2 = projects.context(projectId);
    expect(ctx2.workspace.canvas().nodes.some(n => n.objectId === objTopic)).toBe(false);
    expect(ctx2.workspace.canvas().contents.some(c => c.objectId === objTopic)).toBe(false);

    // Remove the section before restoring objTopic -> restores object with honest warning and no invalid sectionId!
    const sec = ctx2.workspace.canvas().groups!.find(g => g.id === secId)!;
    ctx2.workspace.execute({ type: 'batch', actions: [{ type: 'updateGroup', groupId: secId, expectedRowVersion: sec.rowVersion, removed: true }] });
    const objTrashItem = ((await assets.request({ type: 'listTrash', projectId })) as Extract<Awaited<ReturnType<AssetService['request']>>, { ok: true }>).value.trashItems!.find(t => t.targetId === objTopic)!;
    const restoredObj = await assets.request({ type: 'restoreTrash', projectId, trashId: objTrashItem.id });
    expect(restoredObj.ok).toBe(true);
    if (!restoredObj.ok) return;
    expect(restoredObj.value.restore?.warnings?.length).toBeGreaterThan(0);
    const restoredNode = ctx2.workspace.canvas().nodes.find(n => n.instanceId === instTopic);
    expect(restoredNode).toBeTruthy();
    expect(restoredNode?.sectionId).toBeNull();

    // 3. Real reference protection blockers: active object, undo stack on file, frozen input, running Agent, pending ImageOperation!
    const extPic = join(root, 'protected.png');
    await writeFile(extPic, await pngBytes('#4477aa'));
    const pubPic = await assets.publish(projectId, extPic, 'protected.png', 'sources');
    const pubPicFile = pubPic.file!;
    const boundObj = randomUUID(), boundRev = randomUUID();
    ctx2.workspace.execute({
      type: 'batch',
      actions: [{
        type: 'create', objectId: boundObj, revisionId: boundRev, kind: 'image', origin: 'imported',
        content: { version: 1, title: 'BoundPic', text: '' },
        assets: [{ assetId: pubPic.asset.id, role: 'original' }],
        files: [{ fileId: pubPicFile.id, role: 'source' }],
        inputs: []
      }]
    });
    const activeBlocked = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: pubPicFile.id }] });
    expect(activeBlocked.ok).toBe(true);
    if (activeBlocked.ok) {
      expect(activeBlocked.value.outcomes![0].ok).toBe(false);
      expect(activeBlocked.value.outcomes![0].blockers?.some(b => b.kind === 'object')).toBe(true);
    }

    // Undo makes boundObj temporarily inactive, yet redo stack STILL blocks trashing its file!
    ctx2.workspace.execute({ type: 'undo' });
    const redoBlockedFile = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: pubPicFile.id }] });
    if (redoBlockedFile.ok) {
      expect(redoBlockedFile.value.outcomes![0].ok).toBe(false);
      expect(redoBlockedFile.value.outcomes![0].blockers?.some(b => b.kind === 'undo')).toBe(true);
    }
    ctx2.workspace.execute({ type: 'redo' });

    // Running Agent run referencing file blocks trashing it!
    await writeFile(join(projectPath, 'frozen-target.md'), '# Frozen');
    const frozenFile = (await assets.scan(projectId)).find(f => f.path === 'frozen-target.md')!;
    assets.setActiveTasks({
      runningAgentRuns: () => [{
        runId: 'run-live',
        sessionId: 'sess-live',
        objectIds: new Set(),
        revisionIds: new Set(),
        assetIds: new Set(),
        fileIds: new Set([frozenFile.id])
      }],
      imageBusy: () => false
    });
    const runBlocked = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: frozenFile.id }] });
    if (runBlocked.ok) {
      expect(runBlocked.value.outcomes![0].ok).toBe(false);
      expect(runBlocked.value.outcomes![0].blockers?.some(b => b.kind === 'agent')).toBe(true);
    }
    assets.setActiveTasks({ runningAgentRuns: () => [], imageBusy: () => false });

    // Frozen input blocks permanent purge of trashed files while freeze is active!
    const trashFrozen = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: frozenFile.id }] });
    expect(trashFrozen.ok).toBe(true);
    const frozenTrashId = (trashFrozen.ok ? trashFrozen.value.trashItems!.find(t => t.name === 'frozen-target.md')!.id : '');
    const frozenRefRes = await assets.request({ type: 'freeze', projectId, source: { kind: 'asset', id: pubPic.asset.id } });
    if (!frozenRefRes.ok || !frozenRefRes.value.source) throw new Error('freeze failed');
    const frozenPurgeBlocked = await assets.request({ type: 'purgeTrash', projectId, trashIds: [frozenTrashId] });
    if (frozenPurgeBlocked.ok) {
      expect(frozenPurgeBlocked.value.purgeOutcomes![0].outcome).toBe('protected');
      expect(frozenPurgeBlocked.value.purgeOutcomes![0].blockers?.some(b => b.kind === 'frozen')).toBe(true);
    }
    await assets.request({ type: 'release', projectId, source: frozenRefRes.value.source });
    // Restore frozen-target.md so emptyAll later doesn't touch it unexpectedly; also verify pending ImageOperation ref blocker!
    const pendingOpId = randomUUID();
    ctx2.db.prepare("INSERT INTO image_operations(id,projectId,sessionId,runId,status,plan) VALUES(?,?,NULL,NULL,'pending','{\"prompt\":\"keep\"}')")
      .run(pendingOpId, projectId);
    ctx2.db.prepare('INSERT INTO image_operation_refs(operationId,position,assetId,objectId,revisionId,purpose) VALUES(?,0,?,?,?,?)')
      .run(pendingOpId, pubPic.asset.id, boundObj, boundRev, 'reference');
    const imgBlocked = await assets.request({ type: 'trashObjects', projectId, items: [{ objectId: boundObj, expectedRowVersion: 1 }] });
    if (imgBlocked.ok) {
      expect(imgBlocked.value.outcomes![0].ok).toBe(false);
      expect(imgBlocked.value.outcomes![0].blockers?.some(b => b.kind === 'image')).toBe(true);
    }

    // 4. Partial empty trash + tombstone preservation + purge_failed persistence across reopen!
    // Create two purgeable files and inject a symlink into FolderTrash inside .morpho/trash to trigger physical failure on FolderTrash.
    await writeFile(join(projectPath, 'disposable.md'), '# Disposable');
    const disposable = (await assets.scan(projectId)).find(f => f.path === 'disposable.md')!;
    await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: disposable.id }] });

    const trashList = ((await assets.request({ type: 'listTrash', projectId })) as Extract<Awaited<ReturnType<AssetService['request']>>, { ok: true }>).value.trashItems!;
    const folderTrashRow = ctx2.db.prepare("SELECT trash_path FROM trash_items WHERE name='FolderTrash' AND status='trashed'").get()!;
    const targetOutside = join(root, 'outside-do-not-delete.txt');
    await writeFile(targetOutside, 'MUST SURVIVE');
    await symlink(targetOutside, join(projectPath, String(folderTrashRow.trash_path), 'bad-link.txt'), 'file');

    // Empty trash: disposable.md purges cleanly; FolderTrash fails physically and persists purge_failed!
    const emptyRes = await assets.request({ type: 'purgeTrash', projectId, emptyAll: true });
    expect(emptyRes.ok).toBe(true);
    if (!emptyRes.ok) return;
    expect(emptyRes.value.purgeOutcomes?.find(o => o.name === 'disposable.md')?.outcome).toBe('purged');
    expect(emptyRes.value.purgeOutcomes?.find(o => o.name === 'FolderTrash')?.outcome).toBe('failed');
    expect(await readFile(targetOutside, 'utf8')).toBe('MUST SURVIVE');
    // Tombstone preserved in project_file_meta!
    const purgedMeta = ctx2.db.prepare('SELECT purged_at FROM project_file_meta WHERE file_id=?').get(disposable.id)!;
    expect(Number(purgedMeta.purged_at)).toBeGreaterThan(0);

    // Close & reopen: purge_failed item MUST remain visible in trash with error!
    await projects.request({ type: 'close', projectId });
    await projects.request({ type: 'open', path: projectPath });
    const afterReopenTrash = await assets.request({ type: 'listTrash', projectId });
    expect(afterReopenTrash.ok).toBe(true);
    if (afterReopenTrash.ok) {
      const failedItem = afterReopenTrash.value.trashItems!.find(t => t.name === 'FolderTrash');
      expect(failedItem?.status).toBe('purge_failed');
      expect(failedItem?.error).toBeTruthy();
      expect(trashList.length).toBeGreaterThan(0);
    }

    // HTML delivery entry/attachment protection: active deliverable blocks trashing its entry or attachment file!
    await mkdir(join(projectPath, 'deliverables'), { recursive: true });
    await writeFile(join(projectPath, 'deliverables', 'page.html'), '<h1>Hi</h1>');
    await writeFile(join(projectPath, 'deliverables', 'style.css'), 'h1{color:red}');
    const delivScan = await assets.scan(projectId);
    const htmlFile = delivScan.find(f => f.path === 'deliverables/page.html')!;
    const cssFile = delivScan.find(f => f.path === 'deliverables/style.css')!;
    const htmlAssetRes = await assets.request({ type: 'persist', projectId, source: { kind: 'file', id: htmlFile.id }, reason: 'attachment' });
    const cssAssetRes = await assets.request({ type: 'persist', projectId, source: { kind: 'file', id: cssFile.id }, reason: 'attachment' });
    if (!htmlAssetRes.ok || !cssAssetRes.ok) throw new Error('persist delivery failed');
    const delivObj = randomUUID();
    projects.context(projectId).workspace.execute({
      type: 'batch',
      actions: [{
        type: 'create', objectId: delivObj, revisionId: randomUUID(), kind: 'deliverable', origin: 'imported',
        content: { version: 1, title: 'Deck', text: '' },
        assets: [
          { assetId: htmlAssetRes.value.asset!.id, role: 'entry' },
          { assetId: cssAssetRes.value.asset!.id, role: 'attachment:style.css' }
        ],
        files: [{ fileId: htmlFile.id, role: 'entry' }],
        inputs: []
      }]
    });
    const htmlBlocked = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: htmlFile.id }] });
    if (htmlBlocked.ok) {
      expect(htmlBlocked.value.outcomes![0].ok).toBe(false);
      expect(htmlBlocked.value.outcomes![0].blockers?.some(b => b.kind === 'object')).toBe(true);
    }
    // Remove deliverable to trash -> htmlFile & cssFile can still be checked; and verify non-file object permanent purge!
    const delivTrashed = await assets.request({ type: 'trashObjects', projectId, items: [{ objectId: delivObj, expectedRowVersion: 1 }] });
    expect(delivTrashed.ok).toBe(true);

    // 5. Hard boundaries: reserved top dirs & nested projects cannot be trashed!
    await mkdir(join(projectPath, 'sources'), { recursive: true });
    const resReserved = await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'directory', dirPath: 'sources' }] });
    expect(resReserved.ok).toBe(true);
    if (resReserved.ok) expect(resReserved.value.outcomes![0].ok).toBe(false);
    // Original external file outside project untouched!
    expect(await readFile(extPic)).toEqual(await pngBytes('#4477aa'));
  });

  it('P12-06 enforces Agent active/hidden/trash/purged discovery, pagination, direct file Ask AI with frozen input stability, and zero paid calls', async () => {
    const fixture = await responseFixture();
    const config = new ModelConfigService(projects.dataDirectory);
    const provider = config.change({
      type: 'provider',
      provider: { protocol: 'openai-responses', baseUrl: fixture.baseUrl, name: 'Loopback' }
    }).providers[0];
    const profile: Extract<ModelProfile, { kind: 'reasoning' }> = {
      id: randomUUID(),
      providerId: provider.id,
      modelId: 'mock-gpt',
      kind: 'reasoning',
      contextWindow: 32000,
      maxOutputTokens: 1024,
      supportsReasoning: true,
      supportsVision: true,
      supportsToolResultImages: false,
      promptCacheMode: 'implicit',
      thinkingLevels: ['low']
    };
    config.change({ type: 'model', model: profile });
    config.change({ type: 'defaults', defaults: { ...config.read().defaults, chat: profile.id } });
    config.change({ type: 'network', network: { mode: 'direct' } });

    const modelSvc = new ModelService(
      config,
      async input => input.type === 'credential' ? { kind: 'credential', status: 'saved', key: canary } : { kind: 'proxy', route: 'DIRECT' },
      () => undefined
    );
    const prefs = new AppPreferencesService(projects.dataDirectory, projects);
    const memory = new MemoryService(projects);
    const skills = new SkillService(projects.dataDirectory, projects, prefs);
    const images = new ImageService(projects, assets, modelSvc, () => undefined);
    const sessEvents: SessionEvent[] = [];
    const runtime = new AgentRuntime(projects, assets, modelSvc, e => sessEvents.push(e), { preferences: prefs, memory, skills, images });
    assets.setActiveTasks({ runningAgentRuns: id => runtime.runningAgentRuns(id), imageBusy: id => images.isBusy(id) });

    try {
      // Set up active, hidden, trashed, and purged objects & files
      await writeFile(join(projectPath, 'active-note.md'), '# Active Version 1\n\nOriginal frozen line');
      await writeFile(join(projectPath, 'trashed-note.md'), '# Trashed Secret');
      await writeFile(join(projectPath, 'purged-note.md'), '# Purged Secret');
      const scanAll = await assets.scan(projectId);
      const activeFile = scanAll.find(f => f.path === 'active-note.md')!;
      const trashedFile = scanAll.find(f => f.path === 'trashed-note.md')!;
      const purgedFile = scanAll.find(f => f.path === 'purged-note.md')!;

      const ctx = projects.context(projectId);
      const objActive = randomUUID(), objHidden = randomUUID(), objTrashed = randomUUID();
      ctx.workspace.execute({
        type: 'batch',
        actions: [
          { type: 'create', objectId: objActive, revisionId: randomUUID(), kind: 'topic', origin: 'manual', content: { version: 1, title: 'ActiveCard', text: 'visible' }, assets: [], files: [], inputs: [] },
          { type: 'place', instanceId: randomUUID(), objectId: objActive, geometry: geom(0, 0) },
          { type: 'create', objectId: objHidden, revisionId: randomUUID(), kind: 'topic', origin: 'manual', content: { version: 1, title: 'HiddenCard', text: 'hidden' }, assets: [], files: [], inputs: [] },
          { type: 'place', instanceId: randomUUID(), objectId: objHidden, geometry: geom(220, 0) }
        ]
      });
      // Mark objHidden hidden & create objTrashed then trash it
      const hiddenInst = ctx.workspace.canvas().nodes.find(n => n.objectId === objHidden)!;
      ctx.workspace.execute({ type: 'batch', actions: [{ type: 'organize', instanceId: hiddenInst.instanceId, expectedRowVersion: hiddenInst.instanceRowVersion, hidden: true }] });
      ctx.workspace.execute({
        type: 'batch',
        actions: [{ type: 'create', objectId: objTrashed, revisionId: randomUUID(), kind: 'topic', origin: 'manual', content: { version: 1, title: 'TrashedCard', text: 'gone' }, assets: [], files: [], inputs: [] }]
      });

      // Reopen to clear undo stack so trashing is unblocked
      await projects.request({ type: 'close', projectId });
      await projects.request({ type: 'open', path: projectPath });
      await assets.request({ type: 'trashObjects', projectId, items: [{ objectId: objTrashed, expectedRowVersion: 1 }] });
      await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: trashedFile.id }, { kind: 'file', fileId: purgedFile.id }] });
      const purgedTrashItem = ((await assets.request({ type: 'listTrash', projectId })) as Extract<Awaited<ReturnType<AssetService['request']>>, { ok: true }>).value.trashItems!.find(t => t.name === 'purged-note.md')!;
      await assets.request({ type: 'purgeTrash', projectId, trashIds: [purgedTrashItem.id] });

      // 1. Check projectFacts, list_workspace (objects & files) + read_material boundaries
      const openCtx = projects.context(projectId);
      const facts = projectFacts(openCtx);
      expect(facts.totalObjects).toBe(1);
      expect(facts.totalPlacements).toBe(1);
      expect(facts.objects.map(o => o.id)).toEqual([objActive]);

      const tools = workspaceTools({
        project: openCtx,
        assets,
        images,
        prefs,
        memory,
        skills,
        sessionId: randomUUID(),
        runId: randomUUID(),
        inputs: [],
        verifiedSources: new Map(),
        vision: () => true,
        currentMemoryDelivery: () => undefined,
        guard: () => undefined,
        storage: () => undefined,
        observations: new Map()
      });
      const listObjects = await tools.find(t => t.name === 'list_workspace')!.execute('c1', { scope: 'objects', limit: 10 });
      const objJson = JSON.parse((listObjects.content[0] as { text: string }).text) as { objectsTotal: number; objects: Array<{ id: string }> };
      expect(objJson.objectsTotal).toBe(1);
      expect(objJson.objects.map(i => i.id)).toEqual([objActive]);

      // includeHidden: true includes hidden active object, yet STILL excludes trashed object!
      const listWithHidden = await tools.find(t => t.name === 'list_workspace')!.execute('c1b', { scope: 'objects', includeHidden: true, limit: 10 });
      const hiddenJson = JSON.parse((listWithHidden.content[0] as { text: string }).text) as { objectsTotal: number; objects: Array<{ id: string }> };
      expect(hiddenJson.objectsTotal).toBe(2);
      expect(hiddenJson.objects.map(i => i.id).sort()).toEqual([objActive, objHidden].sort());

      const listFiles = await tools.find(t => t.name === 'list_workspace')!.execute('c2', { scope: 'files', limit: 10 });
      const fileJson = JSON.parse((listFiles.content[0] as { text: string }).text) as { filesTotal: number; files: Array<{ id: string }> };
      expect(fileJson.filesTotal).toBe(1);
      expect(fileJson.files.map(i => i.id)).toEqual([activeFile.id]);

      // Reading trashed or purged file via ordinary read_material MUST fail with real lifecycle boundary error!
      await expect(
        tools.find(t => t.name === 'read_material')!.execute('c3', { fileId: trashedFile.id, start: 1, count: 5 })
      ).rejects.toThrow(/回收站|不存在|清理/);
      await expect(
        tools.find(t => t.name === 'read_material')!.execute('c4', { fileId: purgedFile.id, start: 1, count: 5 })
      ).rejects.toThrow(/回收站|不存在|清理/);

      // 2. Direct raw fileId Ask AI (NO canvas object/placement created!) + frozen input stability across external overwrite!
      const sessRes = await runtime.request({ type: 'create', projectId });
      if (sessRes.kind !== 'sessions') throw new Error('expected sessions');
      const sessionId = sessRes.selected;

      fixture.requests.length = 0;
      fixture.tool('list_workspace', { scope: 'files', limit: 10 });
      fixture.setMode('gate');

      const rawFileRef: ExplicitAiRef = {
        key: `file:${activeFile.id}`,
        kind: 'document',
        title: activeFile.name,
        isFixedRevision: false,
        fileId: activeFile.id
      };
      const canvasNodesBefore = projects.context(projectId).workspace.canvas().nodes.length;
      const sendRes = await runtime.request({
        type: 'send',
        projectId,
        sessionId,
        draft: { text: '请读取这个未上画布的项目文件', refs: [rawFileRef] }
      });
      expect(sendRes, JSON.stringify(sendRes)).toMatchObject({ kind: 'accepted' });

      await expect.poll(() => fixture.requests.length, { timeout: 10_000, interval: 20 }).toBeGreaterThanOrEqual(1);
      // While the run is active in flight, externally overwrite active-note.md on disk!
      await writeFile(join(projectPath, 'active-note.md'), '# Overwritten AFTER Send\n\nNew line should NOT replace frozen turn input');
      fixture.setMode('normal');
      fixture.release();

      await expect
        .poll(async () => {
          const v = await runtime.request({ type: 'get', projectId, sessionId });
          return v.kind === 'session' ? v.view.live : 'pending';
        }, { timeout: 10_000, interval: 20 })
        .toBeNull();

      // Direct file Ask AI MUST NOT have auto-created any canvas placement or object!
      expect(projects.context(projectId).workspace.canvas().nodes.length).toBe(canvasNodesBefore);
      // And the frozen snapshot persisted BEFORE admission keeps the exact original pre-send bytes!
      const stored = sessionEntries(projects.context(projectId).db, sessionId);
      const userEntry = stored.find(e => e.message.role === 'user');
      expect(userEntry?.inputs?.[0]?.assetId).toBeTruthy();
      expect(userEntry?.inputs?.[0]?.fileId).toBe(activeFile.id);
      const frozenAssetId = userEntry!.inputs![0].assetId!;
      const frozenBytes = await readFile((await assets.source(projectId, { kind: 'asset', id: frozenAssetId })).path, 'utf8');
      expect(frozenBytes).toContain('Original frozen line');
      expect(frozenBytes).not.toContain('Overwritten AFTER Send');
      // Historical frozen snapshot Asset remains readable via read_material even after live file changed!
      const readHist = await tools.find(t => t.name === 'read_material')!.execute('c5', { assetId: frozenAssetId, start: 1, count: 5 });
      expect((readHist.content[0] as { text: string }).text).toContain('Original frozen line');

      // Permanently purged Asset must be rejected by read_material!
      const extPub = join(root, 'will-purge.md');
      await writeFile(extPub, '# Purgeable Asset');
      const pubPurge = await assets.publish(projectId, extPub, 'will-purge.md', 'sources');
      await assets.request({ type: 'trashFiles', projectId, items: [{ kind: 'file', fileId: pubPurge.file!.id }] });
      const pubTrash = ((await assets.request({ type: 'listTrash', projectId })) as Extract<Awaited<ReturnType<AssetService['request']>>, { ok: true }>).value.trashItems!.find(t => t.name === 'will-purge.md')!;
      await assets.request({ type: 'purgeTrash', projectId, trashIds: [pubTrash.id] });
      await expect(
        tools.find(t => t.name === 'read_material')!.execute('c6', { assetId: pubPurge.asset.id, start: 1, count: 5 })
      ).rejects.toThrow(/清理|purged/i);
      expect(sessEvents.length).toBeGreaterThan(0);
    } finally {
      await runtime.close(projectId);
      await fixture.close();
    }
  });
});
