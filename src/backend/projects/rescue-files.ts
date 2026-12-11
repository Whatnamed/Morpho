import { realpathSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stableCopy } from '../assets/stable-copy';
import { internalMaterialPaths, pathKey } from '../storage/project-paths';
import { backupLimits, backupPath } from './backup-archive';
import { collectBackupFiles, fileReferences } from './backup-files';
import { unpublishedImageFiles } from '../images/store';
import type { ProjectService } from './service';

export async function rescueFiles(project: ReturnType<ProjectService['context']>, destination: string,
  excluded: string[], missing: string[]) {
  const root = project.info.path, target = join(destination, 'files');
  const notices: string[] = [];
  const protectedPaths = [project.file, ...['-wal','-shm','-journal'].map(suffix => project.file + suffix)];
  try { protectedPaths.push(...internalMaterialPaths(root)); }
  catch (error) { missing.push('项目内部路径无法解析：' + String(error)); }
  let unpublished: ReturnType<typeof unpublishedImageFiles> = [];
  try { unpublished = unpublishedImageFiles(project.db); }
  catch (error) { missing.push('图像回执不可读：' + String(error)); }
  try {
    const collected = await collectBackupFiles(root, target, fileReferences(project.db, true),
      [...excluded, ...protectedPaths, ...unpublished.map(row => join(root, row.path))], notices);
    missing.push(...collected.notices);
  } catch (error) { missing.push('无法收集全部项目资料：' + String(error)); }
  missing.push(...notices);
  for (const key of project.failures.keys()) {
    if (key.startsWith('published:')) {
      const path = key.slice('published:'.length);
      if (path.startsWith('.morpho/internal/')) await rescue(path, path);
    }
  }
  const rescuedImages = [];
  for (const { id, taskId, path, temporary, digest } of unpublished) {
    // ImageService may have published a hard link to its verified temporary result before registration failed.
    if (await rescue(path, path, temporary, digest, true) || await rescue(temporary, path, path, digest, true))
      rescuedImages.push({ id, taskId, path: 'files/' + path });
    else if (!project.imageRescue.get(id)?.bytes) missing.push('未取得图像任务字节：' + id + '（' + path + '）');
  }
  const known = new Set(unpublished.map(row => row.id));
  for (const [id, entry] of project.imageRescue) {
    if (!entry.bytes && !known.has(id)) missing.push('未取得图像任务字节：' + id);
  }
  return rescuedImages;

  async function rescue(path: string, relative: string, alias?: string, hash?: string, quietMissing = false) {
    const output = join(target, relative);
    try {
      backupPath(relative);
      const disk = join(root, path);
      if (pathKey(realpathSync(disk)) !== pathKey(disk)) throw new Error('资料路径已重定向。');
      const info = await lstat(disk), linked = alias && await lstat(join(root, alias)).catch(() => undefined);
      if (!info.isFile() || (info.nlink !== 1 && !(info.nlink === 2 && linked && linked.isFile() &&
          linked.ino === info.ino && linked.dev === info.dev))) throw new Error('资料不是安全的普通文件。');
      if (info.size > backupLimits.file) throw new Error('资料超过单文件抢救上限。');
      const already = await lstat(output).catch(() => undefined);
      if (already?.isFile() && !hash) return true;
      const isolated = output + (already ? '.unregistered' : '');
      await mkdir(dirname(isolated), { recursive: true });
      await stableCopy(disk, isolated, hash, current => {
        if (current.ino !== info.ino || current.dev !== info.dev || current.nlink !== info.nlink)
          throw new Error('资料在读取期间已变化。');
      });
      return true;
    } catch (error) {
      if (!quietMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') missing.push(path + '：' + String(error));
      return false;
    }
  }
}
