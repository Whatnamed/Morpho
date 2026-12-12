import { open } from 'node:fs/promises';
import sharp from 'sharp';
import { Avatar } from '../shared/preferences';

const maxBytes = 12 * 1024 * 1024;
const maxPixels = 24_000_000;
const formats = new Set(['jpeg', 'png', 'webp', 'heif', 'gif', 'tiff']);

export async function normalizeAvatar(path: string) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) throw new Error('头像必须是 12 MB 以内的图片。');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error('图片文件已变化，请重新选择。');
    try {
      const image = sharp(bytes.subarray(0, offset), { limitInputPixels: maxPixels });
      const { format } = await image.metadata();
      if (!format || !formats.has(format)) throw new Error('Unsupported image format');
      const output = await image.rotate().resize(128, 128, { fit: 'cover', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
      return Avatar.parse('data:image/webp;base64,' + output.toString('base64'));
    } catch {
      throw new Error('无法读取头像。请选择受支持且不超过 2400 万像素的图片。');
    }
  } finally { await file.close(); }
}
