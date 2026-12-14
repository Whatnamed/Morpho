import { DeliveryVersion } from './delivery';
import { scopeLabel } from '../../../shared/documents';
import { useAppLocale, useText } from "../text";
import { documentFormats, documentMime } from '../../../shared/documents';
import { createContext, memo, useRef, useContext, useEffect, useState } from 'react';
import { NodeResizer, type Node, type NodeProps, type ResizeParams } from '@xyflow/react';
import type { CanvasNodeProjection } from '../../../shared/projects';
import { materialUrl, projectedMaterial, resolveNodeMediaUrl } from './placement';

export interface CanvasNodeData extends Record<string, unknown> {
  projectId: string;
  projection: CanvasNodeProjection;
  editing: boolean;
  saving: boolean;
  reading?: boolean;
  draft?: { title: string; text: string };
  mediaNonce: number;
  sourceHead?: string;
}

export type MorphoFlowNode = Node<CanvasNodeData>;

export interface CanvasNodeActions {
  canResize: boolean;
  canPreviewDelivery: boolean;
  onPreview: (node:Pick<CanvasNodeProjection,'objectId'|'instanceId'|'revisionId'>)=>Promise<string|undefined>;
  onThumbnail: CanvasNodeActions['onPreview'];
  onResizeStart: (projection: CanvasNodeProjection) => void;
  onResizeEnd: (projection: CanvasNodeProjection, params: ResizeParams) => void;
  onStartEdit: (projection: CanvasNodeProjection) => void;
  onChangeDraft: (instanceId: string, draft: { title: string; text: string }) => void;
  onCommitEdit: (projection: CanvasNodeProjection) => void;
  onCancelEdit: (instanceId: string) => void;
  onViewSource: (projection: CanvasNodeProjection) => void;
  onOpenDocument: (projection: CanvasNodeProjection) => void;
  onOpenExternal: (url: string) => void;
}

export const CanvasNodeActionsContext = createContext<CanvasNodeActions | null>(null);

function useNodeActions(): CanvasNodeActions {
  const ctx = useContext(CanvasNodeActionsContext);
  if (!ctx) throw new Error('CanvasNodeActionsContext missing');
  return ctx;
}

function VersionBadge({data}:{data:CanvasNodeData}) {
  const t=useText();
  const {projection:node,projectId,mediaNonce,sourceHead}=data;
  if (node.fixedRevisionId) return <span className="m-badge">{node.headRevisionId!==node.revisionId?t("固定版本 · 有新版"):t("固定版本")}</span>;
  return node.deliverySource ? <DeliveryVersion compact projectId={projectId} node={node} mediaNonce={mediaNonce} sourceHead={sourceHead}/> : null;
}

function SourceBadge({node}:{node:CanvasNodeProjection}) {
  const t=useText(), locale=useAppLocale(), actions=useNodeActions();
  const {excerpt}=node;
  if (!excerpt && !node.content.imageEdit?.extracted) return null;
  const label=excerpt ? scopeLabel(excerpt.selection,excerpt.mime,locale) : t("局部来源");
  return <button className="m-btn-sm nodrag" title={excerpt?.name} onDoubleClick={e=>e.stopPropagation()}
    onClick={e=>{e.stopPropagation();actions.onViewSource(node);}}>{label}</button>;
}

