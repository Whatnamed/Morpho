import { useEffect, useState } from 'react';
import type { AssetRequest, AssetResult, AssetValue, ProjectFile, Source } from '../../shared/assets';
import { toExplicitAiRef } from './canvas/placement';
import type { CanvasNodeProjection, WorkspaceContentSummary } from '../../shared/projects';
import type { ExplicitAiRef } from './canvas/placement';

interface ResourcesPanelProps {
  hiddenNodes:CanvasNodeProjection[];
  onRestore:(node:CanvasNodeProjection,locate:boolean)=>Promise<void>;
  onLocateObject:(id:string)=>void;
  open: boolean;
  projectId: string;
  files: ProjectFile[];
  imports: AssetResult[];
  contents: WorkspaceContentSummary[];
  busy: boolean;
  error: string;
  activeReaderSource: Source | null;
  onRefreshFiles: () => Promise<void>;
  onImportFiles: () => Promise<void>;
  onPlaceFile: (file: ProjectFile) => Promise<void>;
  onPlaceContent: (content: WorkspaceContentSummary) => Promise<void>;
  onCopyContent: (content: WorkspaceContentSummary) => Promise<void>;
  onAskAi: (refs: ExplicitAiRef[]) => void;
  onSaveFailure: (message: string) => void;
  onClearReader: () => void;
  onClose: () => void;
}

const kindLabel: Record<WorkspaceContentSummary['kind'], string> = {
  image: '图片',
  document: '文档',
  topic: '主题卡',
  link: '链接',
  deliverable: '交付物'
};

