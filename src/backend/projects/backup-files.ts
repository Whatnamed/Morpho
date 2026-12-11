import { lstat, mkdir, readdir } from 'node:fs/promises';
import { realpathSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { stableCopy } from '../assets/stable-copy';
import { pathKey, resourceName, within } from '../storage/project-paths';
import { Asset } from '../../shared/projects';
import { ProjectFile } from '../../shared/assets';
import { backupLimits, backupPath, type Proof } from './backup-archive';

const TrashDetails = z.strictObject({
  tree: z.array(z.strictObject({ relative: z.string(), directory: z.boolean(), device: z.string(), inode: z.string() })),
  assets: z.array(z.strictObject({ id: z.uuid(), path: z.string(), valid: z.boolean() })),
  files: z.array(ProjectFile.extend({ exists: z.boolean() }))
});
type TrashDetails = z.infer<typeof TrashDetails>;
type Trash = { id: string; original: string; details: TrashDetails; root: string };
type Inventory = Map<string, Stats>;
type Files = ReturnType<typeof fileReferences>;

const at = (base: string, relative: string) => base && relative ? base + '/' + relative : base || relative;
const inside = (path: string, parent: string) => path === parent || path.startsWith(parent + '/');
const present = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
});
function publicPath(path: string) {
  backupPath(path);
  if (path.startsWith('.morpho')) path.split('/').forEach(resourceName);
  return path;
}
function materialPath(path: string) {
  if (path.startsWith('.morpho/snapshots/') || path.startsWith('.morpho/internal/')) return backupPath(path);
  return publicPath(path);
}
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === b.nlink;

async function safePath(root: string, path: string) {
  backupPath(path);
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const info = await present(current);
    if (!info) return;
    if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1) || pathKey(realpathSync(current)) !== pathKey(current))
      throw new Error('文件包含链接或特殊条目：' + path);
    if (current === join(root, path)) return info;
  }
}

export function fileReferences(db: DatabaseSync, partial = false) {
  if (!partial && db.prepare('SELECT 1 FROM resource_move LIMIT 1').get()) throw new Error('项目文件移动尚未完成，请先在回收站处理。');
  const locations = db.prepare('SELECT a.path AS original, l.* FROM located_assets l JOIN assets a ON a.id=l.id').all().map(row => {
    const { original, ...entry } = row;
    const asset = Asset.parse({ ...entry, path: original });
    return { ...asset, original: materialPath(asset.path), path: entry.path === null ? null : materialPath(String(entry.path)) };
  });
  const trash: Trash[] = db.prepare("SELECT id,original,details FROM resource_trash WHERE kind!='object' AND purged=0").all().map(row => {
    const id = z.uuid().parse(row.id), original = publicPath(String(row.original)), details = TrashDetails.parse(JSON.parse(String(row.details)));
    const root = '.morpho/trash/' + id;
    const paths = new Set<string>();
    for (const node of details.tree) {
      if (node.relative) publicPath(node.relative);
      const name = node.relative.toLowerCase();
      if (paths.has(name)) throw new Error('回收站位置重复：' + node.relative);
      paths.add(name);
    }
    if (!paths.has('') || [...details.assets, ...details.files].some(row => !inside(publicPath(row.path), original)))
      throw new Error('回收站记录的实际路径不匹配。');
    return { id, original, details, root };
  });
  const trashed = new Map(db.prepare('SELECT t.file_id AS id,r.id AS trashId,r.purged FROM resource_trash_files t JOIN resource_trash r ON r.id=t.trash_id').all().map(row => [row.id, row]));
  const aliases = new Set(db.prepare('SELECT file_id FROM file_aliases').all().map(row => row.file_id));
  const files = db.prepare('SELECT f.*,o.ctime,o.needs_adoption FROM project_files f LEFT JOIN file_observations o ON o.file_id=f.id').all().map(row => {
    const trash = trashed.get(row.id), alias = aliases.has(row.id), path = String(row.path);
    if (trash ? !inside(backupPath(path), '.morpho/trash/' + z.uuid().parse(trash.trashId)) :
      alias ? path !== '.morpho/retired/' + z.uuid().parse(row.id) : !publicPath(path)) throw new Error('文件登记路径无效：' + path);
    return { id: String(row.id), path, status: String(row.status), assetId: row.assetId, bytes: Number(row.bytes),
      mtime: row.mtime, ctime: row.ctime, needsAdoption: row.needs_adoption === 1, alias, trash: !!trash, purged: trash?.purged === 1 };
  });
  const fixed = new Set(db.prepare(`SELECT asset_id AS id FROM revision_excerpts
    UNION SELECT asset_id FROM revision_assets WHERE revision_id IN (SELECT fixed_revision_id FROM instances)
    UNION SELECT assetId FROM image_results UNION SELECT assetId FROM image_operation_refs
    UNION SELECT assetId FROM image_edit_assets UNION SELECT assetId FROM image_draft_materials
    UNION SELECT json_extract(ref.value,'$.assetId') FROM sessions s,json_each(s.draft,'$.refs') ref
      WHERE s.deleted=0 AND json_extract(ref.value,'$.isFixedRevision')=1
    UNION SELECT json_extract(ref.value,'$.assetId') FROM session_entries e,json_each(e.payload,'$.inputs') ref
      WHERE json_extract(ref.value,'$.fixed')=1
    UNION SELECT ref.value FROM session_entries e,json_tree(e.payload,'$.message.details') ref
      WHERE ref.key='assetId'`).all().map(row => row.id));
  const roots = new Map(trash.map(item => [item.root, item.details.tree]));
  const requiredInternal = new Set(locations.flatMap(asset => asset.path?.startsWith('.morpho/') ? [asset.path] : []));
  return { locations, files, fixed, trash, roots, requiredInternal };
}

