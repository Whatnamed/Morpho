import { createHash } from 'node:crypto';
import { closeSync, createWriteStream, fstatSync, openSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { fromFd, type Entry, type ZipFile } from 'yauzl';
import { z } from 'zod';
import { windowsDeviceName } from '../../shared/deliverables';
import { resourceName } from '../storage/project-paths';

export const databasePath = '.morpho/project.sqlite';
export const manifestPath = '.morpho/backup.json';
const GiB = 1024 ** 3;
export const backupLimits = { archive: 128 * GiB, total: 128 * GiB, file: 32 * GiB, entries: 100_000, manifest: 32 * 1024 ** 2 };
export const backupDirectory = ['snapshots', 'internal', 'skills', 'trash'];
export function backupPath(path: string) {
  if (/[\x7f-\x9f]/.test(path)) throw new Error('备份路径含控制字符。');
  const parts = path.split('/');
  if (path.length > 1024 || parts.length > 32 || parts.some(part => part.length > 255)) throw new Error('备份路径超过长度或层级限制。');
  if (parts[0] === '.morpho') {
    if (parts.length === 1 || path === databasePath || path === manifestPath) return path;
    if (!backupDirectory.includes(parts[1])) throw new Error('不支持的项目内部路径：' + path);
    parts.shift();
  }
  for (const part of parts) {
    if (windowsDeviceName(part)) throw new Error('备份路径使用 Windows 保留名称：' + part);
    resourceName(part);
  }
  return path;
}

const pathValue = z.string().min(1).max(1024);
const Proof = z.strictObject({ path: pathValue, bytes: z.int().nonnegative().max(backupLimits.file), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
export const BackupManifest = z.strictObject({
  format: z.literal('morpho-project-backup'), version: z.literal(1), projectId: z.uuid(), name: z.string().min(1),
  schema: z.int().positive(), includesChat: z.boolean(), createdAt: z.iso.datetime(),
  files: z.array(Proof).max(backupLimits.entries), directories: z.array(pathValue).max(backupLimits.entries),
  missing: z.array(z.string().max(2048)).max(backupLimits.entries)
});
export type BackupManifest = z.infer<typeof BackupManifest>;
export type Proof = z.infer<typeof Proof>;

function entriesAllowed(paths: { path: string; directory: boolean }[]) {
  if (paths.length > backupLimits.entries) throw new Error('备份条目超过 100,000 项。');
  const nodes = new Map<string, { path: string; directory: boolean; explicit: boolean }>();
  for (const { path, directory } of paths) {
    backupPath(path);
    if (directory && (path === databasePath || path === manifestPath) || !directory && (path === '.morpho' ||
      backupDirectory.some(dir => path === '.morpho/' + dir))) throw new Error('备份内部条目类型无效：' + path);
    const parts = path.split('/');
    for (const [index] of parts.entries()) {
      const name = parts.slice(0, index + 1).join('/'), key = name.toLowerCase(), old = nodes.get(key);
      const explicit = index === parts.length - 1;
      const folder = !explicit || directory;
      if (old && (old.path !== name || old.directory !== folder || old.explicit && explicit))
        throw new Error('备份条目重复或路径冲突：' + name);
      nodes.set(key, { path: name, directory: folder, explicit: explicit || !!old?.explicit });
    }
  }
}

export function validateManifest(raw: unknown) {
  const manifest = BackupManifest.parse(raw);
  const files = new Map(manifest.files.map(file => [file.path, file]));
  if (!files.has(databasePath) || files.has(manifestPath)) throw new Error('备份清单缺少项目数据库或包含保留条目。');
  entriesAllowed([...manifest.files.map(file => ({path: file.path, directory: false})),
    ...manifest.directories.map(path => ({path, directory: true})), {path: manifestPath, directory: false}]);
  if (manifest.files.reduce((total, file) => total + file.bytes, 0) > backupLimits.total)
    throw new Error('备份解压内容超过 128 GiB。');
  return manifest;
}

function readZip(fd: number) {
  return new Promise<ZipFile>((resolve, reject) => {
    fromFd(fd, { lazyEntries: true, autoClose: false, strictFileNames: true }, (error, zip) => error ? reject(error) : resolve(zip));
  });
}

function entryPath(entry: Entry) {
  const name = entry.fileName;
  const directory = name.endsWith('/');
  const type = (entry.externalFileAttributes >>> 16) & 0o170000;
  const dosDirectory = (entry.externalFileAttributes & 0x10) !== 0;
  if ((type && type !== (directory ? 0o040000 : 0o100000)) || dosDirectory && !directory ||
      !entry.canDecodeFileData() || entry.isEncrypted() || directory && entry.uncompressedSize !== 0)
    throw new Error('ZIP 条目类型、压缩或加密方式不受支持：' + name);
  return { path: backupPath(directory ? name.slice(0, -1) : name), directory };
}

async function readEntry(zip: ZipFile, entry: Entry, limit: number, destination?: string) {
  if (entry.uncompressedSize > limit) throw new Error('ZIP 条目超过允许大小：' + entry.fileName);
  const header = await zip.readLocalFileHeaderPromise(entry);
  if (!header.fileName.equals(entry.fileNameRaw) || header.compressionMethod !== entry.compressionMethod ||
      header.generalPurposeBitFlag !== entry.generalPurposeBitFlag) throw new Error('ZIP 条目头与目录不匹配：' + entry.fileName);
  const hash = createHash('sha256'), chunks: Buffer[] = [];
  let bytes = 0, crc = 0;
  const stream = await zip.openReadStreamPromise(entry);
  async function* counted(source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('ZIP 实际解压内容超过允许大小：' + entry.fileName);
      crc = crc32(chunk, crc);
      hash.update(chunk);
      yield chunk;
    }
  }
  if (destination) {
    await pipeline(stream, counted, createWriteStream(destination, { flags: 'wx', flush: true }));
  } else {
    for await (const chunk of counted(stream)) if (entry.fileName === manifestPath) chunks.push(chunk);
  }
  if (bytes !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('ZIP 字节数量或 CRC 校验失败：' + entry.fileName);
  return { bytes, sha256: hash.digest('hex'), text: chunks.length ? Buffer.concat(chunks).toString('utf8') : '' };
}

export async function readBackupArchive(source: string, destination?: string, metadataOnly = false) {
  const selected = await lstat(source);
  if (!selected.isFile()) throw new Error('请选择普通 ZIP 文件。');
  const input = openSync(source, 'r');
  let zip: ZipFile | undefined;
  try {
    const before = fstatSync(input);
    if (!before.isFile() || before.dev !== selected.dev || before.ino !== selected.ino || before.size > backupLimits.archive) throw new Error('请选择常规 ZIP 文件，最大 128 GiB。');
    zip = await readZip(input);
    if (zip.entryCount > backupLimits.entries) throw new Error('ZIP 条目超过 100,000 项。');
    const entries: { entry: Entry; path: string; directory: boolean }[] = [];
    for await (const entry of zip.eachEntry()) entries.push({ entry, ...entryPath(entry) });
    entriesAllowed(entries);
    if (entries.reduce((total, { entry }) => total + entry.compressedSize, 0) > backupLimits.archive)
      throw new Error('ZIP 压缩输入超过 128 GiB。');
    const record = entries.find(item => item.path === manifestPath);
    if (!record) throw new Error('缺少 Morpho 项目备份清单。');
    const manifest = validateManifest(JSON.parse((await readEntry(zip, record.entry, backupLimits.manifest)).text));
    const files = new Map(manifest.files.map(file => [file.path, file]));
    const directories = new Set(manifest.directories);
    if (files.size + directories.size + 1 !== entries.length || entries.some(item => item !== record &&
        (item.directory ? !directories.has(item.path) : files.get(item.path)?.bytes !== item.entry.uncompressedSize)))
      throw new Error('ZIP 条目与备份清单不一致。');
    if (!metadataOnly) {
      let total = 0;
      for (const { entry, path, directory } of entries) {
        if (path === manifestPath) continue;
        const target = destination && join(destination, path);
        if (target) await mkdir(directory ? target : dirname(target), { recursive: true });
        const read = await readEntry(zip, entry, Math.min(files.get(path)?.bytes ?? 0, backupLimits.total - total), !directory && target || undefined);
        total += read.bytes;
        if (!directory && read.sha256 !== files.get(path)?.sha256) throw new Error('SHA-256 校验失败：' + path);
      }
    }
    const after = fstatSync(input), current = await lstat(source);
    if (!current.isFile() || [after, current].some(info => info.dev !== before.dev || info.ino !== before.ino ||
        info.size !== before.size || info.mtimeMs !== before.mtimeMs || info.ctimeMs !== before.ctimeMs))
      throw new Error('读取期间备份文件已变化，请重试。');
    return manifest;
  } finally {
    // fromFd owns the descriptor once it has opened the archive.
    if (zip) {
      const closed = new Promise<void>((resolve, reject) => { zip!.once('close', resolve).once('error', reject); });
      zip.close();
      await closed;
    } else closeSync(input);
  }
}
