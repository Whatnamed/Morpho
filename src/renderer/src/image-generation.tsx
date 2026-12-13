import { useText } from "./text";
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ExportItems } from './delivery-export';
import type { ImageCard, ImageParameters, ImageRequest } from '../../shared/images';
import type { ModelSettings } from '../../shared/model-config';
import type { CanvasGroup, CanvasPoint, DesignClassification } from '../../shared/projects';
import { dimensionLabel, matrixAxes } from '../../shared/matrix';

export function ImageClassificationFields({value,change}:{
  value:DesignClassification;change:(classification:DesignClassification)=>void;
}) {
  const t = useText();
  return <details>
    <summary>{t("设计分类")}</summary>
    <div className="m-image-params">
      {matrixAxes.map(axis=><label key={axis}>{axis==='route'?t("路线"):dimensionLabel[axis]}
        <input maxLength={200} value={value[axis] ?? ''}
          onChange={event=>change({...value,[axis]:event.target.value || undefined})}/>
      </label>)}
    </div>
  </details>;
}

export function useImages(projectId: string, ready: boolean) {
  const [cards, setCards] = useState<ImageCard[]>([]);
  const [unsavedApprovals, setUnsaved] = useState<string[]>([]);
  useEffect(() => {
    if (!ready) return;
    let current = true,
      version = 0;
    const refresh = async () => {
      const seq = ++version;
      try {
        const result = await window.morpho.image({ type: 'list', projectId });
        if (current && version === seq && result.kind === 'images') {
          setUnsaved(result.unsavedApprovals);
          setCards(result.cards);
        }
      } catch {
        /* Backend reconnect reloads the committed cards. */
      }
    };
    void refresh();
    const off = window.morpho.onImage((event) => {
      if (event.projectId === projectId) void refresh();
    });
    const offSettings = window.morpho.onSettingsNotice(notice => {
      if (notice === 'models') void refresh();
    });
    return () => {
      current = false;
      off();
      offSettings();
    };
  }, [projectId, ready]);
  return { cards, unsavedApprovals };
}
type Settings = ModelSettings | null;
export async function requestImage(request: ImageRequest) {
  const result = await window.morpho.image(request);
  if (result.kind === 'imageError') throw new Error(result.message);
  return result;
}
// Only live forms follow configuration changes. Review cards keep their frozen plan.
export function useImageParameters(settings: Settings, edits: boolean, restored?: ImageParameters) {
  const [value, change] = useState<ImageParameters>(restored ?? {profileId:'', ratio:'', resolution:'', count:1});
  useEffect(() => {
    if (!settings) return;
    const { models, defaults } = settings.config;
    const images = models.filter(model => model.kind === 'image');
    const fallback = images.find(model => model.id === defaults.image && (!edits || model.edits));
    change(current => {
      const selected = images.find(model => model.id === current.profileId);
      const model = selected && (!edits || selected.edits) ? selected : fallback ?? selected;
      if (!model) return current;
      const choose = (options: string[], value: string, preferred: string | null) =>
        options.includes(value) ? value : model === fallback && preferred && options.includes(preferred) ? preferred : options[0] ?? '';
      const ratio = choose(model.ratios, current.ratio, defaults.ratio);
      const resolution = choose(model.resolutions, current.resolution, defaults.resolution);
      return model.id === current.profileId && ratio === current.ratio && resolution === current.resolution
        ? current : { ...current, profileId: model.id, ratio, resolution };
    });
  }, [settings, edits]);
  return [value, change] as const;
}
export function ImageParams({
  settings,
  value,
  change, fixedCount
}: {
  settings: Settings;
  value: ImageParameters;
  change: (v: ImageParameters) => void;
  fixedCount?:boolean;
}) {
  const t = useText();
  const models = settings?.config.models.filter((m) => m.kind === 'image') ?? [],
    profile = models.find((m) => m.id === value.profileId);
  return (
    <div className="m-image-params">
      <label>
        {t("图像模型")}
        <select
          value={value.profileId}
          onChange={(e) => {
            const m = models.find((m) => m.id === e.target.value);
            if (m)
              change({
                ...value,
                profileId: m.id,
                ratio: m.ratios.includes(value.ratio) ? value.ratio : (m.ratios[0] ?? ''),
                resolution: m.resolutions.includes(value.resolution) ? value.resolution : (m.resolutions[0] ?? '')
              });
          }}
        >
          <option value="">{t("选择模型")}</option>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ?? m.modelId}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("比例")}
        <select value={value.ratio} onChange={(e) => change({ ...value, ratio: e.target.value })}>
          {profile?.ratios.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      <label>
        {t("分辨率")}
        <select value={value.resolution} onChange={(e) => change({ ...value, resolution: e.target.value })}>
          {profile?.resolutions.map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      {!fixedCount && <label>
        {t("张数")}
        <input
          type="number"
          min={1}
          max={16}
          value={value.count}
          onChange={(e) => change({ ...value, count: Number(e.target.value) })}
        />
      </label>}
    </div>
  );
}
function DeliveryDestination({sections,value,change}:{
  sections:CanvasGroup[];value:string;change:(id:string)=>void
}) {
  const t = useText();
  return <label>{t("成品位置")}{' '} <select value={value} onChange={event=>change(event.currentTarget.value)}>
    <option value="">{t("主画布")}</option>
    {sections.map(section=><option key={section.id} value={section.id}>{section.title}</option>)}
    {value&&!sections.some(section=>section.id===value)&&<option value={value}>{t("已解散的交付区")}</option>}
  </select></label>;
}

