import { readFile, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

const cssReferences = (text: string) => [...text.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi)]
  .map(match => match.slice(1).find(value => value !== undefined) ?? '');

function htmlReferences(text: string) {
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
    if (['image','use'].includes(tagName)) refs.push(attr('href') ?? '');
    if (tagName === 'style') for (const child of node.childNodes) {
      if ('value' in child) refs.push(...cssReferences(child.value));
    }
    refs.push(...cssReferences(attr('style') ?? ''));
  }
  return refs;
}

export async function verifyHtmlDependencies(files: { path: string; disk: string }[]) {
  const registered = new Set(files.map(file => file.path)), external = new Set<string>();
  for (const { path, disk } of files) {
    const ext = posix.extname(path).toLowerCase();
    if (!['.html','.htm','.css'].includes(ext)) continue;
    if ((await stat(disk)).size > 8 * 1024 * 1024) throw new Error(`无法核验超过 8 MiB 的 HTML 或样式表：${path}`);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(disk));
    if (path === 'index.html' && !content.trim()) throw new Error('已登记的 HTML 入口为空。');
    for (const raw of ext === '.css' ? cssReferences(content) : htmlReferences(content)) {
      const value = raw.trim();
      if (!value || value.startsWith('#') || /^data:/i.test(value)) continue;
      if (/^(https?:)?\/\//i.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^file:/i.test(value)) {
        external.add(path);
        continue;
      }
      const local = decodeURIComponent(value.split(/[?#]/, 1)[0]);
      if (!local) continue;
      if (local.startsWith('/') || /[:\\]/.test(local) || !registered.has(posix.join(posix.dirname(path), local)))
        throw new Error(`附件未登记或引用无法独立使用：${path} → ${value.slice(0, 180)}`);
    }
  }
  return [...external];
}