const ImageNode = memo(function ImageNode({ data, selected }: NodeProps<MorphoFlowNode>) {
  const t = useText();
  const actions = useNodeActions();
  const { projectId, projection, mediaNonce, reading } = data;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const source=projectedMaterial(projection);
  const missingFile = source?.kind==='file' && projection.primaryFile?.status === 'missing';
  const thumbUrl = missingFile ? null : materialUrl(projectId,source,'thumb',1,mediaNonce);
  const loadFailed = Boolean(thumbUrl && failedUrl === `${thumbUrl}#${mediaNonce}`);
  const displayError = missingFile
    ? `素材缺失：${projection.primaryFile?.path ?? projection.content.title}`
    : !thumbUrl
      ? '缺少有效图片引用'
      : loadFailed
        ? (projection.fixedRevisionId ? '固定历史版本不可用或已变更' : '无法加载图片缩略图')
        : null;

  return (
    <div
      className={`m-node m-node-image${selected ? ' is-selected' : ''}${displayError ? ' is-error' : ''}${reading ? ' is-ai-reading' : ''}`}
      data-testid="canvas-node"
      data-node-kind="image"
      data-instance-id={projection.instanceId}
      data-object-id={projection.objectId}
      data-revision-id={projection.revisionId}
      data-ai-reading={reading ? 'true' : undefined}
    >
      <NodeResizer
        isVisible={actions.canResize && !projection.locked && Boolean(selected)}
        keepAspectRatio
        minWidth={64}
        minHeight={64}
        onResizeStart={() => actions.onResizeStart(projection)}
        onResizeEnd={(_event, params) => actions.onResizeEnd(projection, params)}
      />
      <div className="m-image-frame">
        {displayError ? (
          <div className="m-node-missing" role="status">{displayError}</div>
        ) : (
          <img
            key={`${thumbUrl}-${mediaNonce}`}
            src={thumbUrl!}
            alt={projection.content.title || t("图片")}
            draggable={false}
            onError={() => setFailedUrl(`${thumbUrl}#${mediaNonce}`)}
          />
        )}
      </div>
      <div className="m-node-caption">
        <span className="m-node-title" title={projection.content.title}>{projection.content.title || t("图片")}</span>
        {projection.kind==='image'&&projection.attributes?.starred&&<span className="m-badge">{t("星标")}</span>}
        {projection.kind==='image'&&projection.attributes?.benchmark&&<span className="m-badge">{t("视觉基准")}</span>}
        <SourceBadge node={projection}/><VersionBadge data={data}/>
        {source?.kind==='file' && projection.primaryFile?.status === 'changed' && <span className="m-badge is-warn">{t("原文件已更新")}</span>}
        {!projection.fixedRevisionId && projection.primaryFile && projection.primaryAsset?.ownership==='snapshot' && <span className="m-badge">{t("已采用版本")}</span>}
      </div>
    </div>
  );
});