export type QuickDraft = {
  instanceId?:string; revisionId?:string;
  sourceTarget?:Omit<import('../../shared/images').EditorTarget,'instanceId'>;
  sourceTitle?:string; parameters:ImageParameters; prompt:string; operationId:string;
  destination?:'canvas'|'exploration'; deliverable:boolean; deliverySectionId:string; classification:DesignClassification;
  edited:boolean;
};

export function QuickImage({
  draft, remember,
  projectId,
  instanceId,
  revisionId,
  sourceTarget,
  sourceTitle,
  getWorkPoint,
  settings, deliverySections=[],
  close
}: {
  draft?: QuickDraft; remember: (draft?:QuickDraft)=>void;
  projectId: string;
  instanceId?: string;
  revisionId?: string;
  sourceTarget?: Omit<import('../../shared/images').EditorTarget,'instanceId'>;
  sourceTitle?: string;
  getWorkPoint: () => CanvasPoint;
  settings: Settings;
  deliverySections?:CanvasGroup[];
  close: () => void;
}) {
  const t = useText();
  const [value, change] = useImageParameters(settings, !!(instanceId || sourceTarget),draft?.parameters),
    [prompt, setPrompt] = useState(draft?.prompt ?? ''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useLayoutEffect(()=>{ mounted.current=true; return ()=>{mounted.current=false;}; },[]);
  const [operationId] = useState(() => draft?.operationId ?? crypto.randomUUID());
  const [destination,setDestination]=useState<'canvas'|'exploration'|undefined>(draft?.destination);
  const [deliverable, setDeliverable] = useState(draft?.deliverable ?? false);
  const [deliverySectionId,setDeliverySectionId]=useState(draft?.deliverySectionId ?? '');
  const [classification,setClassification] = useState<DesignClassification>(draft?.classification ?? {});
  useLayoutEffect(()=>{
    remember({instanceId,revisionId,sourceTarget,sourceTitle,parameters:value,prompt,operationId,destination,
      deliverable,deliverySectionId,classification,edited:!!(prompt || deliverable || destination || Object.values(classification).some(Boolean))});
  },[remember,instanceId,revisionId,sourceTarget,sourceTitle,value,prompt,operationId,destination,deliverable,deliverySectionId,classification]);
  const model = settings?.config.models.find(profile => profile.id === value.profileId && profile.kind === 'image');
  const credential = model && settings?.credentials[model.providerId];
  const compatible = model?.kind === 'image' && (credential === 'saved' || credential === 'temporary') &&
    (!(instanceId || sourceTarget) || model.edits) && model.ratios.includes(value.ratio) && model.resolutions.includes(value.resolution);
  return (
    <form
      className="m-image-form" inert={busy}
      aria-label={t("快速生图")}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !compatible) return;
        setBusy(true);
        setError('');
        try {
          await requestImage({ type: 'direct', projectId, instanceId, revisionId, sourceTarget, operationId, prompt, parameters: value,
            classification,
            output: deliverable ? 'deliverable' : undefined, deliverySectionId:deliverable&&deliverySectionId||undefined,
            destination: deliverable ? undefined : destination, workPoint: getWorkPoint() });
          if (mounted.current) { remember(); close(); }
        } catch (e) {
          setError(String(e));
        } finally {
          setBusy(false);
        }
      }}
    >
      {sourceTitle && <small className="m-quick-source" title={sourceTitle}>{t("主体 ·")}{' '} {sourceTitle}</small>}
      <textarea
        autoFocus
        aria-label={t("生成指令")}
        placeholder={t("描述想生成的图片")}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        required
      />
      <label><input type="checkbox" checked={deliverable} onChange={e=>setDeliverable(e.target.checked)} /> {' '}{t("生成成品图并放到主画布")}</label>
      {deliverable&&deliverySections.length>0&&<DeliveryDestination sections={deliverySections} value={deliverySectionId} change={setDeliverySectionId}/>}
      <details>
        <summary>{t("生成参数")}</summary>
        <ImageParams settings={settings} value={value} change={change} />
        <ImageClassificationFields value={classification} change={setClassification}/>
        {!deliverable && <label>{t("结果位置")}{' '} <select value={destination??''} onChange={e=>setDestination(e.target.value==='canvas'?'canvas':e.target.value==='exploration'?'exploration':undefined)}>
          <option value="">{t("按张数自动选择")}</option><option value="canvas">{t("主画布")}</option><option value="exploration">{t("样品盘")}</option>
        </select></label>}
      </details>
      {!compatible && <small>{model?.kind === 'image' && instanceId && !model.edits
        ? t("当前模型不接受参考图，请在生成参数中切换。") : t("请选择已配置的图像模型及其支持的参数。")}</small>}
      {error && <small role="alert">{error}</small>}
      <button disabled={busy || !prompt.trim() || !compatible || !Number.isInteger(value.count) || value.count < 1 || value.count > 16}>{t("生成")}</button>
      <button type="button" onClick={()=>{ if (!draft?.edited || window.confirm(t("放弃未提交的生图输入？"))) { remember(); close(); } }}>
        {t("收起")}
      </button>
    </form>
  );
}
const states = {
  intent: '提交中',
  submitted: '已提交',
  unknown: '状态待确认',
  failed: '生成失败',
  succeeded: '生成成功，等待保存'
};
function useImageAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const lock = useRef(false);
  const act = async (request: ImageRequest) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await requestImage(request);
    } catch (e) {
      setError(String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  return { act, busy, error };
}
export function SlotActions({
  projectId,
  card,
  slot: s,
  getWorkPoint, onLocate, compact, onExport
}: {
  projectId: string;
  card: ImageCard;
  slot: ImageCard['slots'][number];
  onLocate?: (objectId: string, assetId?: string, preview?: boolean) => void;
  compact?:boolean;
  onExport?: ExportItems;
  getWorkPoint: () => CanvasPoint | undefined;
}) {
  const t = useText();
  const { act, busy, error } = useImageAction();
  return (
    <>
      <div>
        {t("第 {0} 张", s.position + 1)} {s.cancelled ? t("已取消") : ''}
        {card.archived && !s.cancelled && !s.attempts.length && <small>{t("未提交")}</small>}
        {!card.archived && !s.cancelled && !s.attempts.length && (
          <>
            {s.error ?? t("等待提交")}
            <button disabled={busy} onClick={() => void act({ type: 'continue', projectId, slotId: s.id })}>
              {t("继续提交")}
            </button>
            <button onClick={() => void act({ type: 'cancel', projectId, slotId: s.id, operationId: card.id })}>
              {t("取消此张")}
            </button>
          </>
        )}
        {s.attempts.map((a, i) => compact && a.saved ? null : (
          <div key={a.id}>
            {i < s.attempts.length - 1 ? t("先前提交 · ") : ''}
            {a.saved ? t("已保存") : states[a.remote]}
            {card.archived && !a.saved && <small> {' '}{t("· 原项目历史，副本无法取回")}</small>}
            {a.assetId && (
              <img alt={t("生成结果 ") + (s.position + 1)} src={'morpho-asset://thumb/' + projectId + '/' + a.assetId} />
            )}
            {a.error && <small>{a.error}</small>}
            {a.canCancelRemote && <button disabled={busy} onClick={() => void act({ type: 'cancelRemote', projectId, attemptId: a.id })}>
              {t("请求远程取消（以查询结果为准）")}
            </button>}
            {a.recovery === 'noTask' && <small>{t("没有任务 ID，无法查询原任务。")}</small>}
            {a.recovery === 'connection' && <small>{t("请恢复原服务商、模型与凭证后查询。")}</small>}
            {(a.recovery === 'query' || a.recovery === 'save') && (
              <button disabled={busy} onClick={() => void act({ type: 'recover', projectId, attemptId: a.id })}>
                {a.recovery === 'query' ? t("继续查询原任务") : t("恢复保存")}
              </button>
            )}
            {!card.archived && a.recovery !== 'save' && i === s.attempts.length - 1 && ['failed', 'unknown'].includes(a.remote) && (
              <button disabled={busy} onClick={() => void act({ type: 'regenerate', projectId, attemptId: a.id })}>
                {a.remote === 'unknown' ? t("确认重新生成（可能重复扣费）") : t("重新生成此张")}
              </button>
            )}
            {a.saved && a.objectId && onLocate && <>
              <button onClick={() => onLocate(a.objectId!, a.assetId ?? undefined, true)}>{t("预览结果")}</button>
              <button onClick={() => onLocate(a.objectId!, a.assetId ?? undefined)}>{t("定位结果")}</button>
            </>}
            {a.objectId && a.revisionId && onExport && <button onClick={() => onExport([
              { kind: 'object', objectId: a.objectId!, revisionId: a.revisionId! }
            ])}>{t("导出成品原图")}</button>}
            {a.saved && (
              <button onClick={() => void act({ type: 'place', projectId, attemptId: a.id, workPoint: getWorkPoint() })}>{t("放上画布")}</button>
            )}
          </div>
        ))}
        {!!s.attempts.length && s.error && <small role="alert">{s.error}</small>}
      </div>
      {error && <small role="alert">{error}</small>}
    </>
  );
}
export function ImageOperationCard({
  projectId,
  card,
  settings,deliverySections=[],
  getWorkPoint, parameters, onParameters, onSettings, onLocate, onEditResults, onOpenExploration, onExport
}: {
  projectId: string;
  card: ImageCard;
  settings: Settings;
  deliverySections?:CanvasGroup[];
  parameters?: ImageParameters;
  onParameters?: (value: ImageParameters) => void;
  onSettings?: () => void;
  onEditResults?: () => void;
  onOpenExploration?: () => void;
  onExport?: ExportItems;
  onLocate?: (objectId: string, assetId?: string, preview?: boolean) => void;
  getWorkPoint: () => CanvasPoint | undefined;
}) {
  const t = useText();
  const [local, change] = useState(card.plan.parameters);
  const [deliverySectionId,setDeliverySectionId]=useState('');
  const deliveryName=deliverySections.find(section=>section.id===card.plan.deliverySectionId)?.title;
  const value = parameters ?? local;
  const model = settings?.config.models.find(m => m.kind === 'image' && m.id === value.profileId);
  const credential = model && settings?.credentials[model.providerId];
  const compatible = model?.kind === 'image' && model.ratios.includes(value.ratio) && model.resolutions.includes(value.resolution)
    && (credential === 'saved' || credential === 'temporary')
    && (card.plan.refs.length === 0 || model.edits === true && (model.maxReferences === null || model.maxReferences >= card.plan.refs.length));
  const { act, busy, error } = useImageAction();
  return (
    <article className="m-image-card" aria-label={t("图像任务")}>
      <strong>{card.plan.prompt}</strong>
      {card.plan.classification && <small>{matrixAxes.flatMap(axis=>{
        const value = card.plan.classification?.[axis];
        return value ? [(axis==='route'?'路线':dimensionLabel[axis])+' '+value] : [];
      }).join(' · ')}</small>}
      {card.plan.output === 'deliverable' && <small>{t("成品图 ·")}{' '} {deliveryName??(card.plan.deliverySectionId?t("目标交付区已解散"):t("主画布"))} {' '}{t("· 原格式保存")}</small>}
      {onEditResults && <button onClick={onEditResults}>{t("查看编辑结果")}</button>}
      {onOpenExploration && <button onClick={onOpenExploration}>{t("打开样品盘")}</button>}
      {card.plan.refs.map((r, i) => (
        <div key={i} className="m-chat-image-ref">
          <img alt={r.title} src={`morpho-asset://thumb/${projectId}/${r.assetId}`} />
          <small>{i+1}. {r.title} · {r.purpose} · {r.assetId.slice(0,8)}
            {r.region && <> · {t("发送整图，文字指定区域")} {r.region.x},{r.region.y} · {r.region.width}×{r.region.height}</>}</small>
        </div>
      ))}
      {card.archived && <small>{t("原项目历史 ·")}{' '} {card.status === 'pending' ? t("未确认") : t("只读任务")}</small>}
      {!card.archived && card.status === 'pending' && (
        <>
          {card.approvalUnavailable ? <small>{t("确认所需的会话记录尚未完整保存。可以取消此方案。")}</small> :
            <ImageParams settings={settings} value={value} change={onParameters ?? change} />}
          {!card.approvalUnavailable&&card.plan.output==='deliverable'&&deliverySections.length>0&&
            <DeliveryDestination sections={deliverySections} value={deliverySectionId} change={setDeliverySectionId}/>}
          {!card.approvalUnavailable && !compatible && <small>{t("请选择可用且支持这些参数与参考图的图像模型。")}{' '} {onSettings && <button onClick={onSettings}>{t("配置模型")}</button>}</small>}
          <button
            disabled={busy || card.approvalUnavailable || !compatible || !Number.isInteger(value.count) || value.count < 1 || value.count > 16}
            onClick={() => void act({ type: 'approve', projectId, operationId: card.id, parameters: value,
              deliverySectionId:deliverySectionId||undefined })}
          >
            {t("生成")}
          </button>
          <button disabled={busy} onClick={() => void act({ type: 'cancel', projectId, operationId: card.id })}>
            {t("取消计划")}
          </button>
        </>
      )}
      {card.status === 'cancelled' && <small>{t("已取消")}</small>}
      {card.slots.map((slot) => (
        <SlotActions key={slot.id} projectId={projectId} card={card} slot={slot} getWorkPoint={getWorkPoint} onLocate={onLocate} onExport={onExport} />
      ))}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
