import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { normalizeAvatar } from './profile-avatar';

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'morpho-photo-')); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

test('normalizes photo pixels and rejects SVG, oversized files and oversized decoded dimensions', async () => {
  const path = join(directory, 'input.png');
  const writePng = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: '#377b6f' } }).png().toFile(path);
  await writePng(333, 188);
  const avatar = await normalizeAvatar(path);
  expect(avatar).toMatch(/^data:image\/webp;base64,/);
  expect(await sharp(Buffer.from(avatar.split(',')[1], 'base64')).metadata()).toMatchObject({ width: 128, height: 128, format: 'webp' });
  await writeFile(path, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>');
  await expect(normalizeAvatar(path)).rejects.toThrow('无法读取头像');
  await truncate(path, 12 * 1024 * 1024 + 1);
  await expect(normalizeAvatar(path)).rejects.toThrow('12 MB');
  await writePng(5_000, 5_000);
  await expect(normalizeAvatar(path)).rejects.toThrow('2400 万像素');
});
