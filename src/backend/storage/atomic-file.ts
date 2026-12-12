import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

export function replaceFileAtomically(path: string, data: string | Buffer, options?: { mode: number; beforeReplace: () => void }) {
  const temporary = join(dirname(path), '.morpho-' + randomUUID() + '.tmp');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, data);
      if (options && process.platform !== 'win32') fchmodSync(fd, options.mode & 0o777);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    options?.beforeReplace();
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
