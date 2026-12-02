import { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import type { AssetResult, ProjectFile, Source } from '../../shared/assets';
import type {
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  ProjectInfo,
  WorkspaceAction,
  WorkspaceCommand,
  WorkspaceContentSummary
} from '../../shared/projects';
import { useChat } from './use-chat';
import type { ChatDraft } from '../../shared/sessions';
import type { ModelSettings } from '../../shared/model-config';
import type { SkillCatalog } from '../../shared/skills';
import { ImageOperationCard,useImages } from './image-generation';
import { AskAiPanel } from './ask-ai';
import type { UnsavedMemoryDraft } from './memory-panel';
import { ProjectSettingsPanel } from './project-settings-panel';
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

export interface ProjectUiState {
  editing: EditingTopic | null;
  unsavedChat: { sessionId: string; draft: ChatDraft } | null;
  unsavedMemory: UnsavedMemoryDraft | null;
  aiOpen: boolean;
  settingsOpen: boolean;
  resourcesOpen: boolean;
  resourcesTouched: boolean;
  tool: CanvasTool;
  imports: AssetResult[];
}

export function defaultProjectUiState(): ProjectUiState {
  return {
    editing: null,
    unsavedChat: null,
    unsavedMemory: null,
    aiOpen: false,
    settingsOpen: false,
    resourcesOpen: false,
    resourcesTouched: false,
    tool: 'select',
    imports: []
  };
}

interface ProjectWorkbenchProps {
  project: ProjectInfo;
  ready: boolean;
  busy: boolean;
  uiState: ProjectUiState;
  onUpdateUiState: (projectId: string, updater: (prev: ProjectUiState) => ProjectUiState) => void;
  unresolved: FailedCommand[];
  extraFailure?: string;
  onExecuteCommand: (projectId: string, command: WorkspaceCommand, retry?: boolean) => Promise<boolean>;
  onDiscardFailed: (projectId: string, command: WorkspaceCommand) => Promise<void>;
  onRescue: (projectId: string) => Promise<void>;
  onSaveFailure: (projectId: string, message: string) => void;
  onCloseProject: (projectId: string) => Promise<boolean>;
  onGoHome: () => Promise<void>;
  onMessage: (message: string) => void;
  registerBeforeLeave: (fn: () => Promise<void>) => void;
  modelSettings: ModelSettings|null;
  onModelSettings: () => void;
}

export function ProjectWorkbench(props: ProjectWorkbenchProps) {
  const {
    project, ready, busy, uiState, onUpdateUiState, unresolved, extraFailure,
    onExecuteCommand, onDiscardFailed, onRescue, onSaveFailure, onCloseProject, onGoHome, onMessage, registerBeforeLeave
  } = props;

  const { editing, aiOpen, settingsOpen, resourcesOpen, resourcesTouched, tool, imports, unsavedMemory } = uiState;

  const [projection, setProjection] = useState<CanvasProjection | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalog | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [readerSource, setReaderSource] = useState<Source | null>(null);
  const [mediaNonce, setMediaNonce] = useState(0);
  const [confirmClose, setConfirmClose] = useState(false);

  const requestSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const initializedRef = useRef<string | null>(null);
  const resourcesTouchedRef = useRef(resourcesTouched);
  resourcesTouchedRef.current = resourcesTouched;
  const activeProjectIdRef = useRef(project.id);
  activeProjectIdRef.current = project.id;
  const projectionRef = useRef<CanvasProjection | null>(null);
  projectionRef.current = projection;
  const editingRef = useRef<EditingTopic | null>(editing);
  editingRef.current = editing;
  const viewportBridgeRef = useRef<{ locate:(id:string)=>void; flush: () => Promise<void>; center: () => { x: number; y: number } } | null>(null);

  const updateUi = useCallback((updater: (prev: ProjectUiState) => ProjectUiState) => {
    onUpdateUiState(project.id, updater);
  }, [project.id, onUpdateUiState]);

  const rememberChat = useCallback((local:ProjectUiState['unsavedChat'])=>updateUi(prev=>({...prev,unsavedChat:local})),[updateUi]);
  const chat = useChat(project.id,uiState.unsavedChat,rememberChat);
  const flushChat = chat.flush;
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
        const saved = res.value.canvas.viewState;
        if (saved && !resourcesTouchedRef.current) {
          updateUi(prev => (prev.resourcesTouched ? prev : { ...prev, tool: saved.tool, resourcesOpen: saved.resourcesOpen }));
        }
      }
    }
  }, [project.id, onMessage, updateUi]);

  const scanFiles = useCallback(async (bumpMedia = false) => {
    const seq = ++scanSeqRef.current;
    const targetId = project.id;
    setFileBusy(true);
    setFileError('');
    try {
      const res = await window.morpho.asset({ type: 'scan', projectId: targetId });
      if (seq !== scanSeqRef.current || activeProjectIdRef.current !== targetId) return;
      if (!res.ok) {
        if (res.saveFailed) onSaveFailure(targetId, res.error);
        setFileError(res.error);
        return;
      }
      setFiles(res.value.files ?? []);
      if (bumpMedia) setMediaNonce(v => v + 1);
      await loadCanvas(false);
    } catch (err) {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) setFileError(String(err));
    } finally {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) setFileBusy(false);
    }
  }, [project.id, onSaveFailure, loadCanvas]);

  useEffect(() => {
    if (!ready) return;
    void loadCanvas(true);
    void scanFiles(false);
    void window.morpho.skills({ type: 'list', projectId: project.id }).then(res => {
      if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
    }).catch(() => undefined);
    const onFocus = () => {
      void scanFiles(true);
      void window.morpho.skills({ type: 'refresh', projectId: project.id }).then(res => {
        if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
      }).catch(() => undefined);
    };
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
    await flushChat();
    if (viewportBridgeRef.current) {
      await viewportBridgeRef.current.flush();
    }
  }, [flushChat]);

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
      updateUi(prev => ({ ...prev, imports: [...prev.imports, ...results] }));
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
  }, [project.id, updateUi, onSaveFailure, placeImportedResults, scanFiles]);

  const handleDropExternalFiles = useCallback(async (droppedFiles: File[], anchor: { x: number; y: number }) => {
    setFileBusy(true);
    setFileError('');
    try {
      const results = await window.morpho.importDroppedFiles(project.id, droppedFiles);
      updateUi(prev => ({ ...prev, imports: [...prev.imports, ...results] }));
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
  }, [project.id, updateUi, onSaveFailure, onMessage, placeImportedResults, scanFiles]);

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
        updateUi(prev => ({ ...prev, imports: [...prev.imports, pasted.result] }));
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
  }, [project.id, updateUi, onSaveFailure, onMessage, placeImportedResults, scanFiles, runCommand]);

  const handleStartEdit = useCallback((node: CanvasNodeProjection) => {
    // Fixed historical placements are read-only in PM-04; never allow ordinary head edits on them.
    if (node.kind !== 'topic' || node.fixedRevisionId !== null) {
      if (node.fixedRevisionId !== null) onMessage('固定历史版本主题卡只读，不能直接编辑原对象当前版本');
      return;
    }
    if (editingRef.current?.saving) return;
    const next: EditingTopic = {
      instanceId: node.instanceId,
      objectId: node.objectId,
      expectedRowVersion: node.objectRowVersion,
      originalTitle: node.content.title,
      originalText: node.content.text,
      title: node.content.title,
      text: node.content.text,
      saving: false
    };
    editingRef.current = next;
    updateUi(prev => ({ ...prev, editing: next }));
  }, [onMessage, updateUi]);

  const handleChangeDraft = useCallback((instanceId: string, draft: { title: string; text: string }) => {
    if (editingRef.current?.saving) return;
    updateUi(prev => {
      if (!prev.editing || prev.editing.instanceId !== instanceId || prev.editing.saving) return prev;
      const next = { ...prev.editing, title: draft.title, text: draft.text };
      editingRef.current = next;
      return { ...prev, editing: next };
    });
  }, [updateUi]);

  const handleCommitEdit = useCallback(async (node: CanvasNodeProjection) => {
    if (node.kind !== 'topic' || node.fixedRevisionId !== null) return;
    const current = editingRef.current;
    if (!current || current.instanceId !== node.instanceId || current.saving) return;
    if (current.title === current.originalTitle && current.text === current.originalText) {
      editingRef.current = null;
      updateUi(prev => ({ ...prev, editing: null }));
      return;
    }
    const locked: EditingTopic = { ...current, saving: true };
    editingRef.current = locked;
    updateUi(prev => (prev.editing?.instanceId === node.instanceId ? { ...prev, editing: { ...prev.editing, saving: true } } : prev));
    const ok = await runCommand({
      type: 'batch',
      actions: [{
        type: 'edit',
        objectId: node.objectId,
        revisionId: crypto.randomUUID(),
        // Always use the baseline captured when editing started, never overwrite with newer projection rowVersion.
        expectedRowVersion: current.expectedRowVersion,
        content: { ...node.content, title: current.title, text: current.text },
        assets: node.assets,
        inputs: node.inputs,
        files: node.files
      }]
    });
    if (ok) {
      editingRef.current = null;
      updateUi(prev => (prev.editing?.instanceId === node.instanceId ? { ...prev, editing: null } : prev));
    } else {
      const unlocked: EditingTopic = { ...locked, saving: false };
      editingRef.current = unlocked;
      updateUi(prev => (prev.editing?.instanceId === node.instanceId ? { ...prev, editing: { ...prev.editing, saving: false } } : prev));
    }
  }, [runCommand, updateUi]);

  const handleCancelEdit = useCallback((instanceId: string) => {
    if (editingRef.current?.saving) return;
    editingRef.current = null;
    updateUi(prev => (prev.editing?.instanceId === instanceId && !prev.editing.saving ? { ...prev, editing: null } : prev));
  }, [updateUi]);

  const handleAskAi = (incoming: ExplicitAiRef[]) => {
    const keys = new Set(chat.draft.refs.map(r => r.key));
    chat.change({...chat.draft,refs:[...chat.draft.refs,...incoming.filter(ref=>!keys.has(ref.key))]});
    updateUi(prev=>({...prev,aiOpen:true}));
  };

  const handleOpenDocument = useCallback((node: CanvasNodeProjection) => {
    updateUi(prev => ({ ...prev, resourcesOpen: true, resourcesTouched: true }));
    if (node.fixedRevisionId !== null && node.primaryAsset) {
      setReaderSource({ kind: 'asset', id: node.primaryAsset.id });
    } else if (node.primaryFile) {
      setReaderSource({ kind: 'file', id: node.primaryFile.id });
    } else if (node.primaryAsset) {
      setReaderSource({ kind: 'asset', id: node.primaryAsset.id });
    } else {
      onMessage('该文档对象缺少可读取的文件或资产引用');
    }
  }, [onMessage, updateUi]);

  const handleOpenExternal = useCallback((url: string) => {
    void window.morpho.openExternal(url).catch(err => onMessage(`打开链接失败：${String(err)}`));
  }, [onMessage]);

  const hasUnsavedWork = Boolean(
    (editing && (editing.title !== editing.originalTitle || editing.text !== editing.originalText)) ||
    unsavedMemory !== null ||
    unresolved.length > 0
  );

  const performClose = useCallback(async () => {
    setConfirmClose(false);
    await flushBeforeLeave();
    await onCloseProject(project.id);
  }, [flushBeforeLeave, onCloseProject, project.id]);

  const handleCloseClick = useCallback(() => {
    if (hasUnsavedWork && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    void performClose();
  }, [hasUnsavedWork, confirmClose, performClose]);

  const images=useImages(project.id,ready);
  const alertMessage = images.warning || chat.view?.saveError || unresolved[0]?.message || project.saveError || extraFailure;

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
            onClick={() => updateUi(prev => ({ ...prev, resourcesOpen: !prev.resourcesOpen, resourcesTouched: true }))}
          >
            资料 ({files.length})
          </button>
          <button
            type="button"
            className={settingsOpen ? 'is-active' : ''}
            aria-pressed={settingsOpen}
            onClick={() => updateUi(prev => ({ ...prev, settingsOpen: !prev.settingsOpen }))}
          >
            项目设置
          </button>
          <button
            type="button"
            className={aiOpen ? 'is-active' : ''}
            aria-pressed={aiOpen}
            onClick={() => updateUi(prev => ({ ...prev, aiOpen: !prev.aiOpen }))}
          >
            问 AI ({chat.draft.refs.length})
          </button>
          {images.cards.some(c=>!c.sessionId)&&<details className="m-image-results"><summary>生图结果</summary><div>{images.cards.filter(c=>!c.sessionId).map(card=><ImageOperationCard key={card.id} card={card} projectId={project.id} settings={props.modelSettings} getWorkPoint={()=>viewportBridgeRef.current?.center()}/>)}</div></details>}
          <button type="button" disabled={busy} onClick={() => void flushBeforeLeave().then(onGoHome)}>主页</button>
          <button type="button" disabled={!ready || busy} onClick={handleCloseClick}>关闭项目</button>
        </div>
      </header>

      {confirmClose && (
        <div className="m-close-confirm" role="alert" data-testid="unsaved-close-confirm">
          <span>当前项目有未保存的编辑或失败命令，关闭项目不会自动保存未提交内容。</span>
          <div className="actions">
            <button type="button" className="m-btn-sm m-btn-primary" disabled={!ready || busy} onClick={() => void performClose()}>确认仍关闭</button>
            <button type="button" className="m-btn-sm" onClick={() => setConfirmClose(false)}>取消关闭</button>
          </div>
        </div>
      )}

      {alertMessage && (
        <div className="m-save-alert" role="alert" data-testid="save-failure">
          <div>
            <strong>保存失败：</strong>{alertMessage}
          </div>
          <div className="actions">
            {images.unsavedApprovals.map(operationId=><button key={operationId} onClick={()=>void window.morpho.image({type:'retryApproval',projectId:project.id,operationId})}>重试保存图像计划</button>)}
            {unresolved.map((item, index) => (
              <span key={index} className="m-failed-item">
                未保存操作 {index + 1}
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onExecuteCommand(project.id, item.command, true).then(ok => { if (ok) void loadCanvas(false); })}>重试保存</button>
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onDiscardFailed(project.id, item.command)}>放弃此未保存操作</button>
              </span>
            ))}
            <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onRescue(project.id)}>抢救导出</button>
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
          onClose={() => updateUi(prev => ({ ...prev, resourcesOpen: false, resourcesTouched: true }))}
        />

        <div className="m-canvas-area">
          {projection ? (
            <ReactFlowProvider key={project.id}>
              <CanvasView
                imageSettings={props.modelSettings} imageCards={images.cards}
                projectId={project.id}
                projection={projection}
                disabled={!ready || busy}
                mediaNonce={mediaNonce}
                readingObjectIds={chat.view?.live?.readingObjectIds}
                resourcesOpen={resourcesOpen}
                tool={tool}
                onToolChange={nextTool => updateUi(prev => ({ ...prev, tool: nextTool }))}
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

        <ProjectSettingsPanel
          open={settingsOpen}
          projectId={project.id}
          ready={ready}
          onCatalogChange={setSkillCatalog}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onClose={() => updateUi(prev => ({ ...prev, settingsOpen: false }))}
        />

        <AskAiPanel
          imageCards={images.cards}
          open={aiOpen}
          chat={chat}
          settings={props.modelSettings}
          skillCatalog={skillCatalog}
          unsavedMemory={unsavedMemory}
          onUnsavedMemoryChange={next => updateUi(prev => ({ ...prev, unsavedMemory: next }))}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onSettings={props.onModelSettings}
          onLocate={id=>viewportBridgeRef.current?.locate(id)}
          getWorkPoint={()=>viewportBridgeRef.current?.center()}
          onClose={() => updateUi(prev => ({ ...prev, aiOpen: false }))}
        />
      </div>
    </section>
  );
}