async function inventory(root: string, refs: Files | undefined, excluded: string[], warning?: (message: string) => void) {
  const result: Inventory = new Map();
  let entries = 0;
  const walk = async (relative: string) => {
    const disk = join(root, relative);
    for (const name of (await readdir(disk)).sort()) {
      const path = at(relative, name), target = join(root, path);
      if (!relative && (name.toLowerCase() === '.morpho' || name.toLowerCase().endsWith('.morpho')) ||
          excluded.some(other => within(target, other))) continue;
      const info = await present(target);
      if (!info) throw new Error('采集期间文件已变化：' + path);
      if (info.isDirectory() && !path.startsWith('.morpho/') && await present(join(target, '.morpho'))) continue;
      try {
        backupPath(path);
        if (info.isDirectory() || info.isFile() && info.nlink === 1) {
          if (pathKey(realpathSync(target)) !== pathKey(target)) throw new Error('已重定向');
        } else throw new Error('链接或特殊文件');
      } catch (error) {
        const message = path + '：' + String(error);
        if (!warning) throw new Error(message);
        warning(message);
        continue;
      }
      if (++entries >= backupLimits.entries) throw new Error('项目条目超过备份上限。');
      result.set(path, info);
      if (info.isDirectory()) await walk(path);
    }
  };
  await walk('');
  const readable = async (path: string) => {
    try { return await safePath(root, path); }
    catch (error) { if (!warning) throw error; warning(path + '：' + String(error)); }
  };
  const skills = await readable('.morpho/skills');
  if (skills?.isDirectory()) {
    result.set('.morpho/skills', skills);
    await walk('.morpho/skills');
  }
  if (!refs) return result;
  for (const path of refs.requiredInternal) {
    const info = await readable(path);
    if (info?.isFile()) result.set(path, info);
  }
  for (const trash of refs.trash) {
    for (const node of trash.details.tree) {
      const path = at(trash.root, node.relative);
      const info = await readable(path);
      if (info) {
        const exact = await lstat(join(root, path), { bigint: true });
        if (String(exact.dev) !== node.device || String(exact.ino) !== node.inode || info.isDirectory() !== node.directory) {
          if (!warning) throw new Error('回收站文件已被替换：' + path);
          warning('回收站文件已被替换：' + path);
          continue;
        }
        result.set(path, info);
      }
    }
    for (const node of trash.details.tree.filter(node => node.directory && result.has(at(trash.root, node.relative)))) {
      const dir = at(trash.root, node.relative);
      for (const child of await readdir(join(root, dir))) {
        if (!result.has(at(dir, child))) {
          const error = '回收站含未登记文件：' + at(dir, child);
          if (!warning) throw new Error(error);
          warning(error);
        }
      }
    }
  }
  return result;
}

export function checkReferences(refs: Files, proofs: Map<string, Proof>, directories: Set<string>, partial = false) {
  const missing: string[] = [], key = pathKey;
  const byPath = new Map([...proofs].map(([path, proof]) => [key(path), proof]));
  const problem = (message: string) => { if (!partial) throw new Error(message); missing.push(message); };
  const fileRows = new Map(refs.files.filter(f => !f.alias && !f.trash).map(f => [key(f.path), f]));
  const trashed = new Map<string, string>();
  for (const trash of refs.trash) {
    for (const node of trash.details.tree) {
      const path = at(trash.root, node.relative);
      if (!(node.directory ? directories.has(path) : proofs.has(path))) problem('缺少回收站内容：' + path);
    }
    for (const { id, path, valid } of trash.details.assets) if (valid) trashed.set(id, trash.root + path.slice(trash.original.length));
  }
  for (const file of refs.files) {
    if (file.alias || file.purged || byPath.has(key(file.path))) continue;
    if (file.status === 'missing') missing.push('已标记缺失：' + file.path);
    else problem('缺少登记文件：' + file.path);
  }
  const matches = (asset: Files['locations'][number], path: string | null | undefined) => {
    const file = path && byPath.get(key(path));
    return !!file && file.sha256 === asset.sha256 && file.bytes === asset.bytes;
  };
  const snapshots = new Set(refs.locations.filter(a => a.ownership === 'snapshot' && matches(a, a.path)).map(a => a.sha256));
  for (const asset of refs.locations) {
    if (matches(asset, asset.path) || asset.ownership !== 'snapshot' && snapshots.has(asset.sha256)) continue;
    const discarded = !asset.path && !trashed.has(asset.id);
    const missingFile = fileRows.get(key(asset.path ?? asset.original))?.status === 'missing';
    if (discarded || missingFile && !byPath.has(key(asset.path ?? asset.original))) {
      missing.push('历史字节已缺失：' + (asset.path ?? asset.original));
    } else if (trashed.has(asset.id) && matches(asset, trashed.get(asset.id))) {
      continue;
    } else if (asset.ownership !== 'user_file' || refs.fixed.has(asset.id) || trashed.has(asset.id)) {
      problem('固定资产字节缺失或已变化：' + (asset.path ?? asset.original));
    } else if (!asset.path || !byPath.has(key(asset.path))) {
      problem('无法读取项目文件：' + (asset.path ?? asset.original));
    } else missing.push('普通文件已变化，保留当前字节：' + asset.path);
  }
  for (const path of [...proofs.keys(), ...directories]) {
    if ((path.startsWith('.morpho/internal/') || path.startsWith('.morpho/snapshots/')) && !refs.requiredInternal.has(path) &&
        (!directories.has(path) || ![...refs.requiredInternal].some(file => file.startsWith(path + '/'))))
      problem('备份含未登记的内部文件：' + path);
    if (path.startsWith('.morpho/trash/')) {
      const root = path.split('/').slice(0, 3).join('/');
      if (!refs.roots.get(root)?.some(node => at(root, node.relative) === path && node.directory === directories.has(path)))
        problem('备份含未登记的回收站文件：' + path);
    }
  }
  return [...new Set(missing)];
}

