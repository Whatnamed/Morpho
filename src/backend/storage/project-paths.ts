import { lstatSync, realpathSync } from 'node:fs';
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

export function materialPath(root: string, path: string, internal = false) {
  if (path.includes('\\') || path.includes(':') || path.split('/').some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p))) throw new ProjectError('invalid', 'Invalid material path');
  const actual = projectPath(root, path);
  for (const p of [path, relative(root, actual).split(sep).join('/')]) {
    const key = pathKey(p);
    if (key.endsWith('.morpho') || (key.startsWith('.morpho/') && !(internal && (key.startsWith('.morpho/snapshots/') || key.startsWith('.morpho/internal/'))))) throw new ProjectError('invalid', 'Internal file is not a material');
  }
  return actual;
}
