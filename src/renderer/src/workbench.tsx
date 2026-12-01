import { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import type { AssetResult, ProjectFile, Source } from '../../shared/assets';
import type {
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  Content,
  ProjectInfo,
  WorkspaceAction,
  WorkspaceCommand,
  WorkspaceContentSummary
} from '../../shared/projects';
import { AskAiPanel } from './ask-ai';
import { CanvasView, type CanvasTool, type EditingTopic } from './canvas/CanvasView';
import {
  DEFAULT_DOC_SIZE,
  DEFAULT_LINK_SIZE,
  DEFAULT_TOPIC_SIZE,
  cascadeAnchor,
  imageInitialSize,
  layoutPlacementGeometries,
  nextOrder,
  type ExplicitAiRef
} from './canvas/placement';
import { ResourcesPanel } from './resources';

export type FailedCommand = { projectId: string; command: WorkspaceCommand; message: string };

interface ProjectWorkbenchProps {
  project: ProjectInfo;
  ready: boolean;
  busy: boolean;
  unresolved: FailedCommand[];
  extraFailure?: string;
  onExecuteCommand: (projectId: string, command: WorkspaceCommand, retry?: boolean) => Promise<boolean>;
  onDiscardFailed: (projectId: string, command: WorkspaceCommand) => Promise<void>;
  onRescue: (projectId: string, draft: Content) => Promise<void>;
  onSaveFailure: (projectId: string, message: string) => void;
  onCloseProject: (projectId: string) => Promise<void>;
  onGoHome: () => Promise<void>;
  onMessage: (message: string) => void;
  registerBeforeLeave: (fn: () => Promise<void>) => void;
}

export function ProjectWorkbench(props: ProjectWorkbenchProps) {
  const {
    project, ready, busy, unresolved, extraFailure,
    onExecuteCommand, onDiscardFailed, onRescue, onSaveFailure, onCloseProject, onGoHome, onMessage, registerBeforeLeave
  } = props;

  const [projection, setProjection] = useState<CanvasProjection | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [imports, setImports] = useState<AssetResult[]>([]);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiRefs, setAiRefs] = useState<ExplicitAiRef[]>([]);
  const [aiDraft, setAiDraft] = useState('');
  const [tool, setTool] = useState<CanvasTool>('select');
  const [editing, setEditing] = useState<EditingTopic | null>(null);
  const [readerSource, setReaderSource] = useState<Source | null>(null);
  const [mediaNonce, setMediaNonce] = useState(0);

  const requestSeqRef = useRef(0);
  const initializedRef = useRef<string | null>(null);
  const userToggledUiRef = useRef(false);
  const activeProjectIdRef = useRef(project.id);
  activeProjectIdRef.current = project.id;
  const projectionRef = useRef<CanvasProjection | null>(null);
  projectionRef.current = projection;
  const editingRef = useRef<EditingTopic | null>(null);
  editingRef.current = editing;
  const viewportBridgeRef = useRef<{ flush: () => Promise<void>; center: () => { x: number; y: number } } | null>(null);

  const loadCanvas = useCallback(async (isInitial = false) => {
    const seq = ++requestSeqRef.current;
    const targetId = project.id;
    const res = await window.morpho.project({ type: 'canvas', projectId: targetId });
    if (seq !== requestSeqRef.current || activeProjectIdRef.current !== targetId) return;
    if (!res.ok) {
      onMessage(`${res.error.code}: ${res.error.message}`);
      return;
    }
    if (res.value.canvas) {
      setProjection(res.value.canvas);
      if (isInitial && initializedRef.current !== targetId) {
        initializedRef.current = targetId;
        if (res.value.canvas.viewState && !userToggledUiRef.current) {
          setTool(res.value.canvas.viewState.tool);
          setResourcesOpen(res.value.canvas.viewState.resourcesOpen);
        }
      }
    }
  }, [project.id, onMessage]);

  const scanFiles = useCallback(async (bumpMedia = false) => {
    const targetId = project.id;
    setFileBusy(true);
    setFileError('');
    try {
      const res = await window.morpho.asset({ type: 'scan', projectId: targetId });
      if (activeProjectIdRef.current !== targetId) return;
      if (!res.ok) {
        if (res.saveFailed) onSaveFailure(targetId, res.error);
        setFileError(res.error);
        return;
      }
      setFiles(res.value.files ?? []);
      if (bumpMedia) setMediaNonce(v => v + 1);
      await loadCanvas(false);
    } catch (err) {
      if (activeProjectIdRef.current === targetId) setFileError(String(err));
    } finally {
      if (activeProjectIdRef.current === targetId) setFileBusy(false);
    }
  }, [project.id, onSaveFailure, loadCanvas]);

  useEffect(() => {
    if (!ready) return;
    void loadCanvas(true);
    void scanFiles(false);
    const onFocus = () => { void scanFiles(true); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [project.id, ready, loadCanvas, scanFiles]);

  // Project-scoped commit subscription: reflects changes from UI and any other domain caller (e.g. future Agent tools).
  useEffect(() => {
    if (!ready) return;
    return window.morpho.onProjectChange(change => {
      if (change.projectId === project.id) {
        void loadCanvas(false);
      }
    });
  }, [project.id, ready, loadCanvas]);

  const saveViewState = useCallback(async (viewState: CanvasViewState) => {
    if (!ready || activeProjectIdRef.current !== project.id) return;
    try {
      const res = await window.morpho.project({ type: 'saveViewState', projectId: project.id, viewState });
      if (!res.ok && res.error.code === 'storage') {
        onSaveFailure(project.id, res.error.message);
      }
    } catch {
      // Ignore transient view state errors if disconnected during shutdown.
    }
  }, [project.id, ready, onSaveFailure]);

  const flushBeforeLeave = useCallback(async () => {
    if (viewportBridgeRef.current) {
      await viewportBridgeRef.current.flush();
    }
  }, []);

  useEffect(() => {
    registerBeforeLeave(flushBeforeLeave);
  }, [registerBeforeLeave, flushBeforeLeave]);

  // Best-effort flush on window unload (e.g. closing Electron app directly).
  useEffect(() => {
    const onBeforeUnload = () => { void viewportBridgeRef.current?.flush(); };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const runCommand = useCallback(async (command: WorkspaceCommand): Promise<boolean> => {
    const ok = await onExecuteCommand(project.id, command);
    if (ok) await loadCanvas(false);
    return ok;
  }, [project.id, onExecuteCommand, loadCanvas]);

  const placeImportedResults = useCallback(async (results: AssetResult[], anchor: { x: number; y: number }) => {
    const successes = results.filter((r): r is Extract<AssetResult, { ok: true }> => r.ok && Boolean(r.value.asset));
    if (successes.length === 0) return;
    const sizes = successes.map(item => {
      const meta = item.value.metadata;
      const mime = meta?.mime ?? item.value.asset!.mime;
      if (mime.startsWith('image/')) return imageInitialSize(meta?.width, meta?.height);
      return DEFAULT_DOC_SIZE;
    });
    const baseOrder = nextOrder(projectionRef.current?.nodes ?? []);
    const geometries = layoutPlacementGeometries(sizes, anchor, baseOrder);
    const actions: WorkspaceAction[] = [];
    successes.forEach((item, index) => {
      const asset = item.value.asset!;
      const file = item.value.file;
      const mime = item.value.metadata?.mime ?? asset.mime;
      const kind = mime.startsWith('image/') ? 'image' : 'document';
      const title = file?.name ?? asset.path.split('/').at(-1) ?? '资料';
      const objectId = crypto.randomUUID();
      const revisionId = crypto.randomUUID();
      const instanceId = crypto.randomUUID();
      actions.push({
        type: 'create',
        objectId,
        revisionId,
        kind,
        content: { version: 1, title, text: '' },
        assets: [{ assetId: asset.id, role: 'original' }],
        files: file ? [{ fileId: file.id, role: 'source' }] : [],
        inputs: []
      });
      actions.push({
        type: 'place',
        instanceId,
        objectId,
        geometry: geometries[index]
      });
    });
    await runCommand({ type: 'batch', actions });
  }, [runCommand]);

  const handleImportFiles = useCallback(async (anchor?: { x: number; y: number }) => {
    setFileBusy(true);
    setFileError('');
    try {
      const results = await window.morpho.importFiles(project.id);
      if (results.length === 0) return;
      setImports(prior => [...prior, ...results]);
      for (const r of results) {
        if (!r.ok && r.saveFailed) onSaveFailure(project.id, r.error);
      }
      const dropPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
      await placeImportedResults(results, dropPoint);
      await scanFiles(false);
    } catch (err) {
      setFileError(`导入结果未确认，请查询实际文件和资产状态，不会自动重试：${String(err)}`);
    } finally {
      setFileBusy(false);
    }
  }, [project.id, onSaveFailure, placeImportedResults, scanFiles]);

  const handleDropExternalFiles = useCallback(async (droppedFiles: File[], anchor: { x: number; y: number }) => {
    setFileBusy(true);
    setFileError('');
    try {
      const results = await window.morpho.importDroppedFiles(project.id, droppedFiles);
      setImports(prior => [...prior, ...results]);
      for (const r of results) {
        if (!r.ok && r.saveFailed) onSaveFailure(project.id, r.error);
      }
      if (results.some(r => !r.ok)) {
        const failed = results.filter(r => !r.ok).map(r => r.error).join('；');
        onMessage(`部分文件拖入失败：${failed}`);
      }
      await placeImportedResults(results, anchor);
      await scanFiles(false);
    } catch (err) {
      const msg = `拖入导入失败：${String(err)}`;
      setFileError(msg);
      onMessage(msg);
    } finally {
      setFileBusy(false);
    }
  }, [project.id, onSaveFailure, onMessage, placeImportedResults, scanFiles]);

  const handlePlaceFile = useCallback(async (file: ProjectFile, anchor?: { x: number; y: number }) => {
    if (file.status === 'missing') {
      onMessage(`文件缺失，无法放置：${file.path}`);
      return;
    }
    const rawPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
    const point = anchor ? rawPoint : cascadeAnchor(rawPoint, projectionRef.current?.nodes ?? []);
    const existing = projectionRef.current?.contents.find(
      c => c.primaryFile?.id === file.id || (file.assetId && c.primaryAsset?.id === file.assetId)
    );
    const baseOrder = nextOrder(projectionRef.current?.nodes ?? []);
    if (existing) {
      const size = existing.kind === 'image'
        ? imageInitialSize(existing.primaryAsset?.width, existing.primaryAsset?.height)
        : DEFAULT_DOC_SIZE;
      const geometry = layoutPlacementGeometries([size], point, baseOrder)[0];
      if (existing.placedCount === 0) {
        await runCommand({ type: 'batch', actions: [{ type: 'place', instanceId: crypto.randomUUID(), objectId: existing.objectId, geometry }] });
      } else {
        const objectId = crypto.randomUUID();
        const revisionId = crypto.randomUUID();
        await runCommand({
          type: 'batch',
          actions: [
            { type: 'copy', sourceRevisionId: existing.headRevisionId, objectId, revisionId },
            { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
          ]
        });
      }
      return;
    }

    setFileBusy(true);
    try {
      const readRes = await window.morpho.asset({ type: 'read', projectId: project.id, source: { kind: 'file', id: file.id }, start: 1, count: 1 });
      if (!readRes.ok) {
        onMessage(`无法读取文件：${readRes.error}`);
        return;
      }
      const meta = readRes.value.metadata;
      const mime = meta?.mime ?? '';
      const kind = mime.startsWith('image/') ? 'image' : 'document';
      const size = kind === 'image' ? imageInitialSize(meta?.width, meta?.height) : DEFAULT_DOC_SIZE;
      const geometry = layoutPlacementGeometries([size], point, baseOrder)[0];
      const objectId = crypto.randomUUID();
      const revisionId = crypto.randomUUID();
      const assets = file.assetId && file.status === 'available' ? [{ assetId: file.assetId, role: 'original' }] : [];
      await runCommand({
        type: 'batch',
        actions: [
          {
            type: 'create',
            objectId,
            revisionId,
            kind,
            content: { version: 1, title: file.name, text: '' },
            assets,
            files: [{ fileId: file.id, role: 'source' }],
            inputs: []
          },
          { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
        ]
      });
    } finally {
      setFileBusy(false);
    }
  }, [project.id, onMessage, runCommand]);

  const handlePlaceContent = useCallback(async (item: WorkspaceContentSummary, anchor?: { x: number; y: number }) => {
    const rawPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
    const point = anchor ? rawPoint : cascadeAnchor(rawPoint, projectionRef.current?.nodes ?? []);
    const size = item.kind === 'image'
      ? imageInitialSize(item.primaryAsset?.width, item.primaryAsset?.height)
      : item.kind === 'document'
        ? DEFAULT_DOC_SIZE
        : item.kind === 'link'
          ? DEFAULT_LINK_SIZE
          : DEFAULT_TOPIC_SIZE;
    const geometry = layoutPlacementGeometries([size], point, nextOrder(projectionRef.current?.nodes ?? []))[0];
    if (item.placedCount === 0) {
      await runCommand({ type: 'batch', actions: [{ type: 'place', instanceId: crypto.randomUUID(), objectId: item.objectId, geometry }] });
    } else {
      const objectId = crypto.randomUUID();
      const revisionId = crypto.randomUUID();
      await runCommand({
        type: 'batch',
        actions: [
          { type: 'copy', sourceRevisionId: item.headRevisionId, objectId, revisionId },
          { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
        ]
      });
    }
  }, [runCommand]);

  const handleCopyContent = useCallback(async (item: WorkspaceContentSummary) => {
    const objectId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    await runCommand({ type: 'batch', actions: [{ type: 'copy', sourceRevisionId: item.headRevisionId, objectId, revisionId }] });
  }, [runCommand]);

  const handlePasteClipboard = useCallback(async (anchor: { x: number; y: number }) => {
    try {
      const pasted = await window.morpho.pasteClipboard(project.id);
      if (pasted.kind === 'empty') return;
      if (pasted.kind === 'image') {
        setImports(prior => [...prior, pasted.result]);
        if (!pasted.result.ok) {
          if (pasted.result.saveFailed) onSaveFailure(project.id, pasted.result.error);
          onMessage(`粘贴图片失败：${pasted.result.error}`);
          return;
        }
        await placeImportedResults([pasted.result], anchor);
        await scanFiles(false);
        return;
      }
      const baseOrder = nextOrder(projectionRef.current?.nodes ?? []);
      if (pasted.kind === 'url') {
        const objectId = crypto.randomUUID();
        const revisionId = crypto.randomUUID();
        const geometry = layoutPlacementGeometries([DEFAULT_LINK_SIZE], anchor, baseOrder)[0];
        await runCommand({
          type: 'batch',
          actions: [
            { type: 'create', objectId, revisionId, kind: 'link', content: { version: 1, title: pasted.title, text: '', url: pasted.url }, assets: [], inputs: [], files: [] },
            { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
          ]
        });
        return;
      }
      const lines = pasted.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const title = lines.length > 1 ? lines[0].slice(0, 80) : '主题卡';
      const objectId = crypto.randomUUID();
      const revisionId = crypto.randomUUID();
      const geometry = layoutPlacementGeometries([DEFAULT_TOPIC_SIZE], anchor, baseOrder)[0];
      await runCommand({
        type: 'batch',
        actions: [
          { type: 'create', objectId, revisionId, kind: 'topic', content: { version: 1, title, text: pasted.text }, assets: [], inputs: [], files: [] },
          { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
        ]
      });
    } catch (err) {
      onMessage(`粘贴失败：${String(err)}`);
    }
  }, [project.id, onSaveFailure, onMessage, placeImportedResults, scanFiles, runCommand]);

  const handleStartEdit = useCallback((node: CanvasNodeProjection) => {
    setEditing({
      instanceId: node.instanceId,
      objectId: node.objectId,
      expectedRowVersion: node.objectRowVersion,
      title: node.content.title,
      text: node.content.text
    });
  }, []);

  const handleChangeDraft = useCallback((instanceId: string, draft: { title: string; text: string }) => {
    setEditing(prev => (prev && prev.instanceId === instanceId ? { ...prev, title: draft.title, text: draft.text } : prev));
  }, []);

  const handleCommitEdit = useCallback(async (node: CanvasNodeProjection) => {
    const current = editingRef.current;
    if (!current || current.instanceId !== node.instanceId) return;
    if (current.title === node.content.title && current.text === node.content.text) {
      setEditing(null);
      return;
    }
    const ok = await runCommand({
      type: 'batch',
      actions: [{
        type: 'edit',
        objectId: node.objectId,
        revisionId: crypto.randomUUID(),
        expectedRowVersion: current.expectedRowVersion,
        content: { ...node.content, title: current.title, text: current.text },
        assets: node.assets,
        inputs: node.inputs,
        files: node.files
      }]
    });
    if (ok) setEditing(null);
  }, [runCommand]);

  const handleCancelEdit = useCallback((instanceId: string) => {
    setEditing(prev => (prev?.instanceId === instanceId ? null : prev));
  }, []);

  const handleAskAi = useCallback((incoming: ExplicitAiRef[]) => {
    setAiRefs(prev => {
      const existingKeys = new Set(prev.map(r => r.key));
      const added = incoming.filter(r => !existingKeys.has(r.key));
      return [...prev, ...added];
    });
    setAiOpen(true);
  }, []);

  const handleOpenDocument = useCallback((node: CanvasNodeProjection) => {
    setResourcesOpen(true);
    if (node.fixedRevisionId !== null && node.primaryAsset) {
      setReaderSource({ kind: 'asset', id: node.primaryAsset.id });
    } else if (node.primaryFile) {
      setReaderSource({ kind: 'file', id: node.primaryFile.id });
    } else if (node.primaryAsset) {
      setReaderSource({ kind: 'asset', id: node.primaryAsset.id });
    } else {
      onMessage('该文档对象缺少可读取的文件或资产引用');
    }
  }, [onMessage]);

  const handleOpenExternal = useCallback((url: string) => {
    void window.morpho.openExternal(url).catch(err => onMessage(`打开链接失败：${String(err)}`));
  }, [onMessage]);

  const alertMessage = unresolved[0]?.message || project.saveError || extraFailure;
  const rescueDraft: Content = editing
    ? { version: 1, title: editing.title, text: editing.text }
    : { version: 1, title: aiDraft ? '问 AI 草稿' : '', text: aiDraft };

  return (
    <section className="m-workbench" aria-label={`项目工作台：${project.name}`} data-testid="project-workbench" data-project-id={project.id}>
      <header className="m-workbench-bar">
        <div className="m-workbench-title">
          <strong>{project.name}</strong>
          <small title={project.path}>{project.path} · Schema {project.schemaVersion}</small>
        </div>
        <div className="actions">
          <button
            type="button"
            className={resourcesOpen ? 'is-active' : ''}
            aria-pressed={resourcesOpen}
            onClick={() => { userToggledUiRef.current = true; setResourcesOpen(v => !v); }}
          >
            资料 ({files.length})
          </button>
          <button
            type="button"
            className={aiOpen ? 'is-active' : ''}
            aria-pressed={aiOpen}
            onClick={() => setAiOpen(v => !v)}
          >
            问 AI ({aiRefs.length})
          </button>
          <button type="button" disabled={busy} onClick={() => void flushBeforeLeave().then(onGoHome)}>主页</button>
          <button type="button" disabled={!ready || busy} onClick={() => void flushBeforeLeave().then(() => onCloseProject(project.id))}>关闭项目</button>
        </div>
      </header>

      {alertMessage && (
        <div className="m-save-alert" role="alert" data-testid="save-failure">
          <div>
            <strong>保存失败：</strong>{alertMessage}
          </div>
          <div className="actions">
            {unresolved.map((item, index) => (
              <span key={index} className="m-failed-item">
                未保存操作 {index + 1}
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onExecuteCommand(project.id, item.command, true).then(ok => { if (ok) void loadCanvas(false); })}>重试保存</button>
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onDiscardFailed(project.id, item.command)}>放弃此未保存操作</button>
              </span>
            ))}
            <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onRescue(project.id, rescueDraft)}>抢救导出</button>
          </div>
        </div>
      )}

      <div className="m-workbench-body">
        <ResourcesPanel
          open={resourcesOpen}
          projectId={project.id}
          files={files}
          imports={imports}
          contents={projection?.contents ?? []}
          busy={busy || fileBusy}
          error={fileError}
          activeReaderSource={readerSource}
          onRefreshFiles={() => scanFiles(true)}
          onImportFiles={() => handleImportFiles()}
          onPlaceFile={f => handlePlaceFile(f)}
          onPlaceContent={c => handlePlaceContent(c)}
          onCopyContent={c => handleCopyContent(c)}
          onAskAi={handleAskAi}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onClearReader={() => setReaderSource(null)}
          onClose={() => setResourcesOpen(false)}
        />

        <div className="m-canvas-area">
          {projection ? (
            <ReactFlowProvider key={project.id}>
              <CanvasView
                projectId={project.id}
                projection={projection}
                disabled={!ready || busy}
                mediaNonce={mediaNonce}
                resourcesOpen={resourcesOpen}
                tool={tool}
                onToolChange={setTool}
                editing={editing}
                onStartEdit={handleStartEdit}
                onChangeDraft={handleChangeDraft}
                onCommitEdit={handleCommitEdit}
                onCancelEdit={handleCancelEdit}
                onCommand={runCommand}
                onImportFiles={handleImportFiles}
                onDropExternalFiles={handleDropExternalFiles}
                onDropResourceFile={(fileId, anchor) => {
                  const file = files.find(f => f.id === fileId);
                  return file ? handlePlaceFile(file, anchor) : Promise.resolve();
                }}
                onDropResourceObject={(objectId, anchor) => {
                  const content = projection.contents.find(c => c.objectId === objectId);
                  return content ? handlePlaceContent(content, anchor) : Promise.resolve();
                }}
                onPasteClipboard={handlePasteClipboard}
                onAskAi={handleAskAi}
                onOpenDocument={handleOpenDocument}
                onOpenExternal={handleOpenExternal}
                onSaveViewState={saveViewState}
                registerViewportBridge={bridge => { viewportBridgeRef.current = bridge; }}
              />
            </ReactFlowProvider>
          ) : (
            <div className="m-canvas-loading">正在加载项目画布…</div>
          )}
        </div>

        <AskAiPanel
          open={aiOpen}
          refs={aiRefs}
          draft={aiDraft}
          onDraftChange={setAiDraft}
          onRemoveRef={key => setAiRefs(prev => prev.filter(r => r.key !== key))}
          onClose={() => setAiOpen(false)}
        />
      </div>
    </section>
  );
}
