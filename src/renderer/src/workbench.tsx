import { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { deliveryMime,deliveryPath } from '../../shared/deliverables';
import { MAX_BATCH_ACTIONS } from '../../shared/projects';
import { copyPlacements } from './canvas/organization';
import type { AssetResult, ProjectFile, Source, TrashItem } from '../../shared/assets';
import type {
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  FailedCommand,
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

export interface ProjectUiState {
  editing: EditingTopic | null;
  unsavedChat: { sessionId: string; draft: ChatDraft } | null;
  unsavedMemory: UnsavedMemoryDraft | null;
  unsavedView: CanvasViewState | null;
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
    unsavedView: null,
    aiOpen: false,
    settingsOpen: false,
    resourcesOpen: false,
    resourcesTouched: false,
    tool: 'select',
    imports: []
  };
}

interface ProjectWorkbenchProps {
  active: boolean;
  project: ProjectInfo;
  ready: boolean;
  busy: boolean;
  uiState: ProjectUiState;
  onUpdateUiState: (projectId: string, updater: (prev: ProjectUiState) => ProjectUiState) => void;
  unresolved: FailedCommand[];
  onFailedCommands: (commands: FailedCommand[]) => void;
  extraFailure?: string;
  onExecuteCommand: (projectId: string, command: WorkspaceCommand, retry?: boolean) => Promise<boolean>;
  onDiscardFailed: (projectId: string, command: WorkspaceCommand) => Promise<void>;
  onRescue: (projectId: string) => Promise<void>;
  onSaveFailure: (projectId: string, message: string) => void;
  onRename: (name: string) => Promise<boolean>;
  onCloseProject: (projectId: string) => Promise<void>;
  onGoHome: () => Promise<void>;
  onMessage: (message: string) => void;
  registerBeforeLeave: (projectId: string, fn: () => Promise<void>) => () => void;
  modelSettings: ModelSettings|null;
  onModelSettings: () => void;
}

export function ProjectWorkbench(props: ProjectWorkbenchProps) {
  const {
    active, project, ready, busy, uiState, onUpdateUiState, unresolved, onFailedCommands, extraFailure,
    onExecuteCommand, onDiscardFailed, onRescue, onSaveFailure, onCloseProject, onGoHome, onMessage, registerBeforeLeave
  } = props;

  const { editing, aiOpen, settingsOpen, resourcesOpen, resourcesTouched, tool, imports, unsavedMemory } = uiState;

  const [projection, setProjection] = useState<CanvasProjection | null>(null);
  const [delivery,setDelivery]=useState<{entry:ProjectFile;anchor:{x:number;y:number}}|null>(null);
  const [attachments,setAttachments]=useState<string[]>([]);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [directories, setDirectories] = useState<string[]>([]);
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);
  const [trashItems, setTrashItems] = useState<TrashItem[]>([]);
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalog | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [readerSource, setReaderSource] = useState<Source | null>(null);
  const [mediaNonce, setMediaNonce] = useState(0);
  const aiInput = useRef<HTMLTextAreaElement>(null);
  const focusAiWhenReady = useRef(false);

  const requestSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const initializedRef = useRef<string | null>(null);
  const initialUnsavedView = useRef(uiState.unsavedView);
  const resourcesTouchedRef = useRef(resourcesTouched);
  resourcesTouchedRef.current = resourcesTouched;
  const activeProjectIdRef = useRef(project.id);
  activeProjectIdRef.current = project.id;
  const activeRef = useRef(active);
  activeRef.current = active;
  const projectionRef = useRef<CanvasProjection | null>(null);
  projectionRef.current = projection;
  const editingRef = useRef<EditingTopic | null>(editing);
  editingRef.current = editing;
  const pendingLocate=useRef<string|null>(null);
  useEffect(()=>{const id=pendingLocate.current;if(id&&projection?.nodes.some(n=>n.instanceId===id&&!n.hidden)){pendingLocate.current=null;viewportBridgeRef.current?.locate(id);}},[projection]);
  const viewportBridgeRef = useRef<{ remember:()=>void; back:()=>void; locate:(id:string)=>void; selectImported:(ids:string[])=>void; flush: () => Promise<void>; center: () => { x: number; y: number } } | null>(null);

  const updateUi = useCallback((updater: (prev: ProjectUiState) => ProjectUiState) => {
    onUpdateUiState(project.id, updater);
  }, [project.id, onUpdateUiState]);

  const rememberChat = useCallback((local:ProjectUiState['unsavedChat'])=>updateUi(prev=>({...prev,unsavedChat:local})),[updateUi]);
  const chat = useChat(project.id,uiState.unsavedChat,rememberChat);
  const canFocusAi = Boolean(chat.view?.session && !chat.busy);
  useEffect(() => {
    if (!active || !aiOpen) focusAiWhenReady.current = false;
    else if (focusAiWhenReady.current && canFocusAi) {
      focusAiWhenReady.current = false;
      aiInput.current?.focus();
    }
  }, [active, aiOpen, canFocusAi]);
  const flushChat = chat.flush;
  const loadCanvas = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    const targetId = project.id;
    const res = await window.morpho.project({ type: 'canvas', projectId: targetId });
    if (seq !== requestSeqRef.current || activeProjectIdRef.current !== targetId) return;
    if (!res.ok) {
      onMessage(`${res.error.code}: ${res.error.message}`);
      return;
    }
    if (res.value.failedCommands?.length) onFailedCommands(res.value.failedCommands);
    if (res.value.canvas) {
      const canvas = res.value.canvas;
      if (initializedRef.current !== targetId) {
        initializedRef.current = targetId;
        const saved = initialUnsavedView.current ?? canvas.viewState;
        setProjection({ ...canvas, viewState: saved });
        if (saved && !resourcesTouchedRef.current) {
          updateUi(prev => (prev.resourcesTouched ? prev : {
            ...prev, tool: saved.tool, resourcesOpen: saved.resourcesOpen, aiOpen: saved.aiOpen ?? false, settingsOpen: saved.settingsOpen ?? false
          }));
        }
      } else setProjection(canvas);
    }
  }, [project.id, onFailedCommands, onMessage, updateUi]);

  const loadTrash = useCallback(async () => {
    const targetId = project.id;
    const res = await window.morpho.asset({ type: 'listTrash', projectId: targetId }).catch(() => null);
    if (res?.ok && activeProjectIdRef.current === targetId) {
      setTrashItems(res.value.trashItems ?? []);
    }
  }, [project.id]);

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
      setDirectories(res.value.directories ?? []);
      setFileWarnings(res.value.warnings ?? []);
      if (bumpMedia) setMediaNonce(v => v + 1);

    } catch (err) {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) setFileError(String(err));
    } finally {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) { setFileBusy(false); if (bumpMedia || !initializedRef.current) await loadCanvas(); }
    }
  }, [project.id, onSaveFailure, loadCanvas]);

  useEffect(() => {
    if (!ready) return;
    void scanFiles(true);
    void loadTrash();
    void window.morpho.skills({ type: 'list', projectId: project.id }).then(res => {
      if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
    }).catch(() => undefined);
    const onFocus = () => {
      if (!activeRef.current) return;
      void scanFiles(true);
      void loadTrash();
      void window.morpho.skills({ type: 'refresh', projectId: project.id }).then(res => {
        if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
      }).catch(() => undefined);
    };
    window.addEventListener('focus', onFocus);
    const unsubscribeAssets = window.morpho.onAssetChange(ev => {
      if (ev.projectId !== project.id || activeProjectIdRef.current !== project.id) return;
      setFiles(ev.files);
      setDirectories(ev.directories);
      setFileWarnings(ev.warnings ?? []);
      setMediaNonce(v => v + 1);
      void loadCanvas();
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      unsubscribeAssets();
      requestSeqRef.current++;
      scanSeqRef.current++;
    };
  }, [project.id, ready, loadCanvas, scanFiles, loadTrash]);

  // Project-scoped commit subscription: reflects changes from UI and any other domain caller (e.g. future Agent tools).
  useEffect(() => {
    if (!ready) return;
    return window.morpho.onProjectChange(change => {
      if (change.projectId === project.id && (change.objects.length || change.instances.length || change.groups?.length)) {
        void loadCanvas();
      }
    });
  }, [project.id, ready, loadCanvas]);

  const saveViewState = useCallback(async (viewState: CanvasViewState) => {
    if (!ready || activeProjectIdRef.current !== project.id) return;
    viewState = { ...viewState, aiOpen, settingsOpen };
    updateUi(prev => ({ ...prev, unsavedView: viewState }));
    try {
      const res = await window.morpho.project({ type: 'saveViewState', projectId: project.id, viewState });
      if (res.ok) updateUi(prev => prev.unsavedView === viewState ? { ...prev, unsavedView: null } : prev);
      else onSaveFailure(project.id, res.error.message);
    } catch {
      // Ignore transient view state errors if disconnected during shutdown.
    }
  }, [project.id, ready, onSaveFailure, updateUi, aiOpen, settingsOpen]);

  const flushBeforeLeave = useCallback(async () => {
    await Promise.allSettled([flushChat(), viewportBridgeRef.current?.flush()]);
  }, [flushChat]);

  useEffect(() => registerBeforeLeave(project.id, flushBeforeLeave), [project.id, registerBeforeLeave, flushBeforeLeave]);

  const runCommand = useCallback(async (command: WorkspaceCommand): Promise<boolean> => {
    if (command.type==='batch' && command.actions.length>MAX_BATCH_ACTIONS) {
      onMessage(`本次需要 ${command.actions.length} 项变更，上限 ${MAX_BATCH_ACTIONS}。请缩小选区；已导入文件可从资料重新放置。`);
      return false;
    }
    if(command.type==='batch'){
      const frozen=new Set(command.actions.flatMap(a=>a.type==='copy'&&a.fixedSource?[a.sourceRevisionId]:[]));
      for(const revisionId of frozen){
        const r=await window.morpho.project({type:'revision',projectId:project.id,revisionId});
        if(!r.ok||!r.value.revision){onMessage('固定来源修订不可用');return false;}
        for(const ref of r.value.revision.assets){
          const copy=await window.morpho.asset({type:'persist',projectId:project.id,source:{kind:'asset',id:ref.assetId},reason:'history'});
          if(!copy.ok){onMessage(copy.error);return false;}
        }
      }
    }
    return onExecuteCommand(project.id,command);
  }, [project.id, onExecuteCommand, onMessage]);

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
      const kind = mime==='text/html'?'deliverable':mime.startsWith('image/') ? 'image' : 'document';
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
        assets: [{ assetId: asset.id, role: kind==='deliverable'?'entry':'original' }],
        files: file ? [{ fileId: file.id, role: 'source' }] : [],
        inputs: [],
        origin: 'import'
      });
      actions.push({
        type: 'place',
        instanceId,
        objectId,
        geometry: geometries[index]
      });
    });
    const placed=await runCommand({ type: 'batch', actions });
    if(placed && successes.length>=3 && activeRef.current && !document.activeElement?.closest('aside,dialog,input,textarea,[contenteditable]'))
      viewportBridgeRef.current?.selectImported(actions.flatMap(a=>a.type==='place'?[a.instanceId]:[]));
    if(!placed) onMessage('摆放未完成，已发布文件可在项目资料中找回。');
  }, [runCommand,onMessage]);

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
      const failures = results.flatMap(r => r.ok ? [] : [r.error]);
      if (failures.length) onMessage(failures.join('；'));
      const dropPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
      await placeImportedResults(results, dropPoint);
      await scanFiles(false);
    } catch (err) {
      setFileError(`导入结果未确认，请查询实际文件和资产状态，不会自动重试：${String(err)}`);
    } finally {
      setFileBusy(false);
    }
  }, [project.id, updateUi, onSaveFailure, onMessage, placeImportedResults, scanFiles]);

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

    if(deliveryMime(file.name)==='text/html'){setAttachments([]);setDelivery({entry:file,anchor:point});return;}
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
            inputs: [],
            origin: 'import'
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

  const handlePlaceContentsBatch = useCallback(async (items: WorkspaceContentSummary[], anchor?: { x: number; y: number }) => {
    if (items.length === 0) return;
    if (items.length === 1) {
      await handlePlaceContent(items[0], anchor);
      return;
    }
    const rawPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
    const sizes = items.map(item =>
      item.kind === 'image'
        ? imageInitialSize(item.primaryAsset?.width, item.primaryAsset?.height)
        : item.kind === 'document'
          ? DEFAULT_DOC_SIZE
          : item.kind === 'link'
            ? DEFAULT_LINK_SIZE
            : DEFAULT_TOPIC_SIZE
    );
    const geometries = layoutPlacementGeometries(sizes, rawPoint, nextOrder(projectionRef.current?.nodes ?? []));
    const actions: WorkspaceAction[] = [];
    items.forEach((item, index) => {
      if (item.placedCount === 0) {
        actions.push({ type: 'place', instanceId: crypto.randomUUID(), objectId: item.objectId, geometry: geometries[index] });
      } else {
        const objectId = crypto.randomUUID();
        const revisionId = crypto.randomUUID();
        actions.push({ type: 'copy', sourceRevisionId: item.headRevisionId, objectId, revisionId });
        actions.push({ type: 'place', instanceId: crypto.randomUUID(), objectId, geometry: geometries[index] });
      }
    });
    const placed = await runCommand({ type: 'batch', actions });
    if (placed && items.length >= 3 && activeRef.current) {
      viewportBridgeRef.current?.selectImported(actions.flatMap(a => a.type === 'place' ? [a.instanceId] : []));
    }
  }, [handlePlaceContent, runCommand]);

  const handlePlaceFilesBatch = useCallback(async (fileList: ProjectFile[], anchor?: { x: number; y: number }) => {
    if (fileList.length === 0) return;
    if (fileList.length === 1) {
      await handlePlaceFile(fileList[0], anchor);
      return;
    }
    const rawPoint = anchor ?? viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
    const skipped: string[] = [];
    const htmlSkipped: string[] = [];
    const prepared: Array<
      | { mode: 'existing'; item: WorkspaceContentSummary; size: { width: number; height: number } }
      | { mode: 'new'; file: ProjectFile; kind: 'image' | 'document'; size: { width: number; height: number } }
    > = [];

    setFileBusy(true);
    try {
      for (const file of fileList) {
        if (file.status === 'missing') {
          skipped.push(`${file.name}（缺失）`);
          continue;
        }
        if (deliveryMime(file.name) === 'text/html') {
          htmlSkipped.push(file.name);
          continue;
        }
        const existing = projectionRef.current?.contents.find(
          c => c.primaryFile?.id === file.id || (file.assetId && c.primaryAsset?.id === file.assetId)
        );
        if (existing) {
          const size = existing.kind === 'image'
            ? imageInitialSize(existing.primaryAsset?.width, existing.primaryAsset?.height)
            : DEFAULT_DOC_SIZE;
          prepared.push({ mode: 'existing', item: existing, size });
          continue;
        }
        const readRes = await window.morpho.asset({
          type: 'read',
          projectId: project.id,
          source: { kind: 'file', id: file.id },
          start: 1,
          count: 1
        });
        if (!readRes.ok) {
          skipped.push(`${file.name}（不支持或不可读取）`);
          continue;
        }
        const meta = readRes.value.metadata;
        const mime = meta?.mime ?? '';
        if (!mime.startsWith('image/') && mime !== 'application/pdf' && mime !== 'text/markdown') {
          skipped.push(`${file.name}（不支持的格式）`);
          continue;
        }
        const kind = mime.startsWith('image/') ? 'image' : 'document';
        const size = kind === 'image' ? imageInitialSize(meta?.width, meta?.height) : DEFAULT_DOC_SIZE;
        prepared.push({ mode: 'new', file, kind, size });
      }

      if (htmlSkipped.length) {
        onMessage(`已跳过 HTML 文件（需单独放置并显式选择附件）：${htmlSkipped.join('、')}`);
      }
      if (skipped.length) {
        onMessage(`以下文件未放置：${skipped.join('；')}`);
      }
      if (prepared.length === 0) return;

      const baseOrder = nextOrder(projectionRef.current?.nodes ?? []);
      const geometries = layoutPlacementGeometries(prepared.map(p => p.size), rawPoint, baseOrder);
      const actions: WorkspaceAction[] = [];
      prepared.forEach((entry, index) => {
        if (entry.mode === 'existing') {
          if (entry.item.placedCount === 0) {
            actions.push({ type: 'place', instanceId: crypto.randomUUID(), objectId: entry.item.objectId, geometry: geometries[index] });
          } else {
            const objectId = crypto.randomUUID();
            const revisionId = crypto.randomUUID();
            actions.push({ type: 'copy', sourceRevisionId: entry.item.headRevisionId, objectId, revisionId });
            actions.push({ type: 'place', instanceId: crypto.randomUUID(), objectId, geometry: geometries[index] });
          }
        } else {
          const objectId = crypto.randomUUID();
          const revisionId = crypto.randomUUID();
          const assets = entry.file.assetId && entry.file.status === 'available'
            ? [{ assetId: entry.file.assetId, role: 'original' }]
            : [];
          actions.push({
            type: 'create',
            objectId,
            revisionId,
            kind: entry.kind,
            content: { version: 1, title: entry.file.name, text: '' },
            assets,
            files: [{ fileId: entry.file.id, role: 'source' }],
            inputs: [],
            origin: 'import'
          });
          actions.push({ type: 'place', instanceId: crypto.randomUUID(), objectId, geometry: geometries[index] });
        }
      });

      const placed = await runCommand({ type: 'batch', actions });
      if (placed && prepared.length >= 3 && activeRef.current) {
        viewportBridgeRef.current?.selectImported(actions.flatMap(a => a.type === 'place' ? [a.instanceId] : []));
      }
    } finally {
      setFileBusy(false);
    }
  }, [project.id, handlePlaceFile, onMessage, runCommand]);

  const handlePlaceFolder = useCallback(async (folderPath: string, anchor?: { x: number; y: number }) => {
    const prefix = `${folderPath.replace(/^\/+|\/+$/g, '').toLowerCase()}/`;
    const folderFiles = files.filter(f => f.path.toLowerCase().startsWith(prefix));
    if (folderFiles.length === 0) {
      onMessage(`文件夹「${folderPath}」为空，没有可放置的文件。`);
      return;
    }
    await handlePlaceFilesBatch(folderFiles, anchor);
  }, [files, onMessage, handlePlaceFilesBatch]);

  const handleRenameContent = useCallback(async (item: WorkspaceContentSummary, title: string) => {
    const trimmed = title.trim();
    if (!trimmed || trimmed === item.title) return true;
    return runCommand({
      type: 'batch',
      actions: [{
        type: 'editText',
        objectId: item.objectId,
        revisionId: crypto.randomUUID(),
        expectedRowVersion: item.rowVersion,
        title: trimmed
      }]
    });
  }, [runCommand]);

  const handlePreviewDeliverable = useCallback(async (item: WorkspaceContentSummary) => {
    try {
      await window.morpho.selectionAction({
        action: 'preview',
        projectId: project.id,
        objectId: item.objectId,
        revisionId: item.headRevisionId
      });
    } catch (e) {
      onMessage(String(e));
    }
  }, [project.id, onMessage]);

  async function placeDelivery(){
    if(!delivery)return;
    setFileBusy(true);
    try{
      const {entry,anchor}=delivery, prefix=entry.path.slice(0,entry.path.lastIndexOf('/')+1);
      const assets=[];
      for(const file of [entry,...files.filter(f=>attachments.includes(f.id))]){
        const name=file.path.slice(prefix.length);
        if(!file.path.startsWith(prefix)||!deliveryPath(name))throw new Error('附件须位于入口目录内并使用有效相对路径');
        const r=await window.morpho.asset({type:'persist',projectId:project.id,source:{kind:'file',id:file.id},reason:'attachment'});
        if(!r.ok||!r.value.asset)throw new Error(r.ok?'附件无法固定':r.error);
        assets.push({assetId:r.value.asset.id,role:file===entry?'entry':'attachment:'+name});
      }
      const objectId=crypto.randomUUID(),revisionId=crypto.randomUUID();
      const ok=await runCommand({type:'batch',actions:[{type:'create',objectId,revisionId,kind:'deliverable',content:{version:1,title:entry.name,text:''},assets,files:[{fileId:entry.id,role:'entry'}],inputs:[],origin:'import'},
        {type:'place',objectId,instanceId:crypto.randomUUID(),geometry:layoutPlacementGeometries([DEFAULT_DOC_SIZE],anchor,nextOrder(projectionRef.current?.nodes??[]))[0]}]});
      if(ok)setDelivery(null);
    }catch(error){onMessage(String(error));}finally{setFileBusy(false);}
  }
  const handlePasteClipboard = useCallback(async (anchor: { x: number; y: number }) => {
    try {
      const pasted = await window.morpho.pasteClipboard(project.id);
      if (pasted.kind==='canvas') {
        if (pasted.value.projectId!==project.id) { onMessage('仅支持在原项目内粘贴画布对象'); return; }
        const items=pasted.value.items;
        const dx=anchor.x-items[0].geometry.x, dy=anchor.y-items[0].geometry.y;
        await runCommand({type:'batch',actions:copyPlacements(items,dx,dy,nextOrder(projectionRef.current?.nodes ?? []))});
        return;
      }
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
            { type: 'create', objectId, revisionId, kind: 'link', content: { version: 1, title: pasted.title, text: '', url: pasted.url }, assets: [], inputs: [], files: [], origin: 'manual' },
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
          { type: 'create', objectId, revisionId, kind: 'topic', content: { version: 1, title, text: pasted.text }, assets: [], inputs: [], files: [], origin: 'manual' },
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
        type: 'editText',
        objectId: node.objectId,
        revisionId: crypto.randomUUID(),
        // Always use the baseline captured when editing started, never overwrite with newer projection rowVersion.
        expectedRowVersion: current.expectedRowVersion,
        title: current.title,
        text: current.text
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
    if (incoming.some(ref => ref.kind === 'deliverable')) {
      onMessage('HTML 交付物暂未接入问 AI。请单独选择可读取的内容。');
      return;
    }
    const identity = (ref: ExplicitAiRef) => `${ref.revisionId ?? ref.key}:${ref.fileId ?? ref.assetId ?? ''}:${ref.purpose ?? ''}`;
    const keys = new Set(chat.draft.refs.map(identity));
    const refs = [...chat.draft.refs];
    for (const ref of incoming) {
      const key = identity(ref);
      if (keys.has(key)) continue;
      keys.add(key);
      refs.push(ref);
    }
    const imageCount=refs.filter(r=>r.kind==='image').length;
    if(imageCount>8){onMessage(`已选 ${imageCount} 张图片，单轮最多带入 8 张`);return;}
    if (refs.length>24) {onMessage(`已选引用共 ${refs.length} 项，当前每条消息最多带入 24 项`);return;}
    chat.change({...chat.draft,refs});
    updateUi(prev=>({...prev,aiOpen:true}));
  };

  const handleAskAiFile = (file: ProjectFile) => {
    if (file.status === 'missing') {
      onMessage(`文件缺失，无法带入问 AI：${file.path}`);
      return;
    }
    const ext = file.type.toLowerCase();
    const kind = ['png', 'jpg', 'jpeg', 'webp', 'tiff', 'tif', 'gif', 'avif'].includes(ext)
      ? ('image' as const)
      : ['pdf', 'md'].includes(ext)
        ? ('document' as const)
        : null;
    if (!kind) {
      onMessage(`文件「${file.name}」暂不支持直接问 AI（支持图片、PDF 与 Markdown）。`);
      return;
    }
    handleAskAi([{
      key: `file:${file.id}`,
      kind,
      title: file.name,
      isFixedRevision: false,
      fileId: file.id
    }]);
  };

  const handleOpenDocument = useCallback((node: CanvasNodeProjection) => {
    if(!node.primaryFile&&!node.primaryAsset){onMessage('该文档对象缺少可读取的文件或资产引用');return;}
    viewportBridgeRef.current?.remember();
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

  const images=useImages(project.id,ready);
  const alertMessage = images.warning || chat.view?.saveError || unresolved[0]?.message || project.saveError || extraFailure;

  return (
    <section className="m-workbench" onKeyDown={e=>{
      if(!active||e.nativeEvent.isComposing||e.defaultPrevented||document.querySelector('dialog[open]'))return;
      const el=e.target as HTMLElement;
      if(el.closest('[data-focus-panel],.m-menu,.m-quick-image')||(e.key!=='Escape'&&el.closest('textarea,input,select,[contenteditable="true"]')))return;
      if(e.altKey&&e.key==='ArrowLeft'){e.preventDefault();viewportBridgeRef.current?.back();return;}
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        if (aiOpen && canFocusAi) aiInput.current?.focus();
        else {
          focusAiWhenReady.current = true;
          if (!aiOpen) updateUi(prev => ({ ...prev, aiOpen: true }));
        }
        return;
      }
      if(e.key==='Escape'&&el.closest('aside')){
        if(el.closest('.m-resources-panel')){if(readerSource)setReaderSource(null);else updateUi(prev=>({...prev,resourcesOpen:false}));}
        else if(el.closest('[data-testid="ask-ai-panel"]'))updateUi(prev=>({...prev,aiOpen:false}));
        else if(settingsOpen)updateUi(prev=>({...prev,settingsOpen:false}));
        e.preventDefault();e.currentTarget.querySelector<HTMLElement>('.m-canvas-host')?.focus();
      }
    }} aria-label={`项目工作台：${project.name}`} data-testid="project-workbench" data-project-id={project.id}>
      <header className="m-workbench-bar">
        <div className="m-workbench-title">
          <button onClick={()=>updateUi(prev=>({...prev,settingsOpen:true}))}>{project.name}</button>
          <span>主画布</span><small title={project.path}>{project.path} · Schema {project.schemaVersion}</small>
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
          <button type="button" disabled={busy} onClick={() => void onGoHome()}>主页</button>
          <button type="button" disabled={!ready || busy} onClick={() => void onCloseProject(project.id)}>关闭项目</button>
        </div>
      </header>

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
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onExecuteCommand(project.id, item.command, true)}>重试保存</button>
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onDiscardFailed(project.id, item.command)}>放弃此未保存操作</button>
              </span>
            ))}
            <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onRescue(project.id)}>抢救导出</button>
          </div>
        </div>
      )}

      {delivery&&<dialog ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={()=>setDelivery(null)} aria-label="登记 HTML 交付物"><strong>{delivery.entry.path}</strong><p>选择页面使用的本地附件</p>
        {files.filter(f=>f.id!==delivery.entry.id && f.status!=='missing' && deliveryMime(f.name) && f.path.startsWith(delivery.entry.path.slice(0,delivery.entry.path.lastIndexOf('/')+1))).map(f=><label key={f.id}><input type="checkbox" checked={attachments.includes(f.id)} onChange={e=>setAttachments(old=>e.target.checked?[...old,f.id]:old.filter(id=>id!==f.id))}/>{f.path}</label>)}
        <button disabled={fileBusy||attachments.length>99} onClick={()=>void placeDelivery()}>建立交付物</button><button disabled={fileBusy} onClick={()=>setDelivery(null)}>取消</button></dialog>}
      <div className="m-workbench-body">
        <ResourcesPanel
          hiddenNodes={projection?.nodes.filter(n=>n.hidden)??[]} onLocateObject={id=>{const n=projection?.nodes.find(n=>n.objectId===id&&!n.hidden);if(n)viewportBridgeRef.current?.locate(n.instanceId);else onMessage('无可见摆放');}}
          onRestore={async(n,locate)=>{if(locate)pendingLocate.current=n.instanceId;if(await runCommand({type:'batch',actions:[{type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,hidden:false}]})){
            return;
          }pendingLocate.current=null;}}
          onRestoreBatch={async list => {
            if (!list.length) return;
            await runCommand({
              type: 'batch',
              actions: list.map(n => ({ type: 'organize', instanceId: n.instanceId, expectedRowVersion: n.instanceRowVersion, hidden: false }))
            });
          }}
          open={resourcesOpen}
          projectId={project.id}
          files={files}
          directories={directories}
          fileWarnings={fileWarnings}
          trashItems={trashItems}
          imports={imports}
          contents={projection?.contents ?? []}
          busy={busy || fileBusy}
          error={fileError}
          activeReaderSource={readerSource}
          onRefreshFiles={() => scanFiles(true)}
          onRefreshTrash={loadTrash}
          onImportFiles={() => handleImportFiles()}
          onPlaceFile={f => handlePlaceFile(f)}
          onPlaceFiles={list => handlePlaceFilesBatch(list)}
          onPlaceFolder={folderPath => handlePlaceFolder(folderPath)}
          onPlaceContent={c => handlePlaceContent(c)}
          onPlaceContents={list => handlePlaceContentsBatch(list)}
          onCopyContent={c => handleCopyContent(c)}
          onRenameContent={handleRenameContent}
          onPreviewDeliverable={handlePreviewDeliverable}
          onOpenExternal={handleOpenExternal}
          onAskAi={handleAskAi}
          onAskAiFile={handleAskAiFile}
          onFilesUpdated={(nextFiles, nextDirs) => {
            setFiles(nextFiles);
            if (nextDirs) setDirectories(nextDirs);
            setMediaNonce(v => v + 1);
          }}
          onTrashUpdated={setTrashItems}
          onReloadCanvas={loadCanvas}
          onMessage={onMessage}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onClearReader={() => setReaderSource(null)}
          onClose={() => updateUi(prev => ({ ...prev, resourcesOpen: false, resourcesTouched: true }))}
        />

        <div className="m-canvas-area">
          {projection ? (
            <ReactFlowProvider key={project.id}>
              <CanvasView
                capturePanels={()=>()=>{setReaderSource(readerSource);updateUi(prev=>({...prev,resourcesOpen,aiOpen,settingsOpen}));}}
                onMessage={onMessage} modalOpen={settingsOpen}
                imageSettings={props.modelSettings} imageCards={images.cards}
                projectId={project.id}
                projection={projection}
                disabled={!active || !ready || busy}
                showEmptyHint={!aiOpen && !chat.draft.text && !chat.view?.entries.length}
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
                onDropResourceFiles={(fileIds, anchor) => {
                  const chosen = fileIds.map(id => files.find(f => f.id === id)).filter((f): f is ProjectFile => Boolean(f));
                  return handlePlaceFilesBatch(chosen, anchor);
                }}
                onDropResourceFolder={(folderPath, anchor) => handlePlaceFolder(folderPath, anchor)}
                onDropResourceObject={(objectId, anchor) => {
                  const content = projection.contents.find(c => c.objectId === objectId);
                  return content ? handlePlaceContent(content, anchor) : Promise.resolve();
                }}
                onDropResourceObjects={(objectIds, anchor) => {
                  const chosen = objectIds
                    .map(id => projection.contents.find(c => c.objectId === id))
                    .filter((c): c is WorkspaceContentSummary => Boolean(c));
                  return handlePlaceContentsBatch(chosen, anchor);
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
          project={project}
          onRename={props.onRename}
          ready={ready}
          onCatalogChange={setSkillCatalog}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onClose={() => updateUi(prev => ({ ...prev, settingsOpen: false }))}
        />

        <AskAiPanel
          imageCards={images.cards}
          open={aiOpen}
          inputRef={aiInput}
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
