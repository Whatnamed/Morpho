import { lstatSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { ProjectError } from './database';

export function pathKey(path: string) { return process.platform === 'win32' ? path.toLowerCase() : path; }
export function projectPath(root: string, path: string) {
  if (pathKey(realpathSync(root)) !== pathKey(root)) throw new ProjectError('invalid', 'Project directory has been redirected');
  const target = resolve(root, path);
  let existing = target;
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
  const real = realpathSync(existing);
  const rel = relative(pathKey(root), pathKey(real));
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ProjectError('invalid', 'Internal path escapes project directory');
  return resolve(real, relative(existing, target));
}
export function projectDatabaseFiles(root: string) {
  const db = projectPath(root, '.morpho/project.sqlite');
  return [db, ...['-wal', '-shm', '-journal'].flatMap(suffix => [projectPath(root, `.morpho/project.sqlite${suffix}`), projectPath(root, db + suffix)])];
}
export function projectDatabase(root: string) { return projectDatabaseFiles(root)[0]; }

export function within(path: string, directory: string) {
  const rel = relative(pathKey(directory), pathKey(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function protectedFiles(root: string) {
  return [...projectDatabaseFiles(root), ...readdirSync(root).filter(name => name.toLowerCase().endsWith('.morpho')).map(name => projectPath(root, name))].map(pathKey);
}
export function internalMaterialPaths(root: string) { return [...protectedFiles(root), projectPath(root, '.morpho')]; }
export function isInternalMaterial(root: string, actual: string, paths = internalMaterialPaths(root)) {
  return paths.some(path => within(actual, path));
}
export function materialPath(root: string, path: string, internal = false) {
  if (path.includes('\\') || path.includes(':') || path.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p))) throw new ProjectError('invalid', 'Invalid material path');
  const actual = projectPath(root, path);
  if (protectedFiles(root).includes(pathKey(actual))) throw new ProjectError('invalid', 'Internal file is not a material');
  if (pathKey(path).startsWith('.morpho/trash/') || within(actual,projectPath(root,'.morpho/trash')))
    throw new ProjectError('invalid','Trash bytes are not ordinary materials');
  const allowedAsset = internal && ['snapshots', 'internal'].some(dir => within(actual, projectPath(root, `.morpho/${dir}`)));
  if (!allowedAsset && (pathKey(path).startsWith('.morpho/') || isInternalMaterial(root, actual))) throw new ProjectError('invalid', 'Internal file is not a material');
  return actual;
}
export function resourceName(name: string) {
  if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name) || /(?:^|\.)morpho$/i.test(name)) {
    throw new ProjectError('invalid', '文件名无效或由项目保留。');
  }
  return name;
}
export function resourcePath(root: string, path: string, nested: string[] = []) {
  if (!path) return projectPath(root, '');
  let partial = root;
  for (const part of path.split('/')) {
    resourceName(part);
    partial = resolve(partial, part);
    const info = lstatSync(partial, { throwIfNoEntry: false });
    if (info?.isSymbolicLink() || nested.some(dir => within(partial, dir)) ||
        (info?.isDirectory() && lstatSync(resolve(partial, '.morpho'), { throwIfNoEntry: false }))) {
      throw new ProjectError('invalid', '路径包含链接或其他项目。');
    }
  }
  const actual = materialPath(root, path);
  const info = lstatSync(actual, { throwIfNoEntry: false });
  if (info?.isFile() && info.nlink > 1 && internalMaterialPaths(root).some(x => {
    const protectedInfo = statSync(x, { throwIfNoEntry: false });
    return protectedInfo?.isFile() && info.ino === protectedInfo.ino && info.dev === protectedInfo.dev;
  })) throw new ProjectError('invalid', '文件指向项目内部数据。');
  return actual;
}
export function trashPath(root: string, path: string) {
  if (!/^\.morpho\/trash\/[a-f0-9-]{36}$/.test(path)) throw new ProjectError('invalid', '无效的项目回收位置。');
  let current = root;
  for (const part of path.split('/')) {
    current = resolve(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ProjectError('invalid', '项目回收位置包含链接。');
  }
  if (pathKey(projectPath(root, path)) !== pathKey(current)) throw new ProjectError('invalid', '项目回收位置已重定向。');
  return current;
}
export function temporaryPath(root: string, path: string) {
  if (!/^\.morpho\/tmp\/[a-f0-9-]+(?:\.(?:png|jpe?g|webp|tiff?|avif|gif))?$/.test(path)) throw new ProjectError('invalid', 'Invalid frozen input path');
  const actual = projectPath(root, path);
  if (!within(actual, projectPath(root, '.morpho/tmp')) || within(actual,projectPath(root,'.morpho/trash'))) throw new ProjectError('invalid', 'Frozen input escaped temporary directory');
  return actual;
}
export function cacheDirectory(root: string) {
  const morphoRoot = projectPath(root, '.morpho');
  const cacheDir = projectPath(root, '.morpho/cache');
  const protectedList = protectedFiles(root);
  if (!within(cacheDir, morphoRoot) || pathKey(cacheDir) === pathKey(morphoRoot) || protectedList.includes(pathKey(cacheDir)) || protectedList.some(p => within(p, cacheDir))) {
    throw new ProjectError('invalid', 'Cache directory points to a protected or non-cache location');
  }
  for (const reserved of ['tmp', 'snapshots', 'internal', 'trash']) {
    if (within(cacheDir, projectPath(root, `.morpho/${reserved}`))) {
      throw new ProjectError('invalid', 'Cache directory overlaps a protected internal directory');
    }
  }
  return cacheDir;
}
export function cachePath(root: string, name: string) {
  if (!/^[a-f0-9-]+(?:-(?:thumb|page)-[1-9][0-9]*\.png|\.tmp)$/.test(name)) {
    throw new ProjectError('invalid', 'Invalid cache file name');
  }
  const dir = cacheDirectory(root);
  const candidate = resolve(dir, name);
  const existing = lstatSync(candidate, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new ProjectError('invalid', 'Cache entry must be a regular file');
  }
  const actual = projectPath(root, `.morpho/cache/${name}`);
  if (!within(actual, dir) || pathKey(actual) === pathKey(dir) || protectedFiles(root).includes(pathKey(actual))) {
    throw new ProjectError('invalid', 'Cache path escaped cache directory');
  }
  return actual;
}
