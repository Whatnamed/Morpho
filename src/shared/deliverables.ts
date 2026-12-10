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
