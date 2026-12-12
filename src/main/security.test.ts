import { DesktopProjectAction, FlushRequest, WorkbenchNotice } from '../shared/contracts';
import { it, expect } from 'vitest';
import { assetStatus, classifyClipboardText, isSafeExternalUrl, isSupportedMaterialExtension, isTrustedFrame } from './security';
it('requires the exact window, top frame and entry URL', () => {
  const entry = 'http://localhost:5173/';
  expect(isTrustedFrame(1, 1, { url: entry, parent: null }, entry)).toBe(true);
  for (const url of ['http://localhost:5173.evil/', 'http://localhost:5174/', entry + 'other', 'https://evil.test/']) expect(isTrustedFrame(1, 1, { url, parent: null }, entry)).toBe(false);
  expect(isTrustedFrame(2, 1, { url: entry, parent: null }, entry)).toBe(false);
  expect(isTrustedFrame(1, 1, { url: entry, parent: {} }, entry)).toBe(false);
  expect(isTrustedFrame(1, 1, null, entry)).toBe(false);
});
it('allows only host-selected workbench destinations and scoped flushes', () => {
  const projectId = crypto.randomUUID();
  const move = { type: 'move', projectId, drop: { x: -500, y: 200 } };
  expect(DesktopProjectAction.parse(move)).toEqual(move);
  expect(DesktopProjectAction.safeParse({ ...move, windowId: 2 }).success).toBe(false);
  expect(DesktopProjectAction.safeParse({ ...move, drop: { x: NaN, y: 1 } }).success).toBe(false);
  expect(FlushRequest.safeParse({ type: 'move' }).success).toBe(false);
  expect(WorkbenchNotice.safeParse({ type: 'activate', projectId }).success).toBe(false);
});
it('recognizes only ID-based assets and denies all without project authority', () => {
  expect(assetStatus('morpho-asset://original/project-1/asset_1')).toBe(403);
  expect(assetStatus('morpho-asset://file-page/project-1/file_1/2?v=123')).toBe(403);
  for (const url of ['morpho-asset://thumb/p/a?v=1', 'morpho-asset://file-thumb/p/f?v=1&path=C:/secret',
    'morpho-asset://file-thumb/p/f?v=../']) expect(assetStatus(url)).toBe(400);
  for (const url of ['morpho-asset://original/C:/secret', 'morpho-asset://thumb/p/a?path=C:/secret', 'morpho-asset://thumb/p/../a', 'morpho-asset://thumb/p/%2e%2e', 'file:///C:/secret']) expect(assetStatus(url)).toBe(400);
});
it('validates safe external URLs, supported drop extensions and clipboard text classification', () => {
  expect(isSafeExternalUrl('https://example.com/a?b=1')).toBe(true);
  expect(isSafeExternalUrl('http://localhost:3000')).toBe(true);
  for (const bad of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ms-msdt:/id', 'not-a-url']) expect(isSafeExternalUrl(bad)).toBe(false);
  for (const ok of ['a.png', 'B.JPG', 'doc.pdf', 'notes.md', 'x.webp']) expect(isSupportedMaterialExtension(ok)).toBe(true);
  for (const bad of ['win.ini', 'run.exe', 'project.sqlite', 'noext']) expect(isSupportedMaterialExtension(bad)).toBe(false);
  expect(classifyClipboardText('   ')).toEqual({ kind: 'empty' });
  expect(classifyClipboardText('  https://morpho.design/spec  ')).toEqual({ kind: 'url', url: 'https://morpho.design/spec', title: 'morpho.design' });
  expect(classifyClipboardText('https://example.com with extra words')).toEqual({ kind: 'text', text: 'https://example.com with extra words' });
  expect(classifyClipboardText('file:///C:/secret')).toEqual({ kind: 'text', text: 'file:///C:/secret' });
});
