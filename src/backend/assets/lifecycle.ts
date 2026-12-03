import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  type AdoptBoundObject,
  type AdoptPreview,
  type AssetValue,
  type FileEntryRef,
  type FileOpOutcome,
  type ObjectTarget,
  ProjectFile,
  type ProtectionBlocker,
  type PurgeOutcome,
  type TrashItem
} from '../../shared/assets';
import { Asset, type WorkspaceAction } from '../../shared/projects';
import { ProjectError, transaction } from '../storage/database';
import {
  isInternalMaterial,
  isNestedProjectDir,
  isReservedTopDir,
  materialPath,
  normalizeRelPath,
  pathKey,
  projectPath,
  trashDirectory,
  trashEntryPath,
  validateSegment,
  within
} from '../storage/project-paths';
import type { ProjectService } from '../projects/service';
import type { AssetService } from './service';
import { hashFile, metadata } from './service';

export interface ActiveRunRef {
  runId: string;
  sessionId: string;
  objectIds: Set<string>;
  revisionIds: Set<string>;
  assetIds: Set<string>;
  fileIds: Set<string>;
}

export interface ActiveTaskInspector {
  runningAgentRuns(projectId: string): ActiveRunRef[];
  imageBusy(projectId: string): boolean;
}

export type OpenProjectContext = ReturnType<ProjectService['context']>;

export interface LifecycleHost {
  projects: ProjectService;
  assets: AssetService;
  activeTasks?: ActiveTaskInspector;
  markMutated(context: OpenProjectContext, paths: string[]): void;
  clearVerified(projectId: string, assetId: string): void;
  hasFrozenForProject(projectId: string): boolean;
  effectiveAsset(db: DatabaseSync, assetId: string): { asset: Asset; originalPath: string; purgedAt: number | null } | null;
  notifyEvent(projectId: string, kind: 'files-changed' | 'trash-changed'): void;
}

const statIfPresent = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

function relPrefixMatch(candidate: string, dirRel: string) {
  const c = pathKey(candidate);
  const p = pathKey(dirRel) + '/';
  return c.startsWith(p);
}

function remapPrefix(candidate: string, oldDir: string, newDir: string) {
  return newDir + candidate.slice(oldDir.length);
}

function activeProjectFiles(db: DatabaseSync) {
  return db
    .prepare(
      'SELECT f.* FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE m.trashed_at IS NULL AND m.purged_at IS NULL ORDER BY f.path'
    )
    .all()
    .map((r) => ProjectFile.parse(r));
}

function getActiveFile(db: DatabaseSync, fileId: string) {
  const row = db
    .prepare(
      'SELECT f.* FROM project_files f LEFT JOIN project_file_meta m ON m.file_id=f.id WHERE f.id=? AND m.trashed_at IS NULL AND m.purged_at IS NULL'
    )
    .get(fileId);
  if (!row) throw new ProjectError('invalid', '文件不存在或已在回收站/已清理');
  return ProjectFile.parse(row);
}

async function verifyAssetMatchesDisk(actualPath: string, asset: Asset): Promise<boolean> {
  try {
    const info = await lstat(actualPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== asset.bytes) return false;
    return (await hashFile(actualPath)) === asset.sha256;
  } catch {
    return false;
  }
}

async function assertRegularDirNoNestedProject(
  root: string,
  dirRel: string,
  knownProjectRoots: string[],
  checkDescendants = true
): Promise<string> {
  const clean = normalizeRelPath(dirRel, false);
  const actual = materialPath(root, clean);
  const info = await lstat(actual);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProjectError('invalid', `不是普通文件夹：${clean}`);
  }
  if (isNestedProjectDir(actual, root, knownProjectRoots)) {
    throw new ProjectError('invalid', `文件夹「${clean}」包含其他 Morpho 项目，已禁止操作`);
  }
  if (checkDescendants) {
    const walk = async (curActual: string, curRel: string) => {
      for (const entry of await readdir(curActual, { withFileTypes: true })) {
        const nextRel = `${curRel}/${entry.name}`;
        const nextActual = projectPath(root, nextRel);
        if (entry.isSymbolicLink()) {
          // Ensure symlink inside folder does not escape project or point to internal files.
          const real = projectPath(root, nextRel);
          if (isInternalMaterial(root, real)) throw new ProjectError('invalid', `文件夹包含内部保护链接：${nextRel}`);
          continue;
        }
        if (entry.isDirectory()) {
          if (entry.name.toLowerCase() === '.morpho' || isNestedProjectDir(nextActual, root, knownProjectRoots)) {
            throw new ProjectError('invalid', `文件夹「${clean}」包含其他 Morpho 项目或内部目录（${nextRel}），已禁止操作`);
          }
          await walk(nextActual, nextRel);
        }
      }
    };
    await walk(actual, clean);
  }
  return actual;
}

async function safeMoveBack(fromActual: string, toActual: string): Promise<boolean> {
  try {
    const caseOnlySame = process.platform === 'win32' && fromActual.toLowerCase() === toActual.toLowerCase() && fromActual !== toActual;
    if (!caseOnlySame) {
      const occupied = await statIfPresent(toActual);
      if (occupied) return false;
    }
    await rename(fromActual, toActual);
    return true;
  } catch {
    return false;
  }
}

async function safeDeleteTrashEntry(root: string, trashRelPath: string) {
  const actual = trashEntryPath(root, trashRelPath);
  const info = await statIfPresent(actual);
  if (!info) return;
  if (info.isSymbolicLink()) throw new ProjectError('invalid', '回收站条目为符号链接，拒绝删除');
  const removeRec = async (target: string, rel: string) => {
    const verified = trashEntryPath(root, rel);
    const st = await lstat(verified);
    if (st.isSymbolicLink()) throw new ProjectError('invalid', '回收站目录包含符号链接，拒绝删除');
    if (st.isDirectory()) {
      for (const entry of await readdir(verified, { withFileTypes: true })) {
        await removeRec(join(verified, entry.name), `${rel}/${entry.name}`);
      }
      await rmdir(verified);
    } else if (st.isFile()) {
      await unlink(verified);
    } else {
      throw new ProjectError('invalid', '回收站条目类型异常，拒绝删除');
    }
  };
  await removeRec(actual, trashRelPath);
  // Clean up empty UUID slot directory inside .morpho/trash
  const slotRel = trashRelPath.split('/').slice(0, 3).join('/');
  try {
    const slotActual = projectPath(root, slotRel);
    if (within(slotActual, trashDirectory(root)) && pathKey(slotActual) !== pathKey(trashDirectory(root))) {
      await rmdir(slotActual);
    }
  } catch {
    /* Ignore if slot is non-empty or already removed */
  }
}

function findAssetsAtPath(db: DatabaseSync, relPath: string, prefixMode = false) {
  const rows = db
    .prepare(
      'SELECT a.*, s.current_path AS currentPath, s.purged_at AS purgedAt FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE s.purged_at IS NULL'
    )
    .all();
  const out: Array<{ asset: Asset; originalPath: string; effectivePath: string }> = [];
  for (const r of rows) {
    const originalPath = String(r.path);
    const effectivePath = r.currentPath ? String(r.currentPath) : originalPath;
    if (prefixMode ? relPrefixMatch(effectivePath, relPath) : pathKey(effectivePath) === pathKey(relPath)) {
      out.push({
        asset: Asset.parse({
          id: r.id,
          path: effectivePath,
          ownership: r.ownership,
          mime: r.mime,
          bytes: r.bytes,
          sha256: r.sha256
        }),
        originalPath,
        effectivePath
      });
    }
  }
  return out;
}

