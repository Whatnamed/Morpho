import { useText } from "./text";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Source } from '../../shared/assets';
import type { CanvasNavigation } from '../../shared/preferences';
import type { CanvasProjection } from '../../shared/projects';
import { materialUrl } from './canvas/placement';
import {
  DEFAULT_CAMERA,
  ZERO_OFFSET,
  computePaneTransform,
  panPaneOffset,
  panSharedCamera,
  visibleNormalizedRegion,
  zoomAtPointer,
  type NormalizedPoint,
  type SharedCamera,
  type Size
} from './image-viewer-coords';

export interface ImageViewerItem {
  key: string;
  title: string;
  source: Source | null;
  missingReason?: string;
  objectId?: string;
  revisionId?: string;
  instanceId?: string;
  fixed?: boolean;
  readOnly?: boolean;
  batchId?: string;
  ownsFrozen?: boolean;
  version?: string;
}

export interface ImageViewerProps {
  projectId: string;
  items: ImageViewerItem[];
  projection: CanvasProjection | null;
  navigation: CanvasNavigation;
  mediaNonce: number;
  pendingAttributes: ReadonlySet<string>;
  onRemoveItem: (key: string) => void;
  onClose: () => void;
  onToggleAttribute: (objectId: string, key: 'starred' | 'benchmark', value: boolean) => Promise<boolean>;
  onPlaceCandidate: (batchId: string, objectId: string, rowVersion: number) => Promise<boolean>;
  onLocateInstance: (instanceId: string) => void;
}

type ResolvedState = {
  source?: Source;
  loading?: boolean;
  error?: string;
};

function releaseFrozen(projectId: string, source: Source) {
  if (source.kind !== 'frozen') return;
  void window.morpho.asset({ type: 'release', projectId, source }).catch(() => undefined);
}

interface ViewerPaneProps {
  projectId: string;
  item: ImageViewerItem;
  resolved: ResolvedState | undefined;
  mediaNonce: number;
  camera: SharedCamera;
  offset: NormalizedPoint;
  navigation: CanvasNavigation;
  projection: CanvasProjection | null;
  pendingAttributes: ReadonlySet<string>;
  canRemoveOnly: boolean;
  placing: boolean;
  onPanShared: (delta: { dx: number; dy: number }, pane: Size, image: Size) => void;
  onPanOffset: (key: string, delta: { dx: number; dy: number }, pane: Size, image: Size) => void;
  onZoomPointer: (pane: Size, image: Size, offset: NormalizedPoint, pointer: { x: number; y: number }, factor: number) => void;
  onRemove: (key: string) => void;
  onClose: () => void;
  onToggleAttribute: (objectId: string, key: 'starred' | 'benchmark', value: boolean) => Promise<boolean>;
  onPlaceCandidate: (batchId: string, objectId: string, rowVersion: number) => Promise<boolean>;
  onLocateInstance: (instanceId: string) => void;
}

