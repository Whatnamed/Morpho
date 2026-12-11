import type { Stats } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// Copies from one handle and rejects a source changed during the copy.
export async function stableCopy(source: string, destination: string, expectedSha256?: string,
  verify?: (info: Stats) => void) {
  const input = await open(source, 'r');
  let output: Awaited<ReturnType<typeof open>> | undefined;
  let completed = false;
  try {
    output = await open(destination, 'wx');
    const before = await input.stat(); if (!before.isFile()) throw new Error('Not a regular file');
    verify?.(before);
    const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024); let bytes = 0;
    for (;;) { const { bytesRead } = await input.read(buffer, 0, buffer.length, null); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); let written = 0; while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written)).bytesWritten; bytes += bytesRead; }
    const after = await input.stat(), current = await stat(source);
    verify?.(after);
    if (before.size !== bytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.mtimeMs !== before.mtimeMs) throw new Error('Source changed while freezing');
    const sha256 = hash.digest('hex');
    if (expectedSha256 && sha256 !== expectedSha256) throw new Error('Asset changed; copied bytes do not match fixed version');
    await output.sync();
    completed = true;
    return { bytes, sha256 };
  } finally {
    await input.close();
    await output?.close();
    if (output && !completed) await unlink(destination).catch(() => {});
  }
}
