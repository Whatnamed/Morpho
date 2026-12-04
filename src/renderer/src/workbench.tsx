import { useCallback, useEffect, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { deliveryMime,deliveryPath } from '../../shared/deliverables';
import { MAX_BATCH_ACTIONS } from '../../shared/projects';
import { copyPlacements } from './canvas/organization';
import type { AssetResult, ProjectFile } from '../../shared/assets';
import { scopeUsesVision } from '../../shared/documents';
import type { SearchHit } from '../../shared/search';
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
import type { MemoryMatch, UnsavedMemoryDraft } from './memory-panel';
import { ProjectSettingsPanel } from './project-settings-panel';
import { CanvasView, type CanvasTool, type EditingTopic, type ViewportBridge } from './canvas/CanvasView';
import {
  DEFAULT_DOC_SIZE,
  DEFAULT_LINK_SIZE,
  DEFAULT_TOPIC_SIZE,
  cascadeAnchor,
  imageInitialSize,
  layoutPlacementGeometries,
  nextOrder,
  projectedMaterial,
  type ExplicitAiRef
} from './canvas/placement';
import { materialKind, ResourcesPanel, type ResourceLocation } from './resources';
import { DocumentReader, originalDocument, type DocumentTarget } from './document-reader';
import { ProjectSearch, type SearchAction, type SearchCommand } from './project-search';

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
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalog | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [fileNotice,setFileNotice]=useState('');
  const [reader, setReader] = useState<{target:DocumentTarget;key:number;fileStamp?:string}|null>(null);
  const [memoryView,setMemoryView]=useState<{hit?:MemoryMatch}|null>(null);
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
    if(searching.current || !activeRef.current || document.querySelector('dialog[open]'))return;
    searchOrigin.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
    searching.current=true;setSearchOpen(true);
  },[]);
  useEffect(()=>{
    if(!active||!ready){closeSearch(false);return;}
    const key=(event:KeyboardEvent)=>{
      if(event.isComposing || !(event.ctrlKey||event.metaKey) || event.key.toLowerCase()!=='k' || event.altKey) return;
      if (document.querySelector('dialog[open]:not(.m-project-search)')) return;
      event.preventDefault();event.stopPropagation();
      if (searching.current) root.current?.querySelector<HTMLInputElement>('.m-project-search input')?.focus();
      else openSearch();
    };
    window.addEventListener('keydown',key,true);
    return ()=>window.removeEventListener('keydown',key,true);
  },[active,ready,closeSearch,openSearch]);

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

  const scanFiles = useCallback(async (scan = true) => {
    const seq = ++scanSeqRef.current;
    const targetId = project.id;
    if (scan) setFileError('');
    try {
      const res = await window.morpho.asset({ type: scan?'scan':'listFiles', projectId: targetId });
      if (seq !== scanSeqRef.current || activeProjectIdRef.current !== targetId) return;
      if (!res.ok) {
        if (res.saveFailed) onSaveFailure(targetId, res.error);
        setFileError(res.error);
        return;
      }
      setFiles(res.value.files ?? []);
      setDirectories(res.value.directories ?? []);

    } catch (err) {
      if (seq === scanSeqRef.current && activeProjectIdRef.current === targetId) setFileError(String(err));
    }
  }, [project.id, onSaveFailure]);

  useEffect(() => {
    if (!ready) return;
    void loadCanvas();
    void scanFiles();
    void window.morpho.skills({ type: 'list', projectId: project.id }).then(res => {
      if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
    }).catch(() => undefined);
    const onFocus = () => {
      if (!activeRef.current) return;
      void scanFiles();
      void window.morpho.skills({ type: 'refresh', projectId: project.id }).then(res => {
        if (res.ok && activeProjectIdRef.current === project.id) setSkillCatalog(res.value);
      }).catch(() => undefined);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      requestSeqRef.current++;
      scanSeqRef.current++;
    };
  }, [project.id, ready, loadCanvas, scanFiles]);

  // Project-scoped commit subscription: reflects changes from UI and any other domain caller (e.g. future Agent tools).
  useEffect(() => {
    if (!ready) return;
    return window.morpho.onProjectChange(change => {
      if (change.projectId!==project.id) return;
      if (change.resourceError) setFileError(change.resourceError);
      else if (change.resources || change.assets.length) void scanFiles(false);
      if (change.resourceAdded) setFileNotice('发现 '+change.resourceAdded+' 个新文件。');
      if (change.media) setMediaNonce(v=>Math.max(v+1,Date.now()));
      if (change.media || change.objects.length || change.instances.length || change.groups?.length) void loadCanvas();
    });
  }, [project.id, ready, loadCanvas, scanFiles]);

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
    await Promise.allSettled([flushChat(), viewportBridgeRef.current?.flush(),readerFlush.current()]);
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
        inputs: []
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

  const placeResources = useCallback(async (selected: Array<ProjectFile | WorkspaceContentSummary>, anchor?: {x:number;y:number}, folder = false) => {
    if (!selected.length) { onMessage('没有可放置的文件。'); return; }
    if (selected.length > MAX_BATCH_ACTIONS) { onMessage('选择的项目超出单次放置上限，请缩小选区。'); return; }
    const nodes=projectionRef.current?.nodes??[];
    const raw=anchor??viewportBridgeRef.current?.center()??{x:240,y:180};
    const point=anchor?raw:cascadeAnchor(raw,nodes);
    setFileBusy(true);
    try {
      const drafts: {id:string;size:{width:number;height:number};actions:WorkspaceAction[]}[]=[];
      const errors: string[]=[];
      const used = new Set<string>();
      const addContent=(item:WorkspaceContentSummary) => {
        const size=item.kind==='image'?imageInitialSize(item.primaryAsset?.width,item.primaryAsset?.height):
          item.kind==='link'?DEFAULT_LINK_SIZE:item.kind==='topic'?DEFAULT_TOPIC_SIZE:DEFAULT_DOC_SIZE;
        const copy=item.placedCount>0 || used.has(item.objectId);
        used.add(item.objectId);
        const id=copy?crypto.randomUUID():item.objectId;
        drafts.push({id,size,actions:copy?[{type:'copy',sourceRevisionId:item.headRevisionId,objectId:id,revisionId:crypto.randomUUID()}]:[]});
      };
      for (const item of selected) {
        if ('objectId' in item) { addContent(item); continue; }
        if (item.status==='missing') { errors.push(item.path+'：文件缺失'); continue; }
        if (deliveryMime(item.name)==='text/html') {
          const existing=projectionRef.current?.contents.find(c=>c.kind==='deliverable'&&(c.primaryFile?.id===item.id || (item.assetId && c.primaryAsset?.id===item.assetId)));
          if (existing) { addContent(existing); continue; }
          if (selected.length===1 && !folder) { setAttachments([]);setDelivery({entry:item,anchor:point});return; }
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
        const id=crypto.randomUUID();
        drafts.push({id,size,actions:[{type:'create',objectId:id,revisionId:crypto.randomUUID(),kind,
          content:{version:1,title:item.name,text:''},assets:currentAsset?[{assetId:currentAsset.id,role:'original'}]:[],
          files:[{fileId:item.id,role:'source'}],inputs:[]}]});
      }
      if (!drafts.length) { if(errors.length) onMessage(errors.join('；')); return; }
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
  }, [project.id,onMessage,runCommand]);
  const handleCopyContent = useCallback(async (item: WorkspaceContentSummary) => {
    const objectId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    await runCommand({ type: 'batch', actions: [{ type: 'copy', sourceRevisionId: item.headRevisionId, objectId, revisionId }] });
  }, [runCommand]);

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
      const ok=await runCommand({type:'batch',actions:[{type:'create',objectId,revisionId,kind:'deliverable',content:{version:1,title:entry.name,text:''},assets,files:[{fileId:entry.id,role:'entry'}],inputs:[]},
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
      return false;
    }
    const identity = (ref: ExplicitAiRef) => 'documentScope' in ref
      ? JSON.stringify([ref.assetId??ref.fileId,ref.revisionId,ref.documentVersion,ref.documentScope])
      : `${ref.revisionId ?? ref.key}:${ref.fileId ?? ref.assetId ?? ''}:${ref.purpose ?? ''}`;
    const keys = new Set(chat.draft.refs.map(identity));
    const refs = [...chat.draft.refs];
    for (const ref of incoming) {
      const key = identity(ref);
      if (keys.has(key)) continue;
      keys.add(key);
      refs.push(ref);
    }
    const imageCount=refs.filter(r=>r.kind==='image'||'documentScope' in r&&scopeUsesVision(r.documentScope)).length;
    if(imageCount>8){onMessage(`已选 ${imageCount} 张图片，单轮最多带入 8 张`);return false;}
    if (refs.length>24) {onMessage(`已选引用共 ${refs.length} 项，当前每条消息最多带入 24 项`);return false;}
    chat.change({...chat.draft,refs});
    const focus = incoming.some(ref=>'documentScope' in ref);
    if (focus) focusAiWhenReady.current=true;
    updateUi(prev=>({...prev,aiOpen:true}));
    if(focus&&aiOpen&&canFocusAi){focusAiWhenReady.current=false;requestAnimationFrame(()=>aiInput.current?.focus());}
    return true;
  };

  function openReader(target:DocumentTarget, remember=true) {
    if(remember)viewportBridgeRef.current?.remember();
    readerLocation.current=null;
    setReader({target,key:++readerKey.current,fileStamp:target.source.kind==='file'?fileStamp(files.find(f=>f.id===target.source.id)):undefined});
  }
  function closeReader() {
    readerLocation.current=null;
    setReader(null);
    document.querySelector<HTMLElement>(`[data-project-id="${project.id}"] .m-canvas-host`)?.focus({preventScroll:true});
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
    if(!target){onMessage('该文档对象缺少可读取的文件或资产引用');return;}
    openReader(target);
  }

  const handleOpenExternal = useCallback((url: string) => {
    void window.morpho.openExternal(url).catch(err => onMessage(`打开链接失败：${String(err)}`));
  }, [onMessage]);

  const focusCanvas=()=>requestAnimationFrame(()=>root.current?.querySelector<HTMLElement>('.m-canvas-host')?.focus({preventScroll:true}));
  const capturePanels=()=>{
    const target=reader && (readerLocation.current?.()??reader.target);
    const focused=searching.current ? searchOrigin.current : document.activeElement;
    const panel=root.current?.querySelector<HTMLElement>('.m-resources-panel .m-panel-body');
    const scroll=panel?.scrollTop;
    return ()=>{
      if(target)openReader(target,false);else {readerLocation.current=null;setReader(null);}
      setResourceLocation(resourceLocation);setMemoryView(memoryView);
      updateUi(prev=>({...prev,resourcesOpen,aiOpen,settingsOpen}));
      requestAnimationFrame(()=>{
        if(panel&&scroll!==undefined)panel.scrollTop=scroll;
        if(focused instanceof HTMLElement&&focused.isConnected)focused.focus({preventScroll:true});
        else if(!target)focusCanvas();
      });
    };
  };

  function showResource(location:ResourceLocation) {
    viewportBridgeRef.current?.remember();
    setReader(null);setResourceLocation(location);
    updateUi(prev=>({...prev,resourcesOpen:true,resourcesTouched:true}));
  }

  async function openSearchHit(hit:SearchHit,action:SearchAction) {
    const target=hit.target, bridge=viewportBridgeRef.current;
    const token=searchToken.current;
    const current=()=>activeRef.current&&searching.current&&searchToken.current===token;
    const canvas=()=>window.morpho.project({type:'canvas',projectId:project.id});
    const showCanvas=()=>{
      setReader(null);updateUi(prev=>({...prev,resourcesOpen:false,settingsOpen:false}));focusCanvas();
    };
    if(target.kind==='memory') {
      const reply=await window.morpho.memory({type:'get',projectId:project.id});
      if(!current()||!reply.ok||reply.value.state?.revisionId!==target.revisionId||reply.value.state.version!==target.version)return false;
      bridge?.remember();setReader(null);setMemoryView({hit:target});updateUi(prev=>({...prev,aiOpen:true}));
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
      else showResource({tab:'files',focus:file.id,preview:kind==='image'?source:undefined});
      return true;
    }
    const reply=await canvas();
    if(!current()||!reply.ok||!reply.value.canvas)return false;
    const latest=reply.value.canvas;
    if(target.kind==='section') {
      if(!latest.groups?.some(g=>g.id===target.sectionId&&g.kind==='section'&&!g.removed))return false;
      bridge?.locateSection(target.sectionId);showCanvas();return true;
    }
    const nodes=latest.nodes.filter(n=>n.objectId===target.objectId&&n.revisionId===target.revisionId&&!!n.fixedRevisionId===target.fixed);
    const node=target.instanceId ? nodes.find(n=>n.instanceId===target.instanceId)??nodes.find(n=>!n.hidden)??nodes[0] : undefined;
    const content=latest.contents.find(c=>c.objectId===target.objectId&&c.headRevisionId===target.revisionId);
    if (!node&&!content || target.instanceId&&!node) return false;
    if(action==='restore') {
      if(!node?.hidden)return false;
      const restored=await runCommand({type:'batch',actions:[{type:'organize',instanceId:node.instanceId,expectedRowVersion:node.instanceRowVersion,hidden:false}]});
      if(!restored||!current())return false;
      bridge?.remember();
      if(projectionRef.current?.nodes.some(n=>n.instanceId===node.instanceId&&!n.hidden))bridge?.locate(node.instanceId,false);
      else pendingLocate.current={id:node.instanceId,remember:false};
      showCanvas();return true;
    }
    if(node?.hidden){showResource({tab:'hidden',focus:node.instanceId});return true;}
    if(action==='locate' || node && hit.category==='canvas' && !hit.document) {
      if(!node)return false;
      bridge?.locate(node.instanceId);showCanvas();return true;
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
      bridge?.locate(node.instanceId);showCanvas();
    } else if(target.objectKind==='link' && (node?.content.url||content?.url)) {
      await window.morpho.openExternal((node?.content.url??content?.url)!);
    } else showResource({tab:'contents',focus:target.objectId,preview:target.objectKind==='image'?projectedMaterial(node??content!)??undefined:undefined});
    return true;
  }

  function runSearchCommand(command:SearchCommand) {
    if(command==='resources'){showResource({tab:'contents'});return;}
    if(command==='ai'){
      viewportBridgeRef.current?.remember();setReader(null);focusAiWhenReady.current=true;
      updateUi(prev=>({...prev,aiOpen:true}));
      if(aiOpen&&canFocusAi){focusAiWhenReady.current=false;requestAnimationFrame(()=>aiInput.current?.focus());}
      return;
    }
    if(reader){viewportBridgeRef.current?.remember();setReader(null);}
    if(command==='fit')void viewportBridgeRef.current?.fit();
    else updateUi(prev=>({...prev,tool:'section'}));
    focusCanvas();
  }

  const images=useImages(project.id,ready);
  const alertMessage = images.warning || chat.view?.saveError || unresolved[0]?.message || project.saveError || extraFailure;

  return (
    <section ref={root} className="m-workbench" onKeyDown={e=>{
      if(!active||e.nativeEvent.isComposing||e.defaultPrevented||document.querySelector('dialog[open]'))return;
      if(e.altKey&&e.key==='ArrowLeft'){e.preventDefault();viewportBridgeRef.current?.back();return;}
      const el=e.target as HTMLElement;
      if(el.closest('[data-focus-panel],.m-menu,.m-quick-image')||(e.key!=='Escape'&&el.closest('textarea,input,select,[contenteditable="true"]')))return;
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
        if(el.closest('.m-resources-panel'))updateUi(prev=>({...prev,resourcesOpen:false}));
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
          <button type="button" title="Alt+←" onClick={()=>viewportBridgeRef.current?.back()}>返回上一位置</button>
          <button type="button" title="Ctrl+K" disabled={!ready} onClick={openSearch}>搜索</button>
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
          onRestore={async(nodes,locate)=>{
            if(locate&&nodes[0])pendingLocate.current={id:nodes[0].instanceId,remember:true};
            if(!await runCommand({type:'batch',actions:nodes.map(n=>({type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,hidden:false}))}))pendingLocate.current=null;
          }} open={resourcesOpen} location={resourceLocation} onLocation={setResourceLocation}
          projectId={project.id}
          files={files}
          directories={directories}
          imports={imports}
          contents={projection?.contents ?? []}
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
          onAskAi={handleAskAi}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onReadDocument={openReader}
          onClose={() => updateUi(prev => ({ ...prev, resourcesOpen: false, resourcesTouched: true }))}
        />

        <div className="m-canvas-area">
          {projection ? (
            <ReactFlowProvider key={project.id}>
              <CanvasView
                capturePanels={capturePanels}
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
                onDropResourceFile={(fileIds, anchor, folder) => {
                  const ids=new Set(fileIds);
                  return placeResources(files.filter(file=>ids.has(file.id)),anchor,folder);
                }}
                onDropResourceObject={(objectIds, anchor) => {
                  const ids=new Set(objectIds);
                  return placeResources(projection.contents.filter(content=>ids.has(content.objectId)),anchor);
                }}
                onPasteClipboard={handlePasteClipboard}
                onAskAi={handleAskAi}
                onOpenDocument={handleOpenDocument}
                onReadDocument={openReader}
                onViewOriginal={excerpt=>openReader(originalDocument(excerpt))}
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
          memoryView={memoryView} onMemoryView={setMemoryView}
          onUnsavedMemoryChange={next => updateUi(prev => ({ ...prev, unsavedMemory: next }))}
          onSaveFailure={msg => onSaveFailure(project.id, msg)}
          onSettings={props.onModelSettings}
          onLocate={id=>viewportBridgeRef.current?.locate(id)}
          getWorkPoint={()=>viewportBridgeRef.current?.center()}
          onClose={() => updateUi(prev => ({ ...prev, aiOpen: false }))}
        />
        {reader&&<DocumentReader key={reader.key} projectId={project.id} target={reader.target} active={active}
          changed={reader.target.source.kind==='file'&&reader.fileStamp!==fileStamp(files.find(f=>f.id===reader.target.source.id))}
          changeToken={projection} onClose={closeReader} onBack={()=>viewportBridgeRef.current?.back()} captureLocation={read=>{readerLocation.current=read;}}
          onRefresh={unit=>openReader({...reader.target,version:reader.target.source.kind==='file'?undefined:reader.target.version,location:undefined,locator:{unit}},false)} onOpen={openReader} onAsk={handleAskAi}
          onLocate={(id,state)=>{
            const node=projection?.nodes.find(n=>n.objectId===id&&!n.hidden);
            if(node){viewportBridgeRef.current?.locate(node.instanceId);closeReader();}
            else {
              updateUi(prev=>({...prev,resourcesOpen:true,resourcesTouched:true}));
              onMessage(state==='hidden'?'摘录已隐藏，可在资源的隐藏页恢复。':'摘录未摆放，可从资源的内容页放置。');
              closeReader();
            }
          }}
          anchor={()=>{
            const source=projection?.nodes.find(n=>n.instanceId===reader.target.identity?.instanceId&&!n.hidden);
            const view=viewportBridgeRef.current?.center()??{x:400,y:260};
            return source?{x:source.geometry.x+source.geometry.width+155,y:source.geometry.y+85}:view;
          }} onFailure={message=>onSaveFailure(project.id,message)} registerFlush={registerReaderFlush}/>}
      </div>
      {active&&searchOpen&&<ProjectSearch projectId={project.id} close={closeSearch} onHit={openSearchHit} onCommand={runSearchCommand}/>}
    </section>
  );
}
