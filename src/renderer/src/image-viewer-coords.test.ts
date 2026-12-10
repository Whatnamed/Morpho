import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CAMERA,
  MAX_VIEWER_ZOOM,
  MIN_VIEWER_ZOOM,
  ZERO_OFFSET,
  clampZoom,
  computeFitScale,
  computePaneTransform,
  normalizedToScreen,
  panPaneOffset,
  panSharedCamera,
  screenToNormalized,
  validateCompareSelection,
  visibleNormalizedRegion,
  zoomAtPointer
} from './image-viewer-coords';

describe('image-viewer-coords (P20-02)', () => {
  it('syncs identical relative regions for 1600x900 vs 800x450 across zoom and pan', () => {
    const pane = { width: 640, height: 420 };
    const hiRes = { width: 1600, height: 900 };
    const loRes = { width: 800, height: 450 };

    const tHi0 = computePaneTransform(pane, hiRes, DEFAULT_CAMERA);
    const tLo0 = computePaneTransform(pane, loRes, DEFAULT_CAMERA);
    expect(tLo0.fitScale).toBeCloseTo(tHi0.fitScale * 2, 8);
    expect(tHi0.displayWidth).toBeCloseTo(tLo0.displayWidth, 6);
    expect(tHi0.displayHeight).toBeCloseTo(tLo0.displayHeight, 6);

    // Pointer-anchored zoom in the 1600x900 pane at an off-center point.
    const pointer = { x: 480, y: 140 };
    const anchorBefore = screenToNormalized(pointer, tHi0);
    const zoomed = zoomAtPointer(DEFAULT_CAMERA, ZERO_OFFSET, pane, hiRes, pointer, 2.5);
    const tHi1 = computePaneTransform(pane, hiRes, zoomed);
    const tLo1 = computePaneTransform(pane, loRes, zoomed);

    // Anchor point stays stationary under pointer in active pane.
    const anchorAfterScreen = normalizedToScreen(anchorBefore, tHi1);
    expect(anchorAfterScreen.x).toBeCloseTo(pointer.x, 6);
    expect(anchorAfterScreen.y).toBeCloseTo(pointer.y, 6);

    // Both resolutions display the exact same normalized image region (not raw pixel delta).
    const regHi1 = visibleNormalizedRegion(pane, tHi1);
    const regLo1 = visibleNormalizedRegion(pane, tLo1);
    expect(regHi1.left).toBeCloseTo(regLo1.left, 6);
    expect(regHi1.right).toBeCloseTo(regLo1.right, 6);
    expect(regHi1.top).toBeCloseTo(regLo1.top, 6);
    expect(regHi1.bottom).toBeCloseTo(regLo1.bottom, 6);

    // Pan in loRes pane shifts both panes by the same normalized center delta.
    const panned = panSharedCamera(zoomed, { dx: -90, dy: 45 }, tLo1);
    const tHi2 = computePaneTransform(pane, hiRes, panned);
    const tLo2 = computePaneTransform(pane, loRes, panned);
    const regHi2 = visibleNormalizedRegion(pane, tHi2);
    const regLo2 = visibleNormalizedRegion(pane, tLo2);
    expect(regHi2.centerU).toBeCloseTo(regLo2.centerU, 6);
    expect(regHi2.centerV).toBeCloseTo(regLo2.centerV, 6);
    expect(regHi2.centerU).toBeGreaterThan(regHi1.centerU);
    expect(regHi2.centerV).toBeLessThan(regHi1.centerV);
  });

  it('preserves aspect ratios and aligns normalized centers across different aspect ratios and pane sizes', () => {
    const widePane = { width: 700, height: 400 };
    const tallPane = { width: 380, height: 520 };
    const landscape = { width: 1600, height: 900 };
    const portrait = { width: 900, height: 1500 };

    const cam = zoomAtPointer(DEFAULT_CAMERA, ZERO_OFFSET, widePane, landscape, { x: 520, y: 260 }, 2);
    const tWide = computePaneTransform(widePane, landscape, cam);
    const tTall = computePaneTransform(tallPane, portrait, cam);

    // Aspect ratios remain exact without stretching.
    expect(tWide.displayWidth / tWide.displayHeight).toBeCloseTo(1600 / 900, 6);
    expect(tTall.displayWidth / tTall.displayHeight).toBeCloseTo(900 / 1500, 6);

    // Same normalized center is mapped to the exact center of each differently sized pane.
    const wideCenter = screenToNormalized({ x: widePane.width / 2, y: widePane.height / 2 }, tWide);
    const tallCenter = screenToNormalized({ x: tallPane.width / 2, y: tallPane.height / 2 }, tTall);
    expect(wideCenter.u).toBeCloseTo(cam.center.u, 6);
    expect(wideCenter.v).toBeCloseTo(cam.center.v, 6);
    expect(tallCenter.u).toBeCloseTo(cam.center.u, 6);
    expect(tallCenter.v).toBeCloseTo(cam.center.v, 6);

    // Resizing a pane keeps the same normalized center aligned and updates fit scale cleanly.
    const resizedPane = { width: 460, height: 300 };
    const tResized = computePaneTransform(resizedPane, landscape, cam);
    const resizedCenter = screenToNormalized({ x: resizedPane.width / 2, y: resizedPane.height / 2 }, tResized);
    expect(resizedCenter.u).toBeCloseTo(cam.center.u, 6);
    expect(resizedCenter.v).toBeCloseTo(cam.center.v, 6);
    expect(tResized.fitScale).toBeLessThan(tWide.fitScale);
  });

  it('supports Alt per-pane offset independently of shared pan/zoom and fit vs reset alignment', () => {
    const pane = { width: 500, height: 400 };
    const imgA = { width: 1200, height: 800 };
    const imgB = { width: 600, height: 400 };

    const zoomed = { center: { u: 0.6, v: 0.45 }, zoom: 2 };
    const tA0 = computePaneTransform(pane, imgA, zoomed, ZERO_OFFSET);
    const offsetA = panPaneOffset(ZERO_OFFSET, { dx: 60, dy: -40 }, tA0);
    expect(offsetA.u).toBeLessThan(0);
    expect(offsetA.v).toBeGreaterThan(0);

    // Pane B is unaffected by Pane A's Alt offset.
    const tA1 = computePaneTransform(pane, imgA, zoomed, offsetA);
    const tB1 = computePaneTransform(pane, imgB, zoomed, ZERO_OFFSET);
    expect(tB1.effectiveCenter).toEqual(zoomed.center);
    expect(tA1.effectiveCenter.u).toBeCloseTo(zoomed.center.u + offsetA.u, 6);

    // Releasing Alt resumes shared pan & zoom while preserving Pane A's offset.
    const pointer = { x: 340, y: 180 };
    const anchorA = screenToNormalized(pointer, tA1);
    const zoomed2 = zoomAtPointer(zoomed, offsetA, pane, imgA, pointer, 1.5);
    const tA2 = computePaneTransform(pane, imgA, zoomed2, offsetA);
    const afterScreen = normalizedToScreen(anchorA, tA2);
    expect(afterScreen.x).toBeCloseTo(pointer.x, 6);
    expect(afterScreen.y).toBeCloseTo(pointer.y, 6);

    // Fit resets shared camera while keeping offset independent; Reset Alignment clears offset while keeping shared camera.
    const afterFit = computePaneTransform(pane, imgA, DEFAULT_CAMERA, offsetA);
    expect(afterFit.scale).toBeCloseTo(afterFit.fitScale, 6);
    expect(afterFit.effectiveCenter.u).toBeCloseTo(0.5 + offsetA.u, 6);

    const afterResetAlign = computePaneTransform(pane, imgA, zoomed2, ZERO_OFFSET);
    expect(afterResetAlign.scale).toBeCloseTo(afterResetAlign.fitScale * zoomed2.zoom, 6);
    expect(afterResetAlign.effectiveCenter).toEqual(zoomed2.center);
  });

  it('bounds zoom, coordinates, and degenerate sizes to finite positive values', () => {
    expect(clampZoom(0)).toBe(1);
    expect(clampZoom(-5)).toBe(1);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampZoom(0.01)).toBe(MIN_VIEWER_ZOOM);
    expect(clampZoom(999)).toBe(MAX_VIEWER_ZOOM);

    expect(computeFitScale({ width: 0, height: 0 }, { width: 100, height: 100 })).toBe(1);
    expect(computeFitScale({ width: 20, height: 20 }, { width: 100, height: 100 }, 16)).toBeCloseTo(0.2, 6);

    const safe = zoomAtPointer(DEFAULT_CAMERA, ZERO_OFFSET, { width: 400, height: 300 }, { width: 800, height: 600 }, { x: 200, y: 150 }, Number.NaN);
    expect(safe).toEqual(DEFAULT_CAMERA);
  });

  it('validates multi-image compare selection without silent filtering or truncation', () => {
    expect(validateCompareSelection(1, 1)).toMatchObject({ ok: false, kind: 'too-few' });
    expect(validateCompareSelection(2, 2)).toEqual({ ok: true });
    expect(validateCompareSelection(4, 4)).toEqual({ ok: true });
    expect(validateCompareSelection(5, 5)).toMatchObject({ ok: false, kind: 'too-many' });
    expect(validateCompareSelection(3, 2)).toMatchObject({ ok: false, kind: 'mixed' });
  });
});
