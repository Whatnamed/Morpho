import { readFile, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

function cssReferences(text: string, strict: boolean) {
  if (strict) {
    text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(
      /\\(?:([0-9a-f]{1,6})\s?|([\s\S]))/gi,
      (_, hex: string | undefined, literal: string | undefined) => hex
        ? String.fromCodePoint(Math.min(0x10ffff, parseInt(hex, 16))) : literal?.replace(/[\r\n]/g, '') ?? '');
    if (/(?:image-set|src)\s*\(/i.test(text)) throw new Error('交付样式请用 url() 引用附件。');
  }
  return [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|@import\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map(match => match.slice(1).find(value => value !== undefined) ?? '');
}

function htmlReferences(text: string, strict: boolean) {
  const refs: string[] = [], nodes: DefaultTreeAdapterTypes.Node[] = [parse(text)];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
    if (!('attrs' in node)) continue;
    const attr = (name: string) => node.attrs.find(item => item.name === name)?.value;
    const { tagName } = node;
    if (tagName === 'base' && attr('href')) throw new Error('HTML 含有会改变附件路径的 base 元素。');
    if (['audio','embed','iframe','img','script','source','track','video','input'].includes(tagName)) refs.push(attr('src') ?? '');
    if (['img','source'].includes(tagName)) {
      const srcset = attr('srcset') ?? '';
      for (const candidate of srcset.matchAll(/(?:^|,\s*)(data:\S+|[^,\s]+)[^,]*/gi)) refs.push(candidate[1]);
    }
    if (tagName === 'video') refs.push(attr('poster') ?? '');
    if (tagName === 'object') refs.push(attr('data') ?? '');
    if (tagName === 'link' && /(?:^|\s)(stylesheet|icon|preload|modulepreload|manifest)(?:$|\s)/i.test(attr('rel') ?? ''))
      refs.push(attr('href') ?? '');
    if (strict) {
      refs.push(...node.attrs.filter(a => ['href','src','background','poster'].includes(a.name)).map(a => a.value));
      for (const a of node.attrs) if (a.name !== 'style' && /url\s*\(/i.test(a.value)) refs.push(...cssReferences(a.value, true));
    } else if (['image','use'].includes(tagName)) refs.push(attr('href') ?? '');
    if (tagName === 'style') for (const child of node.childNodes) {
      if ('value' in child) refs.push(...cssReferences(child.value, strict));
    }
    refs.push(...cssReferences(attr('style') ?? '', strict));
  }
  return refs;
}

export async function verifyHtmlDependencies(files: { path: string; disk: string }[], strict = false) {
  const registered = new Set(files.map(file => file.path)), external = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  for (const { path, disk } of files) {
    const ext = posix.extname(path).toLowerCase();
    if (!['.html','.htm','.css'].includes(ext)) continue;
    if ((await stat(disk)).size > 8 * 1024 * 1024) throw new Error(`无法核验超过 8 MiB 的 HTML 或样式表：${path}`);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(disk));
    if (path === 'index.html' && !content.trim()) throw new Error('已登记的 HTML 入口为空。');
    const refs = new Set<string>();
    dependencies.set(path, refs);
    for (const raw of ext === '.css' ? cssReferences(content, strict) : htmlReferences(content, strict)) {
      const value = raw.trim();
      if (!value || value.startsWith('#') || /^data:/i.test(value)) continue;
      if (/^(https?:)?\/\//i.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^file:/i.test(value)) {
        external.add(path);
        continue;
      }
      const local = decodeURIComponent(value.split(/[?#]/, 1)[0]);
      if (!local) continue;
      const resolved = posix.join(posix.dirname(path), local);
      if (local.startsWith('/') || /[:\\]/.test(local) || !registered.has(resolved))
        throw new Error(`附件未登记或引用无法独立使用：${path} → ${value.slice(0, 180)}`);
      refs.add(resolved);
    }
  }
  if (strict) {
    if (external.size) throw new Error('交付稿含外部依赖：' + [...external].join('、'));
    const used = new Set(['index.html']);
    for (const path of used) for (const ref of dependencies.get(path) ?? []) used.add(ref);
    const unused = [...registered].find(path => !used.has(path));
    if (unused) throw new Error('交付稿未引用已选附件：' + unused);
  }
  return [...external];
}
