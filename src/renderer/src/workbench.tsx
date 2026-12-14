import { takeRefs } from './ai-drag';
import { externalInputs } from '../../shared/projects';
import { useText } from "./text";
import type { WorkbenchSelection } from '../../shared/contracts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { deliveryMime,deliveryPath } from '../../shared/deliverables';
import { MAX_BATCH_ACTIONS } from '../../shared/projects';
import { copyPlacements } from './canvas/organization';
import type { AssetResult, ProjectFile, Source } from '../../shared/assets';
import { scopeUsesVision } from '../../shared/documents';
import type { SearchHit } from '../../shared/search';
import type {
  CanvasGroup,
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  ChatWindow,
  FailedCommand,
  ExplorationCommand,
  EvolutionRevision,
  MatrixImage,
  DeliveryIdentity,
  PresentationSteps,
  PresentationTarget,
  ProjectInfo,
  SelectionIdentity,
  WorkLocation,
  WorkspaceAction,
  WorkspaceCommand,
  WorkspaceContentSummary
} from '../../shared/projects';
import { useChat } from './use-chat';
import type { ChatDraft, ChatSource, TopicConflict } from '../../shared/sessions';
import type { MemoryRevisionInfo } from '../../shared/memory';
import type { ModelSettings } from '../../shared/model-config';
import type { CanvasNavigation, SendShortcut } from '../../shared/preferences';
import { matchesShortcut, shortcuts as shortcutDefaults, type ShortcutOverrides } from '../../shared/shortcuts';
import { useSkillCatalog } from './use-skill-catalog';
import { ImageOperationCard,QuickImage,useImages,type QuickDraft } from './image-generation';
import { ImageEditor, type ImageEditorDraft, type EditorReferenceOption } from './image-editor';
import { ImageEditResults } from './image-edit-results';
import type { EditorTarget } from '../../shared/images';
import type { ChatEntry } from './chat-history';
import { AskAiPanel } from './ask-ai';
import type { MemoryMatch, UnsavedMemoryDraft } from './memory-panel';
import type { BackupDialog } from './project-backup';
import { ProjectSettingsPanel, type ProjectSettingsDraft } from './project-settings-panel';
import { isSkillDraftDirty, type SkillDraft, type SkillEditor } from './skill-file-editor';
import { DeliveryExportDialog, type ExportDialogSelection, type ExportItems } from './delivery-export';
import { CanvasView, type CanvasTool, type EditingTopic, type ViewportBridge } from './canvas/CanvasView';
import { deliveryIdentity, JoinDeliveryDialog, type DeliveryJoin, type DeliveryMove } from './canvas/delivery';
import { PresentationControls, usePresentationOrder } from './canvas/presentation';
import type { UsageReport } from '../../shared/model-config';
import {
  DEFAULT_DOC_SIZE,
  DEFAULT_LINK_SIZE,
  DEFAULT_TOPIC_SIZE,
  cascadeAnchor,
  isEditableTarget,
  imageInitialSize,
  layoutPlacementGeometries,
  nextOrder,
  projectedMaterial, hasMedia,
  toExplicitAiRef,
  type ExplicitAiRef
} from './canvas/placement';
import { ImageViewer, type ImageViewerItem } from './image-viewer';
import { MAX_COMPARE_ITEMS, validateCompareSelection } from './image-viewer-coords';
import { refForFile } from './resource-files';
import { materialKind, ResourcesPanel, type ResourceLocation } from './resources';
import { DocumentReader, originalDocument, type DocumentTarget } from './document-reader';
import { ProjectSearch, type SearchAction, type SearchCommand } from './project-search';
import { clearPlacement, collapsedCanvasCards, deliveryAt, explorationAnchorGeometry, explorationGeometry } from '../../shared/canvas-placement';
import { ExplorationHistory, traySize, type ExplorationActions, type Tray } from './exploration';
import { EvolutionView, evolutionPlacement, useEvolution, type EvolutionBridge, type EvolutionFocus } from './evolution-view';
import { ObjectDetails } from './canvas/ObjectDetails';
import { EvolutionMemory } from './evolution-memory';
import { MatrixView, type MatrixBridge, type MatrixFocus } from './matrix-view';
import { useMatrix } from './use-matrix';
import { HtmlTextEditor, type HtmlDraft } from './html-text-editor';

export type FlushWorkbench = (reason?: 'switch' | 'close' | 'backup' | 'move') => Promise<WorkbenchSelection | undefined>;

export type PendingCommand = FailedCommand & { attemptId?: string; unconfirmed?: 'initial' | 'retry' };

export interface ProjectUiState {
  initialSelection?: WorkbenchSelection;
  settingsDraft?: ProjectSettingsDraft;
  skillDraft?: SkillDraft | null;
  htmlDraft?: HtmlDraft;
  view?: WorkLocation['view'];
  editing: EditingTopic | null;
  unsavedChat: { sessionId: string; draft: ChatDraft } | null;
  unsavedMemory: UnsavedMemoryDraft | null;
  unsavedView: CanvasViewState | null;
  viewError?: string;
  imageDraft?: ImageEditorDraft;
  quickDraft?: QuickDraft;
  evolutionDraft?: QuickDraft;
  fillDraft?: import('./matrix-fill').FillDraft;
  aiOpen: boolean;
  chatWindow: ChatWindow;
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
    chatWindow: { mode: 'float' },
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
  unresolved: PendingCommand[];
  onFailedCommands: (commands: PendingCommand[]) => void;
  closeFailure?: string;
  dismissCloseFailure: () => void;
  onExecuteCommand: (projectId: string, command: WorkspaceCommand, retry?: boolean) => Promise<boolean>;
  onDiscardFailed: (item: PendingCommand) => Promise<void>;
  onBackup: (action: BackupDialog) => void;
  onRescue: (projectId: string) => Promise<void>;
  onRename: (name: string, expectedName: string) => Promise<boolean>;
  onCloseProject: (projectId: string) => Promise<void>;
  onGoHome: () => Promise<void>;
  onMessage: (message: string) => void;
  registerBeforeLeave: (projectId: string, fn: FlushWorkbench) => () => void;
  modelSettings: ModelSettings|null;
  navigation: CanvasNavigation;
  shortcuts: ShortcutOverrides;
  sendShortcut: SendShortcut;
  onModelSettings: () => void;
}

