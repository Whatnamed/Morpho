import { useText } from "./text";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { imageSelection, editorReferenceCount, outpaintFrames, outpaintMode } from '../../shared/image-capabilities';
import { expandedSize, linkedExpansion, planOutpaint } from '../../shared/outpaint';
import { drawMask, effectiveSize, identityTransform, ImageNotes, MaskStrokes, noExpansion, noteInFrame, pixelBox, pixelFrame,
  type Expansion, type ImageNote, type MaskStroke, type PixelBox, type PixelPoint, type PixelTransform } from '../../shared/image-edit';
import type { EditorReference, EditorSource, EditorTarget, ImageCard, ImageParameters, ImageRequest } from '../../shared/images';
import type { ModelSettings } from '../../shared/model-config';
import type { CanvasNavigation } from '../../shared/preferences';
import type { CanvasPoint, DesignClassification, ExplicitAiRef } from '../../shared/projects';
import { isEditableTarget } from './canvas/placement';
import { ImageClassificationFields, useImageParameters, ImageParams, requestImage } from './image-generation';
import { ImageEditorStage, type EditTool } from './image-editor-stage';
import { ImageEditResults } from './image-edit-results';

export type EditorReferenceOption = { key: string; name: string; reference: EditorReference };
type Props = {
  projectId: string; target: EditorTarget; resetCrop?: boolean; cards: ImageCard[]; options: EditorReferenceOption[];
  settings: ModelSettings | null; navigation: CanvasNavigation; getWorkPoint: () => CanvasPoint | undefined;
  close: () => void; edit: (target: EditorTarget) => void; reopen: (target: EditorTarget) => void; openSettings: () => void;
  returnLabel?: string;
  targetForObject: (id: string) => EditorTarget | undefined;
  importFiles: () => Promise<EditorReferenceOption[]>; currentSession: () => string | undefined;
  ask: (sessionId: string, refs: ExplicitAiRef[], text: string) => boolean;
  draft?: ImageEditorDraft;
  change: (draft?: ImageEditorDraft) => void;
  saving: { current: boolean };
};
type EditState = { transform: PixelTransform; notes: ImageNote[]; strokes: MaskStroke[] };
type OperationInputs = {
  strokes: MaskStroke[]; prompt: string; extra: EditorReferenceOption[]; expansion: Expansion;
  selectedNotes: string[]; classification: DesignClassification;
};
export type ImageEditorDraft = OperationInputs & {
  target: EditorTarget; baseline: EditorSource['baseline']; fixed: boolean;
  transform: PixelTransform; notes: ImageNote[]; crop: PixelBox | null; tool: EditTool;
  params: ImageParameters; optimize: false | string; submitted?: OperationInputs;
};
const defaultState: EditState = { transform: identityTransform, notes: [], strokes: [] };
const selectionTools = ['brush', 'erase', 'rectangle', 'lasso'] as const;
const labels: Record<EditTool, string> = { select: '选择', hand: '抓手', brush: '画笔', erase: '橡皮',
  rectangle: '框选', lasso: '套索', note: '批注', crop: '裁剪', expand: '扩图' };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const initial = (source: EditorSource): EditState => ({ transform: source.transform, notes: source.notes, strokes: [] });