const DocumentNode = memo(function DocumentNode({ data, selected }: NodeProps<MorphoFlowNode>) {
  const t = useText();
  const actions = useNodeActions();
  const { projectId, projection, mediaNonce, reading } = data;
  const [previewFailed, setPreviewFailed] = useState(false);
  const [detected, setDetected] = useState<{key:string;pages:number}>();
  const source=projectedMaterial(projection);
  const isPdf = source?.kind==='asset' ? projection.primaryAsset?.mime==='application/pdf' : projection.primaryFile?.type==='pdf';
  const format = source?.kind==='asset' ? documentFormats.find(ext=>documentMime(ext)===projection.primaryAsset?.mime) : projection.primaryFile?.type;
  const missingFile = source?.kind==='file' && projection.primaryFile?.status === 'missing';
  const pageUrl = isPdf && !missingFile ? materialUrl(projectId,source,'page',1,mediaNonce) : null;
  const fileId=source?.kind==='file'?source.id:undefined;
  const pageKey=projectId+':'+fileId+':'+mediaNonce;
  const pages=source?.kind==='asset'?projection.primaryAsset?.pages:detected?.key===pageKey?detected.pages:undefined;

  useEffect(() => {
    setPreviewFailed(false);
  }, [pageUrl, mediaNonce]);

  useEffect(() => {
    if (!isPdf || missingFile || !fileId) return;
    let active = true;
    void window.morpho.asset({
      type: 'read',
      projectId,
      source: { kind: 'file', id: fileId },
      start: 1,
      count: 1
    }).then(res => {
      if (active && res.ok && res.value.metadata?.pages) setDetected({key:pageKey,pages:res.value.metadata.pages});
    }).catch(() => {});
    return () => { active = false; };
  }, [isPdf, missingFile, projectId, fileId, pageKey]);

  return (
    <div
      className={`m-node m-node-document${selected ? ' is-selected' : ''}${missingFile ? ' is-error' : ''}${reading ? ' is-ai-reading' : ''}`}
      data-testid="canvas-node"
      data-node-kind="document"
      data-instance-id={projection.instanceId}
      data-object-id={projection.objectId}
      data-revision-id={projection.revisionId}
      data-ai-reading={reading ? 'true' : undefined}
      onDoubleClick={(e) => { e.stopPropagation(); actions.onOpenDocument(projection); }}
    >
      <NodeResizer
        isVisible={actions.canResize && !projection.locked && Boolean(selected)}
        minWidth={190}
        minHeight={120}
        onResizeStart={() => actions.onResizeStart(projection)}
        onResizeEnd={(_event, params) => actions.onResizeEnd(projection, params)}
      />
      <div className="m-node-header">
        <span className="m-badge">{format?.toUpperCase() ?? t("文档")}</span>
        {pages !== undefined && <span className="m-meta">{pages} {' '}{t("页")}</span>}
        <VersionBadge data={data}/>
        {missingFile && <span className="m-badge is-error">{t("缺失")}</span>}
        {source?.kind==='file' && projection.primaryFile?.status === 'changed' && <span className="m-badge is-warn">{t("原文件已更新")}</span>}
        {!projection.fixedRevisionId && projection.primaryFile && projection.primaryAsset?.ownership==='snapshot' && <span className="m-badge">{t("已采用版本")}</span>}
      </div>
      <div className="m-doc-title" title={projection.content.title}>{projection.content.title}</div>
      {missingFile ? (
        <div className="m-node-missing">{t("文件缺失：")}{projection.primaryFile?.path}</div>
      ) : isPdf && pageUrl && !previewFailed ? (
        <div className="m-doc-preview">
          <img
            key={`${pageUrl}-${mediaNonce}`}
            src={pageUrl}
            alt={t("{0} 第 1 页", (projection.content.title))}
            draggable={false}
            onError={() => setPreviewFailed(true)}
          />
        </div>
      ) : (
        <div className="m-doc-sub">{isPdf ? (previewFailed ? t("PDF 预览不可用") : t("PDF 文档")) : t("文本阅读")}</div>
      )}
      <div className="m-node-footer">
        <button type="button" className="m-btn-sm nodrag" onClick={(e) => { e.stopPropagation(); actions.onOpenDocument(projection); }}>{t("查看文档")}</button>
      </div>
    </div>
  );
});

