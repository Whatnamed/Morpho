import { posix } from 'node:path';
import { crc32 } from 'node:zlib';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { fromBufferPromise, type Entry } from 'yauzl';
import type { DocumentPart } from '../../shared/documents';

const MiB = 1024 * 1024;
const transitional = 'http://schemas.openxmlformats.org/';
const strict = 'http://purl.oclc.org/ooxml/';
const namespaces = (part: string) => [transitional + part + '/2006/main', strict + part + '/main'];
const word = namespaces('wordprocessingml'), presentation = namespaces('presentationml'), drawing = namespaces('drawingml');
const rels = [transitional + 'officeDocument/2006/relationships', strict + 'officeDocument/relationships'];
const packages = 'http://schemas.openxmlformats.org/package/2006/';
const is = (tag: SaxesTagNS, ns: string[], local: string) => ns.includes(tag.uri) && tag.local === local;
const attr = (tag: SaxesTagNS, name: string, ns = '') => Object.values(tag.attributes).find(a => a.uri === ns && a.local === name)?.value;

function xml(bytes: Buffer, root: (tag: SaxesTagNS) => boolean, visit: (tag: SaxesTagNS, frames: SaxesTagNS[], close: boolean) => void,
  content?: (value: string, frames: SaxesTagNS[]) => void) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0x3c && bytes[1] === 0
    ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[1] === 0x3c ? 'utf-16be' : 'utf-8';
  const parser = new SaxesParser({ xmlns: true }), frames: SaxesTagNS[] = [];
  parser.on('doctype', () => { throw new Error('Office XML 不允许 DTD。'); });
  parser.on('xmldecl', declaration => {
    if (declaration.encoding && !/^utf-(?:8|16|16le|16be)$/i.test(declaration.encoding)) throw new Error('不支持该 Office XML 编码。');
  });
  parser.on('opentag', tag => {
    if ((!frames.length && !root(tag)) || frames.length >= 128) throw new Error('Office XML 部件类型不匹配或嵌套过深。');
    frames.push(tag);
    visit(tag, frames, false);
  });
  parser.on('closetag', tag => { visit(tag, frames, true); frames.pop(); });
  parser.on('text', value => content?.(value, frames));
  parser.on('cdata', value => content?.(value, frames));
  parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
}

