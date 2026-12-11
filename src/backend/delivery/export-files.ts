import { constants, createWriteStream, lstatSync } from 'node:fs';
import { copyFile, open, link, rename, realpath, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { windowsDeviceName } from '../../shared/deliverables';
import { pathKey, resourceName, within } from '../storage/project-paths';

export function exportName(name: string, extension = '') {
  let stem = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  stem = Array.from(stem).slice(0, 100).join('').replace(/[. ]+$/, '') || '未命名';
  if (windowsDeviceName(stem + extension) || /(?:^|\.)morpho$/i.test(stem + extension)) stem = '文件-' + stem.replace(/\.?morpho$/i, '');
  return resourceName(stem + extension);
}

export function uniqueName(name: string, taken: Set<string>, directory = false) {
  const ext = directory ? '' : extname(name), stem = basename(name, ext);
  let candidate = name;
  for (let number = 2; taken.has(candidate.toLowerCase()); number++) candidate = `${stem} (${number})${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

export function archivePath(path: string) {
  for (const segment of path.split('/')) {
    if (windowsDeviceName(segment)) throw new Error('文件名由 Windows 保留。');
    resourceName(segment);
  }
  return path;
}

export async function writeText(path: string, content: string) {
  const file = await open(path, 'wx');
  try {
    await file.writeFile(content, 'utf8');
    await file.sync();
  } finally { await file.close(); }
}

async function syncFile(path: string) {
  const file = await open(path, 'r+');
  try { await file.sync(); } finally { await file.close(); }
}

export async function writeZip(root: string, paths: string[], destination: string, directories: string[] = [], validate = archivePath) {
  const zip = new ZipFile();
  const writing = pipeline(zip.outputStream, createWriteStream(destination, { flags: 'wx' }));
  zip.on('error', error => zip.outputStream.emit('error', error));
  try {
    for (const path of paths) zip.addFile(join(root, validate(path)), path);
    for (const path of directories) zip.addEmptyDirectory(validate(path));
    zip.end();
  } catch (error) {
    zip.emit('error', error);
  }
  await writing;
  await syncFile(destination);
}

export async function externalDirectory(path: string, roots: string[]) {
  if (!isAbsolute(path)) throw new Error('请选择绝对导出路径。');
  const real = await realpath(path);
  if (!(await stat(real)).isDirectory()) throw new Error('导出目录不可用。');
  for (const root of roots) {
    const resolved = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return root;
    });
    if (within(real, resolved)) throw new Error('请选择项目及应用数据目录之外的导出位置。');
  }
  for (let current = real;; current = dirname(current)) {
    if (lstatSync(join(current, '.morpho', 'project.sqlite'), { throwIfNoEntry: false }))
      throw new Error('请选择其他位置，此目录属于 Morpho 项目。');
    if (dirname(current) === current) break;
  }
  return real;
}

export async function publishExport(staged: string, parent: string, name: string, roots: string[], directory: boolean) {
  if (pathKey(await externalDirectory(parent, roots)) !== pathKey(parent)) throw new Error('导出目录已变化。');
  archivePath(resourceName(name));
  if (!directory) {
    const target = join(parent, name);
    try { await link(staged, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('导出目标已存在，请选择新文件名。');
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      // Some external volumes cannot publish by hard link, but still support exclusive file creation.
      await copyFile(staged, target, constants.COPYFILE_EXCL);
      try { await syncFile(target); }
      catch (syncError) { await unlink(target); throw syncError; }
    }
    return target;
  }
  // The unique suffix keeps each directory publication separate, including simultaneous exports.
  const target = join(parent, `${name} - ${randomUUID()}`);
  if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('导出目录已存在。');
  await rename(staged, target);
  return target;
}
