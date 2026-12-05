import { copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { extname, join } from 'node:path';
import { documentMime } from '../../shared/documents';
import { ProjectError } from '../storage/database';
import { pathKey, resourceName } from '../storage/project-paths';

export function ordinaryPath(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new ProjectError('invalid', 'Skill 文件或目录不存在。');
  if (info.isSymbolicLink() || pathKey(realpathSync(path)) !== pathKey(path) || (info.isFile() && info.nlink > 1)) {
    throw new ProjectError('invalid', 'Skill 路径包含链接、重定向或越出授权目录。');
  }
  if (!info.isDirectory() && !info.isFile()) throw new ProjectError('invalid', 'Skill 路径不是普通文件或目录。');
  return info;
}

export function skillFile(root: string, relative: string) {
  let path = root;
  let info = ordinaryPath(root);
  for (const part of relative.split('/')) {
    if (!info.isDirectory()) throw new ProjectError('invalid', 'Skill 路径中的上级不是目录。');
    try { path = join(path, resourceName(part)); }
    catch { throw new ProjectError('invalid', 'Skill 相对路径不合法。'); }
    info = ordinaryPath(path);
  }
  if (!info.isFile()) throw new ProjectError('invalid', '目标不是普通文件。');
  return path;
}

const MAX_PACKAGE_ENTRIES = 2_000;
const MAX_COPY_BYTES = 64 * 1024 * 1024;

export function packageEntries(root: string, strict: boolean, limit = MAX_PACKAGE_ENTRIES) {
  const entries: { path: string; directory: boolean; size: number }[] = [];
  let omitted = false;
  const dirs = [''];
  while (dirs.length) {
    const dir = dirs.pop()!;
    let names: string[];
    try { names = readdirSync(join(root, dir)).sort(); }
    catch (error) {
      if (strict) throw error;
      omitted = true;
      continue;
    }
    for (const name of names) {
      if (entries.length >= limit) {
        if (strict) throw new ProjectError('invalid', `Skill 包超过 ${MAX_PACKAGE_ENTRIES} 个文件和目录。`);
        return { entries, omitted: true };
      }
      const path = dir ? `${dir}/${name}` : name;
      try {
        resourceName(name);
        if (path.length > 1024) throw new ProjectError('invalid', 'Skill 包内路径过长。');
        const info = ordinaryPath(join(root, path));
        entries.push({ path, directory: info.isDirectory(), size: info.size });
        if (info.isDirectory()) dirs.push(path);
      } catch (error) {
        if (strict) throw error;
        omitted = true;
      }
    }
  }
  return { entries, omitted };
}

export function copyPackage(source: string, destination: string) {
  const { entries } = packageEntries(source, true);
  const bytes = entries.reduce((sum, entry) => sum + (entry.directory ? 0 : entry.size), 0);
  if (bytes > MAX_COPY_BYTES) throw new ProjectError('invalid', 'Skill 包超过 64 MB 复制上限。');
  for (const { path, directory } of entries) {
    if (directory) mkdirSync(join(destination, path));
    else copyFileSync(skillFile(source, path), join(destination, path));
  }
}

const textExtensions = new Set(['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.html',
  '.css', '.js', '.ts', '.py', '.ps1', '.sh', '.bat', '.cmd', '.toml', '.svg', '.log']);

export function fileActions(path: string) {
  const extension = extname(path).toLowerCase();
  return {
    markdown: extension === '.md' || extension === '.markdown',
    previewable: textExtensions.has(extension),
    openable: ['.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml'].includes(extension) ||
      Boolean(documentMime(extension.slice(1)))
  };
}
