import { parentPort, workerData } from 'node:worker_threads';
import { open, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { DocumentInfo, DocumentMime, DocumentPart, PdfRegion } from '../../shared/documents';
import type { AssetValue } from '../../shared/assets';
import { fragments, type DocumentIndex } from '../search/text.ts';

type ReadOptions = { start: number; count: number; offset?: number; limit?: number; layout?: boolean };
const request = workerData as { path: string; name: string; mime: DocumentMime|'text/html'; read?: ReadOptions; output?: string;
  page?: number; region?: PdfRegion; describe?: boolean; version?: string; thumbnail?: boolean; index?: boolean };
const MiB = 1024 * 1024;

async function input() {
  const file = await open(request.path, 'r');
  try {
    const before = await file.stat(), limit = (request.mime === 'application/pdf' ? 256 : ['text/markdown','text/html'].includes(request.mime) ? 8 : 64) * MiB;
    if (!before.isFile() || before.size > limit) throw new Error('文档超过读取大小上限。');
    const bytes = Buffer.alloc(before.size);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat();
    if (length !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('文件在读取期间发生变化。');
    return bytes;
  } finally { await file.close(); }
}

async function deliveryText(bytes:Buffer) {
  const { parse } = await import('parse5');
  const tree = parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  const content = [], pending = [...tree.childNodes].reverse();
  const ignored = new Set(['head','script','style','template','noscript']);
  while (pending.length) {
    const node = pending.pop()!;
    if ('value' in node) content.push(node.value);
    if ('childNodes' in node && !ignored.has(node.tagName) && !node.attrs.some(attr=>attr.name==='hidden')) {
      if (/^(div|section|h[1-6]|p|li|tr|br|article|main)$/.test(node.tagName)) content.push('\n');
      for(let index=node.childNodes.length-1;index>=0;index--)pending.push(node.childNodes[index]);
    }
  }
  return content.join('');
}

function markdown(bytes: Buffer): DocumentPart[] {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw new Error('Markdown 含有无效字符。');
  return text.split(/\n[^\S\n]*\n/).map((paragraph, i) => {
    const title = /^ {0,3}#{1,6}\s+([^\n]+)/.exec(paragraph)?.[1]?.slice(0, 200);
    return { position: i + 1, text: paragraph, noText: !paragraph.trim(), title };
  });
}

async function readParts(total: number, options: ReadOptions, part: (unit: number) => Promise<DocumentPart> | DocumentPart): Promise<AssetValue> {
  const { start, count, offset = 0, limit = 64000 } = options;
  if (start > total) throw new Error('阅读位置超出文档范围。');
  const parts: DocumentPart[] = [];
  let remaining = limit, next: AssetValue['next'];
  for (let unit = start; unit < start + count && unit <= total; unit++) {
    const value = await part(unit), from = unit === start ? offset : 0, length = value.text.length;
    if (from > length) throw new Error('文字偏移超出单元范围。');
    const text = value.text.slice(from, from + remaining), end = from + text.length;
    if (value.page) value.page.runs = value.page.runs.flatMap(run => {
      const left = Math.max(from, run.offset), right = Math.min(end, run.offset + run.text.length);
      if(left>=right)return [];
      const distance=(left-run.offset)*run.width/run.text.length;
      return [{ ...run, text: run.text.slice(left-run.offset,right-run.offset), offset:left,
        x:run.x+Math.cos(run.angle)*distance,y:run.y+Math.sin(run.angle)*distance,width:run.width*(right-left)/run.text.length }];
    });
    parts.push({ ...value, text, offset: from, length });
    remaining -= text.length;
    next = end < length ? { unit, offset: end } : unit < total ? { unit: unit + 1, offset: 0 } : undefined;
    if (end < length || !remaining) break;
  }
  return { total, start, end: parts.at(-1)!.position, truncated: !!next, next, parts };
}

async function indexParts(version: string, total: number, part: (unit: number) => Promise<DocumentPart> | DocumentPart): Promise<DocumentIndex> {
  const parts: DocumentIndex['parts'] = [];
  let remaining = 4_000_000;
  for (let unit = 1; unit <= total; unit++) {
    if (!remaining || unit > 25_000) return { version, parts, state: 'budget' };
    const { text } = await part(unit);
    parts.push(...fragments(text.slice(0, remaining), unit));
    if (text.length > remaining) return { version, parts, state: 'budget' };
    remaining -= text.length;
  }
  return { version, parts, state: parts.length ? 'complete' : 'empty' };
}

async function pdfPart(page: PDFPageProxy, layout: boolean): Promise<DocumentPart> {
  try {
    const {Util} = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const viewport = page.getViewport({ scale: 1 }), content = await page.getTextContent();
    const runs: NonNullable<DocumentPart['page']>['runs'] = [];
    const pieces: string[] = [];
    let length = 0;
    for (const item of content.items) {
      if (!('str' in item)) continue;
      const { str, fontName } = item, style = content.styles[fontName];
      if (str && layout) {
        const [a,b,c,d,x,y] = Util.transform(viewport.transform, item.transform);
        const height = Math.hypot(c, d), angle = Math.atan2(b, a) + (style?.vertical ? Math.PI / 2 : 0);
        runs.push({ offset: length, text: str, x, y, angle, height, width: Math.abs(style?.vertical ? item.height : item.width), ascent: style?.ascent ?? 0.8 });
      }
      const piece = str + (item.hasEOL ? '\n' : ' ');
      pieces.push(piece);
      length += piece.length;
    }
    const text = pieces.join('').trimEnd();
    return { position: page.pageNumber, text, noText: !text.trim(),
      page: layout ? { width: viewport.width, height: viewport.height, rotation: viewport.rotation, runs } : undefined };
  } finally { page.cleanup(); }
}

async function raster(page: PDFPageProxy, region?: PdfRegion): Promise<AssetValue> {
  const {createCanvas}=await import('@napi-rs/canvas');
  const size = page.getViewport({ scale: 1 });
  // Region coordinates are fractions of the viewed, intrinsically rotated page.
  const selection = region ?? { x: 0, y: 0, width: 1, height: 1 };
  const w = size.width * selection.width, h = size.height * selection.height;
  if (w < 1 || h < 1) throw new Error('截图区域过小。');
  const scale = Math.min(region ? 4 : 1.5, (request.thumbnail?192:4096) / Math.max(w, h), Math.sqrt(8 * MiB / (w * h)));
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(w * scale), height = Math.ceil(h * scale), canvas = createCanvas(width, height);
  const dx = -viewport.width * selection.x, dy = -viewport.height * selection.y;
  await page.render({ canvasContext: canvas.getContext('2d') as never, viewport, canvas: canvas as never,
    transform: [1, 0, 0, 1, dx, dy] }).promise;
  const image = await canvas.encode('png');
  if (request.output) await writeFile(request.output, image, { flag: 'wx' });
  return { metadata: { mime: 'image/png', width, height }, imageData: request.output ? undefined : image.toString('base64') };
}

async function readPdf(bytes: Buffer, version: string): Promise<AssetValue | DocumentIndex> {
  const {getDocument}=await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('文件不是 PDF。');
  const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  try {
    const doc = await task.promise, total = doc.numPages, metadata = { mime: 'application/pdf', pages: total };
    if (request.index) return await indexParts(version, total, async unit => pdfPart(await doc.getPage(unit), false));
    if (request.page || request.region) return await raster(await doc.getPage(request.region?.page ?? request.page!), request.region);
    if (request.read) return { metadata, ...await readParts(total, request.read, async unit => pdfPart(await doc.getPage(unit), !!request.read?.layout)) };
    if (!request.describe) return { metadata };
    const outline: DocumentInfo['outline'] = [];
    const items = await doc.getOutline();
    async function visit(nodes: NonNullable<typeof items>, depth: number) {
      for (const item of nodes) {
        try {
          const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
          const target = dest?.[0];
          const unit = typeof target === 'number' ? target + 1 : target && typeof target === 'object' ? await doc.getPageIndex(target) + 1 : 0;
          const kind=dest?.[1]?.name as string|undefined;
          let pagePoint: {x:number;y:number}|undefined;
          if (unit>0 && unit<=total && kind && ['XYZ','FitH','FitBH','FitV','FitBV','FitR'].includes(kind)) {
            const page=await doc.getPage(unit), viewport=page.getViewport({scale:1});
            const left=(kind==='FitH'||kind==='FitBH'?undefined:dest?.[2])??page.view[0];
            const top=(kind==='FitV'||kind==='FitBV'?undefined:kind==='FitR'?dest?.[5]:kind==='XYZ'?dest?.[3]:dest?.[2])??page.view[3];
            if(typeof left==='number' && typeof top==='number') {
              const [x,y]=viewport.convertToViewportPoint(left,top);
              pagePoint={x:Math.max(0,Math.min(1,x/viewport.width)),y:Math.max(0,Math.min(1,y/viewport.height))};
            }
          }
          if(unit>0&&unit<=total)outline.push({ title:item.title,unit,depth,...pagePoint&&{pagePoint} });
        } catch { /* Broken destinations have no usable location. */ }
        if (item.items.length) await visit(item.items, depth + 1);
      }
    }
    if (items) await visit(items, 0);
    return { metadata, document: { name: request.name, mime: 'application/pdf', version, total, outline } };
  } finally { await task.destroy(); }
}

try {
  const bytes = await input(), version = createHash('sha256').update(bytes).digest('hex');
  if (request.version && request.version !== version) throw new Error('文档版本已变化，请刷新后重新选择。');
  if (request.mime === 'application/pdf') parentPort!.postMessage({ ...await readPdf(bytes, version), version });
  else if (request.mime === 'text/html') {
    if (!request.index) throw new Error('HTML 交付物使用隔离预览。');
    const body = await deliveryText(bytes);
    parentPort!.postMessage(await indexParts(version,1,()=>({position:1,text:body})));
  }
  else {
    const plain = request.mime === 'text/markdown';
    if(!plain&&bytes.subarray(0,4).toString('hex')!=='504b0304')throw new Error('Office 文件不是有效的 OOXML ZIP 容器。');
    const parts = plain ? markdown(bytes) : await (await import('./office.ts')).readOffice(bytes, request.mime.endsWith('wordprocessingml.document') ? 'docx' : 'pptx');
    const total = parts.length, metadata = { mime: request.mime };
    const result = request.read ? await readParts(total, request.read, unit => parts[unit - 1]) : {};
    const outline = request.describe ? parts.flatMap(part => part.title ? [{ title: part.title, unit: part.position, depth: 0 }] : []) : [];
    const document = request.describe ? { name: request.name, mime: request.mime, version, total, outline,
      notice: plain ? undefined : '文本视图。原版式、图片及嵌入内容请打开原件查看。' } : undefined;
    parentPort!.postMessage(request.index ? await indexParts(version, total, unit => parts[unit - 1]) : { ...result, metadata, document, version });
  }
} catch (error) { parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