export function ProjectWorkbench(props: ProjectWorkbenchProps) {
  const t = useText();
  const {
    active, project, ready, busy, uiState, onUpdateUiState, unresolved, onFailedCommands,
    onExecuteCommand, onDiscardFailed, onRescue, onCloseProject, onGoHome, onMessage, registerBeforeLeave, shortcuts
  } = props;

  const { editing, aiOpen, chatWindow, settingsOpen, resourcesOpen, resourcesTouched, tool, imports, unsavedMemory } = uiState;
  const [presentationMode,setPresentationMode]=useState<'compose'|'play'|'free'>();
  const presentationScene=useRef<{restore:()=>void;location?:WorkLocation}|null>(null);
  const [stepIndex,setStepIndex]=useState(0);
  const [suggestion,setSuggestion]=useState<{steps:PresentationSteps;usage?:UsageReport|null}>();
  const suggestionCall=useRef<string|undefined>(undefined);
  const [suggesting,setSuggesting]=useState(false);
  const presentationOrder=usePresentationOrder(project.id,ready,onMessage);
  const flushPresentation=presentationOrder.flush;
  const [deliverySelection,setDeliverySelection]=useState<DeliveryIdentity[]>();
  const view = uiState.view ?? 'canvas';
  const inEvolution = view==='evolution', inMatrix = view==='matrix', inCanvas = view==='canvas';
  const workSelector = inMatrix ? '.m-matrix' : inEvolution ? '.m-evolution' : '.m-canvas-host';
  const viewRef = useRef(view);
  viewRef.current = view;
  const matrix = useMatrix(project.id,ready,active&&(inMatrix||resourcesOpen),onMessage);
  const matrixBridge = useRef<MatrixBridge|null>(null);
  const registerMatrix = useCallback((bridge:MatrixBridge|null)=>{matrixBridge.current=bridge;},[]);
  const [matrixFocus,setMatrixFocus] = useState<MatrixFocus | undefined>(() =>
    uiState.initialSelection?.matrix ? { location: uiState.initialSelection.matrix } : undefined);
  const [matrixDetails,setMatrixDetails] = useState<string>();
  const evolution = useEvolution(project.id,active&&ready&&inEvolution,onMessage);
  const evolutionBridge = useRef<EvolutionBridge|null>(null);
  const registerEvolution = useCallback((bridge:EvolutionBridge|null)=>{evolutionBridge.current=bridge;},[]);
  const [evolutionFocus,setEvolutionFocus] = useState<EvolutionFocus>();
  const [evolutionDetails,setEvolutionDetails] = useState<string>();
  const [evolutionGenerate,setEvolutionGenerate] = useState<Pick<QuickDraft,'sourceTarget'|'sourceTitle'>|undefined>(uiState.evolutionDraft);
  const [evolutionMemory,setEvolutionMemory] = useState<string>();
  const [memorySourceJump,setMemorySourceJump] = useState<{sessionId:string;seq:number}>();
  const history = useRef<(() => void)[]>([]);
  const back = () => history.current.pop()?.();
  const pushBack = (restore:()=>void) => {history.current.push(restore);if(history.current.length>32)history.current.shift();};

  const [projection, setProjection] = useState<CanvasProjection | null>(null);
  const [tray,setTray] = useState<Tray|null>(null);
  const trayRef=useRef<Tray|null>(null);
  const [explorationReady,setExplorationReady] = useState<string>();
  const seenExploration = useRef<Set<string> | null>(null);
  const awaitingExploration = useRef(new Map<string,number>());
  const [imageSurface, setImageSurface] = useState<{ target: EditorTarget; resetCrop?: boolean } | { operationId: string } | undefined>(() => uiState.imageDraft && { target: uiState.imageDraft.target });
  const [delivery,setDelivery]=useState<{entry:ProjectFile;anchor:{x:number;y:number};target?:CanvasGroup}|null>(null);
  const [htmlText,setHtmlTarget]=useState<SelectionIdentity | undefined>(uiState.htmlDraft?.target);
  const setHtmlText = (target: SelectionIdentity) => {
    if (!imageSurface) setHtmlTarget(previous => previous ?? target);
  };
  const [exportSelection, setExportSelection] = useState<ExportDialogSelection>();
  const exportItems: ExportItems = (items, multiple) => setExportSelection({ items, multiple });
  const [attachments,setAttachments]=useState<string[]>([]);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [directories, setDirectories] = useState<string[]>([]);
  const { catalog: skillCatalog, reload: reloadSkills } = useSkillCatalog(project.id, ready);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [fileNotice,setFileNotice]=useState('');
  const [reader, setReader] = useState<{target:DocumentTarget;key:number;fileStamp?:string}|null>(null);
  const [sourcePreview, setSourcePreview] = useState<{ title: string; text: string } | null>(null);
  const sourceDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (sourcePreview && !sourceDialog.current?.open) sourceDialog.current?.showModal();
  }, [sourcePreview]);
  const [viewer, setViewer] = useState<{
    id: number;
    items: ImageViewerItem[];
    returnFocus: HTMLElement | null;
    origin: 'canvas' | 'resources' | 'exploration' | 'other';
  } | null>(null);
  const viewerRef = useRef(viewer);
  viewerRef.current = viewer;
  const viewerSeqRef = useRef(0);
  const pendingViewerFocusRef = useRef<{ returnFocus: HTMLElement | null; origin: 'canvas' | 'resources' | 'exploration' | 'other' } | null>(null);
  const [pendingAttributes, setPendingAttributes] = useState<Set<string>>(() => new Set());
  const pendingAttrRef = useRef(new Set<string>());
  const [memoryView,setMemoryView]=useState<{hit?:MemoryMatch}|null>(null);
  const [resourceVersion,setResourceVersion]=useState(0);
  const [resourceLocation,setResourceLocation]=useState<ResourceLocation>({tab:'contents'});
  const [searchOpen,setSearchOpen]=useState(false);
  const searchOrigin=useRef<HTMLElement|null>(null), searching=useRef(false), root=useRef<HTMLElement>(null);
  const searchToken=useRef(0);
  const readerKey=useRef(0);
  const readerLocation=useRef<(()=>DocumentTarget)|null>(null);
  const readerFlush=useRef<()=>Promise<void>>(async()=>{});
  const registerReaderFlush=useCallback((flush:()=>Promise<void>)=>{readerFlush.current=flush;},[]);
  const fileStamp=(file?:ProjectFile)=>file?`${file.id}:${file.mtime}:${file.bytes}:${file.status}`:undefined;
  const [mediaNonce, setMediaNonce] = useState(()=>Date.now());
  const aiInput = useRef<HTMLTextAreaElement>(null);
  const chatScrollFlush = useRef<() => Promise<void>>(async () => {});
  const windowToggle = useRef<HTMLButtonElement>(null);
  const focusAiWhenReady = useRef(false);

  const requestSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const initializedRef = useRef<string | null>(null);
  const initialUnsavedView = useRef(uiState.unsavedView);
  const [saveError, setSaveError] = useState(project.saveError);
  const saveStatusVersion = useRef(0);
  const chatWindowKey = JSON.stringify([aiOpen, chatWindow]);
  const lastChatWindow = useRef(chatWindowKey);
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
  const pendingLocate=useRef<{id:string;remember:boolean}|null>(null);
  useEffect(()=>{const pending=pendingLocate.current;if(pending&&projection?.nodes.some(n=>n.instanceId===pending.id&&!n.hidden)){
    pendingLocate.current=null;viewportBridgeRef.current?.locate(pending.id,pending.remember);
  }},[projection]);
  const viewportBridgeRef = useRef<ViewportBridge|null>(null);

  const closeSearch=useCallback((restore=true)=>{
    const origin=searchOrigin.current;
    searching.current=false;searchToken.current++;setSearchOpen(false);
    if(restore)requestAnimationFrame(()=>{if(activeRef.current&&!searching.current)origin?.focus({preventScroll:true});});
  },[]);
  const openSearch=useCallback(()=>{
    if(searching.current || !activeRef.current || viewerRef.current || document.querySelector('dialog[open]'))return;
    searchOrigin.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    searching.current=true;setSearchOpen(true);
  },[]);
  useEffect(()=>{
    if(!active||!ready||imageSurface||viewer||presentationMode){closeSearch(false);return;}
    const key=(event:KeyboardEvent)=>{
      if (!matchesShortcut(event, 'search', shortcuts)) return;
      if (document.querySelector('dialog[open]:not(.m-project-search)')) return;
      event.preventDefault();event.stopPropagation();
      if (searching.current) root.current?.querySelector<HTMLInputElement>('.m-project-search input')?.focus();
      else openSearch();
    };
    window.addEventListener('keydown',key,true);
    return ()=>window.removeEventListener('keydown',key,true);
  },[active,ready,imageSurface,viewer,presentationMode,closeSearch,openSearch,shortcuts]);

  const updateUi = useCallback((updater: (prev: ProjectUiState) => ProjectUiState) => {
    onUpdateUiState(project.id, updater);
  }, [project.id, onUpdateUiState]);

  const skillEditor = useRef<SkillEditor>(null);
  const updateSkillDraft = useCallback((draft: SkillDraft | null) => updateUi(prev => ({ ...prev, skillDraft: draft })), [updateUi]);
  const closeProjectSettings = () => {
    if (skillEditor.current?.confirmLeave() === false) return false;
    updateUi(prev => ({ ...prev, settingsOpen: false }));
    return true;
  };
  const savingSettings = useRef(false), savingHtml = useRef(false), savingImage = useRef(false);
  const rememberQuick = useCallback((quickDraft?:QuickDraft)=>updateUi(prev=>({...prev,quickDraft})),[updateUi]);
  const rememberEvolution = useCallback((evolutionDraft?:QuickDraft)=>updateUi(prev=>({...prev,evolutionDraft})),[updateUi]);
  const rememberFill = useCallback((fillDraft?:ProjectUiState['fillDraft'])=>updateUi(prev=>({...prev,fillDraft})),[updateUi]);
  const changeHtml = (htmlDraft?: HtmlDraft) => updateUi(prev => ({ ...prev, htmlDraft }));
  function closeHtml() { changeHtml(); setHtmlTarget(undefined); }
  const changeImage = useCallback((imageDraft?: ImageEditorDraft) =>
    updateUi(prev => ({ ...prev, imageDraft })), [updateUi]);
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
  useEffect(() => {
    if (!active || !ready || imageSurface || viewer || presentationMode) return;
    const onKey = (event: KeyboardEvent) => {
      if (!matchesShortcut(event, 'ask', shortcuts)
        || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      setMemoryView(null);
      if (aiOpen && canFocusAi && !memoryView) aiInput.current?.focus({ preventScroll: true });
      else {
        focusAiWhenReady.current = true;
        if (!aiOpen) updateUi(prev => ({ ...prev, aiOpen: true }));
        else if (memoryView) requestAnimationFrame(() => aiInput.current?.focus({ preventScroll: true }));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, ready, imageSurface, viewer, aiOpen, canFocusAi, memoryView, updateUi, shortcuts,presentationMode]);
  const flushChat = chat.flush;
  const loadCanvas = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    const statusVersion = saveStatusVersion.current;
    const targetId = project.id;
    const res = await window.morpho.project({ type: 'canvas', projectId: targetId });
    if (seq !== requestSeqRef.current || activeProjectIdRef.current !== targetId) return;
    if (!res.ok) {
      onMessage(`${res.error.code}: ${res.error.message}`);
      return;
    }
    if (statusVersion === saveStatusVersion.current && res.value.project) setSaveError(res.value.project.saveError);
    if (res.value.canvas) {
      const canvas = res.value.canvas;
      if (initializedRef.current !== targetId) {
        initializedRef.current = targetId;
        if (res.value.failedCommands?.length) onFailedCommands(res.value.failedCommands);
        const saved = initialUnsavedView.current ?? canvas.viewState;
        setProjection({ ...canvas, viewState: saved });
        if (saved?.activeView) updateUi(prev=>({...prev,view:prev.view ?? saved.activeView}));
        if (saved && !resourcesTouchedRef.current) {
          const layout = saved.chatWindow ?? { mode: 'float' as const };
          lastChatWindow.current = JSON.stringify([saved.aiOpen ?? false, layout]);
          updateUi(prev => (prev.resourcesTouched ? prev : {
            ...prev, tool: saved.tool, resourcesOpen: saved.resourcesOpen, aiOpen: saved.aiOpen ?? false, chatWindow: layout, settingsOpen: saved.settingsOpen ?? false
          }));
        }
      } else setProjection(canvas);
    }
  }, [project.id, onFailedCommands, onMessage, updateUi]);

  const scanFiles = useCallback(async (scan = true) => {
    const seq = ++scanSeqRef.current;
    const targetId = project.id;
    if (scan) setFileError('');
    try {
      const res = await window.morpho.asset({ type: scan?'scan':'listFiles', projectId: targetId });
      if (seq !== scanSeqRef.current || activeProjectIdRef.current !== targetId) return;
      if (!res.ok) {
        setFileError(res.error);
        return;
      }
      setFiles(res.value.files ?? []);
      setDirectories(res.value.directories ?? []);

    } catch (err) {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) setFileError(String(err));
    }
  }, [project.id]);

  useEffect(() => {
    if (!ready) return;
    void loadCanvas();
    void scanFiles();
    const onFocus = () => {
      if (!activeRef.current) return;
      void scanFiles();
      void reloadSkills('refresh');
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      requestSeqRef.current++;
      scanSeqRef.current++;
    };
  }, [project.id, ready, loadCanvas, scanFiles, reloadSkills]);

  useEffect(() => window.morpho.onWorkbench(notice => {
    if (notice.type !== 'saveStatus' || notice.projectId !== project.id) return;
    ++saveStatusVersion.current;
    setSaveError(notice.saveError);
    if (notice.failedCommand && notice.saveError !== null) {
      onFailedCommands([{ projectId: notice.projectId, command: notice.failedCommand, message: notice.saveError, attemptId: notice.attemptId }]);
    }
  }), [project.id, onFailedCommands]);

  // Project-scoped commit subscription: reflects changes from UI and any other domain caller (e.g. future Agent tools).
  useEffect(() => {
    if (!ready) return;
    return window.morpho.onProjectChange(change => {
      if (change.projectId!==project.id) return;
      if (change.resourceError) setFileError(change.resourceError);
      else if (change.resources || change.assets.length) void scanFiles(false);
      if (change.resources) setResourceVersion(v=>v+1);
      if (change.resourceAdded) setFileNotice('发现 '+change.resourceAdded+' 个新文件。');
      if (change.media) setMediaNonce(v=>Math.max(v+1,Date.now()));
      if (change.history || change.exploration || change.media || change.objects.length || change.instances.length || change.groups?.length) void loadCanvas();
    });
  }, [project.id, ready, loadCanvas, scanFiles]);

  const explore = useCallback(async (batchId:string,command:ExplorationCommand) => {
    try {
      const res=await window.morpho.project({type:'explore',projectId:project.id,batchId,command});
      if (!res.ok) {
        onMessage(res.error.message);return false;
      }
      return true;
    } catch (err) {onMessage(String(err));return false;}
  },[project.id,onMessage]);
  const changeTray = useCallback((next:Tray|null)=>{
    trayRef.current=next;setTray(next);
  },[]);
  const openTray = useCallback((id:string,mode:Tray['mode']='float',focus?:string)=>{
    changeTray({id,mode,focus,selected:[],touched:false});
    awaitingExploration.current.delete(id);
    setExplorationReady(old=>old===id?undefined:old);
  },[changeTray]);
  const activeSessionId = chat.view?.session.id;
  const traySession = useRef(activeSessionId);
  const trayCanRestore = useRef(false);
  trayCanRestore.current = active && inCanvas && !reader && !presentationMode;
  const closeTray = useCallback<ExplorationActions['close']>((leave)=>{
    const current=trayRef.current;
    if (!current || (leave && (current.id!==leave.batchId || current.mode!=='inline'))) return;
    const session = traySession.current;
    changeTray(null);
    const at=leave && !current.touched && !current.selected.length ? leave.at : undefined;
    const batch=projectionRef.current?.exploration?.find(b=>b.id===current.id);
    if (!at && batch?.images.length) awaitingExploration.current.set(batch.id,batch.items.length);
    void explore(current.id,at?{action:'retain',at}:{action:'close'}).then(ok=>{
      if (ok || traySession.current!==session || trayRef.current) return;
      if (leave && trayCanRestore.current) changeTray({...current,mode:'float'});
      else setExplorationReady(current.id);
    });
  },[changeTray,explore]);
  useEffect(()=>{
    if (!active || traySession.current!==activeSessionId || reader) closeTray();
    else if ((imageSurface || sourcePreview) && trayRef.current?.mode==='inline')
      changeTray({...trayRef.current,mode:'float'});
    traySession.current=activeSessionId;
  },[active,activeSessionId,imageSurface,sourcePreview,reader,changeTray,closeTray]);
  const receivedExploration = chat.view?.entries.filter(e=>e.explorationId).map(e=>e.explorationId).join(',') ?? '';
  useEffect(()=>{if (receivedExploration && ready) void loadCanvas();},[receivedExploration,ready,loadCanvas]);
  useEffect(()=>{
    if (!projection) return;
    // The first snapshot belongs to history, not to a gesture in this workbench.
    const initial=seenExploration.current===null;
    const seen=seenExploration.current ??= new Set<string>();
    const shown=projection.exploration?.find(b=>b.id===trayRef.current?.id);
    if (shown?.anchor && trayRef.current?.mode==='inline' && !explorationAnchorGeometry(projection,shown.anchor))
      changeTray({...trayRef.current,mode:'float'});
    for (const batch of (projection.exploration ?? []).slice().reverse()) {
      const firstSeen=!seen.has(batch.id);
      seen.add(batch.id);
      if (firstSeen && !batch.closed && !initial) {
        const bridge=viewportBridgeRef.current, center=bridge?.center();
        const position=explorationGeometry(projection,batch,traySize);
        const moved=!!center && !!batch.workPoint && Math.hypot(center.x-batch.workPoint.x,center.y-batch.workPoint.y)>180;
        const local=bridge?.inView({x:position.x+60,y:position.y+30}) &&
          (batch.anchor ? !!explorationAnchorGeometry(projection,batch.anchor) : !moved);
        if (active && inCanvas && !presentationScene.current && !trayRef.current && !imageSurface && !sourcePreview && !viewer && !reader && !searching.current &&
          (!batch.sessionId || batch.sessionId===activeSessionId) && local) openTray(batch.id,'inline');
        else awaitingExploration.current.set(batch.id,0);
      } else if (firstSeen && (!batch.closed || (batch.images.length && !batch.items.length))) {
        awaitingExploration.current.set(batch.id,0);
      }
      if (batch.items.length>(awaitingExploration.current.get(batch.id) ?? Infinity)) {
        awaitingExploration.current.delete(batch.id);
        setExplorationReady(batch.id);
      }
    }
  },[active,activeSessionId,projection,openTray,imageSurface,sourcePreview,viewer,reader,changeTray,inCanvas]);

  const saveViewState = useCallback(async (viewState: CanvasViewState) => {
    if (!ready || presentationScene.current || activeProjectIdRef.current !== project.id) return;
    viewState = { ...viewState, aiOpen, chatWindow, settingsOpen, activeView:viewRef.current };
    updateUi(prev => ({ ...prev, unsavedView: viewState }));
    try {
      const res = await window.morpho.project({ type: 'saveViewState', projectId: project.id, viewState });
      updateUi(prev => prev.unsavedView !== viewState ? prev : res.ok
        ? { ...prev, unsavedView: null, viewError: undefined } : { ...prev, viewError: res.error.message });
    } catch {
      updateUi(prev => prev.unsavedView !== viewState ? prev : { ...prev, viewError: t("画布视口保存未确认。") });
    }
  }, [project.id, ready, updateUi, aiOpen, chatWindow, settingsOpen, t]);

  useEffect(() => {
    if (!ready || !active || !viewportBridgeRef.current) return;
    if (lastChatWindow.current === chatWindowKey && view===projection?.viewState?.activeView) return;
    lastChatWindow.current = chatWindowKey;
    void viewportBridgeRef.current.flush();
  }, [ready, active, chatWindowKey, view, projection?.viewState?.activeView]);
  const flushEvolution = evolution.flush;
  const flushMatrix = matrix.flush;
  const cancelSuggestion=useCallback(()=>{
    const operationId=suggestionCall.current;
    if(!operationId)return;
    suggestionCall.current=undefined;setSuggesting(false);
    void window.morpho.project({type:'cancelPresentationSuggestion',projectId:project.id,operationId}).catch(()=>{});
  },[project.id]);
  const restorePresentation=useCallback(()=>{
    const scene=presentationScene.current;
    if(!scene)return;
    cancelSuggestion();
    setSuggestion(undefined);setPresentationMode(undefined);
    // Restore before releasing the view-state gate, including a camera transition still in flight.
    scene.restore();
    presentationScene.current=null;
  },[cancelSuggestion]);
  const flushBeforeLeave = useCallback<FlushWorkbench>(async (reason = 'switch') => {
    if (reason !== 'switch' && (savingSettings.current || savingHtml.current || savingImage.current))
      throw new Error('编辑尚在保存，请稍后重试。');
    if (reason === 'move') {
      if (presentationScene.current) throw new Error('请先退出演示，再移动标签。');
      if (imageSurface && 'target' in imageSurface || htmlText || delivery || document.querySelector('dialog[open]')) {
        throw new Error('请先完成编辑或关闭对话框，再移动标签。');
      }
      if (!viewportBridgeRef.current || fileBusy || chat.busy || pendingAttributes.size) {
        throw new Error('工作台正在处理操作，请稍后再移动。');
      }
    }
    const presented=!!presentationScene.current;
    // A failed draft is retained and explicitly listed for discard on close.
    const draft = flushChat();
    const results = await Promise.allSettled([
      flushPresentation(), reason === 'close' ? draft.catch(() => undefined) : draft, viewportBridgeRef.current?.flush(),
      inEvolution ? flushEvolution() : inMatrix ? flushMatrix() : undefined,
      readerFlush.current(), chatScrollFlush.current(), reason === 'switch' ? undefined : skillEditor.current?.flush()
    ]);
    if (presented && reason === 'switch') restorePresentation();
    const failure = results.find(result => result.status === 'rejected');
    if (failure && reason !== 'switch') throw failure.reason;
    if (reason !== 'move') return;
    const canvas = viewportBridgeRef.current?.captureSelection();
    const matrixLocation = inMatrix && matrix.loaded ? matrixBridge.current?.location() : undefined;
    if (!canvas || (inMatrix && !matrixLocation)) throw new Error('工作台尚未就绪，请稍后再移动。');
    return { canvas, matrix: matrixLocation };
  }, [flushChat,inEvolution,inMatrix,matrix.loaded,flushEvolution,flushMatrix,flushPresentation,restorePresentation,
    imageSurface,htmlText,delivery,fileBusy,chat.busy,pendingAttributes]);

  useEffect(() => registerBeforeLeave(project.id, flushBeforeLeave), [project.id, registerBeforeLeave, flushBeforeLeave]);

  const runCommand = useCallback(async (command: WorkspaceCommand): Promise<boolean> => {
    if (command.type==='batch' && command.actions.length>MAX_BATCH_ACTIONS) {
      onMessage(t("本次需要 {0} 项变更，上限 {1}。请缩小选区；已导入文件可从资料重新放置。", (command.actions.length), (MAX_BATCH_ACTIONS)));
      return false;
    }
    if(command.type==='batch'){
      const frozen=new Set(command.actions.flatMap(a=>a.type==='copy'&&a.fixedSource?[a.sourceRevisionId]:[]));
      for(const revisionId of frozen){
        const r=await window.morpho.project({type:'revision',projectId:project.id,revisionId});
        if(!r.ok||!r.value.revision){onMessage(t("固定来源修订不可用"));return false;}
        for(const ref of r.value.revision.assets){
          const copy=await window.morpho.asset({type:'persist',projectId:project.id,source:{kind:'asset',id:ref.assetId},reason:'history'});
          if(!copy.ok){onMessage(copy.error);return false;}
        }
      }
    }
    return onExecuteCommand(project.id,command);
  }, [project.id, onExecuteCommand, onMessage]);
  const joinDeliveries=useCallback(async (joins:DeliveryJoin[],moves?:DeliveryMove[])=>{
    try {
      if(joins.some(join=>join.items.length>256))throw new Error('每次最多向一个交付区加入 256 项素材，请缩小选区。');
      const result=await window.morpho.project({type:'joinDelivery',projectId:project.id,joins,moves:moves?.length?moves:undefined});
      if(!result.ok)throw new Error(result.error.message);
      const count=joins.reduce((sum,join)=>sum+join.items.length,0);
      if(count)onMessage(t("已固定并加入 {0} 项素材。", (count)));
      await loadCanvas();
      return true;
    } catch(error){onMessage(String(error));return false;}
  },[project.id,onMessage,loadCanvas]);
  const dropDeliveryTarget=useCallback((point:{x:number;y:number})=>{
    const canvas=projectionRef.current;
    return canvas&&deliveryAt(canvas,{...point,width:1,height:1,order:0});
  },[]);

  const openImageViewer = useCallback((items: ImageViewerItem[], origin: 'canvas' | 'resources' | 'exploration' | 'other' = 'other') => {
    if (!items.length) return;
    if (items.length > MAX_COMPARE_ITEMS) {
      onMessage(t("同步看图最多支持 {0} 张图片，当前已选 {1} 张，请缩小选择。", (MAX_COMPARE_ITEMS), (items.length)));
      return;
    }
    const existing = viewerRef.current;
    const returnFocus = existing ? existing.returnFocus : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setViewer({ id: ++viewerSeqRef.current, items, returnFocus, origin });
  }, [onMessage]);

  const closeImageViewer = useCallback((restoreFocus = true) => {
    const current = viewerRef.current;
    if (!current) return;
    pendingViewerFocusRef.current = restoreFocus ? { returnFocus: current.returnFocus, origin: current.origin } : null;
    viewerRef.current = null;
    setViewer(null);
  }, []);

  useLayoutEffect(() => {
    if (viewer || !pendingViewerFocusRef.current) return;
    const pending = pendingViewerFocusRef.current;
    pendingViewerFocusRef.current = null;
    if (!activeRef.current) return;
    if (pending.returnFocus?.isConnected) {
      pending.returnFocus.focus({ preventScroll: true });
      return;
    }
    const fallbackSelector = pending.origin === 'exploration'
      ? '.m-exploration-tray'
      : pending.origin === 'resources'
        ? '.m-resources-panel'
        : workSelector;
    (root.current?.querySelector<HTMLElement>(fallbackSelector)
      ?? root.current?.querySelector<HTMLElement>('.m-canvas-host'))?.focus({ preventScroll: true });
  }, [viewer,workSelector]);

  const removeViewerItem = useCallback((key: string) => {
    const current = viewerRef.current;
    if (!current) return;
    const next = current.items.filter(item => item.key !== key);
    if (!next.length) closeImageViewer(true);
    else setViewer({ ...current, items: next });
  }, [closeImageViewer]);

  useEffect(() => {
    if (!active && viewerRef.current) closeImageViewer(false);
  }, [active, closeImageViewer]);

  const toggleObjectAttribute = useCallback(async (objectId: string, key: 'starred' | 'benchmark', value: boolean) => {
    if (pendingAttrRef.current.has(objectId)) return false;
    const content = projectionRef.current?.contents.find(item => item.objectId === objectId);
    if (!content || content.kind !== 'image') {
      onMessage(t("原图片对象不可用，无法更新标记。"));
      return false;
    }
    pendingAttrRef.current.add(objectId);
    setPendingAttributes(new Set(pendingAttrRef.current));
    try {
      const ok = await runCommand({
        type: 'batch',
        actions: [{
          type: 'attributes',
          objectId: content.objectId,
          expectedRowVersion: content.rowVersion,
          attributes: { [key]: value }
        }]
      });
      await loadCanvas();
      return ok;
    } finally {
      pendingAttrRef.current.delete(objectId);
      setPendingAttributes(new Set(pendingAttrRef.current));
    }
  }, [runCommand, loadCanvas, onMessage]);

  const placeImportedResults = useCallback(async (results: AssetResult[], anchor: { x: number; y: number }, target?:CanvasGroup|null) => {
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
    const items:DeliveryIdentity[]=[];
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
        inputs: []
      });
      if(target)items.push({objectId,revisionId});
      else actions.push({
        type: 'place',
        instanceId,
        objectId,
        geometry: geometries[index]
      });
    });
    const placed=await runCommand({ type: 'batch', actions });
    if(placed&&target) {
      await joinDeliveries([{target:{id:target.id,rowVersion:target.rowVersion},items}]);
      return;
    }
    if(placed && successes.length>=3 && activeRef.current && !document.activeElement?.closest('aside,dialog,input,textarea,[contenteditable]'))
      viewportBridgeRef.current?.selectImported(actions.flatMap(a=>a.type==='place'?[a.instanceId]:[]));
    if(!placed) onMessage(t("摆放未完成，已发布文件可在项目资料中找回。"));
  }, [runCommand,onMessage,joinDeliveries]);

  const handleImportFiles = useCallback(async (anchor?: { x: number; y: number }) => {
    setFileBusy(true);
    setFileError('');
    try {
      const results = await window.morpho.importFiles(project.id);
      if (results.length === 0) return;
      updateUi(prev => ({ ...prev, imports: [...prev.imports, ...results] }));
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
  }, [project.id, updateUi, onMessage, placeImportedResults, scanFiles]);

  const handleDropExternalFiles = useCallback(async (droppedFiles: File[], anchor: { x: number; y: number }) => {
    const target=dropDeliveryTarget(anchor);
    setFileBusy(true);
    setFileError('');
    try {
      const results = await window.morpho.importDroppedFiles(project.id, droppedFiles);
      updateUi(prev => ({ ...prev, imports: [...prev.imports, ...results] }));
      if (results.some(r => !r.ok)) {
        const failed = results.filter(r => !r.ok).map(r => r.error).join('；');
        onMessage(t("部分文件拖入失败：{0}", (failed)));
      }
      await placeImportedResults(results, anchor,target);
      await scanFiles(false);
    } catch (err) {
      const msg = `拖入导入失败：${String(err)}`;
      setFileError(msg);
      onMessage(msg);
    } finally {
      setFileBusy(false);
    }
  }, [project.id, updateUi, onMessage, placeImportedResults, scanFiles,dropDeliveryTarget]);

  const placeResources = useCallback(async (selected: Array<ProjectFile | WorkspaceContentSummary>, anchor?: {x:number;y:number}, folder = false) => {
    if (!selected.length) { onMessage(t("没有可放置的文件。")); return; }
    if (selected.length > MAX_BATCH_ACTIONS) { onMessage(t("选择的项目超出单次放置上限，请缩小选区。")); return; }
    const nodes=projectionRef.current?.nodes??[];
    const raw=anchor??viewportBridgeRef.current?.center()??{x:240,y:180};
    const point=anchor?raw:cascadeAnchor(raw,nodes);
    const target=anchor&&dropDeliveryTarget(anchor);
    setFileBusy(true);
    try {
      const drafts: {id:string;size:{width:number;height:number};actions:WorkspaceAction[];source:DeliveryIdentity}[]=[];
      const errors: string[]=[];
      const used = new Set<string>();
      const addContent=(item:WorkspaceContentSummary) => {
        const size=item.kind==='image'?imageInitialSize(item.primaryAsset?.width,item.primaryAsset?.height):
          item.kind==='link'?DEFAULT_LINK_SIZE:item.kind==='topic'?DEFAULT_TOPIC_SIZE:DEFAULT_DOC_SIZE;
        const copy=!target&&(item.placedCount>0 || used.has(item.objectId));
        used.add(item.objectId);
        const id=copy?crypto.randomUUID():item.objectId;
        drafts.push({id,size,source:{objectId:item.objectId,revisionId:item.headRevisionId},
          actions:copy?[{type:'copy',sourceRevisionId:item.headRevisionId,objectId:id,revisionId:crypto.randomUUID()}]:[]});
      };
      for (const item of selected) {
        if ('objectId' in item) { addContent(item); continue; }
        if (item.status==='missing') { errors.push(item.path+'：文件缺失'); continue; }
        if (deliveryMime(item.name)==='text/html') {
          const existing=projectionRef.current?.contents.find(c=>c.kind==='deliverable'&&(c.primaryFile?.id===item.id || (item.assetId && c.primaryAsset?.id===item.assetId)));
          if (existing) { addContent(existing); continue; }
          if (selected.length===1 && !folder) { setAttachments([]);setDelivery({entry:item,anchor:point,target:target||undefined});return; }
          errors.push(item.path+'：请单独选择 HTML 入口及附件');
          continue;
        }
        const kind=materialKind(item);
        if (!kind) { errors.push(item.path+'：不支持放上画布'); continue; }
        const result=await window.morpho.asset({type:'read',projectId:project.id,source:{kind:'file',id:item.id},start:1,count:1});
        if (!result.ok) { errors.push(item.path+'：'+result.error); continue; }
        const currentAsset=result.value.asset;
        const existing=projectionRef.current?.contents.find(content=>{
          if (content.kind!==kind) return false;
          const source=projectedMaterial(content);
          return source?.kind==='file' && source.id===item.id && (!content.primaryAsset || content.primaryAsset.id===currentAsset?.id) ||
            source?.kind==='asset' && currentAsset?.ownership==='morpho_output' && source.id===currentAsset.id;
        });
        if (existing) { addContent(existing); continue; }
        const meta=result.value.metadata;
        const size=kind==='image'?imageInitialSize(meta?.width,meta?.height):DEFAULT_DOC_SIZE;
        const id=crypto.randomUUID(),revisionId=crypto.randomUUID();
        drafts.push({id,size,source:{objectId:id,revisionId},actions:[{type:'create',objectId:id,revisionId,kind,
          content:{version:1,title:item.name,text:''},assets:currentAsset?[{assetId:currentAsset.id,role:'original'}]:[],
          files:[{fileId:item.id,role:'source'}],inputs:[]}]});
      }
      if (!drafts.length) { if(errors.length) onMessage(errors.join('；')); return; }
      if(target) {
        const actions=drafts.flatMap(draft=>draft.actions);
        if(!actions.length||await runCommand({type:'batch',actions}))
          await joinDeliveries([{target:{id:target.id,rowVersion:target.rowVersion},items:drafts.map(draft=>draft.source)}]);
        if(errors.length)onMessage(errors.join('；'));
        return;
      }
      const geometries=layoutPlacementGeometries(drafts.map(d=>d.size),point,nextOrder(nodes));
      const instanceIds=drafts.map(()=>crypto.randomUUID());
      const actions=drafts.flatMap((draft,index):WorkspaceAction[]=>[...draft.actions,
        {type:'place',objectId:draft.id,instanceId:instanceIds[index],geometry:geometries[index]}]);
      const placed=await runCommand({type:'batch',actions});
      if (errors.length) onMessage(errors.join('；'));
      if (placed && instanceIds.length>=3 && activeRef.current && !document.activeElement?.closest('aside,dialog,input,textarea,[contenteditable]')) {
        viewportBridgeRef.current?.selectImported(instanceIds);
      }
    } finally { setFileBusy(false); }
  }, [project.id,onMessage,runCommand,joinDeliveries,dropDeliveryTarget]);
  const handleCopyContent = useCallback(async (item: WorkspaceContentSummary) => {
    const objectId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    await runCommand({ type: 'batch', actions: [{ type: 'copy', sourceRevisionId: item.headRevisionId, objectId, revisionId }] });
  }, [runCommand]);

  async function placeDelivery(){
    if(!delivery)return;
    setFileBusy(true);
    try{
      const {entry,anchor,target}=delivery, prefix=entry.path.slice(0,entry.path.lastIndexOf('/')+1);
      const assets=[];
      for(const file of [entry,...files.filter(f=>attachments.includes(f.id))]){
        const name=file.path.slice(prefix.length);
        if(!file.path.startsWith(prefix)||!deliveryPath(name))throw new Error('附件须位于入口目录内并使用有效相对路径');
        const r=await window.morpho.asset({type:'persist',projectId:project.id,source:{kind:'file',id:file.id},reason:'attachment'});
        if(!r.ok||!r.value.asset)throw new Error(r.ok?'附件无法固定':r.error);
        assets.push({assetId:r.value.asset.id,role:file===entry?'entry':'attachment:'+name});
      }
      const objectId=crypto.randomUUID(),revisionId=crypto.randomUUID();
      const actions:WorkspaceAction[]=[{type:'create',objectId,revisionId,kind:'deliverable',content:{version:1,title:entry.name,text:''},assets,files:[{fileId:entry.id,role:'entry'}],inputs:[]}];
      if(!target)actions.push({type:'place',objectId,instanceId:crypto.randomUUID(),
        geometry:layoutPlacementGeometries([DEFAULT_DOC_SIZE],anchor,nextOrder(projectionRef.current?.nodes??[]))[0]});
      if(await runCommand({type:'batch',actions})) {
        setDelivery(null);
        if(target)await joinDeliveries([{target:{id:target.id,rowVersion:target.rowVersion},items:[{objectId,revisionId}]}]);
      }
    }catch(error){onMessage(String(error));}finally{setFileBusy(false);}
  }
  const handlePasteClipboard = useCallback(async (anchor: { x: number; y: number }) => {
    try {
      const pasted = await window.morpho.pasteClipboard(project.id);
      if (pasted.kind==='canvas') {
        if (pasted.value.projectId!==project.id) { onMessage(t("仅支持在原项目内粘贴画布对象")); return; }
        const items=pasted.value.items;
        const dx=anchor.x-items[0].geometry.x, dy=anchor.y-items[0].geometry.y;
        await runCommand({type:'batch',actions:copyPlacements(items,dx,dy,nextOrder(projectionRef.current?.nodes ?? []))});
        return;
      }
      if (pasted.kind === 'empty') return;
      if (pasted.kind === 'image') {
        updateUi(prev => ({ ...prev, imports: [...prev.imports, pasted.result] }));
        if (!pasted.result.ok) {
          onMessage(t("粘贴图片失败：{0}", (pasted.result.error)));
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
            { type: 'create', objectId, revisionId, kind: 'link', origin:'manual', content: { version: 1, title: pasted.title, text: '', url: pasted.url }, assets: [], inputs: [], files: [] },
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
          { type: 'create', objectId, revisionId, kind: 'topic', origin:'manual', content: { version: 1, title, text: pasted.text }, assets: [], inputs: [], files: [] },
          { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
        ]
      });
    } catch (err) {
      onMessage(t("粘贴失败：{0}", (String(err))));
    }
  }, [project.id, updateUi, onMessage, placeImportedResults, scanFiles, runCommand]);

  const handleStartEdit = useCallback((node: CanvasNodeProjection) => {
    if (node.kind!=='topic') return;
    if (node.fixedRevisionId) {
      setSourcePreview({title:node.content.title+' · '+t("固定版本"),text:node.content.text});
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
  }, [t, updateUi]);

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

  function handleAskAi(incoming: ExplicitAiRef[], sessionId = chat.currentSession(), appendedText?: string) {
    if (!incoming.length) {
      onMessage(t("请选择可读取的画布对象或项目资料。"));
      return false;
    }
    const identity = (ref: ExplicitAiRef) => 'documentScope' in ref
      ? JSON.stringify([ref.assetId ?? ref.fileId, ref.revisionId, ref.documentVersion, ref.documentScope])
      : JSON.stringify([ref.revisionId ?? ref.key,refSource(ref)?.id,ref.isFixedRevision,ref.purpose]);
    let reason = '会话已切换或正在保存，内容尚未带入。';
    const added = chat.change(draft => {
      const keys = new Set(draft.refs.map(identity));
      const refs = [...draft.refs];
      for (const ref of incoming) {
        const key = identity(ref);
        if (!keys.has(key) && !refs.some(r=>r.key===ref.key)) { keys.add(key); refs.push(ref); }
      }
      const pixels = refs.filter(r => r.kind === 'image' || 'documentScope' in r && scopeUsesVision(r.documentScope)).length;
      if (pixels > 8 || refs.length > 24) {
        reason = '每条消息最多带入 24 项引用，其中最多 8 项图片或视觉范围。';
        return draft;
      }
      if (refs.length === draft.refs.length && !appendedText) { reason = '所选内容已在草稿中。'; return draft; }
      const text = appendedText ? [draft.text, appendedText].filter(Boolean).join('\n\n') : draft.text;
      if (text.length > 64_000) { reason = '草稿指令超出 64000 字符。'; return draft; }
      if (refs.length < draft.refs.length + incoming.length) onMessage(t("已带入新增内容，跳过了重复引用。"));
      return { ...draft, refs, text };
    }, sessionId);
    if (!added) { onMessage(reason); return false; }
    const focus = incoming.some(ref => 'documentScope' in ref || 'editorMaterial' in ref || 'historical' in ref);
    if (focus) focusAiWhenReady.current = true;
    updateUi(prev => ({ ...prev, aiOpen: true }));
    if (focus && aiOpen && canFocusAi) { focusAiWhenReady.current = false; requestAnimationFrame(() => aiInput.current?.focus()); }
    return true;
  }

  function askSelection(refs:ExplicitAiRef[]) { void attachToChat(refs); }
  function askHtml(target:SelectionIdentity,fixed=false,canvas=projection) {
    const placement=canvas?.nodes.find(node=>node.instanceId===target.instanceId && node.revisionId===target.revisionId);
    const object=canvas?.contents.find(item=>item.objectId===target.objectId && item.headRevisionId===target.revisionId);
    const reference=placement ?? (!fixed && !target.instanceId ? object : undefined);
    return handleAskAi([reference ? toExplicitAiRef(reference) : {key:'html:'+target.revisionId,kind:'deliverable',
      title:'HTML 交付稿',objectId:target.objectId,revisionId:target.revisionId,isFixedRevision:true,historical:true}]);
  }
  useEffect(()=>window.morpho.onDeliveryPreviewAction(({action,message,...target})=>{
    if (target.projectId!==project.id || !activeRef.current || document.getElementById('root')!.inert) return;
    if (action==='error') onMessage(message ?? t("交付物操作未完成。"));
    else if (action==='ask') askHtml(target);
    else if (action==='text') setHtmlText(target);
    else exportItems([{kind:'object',objectId:target.objectId,revisionId:target.revisionId}],true);
  }));

  const contentRefs = (projection?.contents ?? []).filter(content => !content.explorationOnly).map(toExplicitAiRef);
  const refProjection = (ref: ExplicitAiRef) => ref.instanceId
    ? projection?.nodes.find(node => node.instanceId === ref.instanceId && node.revisionId === ref.revisionId)
    : ref.objectId ? projection?.contents.find(content => content.objectId === ref.objectId && content.headRevisionId === ref.revisionId) : undefined;
  const refSource = (ref: ExplicitAiRef): Exclude<Source, { kind: 'frozen' }> | null => {
    // Older object drafts could store both the primary asset and the bound file.
    if (ref.assetId && ref.fileId && !('documentScope' in ref)) {
      const item = refProjection(ref);
      if (item) return projectedMaterial(item);
    }
    return ref.assetId ? { kind: 'asset', id: ref.assetId } : ref.fileId ? { kind: 'file', id: ref.fileId } : null;
  };
  const missingFiles = new Set(files.filter(file => file.status === 'missing').map(file => file.id));
  const readableSource = (source: ReturnType<typeof refSource>): source is NonNullable<ReturnType<typeof refSource>> =>
    !!source && (source.kind === 'asset' || !missingFiles.has(source.id));
  const chatAttachments = [
    ...files.flatMap(refForFile), ...contentRefs
  ].map(ref => ({ ref, available: ref.kind !== 'image' && ref.kind !== 'document' || readableSource(refSource(ref)) }));

  async function attachToChat(refs: ExplicitAiRef[], sessionId = chat.currentSession()) {
    if (!refs.length) { onMessage(t("没有可带入的内容。")); return false; }
    try {
      const prepared = await Promise.all(refs.map(async ref => {
        if (ref.kind !== 'image' && ref.kind !== 'document') return ref;
        const source = refSource(ref);
        if (!readableSource(source)) throw new Error(`「${ref.title}」缺少可读取的资料。`);
        if(ref.kind==='image') {
          const result=await window.morpho.asset({type:'read',projectId:project.id,source,start:1,count:1});
          if(!result.ok || !result.value.metadata?.mime.startsWith('image/'))
            throw new Error(result.ok ? t("图片不可用") : result.error);
          return ref;
        }
        if ('documentScope' in ref) return ref;
        const item = 'historical' in ref && ref.historical ? undefined : refProjection(ref);
        const identity = item && projectedDocument(item)?.identity;
        const result = await window.morpho.asset({ type: 'document', projectId: project.id, source });
        if (!result.ok || !result.value.document) throw new Error(result.ok ? `「${ref.title}」没有可读取的文档版本。` : result.error);
        const { mime, version } = result.value.document;
        return { ...ref, key: ref.key + ':' + version, kind: 'document' as const, isFixedRevision: source.kind === 'asset',
          assetId: source.kind === 'asset' ? source.id : undefined, fileId: source.kind === 'file' ? source.id : identity?.fileId,
          documentVersion: version, documentMime: mime,
          documentScope: { kind: 'whole' as const } };
      }));
      if (!activeRef.current) { onMessage(t("项目已切换，内容尚未带入。")); return false; }
      return handleAskAi(prepared, sessionId);
    } catch (e) { onMessage(String(e)); return false; }
  }
  async function importChatFiles(dropped?: File[]) {
    const sessionId = chat.currentSession();
    if (fileBusy || !sessionId) { onMessage(t("请等待当前资料操作结束或先选择会话。")); return; }
    setFileBusy(true);
    try {
      const results = dropped ? await window.morpho.importDroppedFiles(project.id, dropped) : await window.morpho.importFiles(project.id);
      if (!results.length) return;
      updateUi(prev => ({ ...prev, imports: [...prev.imports, ...results] }));
      const selected = results.flatMap(r => {
        if (!r.ok) {
          onMessage(r.error); return [];
        }
        return r.value.file ? refForFile(r.value.file) : [];
      });
      await scanFiles(false);
      if (selected.length && !await attachToChat(selected, sessionId)) onMessage(t("资料已导入项目，尚未带入会话。"));
      else if (!selected.length && results.some(r => r.ok)) onMessage(t("资料已导入。此格式无法作为会话附件。"));
    } catch (e) { onMessage(String(e)); }
    finally { setFileBusy(false); }
  }
  function dropInChat(event: DragEvent) {
    const data = event.dataTransfer;
    if (data.files.length) {
      event.preventDefault(); event.stopPropagation();
      void importChatFiles(Array.from(data.files));
      return;
    }
    const refs=takeRefs(data,project.id);
    if(!refs)return;
    event.preventDefault();event.stopPropagation();
    if(refs.some(ref=>ref.objectId ? ('previewRevisionId' in ref && ref.previewRevisionId ?
      !projection?.exploration?.some(batch=>batch.items.some(item=>item.originalRevisionId===ref.previewRevisionId &&
        item.attachments.some(a=>a.objectId===ref.objectId && a.assetId===ref.assetId && a.revisionId===ref.revisionId))) :
      !refProjection(ref)) : !files.some(file=>file.id===ref.fileId))) {
      onMessage(t("资料已变化，请重新选择。"));return;
    }
    askSelection(refs);
  }

  function openReader(target:DocumentTarget, remember=true) {
    if(remember)rememberLocation();
    readerLocation.current=null;
    setReader({target,key:++readerKey.current,fileStamp:target.source.kind==='file'?fileStamp(files.find(f=>f.id===target.source.id)):undefined});
  }
  function closeReader() {
    readerLocation.current=null;
    setReader(null);
    focusWork();
  }
  function projectedDocument(item:CanvasNodeProjection|WorkspaceContentSummary):DocumentTarget|null {
    const source=projectedMaterial(item);
    if(!source)return null;
    const placed='instanceId' in item;
    return {source,name:item.primaryFile?.name,identity:{
      fileId:item.primaryFile?.id ?? (placed&&item.fixedRevisionId ? item.files[0]?.fileId : undefined),
      revisionId:placed?item.revisionId:item.headRevisionId,instanceId:placed?item.instanceId:undefined
    }};
  }
  function handleOpenDocument(node: CanvasNodeProjection) {
    const target=projectedDocument(node);
    if(!target){onMessage(t("该文档对象缺少可读取的文件或资产引用"));return;}
    openReader(presentationScene.current?{...target,readOnly:true}:target,!presentationScene.current);
  }

  const handleOpenExternal = useCallback((url: string) => {
    void window.morpho.openExternal(url).catch(err => onMessage(t("打开链接失败：{0}", (String(err)))));
  }, [onMessage]);

  const focusCanvas=()=>requestAnimationFrame(()=>root.current?.querySelector<HTMLElement>('.m-canvas-host')?.focus({preventScroll:true}));
  const focusWork=(selector=workSelector)=>requestAnimationFrame(()=>root.current?.querySelector<HTMLElement>(selector)?.focus({preventScroll:true}));
  const capturePanels=()=>{
    const target=reader && (readerLocation.current?.()??reader.target);
    const savedTray=trayRef.current;
    const focused=searching.current ? searchOrigin.current : document.activeElement;
    const panel=root.current?.querySelector<HTMLElement>('.m-resources-panel .m-panel-body');
    const scroll=panel?.scrollTop;
    return ()=>{
      if(target)openReader(target,false);else {readerLocation.current=null;setReader(null);}
      setResourceLocation(resourceLocation);setMemoryView(memoryView);
      changeTray(savedTray);
      updateUi(prev=>({...prev,resourcesOpen,aiOpen,chatWindow,settingsOpen:settingsOpen || isSkillDraftDirty(prev.skillDraft),view}));
      requestAnimationFrame(()=>{
        if(panel&&scroll!==undefined)panel.scrollTop=scroll;
        if(focused instanceof HTMLElement&&focused.isConnected)focused.focus({preventScroll:true});
        else if(!target)focusWork();
      });
    };
  };

  const workLocation = () => presentationScene.current ? presentationScene.current.location : inMatrix ? matrixBridge.current?.location() :
    inEvolution ? evolutionBridge.current?.location() : viewportBridgeRef.current?.workLocation();
  function enterPresentation(stepId?:string,fromSearch=false) {
    const bridge=viewportBridgeRef.current;
    if(!bridge||!projection || editing||(!fromSearch && reader)||imageSurface||viewer)return false;
    if(settingsOpen && (!fromSearch || !closeProjectSettings()))return false;
    const panels=capturePanels(), canvas=bridge.captureCanvas();
    const location=workLocation(), evolutionState=evolution.stateRef.current;
    void bridge.flush().catch(error=>onMessage(String(error)));
    presentationScene.current={location,restore:()=>{
      panels();canvas();
      if(location?.view==='matrix')setMatrixFocus({location});
      if(location?.view==='evolution') {
        evolution.patch(evolutionState);
        setEvolutionFocus({viewport:location.viewport});
      }
    }};
    if(fromSearch)setReader(null);
    setStepIndex(Math.max(0,presentationOrder.steps.findIndex(step=>step.id===stepId)));setPresentationMode('compose');
    updateUi(prev=>({...prev,view:'canvas'}));
    focusCanvas();
    if(stepId)requestAnimationFrame(()=>{
      const step=presentationOrder.steps.find(item=>item.id===stepId);
      if(step)bridge.showStep(step.target,true);
    });
    return true;
  }
  const workingSteps=suggestion?.steps??presentationOrder.steps;
  function changePresentation(steps:PresentationSteps) {
    if(steps.length>256){onMessage(t("每套演示最多 256 个步骤。"));return;}
    if(suggestion)setSuggestion({...suggestion,steps});
    else presentationOrder.change(steps);
  }
  function pickPresentation(target:PresentationTarget) {
    if(!presentationOrder.loaded)return;
    const chosen=workingSteps.find(step=>step.target.id===target.id&&step.target.kind===target.kind);
    changePresentation(chosen?workingSteps.filter(step=>step!==chosen):[...workingSteps,{id:crypto.randomUUID(),target,cue:''}]);
  }
  function jumpPresentation(index:number,immediate=false) {
    const step=workingSteps[index];
    if(!step)return;
    setStepIndex(index);
    if(presentationMode==='free')setPresentationMode('play');
    requestAnimationFrame(()=>{
      if(presentationScene.current)viewportBridgeRef.current?.showStep(step.target,immediate);
    });
  }
  async function suggestPresentation() {
    if(suggestionCall.current)return;
    const operationId=crypto.randomUUID();
    suggestionCall.current=operationId;setSuggesting(true);
    try {
      const result=await window.morpho.project({type:'suggestPresentation',projectId:project.id,operationId});
      if(suggestionCall.current!==operationId)return;
      if(!result.ok||!result.value.presentation)throw new Error(result.ok?'模型未返回建议。':result.error.message);
      setSuggestion({steps:result.value.presentation,usage:result.value.presentationUsage});
    } catch(error) {if(suggestionCall.current===operationId)onMessage(String(error));}
    finally {if(suggestionCall.current===operationId){suggestionCall.current=undefined;setSuggesting(false);}}
  }
  const deliveryGroups=(projection?.groups??[]).filter(group=>group.delivery);
  function joinSelected(items:DeliveryIdentity[],target?:Pick<CanvasGroup,'id'|'rowVersion'>|null) {
    const live=projectionRef.current;
    const point=viewportBridgeRef.current?.center()??{x:100,y:100};
    const order=(live?.groups??[]).reduce((max,group)=>Math.max(max,group.geometry.order),0)+1;
    const occupied=[...(live?.nodes??[]),...(live?.groups??[])].map(item=>item.geometry);
    const geometry=clearPlacement({...point,width:620,height:360,order},'x',occupied,40);
    const added=target ? items.filter(item=>!live?.nodes.some(node=>node.instanceId===item.instanceId && node.sectionId===target.id)) : items;
    if(!added.length){onMessage(t("所选素材已经属于此交付区。"));return Promise.resolve(false);}
    return joinDeliveries([{target:target?{id:target.id,rowVersion:target.rowVersion}:{geometry},items:added}]);
  }
  function chooseDelivery(items:DeliveryIdentity[]) {
    if(!items.length)return;
    if(!deliveryGroups.length)void joinSelected(items);
    else setDeliverySelection(items);
  }
  async function askDelivery(group:CanvasGroup,items:CanvasNodeProjection[]) {
    const sessionId=chat.currentSession(), usable:ExplicitAiRef[]=[], omitted:string[]=[];
    if(!items.length){onMessage(t("此交付区还没有选用素材。"));return;}
    // Match the composer limits before opening files.
    const eligible=items.filter(node=>node.kind==='deliverable' || node.content.text.length<=16000);
    if(eligible.length>24||eligible.filter(node=>node.kind==='image').length>8) {
      onMessage(t("问 AI 每条消息最多带入 24 项引用及 8 张图片。请选取部分区内素材。"));return;
    }
    for(const node of items) {
      const title=node.content.title||'未命名';
      if(!eligible.includes(node)){omitted.push(title+'（文字超出输入范围）');continue;}
      if (node.kind==='deliverable') {usable.push(toExplicitAiRef(node));continue;}
      const source=projectedMaterial(node);
      const ref={key:'delivery:'+node.instanceId+':'+node.revisionId,objectId:node.objectId,revisionId:node.revisionId,
        title,kind:node.kind,assetId:source?.kind==='asset'?source.id:undefined,isFixedRevision:true,historical:true as const};
      if(node.kind==='image'||node.kind==='document') {
        if(!source || source.kind==='file'){omitted.push(title+'（固定资料不可读）');continue;}
        try {
          if(node.kind==='document') {
            const result=await window.morpho.asset({type:'document',projectId:project.id,source});
            if(!result.ok||!result.value.document)throw new Error('资料不可读');
            const {mime,version}=result.value.document;
            usable.push({...ref,kind:'document',instanceId:undefined,fileId:undefined,assetId:source.id,historical:true,
              isFixedRevision:true,documentMime:mime,documentVersion:version,documentScope:{kind:'whole'}});
            continue;
          }
          const result=await window.morpho.asset({type:'freeze',projectId:project.id,source});
          if(!result.ok||!result.value.source)throw new Error('资料不可读');
          if(result.value.source.kind==='frozen')await window.morpho.asset({type:'release',projectId:project.id,source:result.value.source});
        } catch {omitted.push(title+'（固定资料不可读）');continue;}
      }
      usable.push(ref);
    }
    if(!activeRef.current||presentationScene.current)return;
    const accepted=usable.length>0&&handleAskAi(usable,sessionId,`交付区「${group.title}」的目标 ID 为 ${group.id}。`);
    if(omitted.length)onMessage(t("{0} · {1} 跳过 {2}。", (group.title), (accepted?'已带入 '+usable.length+' 项。':'没有新增引用。'), (omitted.join('、'))));
    else if(accepted)onMessage(t("已带入「{0}」的 {1} 项选用素材，包含 {2} 项已隐藏成员。", (group.title), (usable.length), (items.filter(node=>node.hidden).length)));
  }
  function rememberLocation() {
    if (inCanvas) {viewportBridgeRef.current?.remember();return;}
    if (inMatrix) {
      const restore = capturePanels(), location = matrixBridge.current?.location();
      pushBack(()=>{restore();setMatrixFocus({location});setMatrixDetails(matrixDetails);});
      return;
    }
    const restore = capturePanels(), location = evolutionBridge.current?.location();
    const snapshot = evolution.stateRef.current;
    pushBack(()=>{
      restore();evolution.patch(snapshot);
      setEvolutionFocus({viewport:location?.viewport ?? snapshot.viewport ?? undefined});
      setEvolutionDetails(evolutionDetails);setEvolutionMemory(evolutionMemory);
    });
  }
  function switchView(next:WorkLocation['view']) {
    if (next===view) return;
    if (inEvolution) {setEvolutionFocus(undefined);void evolution.flush().catch(error=>onMessage(String(error)));}
    if (inMatrix) void matrix.flush().catch(error=>onMessage(String(error)));
    if (inCanvas) changeTray(null);
    updateUi(prev=>({...prev,view:next}));
    focusWork(next==='matrix'?'.m-matrix':next==='evolution'?'.m-evolution':'.m-canvas-host');
  }
  function enterEvolution(revisionId?:string,memoryId?:string) {
    rememberLocation();
    switchView('evolution');
    setReader(null);setMemoryView(null);
    updateUi(prev=>({...prev,aiOpen:false}));
    evolution.patch({mode:revisionId?'detail':'overview',selection:revisionId?[revisionId]:[],memoryId:memoryId??null,...(memoryId?{memory:true}:{})});
    setEvolutionFocus({revisionId});setEvolutionDetails(undefined);
    setEvolutionMemory(memoryId);
    requestAnimationFrame(()=>root.current?.querySelector<HTMLElement>('.m-evolution')?.focus({preventScroll:true}));
  }
  function goToWork(location:WorkLocation) {
    if (location.view==='canvas') {
      if (!inCanvas) rememberLocation();
      switchView('canvas');
      viewportBridgeRef.current?.goToWork(location,inCanvas);revealCanvas();
    } else if (location.view==='evolution') {
      rememberLocation();switchView('evolution');setReader(null);
      if (location.revisionId) evolution.patch({mode:'detail',selection:[location.revisionId]});
      setEvolutionFocus({revisionId:location.revisionId??undefined,viewport:location.viewport});
    } else {
      rememberLocation();switchView('matrix');setReader(null);
      setMatrixFocus({location});
    }
  }

  function revealCanvas() {
    setReader(null);
    updateUi(prev => ({ ...prev, aiOpen: false }));
    focusCanvas();
  }
  function locateResult(instanceId: string) {
    const node = projection?.nodes.find(item => item.instanceId === instanceId);
    if (node?.hidden) { showResource({ tab: 'hidden', focus: instanceId }); }
    else if (node) {
      rememberLocation();
      switchView('canvas');
      revealCanvas();
      requestAnimationFrame(()=>viewportBridgeRef.current?.locate(instanceId,false));
    }
    else onMessage(t("该摆放已移出画布，请在项目资料中查看原对象。"));
  }
  function locateSectionResult(id: string) {
    rememberLocation();
    switchView('canvas');
    revealCanvas();
    requestAnimationFrame(()=>viewportBridgeRef.current?.locateSection(id,false));
  }
  function locateResultObject(objectId: string, assetId?: string, preview = false) {
    const batch=projection?.exploration?.find(b=>b.items.some(item=>item.objectId===objectId));
    if (preview) {
      const item=projection?.contents.find(item=>item.objectId===objectId);
      const currentSource=item && projectedMaterial(item);
      const source=assetId ? { kind: 'asset' as const, id: assetId } : currentSource;
      if (source) {
        const matchesHead=!assetId || Boolean(currentSource?.kind==='asset' && currentSource.id===assetId);
        openImageViewer([{
          key: `result:${objectId}:${assetId ?? ''}`,
          title: item?.title ?? '图像结果',
          source,
          objectId: item?.objectId,
          revisionId: matchesHead ? item?.headRevisionId : undefined,
          fixed: Boolean(assetId && !matchesHead),
          readOnly: !item,
          batchId: batch?.id
        }], batch ? 'exploration' : 'other');
        return;
      }
    }
    const head=projection?.contents.find(item=>item.objectId===objectId);
    // Locate the actual object, not a historical delivery copy. Preview above is pinned to the attempt.
    const placements=projection?.nodes.filter(item=>item.objectId===objectId && !item.fixedRevisionId);
    const node=placements?.find(n=>!n.hidden)??placements?.[0];
    if (head && assetId && head.primaryAsset?.id!==assetId)
      onMessage(t('内容已更新。定位的是当前版本，预览结果可查看原图。'));
    if (node) locateResult(node.instanceId);
    else if (batch && head) openEvolutionTray(batch.id,objectId);
    else showResource({ tab: head ? 'contents' : 'trash', focus: objectId });
  }
  function readChatDocument(target: DocumentTarget) {
    openReader(target);
    if (chatWindow.mode === 'full' || chatWindow.mode.endsWith('left'))
      updateUi(prev => ({ ...prev, chatWindow: { ...prev.chatWindow, mode: 'half-right' } }));
  }

  function previewAttachment(ref: ExplicitAiRef) {
    if (ref.kind==='deliverable' && ref.objectId && ref.revisionId) {
      void window.morpho.selectionAction({action:'preview',projectId:project.id,objectId:ref.objectId,revisionId:ref.revisionId,instanceId:ref.instanceId})
        .catch(error=>onMessage(String(error)));
      return;
    }
    const source = refSource(ref);
    if ('editorMaterial' in ref && source) {
      const activeObj = projection?.contents.some(c => c.objectId === ref.objectId);
      openImageViewer([{
        key: 'editor-ref:' + ref.key, title: ref.title, source,
        objectId: ref.objectId, revisionId: ref.revisionId, fixed: true, readOnly: !activeObj
      }], 'other');
      return;
    }
    if (ref.kind === 'document' && source) {
      const scope = 'documentScope' in ref ? ref.documentScope : undefined;
      const historicalObjectId = 'historical' in ref && ref.historical ? ref.objectId : undefined;
      const item = historicalObjectId ? undefined : refProjection(ref);
      const identity = item && projectedDocument(item)?.identity;
      readChatDocument({ source, name: ref.title,historicalObjectId,
        identity: { fileId: ref.fileId ?? identity?.fileId, revisionId: ref.revisionId, instanceId: ref.instanceId },
        version: 'documentVersion' in ref ? ref.documentVersion : undefined,
        locator: scope?.kind === 'range' ? { unit: scope.start } : scope?.kind === 'text' || scope?.kind === 'region' ? scope : undefined });
    } else if (ref.kind === 'image' && source) {
      const activeObj = ref.objectId ? projection?.contents.some(c => c.objectId === ref.objectId) : false;
      openImageViewer([{
        key: 'ref:' + ref.key, title: ref.title, source,
        objectId: ref.objectId, revisionId: ref.revisionId, instanceId: ref.instanceId,
        fixed: ref.isFixedRevision, readOnly: !activeObj
      }], 'other');
    } else void openMessageSource({ ...ref, title: ref.title });
  }

  async function openMessageSource(source: ChatSource) {
    const fromSession = chat.currentSession();
    const stillHere = () => activeRef.current && chat.currentSession() === fromSession;
    const fallback = (reason: string) => {
      if (!stillHere()) return;
      if (source.excerpt) setSourcePreview({ title: source.title, text: reason + '\n\n' + source.excerpt });
      else onMessage(reason);
    };
    const material = source.assetId ? { kind: 'asset' as const, id: source.assetId } :
      source.fileId ? { kind: 'file' as const, id: source.fileId } : null;
    try {
      if (material?.kind === 'file' && !source.version) {
        fallback('该消息未保存原文件的版本，无法定位到历史字节。'); return;
      }
      if (material?.kind === 'file' && source.version) {
        if (source.image) {
          const frozen = await window.morpho.asset({ type:'freeze', projectId:project.id, source:material, version:source.version });
          if (!frozen.ok || !frozen.value.source) { fallback(frozen.ok ? '原图不可用。' : frozen.error); return; }
          if (stillHere()) openImageViewer([{
            key: 'msg:' + frozen.value.source.id, title: source.title, source: frozen.value.source,
            ownsFrozen: frozen.value.source.kind === 'frozen', fixed: true, readOnly: true
          }], 'other');
          else await window.morpho.asset({ type:'release', projectId:project.id, source:frozen.value.source });
          return;
        }
        const info = await window.morpho.asset({ type: 'fileVersion', projectId: project.id, fileId: material.id });
        if (!stillHere()) return;
        if (!info.ok || info.value.fileVersion?.current?.sha256 !== source.version) {
          fallback(info.ok ? '原文件已变化或不可用。以下为会话保存的原始摘录。' : info.error); return;
        }
      }
      if (material && source.image) {
        const activeObj = source.objectId ? projectionRef.current?.contents.some(item => item.objectId === source.objectId) : false;
        openImageViewer([{
          key: `msg:${material.kind}:${material.id}`, title: source.title, source: material,
          objectId: source.objectId, revisionId: source.revisionId, fixed: true, readOnly: !activeObj
        }], 'other');
        return;
      }
      if (material && source.version && source.scope) {
        const scope = source.scope;
        readChatDocument({ source: material, version: source.version, name: source.title,
          identity: { fileId: source.fileId, revisionId: source.revisionId, instanceId: source.instanceId },
          locator: source.locator ?? (scope.kind === 'range' ? { unit: scope.start } : scope.kind === 'whole' ? undefined : scope) });
        return;
      }
      if (source.revisionId && source.objectId) {
        const result = await window.morpho.project({ type: 'revision', projectId: project.id, revisionId: source.revisionId });
        if (!stillHere()) return;
        const revision = result.ok ? result.value.revision : undefined;
        if (revision?.objectId === source.objectId) {
          const node = projectionRef.current?.nodes.find(item => item.objectId === source.objectId && item.revisionId === revision.id
            && (source.instanceId === undefined || source.instanceId === item.instanceId));
          if (node) { locateResult(node.instanceId); return; }
          const current = projectionRef.current?.contents.some(item => item.objectId === source.objectId && item.headRevisionId === revision.id);
          if (current) { showResource({ tab: 'contents', focus: source.objectId }); revealCanvas(); return; }
          setSourcePreview({ title: revision.content.title || source.title, text: revision.content.text || revision.content.url || '该修订没有正文。' }); return;
        }
      }
      fallback('历史消息缺少可定位的来源身份。');
    } catch (e) { fallback(String(e)); }
  }
  async function placeChatTopic(content: Extract<WorkspaceAction,{type:'create'}>['content'],
    refs: Pick<Extract<WorkspaceAction,{type:'create'}>, 'inputs'|'assets'|'files'|'memoryRef'|'excerpt'>) {
    const point = viewportBridgeRef.current?.center() ?? { x: 240, y: 180 };
    const objectId = crypto.randomUUID(), instanceId = crypto.randomUUID();
    const canvas = projectionRef.current;
    const [initial] = layoutPlacementGeometries([DEFAULT_TOPIC_SIZE], point, nextOrder(canvas?.nodes ?? []));
    const geometry = clearPlacement(initial, 'x', canvas ? collapsedCanvasCards(canvas).map(node => node.geometry) : [], 24);
    if (await runCommand({ type: 'batch', actions: [
      { type: 'create', kind: 'topic', origin: 'ai', objectId, revisionId: crypto.randomUUID(), content, ...refs },
      { type: 'place', objectId, instanceId, geometry }
    ] })) { onMessage(t("主题卡已放上画布。")); }
  }
  function placeReply(entry: ChatEntry) {
    const title = entry.text.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 80) || '助手回复';
    void placeChatTopic({ version: 1, title, text: entry.text }, { assets: [], inputs: [], memoryRef: entry.memoryRef ?? undefined });
  }
  function saveConflict(conflict: TopicConflict) {
    const inputs = externalInputs(conflict.inputs);
    if (!inputs.some(input => input.revisionId === conflict.revisionId))
      inputs.push({ revisionId: conflict.revisionId, purpose: '编辑基线', intent: 'derived_from' });
    void placeChatTopic(conflict.proposed, { inputs, excerpt:conflict.excerpt, assets: conflict.assets, files: conflict.files, memoryRef: conflict.memoryRef });
  }

  function showResource(location:ResourceLocation) {
    rememberLocation();
    setReader(null);setResourceLocation(location);
    updateUi(prev=>({...prev,resourcesOpen:true,resourcesTouched:true}));
  }

  async function openSearchHit(hit:SearchHit,action:SearchAction) {
    const target=hit.target, bridge=viewportBridgeRef.current;
    const token=searchToken.current;
    const current=()=>activeRef.current&&searching.current&&searchToken.current===token;
    const canvas=()=>window.morpho.project({type:'canvas',projectId:project.id});
    const showCanvas=()=>{
      setReader(null);updateUi(prev=>({...prev,resourcesOpen:false}));
      if (!settingsOpen || closeProjectSettings()) focusCanvas();
    };
    if(target.kind==='memory') {
      const reply=await window.morpho.memory({type:'get',projectId:project.id});
      if(!current()||!reply.ok||reply.value.state?.revisionId!==target.revisionId||reply.value.state.version!==target.version)return false;
      rememberLocation();setReader(null);setMemoryView({hit:target});updateUi(prev=>({...prev,aiOpen:true}));
      requestAnimationFrame(()=>root.current?.querySelector<HTMLElement>('.m-memory-panel button')?.focus({preventScroll:true}));
      return true;
    }
    if(target.kind==='file') {
      const reply=await window.morpho.asset({type:'listFiles',projectId:project.id});
      if(!current()||!reply.ok)return false;
      const file=reply.value.files?.find(file=>file.id===target.fileId);
      if(!file)return false;
      setFiles(reply.value.files??[]);
      const source={kind:'file' as const,id:file.id};
      if(action==='resources'||file.status==='missing') {
        if(hit.document&&file.status==='missing'&&action!=='resources')return false;
        showResource({tab:'files',focus:file.id});return true;
      }
      if(hit.document) {openReader({...hit.document,name:file.name,identity:{fileId:file.id},fromSearch:true});return true;}
      const kind=materialKind(file);
      if(kind==='document')openReader({source,name:file.name,identity:{fileId:file.id}});
      else if(kind==='image'){
        showResource({tab:'files',focus:file.id});
        openImageViewer([{key:'file:'+file.id,title:file.name,source,readOnly:true}],'resources');
      }
      else showResource({tab:'files',focus:file.id});
      return true;
    }
    const reply=await canvas();
    if(!current()||!reply.ok||!reply.value.canvas)return false;
    const latest=reply.value.canvas;
    if(target.kind==='presentation') {
      const step=presentationOrder.steps.find(s=>s.id===target.stepId);
      if(!step || step.target.kind!==target.target.kind || step.target.id!==target.target.id)return false;
      const exists=step.target.kind==='section' ? latest.groups?.some(g=>g.id===step.target.id&&!g.removed&&g.kind==='section')
        : latest.nodes.some(n=>n.instanceId===step.target.id&&!n.hidden);
      return !!exists && enterPresentation(step.id,true);
    }
    if(target.kind==='section') {
      if(!latest.groups?.some(g=>g.id===target.sectionId&&g.kind==='section'&&!g.removed))return false;
      if(!inCanvas){rememberLocation();switchView('canvas');}
      bridge?.locateSection(target.sectionId,inCanvas);showCanvas();return true;
    }
    if(target.kind==='exploration') {
      if(!latest.exploration?.some(b=>b.id===target.batchId))return false;
      setProjection(latest);openEvolutionTray(target.batchId);return true;
    }
    const nodes=latest.nodes.filter(n=>n.objectId===target.objectId&&n.revisionId===target.revisionId&&!!n.fixedRevisionId===target.fixed);
    const node=target.instanceId ? nodes.find(n=>n.instanceId===target.instanceId)??nodes.find(n=>!n.hidden)??nodes[0] : undefined;
    const content=latest.contents.find(c=>c.objectId===target.objectId&&c.headRevisionId===target.revisionId);
    if (!node&&!content || target.instanceId&&!node) return false;
    if(action==='restore') {
      if(!node?.hidden)return false;
      const restored=await runCommand({type:'batch',actions:[{type:'organize',instanceId:node.instanceId,expectedRowVersion:node.instanceRowVersion,hidden:false}]});
      if(!restored||!current())return false;
      rememberLocation();switchView('canvas');
      if(projectionRef.current?.nodes.some(n=>n.instanceId===node.instanceId&&!n.hidden))bridge?.locate(node.instanceId,false);
      else pendingLocate.current={id:node.instanceId,remember:false};
      showCanvas();return true;
    }
    if(node?.hidden){showResource({tab:'hidden',focus:node.instanceId});return true;}
    if(action==='locate' || node && hit.category==='canvas' && !hit.document) {
      if(!node)return false;
      if(!inCanvas){rememberLocation();switchView('canvas');}
      bridge?.locate(node.instanceId,inCanvas);showCanvas();return true;
    }
    if(target.batchId && hit.category==='exploration') {
      if (!latest.exploration?.some(b=>b.id===target.batchId && b.items.some(item=>item.objectId===target.objectId)))return false;
      setProjection(latest);openEvolutionTray(target.batchId,target.objectId);return true;
    }
    if(hit.document || target.objectKind==='document') {
      const reading=projectedDocument(node??content!);
      if(hit.document) {
        if(!reading || reading.source.kind!==hit.document.source.kind || reading.source.id!==hit.document.source.id)return false;
        openReader({...reading,...hit.document,name:reading.name??hit.title,fromSearch:true});
        return true;
      }
      if(reading){openReader({...reading,name:reading.name??hit.title});return true;}
    }
    if(target.objectKind==='deliverable') {
      await window.morpho.selectionAction({action:'preview',projectId:project.id,objectId:target.objectId,revisionId:target.revisionId,instanceId:node?.instanceId});
      return current();
    }
    if(target.objectKind==='image' && node && hit.category==='exploration') {
      locateResult(node.instanceId);showCanvas();
    } else if(target.objectKind==='link' && (node?.content.url||content?.url)) {
      await window.morpho.openExternal((node?.content.url??content?.url)!);
    } else if(target.objectKind==='image') {
      const item=node??content!;
      showResource({tab:'contents',focus:target.objectId});
      openImageViewer([{
        key:`search:${target.objectId}:${target.revisionId}`,
        title:('content' in item ? item.content.title : item.title) || '图片',
        source:projectedMaterial(item),
        objectId:item.objectId,
        revisionId:'instanceId' in item ? item.revisionId : item.headRevisionId,
        instanceId:'instanceId' in item ? item.instanceId : undefined,
        fixed:'instanceId' in item && item.fixedRevisionId!==null
      }],'resources');
    } else showResource({tab:'contents',focus:target.objectId});
    return true;
  }

  function runSearchCommand(command:SearchCommand) {
    if(command==='resources'||command==='trash'){showResource({tab:command==='trash'?'trash':'contents'});return;}
    if(command==='backup'){props.onBackup({type:'backup',projectId:project.id,name:project.name});return;}
    if(command==='share'){setExportSelection('share');return;}
    if(command==='presentation'){if(!enterPresentation(undefined,true))onMessage(t("请先结束当前编辑。"));return;}
    if(command==='canvas'||command==='matrix'||command==='evolution'){
      rememberLocation();setReader(null);switchView(command);return;
    }
    if(command==='ai'){
      rememberLocation();setReader(null);focusAiWhenReady.current=true;
      updateUi(prev=>({...prev,aiOpen:true}));
      if(aiOpen&&canFocusAi){focusAiWhenReady.current=false;requestAnimationFrame(()=>aiInput.current?.focus());}
      return;
    }
    if(reader){rememberLocation();setReader(null);}
    if(command==='fit') {
      if(inMatrix) matrixBridge.current?.fit();
      else if(inEvolution) evolutionBridge.current?.fit();
      else void viewportBridgeRef.current?.fit();
      focusWork();
    } else {
      if(!inCanvas){if(!reader)rememberLocation();switchView('canvas');}
      updateUi(prev=>({...prev,tool:'section'}));focusCanvas();
    }
  }

  const images=useImages(project.id,ready);
  const workPoint = () => viewportBridgeRef.current?.center();
  const imageTarget = (id: string): EditorTarget | undefined => {
    const content = projection?.contents.find(item => item.objectId === id && item.kind === 'image');
    if (!content) return;
    const node = projection?.nodes.find(item => item.objectId === id && !item.fixedRevisionId && !item.hidden);
    return { objectId: id, revisionId: content.headRevisionId, instanceId: node?.instanceId };
  };
  const openImageEditor = (target: EditorTarget, resetCrop?: boolean) => {
    if (uiState.imageDraft) changeImage();
    setImageSurface({ target, resetCrop });
  };
  const matrixTarget = (image:MatrixImage):EditorTarget =>
    ({objectId:image.objectId,revisionId:image.headRevisionId,instanceId:image.instanceId});
  function matrixReference(image:MatrixImage):ExplicitAiRef {
    const source = projectedMaterial(image);
    return {...matrixTarget(image),key:`matrix:${image.objectId}:${image.headRevisionId}`,kind:'image',
      title:image.title || '图片',isFixedRevision:false,
      assetId:source?.kind==='asset'?source.id:undefined,fileId:source?.kind==='file'?source.id:undefined};
  }
  function previewMatrix(items:MatrixImage[]) {
    if (items.some(item=>!hasMedia(item))) {
      onMessage(t("选区中有不可读取的图像版本。"));return;
    }
    openImageViewer(items.map(image=>({...matrixTarget(image),key:image.objectId,title:image.title || '图片',
      source:projectedMaterial(image),fixed:false,batchId:image.batchId})));
  }
  function locateMatrixImage(image:MatrixImage) {
    if (image.instanceId) locateResult(image.instanceId);
    else if (image.batchId) openEvolutionTray(image.batchId,image.objectId);
    else {
      const hidden = projection?.nodes.find(node=>node.objectId===image.objectId && node.hidden && !node.fixedRevisionId);
      showResource(hidden ? {tab:'hidden',focus:hidden.instanceId} : {tab:'contents',focus:image.objectId});
    }
  }
  async function resourceMatrix(objectId:string,include?:boolean) {
    try {
      if (include!==undefined) await matrix.command({type:'participation',objectIds:[objectId],include});
      if (include===false) {onMessage(t("图片已移出矩阵。"));return;}
      rememberLocation();switchView('matrix');setReader(null);setMatrixDetails(undefined);
      updateUi(prev=>({...prev,resourcesOpen:false}));
      setMatrixFocus({objectId});
    } catch (error) {onMessage(error instanceof Error ? error.message : String(error));}
  }
  const evolutionTarget = (node:EvolutionRevision):EditorTarget => ({
    objectId:node.objectId,revisionId:node.id,...(node.fixed?{historical:true} as const:{})
  });
  const evolutionMediaKey = (node:EvolutionRevision) => `evolution:${node.id}:${node.fixed?'fixed':'current'}`;
  function evolutionRef(node:EvolutionRevision):ExplicitAiRef {
    return {...evolutionTarget(node),key:evolutionMediaKey(node),title:node.title,kind:node.kind,isFixedRevision:node.fixed,
      assetId:node.source?.kind==='asset'?node.source.id:undefined,fileId:node.source?.kind==='file'?node.source.id:undefined};
  }
  function evolutionViewerItem(node:EvolutionRevision):ImageViewerItem {
    const instance = node.active && evolution.data && evolutionPlacement(evolution.data.placements,node);
    return {key:evolutionMediaKey(node),title:node.title||'图片',source:node.source,objectId:node.objectId,
      revisionId:node.id,instanceId:instance ? instance.id : undefined,fixed:node.fixed,readOnly:!node.active};
  }
  function openEvolutionNode(node:EvolutionRevision) {
    if (!node.available || !node.source) {
      if(node.kind==='image'||node.kind==='document'){onMessage(t("此修订的资料不可读取。"));return;}
      setEvolutionDetails(node.id);return;
    }
    if (node.kind==='image') openImageViewer([evolutionViewerItem(node)]);
    else if (node.kind==='document') openReader({source:node.source,name:node.title,
      identity:{revisionId:node.id,fileId:node.source.kind==='file'?node.source.id:undefined},readOnly:!node.active,
      historicalObjectId:node.fixed&&node.active?node.objectId:undefined});
    else setEvolutionDetails(node.id);
  }
  function compareEvolution(nodes:EvolutionRevision[]) {
    const result=validateCompareSelection(nodes.length,nodes.filter(node=>node.kind==='image').length);
    if (!result.ok) {onMessage(result.message);return;}
    if (nodes.some(node=>!node.available)) {onMessage(t("选区中有不可读取的图像版本。"));return;}
    openImageViewer(nodes.map(evolutionViewerItem));
  }
  function openEvolutionTray(batchId:string,focus?:string) {
    if (!inCanvas) {rememberLocation();switchView('canvas');setReader(null);}
    openTray(batchId,'float',focus);
    if (!inCanvas) focusCanvas();
  }
  async function placeEvolutionNode(node:EvolutionRevision) {
    const canvas=projectionRef.current;
    if (!canvas) return;
    const point=workPoint()??{x:240,y:180};
    const candidate=canvas.exploration?.find(batch=>batch.items.some(item=>item.objectId===node.objectId&&item.promotedAt===null));
    const content=canvas.contents.find(item=>item.objectId===node.objectId&&item.headRevisionId===node.id);
    if (candidate) {
      if (!content || node.fixed) {onMessage(t("请从探索样品盘放置此候选的当前版本。"));return;}
      await placeViewerCandidate(candidate.id,node.objectId,content.rowVersion);return;
    }
    const size=node.kind==='image'?imageInitialSize(node.width,node.height):
      node.kind==='topic'?DEFAULT_TOPIC_SIZE:node.kind==='link'?DEFAULT_LINK_SIZE:DEFAULT_DOC_SIZE;
    const geometry=clearPlacement({x:point.x-size.width/2,y:point.y-size.height/2,...size,order:nextOrder(canvas.nodes)},
      'x',collapsedCanvasCards(canvas).map(item=>item.geometry),24);
    const result=await window.morpho.project({type:'placeEvolution',projectId:project.id,objectId:node.objectId,
      revisionId:node.id,instanceId:crypto.randomUUID(),historical:node.fixed,geometry});
    onMessage(result.ok?t("已放上主画布。"):result.error.message);
  }
  async function openEvolutionMemorySource(info:MemoryRevisionInfo) {
    if (!info.sourceSessionId || !info.sourceSeq) return;
    const source=await window.morpho.memory({type:'revision',projectId:project.id,revisionId:info.id});
    if(!activeRef.current)return;
    if(!source.ok || !source.value.revision?.sourceAvailable){onMessage(t('来源消息已不可用。'));return;}
    rememberLocation();
    if (await chat.action({type:'select',projectId:project.id,sessionId:info.sourceSessionId})) {
      setEvolutionMemory(undefined);setMemoryView(null);updateUi(prev=>({...prev,aiOpen:true}));
      setMemorySourceJump({sessionId:info.sourceSessionId,seq:info.sourceSeq});
    }
  }
  const explorationByOperation = new Map((projection?.exploration ?? []).flatMap(b=>b.images.map(link=>[link.operationId,b.id] as const)));
  const runExplorationCommand = useCallback(async (id: string, command: ExplorationCommand) => {
    const saved = await explore(id, command);
    if (saved && command.action === 'place' && !command.drop && trayRef.current?.id === id) {
      const batch = projectionRef.current?.exploration?.find(b => b.id === id);
      if (batch?.images.length) awaitingExploration.current.set(id, batch.items.length);
      changeTray(null);
    }
    return saved;
  }, [explore, changeTray]);
  const placeViewerCandidate = useCallback(async (batchId: string, objectId: string, rowVersion: number) => {
    const current = projectionRef.current;
    const batch = current?.exploration?.find(b => b.id === batchId);
    const inline = trayRef.current?.id === batchId && trayRef.current.mode === 'inline' && batch && current;
    const geom = inline ? explorationGeometry(current, batch, traySize) : undefined;
    const at = geom ? { x: geom.x, y: geom.y } : (viewportBridgeRef.current?.center() ?? { x: 240, y: 180 });
    const ok = await runExplorationCommand(batchId, { action: 'place', at, items: [{ objectId, rowVersion }] });
    await loadCanvas();
    return ok;
  }, [runExplorationCommand, loadCanvas]);
  const explorationActions:ExplorationActions={
    open:openTray, change:changeTray, close:closeTray,locate:locateResult,
    command:runExplorationCommand,
    preview:items=>openImageViewer(items,'exploration'),
    notify:onMessage,
    edit:item=>openImageEditor({objectId:item.objectId,revisionId:item.headRevisionId}),
    ask:askSelection,
    settings:props.onModelSettings,
    clean:async (batchId,preview)=>{
      await flushChat();
      const res=await window.morpho.asset({type:'cleanExploration',projectId:project.id,batchId,preview});
      if (!res.ok) throw new Error(res.error);
      return res.value.outcomes;
    }
  };
  const closeImageSurface = () => {
    changeImage();
    setImageSurface(undefined);
    requestAnimationFrame(() => {
      if (focusAiWhenReady.current && aiInput.current) { focusAiWhenReady.current = false; aiInput.current.focus(); }
      else focusWork();
    });
  };
  const fileReference = (file: ProjectFile): EditorReferenceOption => ({ key: 'file:' + file.id, name: file.name,
    reference: { fileId: file.id, purpose: '视觉参考' } });
  const imageOptions: EditorReferenceOption[] = imageSurface ? [
    ...projection?.nodes.filter(node => node.kind === 'image' && !node.hidden).map(node => ({
      key: 'placement:' + node.instanceId, name: '画布 · ' + node.content.title,
      reference: { objectId: node.objectId, revisionId: node.revisionId, instanceId: node.instanceId, purpose: '视觉参考' }
    })) ?? [],
    ...projection?.contents.filter(content => content.kind === 'image').map(content => ({
      key: 'content:' + content.objectId, name: '内容 · ' + content.title,
      reference: { objectId: content.objectId, revisionId: content.headRevisionId, purpose: '视觉参考' }
    })) ?? [],
    ...(evolution.data?.nodes.filter(node=>node.kind==='image'&&node.active&&node.fixed&&node.available).map(node=>({
      key:'historical:'+node.id,name:'历史 · '+(node.title||node.id),reference:{...evolutionTarget(node),purpose:'视觉参考'}
    })) ?? []),
    ...files.filter(file => materialKind(file) === 'image' && file.status !== 'missing').map(fileReference)
  ] : [];
  const resultCard = imageSurface && 'operationId' in imageSurface ? images.cards.find(card => card.id === imageSurface.operationId) : undefined;
  const detailNode=evolution.data?.nodes.find(node=>node.id===evolutionDetails);
  const detailRevision=detailNode && evolution.mediaFor(detailNode);
  const matrixDetail = matrix.data?.images.find(image=>image.objectId===matrixDetails);
  const alertMessage = saveError || uiState.viewError || unresolved[0]?.message || props.closeFailure;

  return (
    <section ref={root} className="m-workbench" data-presentation={presentationMode}
      onKeyDownCapture={e=>{
        if(!presentationMode||!active||reader||viewer||imageSurface||e.nativeEvent.isComposing||document.querySelector('dialog[open]'))return;
        const target=e.target as HTMLElement;
        if(target.closest('input,textarea,select,[contenteditable="true"]')||e.altKey||e.ctrlKey||e.metaKey)return;
        if(e.key==='Escape'){
          e.preventDefault();e.stopPropagation();
          if(presentationMode==='free'){jumpPresentation(stepIndex,true);focusCanvas();}
          else {restorePresentation();void flushPresentation().catch(error=>onMessage(String(error)));}
          return;
        }
        if(presentationMode!=='play')return;
        const offset=['ArrowLeft','ArrowUp'].includes(e.key)?-1:['ArrowRight','ArrowDown'].includes(e.key)||
          e.code==='Space'&&!target.closest('button,summary,a') ? 1 : 0;
        if(offset){e.preventDefault();e.stopPropagation();jumpPresentation(stepIndex+offset);}
      }} onKeyDown={e=>{
      if(presentationMode||!active||imageSurface||viewer||e.nativeEvent.isComposing||e.keyCode===229||
        e.defaultPrevented||document.querySelector('dialog[open]'))return;
      if(e.key==='Escape' && e.repeat){e.preventDefault();return;}
      const el=e.target;
      if (!(el instanceof Element)) return;
      const side=el.closest('.m-resources-panel,[data-testid="ask-ai-panel"]');
      const overlay=el.closest('[data-focus-panel],.m-menu,.m-quick-image,.m-exploration-tray,details[open]');
      if(e.key==='Escape' && settingsOpen && !reader && !exportSelection && !side && !overlay) {
        e.preventDefault();
        if(closeProjectSettings()) focusWork();
        return;
      }
      if(overlay)return;
      if(e.key==='Escape'&&side){
        if(side.matches('.m-resources-panel'))updateUi(prev=>({...prev,resourcesOpen:false}));
        else updateUi(prev=>({...prev,aiOpen:false}));
        e.preventDefault();focusWork();
        return;
      }
      if (!settingsOpen && !reader && !exportSelection && !searchOpen && !isEditableTarget(el) &&
        history.current.length && matchesShortcut(e.nativeEvent, 'back', shortcuts)) {
        e.preventDefault();back();return;
      }
      if (e.key==='Escape' && tray && inCanvas && !reader) {
        e.preventDefault();closeTray();focusCanvas();
      }
    }} aria-label={t("项目工作台：{0}", (project.name))} data-testid="project-workbench" data-project-id={project.id}>
      <div className="m-workbench-underlay" inert={!!imageSurface || !!viewer}>
      <header className="m-workbench-bar" hidden={!!presentationMode}>
        <div className="m-workbench-title">
          <button onClick={()=>updateUi(prev=>({...prev,settingsOpen:true}))}>{project.name}</button>
          <nav aria-label={t("工作台视图")}>
            <button aria-pressed={inCanvas} onClick={()=>switchView('canvas')}>{t("主画布")}</button>
            <button aria-pressed={inEvolution} onClick={()=>switchView('evolution')}>{t("演进")}</button>
            <button aria-pressed={inMatrix} onClick={()=>switchView('matrix')}>{t("矩阵")}</button>
          </nav><small title={project.path}>{project.path} · Schema {project.schemaVersion}</small>
        </div>
        <div className="actions">
          <button type="button" disabled={!ready||!projection||!!editing||!!reader||settingsOpen||busy}
            onClick={()=>enterPresentation()}>{t("演示")}</button>
          <button type="button" title={(shortcuts.back ?? shortcutDefaults.back.key).replace('ArrowLeft', '←').replace('ArrowRight', '→')} onClick={back}>{t("返回上一位置")}</button>
          <button type="button" title={shortcuts.search ?? shortcutDefaults.search.key} disabled={!ready} onClick={openSearch}>{t("搜索")}</button>
          <button
            type="button"
            className={resourcesOpen ? 'is-active' : ''}
            aria-pressed={resourcesOpen}
            onClick={() => updateUi(prev => ({ ...prev, resourcesOpen: !prev.resourcesOpen, resourcesTouched: true }))}
          >
            {t("资料 (")}{files.length})
          </button>
          <button
            type="button"
            className={settingsOpen ? 'is-active' : ''}
            aria-pressed={settingsOpen}
            onClick={() => {
              if (settingsOpen) closeProjectSettings();
              else updateUi(prev => ({ ...prev, settingsOpen: true }));
            }}
          >
            {t("项目设置")}
          </button>
          {images.cards.some(c=>!c.sessionId || c.sessionDeleted || chat.items.length && !chat.items.some(item=>item.id===c.sessionId)) &&
            <details className="m-image-results"><summary>{t("生图结果")}</summary><div>
              {images.cards.filter(c=>!c.sessionId || c.sessionDeleted || chat.items.length && !chat.items.some(item=>item.id===c.sessionId))
                .map(card=><ImageOperationCard key={card.id} card={card} projectId={project.id} settings={props.modelSettings} deliverySections={deliveryGroups}
                  onSettings={props.onModelSettings} onLocate={locateResultObject} onExport={exportItems} getWorkPoint={workPoint}
                  onOpenExploration={explorationByOperation.has(card.id) ? ()=>openEvolutionTray(explorationByOperation.get(card.id)!) : undefined}
                  onRescue={()=>void onRescue(project.id)} onEditResults={card.plan.editor ? () => setImageSurface({ operationId: card.id }) : undefined}/>)}
            </div></details>}
          <button type="button" disabled={busy} onClick={() => void onGoHome()}>{t("主页")}</button>
          <button type="button" disabled={!ready || busy} onClick={() => void onCloseProject(project.id)}>{t("关闭项目")}</button>
        </div>
      </header>

      {alertMessage && (
        <div className="m-save-alert" role="alert" data-testid="save-failure">
          <div>
            {(saveError || unresolved.some(item => !item.unconfirmed)) && <strong>{t("保存失败：")}</strong>}{alertMessage}
          </div>
          <div className="actions">
            {props.closeFailure && <button type="button" onClick={props.dismissCloseFailure}>{t("关闭提示")}</button>}
            {uiState.unsavedView && uiState.viewError && <button type="button" disabled={!ready || busy}
              onClick={() => void viewportBridgeRef.current?.flush()}>{t("重试保存视口")}</button>}
            {images.unsavedApprovals.map(operationId=><button key={operationId} onClick={()=>void window.morpho.image({type:'retryApproval',projectId:project.id,operationId})}>{t("重试保存图像计划")}</button>)}
            {unresolved.map((item, index) => (
              <span key={index} className="m-failed-item">
                {item.unconfirmed ? t("操作结果未确认，请核对项目后再操作。") : t("未保存操作")}{' '} {index + 1}
                {!item.unconfirmed && <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onExecuteCommand(project.id, item.command, true)}>{t("重试保存")}</button>}
                <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onDiscardFailed(item)}>
                  {item.unconfirmed ? t("已核对，移除提示") : t("放弃此未保存操作")}
                </button>
              </span>
            ))}
            <button type="button" className="m-btn-sm" disabled={!ready || busy} onClick={() => void onRescue(project.id)}>{t("抢救导出")}</button>
          </div>
        </div>
      )}

      {delivery&&<dialog ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={()=>setDelivery(null)} aria-label={t("登记 HTML 交付物")}><strong>{delivery.entry.path}</strong><p>{t("选择页面使用的本地附件")}</p>
        {files.filter(f=>f.id!==delivery.entry.id && f.status!=='missing' && deliveryMime(f.name) && f.path.startsWith(delivery.entry.path.slice(0,delivery.entry.path.lastIndexOf('/')+1))).map(f=><label key={f.id}><input type="checkbox" checked={attachments.includes(f.id)} onChange={e=>setAttachments(old=>e.target.checked?[...old,f.id]:old.filter(id=>id!==f.id))}/>{f.path}</label>)}
        <button disabled={fileBusy||attachments.length>99} onClick={()=>void placeDelivery()}>{t("建立交付物")}</button><button disabled={fileBusy} onClick={()=>setDelivery(null)}>{t("取消")}</button></dialog>}
      <div className="m-workbench-body">
        <ResourcesPanel
          resourceVersion={resourceVersion} batches={projection?.exploration??[]}
          hiddenNodes={projection?.nodes.filter(n=>n.hidden)??[]} onLocateObject={id=>{const n=projection?.nodes.find(n=>n.objectId===id&&!n.hidden);if(n)locateResult(n.instanceId);else onMessage(t("无可见摆放"));}}
          onRestore={async(nodes,locate)=>{
            if(locate&&nodes[0])pendingLocate.current={id:nodes[0].instanceId,remember:true};
            if(!await runCommand({type:'batch',actions:nodes.map(n=>({type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,hidden:false}))}))pendingLocate.current=null;
          }} open={resourcesOpen&&!presentationMode} location={resourceLocation} onLocation={setResourceLocation}
          projectId={project.id}
          files={files}
          directories={directories}
          imports={imports}
          contents={projection?.contents ?? []}
          exploration={<ExplorationHistory projectId={project.id} batches={projection?.exploration ?? []} contents={projection?.contents ?? []}
            actions={explorationActions} matrixExcluded={matrix.data?.config.excluded} onJoinMatrix={id=>void resourceMatrix(id,true)}/>}
          mediaNonce={mediaNonce}
          busy={busy || fileBusy}
          error={fileError}
          notice={fileNotice}
          onRefreshFiles={() => scanFiles(true)}
          onImportFiles={() => handleImportFiles()}
          onPlaceFiles={placeResources}
          onPlaceContents={placeResources}
          onCopyContent={c => handleCopyContent(c)}
          onRenameContent={(item,title)=>runCommand({type:'batch',actions:[{type:'editText',objectId:item.objectId,
            expectedRowVersion:item.rowVersion,revisionId:crypto.randomUUID(),title}]})}
          onAskAi={askSelection}
          onReadDocument={openReader}
          onPreviewImages={items => openImageViewer(items, 'resources')}
          matrixExcluded={matrix.loaded?matrix.data?.config.excluded:undefined}
          onMatrix={(id,include)=>void resourceMatrix(id,include)}
          onExport={exportItems}
          onEditImage={(item, resetCrop) => openImageEditor({ objectId: item.objectId, revisionId: item.headRevisionId }, resetCrop)}
          onClose={() => updateUi(prev => ({ ...prev, resourcesOpen: false, resourcesTouched: true }))}
        />

        <div className="m-canvas-area">
          {!presentationMode&&explorationReady && (!tray||!inCanvas) && <button className="m-exploration-ready" onClick={()=>openEvolutionTray(explorationReady)}>
            {t("探索结果已就绪 · 打开样品盘")}</button>}
          <div className={'m-canvas-layer'+(!inCanvas?' is-background':'')} inert={!inCanvas}>
          {projection ? (
            <ReactFlowProvider key={project.id}>
              <CanvasView
                initialSelection={uiState.initialSelection?.canvas}
                capturePanels={capturePanels}
                back={back} pushBack={pushBack} onEvolution={enterEvolution}
                onMessage={onMessage} modalOpen={settingsOpen || !!imageSurface || !!viewer || !!exportSelection}
                onExport={exportItems}
                onChooseDelivery={items=>chooseDelivery(items.map(deliveryIdentity))}
                onJoinDelivery={joinDeliveries}
                onAskSection={(group,items)=>void askDelivery(group,items)}
                canAskAi={!!chat.view && !chat.busy}
                onAskHtml={askHtml} onEditHtml={setHtmlText}
                onExportSection={(group,items)=>{
                  if(!items.length){onMessage(t("此交付区还没有可导出的成员。"));return;}
                  setExportSelection({section:{id:group.id,rowVersion:group.rowVersion,title:group.title,count:items.length,
                    hidden:items.filter(node=>node.hidden).length}});
                }}
                presentation={presentationMode&&{mode:presentationMode,steps:workingSteps,pick:pickPresentation}}
                onLocatePresentation={enterPresentation}
                navigation={props.navigation} shortcuts={shortcuts}
                quickDraft={uiState.quickDraft} rememberQuick={rememberQuick} imageSettings={props.modelSettings} imageCards={images.cards}
                explorationTray={tray} explorationActions={explorationActions}
                onDropExploration={(batchId,ids,at)=>{
                  const current=projectionRef.current;
                  const batch=current?.exploration?.find(b=>b.id===batchId);
                  if (!batch) return;
                  const items=current?.contents.filter(c=>ids.includes(c.objectId) && batch.items.some(i=>i.objectId===c.objectId)) ?? [];
                  if (items.length) void explore(batchId,{action:'place',items:items.map(c=>({objectId:c.objectId,rowVersion:c.rowVersion})),at,drop:true});
                }}
                projectId={project.id}
                projection={projection}
                disabled={!inCanvas || !active || !ready || busy || !!imageSurface || !!viewer || !!reader}
                showEmptyHint={!aiOpen && !chat.draft.text && !chat.view?.entries.length}
                mediaNonce={mediaNonce}
                readingObjectIds={chat.view?.live?.readingObjectIds}
                resourcesOpen={resourcesOpen}
                tool={presentationMode?'select':tool}
                onToolChange={nextTool => updateUi(prev => ({ ...prev, tool: nextTool }))}
                editing={editing}
                onStartEdit={handleStartEdit}
                onChangeDraft={handleChangeDraft}
                onCommitEdit={handleCommitEdit}
                onCancelEdit={handleCancelEdit}
                onCommand={runCommand}
                onImportFiles={handleImportFiles}
                onDropExternalFiles={handleDropExternalFiles}
                onDropResourceFile={(fileIds, anchor, folder) => {
                  const ids=new Set(fileIds);
                  return placeResources(files.filter(file=>ids.has(file.id)),anchor,folder);
                }}
                onDropResourceObject={(objectIds, anchor) => {
                  const ids=new Set(objectIds);
                  return placeResources(projection.contents.filter(content=>ids.has(content.objectId)),anchor);
                }}
                onPasteClipboard={handlePasteClipboard}
                onAskAi={askSelection}
                onEditImage={(node, resetCrop) => openImageEditor({ objectId: node.objectId, revisionId: node.revisionId, instanceId: node.instanceId }, resetCrop)}
                onPreviewImages={nodes => openImageViewer(nodes.map(node => ({
                  key: 'instance:' + node.instanceId,
                  title: node.content.title || '图片',
                  source: projectedMaterial(node),
                  objectId: node.objectId,
                  revisionId: node.revisionId,
                  instanceId: node.instanceId,
                  fixed: node.fixedRevisionId !== null,
                  readOnly:!!presentationMode
                })), 'canvas')}
                onToggleAttribute={toggleObjectAttribute}
                pendingAttributes={pendingAttributes}
                onOpenDocument={handleOpenDocument}
                onReadDocument={openReader}
                onViewOriginal={excerpt=>openReader(originalDocument(excerpt))}
                onOpenExternal={handleOpenExternal}
                onSaveViewState={saveViewState}
                registerViewportBridge={bridge => { viewportBridgeRef.current = bridge; }}
              />
            </ReactFlowProvider>
          ) : (
            <div className="m-canvas-loading">{t("正在加载项目画布…")}</div>
          )}
          </div>
          {presentationMode&&projection&&!reader&&<PresentationControls mode={presentationMode} steps={workingSteps} index={stepIndex}
            canvas={projection} projectId={project.id} nonce={mediaNonce} loading={!presentationOrder.loaded} orderError={presentationOrder.error}
            retry={()=>void (presentationOrder.loaded?flushPresentation():presentationOrder.load()).catch(error=>onMessage(String(error)))}
            change={changePresentation} jump={jumpPresentation}
            start={()=>{cancelSuggestion();setPresentationMode('play');jumpPresentation(0);focusCanvas();}}
            free={()=>{
              if(presentationMode==='play'){viewportBridgeRef.current?.showStep();setPresentationMode('free');}
              else jumpPresentation(stepIndex);
              focusCanvas();
            }}
            edit={()=>{viewportBridgeRef.current?.showStep();setPresentationMode('compose');}}
            exit={()=>{restorePresentation();void flushPresentation().catch(error=>onMessage(String(error)));}}
            suggestion={!!suggestion} usage={suggestion?.usage} suggest={()=>void suggestPresentation()}
            cancel={suggesting?cancelSuggestion:undefined} discard={()=>setSuggestion(undefined)}
            apply={()=>{
              if(!suggestion)return;
              const ids=new Map(presentationOrder.steps.map(step=>[step.target.kind+step.target.id,step.id]));
              presentationOrder.change(suggestion.steps.map(step=>({...step,id:ids.get(step.target.kind+step.target.id)??step.id})));
              setSuggestion(undefined);
            }}/>}
          {inEvolution&&<EvolutionView projectId={project.id} graph={evolution} mediaNonce={mediaNonce} request={evolutionFocus}
            active={active&&!reader&&!settingsOpen&&!viewer&&!imageSurface&&!exportSelection} navigation={props.navigation} shortcuts={shortcuts}
            onOpen={openEvolutionNode} onDetails={node=>setEvolutionDetails(node.id)} onRegister={registerEvolution}
            onEdit={node=>openImageEditor(evolutionTarget(node))} onGenerate={node=>setEvolutionGenerate({sourceTarget:evolutionTarget(node),sourceTitle:node.title})}
            onCompare={compareEvolution} onAsk={nodes=>askSelection(nodes.map(evolutionRef))}
            onLocate={locateResult} onPlace={node=>void placeEvolutionNode(node).catch(error=>onMessage(String(error)))}
            onExplore={openEvolutionTray} onMemory={info=>setEvolutionMemory(info.id)} message={onMessage}
            onToggleAttribute={(node,key)=>void toggleObjectAttribute(node.objectId,key,!node.attributes[key])}>
            {detailRevision&&<ObjectDetails key={evolutionMediaKey(detailRevision)} projectId={project.id} selected={[]} nodes={projection?.nodes??[]}
              evolution={detailRevision} relations setRelations={()=>{}} commit={actions=>runCommand({type:'batch',actions})}
              locate={locateResult} close={()=>{setEvolutionDetails(undefined);focusWork();}} message={onMessage}
              onReadDocument={openReader} onViewOriginal={excerpt=>openReader(originalDocument(excerpt))}
              onEditImage={openImageEditor} onExport={exportItems} onToggleAttribute={toggleObjectAttribute} pendingAttributes={pendingAttributes}
              onAskHtml={askHtml} onEditHtml={setHtmlText}
              onEvolution={enterEvolution} onLocatePresentation={enterPresentation}
              onLocateSection={locateSectionResult}
              onMemory={id=>{evolution.patch({memory:true,memoryId:id});setEvolutionMemory(id);}}/>}
            {evolutionMemory&&<EvolutionMemory key={evolutionMemory} projectId={project.id} id={evolutionMemory}
              onClose={()=>{setEvolutionMemory(undefined);focusWork();}} onSource={info=>void openEvolutionMemorySource(info)}
              onEdit={()=>{rememberLocation();setEvolutionMemory(undefined);setMemoryView({});updateUi(prev=>({...prev,aiOpen:true}));}}/>}
          </EvolutionView>}
          {(inMatrix||matrix.loaded)&&<MatrixView projectId={project.id} draft={uiState.fillDraft} remember={rememberFill} matrix={matrix} request={matrixFocus} active={inMatrix}
            interactive={active&&ready&&!reader&&!settingsOpen&&!viewer&&!imageSurface&&!exportSelection}
            navigation={props.navigation} shortcuts={shortcuts} mediaNonce={mediaNonce} cards={images.cards} settings={props.modelSettings}
            onRegister={registerMatrix} onPreview={previewMatrix} onCompare={items=>{
              const result = validateCompareSelection(items.length,items.length);
              if (result.ok) previewMatrix(items);else onMessage(result.message);
            }}
            reference={matrixReference} onAsk={items=>askSelection(items.map(matrixReference))} onDetails={item=>setMatrixDetails(item.objectId)}
            onJoinDelivery={items=>chooseDelivery(items.map(image=>({objectId:image.objectId,revisionId:image.headRevisionId,instanceId:image.instanceId})))}
            onHistory={type=>void runCommand({type})}
            onCloseDetails={matrixDetail ? ()=>setMatrixDetails(undefined) : undefined}
            onEdit={item=>openImageEditor(matrixTarget(item))} onLocate={locateMatrixImage}
            onExport={items=>exportItems(items.map(image=>({kind:'object',objectId:image.objectId,revisionId:image.headRevisionId,current:true})),items.length>1)}
            onToggle={(item,key)=>void toggleObjectAttribute(item.objectId,key,!item.attributes?.[key])}
            onPlaceCandidate={item=>{if(item.batchId)void placeViewerCandidate(item.batchId,item.objectId,item.rowVersion);}}
            message={onMessage} onSettings={props.onModelSettings} workPoint={workPoint} onLocateResult={locateResultObject}>
            {inMatrix&&matrixDetail&&<ObjectDetails key={matrixDetail.objectId} projectId={project.id} selected={[]} nodes={projection?.nodes??[]}
              currentImage={{objectId:matrixDetail.objectId,revisionId:matrixDetail.headRevisionId}} relations setRelations={()=>{}}
              commit={actions=>runCommand({type:'batch',actions})} locate={locateResult} close={()=>{setMatrixDetails(undefined);focusWork();}}
              message={onMessage} onReadDocument={openReader} onViewOriginal={excerpt=>openReader(originalDocument(excerpt))}
              onEditImage={openImageEditor} onExport={exportItems} onToggleAttribute={toggleObjectAttribute}
              pendingAttributes={pendingAttributes} onEvolution={enterEvolution} onLocatePresentation={enterPresentation}
              onLocateSection={locateSectionResult}/>}
          </MatrixView>}
          {inEvolution&&evolutionGenerate&&<dialog aria-label={t("从所选修订生图")} ref={el=>{if(el&&!el.open)el.showModal();}}
            onCancel={event=>{
              if(uiState.evolutionDraft?.edited && !window.confirm(t("放弃未提交的生图输入？"))) event.preventDefault();
            }} onClose={()=>{rememberEvolution();setEvolutionGenerate(undefined);focusWork();}}>
            <QuickImage projectId={project.id} onSettings={props.onModelSettings} sourceTarget={evolutionGenerate.sourceTarget}
              draft={uiState.evolutionDraft} remember={rememberEvolution} sourceTitle={evolutionGenerate.sourceTitle} getWorkPoint={()=>workPoint()??{x:240,y:180}}
              settings={props.modelSettings} deliverySections={deliveryGroups} close={()=>{setEvolutionGenerate(undefined);focusWork();}}/>
          </dialog>}
        </div>

        <ProjectSettingsPanel
          draft={uiState.settingsDraft}
          change={patch => updateUi(prev => ({ ...prev, settingsDraft: { ...prev.settingsDraft, ...patch } }))}
          saving={value => { savingSettings.current = value; }}
          skillEditor={skillEditor}
          skillDraft={uiState.skillDraft ?? null}
          onSkillDraft={updateSkillDraft}
          open={settingsOpen}
          project={project}
          onRename={props.onRename}
          onTrash={()=>{if(closeProjectSettings())showResource({tab:'trash'});}}
          onShare={() => setExportSelection('share')}
          onBackup={type => props.onBackup({ type, projectId: project.id, name: project.name })}
          ready={ready}
          onClose={closeProjectSettings}
        />

        <button ref={windowToggle} className="m-ai-switch" type="button" hidden={!!presentationMode} aria-pressed={aiOpen}
          onClick={() => updateUi(prev => ({ ...prev, aiOpen: !prev.aiOpen }))}>{t("问 AI (")}{chat.draft.refs.length})</button>
        <AskAiPanel
          activeProject={active}
          layout={chatWindow} onLayout={value => updateUi(prev => ({ ...prev, chatWindow: value }))}
          onBeforeLeave={flush => { chatScrollFlush.current = async () => {
            const sessionId = chat.currentSession(), work = workLocation();
            await flush();
            if (sessionId && work && aiOpen) await chat.savePosition(sessionId, { work });
          }; }}
          getWorkLocation={workLocation}
          onWorkLocation={goToWork}
          selectionLabel={t(inMatrix?'当前矩阵选区':inEvolution?'当前演进选区':'当前画布选区')}
          attachments={chatAttachments}
          attachmentSource={refSource} mediaNonce={mediaNonce}
          onAttach={refs => void attachToChat(refs ?? (inMatrix ? matrixBridge.current?.selection().map(matrixReference) :
            inEvolution ? evolutionBridge.current?.selection().map(evolutionRef) :
            viewportBridgeRef.current?.selection().map(toExplicitAiRef)) ?? [])}
          onImport={() => void importChatFiles()}
          onDrop={dropInChat}
          onPreviewRef={previewAttachment}
          onSource={source => void openMessageSource(source)}
          onPlaceReply={placeReply}
          onSaveConflict={saveConflict}
          onLocateObject={locateResultObject}
          onExport={exportItems}
          imageCards={images.cards}
          deliverySections={deliveryGroups}
          explorationByOperation={explorationByOperation} onOpenExploration={openEvolutionTray}
          open={aiOpen&&!presentationMode}
          inputRef={aiInput}
          chat={chat}
          settings={props.modelSettings}
          shortcut={props.sendShortcut}
          skillCatalog={skillCatalog}
          unsavedMemory={unsavedMemory}
          memoryView={memoryView} onMemoryView={setMemoryView}
          memorySourceJump={memorySourceJump} onMemorySource={info=>void openEvolutionMemorySource(info)} onMemoryEvolution={id=>enterEvolution(undefined,id)}
          onUnsavedMemoryChange={next => updateUi(prev => ({ ...prev, unsavedMemory: next }))}
          onSettings={props.onModelSettings}
          onLocate={locateResult}
          getWorkPoint={()=>viewportBridgeRef.current?.center()}
          onClose={() => {
            updateUi(prev => ({ ...prev, aiOpen: false }));
            requestAnimationFrame(() => windowToggle.current?.focus({ preventScroll: true }));
          }}
        />
        {sourcePreview && <dialog ref={sourceDialog} className="m-chat-source" onClose={() => setSourcePreview(null)}>
          <strong>{sourcePreview.title}</strong>
          <pre>{sourcePreview.text}</pre>
          <form method="dialog"><button>{t("关闭来源")}</button></form>
        </dialog>}
        {reader&&<DocumentReader key={reader.key} projectId={project.id} target={reader.target} active={active} shortcuts={shortcuts}
          changed={reader.target.source.kind==='file'&&reader.fileStamp!==fileStamp(files.find(f=>f.id===reader.target.source.id))}
          changeToken={projection} onClose={closeReader} onBack={presentationMode?closeReader:back} captureLocation={read=>{readerLocation.current=read;}}
          onRefresh={unit=>openReader({...reader.target,version:reader.target.source.kind==='file'?undefined:reader.target.version,location:undefined,locator:{unit}},false)}
          onOpen={target=>openReader(presentationMode?{...target,readOnly:true}:target,!presentationMode)} onAsk={handleAskAi}
          onLocate={({objectId,revisionId,instanceId})=>{
            const node=projection?.nodes.find(n=>n.instanceId===instanceId&&n.objectId===objectId&&n.revisionId===revisionId);
            if(presentationMode){
              if(node&&!node.hidden){viewportBridgeRef.current?.showStep({kind:'instance',id:node.instanceId},true);closeReader();}
              else onMessage(t("摘录当前不在画布上。"));
            } else if(node)locateResult(node.instanceId);
            else {
              const current=projection?.contents.find(c=>c.objectId===objectId);
              if(current && current.headRevisionId!==revisionId){onMessage(t('资料已变化，请重新选择。'));return;}
              showResource({tab:current?'contents':'trash',focus:objectId});
            }
          }}
          anchor={()=>{
            const source=projection?.nodes.find(n=>n.instanceId===reader.target.identity?.instanceId&&!n.hidden);
            const view=viewportBridgeRef.current?.center()??{x:400,y:260};
            return source?{x:source.geometry.x+source.geometry.width+155,y:source.geometry.y+85}:view;
          }} registerFlush={registerReaderFlush}/>}
      </div>
      {active&&searchOpen&&<ProjectSearch projectId={project.id} close={closeSearch} onHit={openSearchHit} onCommand={runSearchCommand}/>}
      {active&&deliverySelection&&<JoinDeliveryDialog groups={deliveryGroups} count={deliverySelection.length}
        submit={target=>joinSelected(deliverySelection,target)} close={()=>setDeliverySelection(undefined)}/>}
      </div>
      {imageSurface && 'target' in imageSurface && <ImageEditor
        key={imageSurface.target.revisionId + ':' + (imageSurface.target.instanceId ?? '') + ':' + !!imageSurface.target.historical + ':' + !!imageSurface.resetCrop}
        projectId={project.id} target={imageSurface.target} resetCrop={imageSurface.resetCrop} cards={images.cards} settings={props.modelSettings}
        options={imageOptions} navigation={props.navigation} getWorkPoint={workPoint} openSettings={props.onModelSettings}
        returnLabel={inMatrix?t('返回矩阵'):undefined}
        close={closeImageSurface} edit={openImageEditor} reopen={target=>setImageSurface({target})} targetForObject={imageTarget} draft={uiState.imageDraft}
        change={changeImage} saving={savingImage}
        importFiles={async () => {
          const imported = await window.morpho.importFiles(project.id);
          await scanFiles(false);
          const failed = imported.find(result => !result.ok);
          if (failed && !failed.ok) onMessage(failed.error);
          return imported.flatMap(result => result.ok && result.value.file && materialKind(result.value.file) === 'image'
            ? [fileReference(result.value.file)] : []);
        }} currentSession={chat.currentSession}
        ask={(session, refs, text) => activeRef.current && handleAskAi(refs, session, text)} />}
      {resultCard?.plan.editor && <ImageEditResults projectId={project.id} card={resultCard} getWorkPoint={workPoint}
        targetForObject={imageTarget} edit={openImageEditor} close={closeImageSurface} />}
      {viewer && <ImageViewer
        key={viewer.id}
        projectId={project.id}
        items={viewer.items}
        projection={projection}
        navigation={props.navigation}
        mediaNonce={mediaNonce}
        pendingAttributes={pendingAttributes}
        onRemoveItem={removeViewerItem}
        onClose={() => closeImageViewer(true)}
        onToggleAttribute={toggleObjectAttribute}
        onPlaceCandidate={placeViewerCandidate}
        onLocateInstance={instanceId => { closeImageViewer(false); locateResult(instanceId); }}
      />}
      {exportSelection && <DeliveryExportDialog projectId={project.id} selection={exportSelection} close={() => setExportSelection(undefined)} />}
      {htmlText && <HtmlTextEditor key={htmlText.revisionId} target={htmlText} draft={uiState.htmlDraft}
        change={changeHtml} savingChanged={value => { savingHtml.current = value; }} close={closeHtml}
        ask={()=>askHtml(htmlText)}
        saved={(revisionId,ask)=>{
          closeHtml();
          onMessage(t("已保存新修订，可撤销。"));
          if (ask) void window.morpho.project({type:'canvas',projectId:project.id}).then(result=>{
            if (!result.ok || !result.value.canvas) throw new Error('已保存，请重新选择交付稿。');
            askHtml({...htmlText,revisionId},false,result.value.canvas);
          }).catch(error=>onMessage(String(error)));
        }}/> }
    </section>
  );
}