const TopicNode = memo(function TopicNode({ data, selected }: NodeProps<MorphoFlowNode>) {
  const t = useText();
  const actions = useNodeActions();
  const { projection, editing, saving, draft, reading } = data;
  const isFixed = projection.fixedRevisionId !== null;
  const title = editing ? (draft?.title ?? projection.content.title) : projection.content.title;
  const text = editing ? (draft?.text ?? projection.content.text) : projection.content.text;

  return (
    <div
      className={`m-node m-node-topic${selected ? ' is-selected' : ''}${editing ? ' is-editing' : ''}${reading ? ' is-ai-reading' : ''}`}
      data-testid="canvas-node"
      data-node-kind="topic"
      data-instance-id={projection.instanceId}
      data-object-id={projection.objectId}
      data-revision-id={projection.revisionId}
      data-ai-reading={reading ? 'true' : undefined}
      onDoubleClick={(e) => {
        if (editing || isFixed && text.length<=480) return;
        e.stopPropagation();
        actions.onStartEdit(projection);
      }}
    >
      <NodeResizer
        isVisible={actions.canResize && !projection.locked && Boolean(selected) && !editing}
        minWidth={180}
        minHeight={100}
        onResizeStart={() => actions.onResizeStart(projection)}
        onResizeEnd={(_event, params) => actions.onResizeEnd(projection, params)}
      />
      {editing && !isFixed ? (
        <div className="m-topic-editor nodrag nopan nowheel" onKeyDown={(e) => {
          if (saving) {
            if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
              e.preventDefault();
              e.stopPropagation();
            }
            return;
          }
          if (e.key === 'Escape') {
            e.stopPropagation();
            actions.onCancelEdit(projection.instanceId);
          } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            actions.onCommitEdit(projection);
          }
        }}>
          <input
            aria-label={t("主题卡标题")}
            value={title}
            disabled={saving}
            autoFocus
            onChange={(e) => actions.onChangeDraft(projection.instanceId, { title: e.target.value, text })}
          />
          <textarea
            aria-label={t("主题卡正文")}
            value={text}
            disabled={saving}
            onChange={(e) => actions.onChangeDraft(projection.instanceId, { title, text: e.target.value })}
          />
          <div className="m-topic-editor-actions">
            <button type="button" className="m-btn-sm m-btn-primary" disabled={saving} onClick={() => actions.onCommitEdit(projection)}>
              {saving ? t("保存中…") : t("保存修改")}
            </button>
            <button type="button" className="m-btn-sm" disabled={saving} onClick={() => actions.onCancelEdit(projection.instanceId)}>{t("取消")}</button>
          </div>
        </div>
      ) : (
        <>
          <div className="m-node-header">
            <span className="m-badge">{t("主题卡")}</span>
            <span className="m-meta">{isFixed ? t("历史修订") : t("当前版本")}</span>
            <VersionBadge data={data}/><SourceBadge node={projection}/>
            {isFixed && text.length>480 && <button className="m-btn-sm nodrag" onClick={event=>{
              event.stopPropagation();actions.onStartEdit(projection);
            }}>{t("阅读全文")}</button>}
          </div>
          <div className="m-topic-title">{projection.content.title || t("未命名主题卡")}</div>
          {projection.primaryAsset?.mime.startsWith('image/')&&<img className="m-topic-image" alt="" src={resolveNodeMediaUrl(data.projectId,projection,'thumb',1,data.mediaNonce)??undefined}/>}
          <div className="m-topic-body">{projection.content.text || <span className="m-muted">{isFixed ? t("固定历史版本（只读）") : t("双击编辑正文")}</span>}</div>
        </>
      )}
    </div>
  );
});

const LinkNode = memo(function LinkNode({ data, selected }: NodeProps<MorphoFlowNode>) {
  const t = useText();
  const actions = useNodeActions();
  const { projection, reading } = data;
  const url = projection.content.url ?? '';
  let host = '';
  try { host = url ? new URL(url).hostname : ''; } catch { host = ''; }

  return (
    <div
      className={`m-node m-node-link${selected ? ' is-selected' : ''}${reading ? ' is-ai-reading' : ''}`}
      data-testid="canvas-node"
      data-node-kind="link"
      data-instance-id={projection.instanceId}
      data-object-id={projection.objectId}
      data-revision-id={projection.revisionId}
      data-ai-reading={reading ? 'true' : undefined}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (url) actions.onOpenExternal(url);
      }}
    >
      <NodeResizer
        isVisible={actions.canResize && !projection.locked && Boolean(selected)}
        minWidth={200}
        minHeight={90}
        onResizeStart={() => actions.onResizeStart(projection)}
        onResizeEnd={(_event, params) => actions.onResizeEnd(projection, params)}
      />
      <div className="m-node-header">
        <span className="m-badge">{t("链接")}</span><VersionBadge data={data}/>
        {host && <span className="m-meta">{host}</span>}
      </div>
      <div className="m-link-title">{projection.content.title || host || t("链接")}</div>
      <div className="m-link-url" title={url}>{url}</div>
      <div className="m-node-footer">
        <button type="button" className="m-btn-sm nodrag" disabled={!url} onClick={(e) => { e.stopPropagation(); if (url) actions.onOpenExternal(url); }}>{t("打开链接")}</button>
      </div>
    </div>
  );
});

