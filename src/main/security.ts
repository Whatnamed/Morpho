export function isTrustedFrame(
  senderId: number, expectedId: number, frame: { url: string; parent: unknown } | null, entry: string
) {
  return senderId === expectedId && frame !== null && frame.parent === null && frame.url === entry;
}

export function assetStatus(raw: string): 400 | 403 {
  // Structural gate only; the backend checks the currently open project and source.
  if (/^morpho-asset:\/\/cover\/[0-9a-f-]{36}\/[0-9a-f-]{36,55}$/.test(raw)) return 403;
  if (/^morpho-asset:\/\/trash-thumb\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(raw)) return 403;
  return /^morpho-asset:\/\/(thumb|original|page|file-original|file-thumb|file-page|frozen-original|frozen-thumb|frozen-page)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+(?:\/[1-9][0-9]*)?$/.test(raw) ? 403 : 400;
}

const supportedMaterialExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tiff', '.gif', '.avif', '.pdf', '.md', '.html', '.htm']);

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