// Adapts the historical PPTX relationship resolver to OPC targets read by the worker.
function partPath(base: string, target: string) {
  const decoded = decodeURIComponent(target);
  if (!decoded || /[:?#\\\x00-\x1f]/.test(decoded) || decoded.startsWith('//')) throw new Error('Office 关系目标不是本地部件。');
  const resolved = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(base, decoded));
  if (resolved.startsWith('../') || resolved === '..' || resolved === '.') throw new Error('Office 关系目标越界。');
  return resolved;
}

export async function readOffice(bytes: Buffer, format: 'docx' | 'pptx') {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  try {
    if (zip.entryCount > 4096) throw new Error('Office 包的 ZIP 条目过多。');
    const index = new Map<string, Entry>();
    for await (const entry of zip.eachEntry()) {
      const key = entry.fileName.toLowerCase();
      if (index.has(key) || /[:\x00-\x1f]/.test(key) || key.split('/').slice(0, -1).some(segment => !segment || segment === '.')) {
        throw new Error('Office 包包含重复或无效的 ZIP 路径。');
      }
      index.set(key, entry);
    }
    const budget = { bytes: 0, parts: 0 };
    async function read(name: string) {
      const entry = index.get(name.toLowerCase());
      if (!entry || entry.fileName !== name) throw new Error('Office 部件缺失：' + name);
      if (++budget.parts > 1024 || entry.uncompressedSize > 8 * MiB || entry.uncompressedSize + budget.bytes > 32 * MiB) {
        throw new Error('Office 内容超过解压预算。');
      }
      const chunks: Buffer[] = [];
      let size = 0, checksum = 0;
      for await (const data of await zip.openReadStreamPromise(entry)) {
        const chunk = data as Buffer;
        size += chunk.length;
        budget.bytes += chunk.length;
        if (size > 8 * MiB || budget.bytes > 32 * MiB) throw new Error('Office 实际解压内容超过预算。');
        checksum = crc32(chunk,checksum);
        chunks.push(chunk);
      }
      if (checksum !== entry.crc32) throw new Error('Office ZIP 部件校验失败。');
      return Buffer.concat(chunks, size);
    }
    async function relationships(name: string) {
      const result = new Map<string, { target: string; type: string; mode?: string }>();
      xml(await read(name), tag => is(tag, [packages + 'relationships'], 'Relationships'), (tag, frames, close) => {
        if (close || frames.length !== 2 || !is(tag, [packages + 'relationships'], 'Relationship')) return;
        const id = attr(tag, 'Id'), target = attr(tag, 'Target'), type = attr(tag, 'Type');
        if (!id || !target || !type || result.has(id)) throw new Error('Office 部件关系缺失或重复。');
        result.set(id, { target, type, mode: attr(tag, 'TargetMode') });
      });
      return result;
    }
    const root = [...(await relationships('_rels/.rels')).values()].filter(r => rels.some(ns => r.type === ns + '/officeDocument'));
    if (root.length !== 1 || root[0].mode?.toLowerCase() === 'external') throw new Error('Office 主文档关系无效。');
    const main = partPath('', root[0].target);
    const contentTypes = new Map<string, string>();
    xml(await read('[Content_Types].xml'), tag => is(tag, [packages + 'content-types'], 'Types'), (tag, frames, close) => {
      if (close || frames.length !== 2 || !is(tag, [packages + 'content-types'], 'Override')) return;
      const name = attr(tag, 'PartName'), type = attr(tag, 'ContentType');
      if (!name?.startsWith('/') || !type) throw new Error('Office 部件类型无效。');
      const key = partPath('', name).toLowerCase();
      if (contentTypes.has(key)) throw new Error('Office 部件类型重复。');
      contentTypes.set(key, type);
    });
    const parts: DocumentPart[] = [];
    if (format === 'docx') {
      if (contentTypes.get(main.toLowerCase()) !== 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml') throw new Error('文件不是 DOCX 文档。');
      const paragraphs: Array<{ text: string; heading: boolean }> = [];
      xml(await read(main), tag => is(tag, word, 'document'), (tag, frames, close) => {
        if (!frames.some(frame => is(frame, word, 'body'))) return;
        if (!close && is(tag, word, 'p')) paragraphs.push({ text: '', heading: false });
        const current = paragraphs.at(-1);
        if (!current) return;
        if (!close && is(tag, word, 'pStyle')) current.heading ||= /^Heading[1-9]$|^Title$/i.test(attr(tag, 'val', tag.uri) ?? '');
        if (!close && is(tag, word, 'outlineLvl')) current.heading = true;
        if (!close && is(tag, word, 'tab')) current.text += '\t';
        if (!close && is(tag, word, 'br')) current.text += '\n';
        if (close && is(tag, word, 'p')) {
          paragraphs.pop();
          const text = current.text.trim();
          parts.push({ position: parts.length + 1, text, noText: !text, title: current.heading && text ? text.slice(0, 200) : undefined });
          if(parts.length>25000)throw new Error('Office 文档段落数量超过读取预算。');
        }
      }, (value, frames) => {
        const current = paragraphs.at(-1), tag = frames.at(-1);
        if (current && tag && is(tag, word, 't')) current.text += value;
      });
    } else {
      if (contentTypes.get(main.toLowerCase()) !== 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml') throw new Error('文件不是 PPTX 演示文档。');
      const ids: string[] = [];
      xml(await read(main), tag => is(tag, presentation, 'presentation'), (tag, frames, close) => {
        if (close || frames.length !== 3 || !is(frames[1], presentation, 'sldIdLst') || !is(tag, presentation, 'sldId')) return;
        const id = rels.map(ns => attr(tag, 'id', ns)).find(Boolean);
        if (!id || ids.includes(id)) throw new Error('PPTX 幻灯片顺序无效。');
        ids.push(id);
      });
      const base = posix.dirname(main), links = await relationships(posix.join(base, '_rels', posix.basename(main) + '.rels'));
      for (const id of ids) {
        const link = links.get(id);
        if (!link || link.mode?.toLowerCase() === 'external' || !rels.some(ns => link.type === ns + '/slide')) throw new Error('PPTX 幻灯片关系缺失或引用外部内容。');
        const path = partPath(base, link.target);
        if (contentTypes.get(path.toLowerCase()) !== 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml') throw new Error('PPTX 幻灯片部件类型无效。');
        const lines: string[] = [];
        let line = '', title: string | undefined, titleShape = false;
        xml(await read(path), tag => is(tag, presentation, 'sld'), (tag, _frames, close) => {
          if (!close && is(tag, presentation, 'sp')) titleShape = false;
          if (!close && is(tag, presentation, 'ph')) titleShape = ['title', 'ctrTitle'].includes(attr(tag, 'type') ?? '');
          if (!close && is(tag, drawing, 'br')) line += '\n';
          if (close && is(tag, drawing, 'p') && line.trim()) {
            if (titleShape && !title) title = line.trim().slice(0, 200);
            lines.push(line.trim());
            line = '';
          }
        }, (value, frames) => { const tag = frames.at(-1); if (tag && is(tag, drawing, 't')) line += value; });
        parts.push({ position: parts.length + 1, text: lines.join('\n'), noText: !lines.length, title });
      }
    }
    if (!parts.length) throw new Error('Office 文档没有可定位的段落或幻灯片。');
    return parts;
  } finally { zip.close(); }
}