export function ImageEditor(props: Props) {
  const t = useText();
  const { projectId, resetCrop, change, saving } = props;
  // Snapshot once per editor mount. Never retain a utilityProcess handle or preview URL.
  const [resume] = useState(props.draft);
  const [reopen, setReopen] = useState<EditorTarget>();
  const [submitted, setSubmitted] = useState(resume?.submitted);
  const panel = useRef<HTMLElement>(null);
  const opened = useRef<EditorSource>(null), busyRef = useRef(false);
  const isMounted = useRef(false);
  const [view, setView] = useState<EditorSource>();
  const [history, setHistory] = useState({ index: 0, values: [defaultState] });
  const state = history.values[history.index];
  const [tool, setTool] = useState<EditTool>(resume?.tool ?? 'select');
  const [zoom, setZoom] = useState<number | null>(null), [resetView, setResetView] = useState(0);
  const [space, setSpace] = useState(false), [brush, setBrush] = useState(32), [showMask, setShowMask] = useState(true);
  const [showNotes, setShowNotes] = useState(!!resume?.notes.length), [selectedNotes, setSelectedNotes] = useState<string[]>([]);
  const [focusedNote, setFocusedNote] = useState<string>();
  const [crop, setCrop] = useState<PixelBox | null>(resume?.crop ?? null), [cropAspect, setCropAspect] = useState('自由');
  const [boundaries, setExpansion] = useState<Expansion>(resume?.expansion ?? noExpansion);
  const [prompt, setPrompt] = useState(resume?.prompt ?? ''), [params, setParams] = useImageParameters(props.settings, resume?.params);
  const [extra, setExtra] = useState<EditorReferenceOption[]>(resume?.extra ?? []);
  const [referenceKey, setReferenceKey] = useState('');
  const [optimize, setOptimize] = useState<false | string>(resume?.optimize ?? false);
  const [classification,setClassification] = useState<DesignClassification>(resume?.classification ?? {});
  const [error, setError] = useState(''), [busy, setBusy] = useState<string>();
  const [closeConfirm, setCloseConfirm] = useState(false), [reload, setReload] = useState(0);
  const [operationId, setOperationId] = useState<string>(), [results, setResults] = useState(false);
  const dirty = !!view && (!same(state.transform, view.transform) || !same(state.notes, view.notes) || tool === 'crop' && !same(crop, state.transform.crop));
  const effective = view && effectiveSize(view.root, state.transform);
  const selection = imageSelection(props.settings, params);
  const { profile, provider, capacity } = selection;
  const frames = profile && provider ? outpaintFrames(profile, provider, params) : [];
  const mode = outpaintMode();
  const fixed = tool === 'expand' && mode === 'fixed';
  const frame = frames.find(f => f.ratio === params.ratio) ?? frames[0];
  const active = tool === 'expand' && Object.values(boundaries).some(Boolean);
  const aspect = active && fixed ? frame?.aspect : undefined;
  const expansion = useMemo(() => aspect && view ? linkedExpansion(effectiveSize(view.root, state.transform), boundaries, aspect) : boundaries,
    [aspect, view, state.transform, boundaries]);
  const inputs: OperationInputs = { strokes: state.strokes, prompt, extra, expansion, selectedNotes, classification };
  const pendingInput = !!(prompt || state.strokes.length || extra.length || Object.values(expansion).some(Boolean) ||
    Object.values(classification).some(Boolean)) && !same(inputs, submitted);
  const pending = dirty || pendingInput;
  const card = props.cards.find(c => c.id === operationId);
  const visionModels = props.settings?.config.models.filter(m => m.kind === 'reasoning' && m.supportsVision) ?? [];
  const { objectId, revisionId, instanceId, historical } = props.target;

  useEffect(() => {
    isMounted.current = true;
    let live = true;
    const load = async () => {
      setError(''); setView(undefined);
      try {
        const result = await requestImage({ type: 'editOpen', projectId, target: { objectId, revisionId, instanceId, historical } });
        if (result.kind !== 'editor') return;
        if (!live) {
          await requestImage({ type: 'editRelease', projectId, editorId: result.editor.id });
          return;
        }
        if (resume && (!same(result.editor.baseline, resume.baseline) || result.editor.fixed !== resume.fixed)) {
          await requestImage({ type: 'editRelease', projectId, editorId: result.editor.id });
          throw new Error('原图版本或文件内容已变化，无法应用原编辑。');
        }
        opened.current = result.editor;
        setView(result.editor);
        const original = initial(result.editor);
        if (resume) {
          const {transform,notes,strokes} = resume;
          setHistory({index:1,values:[original,{transform,notes,strokes}]});
          setSelectedNotes(resume.selectedNotes);
          panel.current?.focus();
          return;
        }
        setHistory(resetCrop && original.transform.crop
          ? { index: 1, values: [original, { ...original, transform: { ...original.transform, crop: null } }] }
          : { index: 0, values: [original] });
        setSelectedNotes(result.editor.notes.map(n => n.id));
        setCrop(result.editor.transform.crop);
        panel.current?.focus();
      } catch (e) { if (live) setError(e instanceof Error ? e.message : String(e)); }
    };
    void load();
    return () => {
      live = false; isMounted.current = false;
      const editorId = opened.current?.id;
      opened.current = null;
      if (editorId) void requestImage({ type: 'editRelease', projectId, editorId }).catch(() => {});
    };
  }, [projectId, objectId, revisionId, instanceId, historical, resetCrop, reload, resume]);
  useLayoutEffect(() => {
    if (!view) return;
    change(pending ? {
      target: view.target, baseline: view.baseline, fixed: view.fixed, ...state,
      prompt, extra, expansion, selectedNotes, classification, crop, tool, params, optimize, submitted
    } : undefined);
  }, [view, change, pending, state, prompt, extra, expansion, selectedNotes, classification, crop, tool, params, optimize, submitted]);

  function push(update: Partial<EditState>) {
    setHistory(old => {
      const next = { ...old.values[old.index], ...update };
      if (same(next, old.values[old.index])) return old;
      const values = [...old.values.slice(0, old.index + 1), next].slice(-100);
      return { index: values.length - 1, values };
    });
  }
  function historyMove(delta: number) {
    setHistory(old => ({ ...old, index: Math.max(0, Math.min(old.values.length - 1, old.index + delta)) }));
  }
  function activate(next: EditTool) {
    if (tool === 'crop' && next !== 'crop' && !same(crop, state.transform.crop)) {
      setError(t("请先应用或取消裁剪。")); return;
    }
    if (next === 'crop') setCrop(state.transform.crop);
    setTool(next);
  }
  function close() {
    if (busyRef.current) return;
    if (!view && props.draft) {
      if (window.confirm(t("放弃保留的图像编辑？"))) props.close();
    } else if (pending) setCloseConfirm(true);
    else props.close();
  }
  function continueEditing() {
    setCloseConfirm(false);
    panel.current?.focus({preventScroll:true});
  }
  function key(e: KeyboardEvent) {
    e.stopPropagation();
    if (busyRef.current || e.nativeEvent.isComposing || e.keyCode===229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (e.repeat) return;
      if (closeConfirm) continueEditing();
      else if (tool !== 'select') {
        setTool('select');setCrop(state.transform.crop);setSpace(false);
        panel.current?.focus({preventScroll:true});
      }
      else close();
      return;
    }
    if (closeConfirm) return;
    if (isEditableTarget(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); setSpace(true); }
    if (mod && (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
      e.preventDefault(); historyMove(e.shiftKey || e.key.toLowerCase() === 'y' ? 1 : -1);
    }
    if ((e.key === '[' || e.key === ']') && (tool === 'brush' || tool === 'erase')) {
      e.preventDefault();
      setBrush(value => Math.max(1, Math.min(1024, value + (e.key === ']' ? 4 : -4))));
    }
  }
  function changeNote(a: PixelPoint, b: PixelPoint, id?: string) {
    if (!view) return;
    if (id) {
      setFocusedNote(id);
      const note = state.notes.find(n => n.id === id);
      if (!note) return;
      const area = note.area;
      const dx = Math.max(-note.at.x, Math.min(view.root.width - note.at.x - (area?.width ?? 0), b.x - a.x));
      const dy = Math.max(-note.at.y, Math.min(view.root.height - note.at.y - (area?.height ?? 0), b.y - a.y));
      const nextAt = { x: note.at.x + dx, y: note.at.y + dy };
      push({ notes: state.notes.map(n => n.id !== id ? n : { ...n, at: nextAt,
        ...(area ? { area: { ...area, x: Math.round(nextAt.x), y: Math.round(nextAt.y) } } : {}) }) });
    } else if (state.notes.length < 32) {
      const area = Math.hypot(a.x - b.x, a.y - b.y) > 2 ? pixelBox(a, b) : undefined;
      const id = crypto.randomUUID(), number = 1 + state.notes.reduce((n, note) => Math.max(note.number, n), 0);
      push({ notes: [...state.notes, { id, number, at: area ? { x: area.x, y: area.y } : a, area, text: '' }] });
      setSelectedNotes(prev => [...prev, id]); setFocusedNote(id);
    }
  }
  function stroke(stroke: MaskStroke) {
    const strokes = [...state.strokes, stroke];
    if (MaskStrokes.safeParse(strokes).success) push({ strokes });
    else setError(t("选区笔划已达上限，请撤销部分笔划或清空。"));
  }
  function editArguments(editor: EditorSource, transform = state.transform) {
    return { projectId, editorId: editor.id, transform, strokes: state.strokes, notes: state.notes,
      selectedNotes: state.notes.filter(note => selectedNotes.includes(note.id) &&
        noteInFrame(note, pixelFrame(editor.root, transform))).map(note => note.id), workPoint: props.getWorkPoint() };
  }
  async function commit(editor: EditorSource, independent = false) {
    const transform = tool === 'crop' ? { ...state.transform, crop } : state.transform;
    const result = await requestImage({ type: 'editApply', ...editArguments(editor, transform), independent });
    if (result.kind !== 'editApplied' || !result.target || !result.baseline) throw new Error('无法保存编辑版本。');
    if (!isMounted.current) return editor;
    // A successful write and the next editOpen are separate operations. Keep only
    // unsubmitted inputs against the acknowledged revision even if the read fails.
    change(pendingInput ? { ...inputs, target: result.target, baseline: result.baseline, fixed:false,
      transform, notes:state.notes, crop:transform.crop, tool:tool==='expand'?'expand':'select', params, optimize, submitted } : undefined);
    let next;
    try {
      next = await requestImage({ type: 'editOpen', projectId, target: result.target });
      if (next.kind !== 'editor') throw new Error('未取得图片。');
      if (!same(next.editor.baseline,result.baseline)) {
        await requestImage({type:'editRelease', projectId, editorId:next.editor.id});
        throw new Error('图片已变化。');
      }
    } catch (error) {
      setReopen(result.target);
      setView(undefined);
      throw new Error('本地调整已保存，请刷新后继续。' + String(error));
    }
    if (!isMounted.current) {
      await requestImage({ type: 'editRelease', projectId, editorId: next.editor.id });
      return editor;
    }
    opened.current = next.editor;
    setView(next.editor);
    setHistory({ index: 0, values: [{ ...initial(next.editor), strokes: state.strokes }] });
    setTool(tool === 'expand' ? 'expand' : 'select');
    await requestImage({ type: 'editRelease', projectId, editorId: editor.id });
    return next.editor;
  }
  async function run(action: 'save' | 'extract' | 'generate' | 'ask', independent = false, thenClose = false) {
    if (!opened.current || busyRef.current) return;
    if (!ImageNotes.safeParse(state.notes).success) { setError(t("请检查批注。")); return; }
    const sessionId = action === 'ask' ? props.currentSession() : undefined;
    if (action === 'ask' && !sessionId) { setError(t("请先打开 AI 会话。")); return; }
    saving.current = busyRef.current = true; setBusy(action); setError('');
    try {
      let editor = opened.current;
      const commitFirst = action === 'save' || (action === 'generate' || action === 'ask') && dirty && !editor.target.historical;
      if (commitFirst) editor = await commit(editor, independent);
      if (!isMounted.current) return;
      const transform = commitFirst ? editor.transform : state.transform;
      if (action === 'extract') {
        await requestImage({ type: 'editExtract', ...editArguments(editor, transform) });
      } else if (action === 'generate' || action === 'ask') {
        const input = { ...editArguments(editor, transform), prompt, extra: extra.map(option => option.reference),
          expand: (tool === 'expand' && Object.values(expansion).some(Boolean)) ? expansion : undefined };
        if (action === 'ask') {
          const draft = await requestImage({ type: 'editAsk', ...input });
          if (isMounted.current && draft.kind === 'editDraft') {
            if (!props.ask(sessionId!, draft.refs, draft.text)) throw new Error('会话已切换或草稿超出限制，编辑输入尚未加入。');
            props.close();
          }
        } else {
          const id = crypto.randomUUID();
          setOperationId(id);
          const request: ImageRequest = { type: 'editGenerate', ...input, operationId: id, parameters: generationParams, optimize, classification };
          await requestImage(request);
          if (isMounted.current) { setSubmitted({ ...inputs, expansion: input.expand ?? noExpansion }); setResults(true); }
        }
      }
      if (isMounted.current && thenClose) props.close();
    } catch (e) { if (isMounted.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { saving.current = busyRef.current = false; if (isMounted.current) setBusy(undefined); }
  }

  function addRef(option: EditorReferenceOption) {
    if (extra.some(item => item.key === option.key)) return;
    if (extra.length >= 7) { setError(t("最多可选 7 张附加参考，请按模型能力减少。")); return; }
    setExtra(prev => prev.length < 7 && !prev.some(item => item.key === option.key) ? [...prev, option] : prev);
  }
  const noteFrame = view && pixelFrame(view.root, tool === 'crop' ? { ...state.transform, crop } : state.transform);
  const cropOriginal = view && (state.transform.turn % 2 ? view.root.height / view.root.width : view.root.width / view.root.height);
  const ratio = cropAspect === '原图' ? cropOriginal ?? null : cropAspect === '自由' ? null :
    Number(cropAspect.split(':')[0]) / Number(cropAspect.split(':')[1]);
  const guided = !!view && state.strokes.length > 0;
  const selected = state.notes.filter(note => selectedNotes.includes(note.id) && noteFrame && noteInFrame(note, noteFrame));
  const selectionNeedsGuide = useMemo(() => {
    if (!view || !state.strokes.length) return false;
    // Full coverage sends only the clean image. Test in strips without allocating a second full-size mask.
    const box = pixelFrame(view.root, tool === 'crop' ? { ...state.transform, crop } : state.transform);
    const canvas = document.createElement('canvas');
    canvas.width = box.width;
    canvas.height = Math.min(128, box.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    for (let y = 0; y < box.height; y += canvas.height) {
      ctx.reset();
      ctx.translate(-box.x, -box.y - y);
      drawMask(ctx, view.root, state.strokes);
      const { data } = ctx.getImageData(0, 0, box.width, Math.min(box.height - y, canvas.height));
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
    }
    return false;
  }, [view, state.strokes, state.transform, crop, tool]);
  const builtIn = editorReferenceCount(capacity, active || selected.length > 0 || selectionNeedsGuide);
  const available = Math.max(0, Math.min(7, capacity - builtIn));
  const tooMany = extra.length > available;
  const target = effective && expandedSize(effective, expansion);
  let planned;
  if (active && effective && frame) {
    try { planned = planOutpaint(effective, expansion, frames, frame.ratio, mode); }
    catch { /* The bounds warning below is actionable before submission. */ }
  }
  const generationParams = { ...params, ratio: planned?.ratio ?? params.ratio };
  const ready = generationParams.ratio === params.ratio ? selection.ready : imageSelection(props.settings, generationParams).ready;
  const canGenerate = ready && capacity >= builtIn && !tooMany && extra.every(item => item.reference.purpose.trim()) &&
    (!active || planned) && Number.isInteger(params.count) && params.count >= 1 && params.count <= 16;

  function adjustExpansion(edges: Expansion, side: keyof Expansion) {
    setExpansion(fixed && frame && effective ? linkedExpansion(effective, edges, frame.aspect, side) : edges);
  }
  function setExpansionRatio(preset: string) {
    if (!effective) return;
    const chosen = frames.find(f => f.ratio === preset);
    const [w, h] = preset.split(':').map(Number);
    const aspect = fixed && (chosen ?? frame) ? (chosen ?? frame).aspect : w && h ? w / h : effective.width / effective.height;
    let edges = linkedExpansion(effective, noExpansion, aspect);
    if (preset === '1.5x' || !Object.values(edges).some(Boolean)) {
      const x = Math.ceil(effective.width / 4), y = Math.ceil(effective.height / 4);
      edges = linkedExpansion(effective, { left: x, right: x, top: y, bottom: y }, aspect);
    }
    setExpansion(edges);
    if (chosen) setParams(prev => ({ ...prev, ratio: preset }));
  }
  if (results && card?.plan.editor) return <ImageEditResults projectId={projectId} card={card} getWorkPoint={props.getWorkPoint}
    targetForObject={props.targetForObject} edit={target => {
      if (!pending || window.confirm(t("放弃保留的图像编辑？"))) props.edit(target);
    }} close={()=>{ if (pending) setResults(false); close(); }} back={() => setResults(false)} />;

  return <section className="m-local-image-editor" aria-label={t("图像编辑器")} role="dialog" aria-modal="true"
    tabIndex={-1} ref={panel} onKeyDown={key} onKeyUp={event => { if (event.code === 'Space') setSpace(false); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setSpace(false); }}>
    <header>
      <button onClick={close}>{props.returnLabel ?? t("返回画布")}</button>
      <strong title={view?.name}>{view?.name ?? t("图像编辑器")}</strong>
      {effective && <small>{effective.width} × {effective.height} px{view?.fixed ? t(" · 固定版本") : ''}</small>}
      <span className="m-edit-spacer" />
      <button disabled={!!busy || !history.index} onClick={() => historyMove(-1)}>{t("撤销编辑")}</button>
      <button disabled={!!busy || history.index + 1 >= history.values.length} onClick={() => historyMove(1)}>{t("重做编辑")}</button>
      <button onClick={() => { setZoom(null); setResetView(n => n + 1); }}>{t("适应")}</button>
      <button onClick={() => { setZoom(1); setResetView(n => n + 1); }}>100%</button>
      <label>{t("缩放")}{' '} <select aria-label={t("编辑器缩放")} value={zoom === null ? '' : String(zoom)}
        onChange={e => setZoom(e.target.value ? Number(e.target.value) : null)}>
        <option value="">{t("适应")}</option>
        {[...new Set([0.25, 0.5, 1, 2, 4, ...(zoom === null ? [] : [zoom])])].sort((a, b) => a - b)
          .map(value => <option key={value} value={value}>{Math.round(value * 100)}%</option>)}
      </select></label>
    </header>
    {!view ? <div className="m-edit-load">{error ? <><p role="alert">{error}</p><button onClick={() => {
      if (reopen) { props.reopen(reopen); return; }
      if (resume) { setReload(n => n + 1); return; }
      const item = props.targetForObject(objectId);
      if (item && item.revisionId !== revisionId && !instanceId && !historical) props.edit(item); else setReload(n => n + 1);
    }}>{t("刷新原图")}</button>
      {props.draft && <div><p>{t("保留了原编辑。可恢复原文件后刷新，或放弃编辑。")}</p>
        <pre>{[props.draft.prompt,...props.draft.notes.map(note=>note.text)].join('\n')}</pre>
        <button onClick={props.close}>{t("放弃图像编辑")}</button></div>}</> : t("正在读取原图…")}</div> : <>
      <div className="m-edit-tools" aria-label={t("编辑工具")}>
        {(['select', 'hand', ...selectionTools, 'note', 'crop', 'expand'] as const).map(editTool =>
          <button key={editTool} disabled={!!busy} aria-pressed={tool === editTool} onClick={() => activate(editTool)}>{t(labels[editTool])}</button>)}
        <button disabled={!!busy} onClick={() => push({ transform: { ...state.transform,
          turn: (state.transform.turn + (state.transform.mirror ? 3 : 1)) % 4 } })}>{t("旋转 90°")}</button>
        <button disabled={!!busy} onClick={() => push({ transform: { ...state.transform, mirror: !state.transform.mirror } })}>{t("水平镜像")}</button>
        <button aria-expanded={showNotes || tool === 'note'} onClick={() => setShowNotes(value => !value)}>{t("批注列表")}{state.notes.length ? ' (' + state.notes.length + ')' : ''}</button>
      </div>
      <div className="m-edit-options" inert={!!busy}>
        {(tool === 'brush' || tool === 'erase') && <label>{t("大小")}{' '} <input type="range" aria-label={t("画笔大小")} min={1} max={1024}
          value={brush} onChange={e => setBrush(Number(e.target.value))} />{brush} px</label>}
        {(selectionTools.some(t => t === tool) || guided) && <>
          <button onClick={() => stroke({ kind: 'invert' })}>{t("反选")}</button><button disabled={!guided} onClick={() => push({ strokes: [] })}>{t("清空选区")}</button>
          <button disabled={!guided} onClick={() => setShowMask(value => !value)}>{showMask ? t("隐藏选区") : t("显示选区")}</button>
          {guided && <><button onClick={() => setPrompt('消除选区内的内容，按周围结构和光照补全。')}>{t("消除")}</button>
            <button onClick={() => setPrompt('精修选区内的细节，保留主体设计和外部区域。')}>{t("精修")}</button>
            <button disabled={!!busy} onClick={() => void run('extract')}>{t("提取局部")}</button></>}
        </>}
        {tool === 'crop' && <>
          <label>{t("裁剪比例")}{' '} <select value={cropAspect} onChange={e => setCropAspect(e.target.value)}>
            {['自由', '原图', '1:1', '4:3', '16:9'].map(r => <option key={r}>{r}</option>)}
          </select></label>
          <button onClick={() => { push({ transform: { ...state.transform, crop } }); setTool('select'); }}>{t("应用裁剪")}</button>
          <button onClick={() => { setCrop(state.transform.crop); setTool('select'); }}>{t("取消裁剪")}</button>
        </>}
        {state.transform.crop && <button disabled={!!busy} onClick={() => { setCrop(null); push({ transform: { ...state.transform, crop: null } }); }}>{t("重置裁剪")}</button>}
        {tool === 'expand' && <>
          {[...(fixed && frames.length ? frames.map(f => f.ratio) : ['16:9', '4:3', '1:1']), '1.5x'].map(r =>
            <button key={r} onClick={() => setExpansionRatio(r)}>{r}</button>)}
          {(['left', 'right', 'top', 'bottom'] as const).map((side, i) =>
            <label key={side}>{t(['左', '右', '上', '下'][i])} <input type="number" min={0} max={16_384} value={expansion[side]}
              onChange={e => adjustExpansion({ ...expansion, [side]: Math.max(0, Math.min(16_384, Math.trunc(Number(e.target.value)))) }, side)} /></label>)}
          <button disabled={!active} onClick={() => setExpansion(noExpansion)}>{t("重置扩图")}</button>
          {target && <small>{t("目标画幅")} {target.width} × {target.height} px · {(target.width / target.height).toFixed(3)}:1
            {frame && <> · {t("模型画幅")} {planned?.ratio ?? frame.ratio} / {params.resolution}</>}</small>}
          {frame && fixed && <small>{t("自由扩图效果待验证，边界按模型比例联动。")}</small>}
          {planned && planned.ratio !== params.ratio && <small>{t("已自动选择适合目标的模型画幅。")}</small>}
          {!frame && <small>{t("扩图需要支持传图和固定画幅的模型。")}</small>}
          {frame && active && !planned && <small role="alert">{t("扩图超出像素上限，请减少扩展或切换画幅。")}</small>}
        </>}
      </div>
      <div className="m-edit-image-area" inert={!!busy}>
        <ImageEditorStage projectId={projectId} editor={view} transform={state.transform}
          navigation={props.navigation} tool={tool} space={space} zoom={zoom} setZoom={setZoom} reset={resetView}
          brush={brush} setBrush={setBrush} strokes={state.strokes} showMask={showMask} addStroke={stroke}
          notes={state.notes} selectedNotes={selectedNotes} onNote={changeNote} crop={crop} cropRatio={ratio}
          onCrop={setCrop} expansion={expansion} onExpansion={adjustExpansion} onError={setError} />
        {(showNotes || tool === 'note') && <aside aria-label={t("图像批注")} className="m-edit-notes">
          {!state.notes.length && <small>{t("点按添加编号，拖动标记一个区域。")}</small>}
          {state.notes.map(note => {
            const included = noteFrame && noteInFrame(note, noteFrame);
            return <div key={note.id} className={focusedNote === note.id ? 'is-active' : ''}>
              <label><input type="checkbox" checked={included && selectedNotes.includes(note.id)} disabled={!included}
                onChange={e => setSelectedNotes(prev => e.target.checked ? [...prev, note.id] : prev.filter(id => id !== note.id))} />{t("带入批注")}{' '} {note.number}</label>
              {!included && <small>{t("在当前裁剪范围外，无法带入。")}</small>}
              <textarea aria-label={t("批注 ") + note.number} maxLength={500} value={note.text} onFocus={() => setFocusedNote(note.id)}
                onChange={e => push({ notes: state.notes.map(n => n.id === note.id ? { ...n, text: e.target.value } : n) })} />
              <button onClick={() => push({ notes: state.notes.filter(n => n.id !== note.id) })}>{t("删除批注")}{' '} {note.number}</button>
            </div>;
          })}
        </aside>}
      </div>
      <footer className="m-edit-footer">
        <textarea disabled={!!busy} aria-label={t("编辑指令")} placeholder={t("描述要怎样修改图像")} value={prompt} maxLength={8000}
          onChange={e => setPrompt(e.target.value)} />
        <div className="m-edit-commands">
          <details inert={!!busy}><summary>{t("参考图")}{' '} {extra.length ? '(' + extra.length + ')' : ''}</summary>
            <select aria-label={t("项目参考图")} value={referenceKey} onChange={e => setReferenceKey(e.target.value)}>
              <option value="">{t("选择画布或资料中的图像")}</option>
              {props.options.map(option => <option key={option.key} value={option.key}>{option.name}</option>)}
            </select>
            <button disabled={!!busy || !referenceKey} onClick={() => {
              const option = props.options.find(option => option.key === referenceKey);
              if (option) addRef(option);
            }}>{t("添加参考")}</button>
            <button disabled={!!busy} onClick={() => {
              void props.importFiles().then(options => options.forEach(addRef)).catch(e => setError(String(e)));
            }}>{t("添加本地文件")}</button>
            {extra.map(item => <div key={item.key} className="m-edit-reference">
              <span>{item.name}</span><input aria-label={item.name + t("的参考用途")} value={item.reference.purpose} maxLength={80}
                onChange={e => setExtra(old => old.map(option => option.key === item.key
                  ? { ...option, reference: { ...option.reference, purpose: e.target.value } } : option))} />
              <button onClick={() => setExtra(old => old.filter(option => option.key !== item.key))}>{t("移除")}</button>
            </div>)}
          </details>
          <details inert={!!busy}><summary>{t("生成参数")}</summary>
            <ImageParams settings={props.settings} value={fixed && frame ? { ...params, ratio: frame.ratio } : params}
              ratios={fixed && frame ? frames.map(f => f.ratio) : undefined} change={setParams} />
            <ImageClassificationFields value={classification} change={setClassification}/>
            {[1, 2, 4].map(count => <button key={count} onClick={() => setParams(old => ({ ...old, count }))}>{count} {' '}{t("张")}</button>)}
          </details>
          <label><input type="checkbox" checked={!!optimize} disabled={!!busy}
            onChange={e => setOptimize(e.target.checked ? 'auxiliary' : false)} />{t("优化指令")}</label>
          {optimize && <select disabled={!!busy} aria-label={t("优化视觉模型")} value={optimize} onChange={e => setOptimize(e.target.value)}>
            <option value="auxiliary">{t("辅助默认模型")}</option>
            {visionModels.map(model => <option key={model.id} value={model.id}>{model.name ?? model.modelId}</option>)}
          </select>}
          <span className="m-edit-spacer" />
          {card && <button disabled={!!busy} onClick={() => setResults(true)}>{t("查看任务结果")}</button>}
          {dirty && <button disabled={!!busy} onClick={() => void run('save')}>{t("保存本地编辑")}</button>}
          <button disabled={!!busy} onClick={() => void run('ask')}>{t("问 AI")}</button>
          <button disabled={!!busy || !canGenerate} onClick={() => void run('generate')}>{t("生成")}</button>
          {busy === 'generate' && operationId && <button onClick={() => void requestImage({ type: 'editCancel', projectId, operationId })}>{t("取消准备")}</button>}
        </div>
        {!!capacity && <small>{t("内置参考")} {builtIn} / {capacity} · {t("附加参考")} {extra.length} / {available} </small>}
        {tooMany && <small role="alert">{t("参考图超限，请在参考图中移除多余图片或切换模型。")}</small>}
        {extra.some(item => !item.reference.purpose.trim()) && <small>{t("请填写附加参考的用途。")}</small>}
        {(!ready || !capacity) && <small>{t("生图需要已配置、支持传图的模型及有效的比例和分辨率。")}{' '} <button onClick={props.openSettings}>{t("模型设置")}</button></small>}
        {error && <div role="alert">{error} {dirty && !busy && <button onClick={() => void run('save', true)}>{t("另存独立图片")}</button>}</div>}
        {closeConfirm && pending && <div role="alert" className="m-edit-confirm">
          {pendingInput ? t("选区和生成输入不会随本地调整保存。") : t("有未保存的本地调整。")}
          {dirty &&
          <button disabled={!!busy} onClick={() => void run('save', !!view?.target.historical, true)}>{view?.target.historical?t("另存独立图片并退出"):pendingInput?t("保存本地调整并放弃生成输入"):t("应用并退出")}</button>}
          <button disabled={!!busy} onClick={props.close}>{t("取消调整并退出")}</button>
          <button autoFocus onClick={continueEditing}>{t("继续编辑")}</button>
        </div>}
      </footer>
    </>}
  </section>;
}