export async function collectBackupFiles(root: string, destination: string, refs: Files | undefined, excluded: string[], missing?: string[]) {
  if (pathKey(realpathSync(root)) !== pathKey(root)) throw new Error('源项目目录已重定向。');
  const found = await inventory(root, refs, excluded, missing && (message => missing.push(message)));
  const proofs = new Map<string, Proof>(), directories = new Set<string>();
  let total = 0;
  for (const [path, before] of found) {
    const target = join(destination, path);
    if (before.isDirectory()) { await mkdir(target, { recursive: true }); directories.add(path); continue; }
    try {
      total += before.size;
      if (before.size > backupLimits.file || total > backupLimits.total) throw new Error('文件超过单项 32 GiB 或总计 128 GiB。');
      await mkdir(dirname(target), { recursive: true });
      const current = await safePath(root, path);
      if (!current || !same(before, current)) throw new Error('采集期间文件已变化。');
      const proof = await stableCopy(join(root, path), target, undefined, stats => {
        if (!same(before, stats)) throw new Error('采集期间文件已变化。');
      });
      proofs.set(path, { path, ...proof });
    } catch (error) {
      if (!missing) throw new Error(path + '：' + String(error));
      missing.push(path + '：' + String(error));
    }
  }
  if (!missing) {
    const after = await inventory(root, refs, excluded);
    if (found.size !== after.size || [...found].some(([path, info]) => !after.has(path) || !same(info, after.get(path)!)))
      throw new Error('采集期间项目文件或目录已变化，请重试。');
  }
  const notices = refs ? checkReferences(refs, proofs, directories, !!missing) : [];
  return { proofs, directories, notices, found };
}

export async function bindCopiedFiles(db: DatabaseSync, root: string, refs: Files, files: Inventory, source?: Inventory) {
  // The original device and inode are intentionally checked when harvesting, then rebound to the new tree.
  for (const trash of refs.trash) {
    for (const node of trash.details.tree) {
      const info = await lstat(join(root, at(trash.root, node.relative)), { bigint: true });
      node.device = String(info.dev);
      node.inode = String(info.ino);
    }
    for (const file of trash.details.files) {
      const actual = files.get(trash.root + file.path.slice(trash.original.length));
      if (actual) file.mtime = actual.mtimeMs;
    }
  }
  const byPath = new Map([...files].map(([path, info]) => [pathKey(path), info]));
  const sourceByPath = new Map([...(source ?? [])].map(([path, info]) => [pathKey(path), info]));
  for (const f of refs.files) {
    if (f.alias || f.trash) continue;
    const actual = byPath.get(pathKey(f.path));
    if (!actual?.isFile()) continue;
    const original = sourceByPath.get(pathKey(f.path));
    const changed = f.status === 'changed' || f.needsAdoption || !!original &&
      (original.size !== f.bytes || original.mtimeMs !== f.mtime || f.ctime !== null && f.ctime !== original.ctimeMs);
    db.prepare('UPDATE project_files SET bytes=?,mtime=?,status=? WHERE id=?').run(actual.size, actual.mtimeMs, changed ? 'changed' : 'available', f.id);
    db.prepare(`INSERT INTO file_observations VALUES (?,?,?) ON CONFLICT(file_id)
      DO UPDATE SET ctime=excluded.ctime,needs_adoption=excluded.needs_adoption`).run(f.id, actual.ctimeMs, Number(changed));
  }
  for (const trash of refs.trash) db.prepare('UPDATE resource_trash SET details=? WHERE id=?').run(JSON.stringify(trash.details), trash.id);
}
