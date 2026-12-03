import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, readdir, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Asset, type CanvasInstance } from '../../shared/projects';
import {
  TrashItem,
  type FailedTrashEntry,
  type ProtectedTrashEntry,
  type TrashTarget
} from '../../shared/assets';
import { ProjectError, transaction } from '../storage/database';
import {
  internalMaterialPaths,
  isInternalMaterial,
  materialPath,
  pathKey,
  projectPath,
  relativeDirectoryPath,
  safeEntryName,
  trashDirectory,
  trashEntryPath,
  within
} from '../storage/project-paths';
import type { ProjectService } from '../projects/service';

export type OpenProject = ReturnType<ProjectService['context']>;

export interface RuntimeProtection {
  objectIds?: Iterable<string>;
  revisionIds?: Iterable<string>;
  assetIds?: Iterable<string>;
  fileIds?: Iterable<string>;
  activeRuns?: number;
  activeImageJobs?: number;
  activePreviews?: Iterable<string>;
}

export interface ProtectionProvider {
  agent?: (projectId: string) => RuntimeProtection;
  images?: (projectId: string) => RuntimeProtection;
  previews?: (projectId: string) => Iterable<string>;
}

export class TrashConflictError extends Error {
  constructor(message: string, readonly suggestedPath: string) {
    super(message);
  }
}

export class TrashProtectedError extends Error {
  constructor(message: string, readonly protectedItems: ProtectedTrashEntry[]) {
    super(message);
  }
}

type SavedInstanceRestore = {
  instanceId: string;
  fixedRevisionId: string | null;
  geometry: CanvasInstance['geometry'];
  hidden: boolean;
  locked: boolean;
  sectionId: string | null;
  stackId: string | null;
};

type SavedDirFile = {
  fileId: string;
  originalPath: string;
  subPath: string;
  assetId: string | null;
  assetSha256: string | null;
};

type TrashRestoreState = {
  instances?: SavedInstanceRestore[];
  files?: SavedDirFile[];
};

const statIfPresent = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

export function effectiveAssetPath(db: DatabaseSync, assetId: string, fallbackPath: string): string {
  const row = db.prepare('SELECT current_path FROM asset_state WHERE asset_id=?').get(assetId);
  return row?.current_path ? String(row.current_path) : fallbackPath;
}

export function isAssetUnavailable(db: DatabaseSync, assetId: string): 'trashed' | 'purged' | null {
  const row = db.prepare('SELECT trashed_at,purged_at FROM asset_state WHERE asset_id=?').get(assetId);
  if (row?.purged_at !== null && row?.purged_at !== undefined) return 'purged';
  if (row?.trashed_at !== null && row?.trashed_at !== undefined) return 'trashed';
  return null;
}

export function isNestedProjectPath(root: string, actual: string, knownProjects: string[]): boolean {
  const actualKey = pathKey(actual);
  if (knownProjects.some(p => {
    if (pathKey(p) === pathKey(root)) return false;
    return within(actual, p) || within(p, actual);
  })) return true;
  if (actualKey !== pathKey(root)) {
    const subDb = lstatSync(`${actual}/.morpho/project.sqlite`, { throwIfNoEntry: false });
    if (subDb) return true;
  }
  return false;
}

export async function safeRemoveTrashTree(root: string, trashId: string): Promise<void> {
  const trashRoot = trashDirectory(root);
  const entryRoot = trashEntryPath(root, trashId);
  const removeNode = async (target: string) => {
    const info = await statIfPresent(target);
    if (!info) return;
    if (!within(target, trashRoot) || pathKey(target) === pathKey(trashRoot)) {
      throw new ProjectError('invalid', 'Refused to delete path outside project trash');
    }
    if (info.isSymbolicLink()) {
      await unlink(target);
      return;
    }
    const real = realpathSync(target);
    if (!within(real, trashRoot) || pathKey(real) === pathKey(trashRoot)) {
      throw new ProjectError('invalid', 'Trash entry resolves outside project trash');
    }
    if (info.isDirectory()) {
      for (const child of await readdir(target)) {
        await removeNode(`${target}/${child}`);
      }
      await rmdir(target);
      return;
    }
    await unlink(target);
  };
  await removeNode(entryRoot);
}