function ViewerPane(props: ViewerPaneProps) {
  const t = useText();
  const {
    projectId, item, resolved, mediaNonce, camera, offset, navigation, projection,
    pendingAttributes, canRemoveOnly, placing, onPanShared, onPanOffset, onZoomPointer,
    onRemove, onClose, onToggleAttribute, onPlaceCandidate, onLocateInstance
  } = props;

  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [paneSize, setPaneSize] = useState<Size>({ width: 0, height: 0 });
  const [natural, setNatural] = useState<Size | null>(null);
  const [decodeError, setDecodeError] = useState<string>('');
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number; mode: 'pan' | 'offset' } | null>(null);

  const activeSource = resolved?.source ?? null;
  const imageUrl = activeSource ? materialUrl(projectId, activeSource, 'original', 1, mediaNonce) : null;

  useEffect(() => {
    setNatural(null);
    setDecodeError('');
  }, [imageUrl]);

  useLayoutEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0 && el.naturalHeight > 0) {
      setNatural({ width: el.naturalWidth, height: el.naturalHeight });
    }
  }, [imageUrl]);

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      setPaneSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const transform = natural && paneSize.width > 0 && paneSize.height > 0
    ? computePaneTransform(paneSize, natural, camera, offset)
    : null;
  const visible = transform ? visibleNormalizedRegion(paneSize, transform) : null;

  const latestRef = useRef({ paneSize, natural, offset, navigation, onPanShared, onZoomPointer });
  latestRef.current = { paneSize, natural, offset, navigation, onPanShared, onZoomPointer };

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const { paneSize: pane, natural: img, offset: off, navigation: nav } = latestRef.current;
      if (!img || pane.width <= 0 || pane.height <= 0) return;
      if (nav.wheel === 'pan' && !event.ctrlKey && !event.metaKey) {
        latestRef.current.onPanShared({ dx: -event.deltaX, dy: -event.deltaY }, pane, img);
        return;
      }
      const rect = node.getBoundingClientRect();
      const pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.045 : 0.002));
      latestRef.current.onZoomPointer(pane, img, off, pointer, factor);
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);

  const handleImageError = () => {
    if (!activeSource) {
      setDecodeError('缺少有效图片引用。');
      return;
    }
    setDecodeError('图片无法显示，正在核对原因…');
    void window.morpho.asset({ type: 'resolve', projectId, source: activeSource, variant: 'original', page: 1 })
      .then(res => {
        setDecodeError(res.ok ? '图片解码失败或格式不受支持。' : res.error);
      })
      .catch(err => setDecodeError(String(err)));
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!natural || paneSize.width <= 0 || paneSize.height <= 0) return;
    const allowed = event.button === 0 || event.button === 1 || (event.button === 2 && navigation.rightDrag);
    if (!allowed) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = {
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
      mode: event.altKey ? 'offset' : 'pan'
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !natural || paneSize.width <= 0 || paneSize.height <= 0) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    if (dx === 0 && dy === 0) return;
    if (drag.mode === 'offset') onPanOffset(item.key, { dx, dy }, paneSize, natural);
    else onPanShared({ dx, dy }, paneSize, natural);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  };

  const liveContent = item.objectId ? projection?.contents.find(c => c.objectId === item.objectId) : undefined;
  const canMark = Boolean(item.objectId && !item.readOnly && liveContent && liveContent.kind === 'image');
  const starred = Boolean(liveContent?.attributes?.starred);
  const benchmark = Boolean(liveContent?.attributes?.benchmark);
  const markPending = Boolean(item.objectId && pendingAttributes.has(item.objectId));

  const batch = item.batchId ? projection?.exploration?.find(b => b.id === item.batchId) : undefined;
  const inBatch = Boolean(batch && item.objectId && batch.items.some(i => i.objectId === item.objectId));
  const placedNode = item.batchId && item.objectId
    ? (projection?.nodes.find(n => n.objectId === item.objectId && !n.hidden)
      ?? projection?.nodes.find(n => n.objectId === item.objectId))
    : undefined;

  const hasOffset = Math.abs(offset.u) > 1e-4 || Math.abs(offset.v) > 1e-4;
  const errorText = resolved?.error || decodeError;

  return (
    <article
      className="m-viewer-pane"
      data-testid="image-viewer-pane"
      data-pane-key={item.key}
      data-object-id={item.objectId}
      data-revision-id={item.revisionId}
      data-instance-id={item.instanceId}
      data-fixed={item.fixed ? 'true' : undefined}
    >
      <header className="m-viewer-pane-header">
        <div className="m-viewer-pane-title">
          <strong title={item.title}>{item.title}</strong>
          {item.fixed && <span className="m-badge">{t("固定版本")}</span>}
          {natural && <small className="m-viewer-dim">{natural.width} × {natural.height}</small>}
          {hasOffset && <span className="m-badge">{t("已微调")}</span>}
        </div>
        <div className="m-viewer-pane-actions">
          {canMark && liveContent && (
            <>
              <button
                type="button"
                className={starred ? 'is-active' : ''}
                aria-pressed={starred}
                disabled={markPending}
                onClick={() => void onToggleAttribute(liveContent.objectId, 'starred', !starred)}
              >
                {starred ? t("★ 已星标") : t("☆ 星标")}
              </button>
              <button
                type="button"
                className={benchmark ? 'is-active' : ''}
                aria-pressed={benchmark}
                disabled={markPending}
                onClick={() => void onToggleAttribute(liveContent.objectId, 'benchmark', !benchmark)}
              >
                {benchmark ? t("📌 已设基准") : t("设为基准")}
              </button>
            </>
          )}
          {item.batchId && item.objectId && (
            placedNode ? (
              <button
                type="button"
                onClick={() => onLocateInstance(placedNode.instanceId)}
              >
                {placedNode.hidden ? t("已隐藏 · 查看") : t("已在画布 · 定位")}
              </button>
            ) : batch && inBatch && liveContent ? (
              <button
                type="button"
                className="m-btn-primary"
                disabled={placing}
                onClick={() => void onPlaceCandidate(batch.id, liveContent.objectId, liveContent.rowVersion)}
              >
                {placing ? t("放置中…") : t("放上画布")}
              </button>
            ) : (
              <span className="m-badge">{t("已不可放置")}</span>
            )
          )}
          <button
            type="button"
            className="m-viewer-remove"
            aria-label={canRemoveOnly ? t("移出比较：{0}", (item.title)) : t("关闭预览：{0}", (item.title))}
            title={canRemoveOnly ? t("移出当前比较") : t("关闭查看器")}
            onClick={() => (canRemoveOnly ? onRemove(item.key) : onClose())}
          >
            ×
          </button>
        </div>
      </header>
      <div
        ref={stageRef}
        className="m-viewer-stage"
        data-testid="image-viewer-stage"
        data-natural-width={natural?.width ?? ''}
        data-natural-height={natural?.height ?? ''}
        data-scale={transform ? transform.scale.toFixed(6) : ''}
        data-center-u={visible ? visible.centerU.toFixed(5) : ''}
        data-center-v={visible ? visible.centerV.toFixed(5) : ''}
        data-offset-u={offset.u.toFixed(5)}
        data-offset-v={offset.v.toFixed(5)}
        onContextMenu={e => e.preventDefault()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        {errorText ? (
          <div className="m-viewer-error" role="alert">{errorText}</div>
        ) : (
          <>
            {(resolved?.loading || !transform) && (
              <div className="m-viewer-loading" role="status">{t("正在加载图片…")}</div>
            )}
            {imageUrl && (
              <img
                ref={imgRef}
                key={imageUrl}
                src={imageUrl}
                alt={item.title}
                draggable={false}
                className={transform ? 'm-viewer-img' : 'm-viewer-img is-loading'}
                style={transform && natural ? {
                  width: natural.width,
                  height: natural.height,
                  transform: `translate3d(${transform.left}px, ${transform.top}px, 0) scale(${transform.scale})`
                } : undefined}
                onLoad={e => {
                  const { naturalWidth: width, naturalHeight: height } = e.currentTarget;
                  if (width > 0 && height > 0) setNatural({ width, height });
                }}
                onError={handleImageError}
              />
            )}
          </>
        )}
      </div>
    </article>
  );
}