const DeliverableNode = memo(function DeliverableNode({ data, selected }: NodeProps<MorphoFlowNode>) {
  const t = useText();
  const actions=useNodeActions();
  const canvas=useRef<HTMLCanvasElement>(null);
  const [cover,setCover]=useState<{revisionId:string;ready:boolean}>();
  const { projection } = data;
  const {revisionId,objectId,instanceId}=projection;
  const generated=!!projection.content.htmlDelivery;
  const {onPreview, onThumbnail}=actions;
  async function draw(png:string|undefined,current:()=>boolean) {
    if (!png || !canvas.current || !current()) return;
    const image=await createImageBitmap(new Blob([Uint8Array.from(atob(png),c=>c.charCodeAt(0))],{type:'image/png'}));
    if(canvas.current && current()){
      canvas.current.width=image.width;
      canvas.current.height=image.height;
      canvas.current.getContext('2d')?.drawImage(image,0,0);
      setCover({revisionId,ready:true});
    }
    image.close();
  }
  useEffect(()=>{
    if (!generated) return;
    let live=true;
    void onThumbnail({objectId,instanceId,revisionId}).then(png=>{
      if (!live || !png) {if(live)setCover({revisionId,ready:false});return;}
      return draw(png,()=>live);
    }).catch(()=>{if(live)setCover({revisionId,ready:false});});
    return ()=>{live=false;};
  },[generated,objectId,instanceId,revisionId,onThumbnail]);
  async function preview() {
    const png=await onPreview({objectId,instanceId,revisionId});
    await draw(png,()=>canvas.current?.closest('[data-revision-id]')?.getAttribute('data-revision-id')===revisionId);
  }
  const hasCover=cover?.revisionId===revisionId && cover.ready;
  return (
    <div
      onDoubleClick={actions.canPreviewDelivery ? (event)=>{event.stopPropagation();void preview();} : undefined}
      className={`m-node m-node-deliverable${selected ? ' is-selected' : ''}`}
      data-testid="canvas-node"
      data-node-kind="deliverable"
      data-instance-id={projection.instanceId}
      data-object-id={projection.objectId}
      data-revision-id={projection.revisionId}
    >
      <NodeResizer
        isVisible={actions.canResize && !projection.locked && Boolean(selected)}
        minWidth={200}
        minHeight={120}
        onResizeStart={() => actions.onResizeStart(projection)}
        onResizeEnd={(_event, params) => actions.onResizeEnd(projection, params)}
      />
      <canvas ref={canvas} hidden={!hasCover} style={{maxWidth:'100%',maxHeight:'55%',objectFit:'contain'}}/>
      {generated && !hasCover && <div className="m-doc-sub">{cover?.revisionId===revisionId?t("封面不可用 · 可重试预览"):t("正在生成封面…")}</div>}
      {actions.canPreviewDelivery && <button className="nodrag" onDoubleClick={event=>event.stopPropagation()}
        onClick={event=>{event.stopPropagation();void preview();}}>{t("安全预览")}</button>}
      <div className="m-node-header"><span className="m-badge">{t("交付物")}</span><VersionBadge data={data}/></div>
      <div className="m-topic-title">{projection.content.title || t("交付物")}</div>
      <div className="m-doc-sub">HTML · {projection.primaryFile?.path??projection.primaryAsset?.path??t("入口缺失")}</div>
    </div>
  );
});

export const nodeTypes = {
  image: ImageNode,
  document: DocumentNode,
  topic: TopicNode,
  link: LinkNode,
  deliverable: DeliverableNode
} as const;
