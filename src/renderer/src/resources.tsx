import { useEffect, useMemo, useState } from 'react';
import type {
  AdoptPreview,
  AssetRequest,
  AssetResult,
  AssetValue,
  FileEntryRef,
  ProjectFile,
  ProtectionBlocker,
  Source,
  TrashItem
} from '../../shared/assets';
import type {
  CanvasNodeProjection,
  ObjectOrigin,
  WorkspaceContentSummary
} from '../../shared/projects';
import { toExplicitAiRef, type ExplicitAiRef } from './canvas/placement';
import {
  AdoptDialog,
  BlockerSummary,
  MoveDialog,
  NamePromptDialog,
  PurgeConfirmDialog,
  RelinkDialog,
  ResourceContentDetailBox,
  RestoreConflictDialog
} from './resources-dialogs';

interface ResourcesPanelProps {
  open: boolean;
  projectId: string;
  files: ProjectFile[];
  directories: string[];
  fileWarnings: string[];
  watchNotice?: string;
  externalNotice?: string;
  onDismissExternalNotice: () => void;
  imports: AssetResult[];
  contents: WorkspaceContentSummary[];
  hiddenNodes: CanvasNodeProjection[];
  trashItems: TrashItem[];
  busy: boolean;
  error: string;
  mediaNonce: number;
  activeReaderSource: Source | null;
  onRefreshFiles: () => Promise<void>;
  onRefreshTrash: () => Promise<void>;
  onImportFiles: () => Promise<void>;
  onPlaceFiles: (files: ProjectFile[], anchor?: { x: number; y: number }, folderLabel?: string) => Promise<void>;
  onPlaceFolder: (dirPath: string, anchor?: { x: number; y: number }) => Promise<void>;
  onPlaceContents: (items: WorkspaceContentSummary[], anchor?: { x: number; y: number }) => Promise<void>;
  onCopyContent: (content: WorkspaceContentSummary) => Promise<void>;
  onRenameContent: (content: WorkspaceContentSummary, newTitle: string) => Promise<boolean>;
  onPreviewDeliverable: (content: WorkspaceContentSummary) => void;
  onOpenExternal: (url: string) => void;
  onLocateObject: (id: string) => void;
  onRestoreHidden: (node: CanvasNodeProjection, locate: boolean) => Promise<void>;
  onRestoreHiddenBatch: (nodes: CanvasNodeProjection[]) => Promise<void>;
  onAskAi: (refs: ExplicitAiRef[]) => void;
  onAskAiFiles: (files: ProjectFile[]) => void;
  onFilesUpdated: (files: ProjectFile[], directories?: string[]) => void;
  onTrashUpdated: (items: TrashItem[]) => void;
  onMessage: (message: string) => void;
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

const originLabel: Record<ObjectOrigin, string> = {
  imported: '导入',
  ai: 'AI 生成',
  manual: '手动创建',
  unknown: '来源未知'
};

const reservedTopDirs = new Set(['sources', 'generated', 'deliverables']);
const readableFileTypes = new Set(['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'gif', 'avif', 'pdf', 'md']);
const placeableFileTypes = new Set([...readableFileTypes, 'html', 'htm']);

function contentThumbUrl(projectId: string, item: WorkspaceContentSummary, mediaNonce: number): string | null {
  if (item.kind !== 'image') return null;
  if (item.primaryAsset && item.primaryAsset.ownership === 'morpho_output') {
    return `morpho-asset://thumb/${projectId}/${item.primaryAsset.id}#${mediaNonce}`;
  }
  if (item.primaryFile && item.primaryFile.status !== 'missing') {
    return `morpho-asset://file-thumb/${projectId}/${item.primaryFile.id}#${mediaNonce}`;
  }
  if (item.primaryAsset) {
    return `morpho-asset://thumb/${projectId}/${item.primaryAsset.id}#${mediaNonce}`;
  }
  return null;
}

function contentToAiRef(item: WorkspaceContentSummary): ExplicitAiRef {
  return {
    key: `${item.objectId}:${item.headRevisionId}:object`,
    objectId: item.objectId,
    kind: item.kind,
    title: item.title || '未命名',
    revisionId: item.headRevisionId,
    isFixedRevision: false,
    ...(item.primaryAsset ? { assetId: item.primaryAsset.id } : {}),
    ...(item.primaryFile ? { fileId: item.primaryFile.id } : {})
  };
}

export function ResourcesPanel(props: ResourcesPanelProps) {
  const {
    open, projectId, files, directories, fileWarnings, watchNotice, externalNotice, onDismissExternalNotice,
    imports, contents, hiddenNodes, trashItems, busy, error, mediaNonce, activeReaderSource,
    onRefreshFiles, onRefreshTrash, onImportFiles, onPlaceFiles, onPlaceFolder, onPlaceContents,
    onCopyContent, onRenameContent, onPreviewDeliverable, onOpenExternal, onLocateObject,
    onRestoreHidden, onRestoreHiddenBatch, onAskAi, onAskAiFiles, onFilesUpdated, onTrashUpdated,
    onMessage, onSaveFailure, onClearReader, onClose
  } = props;

  // Default to Content tab per canonical PM-12 spec.
  const [tab, setTab] = useState<'contents' | 'files' | 'hidden' | 'trash'>('contents');

  // Content tab state
  const [contentQuery, setContentQuery] = useState('');
  const [contentType, setContentType] = useState<'all' | WorkspaceContentSummary['kind']>('all');
  const [contentOrigin, setContentOrigin] = useState<'all' | ObjectOrigin>('all');
  const [contentPlacement, setContentPlacement] = useState<'all' | 'placed' | 'never_placed' | 'removed'>('all');
  const [contentSort, setContentSort] = useState<'time-desc' | 'time-asc' | 'name-asc' | 'name-desc'>('time-desc');
  const [contentView, setContentView] = useState<'list' | 'grid'>('list');
  const [selectedContentIds, setSelectedContentIds] = useState<string[]>([]);
  const [detailContentId, setDetailContentId] = useState<string | null>(null);
  const [renamingContent, setRenamingContent] = useState<WorkspaceContentSummary | null>(null);

  // Files tab state
  const [fileQuery, setFileQuery] = useState('');
  const [fileSort, setFileSort] = useState<'path-asc' | 'mtime-desc' | 'size-desc'>('path-asc');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [selectedFileKeys, setSelectedFileKeys] = useState<string[]>([]);

  // Hidden tab state
  const [hiddenQuery, setHiddenQuery] = useState('');
  const [hiddenKind, setHiddenKind] = useState<'all' | CanvasNodeProjection['kind']>('all');
  const [selectedHiddenIds, setSelectedHiddenIds] = useState<string[]>([]);

  // Reader state
  const [source, setSource] = useState<Source | undefined>(activeReaderSource ?? undefined);
  const [result, setResult] = useState<AssetValue>();
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState('');
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  // Operation dialogs & feedback state
  const [opBusy, setOpBusy] = useState(false);
  const [opFeedback, setOpFeedback] = useState('');
  const [opBlockers, setOpBlockers] = useState<ProtectionBlocker[]>([]);
  const [dialogError, setDialogError] = useState('');
  const [createFolderParent, setCreateFolderParent] = useState<string | null>(null);
  const [renamingEntry, setRenamingEntry] = useState<{ kind: 'file' | 'directory'; fileId?: string; dirPath?: string; currentName: string } | null>(null);
  const [movingItems, setMovingItems] = useState<FileEntryRef[] | null>(null);
  const [adoptDialog, setAdoptDialog] = useState<{ preview: AdoptPreview; initialObjectId?: string } | null>(null);
  const [relinkFile, setRelinkFile] = useState<ProjectFile | null>(null);
  const [restoreConflict, setRestoreConflict] = useState<{ item: TrashItem; suggestedPath: string } | null>(null);
  const [purgeConfirm, setPurgeConfirm] = useState<{ title: string; description: string; trashIds?: string[]; emptyAll?: boolean } | null>(null);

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
      return undefined;
    } finally {
      setReaderBusy(false);
    }
  }

  useEffect(() => {
    if (!activeReaderSource) {
      setSource(undefined);
      setResult(undefined);
      return;
    }
    setTab('files');
    setSource(activeReaderSource);
    setPage(1);
    void readAsset({ type: 'read', projectId, source: activeReaderSource, start: 1, count: 1 });
  }, [activeReaderSource, projectId]);

  // Prune stale selections when underlying lists update.
  useEffect(() => {
    const valid = new Set(contents.map(c => c.objectId));
    setSelectedContentIds(prev => prev.filter(id => valid.has(id)));
    if (detailContentId && !valid.has(detailContentId)) setDetailContentId(null);
  }, [contents, detailContentId]);

  useEffect(() => {
    const valid = new Set(hiddenNodes.map(n => n.instanceId));
    setSelectedHiddenIds(prev => prev.filter(id => valid.has(id)));
  }, [hiddenNodes]);

  useEffect(() => {
    const validFiles = new Set(files.map(f => `f:${f.id}`));
    const validDirs = new Set(directories.map(d => `d:${d}`));
    setSelectedFileKeys(prev => prev.filter(k => validFiles.has(k) || validDirs.has(k)));
  }, [files, directories]);

  const hiddenOnlyCount = useMemo(
    () => contents.filter(c => c.placementStatus === 'hidden_only').length,
    [contents]
  );

  const visibleContents = useMemo(() => {
    const q = contentQuery.trim().toLowerCase();
    const list = contents.filter(c => {
      // Hidden-only content is recovered primarily from the Hidden panel, never misclassified as unplaced/removed.
      if (c.placementStatus === 'hidden_only') return false;
      if (contentType !== 'all' && c.kind !== contentType) return false;
      if (contentOrigin !== 'all' && (c.sourceKind ?? 'unknown') !== contentOrigin) return false;
      if (contentPlacement !== 'all' && c.placementStatus !== contentPlacement) return false;
      if (q) {
        const hay = `${c.title}\n${c.text}\n${c.url ?? ''}\n${c.primaryFile?.path ?? ''}\n${c.primaryAsset?.path ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    list.sort((a, b) => {
      if (contentSort === 'name-asc') return (a.title || '').localeCompare(b.title || '', 'zh-CN');
      if (contentSort === 'name-desc') return (b.title || '').localeCompare(a.title || '', 'zh-CN');
      const ta = a.updatedAt ?? a.orderSeq ?? 0;
      const tb = b.updatedAt ?? b.orderSeq ?? 0;
      return contentSort === 'time-asc' ? ta - tb : tb - ta;
    });
    return list;
  }, [contents, contentQuery, contentType, contentOrigin, contentPlacement, contentSort]);

  const hasActiveContentFilters = Boolean(
    contentQuery.trim() || contentType !== 'all' || contentOrigin !== 'all' || contentPlacement !== 'all'
  );

  const sortedFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    const list = files.filter(f => !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q));
    list.sort((a, b) => {
      if (fileSort === 'mtime-desc') return b.mtime - a.mtime || a.path.localeCompare(b.path);
      if (fileSort === 'size-desc') return b.bytes - a.bytes || a.path.localeCompare(b.path);
      return a.path.localeCompare(b.path);
    });
    return list;
  }, [files, fileQuery, fileSort]);

  const filteredHidden = useMemo(() => {
    const q = hiddenQuery.trim().toLowerCase();
    return hiddenNodes.filter(n => {
      if (hiddenKind !== 'all' && n.kind !== hiddenKind) return false;
      if (q && !n.content.title.toLowerCase().includes(q) && !n.content.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [hiddenNodes, hiddenQuery, hiddenKind]);

  // Build hierarchical tree nodes when not searching files.
  const treeRows = useMemo(() => {
    if (fileQuery.trim()) return null;
    const dirChildren = new Map<string, string[]>();
    const fileChildren = new Map<string, ProjectFile[]>();
    const allDirs = new Set<string>(directories);
    for (const f of sortedFiles) {
      const idx = f.path.lastIndexOf('/');
      const parent = idx >= 0 ? f.path.slice(0, idx) : '';
      if (parent) {
        const parts = parent.split('/');
        for (let i = 1; i <= parts.length; i++) allDirs.add(parts.slice(0, i).join('/'));
      }
      const list = fileChildren.get(parent) ?? [];
      list.push(f);
      fileChildren.set(parent, list);
    }
    for (const dir of [...allDirs].sort((a, b) => a.localeCompare(b))) {
      const idx = dir.lastIndexOf('/');
      const parent = idx >= 0 ? dir.slice(0, idx) : '';
      const list = dirChildren.get(parent) ?? [];
      list.push(dir);
      dirChildren.set(parent, list);
    }
    const rows: Array<{ kind: 'dir'; dirPath: string; name: string; depth: number; empty: boolean } | { kind: 'file'; file: ProjectFile; depth: number }> = [];
    const visit = (parent: string, depth: number) => {
      for (const dir of dirChildren.get(parent) ?? []) {
        const hasSub = (dirChildren.get(dir)?.length ?? 0) > 0 || (fileChildren.get(dir)?.length ?? 0) > 0;
        rows.push({ kind: 'dir', dirPath: dir, name: dir.includes('/') ? dir.slice(dir.lastIndexOf('/') + 1) : dir, depth, empty: !hasSub });
        if (!collapsedDirs.has(dir)) visit(dir, depth + 1);
      }
      for (const file of fileChildren.get(parent) ?? []) {
        rows.push({ kind: 'file', file, depth });
      }
    };
    visit('', 0);
    return rows;
  }, [directories, sortedFiles, fileQuery, collapsedDirs]);

  if (!open) return null;

  const isBusy = busy || opBusy;
  const mediaUrl = (variant: string) =>
    source && `morpho-asset://${source.kind === 'asset' ? variant : `${source.kind}-${variant}`}/${projectId}/${source.id}${variant === 'page' ? `/${page}` : ''}`;

  const selectedEntryRefs = (): FileEntryRef[] =>
    selectedFileKeys.map(k => (k.startsWith('d:') ? { kind: 'directory' as const, dirPath: k.slice(2) } : { kind: 'file' as const, fileId: k.slice(2) }));

  async function runAssetOp(request: AssetRequest, onSuccess?: (val: AssetValue) => void) {
    setOpBusy(true);
    setOpFeedback('');
    setOpBlockers([]);
    setDialogError('');
    try {
      const res = await window.morpho.asset(request);
      if (!res.ok) {
        if (res.saveFailed) onSaveFailure(res.error);
        if (res.blockers?.length) setOpBlockers(res.blockers);
        setDialogError(res.error);
        setOpFeedback(res.error);
        return null;
      }
      if (res.value.files) onFilesUpdated(res.value.files, res.value.directories);
      if (res.value.trashItems) onTrashUpdated(res.value.trashItems);
      onSuccess?.(res.value);
      return res.value;
    } catch (e) {
      const msg = String(e);
      setDialogError(msg);
      setOpFeedback(msg);
      return null;
    } finally {
      setOpBusy(false);
    }
  }

  async function openAdopt(fileId: string, initialObjectId?: string) {
    const val = await runAssetOp({ type: 'inspectAdopt', projectId, fileId });
    if (val?.adopt) {
      setDialogError('');
      setAdoptDialog({ preview: val.adopt, initialObjectId });
    }
  }

  async function handleFileHostAction(action: 'open' | 'folder' | 'copyPath', kind: 'file' | 'directory', fileId?: string, dirPath?: string) {
    try {
      await window.morpho.fileAction({ projectId, action, kind, ...(fileId ? { fileId } : {}), ...(dirPath !== undefined ? { dirPath } : {}) });
      if (action === 'copyPath') onMessage('已复制本地路径到剪贴板');
    } catch (e) {
      onMessage(String(e));
    }
  }

  async function handleTrashFiles(items: FileEntryRef[]) {
    if (!items.length) return;
    await runAssetOp({ type: 'trashFiles', projectId, items }, (val) => {
      const outcomes = val.outcomes ?? [];
      const okCount = outcomes.filter(o => o.ok).length;
      const failed = outcomes.filter(o => !o.ok);
      const blockers = failed.flatMap(f => f.blockers ?? []);
      if (blockers.length) setOpBlockers(blockers);
      if (failed.length) {
        setOpFeedback(`已移入回收站 ${okCount} 项；未移入 ${failed.length} 项：${failed.map(f => `${f.fromPath}（${f.error}）`).join('；')}`);
      } else if (okCount) {
        setOpFeedback(`已将 ${okCount} 项移入项目回收站`);
      }
      setSelectedFileKeys([]);
    });
  }

  async function handleTrashObjects(items: WorkspaceContentSummary[]) {
    if (!items.length) return;
    await runAssetOp(
      { type: 'trashObjects', projectId, items: items.map(i => ({ objectId: i.objectId, expectedRowVersion: i.rowVersion })) },
      (val) => {
        const outcomes = val.outcomes ?? [];
        const okCount = outcomes.filter(o => o.ok).length;
        const failed = outcomes.filter(o => !o.ok);
        const blockers = failed.flatMap(f => f.blockers ?? []);
        if (blockers.length) setOpBlockers(blockers);
        if (failed.length) {
          setOpFeedback(`已移入回收站 ${okCount} 项；未移入 ${failed.length} 项：${failed.map(f => f.error).join('；')}`);
        } else if (okCount) {
          setOpFeedback(`已将 ${okCount} 项内容移入项目回收站`);
        }
        setSelectedContentIds([]);
      }
    );
  }

  async function handleRestoreTrashItem(item: TrashItem, targetRelPath?: string) {
    const val = await runAssetOp({ type: 'restoreTrash', projectId, trashId: item.id, ...(targetRelPath ? { targetRelPath } : {}) });
    if (!val?.restore) return;
    if (val.restore.conflict && val.restore.suggestedPath) {
      setRestoreConflict({ item, suggestedPath: val.restore.suggestedPath });
      setDialogError(val.restore.warnings?.[0] ?? '目标路径已存在同名内容');
      return;
    }
    setRestoreConflict(null);
    const warn = val.restore.warnings?.length ? `（${val.restore.warnings.join('；')}）` : '';
    setOpFeedback(`已还原「${item.name}」${val.restore.restoredPath ? `到 ${val.restore.restoredPath}` : ''}${warn}`);
  }

  async function executePurge() {
    if (!purgeConfirm) return;
    const req: AssetRequest = purgeConfirm.emptyAll
      ? { type: 'purgeTrash', projectId, emptyAll: true }
      : { type: 'purgeTrash', projectId, trashIds: purgeConfirm.trashIds };
    setPurgeConfirm(null);
    await runAssetOp(req, (val) => {
      const outcomes = val.purgeOutcomes ?? [];
      const purged = outcomes.filter(o => o.outcome === 'purged');
      const prot = outcomes.filter(o => o.outcome === 'protected');
      const failed = outcomes.filter(o => o.outcome === 'failed');
      const blockers = prot.flatMap(p => p.blockers ?? []);
      if (blockers.length) setOpBlockers(blockers);
      const parts: string[] = [];
      if (purged.length) parts.push(`已永久清理 ${purged.length} 项`);
      if (prot.length) parts.push(`受引用保护保留 ${prot.length} 项（${prot.map(p => `${p.name}：${p.error}`).join('；')}）`);
      if (failed.length) parts.push(`清理失败 ${failed.length} 项（${failed.map(f => `${f.name}：${f.error}`).join('；')}）`);
      setOpFeedback(parts.join('；') || '没有可清理的条目');
    });
  }

  const detailContent = detailContentId ? contents.find(c => c.objectId === detailContentId) ?? null : null;

  const renderFileRow = (f: ProjectFile, depth: number) => {
    const key = `f:${f.id}`;
    const checked = selectedFileKeys.includes(key);
    const canRead = f.status !== 'missing' && readableFileTypes.has(f.type);
    const canPlace = f.status !== 'missing' && placeableFileTypes.has(f.type);
    return (
      <li
        key={f.id}
        data-testid="resource-file-item"
        data-file-id={f.id}
        data-file-path={f.path}
        style={{ marginLeft: depth * 12 }}
        draggable={canPlace}
        onDragStart={(e) => {
          const picked = checked
            ? selectedFileKeys.filter(k => k.startsWith('f:')).map(k => k.slice(2))
            : [f.id];
          if (picked.length > 1) e.dataTransfer.setData('application/x-morpho-files', JSON.stringify(picked));
          else e.dataTransfer.setData('application/x-morpho-file', f.id);
        }}
      >
        <div className="m-resource-meta">
          <input
            type="checkbox"
            aria-label={`选择文件 ${f.path}`}
            checked={checked}
            onChange={(e) =>
              setSelectedFileKeys(prev => (e.target.checked ? [...prev, key] : prev.filter(k => k !== key)))
            }
          />
          <strong>{f.path}</strong><span> · </span>
          {f.status === 'changed' && <span className="m-badge is-warn">已更新</span>}
          {f.status === 'missing' && <span className="m-badge is-error">缺失</span>}
          <small>{f.bytes} bytes</small>
        </div>
        <div className="actions">
          {canPlace && (
            <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onPlaceFiles([f])}>
              放上画布
            </button>
          )}
          {canRead && (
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
          )}
          {canRead && (
            <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => onAskAiFiles([f])}>
              问 AI
            </button>
          )}
          {f.status === 'changed' && (
            <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void openAdopt(f.id)}>
              采用新版
            </button>
          )}
          {f.status === 'missing' && (
            <button
              type="button"
              className="m-btn-sm m-btn-primary"
              disabled={isBusy}
              onClick={() => { setDialogError(''); setRelinkFile(f); }}
            >
              重新关联
            </button>
          )}
          {f.status !== 'missing' && (
            <>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => { setDialogError(''); setRenamingEntry({ kind: 'file', fileId: f.id, currentName: f.name }); }}
              >
                重命名
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => { setDialogError(''); setMovingItems([{ kind: 'file', fileId: f.id }]); }}
              >
                移动
              </button>
              <button
                type="button"
                className="m-btn-sm"
                onClick={() => void handleFileHostAction('open', 'file', f.id)}
              >
                打开原文件
              </button>
              <button
                type="button"
                className="m-btn-sm"
                onClick={() => void handleFileHostAction('folder', 'file', f.id)}
              >
                所在目录
              </button>
              <button
                type="button"
                className="m-btn-sm"
                onClick={() => void handleFileHostAction('copyPath', 'file', f.id)}
              >
                复制路径
              </button>
            </>
          )}
          <button
            type="button"
            className="m-btn-sm"
            disabled={isBusy}
            onClick={() => void handleTrashFiles([{ kind: 'file', fileId: f.id }])}
          >
            移入回收站
          </button>
        </div>
      </li>
    );
  };

  return (
    <aside
      className="m-side-panel m-resources-panel"
      aria-label="项目资源"
      data-testid="resources-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          if (detailContentId) {
            e.preventDefault();
            e.stopPropagation();
            setDetailContentId(null);
            return;
          }
          if (source) {
            e.preventDefault();
            e.stopPropagation();
            setSource(undefined);
            setResult(undefined);
            onClearReader();
            return;
          }
        }
        // Prevent Delete/Backspace/Ctrl+A inside resources from leaking to background canvas.
        if (e.key === 'Delete' || e.key === 'Backspace' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a')) {
          e.stopPropagation();
        }
      }}
    >
      <div className="m-panel-header">
        <strong>项目资源</strong>
        <button type="button" className="m-btn-sm" onClick={onClose}>
          收起
        </button>
      </div>

      <div className="m-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'contents'}
          className={tab === 'contents' ? 'is-active' : ''}
          onClick={() => setTab('contents')}
        >
          内容 ({contents.length - hiddenOnlyCount})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          className={tab === 'files' ? 'is-active' : ''}
          onClick={() => setTab('files')}
        >
          文件 ({files.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'hidden'}
          className={tab === 'hidden' ? 'is-active' : ''}
          onClick={() => setTab('hidden')}
        >
          隐藏 ({hiddenNodes.length})
        </button>
      </div>

      {externalNotice && (
        <div className="m-resource-notice" role="status">
          <span>{externalNotice}</span>
          <button type="button" className="m-btn-sm" onClick={onDismissExternalNotice}>
            知道了
          </button>
        </div>
      )}
      {opFeedback && <p className="m-panel-feedback" role="status" data-testid="resource-feedback">{opFeedback}</p>}
      <BlockerSummary blockers={opBlockers} />

      {/* CONTENTS TAB (DEFAULT) */}
      {tab === 'contents' && (
        <div className="m-panel-body">
          <div className="m-filter-bar">
            <input
              type="search"
              aria-label="搜索内容"
              placeholder="搜索名称、正文或路径…"
              value={contentQuery}
              onChange={(e) => setContentQuery(e.target.value)}
            />
            <div className="actions">
              <select
                aria-label="类型筛选"
                value={contentType}
                onChange={(e) => setContentType(e.target.value as typeof contentType)}
              >
                <option value="all">全部类型</option>
                <option value="image">图片</option>
                <option value="document">文档</option>
                <option value="topic">主题卡</option>
                <option value="link">链接</option>
                <option value="deliverable">交付物</option>
              </select>
              <select
                aria-label="来源筛选"
                value={contentOrigin}
                onChange={(e) => setContentOrigin(e.target.value as typeof contentOrigin)}
              >
                <option value="all">全部来源</option>
                <option value="imported">导入</option>
                <option value="ai">AI 生成</option>
                <option value="manual">手动创建</option>
                <option value="unknown">来源未知</option>
              </select>
              <select
                aria-label="画布状态筛选"
                value={contentPlacement}
                onChange={(e) => setContentPlacement(e.target.value as typeof contentPlacement)}
              >
                <option value="all">全部状态</option>
                <option value="placed">已上画布</option>
                <option value="never_placed">从未摆放</option>
                <option value="removed">已移出</option>
              </select>
              <select
                aria-label="内容排序"
                value={contentSort}
                onChange={(e) => setContentSort(e.target.value as typeof contentSort)}
              >
                <option value="time-desc">按时间（最新）</option>
                <option value="time-asc">按时间（最早）</option>
                <option value="name-asc">按名称 (A-Z)</option>
                <option value="name-desc">按名称 (Z-A)</option>
              </select>
              <button
                type="button"
                className="m-btn-sm"
                aria-pressed={contentView === 'grid'}
                onClick={() => setContentView(v => (v === 'list' ? 'grid' : 'list'))}
              >
                {contentView === 'list' ? '网格视图' : '列表视图'}
              </button>
              {hasActiveContentFilters && (
                <button
                  type="button"
                  className="m-btn-sm"
                  onClick={() => {
                    setContentQuery('');
                    setContentType('all');
                    setContentOrigin('all');
                    setContentPlacement('all');
                  }}
                >
                  清除筛选
                </button>
              )}
            </div>
          </div>

          {selectedContentIds.length > 0 && (
            <div className="m-batch-bar" data-testid="content-batch-bar">
              <span>已选 {selectedContentIds.length} 项</span>
              <button
                type="button"
                className="m-btn-sm m-btn-primary"
                disabled={isBusy}
                onClick={() => {
                  const picked = contents.filter(c => selectedContentIds.includes(c.objectId));
                  void onPlaceContents(picked);
                }}
              >
                批量放上画布
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => {
                  const picked = contents.filter(c => selectedContentIds.includes(c.objectId));
                  onAskAi(picked.map(contentToAiRef));
                }}
              >
                问 AI
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => {
                  const picked = contents.filter(c => selectedContentIds.includes(c.objectId));
                  void handleTrashObjects(picked);
                }}
              >
                移入回收站
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedContentIds([])}>
                取消选择
              </button>
            </div>
          )}

          <ul
            className={`m-resource-list${contentView === 'grid' ? ' is-grid' : ''}`}
            aria-label="项目内容列表"
            data-testid="workspace-contents-list"
            data-view-mode={contentView}
          >
            {visibleContents.length === 0 && (
              <li className="m-muted">
                {hasActiveContentFilters ? '没有符合当前筛选条件的内容。' : '暂无项目内容对象。'}
              </li>
            )}
            {visibleContents.map(item => {
              const checked = selectedContentIds.includes(item.objectId);
              const thumb = contentThumbUrl(projectId, item, mediaNonce);
              const statusText =
                item.placementStatus === 'never_placed'
                  ? '从未摆放'
                  : item.placementStatus === 'removed'
                    ? '已移出'
                    : `画布中 (${item.placedCount})`;
              return (
                <li
                  key={item.objectId}
                  data-testid="workspace-object"
                  data-object-id={item.objectId}
                  draggable
                  onDragStart={(e) => {
                    const picked = checked && selectedContentIds.length > 1 ? selectedContentIds : [item.objectId];
                    if (picked.length > 1) e.dataTransfer.setData('application/x-morpho-objects', JSON.stringify(picked));
                    e.dataTransfer.setData('application/x-morpho-object', item.objectId);
                  }}
                >
                  <div className="m-resource-meta">
                    <input
                      type="checkbox"
                      aria-label={`选择内容 ${item.title || '未命名'}`}
                      checked={checked}
                      onChange={(e) =>
                        setSelectedContentIds(prev => (e.target.checked ? [...prev, item.objectId] : prev.filter(id => id !== item.objectId)))
                      }
                    />
                    <span className="m-badge">{kindLabel[item.kind]}</span>
                    <strong>{item.title || '未命名'}</strong>
                    <span className="m-meta">{originLabel[item.sourceKind ?? 'unknown']}</span>
                    <span className={item.placedCount === 0 ? 'm-badge is-warn' : 'm-meta'}>{statusText}</span>
                    {item.fileOutdated && <span className="m-badge is-warn">已更新</span>}
                    {item.primaryFile?.status === 'missing' && <span className="m-badge is-error">缺失</span>}
                  </div>
                  {thumb && <img className="m-resource-thumb" src={thumb} alt={item.title || '图片缩略图'} />}
                  {item.text && <p className="m-content-snippet">{item.text}</p>}
                  <div className="actions">
                    {(item.visiblePlacedCount ?? item.placedCount) > 0 && (
                      <button type="button" className="m-btn-sm" onClick={() => onLocateObject(item.objectId)}>
                        定位摆放
                      </button>
                    )}
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onPlaceContents([item])}>
                      {item.placedCount === 0 ? '重新放上画布' : '放置独立副本'}
                    </button>
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onCopyContent(item)}>
                      独立复制
                    </button>
                    {(item.kind === 'document' || item.kind === 'image') && (item.primaryFile || item.primaryAsset) && (
                      <button
                        type="button"
                        className="m-btn-sm"
                        disabled={readerBusy || item.primaryFile?.status === 'missing'}
                        onClick={() => {
                          const s: Source = item.primaryFile
                            ? { kind: 'file', id: item.primaryFile.id }
                            : { kind: 'asset', id: item.primaryAsset!.id };
                          setSource(s);
                          setPage(1);
                          void readAsset({ type: 'read', projectId, source: s, start: 1, count: 1 });
                        }}
                      >
                        {item.kind === 'document' ? '阅读' : '查看'}
                      </button>
                    )}
                    {item.kind === 'deliverable' && (
                      <button type="button" className="m-btn-sm" onClick={() => onPreviewDeliverable(item)}>
                        安全预览
                      </button>
                    )}
                    {item.kind === 'link' && item.url && (
                      <button type="button" className="m-btn-sm" onClick={() => onOpenExternal(item.url!)}>
                        打开链接
                      </button>
                    )}
                    <button
                      type="button"
                      className="m-btn-sm"
                      disabled={item.kind === 'deliverable'}
                      onClick={() => onAskAi([contentToAiRef(item)])}
                    >
                      问 AI
                    </button>
                    <button
                      type="button"
                      className="m-btn-sm"
                      disabled={isBusy}
                      onClick={() => { setDialogError(''); setRenamingContent(item); }}
                    >
                      重命名
                    </button>
                    <button
                      type="button"
                      className="m-btn-sm"
                      onClick={() => setDetailContentId(prev => (prev === item.objectId ? null : item.objectId))}
                    >
                      详情
                    </button>
                    {item.fileOutdated && item.primaryFile && (
                      <button
                        type="button"
                        className="m-btn-sm m-btn-primary"
                        disabled={isBusy}
                        onClick={() => void openAdopt(item.primaryFile!.id, item.objectId)}
                      >
                        采用新版
                      </button>
                    )}
                    {item.primaryFile?.status === 'missing' && (
                      <button
                        type="button"
                        className="m-btn-sm m-btn-primary"
                        disabled={isBusy}
                        onClick={() => {
                          const match = files.find(f => f.id === item.primaryFile!.id);
                          if (match) { setDialogError(''); setRelinkFile(match); }
                        }}
                      >
                        重新关联
                      </button>
                    )}
                    <button
                      type="button"
                      className="m-btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleTrashObjects([item])}
                    >
                      移入回收站
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>

          {hiddenOnlyCount > 0 && (
            <p className="m-muted">
              另有 {hiddenOnlyCount} 项仅在画布中隐藏，
              <button type="button" className="m-btn-sm" onClick={() => setTab('hidden')}>
                前往隐藏面板找回
              </button>
            </p>
          )}

          {detailContent && (
            <ResourceContentDetailBox
              projectId={projectId}
              item={detailContent}
              onClose={() => setDetailContentId(null)}
            />
          )}
        </div>
      )}

      {/* FILES TAB */}
      {tab === 'files' && (
        <div className="m-panel-body">
          <div className="actions">
            <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onRefreshFiles()}>
              刷新文件
            </button>
            <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void onImportFiles()}>
              导入资料
            </button>
            <button
              type="button"
              className="m-btn-sm"
              disabled={isBusy}
              onClick={() => { setDialogError(''); setCreateFolderParent(''); }}
            >
              新建文件夹
            </button>
          </div>
          <div className="m-filter-bar">
            <input
              type="search"
              aria-label="搜索文件"
              placeholder="搜索文件名或路径…"
              value={fileQuery}
              onChange={(e) => setFileQuery(e.target.value)}
            />
            <select
              aria-label="文件排序"
              value={fileSort}
              onChange={(e) => setFileSort(e.target.value as typeof fileSort)}
            >
              <option value="path-asc">按路径/名称</option>
              <option value="mtime-desc">按修改时间</option>
              <option value="size-desc">按文件大小</option>
            </select>
          </div>

          {selectedFileKeys.length > 0 && (
            <div className="m-batch-bar" data-testid="file-batch-bar">
              <span>已选 {selectedFileKeys.length} 项</span>
              <button
                type="button"
                className="m-btn-sm m-btn-primary"
                disabled={isBusy}
                onClick={() => {
                  const pickedFiles = new Map<string, ProjectFile>();
                  for (const key of selectedFileKeys) {
                    if (key.startsWith('f:')) {
                      const f = files.find(x => x.id === key.slice(2));
                      if (f) pickedFiles.set(f.id, f);
                    } else if (key.startsWith('d:')) {
                      const prefix = key.slice(2).toLowerCase() + '/';
                      for (const f of files) {
                        if (f.path.toLowerCase().startsWith(prefix)) pickedFiles.set(f.id, f);
                      }
                    }
                  }
                  void onPlaceFiles([...pickedFiles.values()]);
                }}
              >
                放上画布
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => { setDialogError(''); setMovingItems(selectedEntryRefs()); }}
              >
                移动到…
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => {
                  const picked = selectedFileKeys
                    .filter(k => k.startsWith('f:'))
                    .flatMap(k => {
                      const f = files.find(x => x.id === k.slice(2));
                      return f ? [f] : [];
                    });
                  onAskAiFiles(picked);
                }}
              >
                问 AI
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => void handleTrashFiles(selectedEntryRefs())}
              >
                移入回收站
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedFileKeys([])}>
                取消选择
              </button>
            </div>
          )}

          {isBusy && <p className="m-muted">正在处理资料…</p>}
          {error && <p role="alert">{error}</p>}
          {watchNotice && <p className="m-muted" role="status">{watchNotice}</p>}
          {fileWarnings.map((w, i) => (
            <p key={i} role="alert">{w}</p>
          ))}

          <ul className="m-compact-list" aria-label="导入结果">
            {imports.map((r, i) => (
              <li key={i}>{r.ok ? `导入成功：${r.value.file?.path ?? r.value.asset?.path}` : `导入失败：${r.error}`}</li>
            ))}
          </ul>

          <ul className="m-resource-list" aria-label="项目文件列表" data-testid="project-files-list">
            {treeRows ? (
              treeRows.length === 0 ? (
                <li className="m-muted">暂无项目文件，可点击「导入资料」或直接拖入画布。</li>
              ) : (
                treeRows.map(row => {
                  if (row.kind === 'file') return renderFileRow(row.file, row.depth);
                  const dirKey = `d:${row.dirPath}`;
                  const checked = selectedFileKeys.includes(dirKey);
                  const collapsed = collapsedDirs.has(row.dirPath);
                  const reserved = reservedTopDirs.has(row.dirPath.toLowerCase());
                  return (
                    <li
                      key={dirKey}
                      className="m-folder-item"
                      data-testid="resource-folder-item"
                      data-dir-path={row.dirPath}
                      style={{ marginLeft: row.depth * 12 }}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-morpho-folder', row.dirPath);
                      }}
                    >
                      <div className="m-resource-meta">
                        <input
                          type="checkbox"
                          aria-label={`选择文件夹 ${row.dirPath}`}
                          checked={checked}
                          onChange={(e) =>
                            setSelectedFileKeys(prev => (e.target.checked ? [...prev, dirKey] : prev.filter(k => k !== dirKey)))
                          }
                        />
                        <button
                          type="button"
                          className="m-btn-sm"
                          aria-expanded={!collapsed}
                          onClick={() =>
                            setCollapsedDirs(prev => {
                              const next = new Set(prev);
                              if (next.has(row.dirPath)) next.delete(row.dirPath);
                              else next.add(row.dirPath);
                              return next;
                            })
                          }
                        >
                          {collapsed ? '▸' : '▾'}
                        </button>
                        <strong>📁 {row.dirPath}</strong>
                        {row.empty && <span className="m-meta">（空目录）</span>}
                      </div>
                      <div className="actions">
                        <button
                          type="button"
                          className="m-btn-sm"
                          disabled={isBusy}
                          onClick={() => void onPlaceFolder(row.dirPath)}
                        >
                          整文件夹放上画布
                        </button>
                        <button
                          type="button"
                          className="m-btn-sm"
                          disabled={isBusy}
                          onClick={() => { setDialogError(''); setCreateFolderParent(row.dirPath); }}
                        >
                          新建子文件夹
                        </button>
                        {!reserved && (
                          <>
                            <button
                              type="button"
                              className="m-btn-sm"
                              disabled={isBusy}
                              onClick={() => { setDialogError(''); setRenamingEntry({ kind: 'directory', dirPath: row.dirPath, currentName: row.name }); }}
                            >
                              重命名
                            </button>
                            <button
                              type="button"
                              className="m-btn-sm"
                              disabled={isBusy}
                              onClick={() => { setDialogError(''); setMovingItems([{ kind: 'directory', dirPath: row.dirPath }]); }}
                            >
                              移动
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="m-btn-sm"
                          onClick={() => void handleFileHostAction('folder', 'directory', undefined, row.dirPath)}
                        >
                          打开目录
                        </button>
                        <button
                          type="button"
                          className="m-btn-sm"
                          onClick={() => void handleFileHostAction('copyPath', 'directory', undefined, row.dirPath)}
                        >
                          复制路径
                        </button>
                        {!reserved && (
                          <button
                            type="button"
                            className="m-btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleTrashFiles([{ kind: 'directory', dirPath: row.dirPath }])}
                          >
                            移入回收站
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })
              )
            ) : sortedFiles.length === 0 ? (
              <li className="m-muted">没有匹配搜索条件的文件。</li>
            ) : (
              sortedFiles.map(f => renderFileRow(f, 0))
            )}
          </ul>
        </div>
      )}

      {/* HIDDEN TAB */}
      {tab === 'hidden' && (
        <div className="m-panel-body">
          <div className="m-filter-bar">
            <input
              type="search"
              aria-label="搜索隐藏内容"
              placeholder="筛选隐藏对象…"
              value={hiddenQuery}
              onChange={(e) => setHiddenQuery(e.target.value)}
            />
            <select
              aria-label="隐藏类型筛选"
              value={hiddenKind}
              onChange={(e) => setHiddenKind(e.target.value as typeof hiddenKind)}
            >
              <option value="all">全部类型</option>
              <option value="image">图片</option>
              <option value="document">文档</option>
              <option value="topic">主题卡</option>
              <option value="link">链接</option>
              <option value="deliverable">交付物</option>
            </select>
          </div>
          {selectedHiddenIds.length > 0 && (
            <div className="m-batch-bar">
              <span>已选 {selectedHiddenIds.length} 项</span>
              <button
                type="button"
                className="m-btn-sm m-btn-primary"
                disabled={isBusy}
                onClick={() => {
                  const picked = hiddenNodes.filter(n => selectedHiddenIds.includes(n.instanceId));
                  void onRestoreHiddenBatch(picked).then(() => setSelectedHiddenIds([]));
                }}
              >
                批量原位恢复
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedHiddenIds([])}>
                取消选择
              </button>
            </div>
          )}
          <ul className="m-resource-list" aria-label="已隐藏对象列表" data-testid="hidden-nodes-list">
            {filteredHidden.length === 0 && <li className="m-muted">没有已隐藏的画布摆放。</li>}
            {filteredHidden.map(n => {
              const checked = selectedHiddenIds.includes(n.instanceId);
              return (
                <li key={n.instanceId}>
                  <div className="m-resource-meta">
                    <input
                      type="checkbox"
                      aria-label={`选择隐藏项 ${n.content.title}`}
                      checked={checked}
                      onChange={(e) =>
                        setSelectedHiddenIds(prev => (e.target.checked ? [...prev, n.instanceId] : prev.filter(id => id !== n.instanceId)))
                      }
                    />
                    <span className="m-badge">{kindLabel[n.kind]}</span>
                    <strong>{n.content.title || '未命名'}</strong>
                  </div>
                  <div className="actions">
                    <button type="button" className="m-btn-sm" onClick={() => void onRestoreHidden(n, false)}>
                      原位恢复
                    </button>
                    <button type="button" className="m-btn-sm" onClick={() => void onRestoreHidden(n, true)}>
                      恢复并定位
                    </button>
                    {n.kind !== 'deliverable' && (
                      <button type="button" className="m-btn-sm" onClick={() => onAskAi([toExplicitAiRef(n)])}>
                        问 AI
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* TRASH VIEW (SHARES RESOURCES PANEL SPACE) */}
      {tab === 'trash' && (
        <div className="m-panel-body" data-testid="trash-panel">
          <div className="m-panel-header">
            <strong>项目回收站 ({trashItems.length})</strong>
            <div className="actions">
              <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onRefreshTrash()}>
                刷新
              </button>
              <button
                type="button"
                className="m-btn-sm m-btn-danger"
                disabled={isBusy || trashItems.length === 0}
                onClick={() =>
                  setPurgeConfirm({
                    title: '清空项目回收站',
                    description: `确认永久清理回收站中的 ${trashItems.length} 项内容？`,
                    emptyAll: true
                  })
                }
              >
                清空回收站
              </button>
            </div>
          </div>
          <ul className="m-resource-list" aria-label="回收站条目" data-testid="trash-list">
            {trashItems.length === 0 && <li className="m-muted">项目回收站为空。</li>}
            {trashItems.map(item => (
              <li key={item.id} data-testid="trash-item" data-trash-id={item.id}>
                <div className="m-resource-meta">
                  <span className="m-badge">{item.kind === 'object' ? `内容·${item.itemType}` : item.itemType === 'folder' ? '文件夹' : `文件·${item.itemType}`}</span>
                  <strong>{item.name}</strong>
                  {item.status === 'purge_failed' && <span className="m-badge is-error">清理失败</span>}
                  {item.missingFile && <span className="m-badge is-error">物理文件已缺失</span>}
                </div>
                {item.kind === 'object' && item.itemType === 'image' && item.assetId && (
                  <img className="m-resource-thumb" src={`morpho-asset://thumb/${projectId}/${item.assetId}`} alt={item.name} />
                )}
                <div className="m-muted">
                  {item.originalPath && <div>原路径：{item.originalPath}</div>}
                  <div>删除时间：{new Date(item.deletedAt).toLocaleString()}</div>
                  {item.error && <div role="alert">{item.error}</div>}
                </div>
                <div className="actions">
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={isBusy || Boolean(item.missingFile)}
                    onClick={() => void handleRestoreTrashItem(item)}
                  >
                    还原
                  </button>
                  <button
                    type="button"
                    className="m-btn-sm m-btn-danger"
                    disabled={isBusy}
                    onClick={() =>
                      setPurgeConfirm({
                        title: '永久删除',
                        description: `确认永久删除「${item.name}」？`,
                        trashIds: [item.id]
                      })
                    }
                  >
                    永久删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {source && (
        <div className="m-reader-box m-reader-dock" data-testid="basic-reader">
          <div className="m-panel-header">
            <strong>资料查看</strong>
            <button
              type="button"
              className="m-btn-sm"
              onClick={() => {
                setSource(undefined);
                setResult(undefined);
                onClearReader();
              }}
            >
              关闭查看
            </button>
          </div>
          {readerError && <p role="alert">{readerError}</p>}
          <div className="actions">
            <label className="m-inline-label">
              页或段落{' '}
              <input
                type="number"
                min="1"
                value={page}
                onChange={(e) => setPage(Math.max(1, Number(e.target.value) || 1))}
              />
            </label>
            <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'read', projectId, source, start: page, count: 1 })}>
              读取范围
            </button>
            <button type="button" className="m-btn-sm" disabled={readerBusy} onClick={() => void readAsset({ type: 'freeze', projectId, source })}>
              冻结输入
            </button>
            <button
              type="button"
              className="m-btn-sm"
              disabled={readerBusy}
              onClick={() =>
                void readAsset({ type: 'persist', projectId, source, reason: 'history' }).then(v => {
                  if (v?.asset) setSource({ kind: 'asset', id: v.asset.id });
                })
              }
            >
              固化历史版本
            </button>
            <button
              type="button"
              className="m-btn-sm"
              disabled={readerBusy || source.kind !== 'frozen'}
              onClick={() => void readAsset({ type: 'release', projectId, source }).then(() => setSource(undefined))}
            >
              释放冻结
            </button>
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

      {/* PERSISTENT FOOTER: TRASH + OPEN PROJECT FOLDER */}
      <footer className="m-resources-footer">
        <button
          type="button"
          className={`m-btn-sm${tab === 'trash' ? ' is-active' : ''}`}
          aria-pressed={tab === 'trash'}
          onClick={() => {
            if (tab === 'trash') setTab('contents');
            else {
              setTab('trash');
              void onRefreshTrash();
            }
          }}
        >
          回收站 ({trashItems.length})
        </button>
        <button
          type="button"
          className="m-btn-sm"
          onClick={() => void window.morpho.desktopProject({ type: 'folder', projectId }).catch(e => onMessage(String(e)))}
        >
          打开项目目录
        </button>
      </footer>

      {/* DIALOGS */}
      {createFolderParent !== null && (
        <NamePromptDialog
          title={createFolderParent ? `在 ${createFolderParent} 下新建文件夹` : '新建文件夹'}
          label="文件夹名称"
          initial=""
          confirmLabel="创建"
          busy={isBusy}
          error={dialogError}
          onCancel={() => setCreateFolderParent(null)}
          onConfirm={(name) => {
            void runAssetOp({ type: 'createFolder', projectId, parentDir: createFolderParent, name }, () => {
              setCreateFolderParent(null);
              setOpFeedback(`已新建文件夹「${name}」`);
            });
          }}
        />
      )}

      {renamingEntry && (
        <NamePromptDialog
          title={renamingEntry.kind === 'file' ? '重命名文件' : '重命名文件夹'}
          label="新名称"
          initial={renamingEntry.currentName}
          confirmLabel="确认重命名"
          busy={isBusy}
          error={dialogError}
          onCancel={() => setRenamingEntry(null)}
          onConfirm={(newName) => {
            void runAssetOp(
              {
                type: 'renameEntry',
                projectId,
                kind: renamingEntry.kind,
                ...(renamingEntry.fileId ? { fileId: renamingEntry.fileId } : {}),
                ...(renamingEntry.dirPath ? { dirPath: renamingEntry.dirPath } : {}),
                newName
              },
              () => {
                setRenamingEntry(null);
                setOpFeedback(`已重命名为「${newName}」`);
              }
            );
          }}
        />
      )}

      {renamingContent && (
        <NamePromptDialog
          title="重命名内容"
          label="显示名称"
          initial={renamingContent.title}
          confirmLabel="保存名称"
          busy={isBusy}
          error={dialogError}
          onCancel={() => setRenamingContent(null)}
          onConfirm={(newTitle) => {
            void onRenameContent(renamingContent, newTitle).then(ok => {
              if (ok) {
                setRenamingContent(null);
                setOpFeedback(`已更新显示名称为「${newTitle}」`);
              }
            });
          }}
        />
      )}

      {movingItems && (
        <MoveDialog
          items={movingItems}
          directories={directories}
          busy={isBusy}
          error={dialogError}
          onCancel={() => setMovingItems(null)}
          onMove={(targetDir) => {
            void runAssetOp({ type: 'moveEntries', projectId, items: movingItems, targetDir }, (val) => {
              const outcomes = val.outcomes ?? [];
              const okCount = outcomes.filter(o => o.ok).length;
              const failed = outcomes.filter(o => !o.ok);
              setMovingItems(null);
              setSelectedFileKeys([]);
              setOpFeedback(
                failed.length
                  ? `已移动 ${okCount} 项；失败 ${failed.length} 项：${failed.map(f => `${f.fromPath}（${f.error}）`).join('；')}`
                  : `已移动 ${okCount} 项到 ${targetDir || '项目根目录'}`
              );
            });
          }}
        />
      )}

      {adoptDialog && (
        <AdoptDialog
          preview={adoptDialog.preview}
          initialObjectId={adoptDialog.initialObjectId}
          busy={isBusy}
          error={dialogError}
          onCancel={() => setAdoptDialog(null)}
          onReadOldAsset={(assetId) => {
            const s: Source = { kind: 'asset', id: assetId };
            setAdoptDialog(null);
            setSource(s);
            setPage(1);
            void readAsset({ type: 'read', projectId, source: s, start: 1, count: 1 });
          }}
          onAdopt={(targets) => {
            void runAssetOp({ type: 'adoptVersion', projectId, fileId: adoptDialog.preview.fileId, targets }, () => {
              setAdoptDialog(null);
              setOpFeedback(targets.length ? `已为 ${targets.length} 项内容采用新版` : '已确认文件当前版本');
            });
          }}
        />
      )}

      {relinkFile && (
        <RelinkDialog
          file={relinkFile}
          candidates={files.filter(f => f.id !== relinkFile.id && f.status !== 'missing')}
          busy={isBusy}
          error={dialogError}
          onCancel={() => setRelinkFile(null)}
          onRelinkProjectFile={(targetFileId) => {
            void runAssetOp({ type: 'relinkFile', projectId, fileId: relinkFile.id, targetFileId }, (val) => {
              setRelinkFile(null);
              const r = val.relink;
              setOpFeedback(
                r?.sameBytes
                  ? `已重新关联到 ${r.path}（字节一致，已恢复固定资产位置）`
                  : `已重新关联到 ${r?.path ?? ''}（作为新版本，历史固定记录保持不变）`
              );
            });
          }}
          onRelinkExternal={() => {
            setOpBusy(true);
            setDialogError('');
            void window.morpho
              .relinkExternalFile({ projectId, fileId: relinkFile.id })
              .then(res => {
                if (res === null) return; // User canceled external dialog: zero changes!
                if (!res.ok) {
                  if (res.saveFailed) onSaveFailure(res.error);
                  setDialogError(res.error);
                  return;
                }
                if (res.value.files) onFilesUpdated(res.value.files, res.value.directories);
                setRelinkFile(null);
                const r = res.value.relink;
                setOpFeedback(
                  r?.sameBytes
                    ? `已导入并重新关联到 ${r.path}（字节一致，已恢复固定资产位置）`
                    : `已导入并重新关联到 ${r?.path ?? ''}（作为新版本，历史固定记录保持不变）`
                );
              })
              .catch(e => setDialogError(String(e)))
              .finally(() => setOpBusy(false));
          }}
        />
      )}

      {restoreConflict && (
        <RestoreConflictDialog
          item={restoreConflict.item}
          suggestedPath={restoreConflict.suggestedPath}
          busy={isBusy}
          error={dialogError}
          onCancel={() => setRestoreConflict(null)}
          onRestore={(newRelPath) => void handleRestoreTrashItem(restoreConflict.item, newRelPath)}
        />
      )}

      {purgeConfirm && (
        <PurgeConfirmDialog
          title={purgeConfirm.title}
          description={purgeConfirm.description}
          busy={isBusy}
          onCancel={() => setPurgeConfirm(null)}
          onConfirm={() => void executePurge()}
        />
      )}
    </aside>
  );
}