export function collectProtectionReasons(
  p: OpenProject,
  candidate: {
    objectIds: Set<string>;
    fileIds: Set<string>;
    assetIds: Set<string>;
  },
  mode: 'trash' | 'purge',
  inFlight: { fileIds: Set<string>; assetIds: Set<string> },
  providers?: ProtectionProvider
): string[] {
  const reasons = new Set<string>();
  const db = p.db;
  const { objectIds, fileIds, assetIds } = candidate;

  // 1. In-flight asset operations (freeze / read / publish)
  for (const id of fileIds) if (inFlight.fileIds.has(id)) reasons.add('该文件当前正被读取或冻结处理中');
  for (const id of assetIds) if (inFlight.assetIds.has(id)) reasons.add('该资产当前正被读取或冻结处理中');

  // 2. Active objects & fixed placements (including hidden objects & HTML deliverables/attachments)
  if (fileIds.size || assetIds.size) {
    const activeObjects = db
      .prepare('SELECT id,head_revision_id FROM objects WHERE active=1 AND trashed_at IS NULL AND purged_at IS NULL')
      .all();
    for (const row of activeObjects) {
      const objId = String(row.id);
      if (objectIds.has(objId)) continue;
      const revId = String(row.head_revision_id);
      const revFiles = db.prepare('SELECT file_id FROM revision_files WHERE revision_id=?').all(revId);
      const revAssets = db.prepare('SELECT asset_id FROM revision_assets WHERE revision_id=?').all(revId);
      const hitFile = revFiles.some(r => fileIds.has(String(r.file_id)));
      const hitAsset = revAssets.some(r => assetIds.has(String(r.asset_id)));
      if (hitFile || hitAsset) {
        const titleRow = db.prepare("SELECT json_extract(content,'$.title') AS title FROM revisions WHERE id=?").get(revId);
        const title = String(titleRow?.title ?? '未命名内容');
        reasons.add(`仍被活动内容「${title}」使用，请先移入回收站或解除关联后再处理`);
      }
    }
    const fixedInstances = db
      .prepare('SELECT id,object_id,fixed_revision_id FROM instances WHERE removed=0 AND fixed_revision_id IS NOT NULL')
      .all();
    for (const inst of fixedInstances) {
      if (objectIds.has(String(inst.object_id))) continue;
      const revId = String(inst.fixed_revision_id);
      const revAssets = db.prepare('SELECT asset_id,role FROM revision_assets WHERE revision_id=?').all(revId);
      if (revAssets.some(r => assetIds.has(String(r.asset_id)))) {
        const titleRow = db.prepare("SELECT json_extract(content,'$.title') AS title FROM revisions WHERE id=?").get(revId);
        reasons.add(`仍被固定版本或交付摆放「${String(titleRow?.title ?? '未命名')}」使用`);
      }
    }
  }

  // 3. Current in-memory Undo / Redo stack (protects files/assets needed by undo/redo; stale entries of an already-trashed object do not block purging that object itself)
  const undoProtected = p.workspace.undoProtectedEntities();
  if (fileIds.size || assetIds.size) {
    for (const objId of undoProtected.objectIds) {
      if (objectIds.has(objId)) continue;
      const revRows = db.prepare('SELECT id FROM revisions WHERE object_id=?').all(objId);
      for (const rev of revRows) {
        const revId = String(rev.id);
        const hitFile = db.prepare('SELECT file_id FROM revision_files WHERE revision_id=?').all(revId).some(r => fileIds.has(String(r.file_id)));
        const hitAsset = db.prepare('SELECT asset_id FROM revision_assets WHERE revision_id=?').all(revId).some(r => assetIds.has(String(r.asset_id)));
        if (hitFile || hitAsset) {
          reasons.add('仍被当前画布撤销/重做历史引用');
          break;
        }
      }
    }
  }

  // 4. Pending / approved / unsettled ImageOperations & rescue data
  const activeOps = db
    .prepare(
      `SELECT id FROM image_operations WHERE projectId=? AND (
        status='pending' OR (status='approved' AND EXISTS(
          SELECT 1 FROM image_slots s
          LEFT JOIN image_attempts a ON a.id=(SELECT id FROM image_attempts WHERE slotId=s.id ORDER BY rowid DESC LIMIT 1)
          LEFT JOIN image_results r ON r.attemptId=a.id
          WHERE s.operationId=image_operations.id AND s.cancelled=0 AND r.attemptId IS NULL AND (a.id IS NULL OR a.remote!='failed')
        ))
      )`
    )
    .all(p.info.id);
  for (const op of activeOps) {
    const opId = String(op.id);
    const refs = db.prepare('SELECT assetId,objectId,revisionId FROM image_operation_refs WHERE operationId=?').all(opId);
    for (const ref of refs) {
      if (assetIds.has(String(ref.assetId)) || objectIds.has(String(ref.objectId))) {
        reasons.add('仍被待确认或进行中的图像生成任务引用');
      }
    }
    const attempts = db
      .prepare(
        `SELECT a.assetId,a.objectId FROM image_attempts a
         JOIN image_slots s ON s.id=a.slotId
         LEFT JOIN image_results r ON r.attemptId=a.id
         WHERE s.operationId=? AND r.attemptId IS NULL AND a.remote!='failed'`
      )
      .all(opId);
    for (const att of attempts) {
      if (assetIds.has(String(att.assetId)) || objectIds.has(String(att.objectId))) {
        reasons.add('仍被未决图像生成结果或恢复记录引用');
      }
    }
  }
  if (p.imageRescue.size) {
    for (const entry of p.imageRescue.values()) {
      const text = JSON.stringify(entry.fact ?? {});
      const matched =
        [...assetIds].some(id => text.includes(id)) ||
        [...objectIds].some(id => text.includes(id));
      if (matched || mode === 'purge') {
        reasons.add('项目存在待抢救的图像数据，请先恢复保存或抢救后再清理');
        break;
      }
    }
  }

  // 5. Running / awaiting_approval Agent Runs (DB + live in-memory)
  const activeRuns = db
    .prepare(
      `SELECT r.id,r.sessionId FROM runs r JOIN sessions s ON s.id=r.sessionId
       WHERE s.projectId=? AND r.status IN ('running','awaiting_approval')`
    )
    .all(p.info.id);
  for (const run of activeRuns) {
    const entries = db
      .prepare('SELECT payload FROM session_entries WHERE sessionId=? AND runId=?')
      .all(String(run.sessionId), String(run.id));
    for (const e of entries) {
      const payload = String(e.payload);
      const hit =
        [...objectIds].some(id => payload.includes(id)) ||
        [...fileIds].some(id => payload.includes(id)) ||
        [...assetIds].some(id => payload.includes(id));
      if (hit) {
        reasons.add('仍被进行中或等待确认的 AI 会话任务引用');
        break;
      }
    }
  }

  // 6. Live in-memory providers (AgentRuntime, ImageService, active HTML previews)
  const agentLive = providers?.agent?.(p.info.id);
  if (agentLive) {
    const hitObj = [...objectIds].some(id => agentLive.objectIds && [...agentLive.objectIds].includes(id));
    const hitFile = [...fileIds].some(id => agentLive.fileIds && [...agentLive.fileIds].includes(id));
    const hitAsset = [...assetIds].some(id => agentLive.assetIds && [...agentLive.assetIds].includes(id));
    if (hitObj || hitFile || hitAsset) {
      reasons.add('仍被正在运行的 AI 任务冻结引用');
    } else if (mode === 'purge' && (agentLive.activeRuns ?? 0) > 0) {
      reasons.add('当前有正在运行的 AI 任务，请等待完成后再永久清理');
    }
  }
  const imageLive = providers?.images?.(p.info.id);
  if (imageLive) {
    const hitObj = [...objectIds].some(id => imageLive.objectIds && [...imageLive.objectIds].includes(id));
    const hitAsset = [...assetIds].some(id => imageLive.assetIds && [...imageLive.assetIds].includes(id));
    if (hitObj || hitAsset) {
      reasons.add('仍被正在执行的图像任务使用');
    } else if (mode === 'purge' && (imageLive.activeImageJobs ?? 0) > 0) {
      reasons.add('当前有正在执行的后台图像任务，请等待完成后再永久清理');
    }
  }
  const activePreviews = providers?.previews?.(p.info.id);
  if (activePreviews && assetIds.size) {
    const previewSet = new Set(activePreviews);
    if ([...assetIds].some(id => previewSet.has(id))) {
      reasons.add('仍被已打开的交付物安全预览窗口使用');
    }
  }

  return [...reasons];
}

