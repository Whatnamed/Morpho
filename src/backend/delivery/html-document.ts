import { defaultTreeAdapter, parse, parseFragment, serialize, type DefaultTreeAdapterTypes as Html } from 'parse5';
import { HTML_SOURCE_CHARS } from '../../shared/deliverables';
import { ProjectError } from '../storage/database';

// Keep layout in the draft. Navigation runs identically over file:// and the preview protocol.
const navigation = [
  '<style>[data-morpho-page][hidden]{display:none!important}#morpho-pages{position:fixed;bottom:12px;right:12px;z-index:2147483647;padding:6px;background:#fff;color:#111;border-radius:6px;font:14px system-ui}</style>',
  '<nav id="morpho-pages" aria-label="翻页"><button type="button">上一页</button> <output aria-live="polite"></output> <button type="button">下一页</button></nav>',
  '<script>(()=>{const pages=[...document.querySelectorAll("[data-morpho-page]")];',
  'const nav=document.getElementById("morpho-pages"), [prev,next]=nav.querySelectorAll("button"), out=nav.querySelector("output");',
  'let page=0;function show(i){page=Math.max(0,Math.min(i,pages.length-1));',
  'pages.forEach((p,j)=>p.hidden=j!==page);prev.disabled=page===0;next.disabled=page===pages.length-1;out.textContent=(page+1)+" / "+pages.length;window.scrollTo(0,0)}',
  'prev.onclick=()=>show(page-1);next.onclick=()=>show(page+1);',
  'document.addEventListener("keydown",e=>{if(e.altKey||e.ctrlKey||e.metaKey||e.defaultPrevented)return;',
  'if(["ArrowLeft","PageUp","ArrowRight","PageDown"].includes(e.key)){e.preventDefault();show(page+(["ArrowLeft","PageUp"].includes(e.key)?-1:1))}});',
  'show(0)})();</script>'
].join('');

export function* htmlElements(root: Html.ParentNode): Generator<Html.Element> {
  for (const node of root.childNodes) if ('tagName' in node) {
    yield node;
    yield* htmlElements(node);
  }
}

export function authoredHtml(html: string) {
  return html.replace(navigation, '');
}

export function prepareHtml(input: string) {
  const document = parse(authoredHtml(input));
  const pages = new Set<Html.Element>();
  const charsets:Html.Element[]=[];
  let head:Html.Element|undefined, body:Html.Element|undefined;
  for (const node of htmlElements(document)) {
    const attr = (key: string) => node.attrs.find(a => a.name === key)?.value;
    if (node.tagName==='head') head=node;
    if (node.tagName==='body') body=node;
    if (node.tagName==='meta' && attr('charset')!==undefined) charsets.push(node);
    if (node.namespaceURI!=='http://www.w3.org/1999/xhtml' ||
        ['script','iframe','frame','frameset','object','embed','base','form','template','noscript','plaintext','xmp'].includes(node.tagName) ||
        node.tagName === 'meta' && attr('http-equiv') !== undefined ||
        node.tagName === 'link' && !['stylesheet', 'icon'].includes(attr('rel')?.toLowerCase() ?? '') ||
        node.attrs.some(a => /^on/i.test(a.name) || ['srcdoc','srcset','ping','autofocus'].includes(a.name)) ||
        node.tagName === 'a' && attr('href') && !attr('href')!.startsWith('#') ||
        attr('id') === 'morpho-pages') throw new ProjectError('invalid', '交付稿仅支持静态页面和内置翻页。请移除外链导航、脚本或嵌入内容。');
    if (attr('data-morpho-page') === undefined) continue;
    if (node.tagName !== 'section' || !node.parentNode || !('tagName' in node.parentNode) || node.parentNode.tagName !== 'body')
      throw new ProjectError('invalid', '每页必须是 body 下独立的 section[data-morpho-page]。');
    node.attrs = node.attrs.filter(a => a.name !== 'hidden');
    if (pages.size) node.attrs.push({ name: 'hidden', value: '' });
    pages.add(node);
  }
  if (!head || !body || !pages.size || pages.size > 100) throw new ProjectError('invalid', '请提供 1–100 个交付页面。');
  for (const node of charsets) defaultTreeAdapter.detachNode(node);
  const charset=defaultTreeAdapter.createElement('meta',head.namespaceURI,[{name:'charset',value:'utf-8'}]);
  if (head.childNodes.length) defaultTreeAdapter.insertBefore(head,charset,head.childNodes[0]);
  else defaultTreeAdapter.appendChild(head,charset);
  for (const node of parseFragment(navigation).childNodes) defaultTreeAdapter.appendChild(body,node);
  document.childNodes=document.childNodes.filter(node=>node.nodeName!=='#documentType');
  const html = '<!doctype html>' + serialize(document);
  if (html.length > HTML_SOURCE_CHARS || html.includes('\0')) throw new ProjectError('invalid', '交付稿正文超过可保存范围。');
  return html;
}

const editableTags = new Set(['h1','h2','h3','h4','h5','h6','p','li','span','figcaption','blockquote','td','th']);

export function htmlTextBlocks(html: string) {
  const nodes = [...htmlElements(parse(html, { sourceCodeLocationInfo: true }))];
  const pages = nodes.filter(node => node.tagName === 'section' && node.attrs.some(a => a.name === 'data-morpho-page'));
  const counts = new Map<string, number>();
  for (const node of nodes) for (const {name,value} of node.attrs) {
    if (name === 'data-morpho-text') counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return pages.flatMap((page, index) => [...htmlElements(page)].flatMap(node => {
    const id = node.attrs.find(a => a.name === 'data-morpho-text')?.value;
    const text = node.childNodes[0];
    const start = node.sourceCodeLocation?.startTag?.endOffset, end = node.sourceCodeLocation?.endTag?.startOffset;
    if (!id || !/^[\w-]{1,80}$/.test(id) || counts.get(id) !== 1 || !editableTags.has(node.tagName) ||
        node.childNodes.length !== 1 || !('value' in text) || !text.value.trim() || text.value.length > 4000 ||
        start === undefined || end === undefined || text.sourceCodeLocation?.startOffset !== start ||
        text.sourceCodeLocation.endOffset !== end) return [];
    return [{ id, page: index + 1, text: text.value, start, end }];
  })).slice(0, 100);
}

export function replaceHtmlText(html: string, edits: { id: string; text: string }[]) {
  const blocks = new Map(htmlTextBlocks(html).map(block => [block.id, block]));
  if (new Set(edits.map(edit => edit.id)).size !== edits.length)
    throw new ProjectError('invalid', '文字块重复。');
  const changes = edits.map(edit => {
    const block = blocks.get(edit.id);
    if (!block || !edit.text.trim() || edit.text.includes('\0')) throw new ProjectError('invalid', '文字块不可编辑或内容为空。');
    const text = edit.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\r', '&#13;');
    return { ...block, text };
  });
  for (const { start, end, text } of changes.sort((a,b) => b.start - a.start))
    html = html.slice(0, start) + text + html.slice(end);
  if (html.length > HTML_SOURCE_CHARS) throw new ProjectError('invalid', '交付稿正文超过可保存范围。');
  return html;
}