export function checkProtection(
  host: LifecycleHost,
  p: OpenProjectContext,
  query: {
    mode: 'trash-file' | 'trash-object' | 'purge-file' | 'purge-object';
    fileIds?: string[];
    assetIds?: string[];
    objectIds?: string[];
  }
): ProtectionBlocker[] {
  const blockers: ProtectionBlocker[] = [];
  const seen = new Set<string>();
  const add = (b: ProtectionBlocker) => {
    const key = `${b.kind}:${b.id ?? ''}:${b.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      blockers.push(b);
    }
  };

  const fileIds = new Set(query.fileIds ?? []);
  const assetIds = new Set(query.assetIds ?? []);
  const objectIds = new Set(query.objectIds ?? []);

  // 1. Active objects & active placements (including hidden, fixed revisions, HTML entry/attachments)
  if (query.mode !== 'trash-object') {
    for (const fid of fileIds) {
      const objRows = p.db
        .prepare(
          `SELECT DISTINCT o.id, o.kind, json_extract(r.content,'$.title') AS title
           FROM objects o
           JOIN revisions r ON r.id = o.head_revision_id
           JOIN revision_files rf ON rf.revision_id = r.id
           WHERE o.active = 1 AND rf.file_id = ?`
        )
        .all(fid);
      for (const row of objRows) {
        add({
          kind: 'object',
          id: String(row.id),
          label: String(row.title || row.kind),
          reason: `活动内容「${String(row.title || row.kind)}」正在使用此文件`,
          nextStep: '请先将该内容移入回收站或重新关联到其他文件'
        });
      }
      const instRows = p.db
        .prepare(
          `SELECT DISTINCT i.id, o.id AS objectId, i.hidden, i.fixed_revision_id AS fixedRev, json_extract(r.content,'$.title') AS title
           FROM instances i
           JOIN objects o ON o.id = i.object_id
           JOIN revisions r ON r.id = COALESCE(i.fixed_revision_id, o.head_revision_id)
           JOIN revision_files rf ON rf.revision_id = r.id
           WHERE i.removed = 0 AND rf.file_id = ?`
        )
        .all(fid);
      for (const row of instRows) {
        add({
          kind: 'placement',
          id: String(row.id),
          label: String(row.title || '画布摆放'),
          reason: `${row.hidden ? '已隐藏的' : ''}${row.fixedRev ? '固定版本' : ''}画布摆放「${String(row.title || '')}」正在使用此文件`,
          nextStep: row.hidden ? '请先在隐藏面板处理或将该对象移入回收站' : '请先将对应对象移入回收站'
        });
      }
    }
    for (const aid of assetIds) {
      const objRows = p.db
        .prepare(
          `SELECT DISTINCT o.id, o.kind, ra.role, json_extract(r.content,'$.title') AS title
           FROM objects o
           JOIN revisions r ON r.id = o.head_revision_id
           JOIN revision_assets ra ON ra.revision_id = r.id
           WHERE o.active = 1 AND ra.asset_id = ?`
        )
        .all(aid);
      for (const row of objRows) {
        const isDelivery = String(row.kind) === 'deliverable' || String(row.role) === 'entry' || String(row.role).startsWith('attachment:');
        add({
          kind: 'object',
          id: String(row.id),
          label: String(row.title || row.kind),
          reason: isDelivery
            ? `活动交付物「${String(row.title || '交付物')}」依赖此文件（${String(row.role)}）`
            : `活动内容「${String(row.title || row.kind)}」引用此资产`,
          nextStep: '请先将对应内容移入回收站'
        });
      }
      const instRows = p.db
        .prepare(
          `SELECT DISTINCT i.id, i.hidden, i.fixed_revision_id AS fixedRev, ra.role, json_extract(r.content,'$.title') AS title
           FROM instances i
           JOIN objects o ON o.id = i.object_id
           JOIN revisions r ON r.id = COALESCE(i.fixed_revision_id, o.head_revision_id)
           JOIN revision_assets ra ON ra.revision_id = r.id
           WHERE i.removed = 0 AND ra.asset_id = ?`
        )
        .all(aid);
      for (const row of instRows) {
        add({
          kind: 'placement',
          id: String(row.id),
          label: String(row.title || '固定摆放'),
          reason: `${row.hidden ? '已隐藏的' : ''}${row.fixedRev ? '固定修订' : ''}画布摆放「${String(row.title || '')}」依赖此资产（${String(row.role)}）`,
          nextStep: '固定版本或隐藏摆放仍依赖此字节，请先处理对应对象'
        });
      }
    }
  }

  // 2. Executable Workspace Undo / Redo stack references
  if (query.mode !== 'trash-object') {
    const history = p.workspace.executableHistoryRefs();
    for (const fid of fileIds) {
      if (history.fileIds.has(fid)) {
        add({
          kind: 'undo',
          id: fid,
          label: '当前撤销/重做栈',
          reason: '当前工作台撤销/重做历史仍引用此文件',
          nextStep: '完成当前编辑并关闭重开项目后再清理，以免破坏撤销/重做'
        });
      }
    }
    for (const aid of assetIds) {
      if (history.assetIds.has(aid)) {
        add({
          kind: 'undo',
          id: aid,
          label: '当前撤销/重做栈',
          reason: '当前工作台撤销/重做历史仍引用此资产',
          nextStep: '完成当前编辑并关闭重开项目后再清理'
        });
      }
    }
    for (const oid of objectIds) {
      if (history.objectIds.has(oid)) {
        add({
          kind: 'undo',
          id: oid,
          label: '当前撤销/重做栈',
          reason: '当前工作台撤销/重做历史仍依赖此对象',
          nextStep: '完成当前编辑或重开项目后再永久清理'
        });
      }
    }
  }

  // 3. Running Agent runs & active frozen inputs
  const activeRuns = host.activeTasks?.runningAgentRuns(p.info.id) ?? [];
  if (activeRuns.length > 0) {
    let matchedSpecific = false;
    for (const run of activeRuns) {
      const hitObj = [...objectIds].some((id) => run.objectIds.has(id));
      const hitAsset = [...assetIds].some((id) => run.assetIds.has(id));
      const hitFile = [...fileIds].some((id) => run.fileIds.has(id));
      if (hitObj || hitAsset || hitFile) {
        matchedSpecific = true;
        add({
          kind: 'agent',
          id: run.runId,
          label: '运行中的 AI 会话',
          reason: '正在运行的 AI 任务正在使用此冻结输入或资料',
          nextStep: '请等待当前 AI 运行结束或停止后再操作'
        });
      }
    }
    // For destructive permanent purge during an active run, block narrowly while run is in flight.
    if (!matchedSpecific && (query.mode === 'purge-file' || query.mode === 'purge-object')) {
      add({
        kind: 'agent',
        id: activeRuns[0].runId,
        label: '运行中的 AI 会话',
        reason: '当前项目有 AI 会话正在运行，运行期间暂不允许永久清理回收站',
        nextStep: '请等待当前运行结束或停止后再永久清理'
      });
    }
  }
  if ((query.mode === 'trash-file' || query.mode === 'purge-file') && host.hasFrozenForProject(p.info.id)) {
    // Active frozen temp copies only last for an active run or explicit reader freeze; protect during purge.
    if (query.mode === 'purge-file') {
      add({
        kind: 'frozen',
        label: '临时冻结输入',
        reason: '当前存在未释放的临时冻结资料副本',
        nextStep: '请释放冻结输入或结束当前阅读/运行后再永久清理'
      });
    }
  }

  // 4. Pending / approved unresolved ImageOperations, image_operation_refs, unmaterialized attempts, imageRescue
  const opRefs = p.db
    .prepare(
      `SELECT DISTINCT o.id AS opId, o.status, r.assetId, r.objectId, r.revisionId
       FROM image_operations o
       JOIN image_operation_refs r ON r.operationId = o.id
       WHERE o.projectId = ? AND (
         o.status = 'pending' OR (
           o.status = 'approved' AND EXISTS (
             SELECT 1 FROM image_slots s
             LEFT JOIN image_attempts a ON a.id = (SELECT id FROM image_attempts WHERE slotId = s.id ORDER BY rowid DESC LIMIT 1)
             LEFT JOIN image_results res ON res.attemptId = a.id
             WHERE s.operationId = o.id AND s.cancelled = 0 AND res.attemptId IS NULL AND (a.id IS NULL OR a.remote != 'failed')
           )
         )
       )`
    )
    .all(p.info.id);
  for (const ref of opRefs) {
    if (assetIds.has(String(ref.assetId)) || objectIds.has(String(ref.objectId))) {
      add({
        kind: 'image',
        id: String(ref.opId),
        label: '待处理/进行中的生图任务',
        reason: `图像任务（${String(ref.status)}）引用了此参考素材或对象`,
        nextStep: '请先等待生图任务完成、恢复保存或取消该任务'
      });
    }
  }
  // Check unmaterialized attempts (pre-allocated assetId/objectId)
  const pendingAttempts = p.db
    .prepare(
      `SELECT a.id, a.assetId, a.objectId, a.remote
       FROM image_attempts a
       JOIN image_slots s ON s.id = a.slotId
       JOIN image_operations o ON o.id = s.operationId
       LEFT JOIN image_results r ON r.attemptId = a.id
       WHERE o.projectId = ? AND r.attemptId IS NULL AND a.remote != 'failed'`
    )
    .all(p.info.id);
  for (const att of pendingAttempts) {
    if (assetIds.has(String(att.assetId)) || objectIds.has(String(att.objectId))) {
      add({
        kind: 'image',
        id: String(att.id),
        label: '未落盘的生图回执',
        reason: `存在尚未物化的付费生图回执（${String(att.remote)}）`,
        nextStep: '请先查询或恢复该生图任务结果'
      });
    }
  }
  if (p.imageRescue.size > 0 && (query.mode === 'purge-file' || query.mode === 'purge-object' || [...assetIds, ...objectIds].some((id) => p.imageRescue.has(id)))) {
    add({
      kind: 'image',
      label: '待抢救图像数据',
      reason: '当前项目仍有未落盘的待抢救图像结果，暂不允许清理',
      nextStep: '请先重试保存或抢救导出待恢复图像'
    });
  }
  if ((query.mode === 'purge-file' || query.mode === 'purge-object') && host.activeTasks?.imageBusy(p.info.id)) {
    add({
      kind: 'image',
      label: '运行中的图像任务',
      reason: '图像任务正在执行中，执行期间暂不允许永久清理',
      nextStep: '请等待当前图像任务暂停或结束后再永久清理'
    });
  }

  return blockers;
}

export async function createFolderOp(host: LifecycleHost, projectId: string, parentDir: string, name: string): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const cleanParent = normalizeRelPath(parentDir, true);
  const cleanName = validateSegment(name);
  const known = host.projects.knownProjectPaths(projectId);
  if (cleanParent) {
    await assertRegularDirNoNestedProject(root, cleanParent, known, false);
  }
  const targetRel = cleanParent ? `${cleanParent}/${cleanName}` : cleanName;
  const actual = materialPath(root, targetRel);
  if (await statIfPresent(actual)) {
    throw new ProjectError('invalid', `已存在同名文件或文件夹：${targetRel}`);
  }
  await mkdir(actual);
  if (host.projects.context(projectId) !== p) throw new ProjectError('closed', '项目已关闭');
  host.markMutated(p, [targetRel]);
  host.notifyEvent(projectId, 'files-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  return { createdPath: targetRel, files: scanned.files, directories: scanned.directories };
}

export async function renameEntryOp(
  host: LifecycleHost,
  projectId: string,
  kind: 'file' | 'directory',
  fileId: string | undefined,
  dirPath: string | undefined,
  newName: string
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const cleanName = validateSegment(newName);
  const known = host.projects.knownProjectPaths(projectId);

  if (kind === 'file') {
    if (!fileId) throw new ProjectError('invalid', '缺少文件 ID');
    const file = getActiveFile(p.db, fileId);
    if (file.status === 'missing') throw new ProjectError('invalid', `文件缺失，无法重命名：${file.path}`);
    const parent = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    const newRel = parent ? `${parent}/${cleanName}` : cleanName;
    if (newRel === file.path) {
      const scanned = await host.assets.scanDetailed(projectId);
      return { file, files: scanned.files, directories: scanned.directories };
    }
    const isCaseOnly = process.platform === 'win32' && pathKey(file.path) === pathKey(newRel);
    const oldActual = materialPath(root, file.path);
    const newActual = materialPath(root, newRel);
    const oldInfo = await lstat(oldActual);
    if (oldInfo.isSymbolicLink() || !oldInfo.isFile()) throw new ProjectError('invalid', '只能重命名项目内的普通文件');
    if (!isCaseOnly) {
      if (await statIfPresent(newActual)) throw new ProjectError('invalid', `目标已存在：${newRel}`);
      const conflict = activeProjectFiles(p.db).find((f) => f.id !== file.id && pathKey(f.path) === pathKey(newRel));
      if (conflict) throw new ProjectError('invalid', `目标路径已被已登记文件占用：${newRel}`);
    }
    // Check which assets currently live at old path and STILL match their exact immutable bytes.
    const candidates = findAssetsAtPath(p.db, file.path, false);
    const verifiedAssets: Array<{ asset: Asset; originalPath: string }> = [];
    for (const c of candidates) {
      if (await verifyAssetMatchesDisk(oldActual, c.asset)) {
        verifiedAssets.push({ asset: c.asset, originalPath: c.originalPath });
      }
    }
    const primaryAssetVerified = Boolean(file.assetId && verifiedAssets.some((v) => v.asset.id === file.assetId));

    await rename(oldActual, newActual);
    const afterInfo = await stat(newActual);
    if (host.projects.context(projectId) !== p) {
      await safeMoveBack(newActual, oldActual);
      throw new ProjectError('closed', '项目已关闭');
    }
    try {
      transaction(p.db, () => {
        p.db
          .prepare('UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,assetId=? WHERE id=?')
          .run(
            newRel,
            basename(newRel),
            extname(newRel).slice(1).toLowerCase(),
            afterInfo.size,
            afterInfo.mtimeMs,
            primaryAssetVerified ? file.assetId : null,
            file.id
          );
        p.db
          .prepare(
            'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime'
          )
          .run(file.id, afterInfo.ctimeMs);
        for (const v of verifiedAssets) {
          const nextPath = newRel === v.originalPath ? null : newRel;
          p.db
            .prepare(
              'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
            )
            .run(v.asset.id, nextPath);
          p.db.prepare('UPDATE asset_metadata SET mtime=?,ctime=? WHERE asset_id=?').run(afterInfo.mtimeMs, afterInfo.ctimeMs, v.asset.id);
          host.clearVerified(projectId, v.asset.id);
        }
      });
    } catch (error) {
      const reverted = await safeMoveBack(newActual, oldActual);
      const msg = reverted
        ? `重命名提交失败，已安全还原原文件位置：${error instanceof Error ? error.message : String(error)}`
        : `保存失败：文件已移动至 ${newRel}，但数据库提交失败且无法自动移回；${error instanceof Error ? error.message : String(error)}`;
      if (!reverted) host.projects.recordAssetFailure(projectId, newRel, msg);
      throw new ProjectError('storage', msg);
    }
    host.markMutated(p, [file.path, newRel]);
    host.notifyEvent(projectId, 'files-changed');
    const updated = getActiveFile(p.db, file.id);
    const scanned = await host.assets.scanDetailed(projectId);
    return { file: updated, files: scanned.files, directories: scanned.directories };
  }

  // Directory rename
  if (!dirPath) throw new ProjectError('invalid', '缺少文件夹路径');
  const oldRel = normalizeRelPath(dirPath, false);
  if (isReservedTopDir(oldRel)) throw new ProjectError('invalid', `项目标准目录「${oldRel}」不可重命名`);
  const parent = oldRel.includes('/') ? oldRel.slice(0, oldRel.lastIndexOf('/')) : '';
  const newRel = parent ? `${parent}/${cleanName}` : cleanName;
  if (newRel === oldRel) {
    const scanned = await host.assets.scanDetailed(projectId);
    return { files: scanned.files, directories: scanned.directories };
  }
  const outcome = await moveSingleDirectory(host, p, oldRel, newRel, known);
  if (!outcome.ok) throw new ProjectError('invalid', outcome.error ?? '重命名文件夹失败');
  host.notifyEvent(projectId, 'files-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  return { files: scanned.files, directories: scanned.directories, outcomes: [outcome] };
}

async function moveSingleDirectory(
  host: LifecycleHost,
  p: OpenProjectContext,
  oldRel: string,
  newRel: string,
  knownProjectRoots: string[]
): Promise<FileOpOutcome> {
  const root = p.info.path;
  if (isReservedTopDir(oldRel)) {
    return { ok: false, kind: 'directory', fromPath: oldRel, error: `项目标准目录「${oldRel}」不可移动或重命名` };
  }
  if (pathKey(oldRel) === pathKey(newRel) && oldRel === newRel) {
    return { ok: true, kind: 'directory', fromPath: oldRel, toPath: newRel };
  }
  if (relPrefixMatch(newRel, oldRel)) {
    return { ok: false, kind: 'directory', fromPath: oldRel, error: '不能将文件夹移动到其自身子目录中' };
  }
  const isCaseOnly = process.platform === 'win32' && pathKey(oldRel) === pathKey(newRel);
  let oldActual: string;
  let newActual: string;
  try {
    oldActual = await assertRegularDirNoNestedProject(root, oldRel, knownProjectRoots, true);
    newActual = materialPath(root, newRel);
  } catch (error) {
    return { ok: false, kind: 'directory', fromPath: oldRel, error: error instanceof Error ? error.message : String(error) };
  }
  if (!isCaseOnly) {
    if (await statIfPresent(newActual)) {
      return { ok: false, kind: 'directory', fromPath: oldRel, error: `目标位置已存在同名文件或文件夹：${newRel}` };
    }
    const existingFiles = activeProjectFiles(p.db);
    if (existingFiles.some((f) => pathKey(f.path) === pathKey(newRel) || relPrefixMatch(f.path, newRel))) {
      return { ok: false, kind: 'directory', fromPath: oldRel, error: `目标位置存在已登记路径冲突：${newRel}` };
    }
  }
  const descendantFiles = activeProjectFiles(p.db).filter((f) => relPrefixMatch(f.path, oldRel));
  const descendantAssets = findAssetsAtPath(p.db, oldRel, true);
  const verifiedAssetIds = new Set<string>();
  for (const a of descendantAssets) {
    try {
      const actualFile = materialPath(root, a.effectivePath);
      if (await verifyAssetMatchesDisk(actualFile, a.asset)) verifiedAssetIds.add(a.asset.id);
    } catch {
      /* ignore */
    }
  }

  await rename(oldActual, newActual);
  if (host.projects.context(p.info.id) !== p) {
    await safeMoveBack(newActual, oldActual);
    throw new ProjectError('closed', '项目已关闭');
  }
  const touchedPaths = [oldRel, newRel];
  try {
    transaction(p.db, () => {
      for (const f of descendantFiles) {
        const mapped = remapPrefix(f.path, oldRel, newRel);
        touchedPaths.push(f.path, mapped);
        const keepAsset = Boolean(f.assetId && verifiedAssetIds.has(f.assetId));
        p.db
          .prepare('UPDATE project_files SET path=?,assetId=? WHERE id=?')
          .run(mapped, keepAsset ? f.assetId : null, f.id);
      }
      for (const a of descendantAssets) {
        if (!verifiedAssetIds.has(a.asset.id)) continue;
        const mapped = remapPrefix(a.effectivePath, oldRel, newRel);
        const nextPath = mapped === a.originalPath ? null : mapped;
        p.db
          .prepare(
            'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
          )
          .run(a.asset.id, nextPath);
        host.clearVerified(p.info.id, a.asset.id);
      }
    });
  } catch (error) {
    const reverted = await safeMoveBack(newActual, oldActual);
    const msg = reverted
      ? `文件夹移动提交失败，已安全移回原位置：${error instanceof Error ? error.message : String(error)}`
      : `保存失败：文件夹已移至 ${newRel}，数据库提交失败且无法自动移回；${error instanceof Error ? error.message : String(error)}`;
    if (!reverted) host.projects.recordAssetFailure(p.info.id, newRel, msg);
    throw new ProjectError('storage', msg);
  }
  host.markMutated(p, touchedPaths);
  return { ok: true, kind: 'directory', fromPath: oldRel, toPath: newRel };
}

function pruneNestedItems(db: DatabaseSync, items: FileEntryRef[]): FileEntryRef[] {
  const dirs = items
    .filter((i): i is Extract<FileEntryRef, { kind: 'directory' }> => i.kind === 'directory')
    .map((d) => normalizeRelPath(d.dirPath, false));
  const keptDirs = dirs.filter((d) => !dirs.some((other) => other !== d && relPrefixMatch(d, other)));
  const out: FileEntryRef[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind === 'directory') {
      const clean = normalizeRelPath(item.dirPath, false);
      if (!keptDirs.includes(clean) || seen.has(`d:${pathKey(clean)}`)) continue;
      seen.add(`d:${pathKey(clean)}`);
      out.push({ kind: 'directory', dirPath: clean });
    } else {
      if (seen.has(`f:${item.fileId}`)) continue;
      const row = db.prepare('SELECT path FROM project_files WHERE id=?').get(item.fileId);
      if (row && keptDirs.some((d) => relPrefixMatch(String(row.path), d))) continue;
      seen.add(`f:${item.fileId}`);
      out.push(item);
    }
  }
  return out;
}

export async function moveEntriesOp(
  host: LifecycleHost,
  projectId: string,
  items: FileEntryRef[],
  targetDir: string
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const cleanTarget = normalizeRelPath(targetDir, true);
  const known = host.projects.knownProjectPaths(projectId);
  if (cleanTarget) {
    await assertRegularDirNoNestedProject(root, cleanTarget, known, false);
  }
  const normalizedItems = pruneNestedItems(p.db, items);
  const outcomes: FileOpOutcome[] = [];
  let anyChanged = false;

  for (const item of normalizedItems) {
    if (item.kind === 'file') {
      let file: ProjectFile;
      try {
        file = getActiveFile(p.db, item.fileId);
      } catch (error) {
        outcomes.push({ ok: false, kind: 'file', fromPath: item.fileId, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (file.status === 'missing') {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: '文件缺失，无法移动' });
        continue;
      }
      const newRel = cleanTarget ? `${cleanTarget}/${file.name}` : file.name;
      if (pathKey(file.path) === pathKey(newRel)) {
        outcomes.push({ ok: true, kind: 'file', fromPath: file.path, toPath: file.path });
        continue;
      }
      const oldActual = materialPath(root, file.path);
      const newActual = materialPath(root, newRel);
      const oldInfo = await statIfPresent(oldActual);
      if (!oldInfo || oldInfo.isSymbolicLink() || !oldInfo.isFile()) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: '源文件不存在或不是普通文件' });
        continue;
      }
      if (await statIfPresent(newActual)) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: `目标位置已存在同名文件：${newRel}` });
        continue;
      }
      if (activeProjectFiles(p.db).some((f) => f.id !== file.id && pathKey(f.path) === pathKey(newRel))) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: `目标路径已被已登记文件占用：${newRel}` });
        continue;
      }
      const candidates = findAssetsAtPath(p.db, file.path, false);
      const verifiedAssets: Array<{ asset: Asset; originalPath: string }> = [];
      for (const c of candidates) {
        if (await verifyAssetMatchesDisk(oldActual, c.asset)) verifiedAssets.push({ asset: c.asset, originalPath: c.originalPath });
      }
      const keepAsset = Boolean(file.assetId && verifiedAssets.some((v) => v.asset.id === file.assetId));
      try {
        await rename(oldActual, newActual);
        const afterInfo = await stat(newActual);
        if (host.projects.context(projectId) !== p) {
          await safeMoveBack(newActual, oldActual);
          throw new ProjectError('closed', '项目已关闭');
        }
        try {
          transaction(p.db, () => {
            p.db
              .prepare('UPDATE project_files SET path=?,name=?,bytes=?,mtime=?,assetId=? WHERE id=?')
              .run(newRel, basename(newRel), afterInfo.size, afterInfo.mtimeMs, keepAsset ? file.assetId : null, file.id);
            p.db
              .prepare(
                'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime'
              )
              .run(file.id, afterInfo.ctimeMs);
            for (const v of verifiedAssets) {
              const nextPath = newRel === v.originalPath ? null : newRel;
              p.db
                .prepare(
                  'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
                )
                .run(v.asset.id, nextPath);
              p.db.prepare('UPDATE asset_metadata SET mtime=?,ctime=? WHERE asset_id=?').run(afterInfo.mtimeMs, afterInfo.ctimeMs, v.asset.id);
              host.clearVerified(projectId, v.asset.id);
            }
          });
        } catch (dbErr) {
          const reverted = await safeMoveBack(newActual, oldActual);
          const msg = reverted
            ? `移动提交失败，已安全还原：${dbErr instanceof Error ? dbErr.message : String(dbErr)}`
            : `保存失败：文件已移动至 ${newRel}，但数据库提交失败且无法移回；${dbErr instanceof Error ? dbErr.message : String(dbErr)}`;
          if (!reverted) host.projects.recordAssetFailure(projectId, newRel, msg);
          outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: msg });
          continue;
        }
        host.markMutated(p, [file.path, newRel]);
        anyChanged = true;
        outcomes.push({ ok: true, kind: 'file', fromPath: file.path, toPath: newRel });
      } catch (ioErr) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: ioErr instanceof Error ? ioErr.message : String(ioErr) });
      }
    } else {
      const oldRel = normalizeRelPath(item.dirPath, false);
      const folderName = basename(oldRel);
      const newRel = cleanTarget ? `${cleanTarget}/${folderName}` : folderName;
      const res = await moveSingleDirectory(host, p, oldRel, newRel, known);
      if (res.ok && res.toPath !== res.fromPath) anyChanged = true;
      outcomes.push(res);
    }
  }
  if (anyChanged) host.notifyEvent(projectId, 'files-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  return { outcomes, files: scanned.files, directories: scanned.directories };
}

export async function resolveHostPathOp(
  host: LifecycleHost,
  projectId: string,
  kind: 'file' | 'directory',
  fileId?: string,
  dirPath?: string
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  if (kind === 'file') {
    if (!fileId) throw new ProjectError('invalid', '缺少文件 ID');
    const file = getActiveFile(p.db, fileId);
    const actual = materialPath(root, file.path);
    const st = await stat(actual);
    if (!st.isFile()) throw new ProjectError('invalid', '目标不是普通文件');
    return { path: actual, file };
  }
  const clean = normalizeRelPath(dirPath ?? '', true);
  if (!clean) return { path: root };
  const actual = await assertRegularDirNoNestedProject(root, clean, host.projects.knownProjectPaths(projectId), false);
  return { path: actual };
}

function findBoundActiveObjects(db: DatabaseSync, file: ProjectFile) {
  const rows = db
    .prepare(
      `SELECT DISTINCT o.id, o.kind, o.head_revision_id AS headRevId, o.row_version AS rowVersion,
              json_extract(r.content,'$.title') AS title
       FROM objects o
       JOIN revisions r ON r.id = o.head_revision_id
       LEFT JOIN revision_files rf ON rf.revision_id = r.id
       LEFT JOIN revision_assets ra ON ra.revision_id = r.id
       LEFT JOIN assets a ON a.id = ra.asset_id
       WHERE o.active = 1 AND (
         rf.file_id = ?
         OR (? IS NOT NULL AND ra.asset_id = ? AND a.ownership = 'user_file' AND NOT EXISTS (SELECT 1 FROM revision_files rf2 WHERE rf2.revision_id = r.id))
       )
       ORDER BY o.rowid`
    )
    .all(file.id, file.assetId, file.assetId);
  return rows.map((r) => ({
    objectId: String(r.id),
    kind: String(r.kind),
    headRevId: String(r.headRevId),
    rowVersion: Number(r.rowVersion),
    title: String(r.title || r.kind)
  }));
}

async function hasSurvivingSnapshotForHash(host: LifecycleHost, p: OpenProjectContext, sha256: string): Promise<string | undefined> {
  const rows = p.db
    .prepare("SELECT a.id FROM assets a LEFT JOIN asset_state s ON s.asset_id=a.id WHERE a.sha256=? AND a.ownership='snapshot' AND s.purged_at IS NULL")
    .all(sha256);
  for (const row of rows) {
    const found = host.effectiveAsset(p.db, String(row.id));
    if (!found || found.purgedAt !== null) continue;
    try {
      const actual = materialPath(p.info.path, found.asset.path, true);
      if (await verifyAssetMatchesDisk(actual, found.asset)) return found.asset.id;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export async function inspectAdoptOp(host: LifecycleHost, projectId: string, fileId: string): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const file = getActiveFile(p.db, fileId);
  const actual = materialPath(root, file.path);
  let bytes = file.bytes;
  let mime: string | undefined;
  let readable = false;
  let readError: string | undefined;
  let currentHash: string | undefined;
  try {
    const info = await stat(actual);
    if (!info.isFile()) throw new Error('目标不是普通文件');
    bytes = info.size;
    currentHash = await hashFile(actual);
    const meta = await metadata(actual, file.name);
    mime = meta.mime;
    readable = true;
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }

  const bound = findBoundActiveObjects(p.db, file);
  const fileMetaRow = p.db.prepare('SELECT adopted_asset_id FROM project_file_meta WHERE file_id=?').get(file.id);
  const adoptedAssetId = fileMetaRow?.adopted_asset_id ? String(fileMetaRow.adopted_asset_id) : undefined;
  const boundObjects: AdoptBoundObject[] = [];
  let hasOldSnapshot = false;

  for (const obj of bound) {
    const rev = p.workspace.revision(obj.headRevId);
    const primaryAssetRef = rev.assets.find((a) => a.role === 'entry') ?? rev.assets[0];
    let upToDate = false;
    let oldVersionAvailable = false;
    let oldAssetId: string | undefined;
    if (primaryAssetRef) {
      const found = host.effectiveAsset(p.db, primaryAssetRef.assetId);
      if (found && found.purgedAt === null) {
        if (currentHash && found.asset.sha256 === currentHash && (!adoptedAssetId || found.asset.id === adoptedAssetId)) {
          upToDate = true;
        } else {
          // Check if the old asset bytes are genuinely still readable (e.g. a surviving snapshot).
          const snapId =
            found.asset.ownership === 'snapshot' && (await verifyAssetMatchesDisk(materialPath(root, found.asset.path, true), found.asset))
              ? found.asset.id
              : await hasSurvivingSnapshotForHash(host, p, found.asset.sha256);
          if (snapId) {
            oldVersionAvailable = true;
            oldAssetId = snapId;
            hasOldSnapshot = true;
          }
        }
      }
    }
    boundObjects.push({
      objectId: obj.objectId,
      kind: obj.kind,
      title: obj.title,
      rowVersion: obj.rowVersion,
      upToDate,
      oldVersionAvailable,
      ...(oldAssetId ? { oldAssetId } : {})
    });
  }

  const adopt: AdoptPreview = {
    fileId: file.id,
    path: file.path,
    status: file.status,
    bytes,
    ...(mime ? { mime } : {}),
    readable,
    ...(readError ? { readError } : {}),
    boundObjects,
    hasOldSnapshot
  };
  return { adopt };
}

function compatibleMime(kind: string, mime: string) {
  if (kind === 'image') return mime.startsWith('image/');
  if (kind === 'document') return mime === 'application/pdf' || mime === 'text/markdown';
  if (kind === 'deliverable') return mime === 'text/html';
  return false;
}

export async function adoptVersionOp(
  host: LifecycleHost,
  projectId: string,
  fileId: string,
  targets: ObjectTarget[]
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const file = getActiveFile(p.db, fileId);
  if (file.status === 'missing') throw new ProjectError('invalid', '文件缺失，请先重新关联后再采用');
  const actual = materialPath(root, file.path);
  const info = await stat(actual);
  if (!info.isFile()) throw new ProjectError('invalid', '目标不是普通文件');
  const meta = await metadata(actual, file.name);
  const bound = findBoundActiveObjects(p.db, file);

  // If no objects are bound and no targets passed, just confirm current file version/index without creating objects or placements.
  if (bound.length === 0 && targets.length === 0) {
    transaction(p.db, () => {
      p.db
        .prepare("UPDATE project_files SET bytes=?,mtime=?,status='available' WHERE id=?")
        .run(info.size, info.mtimeMs, file.id);
      p.db
        .prepare(
          'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,adopted_asset_id=NULL'
        )
        .run(file.id, info.ctimeMs);
    });
    host.markMutated(p, [file.path]);
    host.notifyEvent(projectId, 'files-changed');
    const scanned = await host.assets.scanDetailed(projectId);
    return { file: getActiveFile(p.db, file.id), files: scanned.files, directories: scanned.directories };
  }

  if (targets.length === 0) {
    throw new ProjectError('invalid', '请明确选择要采用新版的内容对象');
  }

  // Validate all targets BEFORE persisting snapshot or committing!
  const targetObjects = targets.map((t) => {
    const obj = p.workspace.object(t.objectId);
    if (!obj.active) throw new ProjectError('invalid', `对象已不在活动列表：${t.objectId}`);
    if (obj.rowVersion !== t.expectedRowVersion) throw new ProjectError('conflict', '对象已有新版，请刷新后重试', t.expectedRowVersion, obj);
    if (!bound.some((b) => b.objectId === obj.id)) throw new ProjectError('invalid', `对象未绑定此文件：${t.objectId}`);
    if (!compatibleMime(obj.kind, meta.mime)) throw new ProjectError('invalid', `新文件内容类型（${meta.mime}）与对象类型（${obj.kind}）不兼容`);
    return { obj, target: t };
  });

  // Persist immutable snapshot of the adopted bytes (reuses existing snapshot if sha256 matches).
  const persisted = await host.assets.publish(projectId, actual, file.name, '.morpho/snapshots');
  if (host.projects.context(projectId) !== p) throw new ProjectError('closed', '项目已关闭');
  const adoptedAsset = persisted.asset;

  // Execute one atomic Workspace batch appending immutable revisions with real OCC and adopt_version provenance!
  const actions: WorkspaceAction[] = targetObjects.map(({ obj, target }) => {
    const prev = p.workspace.revision(obj.headRevisionId);
    const primaryRole = prev.assets.find((a) => a.role === 'entry')?.role ?? prev.assets[0]?.role ?? (obj.kind === 'deliverable' ? 'entry' : 'original');
    const otherAssets = prev.assets.filter((a) => a.role !== primaryRole);
    return {
      type: 'edit',
      objectId: obj.id,
      revisionId: randomUUID(),
      expectedRowVersion: target.expectedRowVersion,
      content: prev.content,
      assets: [{ assetId: adoptedAsset.id, role: primaryRole }, ...otherAssets],
      files: prev.files.length ? prev.files : [{ fileId: file.id, role: obj.kind === 'deliverable' ? 'entry' : 'source' }],
      inputs: [{ revisionId: prev.id, purpose: 'adopt_version', intent: 'derived_from' }]
    };
  });
  p.workspace.execute({ type: 'batch', actions });

  // Only mark file-level status 'available' when ALL active bound objects now use the adopted asset!
  const remainingOutdated = findBoundActiveObjects(p.db, file).some((b) => {
    const rev = p.workspace.revision(b.headRevId);
    const primary = rev.assets.find((a) => a.role === 'entry') ?? rev.assets[0];
    return primary?.assetId !== adoptedAsset.id;
  });

  transaction(p.db, () => {
    p.db
      .prepare('UPDATE project_files SET bytes=?,mtime=?,status=? WHERE id=?')
      .run(info.size, info.mtimeMs, remainingOutdated ? 'changed' : 'available', file.id);
    p.db
      .prepare(
        'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,?,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,adopted_asset_id=excluded.adopted_asset_id'
      )
      .run(file.id, info.ctimeMs, adoptedAsset.id);
  });

  host.markMutated(p, [file.path]);
  host.notifyEvent(projectId, 'files-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  return { file: getActiveFile(p.db, file.id), asset: adoptedAsset, files: scanned.files, directories: scanned.directories };
}

export async function relinkFileOp(
  host: LifecycleHost,
  projectId: string,
  fileId: string,
  options: { targetFileId?: string; externalPath?: string; targets?: ObjectTarget[] }
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const missingFile = getActiveFile(p.db, fileId);
  if (missingFile.status !== 'missing') throw new ProjectError('invalid', '仅缺失文件需要重新关联');
  if (!options.targetFileId && !options.externalPath) throw new ProjectError('invalid', '请选择项目内文件或导入外部文件');

  const bound = findBoundActiveObjects(p.db, missingFile);
  const selectedTargets = options.targets ?? bound.map((b) => ({ objectId: b.objectId, expectedRowVersion: b.rowVersion }));

  // Step 1: Determine target file path, metadata, sha256, and whether target already has an active ProjectFile row.
  let targetFile: ProjectFile;
  let targetAssetFromPublish: Asset | undefined;
  if (options.externalPath) {
    // External file MUST pass through existing publish pipeline into sources/!
    const published = await host.assets.publish(projectId, options.externalPath, basename(options.externalPath), 'sources');
    if (host.projects.context(projectId) !== p) throw new ProjectError('closed', '项目已关闭');
    if (!published.file) throw new ProjectError('invalid', '外部文件导入失败');
    targetFile = published.file;
    targetAssetFromPublish = published.asset;
  } else {
    targetFile = getActiveFile(p.db, options.targetFileId!);
    if (targetFile.id === missingFile.id) throw new ProjectError('invalid', '不能将缺失文件重新关联到自身');
    if (targetFile.status === 'missing') throw new ProjectError('invalid', '目标文件也处于缺失状态');
  }

  const targetActual = materialPath(root, targetFile.path);
  const targetInfo = await stat(targetActual);
  if (!targetInfo.isFile()) throw new ProjectError('invalid', '目标不是普通文件');
  const targetMeta = await metadata(targetActual, targetFile.name);
  const targetHash = targetAssetFromPublish?.sha256 ?? (await hashFile(targetActual));

  // Verify type compatibility with bound objects.
  for (const t of selectedTargets) {
    const obj = p.workspace.object(t.objectId);
    if (!obj.active) throw new ProjectError('invalid', `对象已不在活动列表：${t.objectId}`);
    if (obj.rowVersion !== t.expectedRowVersion) throw new ProjectError('conflict', '对象已有新版，请刷新后重试', t.expectedRowVersion, obj);
    if (!compatibleMime(obj.kind, targetMeta.mime)) {
      throw new ProjectError('invalid', `所选文件类型（${targetMeta.mime}）与对象「${obj.kind}」不兼容`);
    }
  }

  // Check if missing file had an original Asset and whether bytes match identically!
  const origAsset = missingFile.assetId ? host.effectiveAsset(p.db, missingFile.assetId) : null;
  const sameBytes = Boolean(origAsset && origAsset.purgedAt === null && origAsset.asset.sha256 === targetHash && origAsset.asset.bytes === targetInfo.size);

  if (sameBytes && origAsset) {
    // Identical fixed bytes! Restore the original Asset's verified location.
    const targetReferenced = Boolean(
      p.db.prepare('SELECT 1 FROM revision_files WHERE file_id=? LIMIT 1').get(targetFile.id)
    );
    if (!targetReferenced && !targetAssetFromPublish) {
      // Safe to fold unreferenced targetFile row into missingFile so missingFile keeps its ID and no duplicate active fileId exists!
      transaction(p.db, () => {
        p.db.prepare('DELETE FROM project_file_meta WHERE file_id=?').run(targetFile.id);
        p.db.prepare('DELETE FROM project_files WHERE id=?').run(targetFile.id);
        p.db
          .prepare("UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status='available',assetId=? WHERE id=?")
          .run(targetFile.path, targetFile.name, targetFile.type, targetInfo.size, targetInfo.mtimeMs, origAsset.asset.id, missingFile.id);
        p.db
          .prepare(
            'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,adopted_asset_id=NULL,trashed_at=NULL,purged_at=NULL'
          )
          .run(missingFile.id, targetInfo.ctimeMs);
        const nextAssetPath = targetFile.path === origAsset.originalPath ? null : targetFile.path;
        p.db
          .prepare(
            'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
          )
          .run(origAsset.asset.id, nextAssetPath);
        p.db.prepare('UPDATE asset_metadata SET mtime=?,ctime=? WHERE asset_id=?').run(targetInfo.mtimeMs, targetInfo.ctimeMs, origAsset.asset.id);
        host.clearVerified(projectId, origAsset.asset.id);
      });
      host.markMutated(p, [missingFile.path, targetFile.path]);
      host.notifyEvent(projectId, 'files-changed');
      const scanned = await host.assets.scanDetailed(projectId);
      return {
        relink: { sameBytes: true, fileId: missingFile.id, path: targetFile.path, assetId: origAsset.asset.id, updatedObjects: 0 },
        files: scanned.files,
        directories: scanned.directories
      };
    }

    // Target already has revision_files or was published as its own asset: keep targetFile as sole active fileId at targetFile.path,
    // restore origAsset location in asset_state, update selected active objects to bind targetFile, and retire missingFile!
    transaction(p.db, () => {
      const nextAssetPath = targetFile.path === origAsset.originalPath ? null : targetFile.path;
      p.db
        .prepare(
          'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
        )
        .run(origAsset.asset.id, nextAssetPath);
      p.db.prepare('UPDATE asset_metadata SET mtime=?,ctime=? WHERE asset_id=?').run(targetInfo.mtimeMs, targetInfo.ctimeMs, origAsset.asset.id);
      host.clearVerified(projectId, origAsset.asset.id);
    });
    const actions: WorkspaceAction[] = selectedTargets.map((t) => {
      const obj = p.workspace.object(t.objectId);
      const prev = p.workspace.revision(obj.headRevisionId);
      const primaryRole = prev.assets.find((a) => a.role === 'entry')?.role ?? prev.assets[0]?.role ?? (obj.kind === 'deliverable' ? 'entry' : 'original');
      const otherAssets = prev.assets.filter((a) => a.role !== primaryRole);
      return {
        type: 'edit',
        objectId: obj.id,
        revisionId: randomUUID(),
        expectedRowVersion: t.expectedRowVersion,
        content: prev.content,
        assets: [{ assetId: origAsset.asset.id, role: primaryRole }, ...otherAssets],
        files: [{ fileId: targetFile.id, role: obj.kind === 'deliverable' ? 'entry' : 'source' }],
        inputs: [{ revisionId: prev.id, purpose: 'relink', intent: 'derived_from' }]
      };
    });
    if (actions.length) p.workspace.execute({ type: 'batch', actions });
    retireMissingIfUnbound(p.db, missingFile);
    host.markMutated(p, [missingFile.path, targetFile.path]);
    host.notifyEvent(projectId, 'files-changed');
    const scanned = await host.assets.scanDetailed(projectId);
    return {
      relink: { sameBytes: true, fileId: targetFile.id, path: targetFile.path, assetId: origAsset.asset.id, updatedObjects: actions.length },
      files: scanned.files,
      directories: scanned.directories
    };
  }

  // Different bytes (or missing file had no prior asset): DO NOT alter historical Asset!
  // Bind active target objects via new immutable revisions pointing to targetFile (+ new snapshot/asset if needed).
  let newAssetId: string | undefined = targetAssetFromPublish?.id ?? targetFile.assetId ?? undefined;
  if (!newAssetId && selectedTargets.length > 0) {
    // Keep ordinary mutable file semantics: only attach asset if targetFile already has a matching one, or snapshot on adopt;
    // actually persisting a snapshot ensures clean metadata (width/height/pages) for the new revision without mutating old assets.
    const snap = await host.assets.publish(projectId, targetActual, targetFile.name, '.morpho/snapshots');
    if (host.projects.context(projectId) !== p) throw new ProjectError('closed', '项目已关闭');
    newAssetId = snap.asset.id;
  }

  const actions: WorkspaceAction[] = selectedTargets.map((t) => {
    const obj = p.workspace.object(t.objectId);
    const prev = p.workspace.revision(obj.headRevisionId);
    const primaryRole = prev.assets.find((a) => a.role === 'entry')?.role ?? prev.assets[0]?.role ?? (obj.kind === 'deliverable' ? 'entry' : 'original');
    const otherAssets = prev.assets.filter((a) => a.role !== primaryRole);
    return {
      type: 'edit',
      objectId: obj.id,
      revisionId: randomUUID(),
      expectedRowVersion: t.expectedRowVersion,
      content: prev.content,
      assets: newAssetId ? [{ assetId: newAssetId, role: primaryRole }, ...otherAssets] : otherAssets,
      files: [{ fileId: targetFile.id, role: obj.kind === 'deliverable' ? 'entry' : 'source' }],
      inputs: [{ revisionId: prev.id, purpose: 'relink', intent: 'derived_from' }]
    };
  });
  if (actions.length) p.workspace.execute({ type: 'batch', actions });
  retireMissingIfUnbound(p.db, missingFile);
  host.markMutated(p, [missingFile.path, targetFile.path]);
  host.notifyEvent(projectId, 'files-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  return {
    relink: {
      sameBytes: false,
      fileId: targetFile.id,
      path: targetFile.path,
      ...(newAssetId ? { assetId: newAssetId } : {}),
      updatedObjects: actions.length
    },
    files: scanned.files,
    directories: scanned.directories
  };
}

function retireMissingIfUnbound(db: DatabaseSync, missingFile: ProjectFile) {
  const stillBound = findBoundActiveObjects(db, missingFile).length > 0;
  if (stillBound) return;
  const now = Date.now();
  transaction(db, () => {
    db.prepare("UPDATE project_files SET path=?,status='missing' WHERE id=?").run(`.morpho/purged/relinked-${missingFile.id}/${missingFile.name}`, missingFile.id);
    db.prepare(
      'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,NULL,NULL,NULL,?) ON CONFLICT(file_id) DO UPDATE SET purged_at=excluded.purged_at'
    ).run(missingFile.id, now);
  });
}

export async function listTrashOp(host: LifecycleHost, projectId: string): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const rows = p.db
    .prepare("SELECT * FROM trash_items WHERE status IN ('trashed','purge_failed') ORDER BY deleted_at DESC, rowid DESC")
    .all();
  const trashItems: TrashItem[] = [];
  for (const row of rows) {
    const kind = String(row.kind) as 'object' | 'file';
    const trashPath = row.trash_path ? String(row.trash_path) : null;
    let missingFile: boolean | undefined;
    if (kind === 'file') {
      if (!trashPath) missingFile = true;
      else {
        try {
          const actual = trashEntryPath(root, trashPath);
          missingFile = !(await statIfPresent(actual));
        } catch {
          missingFile = true;
        }
      }
    }
    const state = JSON.parse(String(row.restore_state)) as { lastError?: string };
    trashItems.push({
      id: String(row.id),
      kind,
      targetId: String(row.target_id),
      name: String(row.name),
      itemType: String(row.item_type),
      originalPath: row.original_path ? String(row.original_path) : null,
      assetId: row.asset_id ? String(row.asset_id) : null,
      deletedAt: Number(row.deleted_at),
      status: String(row.status) as 'trashed' | 'purge_failed',
      ...(missingFile !== undefined ? { missingFile } : {}),
      ...(state.lastError ? { error: state.lastError } : {})
    });
  }
  return { trashItems };
}

type FileTrashRestoreState = {
  isDirectory?: boolean;
  fileId?: string;
  originalPath: string;
  assetId?: string | null;
  assetIds?: string[];
  bytes?: number;
  mtime?: number;
  ctime?: number | null;
  descendants?: Array<{ fileId: string; relPath: string; name: string; type: string; assetId: string | null; bytes: number; mtime: number }>;
  lastError?: string;
};

export async function trashFilesOp(host: LifecycleHost, projectId: string, items: FileEntryRef[]): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const known = host.projects.knownProjectPaths(projectId);
  const normalizedItems = pruneNestedItems(p.db, items);
  const outcomes: FileOpOutcome[] = [];
  let anyChanged = false;

  for (const item of normalizedItems) {
    if (item.kind === 'file') {
      let file: ProjectFile;
      try {
        file = getActiveFile(p.db, item.fileId);
      } catch (error) {
        outcomes.push({ ok: false, kind: 'file', fromPath: item.fileId, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const pathAssets = findAssetsAtPath(p.db, file.path, false).map((a) => a.asset.id);
      const assetIds = [...new Set([...(file.assetId ? [file.assetId] : []), ...pathAssets])];
      const blockers = checkProtection(host, p, { mode: 'trash-file', fileIds: [file.id], assetIds });
      if (blockers.length > 0) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: blockers[0].reason, blockers });
        continue;
      }
      const trashId = randomUUID();
      const trashRel = `.morpho/trash/${trashId}/${file.name}`;
      let movedPhysical = false;
      let actual: string | undefined;
      let trashActual: string | undefined;
      try {
        actual = materialPath(root, file.path);
        const existing = await statIfPresent(actual);
        if (existing) {
          if (existing.isSymbolicLink() || !existing.isFile()) {
            outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: '不能移入回收站：目标不是普通文件' });
            continue;
          }
          const tDir = trashDirectory(root);
          await mkdir(join(tDir, trashId), { recursive: true });
          trashActual = trashEntryPath(root, trashRel);
          await rename(actual, trashActual);
          movedPhysical = true;
        }
      } catch (error) {
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: error instanceof Error ? error.message : String(error) });
        continue;
      }

      if (host.projects.context(projectId) !== p) {
        if (movedPhysical && trashActual && actual) await safeMoveBack(trashActual, actual);
        throw new ProjectError('closed', '项目已关闭');
      }
      const now = Date.now();
      const metaRow = p.db.prepare('SELECT ctime FROM project_file_meta WHERE file_id=?').get(file.id);
      const restoreState: FileTrashRestoreState = {
        isDirectory: false,
        fileId: file.id,
        originalPath: file.path,
        assetId: file.assetId,
        assetIds,
        bytes: file.bytes,
        mtime: file.mtime,
        ctime: metaRow?.ctime != null ? Number(metaRow.ctime) : null
      };
      try {
        transaction(p.db, () => {
          p.db.prepare("UPDATE project_files SET path=?,status='missing' WHERE id=?").run(trashRel, file.id);
          p.db
            .prepare(
              'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,?,NULL) ON CONFLICT(file_id) DO UPDATE SET trashed_at=excluded.trashed_at'
            )
            .run(file.id, restoreState.ctime ?? null, now);
          p.db
            .prepare(
              "INSERT INTO trash_items(id,kind,target_id,name,item_type,original_path,trash_path,asset_id,restore_state,deleted_at,purged_at,status) VALUES(?,'file',?,?,?,?,?,?,?,?,NULL,'trashed')"
            )
            .run(trashId, file.id, file.name, file.type || 'file', file.path, movedPhysical ? trashRel : null, file.assetId, JSON.stringify(restoreState), now);
        });
      } catch (dbErr) {
        const reverted = movedPhysical && trashActual && actual ? await safeMoveBack(trashActual, actual) : false;
        const msg = reverted
          ? `移入回收站提交失败，已还原原文件：${dbErr instanceof Error ? dbErr.message : String(dbErr)}`
          : `保存失败：文件已移入 ${trashRel}，但数据库提交失败且无法自动移回；${dbErr instanceof Error ? dbErr.message : String(dbErr)}`;
        if (!reverted && movedPhysical) host.projects.recordAssetFailure(projectId, trashRel, msg);
        outcomes.push({ ok: false, kind: 'file', fromPath: file.path, error: msg });
        continue;
      }
      host.markMutated(p, [file.path]);
      anyChanged = true;
      outcomes.push({ ok: true, kind: 'file', fromPath: file.path, toPath: movedPhysical ? trashRel : undefined });
    } else {
      const dirRel = normalizeRelPath(item.dirPath, false);
      if (isReservedTopDir(dirRel)) {
        outcomes.push({ ok: false, kind: 'directory', fromPath: dirRel, error: `项目标准目录「${dirRel}」不可移入回收站` });
        continue;
      }
      let dirActual: string;
      try {
        dirActual = await assertRegularDirNoNestedProject(root, dirRel, known, true);
      } catch (error) {
        outcomes.push({ ok: false, kind: 'directory', fromPath: dirRel, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const descendants = activeProjectFiles(p.db).filter((f) => relPrefixMatch(f.path, dirRel));
      const descAssets = findAssetsAtPath(p.db, dirRel, true).map((a) => a.asset.id);
      const assetIds = [...new Set([...descendants.flatMap((f) => (f.assetId ? [f.assetId] : [])), ...descAssets])];
      const blockers = checkProtection(host, p, {
        mode: 'trash-file',
        fileIds: descendants.map((d) => d.id),
        assetIds
      });
      if (blockers.length > 0) {
        outcomes.push({ ok: false, kind: 'directory', fromPath: dirRel, error: blockers[0].reason, blockers });
        continue;
      }
      const trashId = randomUUID();
      const folderName = basename(dirRel);
      const trashRel = `.morpho/trash/${trashId}/${folderName}`;
      let trashActual: string;
      try {
        const tDir = trashDirectory(root);
        await mkdir(join(tDir, trashId), { recursive: true });
        trashActual = trashEntryPath(root, trashRel);
        await rename(dirActual, trashActual);
      } catch (error) {
        outcomes.push({ ok: false, kind: 'directory', fromPath: dirRel, error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (host.projects.context(projectId) !== p) {
        await safeMoveBack(trashActual, dirActual);
        throw new ProjectError('closed', '项目已关闭');
      }
      const now = Date.now();
      const restoreState: FileTrashRestoreState = {
        isDirectory: true,
        originalPath: dirRel,
        assetIds,
        descendants: descendants.map((d) => ({
          fileId: d.id,
          relPath: d.path.slice(dirRel.length + 1),
          name: d.name,
          type: d.type,
          assetId: d.assetId,
          bytes: d.bytes,
          mtime: d.mtime
        }))
      };
      try {
        transaction(p.db, () => {
          for (const d of descendants) {
            const subTrashPath = `${trashRel}/${d.path.slice(dirRel.length + 1)}`;
            p.db.prepare("UPDATE project_files SET path=?,status='missing' WHERE id=?").run(subTrashPath, d.id);
            p.db
              .prepare(
                'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,NULL,NULL,?,NULL) ON CONFLICT(file_id) DO UPDATE SET trashed_at=excluded.trashed_at'
              )
              .run(d.id, now);
          }
          p.db
            .prepare(
              "INSERT INTO trash_items(id,kind,target_id,name,item_type,original_path,trash_path,asset_id,restore_state,deleted_at,purged_at,status) VALUES(?,'file',?,?,?,?,?,NULL,?,?,NULL,'trashed')"
            )
            .run(trashId, trashId, folderName, 'folder', dirRel, trashRel, JSON.stringify(restoreState), now);
        });
      } catch (dbErr) {
        const reverted = await safeMoveBack(trashActual, dirActual);
        const msg = reverted
          ? `文件夹移入回收站提交失败，已还原：${dbErr instanceof Error ? dbErr.message : String(dbErr)}`
          : `保存失败：文件夹已移入 ${trashRel}，但数据库提交失败且无法移回；${dbErr instanceof Error ? dbErr.message : String(dbErr)}`;
        if (!reverted) host.projects.recordAssetFailure(projectId, trashRel, msg);
        outcomes.push({ ok: false, kind: 'directory', fromPath: dirRel, error: msg });
        continue;
      }
      host.markMutated(p, [dirRel, ...descendants.map((d) => d.path)]);
      anyChanged = true;
      outcomes.push({ ok: true, kind: 'directory', fromPath: dirRel, toPath: trashRel });
    }
  }
  if (anyChanged) {
    host.notifyEvent(projectId, 'files-changed');
    host.notifyEvent(projectId, 'trash-changed');
  }
  const scanned = await host.assets.scanDetailed(projectId);
  const trash = await listTrashOp(host, projectId);
  return { outcomes, files: scanned.files, directories: scanned.directories, trashItems: trash.trashItems };
}

export async function trashObjectsOp(host: LifecycleHost, projectId: string, items: ObjectTarget[]): Promise<AssetValue> {
  const p = host.projects.context(projectId);
  const outcomes: FileOpOutcome[] = [];
  let anyChanged = false;
  for (const item of items) {
    const blockers = checkProtection(host, p, { mode: 'trash-object', objectIds: [item.objectId] });
    if (blockers.length > 0) {
      outcomes.push({ ok: false, kind: 'object', fromPath: item.objectId, error: blockers[0].reason, blockers });
      continue;
    }
    try {
      p.workspace.trashObject(item.objectId, item.expectedRowVersion);
      anyChanged = true;
      outcomes.push({ ok: true, kind: 'object', fromPath: item.objectId });
    } catch (error) {
      outcomes.push({ ok: false, kind: 'object', fromPath: item.objectId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (anyChanged) host.notifyEvent(projectId, 'trash-changed');
  const trash = await listTrashOp(host, projectId);
  return { outcomes, trashItems: trash.trashItems };
}

async function suggestNonConflictingRelPath(root: string, db: DatabaseSync, relPath: string): Promise<string> {
  const parent = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  const base = basename(relPath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const activeSet = new Set(activeProjectFiles(db).map((f) => pathKey(f.path)));
  for (let i = 1; i < 1000; i++) {
    const candidate = parent ? `${parent}/${stem} (还原 ${i})${ext}` : `${stem} (还原 ${i})${ext}`;
    if (activeSet.has(pathKey(candidate))) continue;
    try {
      const actual = materialPath(root, candidate);
      if (!(await statIfPresent(actual))) return candidate;
    } catch {
      continue;
    }
  }
  return parent ? `${parent}/${stem}-${randomUUID().slice(0, 6)}${ext}` : `${stem}-${randomUUID().slice(0, 6)}${ext}`;
}

export async function restoreTrashOp(
  host: LifecycleHost,
  projectId: string,
  trashId: string,
  targetRelPath?: string
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const row = p.db.prepare("SELECT * FROM trash_items WHERE id=? AND status IN ('trashed','purge_failed')").get(trashId);
  if (!row) throw new ProjectError('invalid', '回收站中找不到可还原条目');
  const kind = String(row.kind) as 'object' | 'file';

  if (kind === 'object') {
    const { warnings } = p.workspace.restoreTrashedObject(trashId);
    host.notifyEvent(projectId, 'trash-changed');
    const trash = await listTrashOp(host, projectId);
    return { restore: { kind: 'object', warnings }, trashItems: trash.trashItems };
  }

  const state = JSON.parse(String(row.restore_state)) as FileTrashRestoreState;
  const trashPath = row.trash_path ? String(row.trash_path) : null;
  if (!trashPath) {
    throw new ProjectError('invalid', '回收站中已无可用文件字节，无法还原（不会构造占位文件）');
  }
  const trashActual = trashEntryPath(root, trashPath);
  const trashStat = await statIfPresent(trashActual);
  if (!trashStat || trashStat.isSymbolicLink()) {
    throw new ProjectError('invalid', '回收站中的物理文件已缺失或异常，无法还原');
  }

  const destRel = normalizeRelPath(targetRelPath ?? state.originalPath, false);
  const destActual = materialPath(root, destRel);
  const existingFiles = activeProjectFiles(p.db);
  const hasConflict =
    Boolean(await statIfPresent(destActual)) ||
    existingFiles.some((f) => pathKey(f.path) === pathKey(destRel) || (state.isDirectory && relPrefixMatch(f.path, destRel)));
  if (hasConflict) {
    const suggestedPath = await suggestNonConflictingRelPath(root, p.db, destRel);
    return {
      restore: {
        kind: 'file',
        conflict: true,
        suggestedPath,
        warnings: [`目标路径「${destRel}」已存在同名内容，请选择新位置/名称或取消`]
      }
    };
  }

  // Ensure parent directory exists safely within project root.
  const parentRel = destRel.includes('/') ? destRel.slice(0, destRel.lastIndexOf('/')) : '';
  if (parentRel) {
    await mkdir(materialPath(root, parentRel), { recursive: true });
  }

  await rename(trashActual, destActual);
  if (host.projects.context(projectId) !== p) {
    await safeMoveBack(destActual, trashActual);
    throw new ProjectError('closed', '项目已关闭');
  }

  const touchedPaths = [destRel];
  try {
    if (!state.isDirectory && state.fileId) {
      const restoredFileId = state.fileId;
      const afterInfo = await stat(destActual);
      // Verify whether restored bytes still match original asset sha256!
      let verifiedAssetId: string | null = null;
      let origAssetPath: string | null = null;
      if (state.assetId) {
        const found = host.effectiveAsset(p.db, state.assetId);
        if (found && found.purgedAt === null && (await verifyAssetMatchesDisk(destActual, found.asset))) {
          verifiedAssetId = found.asset.id;
          origAssetPath = found.originalPath;
        }
      }
      transaction(p.db, () => {
        p.db
          .prepare("UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status='available',assetId=? WHERE id=?")
          .run(destRel, basename(destRel), extname(destRel).slice(1).toLowerCase(), afterInfo.size, afterInfo.mtimeMs, verifiedAssetId, restoredFileId);
        p.db
          .prepare(
            'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,trashed_at=NULL,purged_at=NULL'
          )
          .run(restoredFileId, afterInfo.ctimeMs);
        if (verifiedAssetId) {
          const nextAssetPath = destRel === origAssetPath ? null : destRel;
          p.db
            .prepare(
              'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
            )
            .run(verifiedAssetId, nextAssetPath);
          p.db.prepare('UPDATE asset_metadata SET mtime=?,ctime=? WHERE asset_id=?').run(afterInfo.mtimeMs, afterInfo.ctimeMs, verifiedAssetId);
          host.clearVerified(projectId, verifiedAssetId);
        }
        p.db.prepare("UPDATE trash_items SET status='restored' WHERE id=?").run(trashId);
      });
    } else {
      // Directory restore: check each recorded descendant and remap paths + verified assets.
      const descendantUpdates: Array<{
        fileId: string;
        destPath: string;
        size: number;
        mtime: number;
        ctime: number;
        verifiedAssetId: string | null;
        origAssetPath: string | null;
      }> = [];
      for (const d of state.descendants ?? []) {
        const mapped = `${destRel}/${d.relPath}`;
        touchedPaths.push(mapped);
        const mappedActual = materialPath(root, mapped);
        const st = await statIfPresent(mappedActual);
        if (!st || !st.isFile()) continue;
        let verifiedAssetId: string | null = null;
        let origAssetPath: string | null = null;
        if (d.assetId) {
          const found = host.effectiveAsset(p.db, d.assetId);
          if (found && found.purgedAt === null && (await verifyAssetMatchesDisk(mappedActual, found.asset))) {
            verifiedAssetId = found.asset.id;
            origAssetPath = found.originalPath;
          }
        }
        descendantUpdates.push({
          fileId: d.fileId,
          destPath: mapped,
          size: st.size,
          mtime: st.mtimeMs,
          ctime: st.ctimeMs,
          verifiedAssetId,
          origAssetPath
        });
      }
      transaction(p.db, () => {
        for (const u of descendantUpdates) {
          p.db
            .prepare("UPDATE project_files SET path=?,bytes=?,mtime=?,status='available',assetId=? WHERE id=?")
            .run(u.destPath, u.size, u.mtime, u.verifiedAssetId, u.fileId);
          p.db
            .prepare(
              'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,?,NULL,NULL,NULL) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime,trashed_at=NULL,purged_at=NULL'
            )
            .run(u.fileId, u.ctime);
          if (u.verifiedAssetId) {
            const nextAssetPath = u.destPath === u.origAssetPath ? null : u.destPath;
            p.db
              .prepare(
                'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,?,NULL) ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path'
              )
              .run(u.verifiedAssetId, nextAssetPath);
            host.clearVerified(projectId, u.verifiedAssetId);
          }
        }
        p.db.prepare("UPDATE trash_items SET status='restored' WHERE id=?").run(trashId);
      });
    }
  } catch (dbErr) {
    const reverted = await safeMoveBack(destActual, trashActual);
    const msg = reverted
      ? `还原提交失败，文件已安全留回回收站：${dbErr instanceof Error ? dbErr.message : String(dbErr)}`
      : `保存失败：文件已还原至 ${destRel}，但数据库提交失败且无法移回回收站；${dbErr instanceof Error ? dbErr.message : String(dbErr)}`;
    if (!reverted) host.projects.recordAssetFailure(projectId, destRel, msg);
    throw new ProjectError('storage', msg);
  }

  // Clean up empty UUID slot directory
  const slotRel = trashPath.split('/').slice(0, 3).join('/');
  try {
    const slotActual = projectPath(root, slotRel);
    if (within(slotActual, trashDirectory(root)) && pathKey(slotActual) !== pathKey(trashDirectory(root))) {
      await rmdir(slotActual);
    }
  } catch {
    /* Ignore if slot is non-empty */
  }

  host.markMutated(p, touchedPaths);
  host.notifyEvent(projectId, 'files-changed');
  host.notifyEvent(projectId, 'trash-changed');
  const scanned = await host.assets.scanDetailed(projectId);
  const trash = await listTrashOp(host, projectId);
  return {
    restore: { kind: 'file', restoredPath: destRel },
    files: scanned.files,
    directories: scanned.directories,
    trashItems: trash.trashItems
  };
}

export async function purgeTrashOp(
  host: LifecycleHost,
  projectId: string,
  options: { trashIds?: string[]; emptyAll?: boolean }
): Promise<AssetValue> {
  const p = host.projects.context(projectId), root = p.info.path;
  const rows = options.emptyAll
    ? p.db.prepare("SELECT * FROM trash_items WHERE status IN ('trashed','purge_failed') ORDER BY deleted_at DESC").all()
    : (options.trashIds ?? []).flatMap((id) => {
        const r = p.db.prepare("SELECT * FROM trash_items WHERE id=? AND status IN ('trashed','purge_failed')").get(id);
        return r ? [r] : [];
      });

  const purgeOutcomes: PurgeOutcome[] = [];
  let anyChanged = false;

  for (const row of rows) {
    const trashId = String(row.id);
    const kind = String(row.kind) as 'object' | 'file';
    const name = String(row.name);

    if (kind === 'object') {
      const objectId = String(row.target_id);
      const blockers = checkProtection(host, p, { mode: 'purge-object', objectIds: [objectId] });
      if (blockers.length > 0) {
        purgeOutcomes.push({ trashId, name, outcome: 'protected', error: blockers[0].reason, blockers });
        continue;
      }
      try {
        p.workspace.purgeTrashedObject(trashId);
        anyChanged = true;
        purgeOutcomes.push({ trashId, name, outcome: 'purged' });
      } catch (error) {
        purgeOutcomes.push({ trashId, name, outcome: 'failed', error: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }

    // File / folder permanent purge
    const state = JSON.parse(String(row.restore_state)) as FileTrashRestoreState;
    const fileIds = state.isDirectory
      ? (state.descendants ?? []).map((d) => d.fileId)
      : state.fileId
        ? [state.fileId]
        : [];
    const assetIds = [...new Set([...(state.assetIds ?? []), ...(state.assetId ? [state.assetId] : [])])];
    const blockers = checkProtection(host, p, { mode: 'purge-file', fileIds, assetIds });
    if (blockers.length > 0) {
      purgeOutcomes.push({ trashId, name, outcome: 'protected', error: blockers[0].reason, blockers });
      continue;
    }

    const trashPath = row.trash_path ? String(row.trash_path) : null;
    if (trashPath) {
      try {
        await safeDeleteTrashEntry(root, trashPath);
        const slotRel = trashPath.split('/').slice(0, 3).join('/');
        const slotActual = projectPath(root, slotRel);
        if (within(slotActual, trashDirectory(root)) && pathKey(slotActual) !== pathKey(trashDirectory(root))) {
          await rmdir(slotActual).catch(() => undefined);
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        const nextState = { ...state, lastError: errMsg };
        try {
          transaction(p.db, () => {
            p.db
              .prepare("UPDATE trash_items SET status='purge_failed', restore_state=? WHERE id=?")
              .run(JSON.stringify(nextState), trashId);
          });
        } catch {
          /* ignore secondary error */
        }
        anyChanged = true;
        purgeOutcomes.push({ trashId, name, outcome: 'failed', error: `物理清理失败：${errMsg}` });
        continue;
      }
    }

    if (host.projects.context(projectId) !== p) throw new ProjectError('closed', '项目已关闭');
    const now = Date.now();
    try {
      transaction(p.db, () => {
        for (const fid of fileIds) {
          const fRow = p.db.prepare('SELECT name FROM project_files WHERE id=?').get(fid);
          const fName = fRow ? String(fRow.name) : 'file';
          p.db.prepare("UPDATE project_files SET path=?,status='missing' WHERE id=?").run(`.morpho/purged/${trashId}/${fid}-${fName}`, fid);
          p.db
            .prepare(
              'INSERT INTO project_file_meta(file_id,ctime,adopted_asset_id,trashed_at,purged_at) VALUES(?,NULL,NULL,NULL,?) ON CONFLICT(file_id) DO UPDATE SET trashed_at=NULL,purged_at=excluded.purged_at'
            )
            .run(fid, now);
        }
        // Mark non-snapshot assets whose bytes belonged strictly to this purged file as purged tombstones!
        for (const aid of assetIds) {
          const found = host.effectiveAsset(p.db, aid);
          if (!found || found.asset.ownership === 'snapshot' || found.asset.ownership === 'internal') continue;
          const belonged = state.isDirectory
            ? relPrefixMatch(found.asset.path, state.originalPath)
            : pathKey(found.asset.path) === pathKey(state.originalPath);
          if (belonged) {
            p.db
              .prepare(
                'INSERT INTO asset_state(asset_id,current_path,purged_at) VALUES(?,NULL,?) ON CONFLICT(asset_id) DO UPDATE SET current_path=NULL,purged_at=excluded.purged_at'
              )
              .run(aid, now);
            host.clearVerified(projectId, aid);
          }
        }
        p.db.prepare("UPDATE trash_items SET status='purged', purged_at=? WHERE id=?").run(now, trashId);
      });
      anyChanged = true;
      purgeOutcomes.push({ trashId, name, outcome: 'purged' });
    } catch (error) {
      purgeOutcomes.push({ trashId, name, outcome: 'failed', error: error instanceof Error ? error.message : String(error) });
    }
  }

  if (anyChanged) host.notifyEvent(projectId, 'trash-changed');
  const trash = await listTrashOp(host, projectId);
  return { purgeOutcomes, trashItems: trash.trashItems };
}