export function listTrashItems(p: OpenProject): TrashItem[] {
  const rows = p.db
    .prepare('SELECT id,kind,target_id,title,item_type,original_path,trash_path,asset_id,bytes,deleted_at,state,last_error FROM trash_items ORDER BY deleted_at DESC, rowid DESC')
    .all();
  return rows.map(row => {
    const kind = String(row.kind) as 'file' | 'directory' | 'object';
    const itemType = String(row.item_type);
    const hasThumb =
      (kind === 'file' && ['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'gif', 'avif'].includes(itemType.toLowerCase()) && Boolean(row.trash_path)) ||
      (kind === 'object' && itemType === 'image' && Boolean(row.asset_id));
    return TrashItem.parse({
      id: String(row.id),
      kind,
      targetId: String(row.target_id),
      title: String(row.title),
      itemType,
      originalPath: row.original_path ? String(row.original_path) : null,
      assetId: row.asset_id ? String(row.asset_id) : null,
      bytes: row.bytes !== null && row.bytes !== undefined ? Number(row.bytes) : null,
      deletedAt: Number(row.deleted_at),
      state: String(row.state),
      lastError: row.last_error ? String(row.last_error) : null,
      hasThumb
    });
  });
}

async function suggestNonConflictingPath(root: string, db: DatabaseSync, relPath: string): Promise<string> {
  const parent = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
  const name = basename(relPath);
  const ext = extname(name);
  const stem = ext ? basename(name, ext) : name;
  const activeFiles = new Set(
    db.prepare("SELECT path FROM project_files WHERE status NOT IN ('trashed','purged')").all().map(r => pathKey(String(r.path)))
  );
  const activeAssets = new Set(
    db.prepare('SELECT current_path FROM asset_state WHERE current_path IS NOT NULL').all().map(r => pathKey(String(r.current_path)))
  );
  for (let i = 1; i < 10_000; i++) {
    const candidateName = `${stem} (${i})${ext}`;
    const candidateRel = parent ? `${parent}/${candidateName}` : candidateName;
    const key = pathKey(candidateRel);
    if (activeFiles.has(key) || activeAssets.has(key)) continue;
    try {
      const actual = materialPath(root, candidateRel, false);
      if (!(await statIfPresent(actual))) return candidateRel;
    } catch {
      continue;
    }
  }
  return `${relPath}-${randomUUID().slice(0, 6)}`;
}

export async function trashTarget(params: {
  project: OpenProject;
  target: TrashTarget;
  knownProjects: string[];
  hashFile: (path: string) => Promise<string>;
  inFlight: { fileIds: Set<string>; assetIds: Set<string> };
  providers?: ProtectionProvider;
  onPathMutated: (paths: string[]) => void;
  recordAssetFailure: (path: string, message: string) => void;
}): Promise<TrashItem> {
  const { project: p, target, knownProjects, hashFile, inFlight, providers, onPathMutated, recordAssetFailure } = params;
  const root = p.info.path;
  const db = p.db;
  const now = Date.now();

  if (target.kind === 'object') {
    const objRow = db.prepare('SELECT id,kind,head_revision_id,row_version,active,trashed_at,purged_at FROM objects WHERE id=?').get(target.objectId);
    if (!objRow || !objRow.active || objRow.trashed_at !== null || objRow.purged_at !== null) {
      throw new ProjectError('invalid', '目标内容对象不存在或已在回收站中');
    }
    const rev = p.workspace.revision(String(objRow.head_revision_id));
    const reasons = collectProtectionReasons(
      p,
      { objectIds: new Set([target.objectId]), fileIds: new Set(), assetIds: new Set() },
      'trash',
      inFlight,
      providers
    );
    if (reasons.length) {
      throw new TrashProtectedError(reasons[0], [{ id: target.objectId, title: rev.content.title || String(objRow.kind), reasons }]);
    }
    const trashId = randomUUID();
    const changedInstances: Array<{ id: string; rowVersion: number }> = [];
    const changedGroups: Array<{ id: string; rowVersion: number }> = [];
    let newObjectVersion = Number(objRow.row_version) + 1;
    transaction(db, () => {
      const instRows = db
        .prepare('SELECT id,fixed_revision_id,geometry,hidden,locked,sectionId,stackId,row_version FROM instances WHERE object_id=? AND removed=0')
        .all(target.objectId);
      const savedInstances: SavedInstanceRestore[] = instRows.map(r => ({
        instanceId: String(r.id),
        fixedRevisionId: r.fixed_revision_id ? String(r.fixed_revision_id) : null,
        geometry: JSON.parse(String(r.geometry)) as CanvasInstance['geometry'],
        hidden: Boolean(r.hidden),
        locked: Boolean(r.locked),
        sectionId: r.sectionId ? String(r.sectionId) : null,
        stackId: r.stackId ? String(r.stackId) : null
      }));
      const touchedGroups = new Set<string>();
      const touchedStacks = new Set<string>();
      for (const inst of savedInstances) {
        if (inst.sectionId) touchedGroups.add(inst.sectionId);
        if (inst.stackId) {
          touchedGroups.add(inst.stackId);
          touchedStacks.add(inst.stackId);
        }
        db.prepare('UPDATE instances SET removed=1,sectionId=NULL,stackId=NULL,row_version=row_version+1 WHERE id=?').run(inst.instanceId);
        const updated = db.prepare('SELECT row_version FROM instances WHERE id=?').get(inst.instanceId)!;
        changedInstances.push({ id: inst.instanceId, rowVersion: Number(updated.row_version) });
      }
      for (const stackId of touchedStacks) {
        const stackRow = db.prepare('SELECT id,removed,coverId,row_version FROM canvas_groups WHERE id=?').get(stackId);
        if (!stackRow || stackRow.removed) continue;
        const remaining = db.prepare('SELECT id FROM instances WHERE stackId=? AND removed=0').all(stackId);
        if (remaining.length < 2) {
          if (remaining.length === 1) {
            const remId = String(remaining[0].id);
            db.prepare('UPDATE instances SET stackId=NULL,row_version=row_version+1 WHERE id=?').run(remId);
            const u = db.prepare('SELECT row_version FROM instances WHERE id=?').get(remId)!;
            changedInstances.push({ id: remId, rowVersion: Number(u.row_version) });
          }
          db.prepare('UPDATE canvas_groups SET removed=1,coverId=NULL,row_version=row_version+1 WHERE id=?').run(stackId);
        } else if (stackRow.coverId && savedInstances.some(i => i.instanceId === String(stackRow.coverId))) {
          db.prepare('UPDATE canvas_groups SET coverId=NULL,row_version=row_version+1 WHERE id=?').run(stackId);
        } else {
          db.prepare('UPDATE canvas_groups SET row_version=row_version+1 WHERE id=?').run(stackId);
        }
        touchedGroups.delete(stackId);
        const g = db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(stackId)!;
        changedGroups.push({ id: stackId, rowVersion: Number(g.row_version) });
      }
      for (const groupId of touchedGroups) {
        db.prepare('UPDATE canvas_groups SET row_version=row_version+1 WHERE id=?').run(groupId);
        const g = db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(groupId);
        if (g) changedGroups.push({ id: groupId, rowVersion: Number(g.row_version) });
      }
      db.prepare('UPDATE objects SET active=0,trashed_at=?,updated_at=?,row_version=row_version+1 WHERE id=?').run(now, now, target.objectId);
      newObjectVersion = Number(db.prepare('SELECT row_version FROM objects WHERE id=?').get(target.objectId)!.row_version);
      const primaryAssetId = rev.assets[0]?.assetId ?? null;
      db.prepare(
        `INSERT INTO trash_items(id,kind,target_id,title,item_type,original_path,trash_path,asset_id,asset_sha256,bytes,deleted_at,restore_state,state)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'trashed')`
      ).run(
        trashId,
        'object',
        target.objectId,
        rev.content.title || String(objRow.kind),
        String(objRow.kind),
        null,
        null,
        primaryAssetId,
        null,
        null,
        now,
        JSON.stringify({ instances: savedInstances } satisfies TrashRestoreState)
      );
    });
    p.workspace.notifyChange({
      projectId: p.info.id,
      objects: [{ id: target.objectId, rowVersion: newObjectVersion }],
      instances: changedInstances,
      groups: changedGroups,
      assets: []
    });
    return listTrashItems(p).find(item => item.id === trashId)!;
  }

  if (target.kind === 'file') {
    const fileRow = db.prepare("SELECT * FROM project_files WHERE id=? AND status NOT IN ('trashed','purged')").get(target.fileId);
    if (!fileRow) throw new ProjectError('invalid', '目标文件不存在或已在回收站中');
    const relPath = String(fileRow.path);
    const actual = materialPath(root, relPath, false);
    if (isNestedProjectPath(root, actual, knownProjects)) {
      throw new ProjectError('invalid', '不能回收其他已知项目内的文件');
    }
    const info = await statIfPresent(actual);
    if (info && info.isSymbolicLink()) {
      throw new ProjectError('invalid', '拒绝回收符号链接文件');
    }
    let verifiedAssetId: string | null = null;
    let verifiedSha256: string | null = null;
    const candidateAssetIds = new Set<string>();
    if (fileRow.assetId) {
      const aRow = db.prepare('SELECT * FROM assets WHERE id=?').get(String(fileRow.assetId));
      if (aRow) {
        const asset = Asset.parse(aRow);
        const effPath = effectiveAssetPath(db, asset.id, asset.path);
        if (pathKey(effPath) === pathKey(relPath) && info?.isFile()) {
          if (info.size === asset.bytes && (await hashFile(actual)) === asset.sha256) {
            verifiedAssetId = asset.id;
            verifiedSha256 = asset.sha256;
            candidateAssetIds.add(asset.id);
          }
        }
      }
    }
    const reasons = collectProtectionReasons(
      p,
      { objectIds: new Set(), fileIds: new Set([target.fileId]), assetIds: candidateAssetIds },
      'trash',
      inFlight,
      providers
    );
    if (reasons.length) {
      throw new TrashProtectedError(reasons[0], [{ id: target.fileId, title: String(fileRow.name), reasons }]);
    }

    const trashId = randomUUID();
    const safeName = basename(relPath);
    let trashRelPath: string | null = null;
    let trashActual: string | null = null;
    if (info?.isFile()) {
      const wrapper = trashEntryPath(root, trashId);
      await mkdir(wrapper, { recursive: true });
      trashRelPath = `.morpho/trash/${trashId}/${safeName}`;
      trashActual = trashEntryPath(root, trashId, safeName);
      await rename(actual, trashActual);
    }

    try {
      transaction(db, () => {
        db.prepare("UPDATE project_files SET path=?,status='trashed' WHERE id=?").run(`.morpho/trash/${trashId}`, target.fileId);
        if (verifiedAssetId) {
          db.prepare(
            `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,NULL,?,NULL,?)
             ON CONFLICT(asset_id) DO UPDATE SET current_path=NULL,trashed_at=excluded.trashed_at,updated_at=excluded.updated_at`
          ).run(verifiedAssetId, now, now);
        }
        db.prepare(
          `INSERT INTO trash_items(id,kind,target_id,title,item_type,original_path,trash_path,asset_id,asset_sha256,bytes,deleted_at,restore_state,state)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'trashed')`
        ).run(
          trashId,
          'file',
          target.fileId,
          String(fileRow.name),
          String(fileRow.type),
          relPath,
          trashRelPath,
          verifiedAssetId,
          verifiedSha256,
          info?.isFile() ? info.size : Number(fileRow.bytes),
          now,
          '{}'
        );
      });
    } catch (error) {
      if (trashActual) {
        const occupied = await statIfPresent(actual);
        if (!occupied) {
          await rename(trashActual, actual).catch(() => {
            recordAssetFailure(trashRelPath!, `移入回收站提交失败且未能移回原路径：${relPath}`);
          });
          await rmdir(dirname(trashActual)).catch(() => {});
        } else {
          recordAssetFailure(trashRelPath!, `移入回收站提交失败，原路径已出现新文件，原文件暂留在 ${trashRelPath}`);
        }
      }
      throw error;
    }
    onPathMutated([relPath]);
    return listTrashItems(p).find(item => item.id === trashId)!;
  }

  // target.kind === 'directory'
  const dirRel = target.path.replace(/^\/+|\/+$/g, '');
  if (!dirRel) throw new ProjectError('invalid', '不能回收项目根目录');
  const dirActual = relativeDirectoryPath(root, dirRel);
  const dirInfo = await statIfPresent(dirActual);
  if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new ProjectError('invalid', '目标目录不存在或不是有效项目目录');
  }
  const protectedPaths = internalMaterialPaths(root);
  if (isInternalMaterial(root, dirActual, protectedPaths) || isNestedProjectPath(root, dirActual, knownProjects)) {
    throw new ProjectError('invalid', '不能回收内部目录或其他已知项目');
  }
  // Inspect actual filesystem descendants to block symlink escapes, internal aliases, or nested projects.
  const inspectTree = async (rel: string) => {
    const abs = projectPath(root, rel);
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.name.toLowerCase() === '.morpho' || entry.name.toLowerCase().endsWith('.morpho')) {
        throw new ProjectError('invalid', `目录包含受保护的项目入口或内部目录：${childRel}`);
      }
      const childAbs = `${abs}/${entry.name}`;
      const childLstat = await lstat(childAbs);
      if (childLstat.isSymbolicLink()) {
        throw new ProjectError('invalid', `目录包含符号链接，拒绝回收：${childRel}`);
      }
      const resolvedChild = projectPath(root, childRel);
      if (isInternalMaterial(root, resolvedChild, protectedPaths) || isNestedProjectPath(root, resolvedChild, knownProjects)) {
        throw new ProjectError('invalid', `目录包含受保护路径或其他项目：${childRel}`);
      }
      if (childLstat.isDirectory()) await inspectTree(childRel);
    }
  };
  await inspectTree(dirRel);

  const prefixKey = pathKey(`${dirRel}/`);
  const activeRows = db.prepare("SELECT * FROM project_files WHERE status NOT IN ('trashed','purged')").all();
  const affectedRows = activeRows.filter(r => pathKey(String(r.path)).startsWith(prefixKey));
  const fileIds = new Set<string>();
  const assetIds = new Set<string>();
  const savedFiles: SavedDirFile[] = [];

  for (const row of affectedRows) {
    const fId = String(row.id);
    const fPath = String(row.path);
    const subPath = fPath.slice(dirRel.length + 1);
    fileIds.add(fId);
    let verifiedAssetId: string | null = null;
    let verifiedSha256: string | null = null;
    if (row.assetId) {
      const aRow = db.prepare('SELECT * FROM assets WHERE id=?').get(String(row.assetId));
      if (aRow) {
        const asset = Asset.parse(aRow);
        const effPath = effectiveAssetPath(db, asset.id, asset.path);
        const abs = materialPath(root, fPath, false);
        const fInfo = await statIfPresent(abs);
        if (pathKey(effPath) === pathKey(fPath) && fInfo?.isFile() && fInfo.size === asset.bytes && (await hashFile(abs)) === asset.sha256) {
          verifiedAssetId = asset.id;
          verifiedSha256 = asset.sha256;
          assetIds.add(asset.id);
        }
      }
    }
    savedFiles.push({ fileId: fId, originalPath: fPath, subPath, assetId: verifiedAssetId, assetSha256: verifiedSha256 });
  }

  const reasons = collectProtectionReasons(p, { objectIds: new Set(), fileIds, assetIds }, 'trash', inFlight, providers);
  if (reasons.length) {
    throw new TrashProtectedError(reasons[0], [{ id: dirRel, title: basename(dirRel), reasons }]);
  }

  const trashId = randomUUID();
  const dirName = basename(dirRel);
  const wrapper = trashEntryPath(root, trashId);
  await mkdir(wrapper, { recursive: true });
  const trashRelPath = `.morpho/trash/${trashId}/${dirName}`;
  const trashActual = trashEntryPath(root, trashId, dirName);
  await rename(dirActual, trashActual);

  try {
    transaction(db, () => {
      for (const sf of savedFiles) {
        db.prepare("UPDATE project_files SET path=?,status='trashed' WHERE id=?").run(
          `.morpho/trash/${trashId}/${dirName}/${sf.subPath}`,
          sf.fileId
        );
        if (sf.assetId) {
          db.prepare(
            `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,NULL,?,NULL,?)
             ON CONFLICT(asset_id) DO UPDATE SET current_path=NULL,trashed_at=excluded.trashed_at,updated_at=excluded.updated_at`
          ).run(sf.assetId, now, now);
        }
      }
      db.prepare(
        `INSERT INTO trash_items(id,kind,target_id,title,item_type,original_path,trash_path,asset_id,asset_sha256,bytes,deleted_at,restore_state,state)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'trashed')`
      ).run(
        trashId,
        'directory',
        dirRel,
        dirName,
        'folder',
        dirRel,
        trashRelPath,
        null,
        null,
        null,
        now,
        JSON.stringify({ files: savedFiles } satisfies TrashRestoreState)
      );
    });
  } catch (error) {
    const occupied = await statIfPresent(dirActual);
    if (!occupied) {
      await rename(trashActual, dirActual).catch(() => {
        recordAssetFailure(trashRelPath, `回收文件夹提交失败且未能移回：${dirRel}`);
      });
      await rmdir(wrapper).catch(() => {});
    } else {
      recordAssetFailure(trashRelPath, `回收文件夹提交失败，原目录位置已被占用，内容暂留在 ${trashRelPath}`);
    }
    throw error;
  }
  onPathMutated([dirRel, ...savedFiles.map(sf => sf.originalPath)]);
  return listTrashItems(p).find(item => item.id === trashId)!;
}

