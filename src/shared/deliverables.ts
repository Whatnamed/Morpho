const types: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf'
};
export function deliveryMime(path: string) {
  return types[path.split('.').at(-1)?.toLowerCase() ?? ''];
}
export function windowsDeviceName(name: string) {
  return /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name);
}
export function deliveryPath(path: string) {
  return (
    !!path &&
    path.length <= 88 &&
    !/[<>"\\|*:%?#\x00-\x1f]/.test(path) &&
    path.split('/').every((p) => p && p !== '.' && p !== '..' && !/[. ]$/.test(p) &&
      !windowsDeviceName(p) && !/(?:^|\.)morpho$/i.test(p))
  );
}

export const HTML_DELIVERY_BYTES = 64 * 1024 * 1024;
export const HTML_SOURCE_CHARS = 160_000;

export function deliveryNames(names: string[]) {
  const paths = new Set<string>();
  for (const name of names) {
    const key = name.toLowerCase();
    if (!deliveryPath(name) || !deliveryMime(name) || [...paths].some(other =>
      other === key || other.startsWith(key + '/') || key.startsWith(other + '/')))
      throw new Error('附件路径、类型或名称冲突。');
    paths.add(key);
  }
}

export function htmlGroup(revision: { assets: { assetId: string; role: string }[] }) {
  const files = revision.assets.flatMap(ref => ref.role === 'entry' || ref.role.startsWith('attachment:')
    ? [{ path: ref.role === 'entry' ? 'index.html' : ref.role.slice(11), assetId: ref.assetId }] : []);
  if (!revision.assets.some(ref => ref.role === 'entry')) throw new Error('交付物缺少 HTML 入口。');
  deliveryNames(files.map(file => file.path));
  return files;
}
