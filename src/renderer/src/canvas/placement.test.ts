import { describe, expect, it } from 'vitest';
import { imageInitialSize, layoutPlacementGeometries, resolveNodeMediaUrl, toExplicitAiRef } from './placement';
import type { CanvasNodeProjection } from '../../../shared/projects';

function sampleNode(overrides: Partial<CanvasNodeProjection> = {}): CanvasNodeProjection {
  return {
    instanceId: '11111111-1111-4111-8111-111111111111',
    objectId: '22222222-2222-4222-8222-222222222222',
    kind: 'image',
    objectRowVersion: 1,
    instanceRowVersion: 1,
    headRevisionId: '33333333-3333-4333-8333-333333333333',
    revisionId: '33333333-3333-4333-8333-333333333333',
    fixedRevisionId: null,
    geometry: { x: 0, y: 0, width: 200, height: 300, order: 0 },
    content: { version: 1, title: 'design.jpg', text: '' },
    assets: [],
    inputs: [],
    files: [],
    primaryAsset: { id: '44444444-4444-4444-8444-444444444444', path: 'sources/design.jpg', ownership: 'user_file', mime: 'image/jpeg', width: 4000, height: 6000 },
    primaryFile: { id: '55555555-5555-4555-8555-555555555555', path: 'sources/design.jpg', name: 'design.jpg', type: 'jpg', status: 'available', assetId: '44444444-4444-4444-8444-444444444444' },
    ...overrides
  };
}

describe('canvas placement and media resolution', () => {
  it('preserves aspect ratio for initial image size', () => {
    expect(imageInitialSize(4000, 6000, 320)).toEqual({ width: 213, height: 320 });
    expect(imageInitialSize(1600, 800, 320)).toEqual({ width: 320, height: 160 });
    expect(imageInitialSize(undefined, undefined)).toEqual({ width: 280, height: 200 });
  });

  it('lays out 3+ images as a compact non-overlapping grid around the drop anchor', () => {
    const items = layoutPlacementGeometries(
      [{ width: 200, height: 150 }, { width: 200, height: 150 }, { width: 200, height: 150 }, { width: 200, height: 150 }],
      { x: 500, y: 400 },
      5
    );
    expect(items).toHaveLength(4);
    expect(items.map(i => i.order)).toEqual([5, 6, 7, 8]);
    // 2x2 grid: no two boxes overlap
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], b = items[j];
        const separated = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
        expect(separated).toBe(true);
      }
    }
  });

  it('resolves ordinary mutable files via file-thumb and fixed revisions strictly via immutable asset', () => {
    const pid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const ordinary = sampleNode();
    expect(resolveNodeMediaUrl(pid, ordinary, 'thumb')).toBe(`morpho-asset://file-thumb/${pid}/${ordinary.primaryFile!.id}`);
    expect(resolveNodeMediaUrl(pid, ordinary, 'thumb', 1, 123)).toBe(`morpho-asset://file-thumb/${pid}/${ordinary.primaryFile!.id}?v=123`);
    const fixed = sampleNode({ fixedRevisionId: ordinary.revisionId });
    expect(resolveNodeMediaUrl(pid, fixed, 'thumb', 1, 123)).toBe(`morpho-asset://thumb/${pid}/${fixed.primaryAsset!.id}`);
    const fixedWithoutAsset = sampleNode({ fixedRevisionId: ordinary.revisionId, primaryAsset: null });
    expect(resolveNodeMediaUrl(pid, fixedWithoutAsset, 'thumb')).toBeNull();
  });

  it('builds explicit Ask AI refs with original identity and fixed revision flag', () => {
    const fixed = sampleNode({ fixedRevisionId: '33333333-3333-4333-8333-333333333333' });
    const ref = toExplicitAiRef(fixed);
    expect(ref.isFixedRevision).toBe(true);
    expect(ref.revisionId).toBe(fixed.fixedRevisionId);
    expect(ref.assetId).toBe(fixed.primaryAsset!.id);
    expect(ref.fileId).toBeUndefined();
  });
});
