import { lstatSync, realpathSync, readdirSync } from 'node:fs';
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
  const allowedAsset = internal && ['snapshots', 'internal'].some(dir => within(actual, projectPath(root, `.morpho/${dir}`)));
  if (!allowedAsset && (pathKey(path).startsWith('.morpho/') || isInternalMaterial(root, actual))) throw new ProjectError('invalid', 'Internal file is not a material');
  return actual;
}
export function temporaryPath(root: string, path: string) {
  if (!/^\.morpho\/tmp\/[a-f0-9-]+$/.test(path)) throw new ProjectError('invalid', 'Invalid frozen input path');
  const actual = projectPath(root, path);
  if (!within(actual, projectPath(root, '.morpho/tmp'))) throw new ProjectError('invalid', 'Frozen input escaped temporary directory');
  return actual;
}
export function cacheDirectory(root: string) {
  const morphoRoot = projectPath(root, '.morpho');
  const cacheDir = projectPath(root, '.morpho/cache');
  const protectedList = protectedFiles(root);
  if (!within(cacheDir, morphoRoot) || pathKey(cacheDir) === pathKey(morphoRoot) || protectedList.includes(pathKey(cacheDir)) || protectedList.some(p => within(p, cacheDir))) {
    throw new ProjectError('invalid', 'Cache directory points to a protected or non-cache location');
  }
  for (const reserved of ['tmp', 'snapshots', 'internal']) {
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
