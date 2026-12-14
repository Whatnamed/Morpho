import { ImageSources } from './ImageSources';
import { useAppLocale, useText } from "../text";
import { useEffect, useRef, useState } from 'react';
import { projectedMaterial } from './placement';
import { isPreviousRevision, type CanvasNodeProjection as Node, type ObjectDetails as Details, type WorkspaceAction, type SelectionIdentity } from '../../../shared/projects';
import type { SelectionAction } from '../../../shared/contracts';
import type { z } from 'zod';
import { scopeLabel, type DocumentExcerpt } from '../../../shared/documents';
import type { DocumentTarget } from '../document-reader';
import type { ExportItems } from '../delivery-export';
import type { EditorTarget } from '../../../shared/images';
import type { EvolutionRevision } from '../../../shared/projects';
import { DeliveryVersion } from './delivery';
export function ObjectDetails({
  projectId,
  selected,
  nodes,
  relations,
  setRelations,
  commit,
  locate,
  close,
  message, onReadDocument, onViewOriginal, onEditImage, onToggleAttribute, pendingAttributes, onExport,
  onEvolution, evolution, currentImage, onMemory, onLocatePresentation, onLocateSection, mediaNonce, sourceHead, onAskHtml, onEditHtml
}: {
  projectId: string;
  selected: Node[];
  nodes: Node[];
  relations: boolean;
  setRelations: (v: boolean) => void;
  commit: (actions: WorkspaceAction[]) => Promise<boolean>;
  locate: (id: string) => void;
  close: () => void;
  message: (s: string) => void;
  onReadDocument: (target: DocumentTarget) => void;
  onViewOriginal: (excerpt: DocumentExcerpt) => void;
  onEditImage: (target: EditorTarget, resetCrop?: boolean) => void;
  onToggleAttribute: (objectId: string, key: 'starred' | 'benchmark', value: boolean) => Promise<boolean>;
  pendingAttributes: ReadonlySet<string>;
  onExport: ExportItems;
  onAskHtml?:(target:SelectionIdentity,fixed?:boolean)=>void;
  onEditHtml?:(target:SelectionIdentity)=>void;
  onEvolution: (revisionId:string)=>void;
  evolution?: EvolutionRevision;
  currentImage?: Omit<EditorTarget,'instanceId'|'historical'>;
  onMemory?: (revisionId:string)=>void;
  onLocatePresentation?:(id:string)=>void;
  onLocateSection?:(id:string)=>void;
  mediaNonce?:number;
  sourceHead?:string;
}) {
  const t = useText();
  const locale = useAppLocale();
  const n = selected[0],
    single = !!evolution || !!currentImage || selected.length === 1;
  const identity = currentImage ? {...currentImage,instanceId:undefined} :
    evolution ? {objectId:evolution.objectId,revisionId:evolution.id,instanceId:undefined} : n;
  const [loaded, setData] = useState<Details | null>(null),
    [historical, setHistorical] = useState<string | null>(null);
  const data = loaded?.revision.id === (historical ?? identity.revisionId) ? loaded : null;
  const readOnly = !!(historical || evolution || currentImage);
  const deliveredFrom=data?.deliverySource;
  const sourcePlacement=deliveredFrom?.instanceId && nodes.find(node=>node.instanceId===deliveredFrom.instanceId &&
    node.revisionId===deliveredFrom.revisionId && node.objectId===deliveredFrom.objectId && !node.hidden);
  const current = !historical && (!!currentImage || evolution && !evolution.fixed);
  const editableImage=data?.kind==='image' && !data.fixed && data.mediaSource && !historical &&
    (!evolution || evolution.available && evolution.active) ? identity : undefined;
  const [error, setError] = useState(''),
    [readMemory, setReadMemory] = useState(false);
  const [draft, setDraft] = useState<{ field: string; value: string; original: string } | null>(null);
  useEffect(() => {
    let live = true;
    setError('');
    async function read() {
      const id = historical ?? identity.revisionId;
      let objectId = identity.objectId;
      if (historical) {
        const r = await window.morpho.project({ type: 'revision', projectId, revisionId: id });
        if (!r.ok || !r.value.revision) throw new Error('修订不可用');
        objectId = r.value.revision.objectId;
      }
      const r = await window.morpho.project({
        type: 'details',
        includeMemoryContent: readMemory,
        projectId,
        revisionId: id,
        objectId,
        instanceId: historical ? undefined : identity.instanceId,
        current: current ? true : undefined
      });
      if (!r.ok) throw new Error(r.error.message);
      if (live) setData(r.value.details ?? null);
    }
    if (single)
      void read().catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [single, projectId, identity.objectId, identity.revisionId, identity.instanceId, current, historical, readMemory]);
  const baseline = useRef<Node[]>([]);
  const objects = [...new Map(selected.map((item) => [item.objectId, item])).values()];
  function field(key: 'route' | 'role' | 'cmf' | 'round', label: string) {
    const original = objects.every((item) => item.attributes?.[key] === n.attributes?.[key]) ? n.attributes?.[key] ?? '' : '';
    return (
      <label key={key}>
        {t(label)}
        <input
          maxLength={200}
          value={draft?.field === key ? draft.value : original}
          onFocus={() => {
            baseline.current = objects;
            setDraft({ field: key, value: original, original });
          }}
          onChange={(e) => setDraft({ field: key, value: e.target.value, original: draft?.original ?? original })}
          onBlur={(e) => {
            const value = e.target.value;
            setDraft(null);
            if (value === draft?.original) return;
            const actions = baseline.current
              .filter((i) => (i.attributes?.[key] ?? '') !== value)
              .map((i) => ({
                type: 'attributes' as const,
                objectId: i.objectId,
                expectedRowVersion: i.objectRowVersion,
                attributes: { [key]: value.trim() || null }
              }));
            if (actions.length) void commit(actions);
          }}
        />
      </label>
    );
  }
  function host(action: z.infer<typeof SelectionAction>['action']) {
    void window.morpho
      .selectionAction({ projectId, action, objectId: n.objectId, revisionId: n.revisionId, instanceId: n.instanceId })
      .catch((e) => message(String(e)));
  }
  const htmlIdentity=data?.kind==='deliverable' ? {projectId,objectId:data.revision.objectId,revisionId:data.revision.id,
    instanceId:historical?undefined:identity.instanceId} : undefined;
  function related(r: Details['upstream'][number], downstream: boolean) {
    const sameRevision=nodes.filter(i=>!i.hidden && i.revisionId===r.revisionId);
    const media=!downstream && (data?.revision.inputs.find(i=>i.revisionId===r.revisionId && i.purpose===r.purpose)?.media ??
      data?.generation?.references?.filter(i=>i.revisionId===r.revisionId && i.purpose===r.purpose));
    const placements=media && media.length ? sameRevision.filter(i=>{
      const source=projectedMaterial(i);
      return source?.kind==='asset' && media.some(m=>m.assetId===source.id);
    }) : sameRevision;
    const exact=placements.length===1 ? placements[0] : undefined;
    const label = isPreviousRevision(r) ? t(downstream ? '后续修订' : '修改前修订') : r.purpose;
    return (
      <li key={r.revisionId + r.purpose}>
        {r.title} · {label}{' '}
        {exact ? (
          <><button onClick={() => locate(exact.instanceId)}>{t("定位")}</button>
            {!downstream && exact.content.imageEdit?.notes.length ? <button onClick={()=>setHistorical(r.revisionId)}>{t("原图批注")}</button> : null}</>
        ) : (
          <button onClick={() => setHistorical(r.revisionId)}>
            {sameRevision.length ? t("来源修订") : nodes.some((i) => i.revisionId === r.revisionId) ? t("已隐藏") : t("未摆放此版本")} {' '}{t("· 历史详情")}
          </button>
        )}
      </li>
    );
  }
  return (
    <aside className="m-object-details" data-focus-panel tabIndex={-1} aria-label={t("对象详情")}>
      <header>
        <strong>{single ? t("对象详情") : t("批量属性 · {0} 项", (objects.length))}</strong>
        <button onClick={close}>{t("关闭")}</button>
      </header>
      {error && <p role="alert">{error}</p>}
      {!readOnly&&single&&!n.fixedRevisionId&&n.deliverySource&&<DeliveryVersion projectId={projectId} node={n} mediaNonce={mediaNonce} sourceHead={sourceHead} message={message}/>}
      {single&&<button onClick={()=>onEvolution(historical ?? identity.revisionId)}>{t("在演进视图查看完整脉络 ↗")}</button>}
      {single && (editableImage || !readOnly && n.kind==='image' && n.fixedRevisionId) && <>
        <button onClick={() => onEditImage(identity)}>{t("编辑图像与批注")}</button>
        {editableImage && data?.revision.content.imageEdit?.transform.crop &&
          <button onClick={() => onEditImage(editableImage,true)}>{t("重置裁剪")}</button>}
      </>}
      {data && <ImageSources key={data.revision.id} projectId={projectId} data={data}/>}
      {data?.revision.excerpt&&<p>{data.revision.excerpt.name} · {scopeLabel(data.revision.excerpt.selection,data.revision.excerpt.mime,locale)}
        {' '}<button onClick={()=>onViewOriginal(data.revision.excerpt!)}>{t("查看原文")}</button></p>}
      {data?.kind==='document'&&data.mediaSource&&<button onClick={()=>onReadDocument({
        source:data.mediaSource!,name:data.revision.content.title,readOnly:evolution?!evolution.active:undefined,
        historicalObjectId:evolution?.active&&data.fixed?data.revision.objectId:undefined,
        identity:{revisionId:data.revision.id,instanceId:historical?undefined:identity.instanceId,
          fileId:evolution ? (data.mediaSource?.kind==='file'?data.mediaSource.id:undefined) : data.revision.files[0]?.fileId}})}>{t("阅读此版本")}</button>}
      {htmlIdentity && <div className="actions">
        {(['preview','browser'] as const).map(action=><button key={action}
          onClick={()=>void window.morpho.selectionAction({...htmlIdentity,action}).catch(e=>message(String(e)))}>
          {action==='preview'?t("安全预览"):t("浏览器打开")}</button>)}
        {onAskHtml&&evolution?.active!==false&&<button onClick={()=>onAskHtml(htmlIdentity,data?.fixed)}>{t("问 AI")}</button>}
        {onEditHtml&&!data?.fixed&&<button onClick={()=>onEditHtml(htmlIdentity)}>{t("修改文字")}</button>}
      </div>}
      {readOnly ? (
        <>
          {historical&&<button onClick={() => setHistorical(null)}>{t("返回所选对象")}</button>}
          <h3>{data?.revision.content.title}</h3>
          <p>{data?.fixed?t("固定修订"):t("当前修订")} {historical ?? identity.revisionId}</p>
          {data && <button onClick={() => onExport([{ kind: 'object', objectId: data.revision.objectId,
            revisionId: data.revision.id, ...(current&&!data.fixed?{current:true}:{}) }], data.kind === 'deliverable')}>{t("导出此版本")}</button>}
          <p>{data?.revision.content.text}</p>
        </>
      ) : (
        <>
          {single && (
            <>
              <button onClick={() => setRelations(false)}>{t("概览")}</button>
              <button onClick={() => setRelations(true)}>{t("来源与关联")}</button>
            </>
          )}
          {(!relations || !single) && (
            <>
              {single && (
                <>
                  <label>
                    {t("显示名称")}
                    <input
                      value={draft?.field === 'title' ? draft.value : n.content.title}
                      readOnly={!!n.fixedRevisionId}
                      maxLength={1000}
                      onFocus={() => {
                        baseline.current = [n];
                        setDraft({ field: 'title', value: n.content.title, original: n.content.title });
                      }}
                      onChange={(e) => setDraft({ field: 'title', value: e.target.value, original: draft?.original ?? n.content.title })}
                      onBlur={(e) => {
                        const original = baseline.current[0];
                        setDraft(null);
                        if (!n.fixedRevisionId && original && e.target.value !== original.content.title)
                          void commit([
                            {
                              type: 'editText',
                              objectId: original.objectId,
                              expectedRowVersion: original.objectRowVersion,
                              revisionId: crypto.randomUUID(),
                              title: e.target.value
                            }
                          ]);
                      }}
                    />
                  </label>
                  <p>
                    {n.kind} · {n.fixedRevisionId ? t("固定修订") : t("当前修订")} {n.revisionId}
                  </p>
                  <p>
                    {n.content.text.slice(0, 400)} {n.content.url}
                  </p>
                  <p>
                    {data?.mediaSource?.kind==='file' ? n.primaryFile?.path : n.primaryAsset?.path} {data?.mediaSource?.kind==='file' && n.primaryFile?.status}{' '}
                    {data?.bytes != null && `${data.bytes} bytes`}{' '}
                    {n.primaryAsset?.width && `${n.primaryAsset.width} × ${n.primaryAsset.height}`}{' '}
                    {n.primaryAsset?.pages && t("{0} 页", (n.primaryAsset.pages))}
                  </p>
                  {n.kind === 'image' && (
                    <>
                      <label>
                        <input
                          type="checkbox"
                          checked={!!n.attributes?.starred}
                          disabled={pendingAttributes.has(n.objectId)}
                          onChange={(e) => void onToggleAttribute(n.objectId, 'starred', e.target.checked)}
                        />
                        {t("星标")}
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={!!n.attributes?.benchmark}
                          disabled={pendingAttributes.has(n.objectId)}
                          onChange={(e) => void onToggleAttribute(n.objectId, 'benchmark', e.target.checked)}
                        />
                        {t("视觉基准")}
                      </label>
                      <button onClick={() => host('cover')}>{t("设为项目封面")}</button>
                    </>
                  )}
                  {(n.primaryAsset || n.primaryFile) && (
                    <>
                      <button onClick={() => host('folder')}>{t("打开所在目录")}</button>
                      {n.kind !== 'deliverable' && <button onClick={() => host('open')}>{n.primaryAsset?.ownership==='snapshot'||n.fixedRevisionId?t("打开所用版本"):t("打开原文件")}</button>}
                    </>
                  )}
                </>
              )}
              {field('route', '路线')}
              {single && (
                <>
                  {field('role', '视角 / 角色')}
                  {field('cmf', 'CMF')}
                  {field('round', '设计轮次')}
                </>
              )}
            </>
          )}
        </>
      )}
      {(readOnly || !relations) && data?.generation && (
        <>
          <p>{t("生成记录 · 修订")}{' '} {data.provenanceRevisionId}</p>
          <p>
            {data.generation.model} · {data.generation.ratio} · {data.generation.resolution}{' '}
            {data.generation.authorizedAt != null && new Date(data.generation.authorizedAt).toLocaleString(locale)}
          </p>
          <details>
            <summary>{t("完整 Prompt")}</summary>
            <textarea readOnly value={data.generation.prompt} />
            <button onClick={() => void navigator.clipboard.writeText(data.generation!.prompt).catch((e) => message(String(e)))}>
              {t("复制 Prompt")}
            </button>
          </details>
        </>
      )}
      {(readOnly || relations) && data && (
        <>
          {deliveredFrom && <p>{t("选用来源 ·")}{' '} {deliveredFrom.title || t("未命名")} · {deliveredFrom.revisionId.slice(0,8)}
            {deliveredFrom.sha256&&<> · SHA-256 {deliveredFrom.sha256.slice(0,12)}</>}
            {' '}<button onClick={()=>setHistorical(deliveredFrom.revisionId)}>{t("来源修订")}</button>
            {sourcePlacement ? <button onClick={()=>locate(sourcePlacement.instanceId)}>{t("定位来源摆放")}</button> :
              deliveredFrom.instanceId&&<small> {' '}{t("· 此版本的来源摆放不可定位")}</small>}
          </p>}
          {!!data.deliveryUses?.length && <ul>{data.deliveryUses.map(use=><li key={use.instanceId}>
            {t("交付区 ·")}{' '} {use.title}{use.hidden?t(" · 成员已隐藏"):''}{' '}
            {onLocateSection&&<button onClick={()=>onLocateSection(use.sectionId)}>{t("定位交付区")}</button>}
            {!use.hidden&&<button onClick={()=>locate(use.instanceId)}>{t("定位选用素材")}</button>}
          </li>)}</ul>}
          {!!data.presentationUses?.length && <ul>{data.presentationUses.map(use=><li key={use.stepId}>
            {t("演示步骤")}{' '} {use.number} · {use.title}{' '}
            {use.available&&onLocatePresentation ? <button onClick={()=>onLocatePresentation(use.stepId)}>{t("定位演示步骤")}</button> :
              !use.available?t("不可定位"):null}
          </li>)}</ul>}
          <p>{t("上游来源")}</p>
          {data.upstream.length ? <ul>{data.upstream.map(ref => related(ref, false))}</ul> : t("无已登记来源")}
          <p>{t("衍生使用")}</p>
          {data.downstream.length ? <ul>{data.downstream.map(ref => related(ref, true))}</ul> : t("无已登记衍生")}
          <p>{t("此修订的摆放")}</p>
          {nodes
            .filter((i) => i.revisionId === data.revision.id &&
              (!currentImage && !evolution?.fixedMedia || historical || !!i.fixedRevisionId===data.fixed))
            .map((i) => (
              <button key={i.instanceId} disabled={i.hidden} onClick={() => locate(i.instanceId)}>
                {i.hidden ? t("已隐藏") : evolution ? (i.fixedRevisionId?t("定位固定摆放"):t("定位当前摆放")) : t("定位摆放")}
              </button>
            ))}
          {!readOnly && n.stackId && (
            <p>
              {t("同叠卡 ·")}{' '}
              {nodes
                .filter((i) => i.stackId === n.stackId && i.instanceId !== n.instanceId)
                .map(i=><button key={i.instanceId} disabled={i.hidden}
                  onClick={()=>locate(i.instanceId)}>{i.content.title||t("未命名")}{i.hidden && " · "+t("已隐藏")}</button>)}
            </p>
          )}
          {data.memoryRef && (
            <details
              onToggle={(e) => {
                if (e.currentTarget.open) setReadMemory(true);
              }}
            >
              <summary>
                {t("历史记忆 v")}{data.memoryRef.memoryVersion} · {data.memoryRef.coverage} ·{' '}
                {data.memoryRef.deliveredChars}/{data.memoryRef.totalChars} {' '}{t("字符")}
              </summary>
              <p>{t("记忆来源修订")}{' '} {data.memorySourceRevisionId ?? data.provenanceRevisionId}</p>
              {onMemory&&data.memoryRef.memoryRevisionId&&<button onClick={()=>onMemory(data.memoryRef!.memoryRevisionId!)}>{t("打开记忆版本")}</button>}
              <pre>{data.memoryContent}</pre>
            </details>
          )}
        </>
      )}
    </aside>
  );
}
