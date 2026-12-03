import { useEffect, useMemo, useState } from 'react';
import type {
  AdoptObjectTarget,
  AssetRequest,
  AssetResult,
  AssetValue,
  FileBindingInfo,
  FileTarget,
  ProjectFile,
  Source,
  TrashItem,
  TrashTarget
} from '../../shared/assets';
import { toExplicitAiRef } from './canvas/placement';
import type {
  CanvasNodeProjection,
  ContentOrigin,
  ObjectDetails as ObjectDetailsData,
  WorkspaceContentSummary
} from '../../shared/projects';
import type { ExplicitAiRef } from './canvas/placement';

interface ResourcesPanelProps {
  hiddenNodes: CanvasNodeProjection[];
  onRestore: (node: CanvasNodeProjection, locate: boolean) => Promise<void>;
  onRestoreBatch: (nodes: CanvasNodeProjection[]) => Promise<void>;
  onLocateObject: (id: string) => void;
  open: boolean;
  projectId: string;
  files: ProjectFile[];
  directories: string[];
  fileWarnings: string[];
  trashItems: TrashItem[];
  imports: AssetResult[];
  contents: WorkspaceContentSummary[];
  busy: boolean;
  error: string;
  activeReaderSource: Source | null;
  onRefreshFiles: () => Promise<void>;
  onRefreshTrash: () => Promise<void>;
  onImportFiles: () => Promise<void>;
  onPlaceFile: (file: ProjectFile) => Promise<void>;
  onPlaceFiles: (files: ProjectFile[]) => Promise<void>;
  onPlaceFolder: (folderPath: string) => Promise<void>;
  onPlaceContent: (content: WorkspaceContentSummary) => Promise<void>;
  onPlaceContents: (contents: WorkspaceContentSummary[]) => Promise<void>;
  onCopyContent: (content: WorkspaceContentSummary) => Promise<void>;
  onRenameContent: (content: WorkspaceContentSummary, title: string) => Promise<boolean>;
  onPreviewDeliverable: (content: WorkspaceContentSummary) => Promise<void>;
  onOpenExternal: (url: string) => void;
  onAskAi: (refs: ExplicitAiRef[]) => void;
  onAskAiFile: (file: ProjectFile) => void;
  onFilesUpdated: (files: ProjectFile[], directories?: string[]) => void;
  onTrashUpdated: (items: TrashItem[]) => void;
  onReloadCanvas: () => Promise<void>;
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

const originLabel: Record<ContentOrigin, string> = {
  import: '导入',
  ai: 'AI 生成',
  manual: '手动创建',
  unknown: '未知来源'
};

const readableImageExts = new Set(['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'gif', 'avif']);
const readableDocExts = new Set(['pdf', 'md']);
const openableExts = new Set([...readableImageExts, ...readableDocExts]);

function isReadableFile(file: ProjectFile) {
  const ext = file.type.toLowerCase();
  return readableImageExts.has(ext) || readableDocExts.has(ext);
}

function isOpenableFile(file: ProjectFile) {
  return openableExts.has(file.type.toLowerCase());
}

type TreeEntry =
  | { kind: 'directory'; path: string; name: string; depth: number; empty: boolean }
  | { kind: 'file'; file: ProjectFile; depth: number };

function buildFileTree(
  files: ProjectFile[],
  directories: string[],
  collapsed: Set<string>,
  search: string,
  sort: 'path' | 'mtime' | 'size'
): TreeEntry[] {
  const q = search.trim().toLowerCase();
  const sortFiles = (list: ProjectFile[]) =>
    [...list].sort((a, b) => {
      if (sort === 'mtime') return b.mtime - a.mtime || a.path.localeCompare(b.path);
      if (sort === 'size') return b.bytes - a.bytes || a.path.localeCompare(b.path);
      return a.path.localeCompare(b.path);
    });

  if (q) {
    const matchedDirs = directories
      .filter(d => d.toLowerCase().includes(q))
      .sort((a, b) => a.localeCompare(b))
      .map<TreeEntry>(d => ({
        kind: 'directory',
        path: d,
        name: d,
        depth: 0,
        empty: !files.some(f => f.path.toLowerCase().startsWith(`${d.toLowerCase()}/`))
      }));
    const matchedFiles = sortFiles(
      files.filter(f => f.name.toLowerCase().includes(q) || f.path.toLowerCase().includes(q))
    ).map<TreeEntry>(file => ({ kind: 'file', file, depth: 0 }));
    return [...matchedDirs, ...matchedFiles];
  }

  // Build parent -> child directories & files map
  const allDirs = new Set<string>(directories);
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) allDirs.add(parts.slice(0, i).join('/'));
  }
  const childDirs = new Map<string, string[]>();
  const childFiles = new Map<string, ProjectFile[]>();
  for (const dir of [...allDirs].sort((a, b) => a.localeCompare(b))) {
    const parent = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
    const list = childDirs.get(parent) ?? [];
    list.push(dir);
    childDirs.set(parent, list);
  }
  for (const file of files) {
    const parent = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    const list = childFiles.get(parent) ?? [];
    list.push(file);
    childFiles.set(parent, list);
  }

  const out: TreeEntry[] = [];
  const walk = (parent: string, depth: number) => {
    for (const dir of childDirs.get(parent) ?? []) {
      const hasSubDirs = (childDirs.get(dir)?.length ?? 0) > 0;
      const hasFiles = (childFiles.get(dir)?.length ?? 0) > 0;
      out.push({
        kind: 'directory',
        path: dir,
        name: dir.split('/').at(-1) ?? dir,
        depth,
        empty: !hasSubDirs && !hasFiles
      });
      if (!collapsed.has(dir)) walk(dir, depth + 1);
    }
    for (const file of sortFiles(childFiles.get(parent) ?? [])) {
      out.push({ kind: 'file', file, depth });
    }
  };
  walk('', 0);
  return out;
}

export function ResourcesPanel(props: ResourcesPanelProps) {
  const {
    open, projectId, files, directories, fileWarnings, trashItems, imports, contents, busy, error,
    activeReaderSource, onRefreshFiles, onRefreshTrash, onImportFiles, onPlaceFile, onPlaceFiles,
    onPlaceFolder, onPlaceContent, onPlaceContents, onCopyContent, onRenameContent,
    onPreviewDeliverable, onOpenExternal, onAskAi, onAskAiFile, onFilesUpdated, onTrashUpdated,
    onReloadCanvas, onMessage, onSaveFailure, onClearReader, onClose
  } = props;

  // PM-12 default tab is contents (内容)
  const [tab, setTab] = useState<'contents' | 'files' | 'hidden' | 'trash'>('contents');
  const [opBusy, setOpBusy] = useState(false);
  const [panelFeedback, setPanelFeedback] = useState('');

  // Reader state
  const [source, setSource] = useState<Source | undefined>(activeReaderSource ?? undefined);
  const [result, setResult] = useState<AssetValue>();
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState('');
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  // Content filters & selection
  const [contentQuery, setContentQuery] = useState('');
  const [contentKind, setContentKind] = useState<'all' | WorkspaceContentSummary['kind']>('all');
  const [contentOrigin, setContentOrigin] = useState<'all' | ContentOrigin>('all');
  const [contentState, setContentState] = useState<'all' | 'placed' | 'unplaced' | 'removed'>('all');
  const [contentSort, setContentSort] = useState<'time-desc' | 'time-asc' | 'name-asc' | 'name-desc'>('time-desc');
  const [contentView, setContentView] = useState<'list' | 'grid'>('list');
  const [selectedObjectIds, setSelectedObjectIds] = useState<Set<string>>(new Set());
  const [renamingObject, setRenamingObject] = useState<{ item: WorkspaceContentSummary; value: string } | null>(null);
  const [detailContent, setDetailContent] = useState<{ item: WorkspaceContentSummary; data: ObjectDetailsData | null; error?: string } | null>(null);

  // Files filters, tree & dialogs
  const [fileQuery, setFileQuery] = useState('');
  const [fileSort, setFileSort] = useState<'path' | 'mtime' | 'size'>('path');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const [selectedFileKeys, setSelectedFileKeys] = useState<Set<string>>(new Set());
  const [newFolderModal, setNewFolderModal] = useState<{ parentDir: string; name: string } | null>(null);
  const [renameModal, setRenameModal] = useState<{ target: FileTarget; currentName: string; value: string } | null>(null);
  const [moveModal, setMoveModal] = useState<{ targets: FileTarget[]; destinationDir: string } | null>(null);
  const [adoptModal, setAdoptModal] = useState<{ file: ProjectFile; bindings: FileBindingInfo[]; selected: Set<string> } | null>(null);
  const [relinkModal, setRelinkModal] = useState<{ file: ProjectFile; targetFileId: string } | null>(null);

  // Hidden tab filter & multi-select
  const [hiddenQuery, setHiddenQuery] = useState('');
  const [hiddenKind, setHiddenKind] = useState<'all' | WorkspaceContentSummary['kind']>('all');
  const [selectedHiddenIds, setSelectedHiddenIds] = useState<Set<string>>(new Set());

  // Trash dialogs
  const [restoreConflict, setRestoreConflict] = useState<{ item: TrashItem; path: string } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState<{ all: boolean; item?: TrashItem } | null>(null);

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

  // Prune selections when items change
  useEffect(() => {
    const validObj = new Set(contents.map(c => c.objectId));
    setSelectedObjectIds(prev => {
      const next = new Set([...prev].filter(id => validObj.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [contents]);

  useEffect(() => {
    const validHidden = new Set(props.hiddenNodes.map(n => n.instanceId));
    setSelectedHiddenIds(prev => {
      const next = new Set([...prev].filter(id => validHidden.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [props.hiddenNodes]);

  const visibleContents = useMemo(() => {
    const q = contentQuery.trim().toLowerCase();
    return contents
      .filter(item => {
        // Hidden-only contents belong in the Hidden panel (not misclassified as unplaced).
        if (item.placementState === 'hidden') return false;
        if (contentKind !== 'all' && item.kind !== contentKind) return false;
        if (contentOrigin !== 'all' && (item.origin ?? 'unknown') !== contentOrigin) return false;
        if (contentState !== 'all') {
          const st = item.placementState ?? (item.placedCount > 0 ? 'placed' : 'unplaced');
          if (st !== contentState) return false;
        }
        if (q) {
          const haystack = `${item.title} ${item.text} ${item.url ?? ''} ${item.primaryFile?.path ?? ''}`.toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (contentSort === 'name-asc') return (a.title || '').localeCompare(b.title || '');
        if (contentSort === 'name-desc') return (b.title || '').localeCompare(a.title || '');
        const ta = a.updatedAt ?? a.sortOrder ?? 0;
        const tb = b.updatedAt ?? b.sortOrder ?? 0;
        return contentSort === 'time-asc' ? ta - tb || a.objectId.localeCompare(b.objectId) : tb - ta || b.objectId.localeCompare(a.objectId);
      });
  }, [contents, contentQuery, contentKind, contentOrigin, contentState, contentSort]);

  const hasContentFilters =
    Boolean(contentQuery.trim()) || contentKind !== 'all' || contentOrigin !== 'all' || contentState !== 'all';

  const treeEntries = useMemo(
    () => buildFileTree(files, directories, collapsedDirs, fileQuery, fileSort),
    [files, directories, collapsedDirs, fileQuery, fileSort]
  );

  const filteredHidden = useMemo(() => {
    const q = hiddenQuery.trim().toLowerCase();
    return props.hiddenNodes.filter(n => {
      if (hiddenKind !== 'all' && n.kind !== hiddenKind) return false;
      if (q && !`${n.content.title} ${n.content.text}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [props.hiddenNodes, hiddenQuery, hiddenKind]);

  if (!open) return null;

  const isBusy = busy || opBusy;
  const mediaUrl = (variant: string) =>
    source && `morpho-asset://${source.kind === 'asset' ? variant : `${source.kind}-${variant}`}/${projectId}/${source.id}${variant === 'page' ? `/${page}` : ''}`;

  const toggleObjectSelect = (id: string) =>
    setSelectedObjectIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleFileKey = (key: string) =>
    setSelectedFileKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const selectedFileTargets = (): FileTarget[] => {
    const targets: FileTarget[] = [];
    for (const key of selectedFileKeys) {
      if (key.startsWith('file:')) targets.push({ kind: 'file', fileId: key.slice(5) });
      else if (key.startsWith('dir:')) targets.push({ kind: 'directory', path: key.slice(4) });
    }
    return targets;
  };

  async function runAssetOp(request: AssetRequest, successText?: string) {
    setOpBusy(true);
    setPanelFeedback('');
    try {
      const r = await window.morpho.asset(request);
      if (!r.ok) {
        if (r.saveFailed) onSaveFailure(r.error);
        const detail = r.protectedItems?.length
          ? `${r.error}（受保护项：${r.protectedItems.map(p => `${p.title}：${p.reasons.join('；')}`).join(' | ')}）`
          : r.error;
        setPanelFeedback(detail);
        onMessage(detail);
        return r;
      }
      if (r.value.files) onFilesUpdated(r.value.files, r.value.directories);
      if (r.value.trashItems) onTrashUpdated(r.value.trashItems);
      if (r.value.batchResults?.some(b => !b.ok)) {
        const failed = r.value.batchResults.filter(b => !b.ok).map(b => `${b.label}：${b.error}`).join('；');
        const okCount = r.value.batchResults.filter(b => b.ok).length;
        const msg = `已完成 ${okCount} 项，失败：${failed}`;
        setPanelFeedback(msg);
        onMessage(msg);
      } else if (successText) {
        setPanelFeedback(successText);
      }
      return r;
    } catch (e) {
      const msg = String(e);
      setPanelFeedback(msg);
      onMessage(msg);
      return { ok: false as const, error: msg };
    } finally {
      setOpBusy(false);
    }
  }

  async function openDetailsForContent(item: WorkspaceContentSummary) {
    setDetailContent({ item, data: null });
    const r = await window.morpho.project({
      type: 'details',
      projectId,
      objectId: item.objectId,
      revisionId: item.headRevisionId
    });
    if (r.ok && r.value.details) setDetailContent({ item, data: r.value.details });
    else setDetailContent({ item, data: null, error: r.ok ? '详情不可用' : r.error.message });
  }

  async function openAdoptDialog(file: ProjectFile) {
    setOpBusy(true);
    setPanelFeedback('');
    try {
      const r = await window.morpho.asset({ type: 'fileBindings', projectId, fileId: file.id });
      if (!r.ok) {
        setPanelFeedback(r.error);
        onMessage(r.error);
        return;
      }
      const bindings = r.value.bindings ?? [];
      setAdoptModal({ file, bindings, selected: new Set(bindings.map(b => b.objectId)) });
    } finally {
      setOpBusy(false);
    }
  }

  async function submitAdopt() {
    if (!adoptModal) return;
    const targets: AdoptObjectTarget[] = adoptModal.bindings
      .filter(b => adoptModal.selected.has(b.objectId))
      .map(b => ({ objectId: b.objectId, expectedRowVersion: b.rowVersion }));
    const res = await runAssetOp({ type: 'adoptVersion', projectId, fileId: adoptModal.file.id, targets });
    if (res.ok) {
      const adopted = res.value.adoptedObjectIds?.length ?? 0;
      const remaining = res.value.remainingObjectIds?.length ?? 0;
      const msg =
        adoptModal.bindings.length === 0
          ? `已确认当前文件版本：${adoptModal.file.path}`
          : remaining > 0
            ? `已为 ${adopted} 个内容采用新版，另有 ${remaining} 个内容仍保持旧版`
            : `已为 ${adopted} 个内容采用新版`;
      setPanelFeedback(msg);
      onMessage(msg);
      setAdoptModal(null);
      await onReloadCanvas();
    }
  }

  async function submitRelinkProjectFile() {
    if (!relinkModal || !relinkModal.targetFileId) return;
    const res = await runAssetOp({
      type: 'relinkFile',
      projectId,
      fileId: relinkModal.file.id,
      targetFileId: relinkModal.targetFileId
    });
    if (res.ok) {
      const msg = res.value.sameBytes
        ? '已重新关联并恢复同一固定字节资产位置'
        : '已重新关联为新可变源版本（历史固定版本保持不变）';
      setPanelFeedback(msg);
      onMessage(msg);
      setRelinkModal(null);
      await onReloadCanvas();
    }
  }

  async function submitRelinkExternal() {
    if (!relinkModal) return;
    setOpBusy(true);
    setPanelFeedback('');
    try {
      const res = await window.morpho.relinkExternalFile({ projectId, fileId: relinkModal.file.id });
      if (res === null) return; // Cancelled -> zero DB/disk changes
      if (!res.ok) {
        if (res.saveFailed) onSaveFailure(res.error);
        setPanelFeedback(res.error);
        onMessage(res.error);
        return;
      }
      if (res.value.files) onFilesUpdated(res.value.files, res.value.directories);
      const msg = res.value.sameBytes
        ? '已导入并恢复同一固定字节资产位置'
        : '已导入并关联为新可变源版本（历史固定版本保持不变）';
      setPanelFeedback(msg);
      onMessage(msg);
      setRelinkModal(null);
      await onReloadCanvas();
    } finally {
      setOpBusy(false);
    }
  }

  async function handleTrashTargets(targets: TrashTarget[]) {
    const res = await runAssetOp({ type: 'trashEntries', projectId, targets }, '已移入项目回收站');
    if (res.ok) {
      setSelectedFileKeys(new Set());
      setSelectedObjectIds(new Set());
      await onReloadCanvas();
    }
  }

  async function handleRestoreTrash(item: TrashItem, destinationPath?: string) {
    setOpBusy(true);
    setPanelFeedback('');
    try {
      const r = await window.morpho.asset({
        type: 'restoreTrash',
        projectId,
        trashId: item.id,
        ...(destinationPath ? { destinationPath } : {})
      });
      if (!r.ok) {
        if (r.conflict && r.suggestedPath) {
          setRestoreConflict({ item, path: r.suggestedPath });
          setPanelFeedback(r.error);
          return;
        }
        if (r.saveFailed) onSaveFailure(r.error);
        setPanelFeedback(r.error);
        onMessage(r.error);
        return;
      }
      setRestoreConflict(null);
      if (r.value.files) onFilesUpdated(r.value.files, r.value.directories);
      if (r.value.trashItems) onTrashUpdated(r.value.trashItems);
      const noteText = r.value.notes?.length ? `（${r.value.notes.join('；')}）` : '';
      const msg = `已还原「${item.title}」${noteText}`;
      setPanelFeedback(msg);
      onMessage(msg);
      await onReloadCanvas();
    } finally {
      setOpBusy(false);
    }
  }

  async function handleConfirmPurge() {
    if (!confirmPurge) return;
    const req: AssetRequest = confirmPurge.all
      ? { type: 'purgeTrash', projectId, all: true }
      : { type: 'purgeTrash', projectId, trashIds: confirmPurge.item ? [confirmPurge.item.id] : [] };
    setConfirmPurge(null);
    const res = await runAssetOp(req);
    if (res.ok) {
      const purged = res.value.purgedIds?.length ?? 0;
      const prot = res.value.protectedItems ?? [];
      const failed = res.value.failedItems ?? [];
      const parts: string[] = [];
      if (purged > 0) parts.push(`已永久删除 ${purged} 项`);
      if (prot.length > 0) parts.push(`保留 ${prot.length} 项受保护条目（${prot.map(p => `${p.title}：${p.reasons.join('、')}`).join('；')}）`);
      if (failed.length > 0) parts.push(`失败 ${failed.length} 项（${failed.map(f => `${f.title}：${f.error}`).join('；')}）`);
      const msg = parts.join('；') || '没有可清理的条目';
      setPanelFeedback(msg);
      onMessage(msg);
    }
  }

  async function runShell(action: 'open' | 'folder' | 'copyPath', target: FileTarget) {
    try {
      await window.morpho.fileShellAction({ projectId, action, target });
      if (action === 'copyPath') setPanelFeedback('已复制路径');
    } catch (e) {
      const msg = String(e);
      setPanelFeedback(msg);
      onMessage(msg);
    }
  }

  const activeContentCount = contents.filter(c => c.placementState !== 'hidden').length;

  return (
    <aside className="m-side-panel m-resources-panel" aria-label="项目资料" data-testid="resources-panel">
      <div className="m-panel-header">
        <strong>项目资源</strong>
        <button type="button" className="m-btn-sm" onClick={onClose}>收起</button>
      </div>
      <div className="m-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'contents'} className={tab === 'contents' ? 'is-active' : ''} onClick={() => setTab('contents')}>
          内容 ({activeContentCount})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'files'} className={tab === 'files' ? 'is-active' : ''} onClick={() => setTab('files')}>
          文件 ({files.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'hidden'} className={tab === 'hidden' ? 'is-active' : ''} onClick={() => setTab('hidden')}>
          隐藏 ({props.hiddenNodes.length})
        </button>
      </div>

      {panelFeedback && <p className="m-resource-feedback" role="status">{panelFeedback}</p>}

      {tab === 'contents' && (
        <div className="m-panel-body">
          <div className="m-resource-controls" data-focus-panel>
            <input
              type="search"
              aria-label="搜索内容"
              placeholder="搜索名称、正文或路径…"
              value={contentQuery}
              onChange={e => setContentQuery(e.target.value)}
            />
            <div className="actions">
              <select aria-label="内容排序" value={contentSort} onChange={e => setContentSort(e.target.value as typeof contentSort)}>
                <option value="time-desc">时间：新到旧</option>
                <option value="time-asc">时间：旧到新</option>
                <option value="name-asc">名称：A→Z</option>
                <option value="name-desc">名称：Z→A</option>
              </select>
              <button type="button" className="m-btn-sm" onClick={() => setContentView(v => v === 'list' ? 'grid' : 'list')}>
                {contentView === 'list' ? '网格视图' : '列表视图'}
              </button>
            </div>
            <div className="actions m-filter-row" role="group" aria-label="类型筛选">
              {(['all', 'image', 'document', 'topic', 'link', 'deliverable'] as const).map(k => (
                <button
                  key={k}
                  type="button"
                  className={`m-btn-sm${contentKind === k ? ' is-active' : ''}`}
                  onClick={() => setContentKind(k)}
                >
                  {k === 'all' ? '全部' : kindLabel[k]}
                </button>
              ))}
            </div>
            <div className="actions m-filter-row">
              <select aria-label="来源筛选" value={contentOrigin} onChange={e => setContentOrigin(e.target.value as typeof contentOrigin)}>
                <option value="all">全部来源</option>
                <option value="import">导入</option>
                <option value="ai">AI 生成</option>
                <option value="manual">手动创建</option>
                <option value="unknown">未知来源</option>
              </select>
              <select aria-label="画布状态筛选" value={contentState} onChange={e => setContentState(e.target.value as typeof contentState)}>
                <option value="all">全部画布状态</option>
                <option value="placed">已上画布</option>
                <option value="unplaced">未上画布</option>
                <option value="removed">已移出</option>
              </select>
              {hasContentFilters && (
                <button
                  type="button"
                  className="m-btn-sm"
                  onClick={() => {
                    setContentQuery('');
                    setContentKind('all');
                    setContentOrigin('all');
                    setContentState('all');
                  }}
                >
                  清除筛选
                </button>
              )}
            </div>
          </div>

          {selectedObjectIds.size > 0 && (
            <div className="actions m-batch-bar" data-testid="content-batch-bar">
              <span>已选 {selectedObjectIds.size} 项</span>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => {
                  const chosen = contents.filter(c => selectedObjectIds.has(c.objectId));
                  void onPlaceContents(chosen);
                }}
              >
                批量放上画布
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => void handleTrashTargets([...selectedObjectIds].map(objectId => ({ kind: 'object', objectId })))}
              >
                移入回收站
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedObjectIds(new Set())}>取消选择</button>
            </div>
          )}

          {detailContent && (
            <div className="m-reader-box" data-focus-panel data-testid="resource-object-details">
              <div className="m-panel-header">
                <strong>内容详情 · {detailContent.item.title || '未命名'}</strong>
                <button type="button" className="m-btn-sm" onClick={() => setDetailContent(null)}>关闭详情</button>
              </div>
              {detailContent.error && <p role="alert">{detailContent.error}</p>}
              <p className="m-muted">
                类型：{kindLabel[detailContent.item.kind]} · 来源：{originLabel[detailContent.item.origin ?? 'unknown']} ·
                状态：{detailContent.item.placementState === 'placed' ? `画布中 (${detailContent.item.visiblePlacedCount ?? detailContent.item.placedCount})` : detailContent.item.placementState === 'removed' ? '已移出' : '未上画布'}
              </p>
              <p className="m-muted">当前修订：{detailContent.item.headRevisionId}</p>
              {detailContent.item.primaryFile && <p className="m-muted">关联文件：{detailContent.item.primaryFile.path}（{detailContent.item.primaryFile.status}）</p>}
              {detailContent.data && (
                <div className="m-muted">
                  {detailContent.data.bytes != null && <p>字节数：{detailContent.data.bytes}</p>}
                  <p>上游来源：{detailContent.data.upstream.length ? detailContent.data.upstream.map(u => u.title).join('、') : '无'}</p>
                  <p>衍生使用：{detailContent.data.downstream.length ? detailContent.data.downstream.map(d => d.title).join('、') : '无'}</p>
                </div>
              )}
            </div>
          )}

          <ul
            className={`m-resource-list${contentView === 'grid' ? ' is-grid' : ''}`}
            aria-label="项目内容列表"
            data-testid="workspace-contents-list"
            data-view={contentView}
          >
            {visibleContents.length === 0 && <li className="m-muted">{hasContentFilters ? '没有匹配筛选条件的内容。' : '暂无项目内容对象。'}</li>}
            {visibleContents.map(item => {
              const isSelected = selectedObjectIds.has(item.objectId);
              const st = item.placementState ?? (item.placedCount > 0 ? 'placed' : 'unplaced');
              const stateText =
                st === 'placed'
                  ? `画布中 (${item.placedCount})`
                  : st === 'removed'
                    ? '已移出'
                    : '未上画布';
              const thumbUrl =
                item.kind === 'image'
                  ? item.primaryAsset && item.primaryAsset.ownership === 'morpho_output'
                    ? `morpho-asset://thumb/${projectId}/${item.primaryAsset.id}`
                    : item.primaryFile
                      ? `morpho-asset://file-thumb/${projectId}/${item.primaryFile.id}`
                      : item.primaryAsset
                        ? `morpho-asset://thumb/${projectId}/${item.primaryAsset.id}`
                        : null
                  : null;
              return (
                <li
                  key={item.objectId}
                  data-testid="workspace-object"
                  data-object-id={item.objectId}
                  draggable
                  onDragStart={e => {
                    const dragIds = isSelected && selectedObjectIds.size > 1 ? [...selectedObjectIds] : [item.objectId];
                    e.dataTransfer.setData('application/x-morpho-object', item.objectId);
                    e.dataTransfer.setData('application/x-morpho-objects', JSON.stringify(dragIds));
                  }}
                >
                  <div className="m-resource-meta">
                    <input
                      type="checkbox"
                      aria-label={`选择内容 ${item.title || '未命名'}`}
                      checked={isSelected}
                      onChange={() => toggleObjectSelect(item.objectId)}
                    />
                    <span className="m-badge">{kindLabel[item.kind]}</span>
                    {item.origin && item.origin !== 'unknown' && <span className="m-badge">{originLabel[item.origin]}</span>}
                    <strong>{item.title || '未命名'}</strong>
                    <span className={st !== 'placed' ? 'm-badge is-warn' : 'm-meta'}>{stateText}</span>
                    {item.primaryFile?.status === 'changed' && <span className="m-badge is-warn">已更新</span>}
                    {item.primaryFile?.status === 'missing' && <span className="m-badge is-warn">缺失</span>}
                  </div>
                  {contentView === 'grid' && thumbUrl && (
                    <img className="m-resource-thumb" src={thumbUrl} alt={item.title || '缩略图'} />
                  )}
                  {item.text && <p className="m-content-snippet">{item.text}</p>}
                  {renamingObject?.item.objectId === item.objectId && (
                    <div className="actions" data-focus-panel>
                      <input
                        aria-label="新显示名称"
                        value={renamingObject.value}
                        onChange={e => setRenamingObject({ item, value: e.target.value })}
                      />
                      <button
                        type="button"
                        className="m-btn-sm m-btn-primary"
                        disabled={isBusy}
                        onClick={() => {
                          const next = renamingObject.value;
                          void onRenameContent(item, next).then(ok => {
                            if (ok) setRenamingObject(null);
                          });
                        }}
                      >
                        保存名称
                      </button>
                      <button type="button" className="m-btn-sm" onClick={() => setRenamingObject(null)}>取消</button>
                    </div>
                  )}
                  <div className="actions">
                    {(item.kind === 'image' || item.kind === 'document') && (item.primaryFile || item.primaryAsset) && (
                      <button
                        type="button"
                        className="m-btn-sm"
                        onClick={() => {
                          const s: Source = item.primaryFile
                            ? { kind: 'file', id: item.primaryFile.id }
                            : { kind: 'asset', id: item.primaryAsset!.id };
                          setTab('files');
                          setSource(s);
                          setPage(1);
                          void readAsset({ type: 'read', projectId, source: s, start: 1, count: 1 });
                        }}
                      >
                        {item.kind === 'document' ? '阅读' : '预览'}
                      </button>
                    )}
                    {item.kind === 'deliverable' && (
                      <button type="button" className="m-btn-sm" onClick={() => void onPreviewDeliverable(item)}>安全预览</button>
                    )}
                    {item.kind === 'link' && item.url && (
                      <button type="button" className="m-btn-sm" onClick={() => onOpenExternal(item.url!)}>打开链接</button>
                    )}
                    {(item.visiblePlacedCount ?? item.placedCount) > 0 && (
                      <button type="button" className="m-btn-sm" onClick={() => props.onLocateObject(item.objectId)}>定位摆放</button>
                    )}
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onPlaceContent(item)}>
                      {item.placedCount === 0 ? '重新放上画布' : '放置独立副本'}
                    </button>
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onCopyContent(item)}>独立复制</button>
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setRenamingObject({ item, value: item.title })}>重命名</button>
                    <button type="button" className="m-btn-sm" onClick={() => void openDetailsForContent(item)}>详情</button>
                    <button
                      type="button"
                      className="m-btn-sm"
                      disabled={item.kind === 'deliverable'}
                      onClick={() =>
                        onAskAi([
                          {
                            key: `${item.objectId}:${item.headRevisionId}:object`,
                            objectId: item.objectId,
                            kind: item.kind,
                            title: item.title || '未命名',
                            revisionId: item.headRevisionId,
                            isFixedRevision: false,
                            ...(item.primaryAsset ? { assetId: item.primaryAsset.id } : {}),
                            ...(item.primaryFile ? { fileId: item.primaryFile.id } : {})
                          }
                        ])
                      }
                    >
                      问 AI
                    </button>
                    <button
                      type="button"
                      className="m-btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleTrashTargets([{ kind: 'object', objectId: item.objectId }])}
                    >
                      移入回收站
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {tab === 'files' && (
        <div className="m-panel-body">
          <div className="actions">
            <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onRefreshFiles()}>刷新文件</button>
            <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void onImportFiles()}>导入资料</button>
            <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setNewFolderModal({ parentDir: '', name: '' })}>新建文件夹</button>
          </div>
          <div className="m-resource-controls" data-focus-panel>
            <input
              type="search"
              aria-label="搜索文件"
              placeholder="搜索文件名或路径…"
              value={fileQuery}
              onChange={e => setFileQuery(e.target.value)}
            />
            <select aria-label="文件排序" value={fileSort} onChange={e => setFileSort(e.target.value as typeof fileSort)}>
              <option value="path">按路径排序</option>
              <option value="mtime">按修改时间排序</option>
              <option value="size">按文件大小排序</option>
            </select>
          </div>
          {isBusy && <p className="m-muted">正在处理资料…</p>}
          {error && <p role="alert">{error}</p>}
          {fileWarnings.map((w, i) => (
            <p key={i} role="status" className="m-badge is-warn">{w}</p>
          ))}

          {selectedFileKeys.size > 0 && (
            <div className="actions m-batch-bar" data-testid="file-batch-bar">
              <span>已选 {selectedFileKeys.size} 项</span>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => {
                  const chosen = files.filter(f => selectedFileKeys.has(`file:${f.id}`));
                  if (chosen.length) void onPlaceFiles(chosen);
                }}
              >
                放到画布
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => setMoveModal({ targets: selectedFileTargets(), destinationDir: '' })}
              >
                移动
              </button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy}
                onClick={() => void handleTrashTargets(selectedFileTargets())}
              >
                移入回收站
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedFileKeys(new Set())}>取消选择</button>
            </div>
          )}

          {newFolderModal && (
            <div className="m-reader-box" data-focus-panel data-testid="create-folder-box">
              <strong>新建文件夹{newFolderModal.parentDir ? `（位于 ${newFolderModal.parentDir}/）` : '（项目根目录）'}</strong>
              <input
                aria-label="文件夹名称"
                placeholder="输入文件夹名称"
                value={newFolderModal.name}
                onChange={e => setNewFolderModal({ ...newFolderModal, name: e.target.value })}
              />
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm m-btn-primary"
                  disabled={isBusy || !newFolderModal.name.trim()}
                  onClick={() =>
                    void runAssetOp(
                      { type: 'createFolder', projectId, parentDir: newFolderModal.parentDir, name: newFolderModal.name },
                      `已创建文件夹 ${newFolderModal.name}`
                    ).then(r => { if (r.ok) setNewFolderModal(null); })
                  }
                >
                  确认新建
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setNewFolderModal(null)}>取消</button>
              </div>
            </div>
          )}

          {renameModal && (
            <div className="m-reader-box" data-focus-panel data-testid="rename-entry-box">
              <strong>重命名：{renameModal.currentName}</strong>
              <input
                aria-label="新名称"
                value={renameModal.value}
                onChange={e => setRenameModal({ ...renameModal, value: e.target.value })}
              />
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm m-btn-primary"
                  disabled={isBusy || !renameModal.value.trim()}
                  onClick={() =>
                    void runAssetOp(
                      { type: 'renameEntry', projectId, target: renameModal.target, newName: renameModal.value },
                      `已重命名为 ${renameModal.value}`
                    ).then(async r => {
                      if (r.ok) {
                        setRenameModal(null);
                        await onReloadCanvas();
                      }
                    })
                  }
                >
                  确认重命名
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setRenameModal(null)}>取消</button>
              </div>
            </div>
          )}

          {moveModal && (
            <div className="m-reader-box" data-focus-panel data-testid="move-entries-box">
              <strong>移动 {moveModal.targets.length} 项到目标目录</strong>
              <select
                aria-label="目标目录"
                value={moveModal.destinationDir}
                onChange={e => setMoveModal({ ...moveModal, destinationDir: e.target.value })}
              >
                <option value="">/（项目根目录）</option>
                {directories.map(d => (
                  <option key={d} value={d}>{d}/</option>
                ))}
              </select>
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm m-btn-primary"
                  disabled={isBusy}
                  onClick={() =>
                    void runAssetOp(
                      { type: 'moveEntries', projectId, targets: moveModal.targets, destinationDir: moveModal.destinationDir },
                      '移动完成'
                    ).then(async r => {
                      if (r.ok) {
                        setMoveModal(null);
                        setSelectedFileKeys(new Set());
                        await onReloadCanvas();
                      }
                    })
                  }
                >
                  确认移动
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setMoveModal(null)}>取消</button>
              </div>
            </div>
          )}

          {adoptModal && (
            <div className="m-reader-box" data-focus-panel data-testid="adopt-version-box">
              <strong>采用新版：{adoptModal.file.path}</strong>
              {adoptModal.bindings.length === 0 ? (
                <p className="m-muted">此文件尚未关联画布内容对象，确认后仅更新文件索引状态为当前版本（不会自动铺画布）。</p>
              ) : (
                <>
                  <p className="m-muted">选择要采用新版的内容对象（固定历史摆放与其他副本不会被静默改写）：</p>
                  <ul className="m-compact-list">
                    {adoptModal.bindings.map(b => (
                      <li key={b.objectId}>
                        <label>
                          <input
                            type="checkbox"
                            checked={adoptModal.selected.has(b.objectId)}
                            onChange={e => {
                              const next = new Set(adoptModal.selected);
                              if (e.target.checked) next.add(b.objectId);
                              else next.delete(b.objectId);
                              setAdoptModal({ ...adoptModal, selected: next });
                            }}
                          />
                          {b.title || kindLabel[b.kind]} · {b.hasOldBytes ? '旧版快照可读' : '外部已覆盖且无旧版快照，旧版字节不可读'}
                        </label>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <div className="actions">
                <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void submitAdopt()}>
                  确认采用新版
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setAdoptModal(null)}>取消</button>
              </div>
            </div>
          )}

          {relinkModal && (
            <div className="m-reader-box" data-focus-panel data-testid="relink-file-box">
              <strong>重新关联缺失文件：{relinkModal.file.path}</strong>
              <p className="m-muted">相同固定字节将恢复原固定资产可读位置；不同字节作为新可变源版本处理，历史固定版本保持不变。</p>
              <select
                aria-label="选择项目内文件"
                value={relinkModal.targetFileId}
                onChange={e => setRelinkModal({ ...relinkModal, targetFileId: e.target.value })}
              >
                <option value="">选择项目内已有文件…</option>
                {files
                  .filter(f => f.id !== relinkModal.file.id && f.status !== 'missing')
                  .map(f => (
                    <option key={f.id} value={f.id}>{f.path}</option>
                  ))}
              </select>
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm m-btn-primary"
                  disabled={isBusy || !relinkModal.targetFileId}
                  onClick={() => void submitRelinkProjectFile()}
                >
                  关联所选项目文件
                </button>
                <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void submitRelinkExternal()}>
                  从外部导入并关联
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setRelinkModal(null)}>取消</button>
              </div>
            </div>
          )}

          <ul className="m-compact-list" aria-label="导入结果">
            {imports.map((r, i) => (
              <li key={i}>{r.ok ? `导入成功：${r.value.file?.path ?? r.value.asset?.path}` : `导入失败：${r.error}`}</li>
            ))}
          </ul>

          <ul className="m-resource-list" aria-label="项目文件列表" data-testid="project-files-list">
            {treeEntries.length === 0 && <li className="m-muted">暂无项目文件，可点击「导入资料」或直接拖入画布。</li>}
            {treeEntries.map(entry => {
              if (entry.kind === 'directory') {
                const key = `dir:${entry.path}`;
                const isCollapsed = collapsedDirs.has(entry.path);
                return (
                  <li
                    key={key}
                    data-testid="project-dir-entry"
                    data-dir-path={entry.path}
                    style={{ paddingLeft: `${8 + entry.depth * 14}px` }}
                    draggable
                    onDragStart={e => {
                      e.dataTransfer.setData('application/x-morpho-folder', entry.path);
                    }}
                  >
                    <div className="m-resource-meta">
                      <input
                        type="checkbox"
                        aria-label={`选择目录 ${entry.path}`}
                        checked={selectedFileKeys.has(key)}
                        onChange={() => toggleFileKey(key)}
                      />
                      <button
                        type="button"
                        className="m-btn-sm"
                        aria-label={isCollapsed ? `展开目录 ${entry.path}` : `折叠目录 ${entry.path}`}
                        onClick={() =>
                          setCollapsedDirs(prev => {
                            const next = new Set(prev);
                            if (next.has(entry.path)) next.delete(entry.path);
                            else next.add(entry.path);
                            return next;
                          })
                        }
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </button>
                      <strong>{entry.name}/</strong>
                      {entry.empty && <small className="m-muted">空目录</small>}
                    </div>
                    <div className="actions">
                      <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onPlaceFolder(entry.path)}>放上画布</button>
                      <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setNewFolderModal({ parentDir: entry.path, name: '' })}>新建子目录</button>
                      <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setRenameModal({ target: { kind: 'directory', path: entry.path }, currentName: entry.name, value: entry.name })}>重命名</button>
                      <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setMoveModal({ targets: [{ kind: 'directory', path: entry.path }], destinationDir: '' })}>移动</button>
                      <button type="button" className="m-btn-sm" onClick={() => void runShell('copyPath', { kind: 'directory', path: entry.path })}>复制路径</button>
                      <button type="button" className="m-btn-sm" onClick={() => void runShell('folder', { kind: 'directory', path: entry.path })}>打开目录</button>
                      <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void handleTrashTargets([{ kind: 'directory', path: entry.path }])}>移入回收站</button>
                    </div>
                  </li>
                );
              }

              const f = entry.file;
              const key = `file:${f.id}`;
              const isSelected = selectedFileKeys.has(key);
              const readable = isReadableFile(f);
              return (
                <li
                  key={f.id}
                  data-file-id={f.id}
                  data-file-path={f.path}
                  style={{ paddingLeft: `${8 + entry.depth * 14}px` }}
                  draggable={f.status !== 'missing'}
                  onDragStart={e => {
                    const selectedIds = isSelected
                      ? [...selectedFileKeys].filter(k => k.startsWith('file:')).map(k => k.slice(5))
                      : [f.id];
                    e.dataTransfer.setData('application/x-morpho-file', f.id);
                    e.dataTransfer.setData('application/x-morpho-files', JSON.stringify(selectedIds));
                  }}
                >
                  <div className="m-resource-meta">
                    <input
                      type="checkbox"
                      aria-label={`选择文件 ${f.path}`}
                      checked={isSelected}
                      onChange={() => toggleFileKey(key)}
                    />
                    <strong>{f.path}</strong>{' · '}
                    {f.status === 'changed' && <span className="m-badge is-warn">已更新</span>}
                    {f.status === 'missing' && <span className="m-badge is-warn">缺失</span>}
                    <small>{f.bytes} bytes</small>
                  </div>
                  <div className="actions">
                    <button type="button" className="m-btn-sm" disabled={isBusy || f.status === 'missing'} onClick={() => void onPlaceFile(f)}>放上画布</button>
                    {readable && (
                      <button
                        type="button"
                        className="m-btn-sm"
                        disabled={readerBusy || f.status === 'missing'}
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
                    {readable && (
                      <button type="button" className="m-btn-sm" disabled={isBusy || f.status === 'missing'} onClick={() => onAskAiFile(f)}>
                        问 AI
                      </button>
                    )}
                    {f.status === 'changed' && (
                      <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void openAdoptDialog(f)}>
                        采用新版
                      </button>
                    )}
                    {f.status === 'missing' && (
                      <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => setRelinkModal({ file: f, targetFileId: '' })}>
                        重新关联
                      </button>
                    )}
                    {f.status !== 'missing' && (
                      <>
                        <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setRenameModal({ target: { kind: 'file', fileId: f.id }, currentName: f.name, value: f.name })}>重命名</button>
                        <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => setMoveModal({ targets: [{ kind: 'file', fileId: f.id }], destinationDir: '' })}>移动</button>
                        <button type="button" className="m-btn-sm" onClick={() => void runShell('copyPath', { kind: 'file', fileId: f.id })}>复制路径</button>
                        {isOpenableFile(f) && (
                          <button type="button" className="m-btn-sm" onClick={() => void runShell('open', { kind: 'file', fileId: f.id })}>打开原文件</button>
                        )}
                        <button type="button" className="m-btn-sm" onClick={() => void runShell('folder', { kind: 'file', fileId: f.id })}>打开所在目录</button>
                      </>
                    )}
                    <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void handleTrashTargets([{ kind: 'file', fileId: f.id }])}>移入回收站</button>
                  </div>
                </li>
              );
            })}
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

      {tab === 'hidden' && (
        <div className="m-panel-body">
          <div className="m-resource-controls" data-focus-panel>
            <input
              type="search"
              aria-label="筛选隐藏对象"
              placeholder="筛选隐藏内容…"
              value={hiddenQuery}
              onChange={e => setHiddenQuery(e.target.value)}
            />
            <select aria-label="隐藏对象类型" value={hiddenKind} onChange={e => setHiddenKind(e.target.value as typeof hiddenKind)}>
              <option value="all">全部类型</option>
              {(['image', 'document', 'topic', 'link', 'deliverable'] as const).map(k => (
                <option key={k} value={k}>{kindLabel[k]}</option>
              ))}
            </select>
          </div>
          {selectedHiddenIds.size > 0 && (
            <div className="actions m-batch-bar">
              <span>已选 {selectedHiddenIds.size} 项</span>
              <button
                type="button"
                className="m-btn-sm m-btn-primary"
                disabled={isBusy}
                onClick={() => {
                  const chosen = props.hiddenNodes.filter(n => selectedHiddenIds.has(n.instanceId));
                  void props.onRestoreBatch(chosen).then(() => setSelectedHiddenIds(new Set()));
                }}
              >
                批量原位恢复
              </button>
              <button type="button" className="m-btn-sm" onClick={() => setSelectedHiddenIds(new Set())}>取消选择</button>
            </div>
          )}
          <ul className="m-resource-list" aria-label="已隐藏对象列表" data-testid="hidden-nodes-list">
            {filteredHidden.length === 0 && <li className="m-muted">暂无隐藏对象。</li>}
            {filteredHidden.map(n => (
              <li key={n.instanceId}>
                <div className="m-resource-meta">
                  <input
                    type="checkbox"
                    aria-label={`选择隐藏项 ${n.content.title || '未命名'}`}
                    checked={selectedHiddenIds.has(n.instanceId)}
                    onChange={() =>
                      setSelectedHiddenIds(prev => {
                        const next = new Set(prev);
                        if (next.has(n.instanceId)) next.delete(n.instanceId);
                        else next.add(n.instanceId);
                        return next;
                      })
                    }
                  />
                  <span className="m-badge">{kindLabel[n.kind]}</span>
                  <strong>{n.content.title || '未命名'}</strong>
                </div>
                <div className="actions">
                  <button type="button" className="m-btn-sm" onClick={() => void props.onRestore(n, false)}>原位恢复</button>
                  <button type="button" className="m-btn-sm" onClick={() => void props.onRestore(n, true)}>恢复并定位</button>
                  {n.kind !== 'deliverable' && <button type="button" className="m-btn-sm" onClick={() => onAskAi([toExplicitAiRef(n)])}>问 AI</button>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {tab === 'trash' && (
        <div className="m-panel-body" data-testid="trash-panel">
          <div className="m-panel-header">
            <strong>项目回收站 ({trashItems.length})</strong>
            <div className="actions">
              <button type="button" className="m-btn-sm" disabled={isBusy} onClick={() => void onRefreshTrash()}>刷新</button>
              <button
                type="button"
                className="m-btn-sm"
                disabled={isBusy || trashItems.length === 0}
                onClick={() => setConfirmPurge({ all: true })}
              >
                清空回收站
              </button>
            </div>
          </div>

          {confirmPurge && (
            <div className="m-reader-box" data-focus-panel data-testid="confirm-purge-box">
              <strong>
                {confirmPurge.all
                  ? `确认清空回收站？（共 ${trashItems.length} 项；受保护项将被保留并说明原因）`
                  : `确认永久删除「${confirmPurge.item?.title}」？此操作不可还原。`}
              </strong>
              <div className="actions">
                <button type="button" className="m-btn-sm m-btn-primary" disabled={isBusy} onClick={() => void handleConfirmPurge()}>
                  确认永久删除
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setConfirmPurge(null)}>取消</button>
              </div>
            </div>
          )}

          {restoreConflict && (
            <div className="m-reader-box" data-focus-panel data-testid="restore-conflict-box">
              <strong>还原路径冲突：{restoreConflict.item.originalPath}</strong>
              <p className="m-muted">原路径已存在文件，请指定新的项目内相对路径或取消：</p>
              <input
                aria-label="还原新路径"
                value={restoreConflict.path}
                onChange={e => setRestoreConflict({ ...restoreConflict, path: e.target.value })}
              />
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm m-btn-primary"
                  disabled={isBusy || !restoreConflict.path.trim()}
                  onClick={() => void handleRestoreTrash(restoreConflict.item, restoreConflict.path)}
                >
                  还原到新路径
                </button>
                <button type="button" className="m-btn-sm" onClick={() => setRestoreConflict(null)}>取消</button>
              </div>
            </div>
          )}

          <ul className="m-resource-list" aria-label="项目回收站列表" data-testid="trash-items-list">
            {trashItems.length === 0 && <li className="m-muted">项目回收站为空。</li>}
            {trashItems.map(item => (
              <li key={item.id} data-testid="trash-item" data-trash-id={item.id}>
                <div className="m-resource-meta">
                  <span className="m-badge">
                    {item.kind === 'object' ? (kindLabel[item.itemType as WorkspaceContentSummary['kind']] ?? item.itemType) : item.kind === 'directory' ? '文件夹' : item.itemType || '文件'}
                  </span>
                  <strong>{item.title}</strong>
                  <small className="m-muted">{new Date(item.deletedAt).toLocaleString()}</small>
                </div>
                {item.hasThumb && (
                  <img
                    className="m-resource-thumb"
                    src={`morpho-asset://trash-thumb/${projectId}/${item.id}`}
                    alt={`回收站缩略图 ${item.title}`}
                  />
                )}
                {item.originalPath && <p className="m-muted">原路径：{item.originalPath}</p>}
                {item.state === 'purge_failed' && (
                  <p role="alert">上次永久删除失败：{item.lastError ?? '请检查文件占用后重试'}</p>
                )}
                <div className="actions">
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={isBusy || item.state !== 'trashed'}
                    onClick={() => void handleRestoreTrash(item)}
                  >
                    还原
                  </button>
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={isBusy}
                    onClick={() => setConfirmPurge({ all: false, item })}
                  >
                    永久删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <footer className="m-panel-footer">
        <button
          type="button"
          className={`m-btn-sm${tab === 'trash' ? ' is-active' : ''}`}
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
    </aside>
  );
}
