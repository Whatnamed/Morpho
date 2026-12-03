import { useEffect, useState } from 'react';
import type {
  AdoptPreview,
  FileEntryRef,
  ProjectFile,
  ProtectionBlocker,
  TrashItem
} from '../../shared/assets';
import type { ObjectDetails, WorkspaceContentSummary } from '../../shared/projects';

function Modal({
  title,
  onCancel,
  children
}: {
  title: string;
  onCancel: () => void;
  children: React.ReactNode;
}) {
  return (
    <dialog
      className="m-project-dialog"
      aria-label={title}
      ref={(el) => {
        if (el && !el.open) el.showModal();
      }}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

export function NamePromptDialog({
  title,
  label,
  initial,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onCancel
}: {
  title: string;
  label: string;
  initial: string;
  confirmLabel: string;
  busy: boolean;
  error: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <Modal title={title} onCancel={onCancel}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) onConfirm(value.trim());
        }}
      >
        <label className="m-label">
          {label}
          <input
            autoFocus
            value={value}
            maxLength={200}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button type="submit" className="m-btn-sm m-btn-primary" disabled={busy || !value.trim()}>
            {confirmLabel}
          </button>
          <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
            取消
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function MoveDialog({
  items,
  directories,
  busy,
  error,
  onMove,
  onCancel
}: {
  items: FileEntryRef[];
  directories: string[];
  busy: boolean;
  error: string;
  onMove: (targetDir: string) => void;
  onCancel: () => void;
}) {
  const [targetDir, setTargetDir] = useState('');
  return (
    <Modal title="移动到文件夹" onCancel={onCancel}>
      <p className="m-muted">将 {items.length} 项移动到项目内的目标文件夹（不覆盖已有文件）。</p>
      <label className="m-label">
        目标文件夹
        <select
          aria-label="目标文件夹"
          value={targetDir}
          disabled={busy}
          onChange={(e) => setTargetDir(e.target.value)}
        >
          <option value="">（项目根目录）</option>
          {directories.map((dir) => (
            <option key={dir} value={dir}>
              {dir}
            </option>
          ))}
        </select>
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="m-btn-sm m-btn-primary" disabled={busy} onClick={() => onMove(targetDir)}>
          确认移动
        </button>
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </Modal>
  );
}

export function AdoptDialog({
  preview,
  initialObjectId,
  busy,
  error,
  onAdopt,
  onReadOldAsset,
  onCancel
}: {
  preview: AdoptPreview;
  initialObjectId?: string;
  busy: boolean;
  error: string;
  onAdopt: (targets: Array<{ objectId: string; expectedRowVersion: number }>) => void;
  onReadOldAsset: (assetId: string) => void;
  onCancel: () => void;
}) {
  const outdated = preview.boundObjects.filter((o) => !o.upToDate);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialObjectId
      ? [initialObjectId]
      : outdated.map((o) => o.objectId)
  );

  const toggle = (id: string) =>
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  return (
    <Modal title="采用文件新版" onCancel={onCancel}>
      <p>
        <strong>{preview.path}</strong> · {preview.bytes} bytes
        {preview.mime ? ` · ${preview.mime}` : ''}
      </p>
      {!preview.readable && <p role="alert">当前磁盘文件不可读：{preview.readError ?? '未知错误'}</p>}
      {preview.boundObjects.length === 0 ? (
        <p className="m-muted">该文件尚未关联任何活动内容对象。确认后仅更新文件索引状态，不自动放到画布。</p>
      ) : (
        <>
          <p className="m-muted">
            勾选本次要采用新版的内容对象（固定历史摆放、未勾选副本、既有冻结任务和历史会话不会被改写）：
          </p>
          <ul className="m-compact-list">
            {preview.boundObjects.map((obj) => (
              <li key={obj.objectId}>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy || obj.upToDate}
                    checked={selectedIds.includes(obj.objectId)}
                    onChange={() => toggle(obj.objectId)}
                  />{' '}
                  <strong>{obj.title}</strong> ({obj.kind}) ·{' '}
                  <span>{obj.upToDate ? '已是新版' : '待采用'}</span>
                </label>{' '}
                {obj.oldVersionAvailable && obj.oldAssetId ? (
                  <button
                    type="button"
                    className="m-btn-sm"
                    onClick={() => onReadOldAsset(obj.oldAssetId!)}
                  >
                    查看旧版快照
                  </button>
                ) : (
                  !obj.upToDate && <small className="m-muted">（原旧版字节已被外部覆盖，无可用快照）</small>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="m-btn-sm m-btn-primary"
          disabled={busy || !preview.readable || (preview.boundObjects.length > 0 && selectedIds.length === 0)}
          onClick={() => {
            const targets = preview.boundObjects
              .filter((o) => selectedIds.includes(o.objectId))
              .map((o) => ({ objectId: o.objectId, expectedRowVersion: o.rowVersion }));
            onAdopt(targets);
          }}
        >
          {preview.boundObjects.length === 0 ? '确认文件当前版本' : `采用新版 (${selectedIds.length})`}
        </button>
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </Modal>
  );
}

export function RelinkDialog({
  file,
  candidates,
  busy,
  error,
  onRelinkProjectFile,
  onRelinkExternal,
  onCancel
}: {
  file: ProjectFile;
  candidates: ProjectFile[];
  busy: boolean;
  error: string;
  onRelinkProjectFile: (targetFileId: string) => void;
  onRelinkExternal: () => void;
  onCancel: () => void;
}) {
  const [targetFileId, setTargetFileId] = useState(candidates[0]?.id ?? '');
  return (
    <Modal title="重新关联缺失文件" onCancel={onCancel}>
      <p>
        缺失源：<strong>{file.path}</strong>
      </p>
      <p className="m-muted">
        选择项目内已有文件，或导入外部文件重新绑定。仅字节完全一致时恢复原固定资产位置；不同字节会作为新版本处理并保留历史固定记录不变。
      </p>
      {candidates.length > 0 ? (
        <label className="m-label">
          选择项目内可用文件
          <select
            aria-label="项目内可用文件"
            value={targetFileId}
            disabled={busy}
            onChange={(e) => setTargetFileId(e.target.value)}
          >
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.path} ({c.bytes} bytes)
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="m-muted">当前项目内没有其他可用的普通文件，可直接从外部选择文件导入并关联。</p>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {candidates.length > 0 && (
          <button
            type="button"
            className="m-btn-sm m-btn-primary"
            disabled={busy || !targetFileId}
            onClick={() => onRelinkProjectFile(targetFileId)}
          >
            关联所选项目文件
          </button>
        )}
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onRelinkExternal}>
          选择外部文件导入并关联…
        </button>
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </Modal>
  );
}

export function RestoreConflictDialog({
  item,
  suggestedPath,
  busy,
  error,
  onRestore,
  onCancel
}: {
  item: TrashItem;
  suggestedPath: string;
  busy: boolean;
  error: string;
  onRestore: (newRelPath: string) => void;
  onCancel: () => void;
}) {
  const [nextPath, setNextPath] = useState(suggestedPath);
  return (
    <Modal title="还原路径冲突" onCancel={onCancel}>
      <p>
        原位置 <strong>{item.originalPath}</strong> 已有同名内容，不会覆盖现有文件。请指定新的项目相对路径或取消。
      </p>
      <label className="m-label">
        还原到项目相对路径
        <input
          autoFocus
          value={nextPath}
          disabled={busy}
          onChange={(e) => setNextPath(e.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button
          type="button"
          className="m-btn-sm m-btn-primary"
          disabled={busy || !nextPath.trim()}
          onClick={() => onRestore(nextPath.trim())}
        >
          还原到新位置
        </button>
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </Modal>
  );
}

export function PurgeConfirmDialog({
  title,
  description,
  busy,
  onConfirm,
  onCancel
}: {
  title: string;
  description: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal title={title} onCancel={onCancel}>
      <p>{description}</p>
      <p className="m-muted">永久清理不可撤销；仍被活动对象、固定版本、撤销栈或运行中任务引用的条目会保留并说明原因。</p>
      <div className="actions">
        <button type="button" className="m-btn-sm m-btn-danger" disabled={busy} onClick={onConfirm}>
          确认永久清理
        </button>
        <button type="button" className="m-btn-sm" disabled={busy} onClick={onCancel}>
          取消
        </button>
      </div>
    </Modal>
  );
}

export function ResourceContentDetailBox({
  projectId,
  item,
  onClose
}: {
  projectId: string;
  item: WorkspaceContentSummary;
  onClose: () => void;
}) {
  const [details, setDetails] = useState<ObjectDetails | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setError('');
    void window.morpho
      .project({ type: 'details', projectId, objectId: item.objectId, revisionId: item.headRevisionId })
      .then((res) => {
        if (!live) return;
        if (res.ok && res.value.details) setDetails(res.value.details);
        else setError(res.ok ? '详情不可用' : res.error.message);
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [projectId, item.objectId, item.headRevisionId]);

  return (
    <div className="m-reader-box" data-testid="resource-content-details">
      <div className="m-panel-header">
        <strong>内容详情 · {item.title || '未命名'}</strong>
        <button type="button" className="m-btn-sm" onClick={onClose}>
          关闭详情
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="m-resource-meta">
        <span>类型：{item.kind}</span> · <span>当前修订：{item.headRevisionId.slice(0, 8)}</span> ·{' '}
        <span>摆放数：{item.placedCount}</span>
      </div>
      {item.primaryFile && (
        <p className="m-muted">
          绑定文件：{item.primaryFile.path}（{item.primaryFile.status}）
        </p>
      )}
      {item.primaryAsset && (
        <p className="m-muted">
          资产：{item.primaryAsset.path}
          {item.primaryAsset.width ? ` · ${item.primaryAsset.width}×${item.primaryAsset.height}` : ''}
          {item.primaryAsset.pages ? ` · ${item.primaryAsset.pages} 页` : ''}
        </p>
      )}
      {item.url && <p className="m-muted">链接：{item.url}</p>}
      {item.text && <p className="m-content-snippet">{item.text.slice(0, 400)}</p>}
      {details && (
        <div className="m-muted">
          {details.bytes != null && <p>大小：{details.bytes} bytes</p>}
          {details.generation && (
            <p>
              生成来源：{details.generation.model ?? '图像模型'} · {details.generation.ratio} ·{' '}
              {details.generation.resolution}
            </p>
          )}
          <p>
            上游来源：{details.upstream.length} 项 · 下游衍生：{details.downstream.length} 项
          </p>
        </div>
      )}
    </div>
  );
}

export function BlockerSummary({ blockers }: { blockers: ProtectionBlocker[] }) {
  if (!blockers.length) return null;
  return (
    <ul className="m-compact-list" role="alert">
      {blockers.map((b, i) => (
        <li key={i}>
          <strong>{b.label}</strong>：{b.reason}（{b.nextStep}）
        </li>
      ))}
    </ul>
  );
}