export function ResourcesPanel(props: ResourcesPanelProps) {
  const {
    open, projectId, files, imports, contents, busy, error, activeReaderSource,
    onRefreshFiles, onImportFiles, onPlaceFile, onPlaceContent, onCopyContent,
    onAskAi, onSaveFailure, onClearReader, onClose
  } = props;

  const [tab, setTab] = useState<'files' | 'contents' | 'hidden'>('files');
  const [source, setSource] = useState<Source | undefined>(activeReaderSource ?? undefined);
  const [result, setResult] = useState<AssetValue>();
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState('');
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  async function readAsset(request: AssetRequest) {
    setReaderBusy(true);
    setReaderError('');
    try {
      const r = await window.morpho.asset(request);
      if (!r.ok) {
        if (r.saveFailed) onSaveFailure(r.error);
        throw new Error(r.error);
      }
      setResult(r.value);
      if (request.type === 'read') setRevision(v => v + 1);
      if (r.value.source) setSource(r.value.source);
      return r.value;
    } catch (e) {
      setReaderError(String(e));
    } finally {
      setReaderBusy(false);
    }
  }

  useEffect(() => {
    if (!activeReaderSource) {setSource(undefined);setResult(undefined);return;}
    setTab('files');
    setSource(activeReaderSource);
    setPage(1);
    void readAsset({ type: 'read', projectId, source: activeReaderSource, start: 1, count: 1 });
  }, [activeReaderSource, projectId]);

  if (!open) return null;

  const mediaUrl = (variant: string) =>
    source && `morpho-asset://${source.kind === 'asset' ? variant : `${source.kind}-${variant}`}/${projectId}/${source.id}${variant === 'page' ? `/${page}` : ''}`;

  return (
    <aside className="m-side-panel m-resources-panel" aria-label="项目资料" data-testid="resources-panel">
      <div className="m-panel-header">
        <strong>项目资料</strong>
        <button type="button" className="m-btn-sm" onClick={onClose}>收起</button>
      </div>
      <div className="m-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'files'} className={tab === 'files' ? 'is-active' : ''} onClick={() => setTab('files')}>
          文件 ({files.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'contents'} className={tab === 'contents' ? 'is-active' : ''} onClick={() => setTab('contents')}>
          内容 ({contents.length})
        </button>
        <button role="tab" aria-selected={tab==='hidden'} onClick={()=>setTab('hidden')}>隐藏 ({props.hiddenNodes.length})</button>
      </div>
      {tab==='hidden'&&<ul>{props.hiddenNodes.map(n=><li key={n.instanceId}>{n.content.title}
        <button onClick={()=>void props.onRestore(n,false)}>原位恢复</button><button onClick={()=>void props.onRestore(n,true)}>恢复并定位</button>
        {n.kind!=='deliverable'&&<button onClick={()=>onAskAi([toExplicitAiRef(n)])}>问 AI</button>}</li>)}</ul>}

      {tab === 'files' && (
        <div className="m-panel-body">
          <div className="actions">
            <button type="button" className="m-btn-sm" disabled={busy} onClick={() => void onRefreshFiles()}>刷新文件</button>
            <button type="button" className="m-btn-sm m-btn-primary" disabled={busy} onClick={() => void onImportFiles()}>导入资料</button>
          </div>
          {busy && <p className="m-muted">正在处理资料…</p>}
          {error && <p role="alert">{error}</p>}
          <ul className="m-compact-list" aria-label="导入结果">
            {imports.map((r, i) => (
              <li key={i}>{r.ok ? `导入成功：${r.value.file?.path ?? r.value.asset?.path}` : `导入失败：${r.error}`}</li>
            ))}
          </ul>
          <ul className="m-resource-list" aria-label="项目文件列表" data-testid="project-files-list">
            {files.length === 0 && <li className="m-muted">暂无项目文件，可点击「导入资料」或直接拖入画布。</li>}
            {files.map(f => (
              <li
                key={f.id}
                draggable={f.status !== 'missing'}
                onDragStart={e => { e.dataTransfer.setData('application/x-morpho-file', f.id); }}
              >
                <div className="m-resource-meta">
                  <strong>{f.path}</strong> · <span>{f.status}</span> · <small>{f.bytes} bytes</small>
                </div>
                <div className="actions">
                  <button type="button" className="m-btn-sm" disabled={busy || f.status === 'missing'} onClick={() => void onPlaceFile(f)}>放上画布</button>
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={readerBusy}
                    onClick={() => {
                      const s: Source = { kind: 'file', id: f.id };
                      setSource(s);
                      setPage(1);
                      void readAsset({ type: 'read', projectId, source: s, start: 1, count: 1 });
                    }}
                  >
                    读取
                  </button>
                </div>
              </li>
            ))}
          </ul>

          {source && (
            <div className="m-reader-box" data-testid="basic-reader">
              <div className="m-panel-header">
                <strong>资料查看</strong>
                <button type="button" className="m-btn-sm" onClick={() => { setSource(undefined); setResult(undefined); onClearReader(); }}>关闭查看</button>
              </div>
              {readerError && <p role="alert">{readerError}</p>}
              <div className="actions">
                <label className="m-inline-label">页或段落 <input type="number" min="1" value={page} onChange={e => setPage(Math.max(1, Number(e.target.value) || 1))} /></label>
                <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'read', projectId, source, start: page, count: 1 })}>读取范围</button>
                <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'freeze', projectId, source })}>冻结输入</button>
                <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'persist', projectId, source, reason: 'history' }).then(v => { if (v?.asset) setSource({ kind: 'asset', id: v.asset.id }); })}>固化历史版本</button>
                <button type="button" className="m-btn-sm" disabled={readerBusy || source.kind !== 'frozen'} onClick={() => void readAsset({ type: 'release', projectId, source }).then(() => setSource(undefined))}>释放冻结</button>
              </div>
              {result?.metadata?.mime.startsWith('image/') && (
                <div className="m-reader-media">
                  <img key={`thumb-${revision}`} alt="资料缩略图" src={mediaUrl('thumb')} width={180} />
                  <img key={`original-${revision}`} alt="资料原图" src={mediaUrl('original')} style={{ maxWidth: '100%' }} />
                </div>
              )}
              {result?.metadata?.mime === 'application/pdf' && (
                <div className="m-reader-media">
                  <p>共 {result.metadata.pages} 页</p>
                  <img key={`page-${revision}`} alt="PDF 页面" src={mediaUrl('page')} style={{ maxWidth: '100%' }} />
                </div>
              )}
              {result && <pre className="m-reader-json">{JSON.stringify(result, null, 2)}</pre>}
            </div>
          )}
        </div>
      )}

      {tab === 'contents' && (
        <div className="m-panel-body">
          <ul className="m-resource-list" aria-label="项目内容列表" data-testid="workspace-contents-list">
            {contents.length === 0 && <li className="m-muted">暂无项目内容对象。</li>}
            {contents.map(item => (
              <li
                key={item.objectId}
                data-testid="workspace-object"
                data-object-id={item.objectId}
                draggable
                onDragStart={e => { e.dataTransfer.setData('application/x-morpho-object', item.objectId); }}
              >
                <div className="m-resource-meta">
                  <span className="m-badge">{kindLabel[item.kind]}</span>
                  <strong>{item.title || '未命名'}</strong> ·{' '}
                  <span className={item.placedCount === 0 ? 'm-badge is-warn' : 'm-meta'}>
                    {item.placedCount === 0 ? '已移出/未上画布' : `画布中 (${item.placedCount})`}
                  </span>
                </div>
                {item.text && <p className="m-content-snippet">{item.text}</p>}
                <div className="actions">
                  {item.placedCount>0&&<button onClick={()=>props.onLocateObject(item.objectId)}>定位摆放</button>}
                  <button type="button" className="m-btn-sm" disabled={busy} onClick={() => void onPlaceContent(item)}>
                    {item.placedCount === 0 ? '重新放上画布' : '放置独立副本'}
                  </button>
                  <button type="button" className="m-btn-sm" disabled={busy} onClick={() => void onCopyContent(item)}>独立复制</button>
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={item.kind==='deliverable'} onClick={() => onAskAi([{
                      key: `${item.objectId}:${item.headRevisionId}:object`,
                      objectId: item.objectId,
                      kind: item.kind,
                      title: item.title || '未命名',
                      revisionId: item.headRevisionId,
                      isFixedRevision: false,
                      ...(item.primaryAsset ? { assetId: item.primaryAsset.id } : {}),
                      ...(item.primaryFile ? { fileId: item.primaryFile.id } : {})
                    }])}
                  >
                    问 AI
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </aside>
  );
}
