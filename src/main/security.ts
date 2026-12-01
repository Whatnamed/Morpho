export function isTrustedFrame(
  senderId: number, expectedId: number, frame: { url: string; parent: unknown } | null, entry: string
) {
  return senderId === expectedId && frame !== null && frame.parent === null && frame.url === entry;
}

export function assetStatus(raw: string): 400 | 403 {
  // Structural gate only; the backend checks the currently open project and source.
  return /^morpho-asset:\/\/(thumb|original|page|file-original|file-thumb|file-page|frozen-original|frozen-thumb|frozen-page)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+(?:\/[1-9][0-9]*)?$/.test(raw) ? 403 : 400;
}
