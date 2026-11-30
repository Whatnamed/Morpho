import { it, expect } from 'vitest';
import { assetStatus, isTrustedFrame } from './security';
it('requires the exact window, top frame and entry URL', () => {
  const entry = 'http://localhost:5173/';
  expect(isTrustedFrame(1, 1, { url: entry, parent: null }, entry)).toBe(true);
  for (const url of ['http://localhost:5173.evil/', 'http://localhost:5174/', entry + 'other', 'https://evil.test/']) expect(isTrustedFrame(1, 1, { url, parent: null }, entry)).toBe(false);
  expect(isTrustedFrame(2, 1, { url: entry, parent: null }, entry)).toBe(false);
  expect(isTrustedFrame(1, 1, { url: entry, parent: {} }, entry)).toBe(false);
  expect(isTrustedFrame(1, 1, null, entry)).toBe(false);
});
it('recognizes only ID-based assets and denies all without project authority', () => {
  expect(assetStatus('morpho-asset://original/project-1/asset_1')).toBe(403);
  for (const url of ['morpho-asset://original/C:/secret', 'morpho-asset://thumb/p/a?path=C:/secret', 'morpho-asset://thumb/p/../a', 'morpho-asset://thumb/p/%2e%2e', 'file:///C:/secret']) expect(assetStatus(url)).toBe(400);
});
