import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { stableCopy } from '../assets/stable-copy';
import { pathKey } from '../storage/project-paths';
import { backupLimits, backupPath } from './backup-archive';
import { collectBackupFiles, fileReferences } from './backup-files';
import type { ProjectService } from './service';

export async function rescueFiles(project: ReturnType<ProjectService['context']>, destination: string,
  excluded: string[], missing: string[]) {
  const root = project.info.path, target = join(destination, 'files');
  const notices: string[] = [];
  try {
    const collected = await collectBackupFiles(root, target, fileReferences(project.db, true), excluded, notices);
    missing.push(...collected.notices);
  } catch (error) { missing.push('无法收集全部项目资料：' + String(error)); }
  missing.push(...notices);
  for (const key of project.failures.keys()) {
    if (key.startsWith('published:')) {
      const path = key.slice('published:'.length);
      if (path.startsWith('.morpho/internal/')) await rescue(path, path);
    }
  }
  for (const [id, entry] of project.imageRescue) {
    const row = project.db.prepare(`SELECT a.assetId,a.digest,a.format,json_extract(o.approved,'$.output') AS output
      FROM image_attempts a JOIN image_slots s ON s.id=a.slotId JOIN image_operations o ON o.id=s.operationId WHERE a.id=?`).get(id);
    if (!row?.digest || !/^[a-f0-9-]{36}$/.test(String(row.assetId)) || !['png','jpeg','webp'].includes(String(row.format))) {
      if (!entry.bytes) missing.push('未取得图像任务字节：' + id);
      continue;
    }
    const path = (row.output === 'deliverable' ? 'deliverables' : 'generated') + '/' + row.assetId + '.' + row.format;
    const stage = '.morpho/tmp/' + row.assetId;
    // ImageService may have published a hard link to its verified temporary result before registration failed.
    if (!await rescue(path, path, stage, String(row.digest), true) &&
        !await rescue(stage, path, path, String(row.digest), true) && !entry.bytes)
      missing.push('未取得图像任务字节：' + id + '（' + path + '）');
  }

  async function rescue(path: string, relative: string, alias?: string, hash?: string, quietMissing = false) {
    const output = join(target, relative);
    try {
      backupPath(relative);
      const disk = join(root, path);
      if (pathKey(await realpath(disk)) !== pathKey(disk)) throw new Error('资料路径已重定向。');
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