export async function restoreTrashEntry(params: {
  project: OpenProject;
  trashId: string;
  destinationPath?: string;
  knownProjects: string[];
  hashFile: (path: string) => Promise<string>;
  onPathMutated: (paths: string[]) => void;
  recordAssetFailure: (path: string, message: string) => void;
}): Promise<{ restoredObjectId?: string; restoredPath?: string; notes: string[] }> {
  const { project: p, trashId, destinationPath, knownProjects, hashFile, onPathMutated, recordAssetFailure } = params;
  const db = p.db;
  const root = p.info.path;
  const row = db.prepare('SELECT * FROM trash_items WHERE id=?').get(trashId);
  if (!row) throw new ProjectError('invalid', '回收站条目不存在');
  if (String(row.state) !== 'trashed') throw new ProjectError('invalid', '该条目正在清理或清理失败，无法还原');

  const kind = String(row.kind) as 'file' | 'directory' | 'object';
  const restoreState = JSON.parse(String(row.restore_state)) as TrashRestoreState;
  const notes: string[] = [];
  const now = Date.now();

  if (kind === 'object') {
    const objectId = String(row.target_id);
    const objRow = db.prepare('SELECT id,purged_at,trashed_at FROM objects WHERE id=?').get(objectId);
    if (!objRow || objRow.purged_at !== null) throw new ProjectError('invalid', '该内容对象已永久清理，无法还原');
    const changedInstances: Array<{ id: string; rowVersion: number }> = [];
    const changedGroups: Array<{ id: string; rowVersion: number }> = [];
    let newObjectVersion = 1;
    transaction(db, () => {
      db.prepare('UPDATE objects SET active=1,trashed_at=NULL,updated_at=?,row_version=row_version+1 WHERE id=?').run(now, objectId);
      newObjectVersion = Number(db.prepare('SELECT row_version FROM objects WHERE id=?').get(objectId)!.row_version);
      const rejoinedGroups = new Set<string>();
      for (const saved of restoreState.instances ?? []) {
        const instRow = db.prepare('SELECT id FROM instances WHERE id=?').get(saved.instanceId);
        if (!instRow) continue;
        let sectionId = saved.sectionId;
        if (sectionId) {
          const sec = db.prepare("SELECT id FROM canvas_groups WHERE id=? AND removed=0 AND kind='section'").get(sectionId);
          if (!sec) {
            sectionId = null;
            notes.push('原分区已不存在，对象已还原到原坐标位置');
          } else rejoinedGroups.add(sectionId);
        }
        let stackId = saved.stackId;
        if (stackId) {
          const stk = db.prepare("SELECT id FROM canvas_groups WHERE id=? AND removed=0 AND kind='stack'").get(stackId);
          if (!stk) {
            stackId = null;
            notes.push('原叠卡已不存在，对象已独立还原');
          } else rejoinedGroups.add(stackId);
        }
        db.prepare(
          'UPDATE instances SET removed=0,hidden=?,locked=?,sectionId=?,stackId=?,geometry=?,row_version=row_version+1 WHERE id=?'
        ).run(
          Number(saved.hidden),
          Number(saved.locked),
          sectionId,
          stackId,
          JSON.stringify(saved.geometry),
          saved.instanceId
        );
        const u = db.prepare('SELECT row_version FROM instances WHERE id=?').get(saved.instanceId)!;
        changedInstances.push({ id: saved.instanceId, rowVersion: Number(u.row_version) });
      }
      for (const groupId of rejoinedGroups) {
        db.prepare('UPDATE canvas_groups SET row_version=row_version+1 WHERE id=?').run(groupId);
        const g = db.prepare('SELECT row_version FROM canvas_groups WHERE id=?').get(groupId);
        if (g) changedGroups.push({ id: groupId, rowVersion: Number(g.row_version) });
      }
      db.prepare('DELETE FROM trash_items WHERE id=?').run(trashId);
    });
    p.workspace.notifyChange({
      projectId: p.info.id,
      objects: [{ id: objectId, rowVersion: newObjectVersion }],
      instances: changedInstances,
      groups: changedGroups,
      assets: []
    });
    return { restoredObjectId: objectId, notes: [...new Set(notes)] };
  }

  // File or directory restore
  const trashPathRel = row.trash_path ? String(row.trash_path) : null;
  if (!trashPathRel) {
    throw new ProjectError('invalid', '回收站中没有可用的原文件，无法构造占位文件');
  }
  const subName = trashPathRel.slice(`.morpho/trash/${trashId}/`.length);
  const trashActual = trashEntryPath(root, trashId, subName);
  const trashInfo = await statIfPresent(trashActual);
  if (!trashInfo) {
    throw new ProjectError('invalid', '回收站中的文件已缺失，无法还原');
  }

  const requestedRel = (destinationPath ?? String(row.original_path ?? '')).replace(/^\/+|\/+$/g, '');
  if (!requestedRel) throw new ProjectError('invalid', '还原目标路径无效');
  for (const seg of requestedRel.split('/')) safeEntryName(seg);
  const dstActual = materialPath(root, requestedRel, false);
  if (isNestedProjectPath(root, dstActual, knownProjects)) {
    throw new ProjectError('invalid', '不能还原到其他已知项目目录中');
  }

  // Conflict check (disk + active project_files + asset_state)
  const dstExists = Boolean(await statIfPresent(dstActual));
  const activeFileCollision = db
    .prepare("SELECT path FROM project_files WHERE status NOT IN ('trashed','purged')")
    .all()
    .some(r => {
      const k = pathKey(String(r.path));
      const targetKey = pathKey(requestedRel);
      return k === targetKey || (kind === 'directory' && k.startsWith(`${targetKey}/`));
    });
  const activeAssetCollision = db
    .prepare('SELECT current_path FROM asset_state WHERE current_path IS NOT NULL')
    .all()
    .some(r => {
      const k = pathKey(String(r.current_path));
      const targetKey = pathKey(requestedRel);
      return k === targetKey || (kind === 'directory' && k.startsWith(`${targetKey}/`));
    });

  if (dstExists || activeFileCollision || activeAssetCollision) {
    const suggested = await suggestNonConflictingPath(root, db, requestedRel);
    throw new TrashConflictError(`目标路径已存在冲突：${requestedRel}`, suggested);
  }

  await mkdir(dirname(dstActual), { recursive: true });
  await rename(trashActual, dstActual);

  if (kind === 'file') {
    const fileId = String(row.target_id);
    const info = await stat(dstActual);
    const savedAssetId = row.asset_id ? String(row.asset_id) : null;
    const savedSha = row.asset_sha256 ? String(row.asset_sha256) : null;
    let restoredAssetId: string | null = null;
    if (savedAssetId && savedSha) {
      const actualHash = await hashFile(dstActual);
      if (actualHash === savedSha) restoredAssetId = savedAssetId;
      else notes.push('文件内容与原固定资产不一致，已按新普通文件还原，不冒充历史资产');
    }
    try {
      transaction(db, () => {
        db.prepare("UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status='available',assetId=? WHERE id=?").run(
          requestedRel,
          basename(requestedRel),
          extname(requestedRel).slice(1).toLowerCase(),
          info.size,
          info.mtimeMs,
          restoredAssetId,
          fileId
        );
        db.prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime').run(fileId, info.ctimeMs);
        if (restoredAssetId) {
          db.prepare(
            `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,?,NULL,NULL,?)
             ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path,trashed_at=NULL,updated_at=excluded.updated_at`
          ).run(restoredAssetId, requestedRel, now);
        }
        db.prepare('DELETE FROM trash_items WHERE id=?').run(trashId);
      });
    } catch (error) {
      const occupied = await statIfPresent(trashActual);
      if (!occupied) {
        await rename(dstActual, trashActual).catch(() => {
          recordAssetFailure(requestedRel, `还原提交失败，文件已移至 ${requestedRel}`);
        });
      }
      throw error;
    }
    await rmdir(dirname(trashActual)).catch(() => {});
    onPathMutated([requestedRel]);
    return { restoredPath: requestedRel, notes };
  }

  // Directory restore
  const savedFiles = restoreState.files ?? [];
  const verifiedFiles: Array<{ sf: SavedDirFile; newPath: string; info: Stats; restoredAssetId: string | null }> = [];
  for (const sf of savedFiles) {
    const newPath = `${requestedRel}/${sf.subPath}`;
    const abs = materialPath(root, newPath, false);
    const fInfo = await statIfPresent(abs);
    if (!fInfo?.isFile()) continue;
    const fullStat = await stat(abs);
    let restoredAssetId: string | null = null;
    if (sf.assetId && sf.assetSha256) {
      if ((await hashFile(abs)) === sf.assetSha256) restoredAssetId = sf.assetId;
    }
    verifiedFiles.push({ sf, newPath, info: fullStat, restoredAssetId });
  }
  try {
    transaction(db, () => {
      for (const vf of verifiedFiles) {
        db.prepare("UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status='available',assetId=? WHERE id=?").run(
          vf.newPath,
          basename(vf.newPath),
          extname(vf.newPath).slice(1).toLowerCase(),
          vf.info.size,
          vf.info.mtimeMs,
          vf.restoredAssetId,
          vf.sf.fileId
        );
        db.prepare('INSERT INTO project_file_meta VALUES (?,?) ON CONFLICT(file_id) DO UPDATE SET ctime=excluded.ctime').run(vf.sf.fileId, vf.info.ctimeMs);
        if (vf.restoredAssetId) {
          db.prepare(
            `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,?,NULL,NULL,?)
             ON CONFLICT(asset_id) DO UPDATE SET current_path=excluded.current_path,trashed_at=NULL,updated_at=excluded.updated_at`
          ).run(vf.restoredAssetId, vf.newPath, now);
        }
      }
      db.prepare('DELETE FROM trash_items WHERE id=?').run(trashId);
    });
  } catch (error) {
    const occupied = await statIfPresent(trashActual);
    if (!occupied) {
      await rename(dstActual, trashActual).catch(() => {
        recordAssetFailure(requestedRel, `还原文件夹提交失败，目录已移至 ${requestedRel}`);
      });
    }
    throw error;
  }
  await rmdir(dirname(trashActual)).catch(() => {});
  onPathMutated([requestedRel, ...verifiedFiles.map(v => v.newPath)]);
  return { restoredPath: requestedRel, notes };
}

