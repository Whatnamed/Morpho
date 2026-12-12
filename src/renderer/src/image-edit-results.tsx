import { useText } from "./text";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Source } from '../../shared/assets';
import type { EditorTarget, ImageCard, ImageRequest } from '../../shared/images';
import type { CanvasPoint } from '../../shared/projects';
import { materialUrl, isEditableTarget } from './canvas/placement';
import { requestImage, SlotActions } from './image-generation';

type Props = {
  projectId: string; card: ImageCard; getWorkPoint: () => CanvasPoint | undefined;
  targetForObject: (id: string) => EditorTarget | undefined; edit: (target: EditorTarget) => void;
  close: () => void; back?: () => void;
};

export function ImageEditResults({ projectId, card, getWorkPoint, targetForObject, edit, close, back }: Props) {
  const t = useText();
  const root = useRef<HTMLElement>(null);
  const [active, setActive] = useState<string>(), [picked, setPicked] = useState<string[]>([]);
  const [slider, setSlider] = useState(50), [original, setOriginal] = useState(false);
  const [dimensions, setDimensions] = useState<Record<string, [number, number]>>({});
  const [blend, setBlend] = useState<{ attemptId: string; aligned: boolean; feather: number; preview?: Source }>();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const currentSlot = card.slots.find(slot => slot.id === active) ?? card.slots[0];
  const attempt = currentSlot?.attempts.at(-1);
  const attemptId = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    attemptId.current = attempt?.id;
    return () => { attemptId.current = undefined; };
  }, [attempt?.id, projectId]);
  const { aligned = false, feather = 0, preview } = blend?.attemptId === attempt?.id ? blend ?? {} : {};
  const saved = card.slots.flatMap(slot => {
    const item = slot.attempts.at(-1);
    return item?.saved ? [item.id] : [];
  });
  const clean = card.plan.editor!.cleanAssetId;
  const origUrl = materialUrl(projectId, { kind: 'asset', id: clean }, 'original')!;
  const visibleAsset = attempt?.preservedAssetId ?? attempt?.assetId;
  const resultUrl = materialUrl(projectId, preview ?? (visibleAsset ? { kind: 'asset', id: visibleAsset } : null), 'original');
  const a = dimensions[clean], b = attempt?.assetId ? dimensions[attempt.assetId] : undefined;
  const sameSize = !!a && !!b && a[0] === b[0] && a[1] === b[1];
  const partial = card.plan.editor?.partial && !card.plan.editor.expand;
  const setDims = (id: string, image: HTMLImageElement) => setDimensions(old =>
    old[id]?.[0] === image.naturalWidth && old[id]?.[1] === image.naturalHeight
      ? old : { ...old, [id]: [image.naturalWidth, image.naturalHeight] });
  useEffect(() => { root.current?.focus(); }, []);
  useEffect(() => {
    if (!preview) return;
    return () => { void window.morpho.asset({ type: 'release', projectId, source: preview }).catch(() => {}); };
  }, [projectId, preview]);

  async function act(r: ImageRequest) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true); setError('');
    try {
      const result = await requestImage(r);
      if (r.type === 'editBlend' && result.kind === 'editApplied') {
        if (attemptId.current === r.attemptId) {
          setBlend({ attemptId: r.attemptId, aligned: r.aligned, feather: r.feather, preview: result.source });
        } else if (result.source) {
          await window.morpho.asset({ type: 'release', projectId, source: result.source });
        }
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  function key(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.nativeEvent.isComposing || isEditableTarget(e.target)) return;
    if (e.code === 'Backslash') { e.preventDefault(); setOriginal(true); }
    if (e.key === 'Escape') { e.preventDefault(); (back ?? close)(); }
  }
  return <section className="m-local-image-editor m-edit-results" role="dialog" aria-modal="true" aria-label={t("编辑结果")}
    ref={root} tabIndex={-1} onKeyDown={key} onKeyUp={e => { if (e.code === 'Backslash') setOriginal(false); }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOriginal(false); }}>
    <header><strong>{t("编辑结果")}</strong>{back && <button onClick={back}>{t("返回工具")}</button>}<button onClick={close}>{t("完成")}</button></header>
    <div className="m-edit-comparison" data-testid="image-edit-comparison">
      <img src={origUrl} alt={t("冻结的原图")} onLoad={e => setDims(clean, e.currentTarget)} />
      {resultUrl && !original && <img src={resultUrl} alt={preview ? t("保留未选区域预览") : attempt?.preservedAssetId ? t("已采用局部保留结果") : t("编辑生成结果")}
        onLoad={e => attempt?.assetId && !preview && setDims(attempt.assetId, e.currentTarget)}
        style={{ clipPath: 'inset(0 0 0 ' + slider + '%)' }} />}
      {resultUrl && !original && <span className="m-edit-divider" style={{ left: slider + '%' }} />}
    </div>
    <div className="m-edit-result-controls">
      {resultUrl && <><label>{t("原图 / 结果")}{' '} <input aria-label={t("原图与结果对比")} type="range" value={slider}
        onChange={e => setSlider(Number(e.target.value))} /></label>
        <span>{a && b && !sameSize ? t("尺寸不同，仅供视觉比较") : t("按住反斜杠查看原图")}</span></>}
      {attempt?.saved && attempt.objectId && <button disabled={busy} onClick={() => {
        const target = targetForObject(attempt.objectId!);
        if (target) edit(target); else setError(t("该结果已移出或尚未同步。"));
      }}>{t("继续编辑结果")}</button>}
      {partial && attempt?.saved && b && <>
        <label><input type="checkbox" checked={aligned} disabled={!sameSize || busy} onChange={e => {
          if (!lock.current) setBlend({ attemptId: attempt.id, aligned: e.target.checked, feather });
        }} />{t("已对照并确认像素位置对应")}</label>
        {sameSize && <><label>{t("羽化")}{' '} <input aria-label={t("羽化像素")} type="number" min={0} max={32} value={feather} disabled={busy}
          onChange={e => {
            if (!lock.current) setBlend({ attemptId: attempt.id, aligned, feather: Math.min(32, Math.max(0, Number(e.target.value))) });
          }} /></label>
          <button disabled={!aligned || busy} onClick={() => void act({ type: 'editBlend', projectId, attemptId: attempt.id,
            action: 'preview', aligned, feather })}>{t("预览保留未选区域")}</button>
          <button disabled={!aligned || !preview || busy} onClick={() => void act({ type: 'editBlend', projectId, attemptId: attempt.id,
            action: 'apply', aligned, feather })}>{t("采用局部保留")}</button>
          <button disabled={busy || !attempt.preservedAssetId} onClick={() => void act({ type: 'editBlend', projectId, attemptId: attempt.id,
            action: 'restore', aligned: false, feather: 0 })}>{t("恢复生成原版")}</button></>}
      </>}
    </div>
    <div className="m-edit-film" aria-label={t("生成胶片条")}>
      {card.slots.map(slot => {
        const item = slot.attempts.at(-1);
        return <div key={slot.id} className={slot === currentSlot ? 'is-active' : ''}>
          <button aria-pressed={slot === currentSlot} disabled={busy} onClick={() => {
            if (lock.current || slot === currentSlot) return;
            setActive(slot.id); setBlend(undefined); setError('');
          }}>
            {item?.assetId && <img src={materialUrl(projectId, { kind: 'asset', id: item.assetId }, 'thumb')!} alt="" />}
            <span>{t("第")}{' '} {slot.position + 1} {' '}{t("张")}{item?.saved ? '' : slot.cancelled ? t(" · 已取消") : t(" · 待处理")}</span>
          </button>
          {item?.saved && <label><input type="checkbox" checked={picked.includes(item.id)} onChange={e =>
            setPicked(prev => e.target.checked ? [...prev, item.id] : prev.filter(id => id !== item.id))} />{t("选中")}</label>}
        </div>;
      })}
    </div>
    <footer>
      {currentSlot && (!attempt?.saved || currentSlot.attempts.length > 1) && <SlotActions projectId={projectId} card={card} slot={currentSlot} getWorkPoint={getWorkPoint} />}
      <button disabled={busy || !picked.some(id => saved.includes(id))} onClick={() => void act({ type: 'editPlace', projectId,
        operationId: card.id, attemptIds: picked.filter(id => saved.includes(id)), stack: false })}>{t("放置所选")}</button>
      {card.plan.parameters.count > 1 && <button disabled={busy || saved.length < 2} onClick={() => void act({ type: 'editPlace', projectId,
        operationId: card.id, attemptIds: saved, stack: true })}>{t("已保存结果收成叠卡")}</button>}
      {card.plan.parameters.count === 1 && card.plan.sourceInstanceId && <button disabled={busy || !saved.length} onClick={() =>
        void act({ type: 'editPlace', projectId, operationId: card.id, attemptIds: saved, stack: true, includeSource: true })}>{t("与原图收成叠卡")}</button>}
      {error && <span role="alert">{error}</span>}
    </footer>
  </section>;
}
