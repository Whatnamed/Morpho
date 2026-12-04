import { documentFormats } from '../shared/documents';
export function isTrustedFrame(
  senderId: number, expectedId: number, frame: { url: string; parent: unknown } | null, entry: string
) {
  return senderId === expectedId && frame !== null && frame.parent === null && frame.url === entry;
}

export function assetStatus(raw: string): 400 | 403 {
  // Structural gate only; the backend checks the currently open project and source.
  if (/^morpho-asset:\/\/cover\/[0-9a-f-]{36}\/[0-9a-f-]{36,55}$/.test(raw)) return 403;
  const match=/^morpho-asset:\/\/((?:file-|frozen-)?(?:thumb|original|page))\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+(?:\/[1-9][0-9]*)?(\?v=[0-9]{1,16})?$/.exec(raw);
  return match && (!match[2] || match[1].startsWith('file-')) ? 403 : 400;
}

export const materialExtensions = ['png', 'jpg', 'jpeg', 'webp', 'tiff', 'gif', 'avif', ...documentFormats, 'html', 'htm'];
const supportedMaterialExtensions = new Set(materialExtensions.map(ext => '.' + ext));

export function isSupportedMaterialExtension(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.');
  return dot >= 0 && supportedMaterialExtensions.has(filePath.slice(dot).toLowerCase());
}

export function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function classifyClipboardText(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty' as const };
  if (!/\s/.test(trimmed) && isSafeExternalUrl(trimmed)) {
    const parsed = new URL(trimmed);
    return { kind: 'url' as const, url: parsed.href, title: parsed.hostname };
  }
  return { kind: 'text' as const, text: trimmed.slice(0, 1_000_000) };
}