export async function purgeTrashEntries(params: {
  project: OpenProject;
  trashIds?: string[];
  all?: boolean;
  inFlight: { fileIds: Set<string>; assetIds: Set<string> };
  providers?: ProtectionProvider;
  onPathMutated: (paths: string[]) => void;
}): Promise<{
  purgedIds: string[];
  protectedItems: ProtectedTrashEntry[];
  failedItems: FailedTrashEntry[];
}> {
  const { project: p, trashIds, all, inFlight, providers, onPathMutated } = params;
  const db = p.db;
  const root = p.info.path;
  const rows = all
    ? db.prepare('SELECT * FROM trash_items ORDER BY deleted_at ASC').all()
    : (trashIds ?? []).map(id => db.prepare('SELECT * FROM trash_items WHERE id=?').get(id)).filter((r): r is NonNullable<typeof r> => Boolean(r));

  const purgedIds: string[] = [];
  const protectedItems: ProtectedTrashEntry[] = [];
  const failedItems: FailedTrashEntry[] = [];
  const mutatedPaths: string[] = [];

  for (const row of rows) {
    const id = String(row.id);
    const kind = String(row.kind) as 'file' | 'directory' | 'object';
    const title = String(row.title);
    const restoreState = JSON.parse(String(row.restore_state)) as TrashRestoreState;

    const objectIds = new Set<string>(kind === 'object' ? [String(row.target_id)] : []);
    const fileIds = new Set<string>(
      kind === 'file' ? [String(row.target_id)] : kind === 'directory' ? (restoreState.files ?? []).map(f => f.fileId) : []
    );
    const assetIds = new Set<string>();
    if (kind === 'file' && row.asset_id) assetIds.add(String(row.asset_id));
    if (kind === 'directory') {
      for (const sf of restoreState.files ?? []) if (sf.assetId) assetIds.add(sf.assetId);
    }

    const reasons = collectProtectionReasons(p, { objectIds, fileIds, assetIds }, 'purge', inFlight, providers);
    if (reasons.length) {
      protectedItems.push({ id, title, reasons });
      continue;
    }

    const now = Date.now();
    if (kind === 'object') {
      try {
        transaction(db, () => {
          db.prepare('UPDATE objects SET active=0,purged_at=?,updated_at=?,row_version=row_version+1 WHERE id=?').run(now, now, String(row.target_id));
          db.prepare('DELETE FROM trash_items WHERE id=?').run(id);
        });
        purgedIds.push(id);
      } catch (error) {
        failedItems.push({ id, title, error: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }

    // File or directory permanent deletion: record purging state before physical deletion.
    try {
      transaction(db, () => {
        db.prepare("UPDATE trash_items SET state='purging',last_error=NULL WHERE id=?").run(id);
      });
      await safeRemoveTrashTree(root, id);
      transaction(db, () => {
        for (const fId of fileIds) {
          db.prepare("UPDATE project_files SET status='purged',path=? WHERE id=?").run(`.morpho/purged/${fId}`, fId);
        }
        for (const aId of assetIds) {
          db.prepare(
            `INSERT INTO asset_state(asset_id,current_path,trashed_at,purged_at,updated_at) VALUES (?,NULL,NULL,?,?)
             ON CONFLICT(asset_id) DO UPDATE SET current_path=NULL,trashed_at=NULL,purged_at=excluded.purged_at,updated_at=excluded.updated_at`
          ).run(aId, now, now);
        }
        db.prepare('DELETE FROM trash_items WHERE id=?').run(id);
      });
      purgedIds.push(id);
      if (row.original_path) mutatedPaths.push(String(row.original_path));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      try {
        transaction(db, () => {
          db.prepare("UPDATE trash_items SET state='purge_failed',last_error=? WHERE id=?").run(msg, id);
        });
      } catch { /* Preserve original failure error. */ }
      failedItems.push({ id, title, error: msg });
    }
  }

  if (mutatedPaths.length) onPathMutated(mutatedPaths);
  return { purgedIds, protectedItems, failedItems };
}
