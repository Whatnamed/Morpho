import { execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, dirname, extname, isAbsolute, join, parse, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { pathKey } from '../backend/storage/project-paths';

const exec = promisify(execFile);
const windows = process.env.SystemRoot ?? 'C:\\Windows';
const system = join(windows, 'System32');
function includesPath(directory: string, path: string) {
  const rel = relative(pathKey(directory), pathKey(path));
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function syncFolder(path: string) {
  return /(?:^|[\\/])(?:OneDrive(?: - [^\\/]+)?|Dropbox|Google Drive|iCloudDrive)(?:[\\/]|$)/i.test(path) ||
    [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial].some(root => root && includesPath(root, path));
}

export async function defaultProjectLocation(dataDirectory: string) {
  if (process.env.MORPHO_DATA_DIRECTORY) return join(dataDirectory, 'Morpho Projects');
  if (process.platform === 'win32') {
    const roots = await exec(join(system, 'WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command',
      "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object { $_.Name }"
    ], { timeout: 4000, windowsHide: true }).then(result => result.stdout.trim().split(/\r?\n/)).catch(() => []);
    const systemDrive = parse(windows).root, installation = dirname(process.execPath);
    for (const candidate of roots) {
      if (!/^[a-z]:\\$/i.test(candidate) || pathKey(candidate) === pathKey(systemDrive)) continue;
      const path = join(candidate, 'Morpho Projects');
      if (syncFolder(path) || includesPath(installation, path)) continue;
      try {
        const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
        if (info && !info.isDirectory()) continue;
        const probe = await mkdtemp(join(info ? path : candidate, '.morpho-write-'));
        await rmdir(probe);
        return path;
      } catch { /* No write access to this location. */ }
    }
  }
  return join(homedir(), 'Morpho Projects');
}

export function entryArguments(args: string[]) {
  return args.filter(argument => isAbsolute(argument) && extname(argument).toLowerCase() === '.morpho').map(argument => resolve(argument));
}

export async function safeTrashTarget(path: string, dataDirectory: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || pathKey(await realpath(path)) !== pathKey(path) ||
      [homedir(), dataDirectory, process.execPath, process.cwd()].some(protectedPath => includesPath(path, protectedPath)) ||
      [windows, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].some(protectedPath => protectedPath && includesPath(protectedPath, path)) ||
      /^\$Recycle\.Bin(?:[\\/]|$)/i.test(relative(parse(path).root, path))) {
    throw new Error('该目录是系统、应用或用户主目录，无法移到回收站。');
  }
}

export async function registerProjectAssociation(executable: string) {
  const classes = 'HKCU\\Software\\Classes', application = 'HKCU\\Software\\Morpho\\Capabilities';
  const progId = 'Morpho.Project.1';
  const values = [
    [classes + '\\' + progId, '/ve', 'Morpho Project'],
    [classes + '\\' + progId + '\\shell\\open\\command', '/ve', '"' + executable + '" "%1"'],
    [classes + '\\.morpho\\OpenWithProgids', '/v', progId, ''],
    [application, '/v', 'ApplicationName', 'Morpho'],
    [application, '/v', 'ApplicationDescription', 'Morpho desktop design workspace'],
    [application + '\\FileAssociations', '/v', '.morpho', progId],
    ['HKCU\\Software\\RegisteredApplications', '/v', 'Morpho', 'Software\\Morpho\\Capabilities']
  ];
  for (const [key, flag, name, data] of values) {
    const target = flag === '/ve' ? [flag] : [flag, name];
    await exec(join(system, 'reg.exe'), ['add', key, ...target, '/t', 'REG_SZ', '/d', data ?? name, '/f'], { windowsHide: true });
  }
}