export function ImageViewer(props: ImageViewerProps) {
  const t = useText();
  const {
    projectId, items, projection, navigation, mediaNonce, pendingAttributes,
    onRemoveItem, onClose, onToggleAttribute, onPlaceCandidate, onLocateInstance
  } = props;

  const rootRef = useRef<HTMLElement>(null);
  const [camera, setCamera] = useState<SharedCamera>(DEFAULT_CAMERA);
  const [offsets, setOffsets] = useState<Record<string, NormalizedPoint>>({});
  const [resolved, setResolved] = useState<Record<string, ResolvedState>>({});
  const [placingKeys, setPlacingKeys] = useState<Set<string>>(() => new Set());
  const ownedFrozenRef = useRef(new Map<string, Source>());
  const requestedRef = useRef(new Set<string>());
  const unmountedRef = useRef(false);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const liveKeysRef = useRef(new Set(items.map(i => i.key)));
  liveKeysRef.current = new Set(items.map(i => i.key));

  // Focus the viewer overlay on mount so Esc & keyboard shortcuts stay strictly scoped here.
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  // Freeze ordinary file sources for stable viewing; release owned frozen copies on remove/close/unmount.
  useEffect(() => {
    const currentKeys = new Set(items.map(item => item.key));

    for (const [key, frozen] of ownedFrozenRef.current.entries()) {
      if (!currentKeys.has(key)) {
        ownedFrozenRef.current.delete(key);
        releaseFrozen(projectId, frozen);
      }
    }
    setOffsets(prev => {
      const next: Record<string, NormalizedPoint> = {};
      let changed = false;
      for (const [k, v] of Object.entries(prev)) {
        if (currentKeys.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });

    for (const item of items) {
      if (requestedRef.current.has(item.key)) continue;
      requestedRef.current.add(item.key);
      if (!item.source) {
        setResolved(prev => ({ ...prev, [item.key]: { error: item.missingReason ?? '缺少有效图片引用。' } }));
        continue;
      }
      if (item.source.kind === 'frozen') {
        if (item.ownsFrozen) ownedFrozenRef.current.set(item.key, item.source);
        setResolved(prev => ({ ...prev, [item.key]: { source: item.source! } }));
        continue;
      }
      if (item.source.kind === 'asset') {
        setResolved(prev => ({ ...prev, [item.key]: { source: item.source! } }));
        continue;
      }
      setResolved(prev => ({ ...prev, [item.key]: { loading: true } }));
      void window.morpho.asset({
        type: 'freeze',
        projectId,
        source: item.source,
        ...(item.version ? { version: item.version } : {})
      }).then(res => {
        if (unmountedRef.current || !liveKeysRef.current.has(item.key)) {
          if (res.ok && res.value.source?.kind === 'frozen') releaseFrozen(projectId, res.value.source);
          return;
        }
        if (!res.ok || !res.value.source) {
          setResolved(prev => ({ ...prev, [item.key]: { error: res.ok ? '图片不可用。' : res.error } }));
          return;
        }
        if (res.value.source.kind === 'frozen') {
          ownedFrozenRef.current.set(item.key, res.value.source);
        }
        setResolved(prev => ({ ...prev, [item.key]: { source: res.value.source } }));
      }).catch(err => {
        if (unmountedRef.current || !liveKeysRef.current.has(item.key)) return;
        setResolved(prev => ({ ...prev, [item.key]: { error: String(err) } }));
      });
    }
  }, [projectId, items]);

  useEffect(() => {
    unmountedRef.current = false;
    const owned = ownedFrozenRef.current;
    return () => {
      unmountedRef.current = true;
      for (const frozen of owned.values()) releaseFrozen(projectId, frozen);
      owned.clear();
    };
  }, [projectId]);

  // Top-level Esc capture closes only the viewer and never leaks to canvas, tray, or background dialogs.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input,textarea,select')) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === '0') {
          event.preventDefault();
          event.stopPropagation();
          setCamera(DEFAULT_CAMERA);
        } else if (event.key === '+' || event.key === '=') {
          event.preventDefault();
          event.stopPropagation();
          setCamera(prev => ({ ...prev, zoom: Math.min(16, prev.zoom * 1.25) }));
        } else if (event.key === '-') {
          event.preventDefault();
          event.stopPropagation();
          setCamera(prev => ({ ...prev, zoom: Math.max(0.25, prev.zoom / 1.25) }));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const handlePanShared = useCallback((delta: { dx: number; dy: number }, pane: Size, image: Size) => {
    setCamera(prev => {
      const transform = computePaneTransform(pane, image, prev, ZERO_OFFSET);
      return panSharedCamera(prev, delta, transform);
    });
  }, []);

  const handlePanOffset = useCallback((key: string, delta: { dx: number; dy: number }, pane: Size, image: Size) => {
    setOffsets(prev => {
      const current = prev[key] ?? ZERO_OFFSET;
      const transform = computePaneTransform(pane, image, cameraRef.current, current);
      return { ...prev, [key]: panPaneOffset(current, delta, transform) };
    });
  }, []);

  const handleZoomPointer = useCallback((
    pane: Size,
    image: Size,
    offset: NormalizedPoint,
    pointer: { x: number; y: number },
    factor: number
  ) => {
    setCamera(prev => zoomAtPointer(prev, offset, pane, image, pointer, factor));
  }, []);

  const handlePlace = useCallback(async (key: string, batchId: string, objectId: string, rowVersion: number) => {
    setPlacingKeys(prev => new Set(prev).add(key));
    try {
      return await onPlaceCandidate(batchId, objectId, rowVersion);
    } finally {
      setPlacingKeys(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, [onPlaceCandidate]);

  const hasAnyOffset = items.some(item => {
    const off = offsets[item.key];
    return Boolean(off && (Math.abs(off.u) > 1e-4 || Math.abs(off.v) > 1e-4));
  });
  const comparing = items.length > 1;

  return (
    <section
      ref={rootRef}
      className="m-image-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={comparing ? t("同步看图") : t("图片预览")}
      data-testid="image-viewer"
      data-mode={comparing ? 'compare' : 'single'}
      data-count={items.length}
      tabIndex={-1}
    >
      <header className="m-viewer-bar">
        <div className="m-viewer-bar-info">
          <strong>{comparing ? t("同步看图 · {0} 张", (items.length)) : items[0]?.title || t("图片预览")}</strong>
          <span className="m-viewer-zoom" data-testid="viewer-zoom-readout">{Math.round(camera.zoom * 100)}%</span>
          {comparing && <small className="m-viewer-hint">{t("滚轮缩放 · 拖拽同步平移 · Alt+拖拽微调单图")}</small>}
        </div>
        <div className="actions">
          <button
            type="button"
            aria-label={t("缩小")}
            onClick={() => setCamera(prev => ({ ...prev, zoom: Math.max(0.25, prev.zoom / 1.25) }))}
          >
            −
          </button>
          <button
            type="button"
            aria-label={t("放大")}
            onClick={() => setCamera(prev => ({ ...prev, zoom: Math.min(16, prev.zoom * 1.25) }))}
          >
            +
          </button>
          <button
            type="button"
            onClick={() => setCamera(DEFAULT_CAMERA)}
          >
            {t("适应画面")}
          </button>
          {(comparing || hasAnyOffset) && (
            <button
              type="button"
              disabled={!hasAnyOffset}
              onClick={() => setOffsets({})}
            >
              {t("重置对齐")}
            </button>
          )}
          <button type="button" onClick={onClose}>{t("关闭查看")}</button>
        </div>
      </header>
      <div className="m-viewer-grid" data-count={items.length}>
        {items.map(item => (
          <ViewerPane
            key={item.key}
            projectId={projectId}
            item={item}
            resolved={resolved[item.key]}
            mediaNonce={mediaNonce}
            camera={camera}
            offset={offsets[item.key] ?? ZERO_OFFSET}
            navigation={navigation}
            projection={projection}
            pendingAttributes={pendingAttributes}
            canRemoveOnly={items.length > 1}
            placing={placingKeys.has(item.key)}
            onPanShared={handlePanShared}
            onPanOffset={handlePanOffset}
            onZoomPointer={handleZoomPointer}
            onRemove={onRemoveItem}
            onClose={onClose}
            onToggleAttribute={onToggleAttribute}
            onPlaceCandidate={(batchId, objectId, rowVersion) => handlePlace(item.key, batchId, objectId, rowVersion)}
            onLocateInstance={onLocateInstance}
          />
        ))}
      </div>
    </section>
  );
}
