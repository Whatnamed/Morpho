export function isTrustedFrame(
  senderId: number, expectedId: number, frame: { url: string; parent: unknown } | null, entry: string
) {
  return senderId === expectedId && frame !== null && frame.parent === null && frame.url === entry;
}

export function assetStatus(raw: string): 400 | 403 {
  // No opened-project authority exists until PM-02/03; even valid IDs are denied.
  return /^morpho-asset:\/\/(thumb|original)\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(raw) ? 403 : 400;
}
