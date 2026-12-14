import { dragRefs } from '../ai-drag';
import { useText } from "../text";
import type { CanvasSelection } from '../../../shared/contracts';
import { ObjectDetails } from './ObjectDetails';
import type { ExportItems } from '../delivery-export';
import type { DocumentTarget } from '../document-reader';
import type { DocumentExcerpt } from '../../../shared/documents';
import { GroupFrame } from './Groups';
import { deliveryIdentity, type DeliveryJoin, type DeliveryMove } from './delivery';
import { bounds,copyPlacements,members } from './organization';
import type { CanvasGroup, Geometry, PresentationSteps, PresentationTarget } from '../../../shared/projects';
import { MAX_BATCH_ACTIONS } from '../../../shared/projects';
import { validateCompareSelection } from '../image-viewer-coords';
import { layoutPlacementGeometries } from './placement';
import { autoPlaceImage, resultGeometry, type ImageCard } from '../../../shared/images';
import { canvasWorkPoint, deliveryAt, explorationAnchorGeometry, explorationGeometry, presentationSubject } from '../../../shared/canvas-placement';
import { ExplorationTray, readExplorationDrag, traySize, type ExplorationActions, type Tray } from '../exploration';
import { QuickImage,SlotActions,type QuickDraft } from '../image-generation';
import type { ModelSettings } from '../../../shared/model-config';
import type { CanvasNavigation } from '../../../shared/preferences';
import { matchesShortcut, shortcuts as shortcutDefaults, type ShortcutOverrides } from '../../../shared/shortcuts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Background,ViewportPortal,
  ReactFlow,
  SelectionMode,
  useKeyPress,
  useReactFlow,
  type NodeChangeset,
  type OnNodeDrag,
  type ResizeParams,
  type Viewport as RfViewport
} from '@xyflow/react';
import type {
  CanvasNodeProjection,
  CanvasProjection,
  CanvasViewState,
  WorkspaceAction,
  WorkspaceCommand
} from '../../../shared/projects';
import {
  CanvasNodeActionsContext,
  nodeTypes,
  type CanvasNodeActions,
  type MorphoFlowNode
} from './nodes';
import {
  DEFAULT_TOPIC_SIZE,
  DEFAULT_VIEWPORT,
  isEditableTarget,
  nextOrder,
  toExplicitAiRef,
  type ExplicitAiRef
} from './placement';

export type CanvasTool = 'select' | 'hand' | 'topic' | 'section' | 'delivery';
const panActivationKey = 'Space';

export interface EditingTopic {
  instanceId: string;
  objectId: string;
  expectedRowVersion: number;
  originalTitle: string;
  originalText: string;
  title: string;
  text: string;
  saving: boolean;
}

interface CanvasViewProps {
  initialSelection?: CanvasSelection;
  navigation: CanvasNavigation;
  shortcuts: ShortcutOverrides;
  capturePanels:()=>()=>void;
  onMessage:(text:string)=>void; modalOpen:boolean;
  imageSettings:ModelSettings|null;
  quickDraft?: QuickDraft; rememberQuick:(draft?:QuickDraft)=>void;
  imageCards:ImageCard[];
  explorationTray:Tray | null;
  explorationActions:ExplorationActions;
  onDropExploration:(batchId:string,ids:string[],point:{x:number;y:number})=>void;
  projectId: string;
  projection: CanvasProjection;
  disabled: boolean;
  showEmptyHint: boolean;
  mediaNonce: number;
  readingObjectIds?: string[];
  resourcesOpen: boolean;
  tool: CanvasTool;
  onToolChange: (tool: CanvasTool) => void;
  editing: EditingTopic | null;
  onStartEdit: (projection: CanvasNodeProjection) => void;
  onChangeDraft: (instanceId: string, draft: { title: string; text: string }) => void;
  onCommitEdit: (projection: CanvasNodeProjection) => void;
  onCancelEdit: (instanceId: string) => void;
  onCommand: (command: WorkspaceCommand) => Promise<boolean>;
  onImportFiles: (anchor: { x: number; y: number }) => Promise<void>;
  onDropExternalFiles: (files: File[], anchor: { x: number; y: number }) => Promise<void>;
  onDropResourceFile: (fileIds: string[], anchor: { x: number; y: number }, folder: boolean) => Promise<void>;
  onDropResourceObject: (objectIds: string[], anchor: { x: number; y: number }) => Promise<void>;
  onPasteClipboard: (anchor: { x: number; y: number }) => Promise<void>;
  onAskAi: (refs: ExplicitAiRef[]) => void;
  canAskAi:boolean;
  onAskHtml: NonNullable<React.ComponentProps<typeof ObjectDetails>['onAskHtml']>;
  onEditHtml: NonNullable<React.ComponentProps<typeof ObjectDetails>['onEditHtml']>;
  onEditImage: (projection: CanvasNodeProjection, resetCrop?: boolean) => void;
  onPreviewImages: (projections: CanvasNodeProjection[]) => void;
  onExport: ExportItems;
  onToggleAttribute: (objectId: string, key: 'starred' | 'benchmark', value: boolean) => Promise<boolean>;
  pendingAttributes: ReadonlySet<string>;
  onOpenDocument: (projection: CanvasNodeProjection) => void;
  onReadDocument: (target: DocumentTarget) => void;
  onViewOriginal: (excerpt: DocumentExcerpt) => void;
  onOpenExternal: (url: string) => void;
  onSaveViewState: (viewState: CanvasViewState) => Promise<void>;
  registerViewportBridge: (bridge: ViewportBridge) => void;
  pushBack: (restore:()=>void) => void;
  back: () => void;
  onEvolution: (revisionId:string) => void;
  onChooseDelivery: (nodes:CanvasNodeProjection[])=>void;
  onJoinDelivery:(joins:DeliveryJoin[],moves?:DeliveryMove[])=>Promise<boolean>;
  onAskSection:(group:CanvasGroup,nodes:CanvasNodeProjection[])=>void;
  onExportSection:(group:CanvasGroup,nodes:CanvasNodeProjection[])=>void;
  presentation?:{mode:'compose'|'play'|'free';steps:PresentationSteps;pick:(target:PresentationTarget)=>void};
  onLocatePresentation:(id:string)=>void;
}

export type ViewportBridge = { captureSelection: () => CanvasSelection; remember:()=>void; back:()=>void; locate:(id:string, remember?:boolean)=>void;
  selection:()=>CanvasNodeProjection[]; workLocation:()=>CanvasViewState['workLocation']; goToWork:(location:CanvasViewState['workLocation'],save?:boolean)=>void;
  locateSection:(id:string,save?:boolean)=>void; fit:()=>Promise<void>; selectImported:(ids:string[])=>void; flush:()=>Promise<void>;
  center:()=>{x:number;y:number}; inView:(point:{x:number;y:number})=>boolean;
  captureCanvas:()=>()=>void; showStep:(target?:PresentationTarget,immediate?:boolean)=>void };

function toFlowNodes(
  projectId: string,
  projection: CanvasProjection,
  editing: EditingTopic | null,
  mediaNonce: number,
  selectedIds: Set<string>,
  readingIds: Set<string> = new Set()
): MorphoFlowNode[] {
  return projection.nodes.filter(n=>!n.hidden).map(item => ({
    id: item.instanceId,
    type: item.kind,
    position: { x: item.geometry.x, y: item.geometry.y },
    width: item.geometry.width,
    height: item.geometry.height,
    style: { width: item.geometry.width, height: item.geometry.height },
    zIndex: item.geometry.order,
    selected: selectedIds.has(item.instanceId),
    draggable: !item.locked && editing?.instanceId !== item.instanceId,
    data: {
      projectId,
      projection: item,
      sourceHead:item.deliverySource && projection.contents.find(c=>c.objectId===item.deliverySource?.objectId)?.headRevisionId,
      editing: editing?.instanceId === item.instanceId && editing.originalText.length<=480 && item.fixedRevisionId === null,
      saving: Boolean(editing?.instanceId === item.instanceId && editing.saving),
      reading: readingIds.has(item.objectId),
      draft: editing?.instanceId === item.instanceId ? { title: editing.title, text: editing.text } : undefined,
      mediaNonce
    }
  }));
}

export function CanvasView(props: CanvasViewProps) {
  const t = useText();
  const {
    projectId, projection, disabled, mediaNonce, readingObjectIds, resourcesOpen, tool, onToolChange,
    editing, onStartEdit, onChangeDraft, onCommitEdit, onCancelEdit,
    onCommand, onImportFiles, onDropExternalFiles, onDropResourceFile, onDropResourceObject,
    onPasteClipboard, onAskAi, onOpenDocument, onOpenExternal, onSaveViewState, registerViewportBridge
  } = props;
  const {presentation}=props, mode=presentation?.mode;
  const presenting=useRef(false);
  presenting.current=!!mode;

  const [expanded,setExpanded]=useState(() => new Set(props.initialSelection?.expanded));
  const [groupId,setGroupId]=useState<string|null>(props.initialSelection?.group ?? null);
  const [menu,setMenu]=useState<{x:number;y:number;blank:boolean}|null>(null);
  const [details,setDetails]=useState(false);
  const [relations,setRelations]=useState(false);
  const [dragRect,setDragRect]=useState<Geometry|null>(null);
  const imported=useRef<string[]>([]);
  const [guides,setGuides]=useState<{x?:number;y?:number}>({});
  const snapDelta=useRef({x:0,y:0});
  const groups=projection.groups??[];
  const group=groups.find(g=>g.id===groupId);
  type QuickTarget = {instanceId?:string;revisionId?:string;x:number;y:number};
  const [quick,showQuick]=useState<QuickTarget|null>(()=>props.quickDraft ? {
    x:24,y:80,instanceId:props.quickDraft.instanceId,revisionId:props.quickDraft.revisionId
  } : null);
  function setQuick(next:QuickTarget|null) {
    if (next && quick && next.instanceId===quick.instanceId && next.revisionId===quick.revisionId) return true;
    if (props.quickDraft?.edited && !window.confirm(t("放弃未提交的生图输入？"))) return false;
    props.rememberQuick();
    showQuick(next);
    return true;
  }
  const rf = useReactFlow<MorphoFlowNode>();
  const panKeyPressed = useKeyPress(panActivationKey, { target: window, preventDefault: false });
  const containerRef = useRef<HTMLDivElement>(null);
  const tray = props.explorationTray;
  const batch = projection.exploration?.find(b=>b.id===tray?.id);
  const trayGeometry = batch && explorationGeometry(projection,batch,traySize);
  const anchorKey = batch?.anchor && `${batch.anchor.kind}:${batch.anchor.id}`;
  const siblings = anchorKey ? (projection.exploration ?? []).filter(b=>b.anchor && `${b.anchor.kind}:${b.anchor.id}`===anchorKey) : batch?[batch]:[];
  const anchors = new Map<string,NonNullable<CanvasProjection['exploration']>[number]>();
  for (const b of projection.exploration ?? []) {
    if (!b.anchor) continue;
    const key=`${b.anchor.kind}:${b.anchor.id}`;
    if (!anchors.has(key) && (b.items.length || b.images.length)) anchors.set(key,b);
  }
  const closeTray = props.explorationActions.close;
  const trayX = trayGeometry?.x, trayY = trayGeometry?.y;
  const leave = useCallback(() => {
    if (mode || props.modalOpen || disabled || document.querySelector('dialog[open]')) return;
    if (tray?.mode==='inline' && trayX!==undefined && trayY!==undefined)
      closeTray({batchId:tray.id,at:{x:trayX,y:trayY}});
  },[mode,props.modalOpen,disabled,tray,trayX,trayY,closeTray]);
  const spaceTapRef = useRef<{ instanceId: string; panned: boolean } | null>(null);
  const rightStart = useRef<{x: number; y: number; dragged: boolean} | null>(null);
  const initialViewport = useMemo(() => projection.viewState?.viewport ?? DEFAULT_VIEWPORT, [projectId]);
  const [zoomPercent, setZoomPercent] = useState(() => Math.round(initialViewport.zoom * 100));
  const readingKey = (readingObjectIds ?? []).join(',');
  const selectedIdsRef = useRef(new Set(props.initialSelection?.instances ?? (projection.viewState?.workLocation.focusInstanceId ? [projection.viewState.workLocation.focusInstanceId] : [])));
  const [nodes, setNodes] = useState<MorphoFlowNode[]>(() => toFlowNodes(projectId, projection, editing, mediaNonce, selectedIdsRef.current, new Set(readingObjectIds ?? [])));
  const [dragActive, setDragActive] = useState(false);

  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const wasEditing=useRef(false);
  // React Flow applies the inline editor removal after the workbench clears the draft.
  const hasInlineEditor=nodes.some(node=>node.data.editing);
  useLayoutEffect(()=>{
    if(editing){wasEditing.current=true;return;}
    if(!wasEditing.current||disabled||hasInlineEditor)return;
    wasEditing.current=false;
    const focused=document.activeElement, canvas=containerRef.current;
    if(focused===document.body || (focused && canvas?.contains(focused) && focused.closest('.m-topic-editor,.m-full-topic'))) {
      canvas?.focus({preventScroll:true});
    }
  },[editing,disabled,hasInlineEditor]);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const resourcesOpenRef = useRef(resourcesOpen);
  resourcesOpenRef.current = resourcesOpen;

  const dragBaselinesRef = useRef(new Map<string, { x: number; y: number; width: number; height: number; order: number; expectedRowVersion: number }>());
  const resizeBaselinesRef = useRef(new Map<string, { order: number; expectedRowVersion: number }>());
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Sync authoritative projection into React Flow nodes without clobbering active drag/resize or selection.
  useEffect(() => {
    setNodes(prev => {
      const applyImported=imported.current.length && projection.nodes.some(n=>n.instanceId===imported.current[0]);
      const selected = applyImported?new Set(imported.current):new Set(prev.filter(n => n.selected).map(n => n.id));
      if(applyImported)imported.current=[];
      selectedIdsRef.current = selected;
      const liveMap = new Map(prev.map(n => [n.id, n]));
      return toFlowNodes(projectId, projection, editing, mediaNonce, selected, new Set(readingKey ? readingKey.split(',') : [])).map(next => {
        if (dragBaselinesRef.current.has(next.id) || resizeBaselinesRef.current.has(next.id)) {
          const live = liveMap.get(next.id);
          if (live) return { ...next, position: live.position, width: live.width, height: live.height, style: live.style };
        }
        return next;
      });
    });
  }, [projectId, projection, editing, mediaNonce, readingKey]);

  const buildViewState = useCallback((vp: RfViewport): CanvasViewState => {
    const selected = [...selectedIdsRef.current];
    const cleanVp = { x: Math.round(vp.x * 100) / 100, y: Math.round(vp.y * 100) / 100, zoom: Math.round(vp.zoom * 1000) / 1000 };
    return {
      version: 1,
      viewport: cleanVp,
      workLocation: { view: 'canvas', viewport: cleanVp, focusInstanceId: selected.length === 1 ? selected[0] : null },
      tool: toolRef.current === 'hand' ? 'hand' : 'select',
      resourcesOpen: resourcesOpenRef.current
    };
  }, []);

  const persistViewportNow = useCallback(async (vp?: RfViewport) => {
    if(presenting.current)return;
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = undefined; }
    const current = vp ?? rf.getViewport();
    setZoomPercent(Math.round(current.zoom * 100));
    await onSaveViewState(buildViewState(current));
  }, [rf, onSaveViewState, buildViewState]);

  const scheduleViewportSave = useCallback((vp: RfViewport) => {
    if(presenting.current)return;
    setZoomPercent(Math.round(vp.zoom * 100));
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = undefined;
      if(!presenting.current)void onSaveViewState(buildViewState(vp));
    }, 150);
  }, [onSaveViewState, buildViewState]);

  const getViewportCenter = useCallback(() => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return canvasWorkPoint(rf.getViewport());
    }
    const point = rf.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    return { x: Math.round(point.x), y: Math.round(point.y) };
  }, [rf]);

  function captureCanvas(){
    const last={viewport:rf.getViewport(),selected:new Set(selectedIdsRef.current),group:groupId,expanded,details,relations};
    return ()=>{
      void rf.setViewport(last.viewport);
      const projection=projectionRef.current;
      setGroupId(projection.groups?.some(g=>g.id===last.group&&!g.removed)?last.group:null);
      setExpanded(last.expanded);
      const selected=new Set(projection.nodes.filter(n=>!n.hidden&&last.selected.has(n.instanceId)).map(n=>n.instanceId));
      selectedIdsRef.current=selected;setNodes(prev=>prev.map(n=>({...n,selected:selected.has(n.id)})));
      setDetails(last.details);setRelations(last.relations);
    };
  }
  function remember(){
    const restore=props.capturePanels(), canvas=captureCanvas();
    props.pushBack(()=>{restore();canvas();});
  }
  function locate(id:string, save = true) {
    const n=projectionRef.current.nodes.find(n=>n.instanceId===id);
    if (!n || n.hidden) {props.onMessage(t("来源已隐藏或不在画布"));return;}
    if(save)remember();
    if(n.stackId)setExpanded(old=>new Set([...old,n.stackId!]));
    setGroupId(null);
    setNodes(prev=>prev.map(item=>({...item,selected:item.id===id})));
    selectedIdsRef.current=new Set([id]);
    void rf.setCenter(n.geometry.x+n.geometry.width/2,n.geometry.y+n.geometry.height/2,{zoom:1,duration:250});
  }
  function locateSection(id:string,save=true) {
    const g=projectionRef.current.groups?.find(group=>group.id===id&&group.kind==='section'&&!group.removed);
    if(!g) { props.onMessage(t("分区已移除，请重新搜索。")); return; }
    if(save)remember();
    setGroupId(id);selectedIdsRef.current=new Set();setNodes(prev=>prev.map(n=>({...n,selected:false})));
    void rf.fitBounds(g.geometry,{padding:.23,duration:250});
  }
  const back = props.back;

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  const onNodesChange = useCallback((changes: NodeChangeset<MorphoFlowNode>) => {
    setNodes(prev => {
      const next = changes.applyTo(prev);
      const selectedNow = new Set(next.filter(n => n.selected).map(n => n.id));
      const ordered = new Set<string>();
      for (const id of selectedIdsRef.current) if (selectedNow.has(id)) ordered.add(id);
      for (const n of next) if (n.selected) ordered.add(n.id);
      selectedIdsRef.current = ordered;
      return next;
    });
  }, []);

  const onNodeDragStart = useCallback<OnNodeDrag<MorphoFlowNode>>((_event, _node, dragged) => {
    const map = new Map<string, { x: number; y: number; width: number; height: number; order: number; expectedRowVersion: number }>();
    const byId = new Map(projectionRef.current.nodes.map(n => [n.instanceId, n]));
    for (const item of dragged) {
      const auth = byId.get(item.id);
      if (auth) map.set(item.id, { ...auth.geometry, expectedRowVersion: auth.instanceRowVersion });
    }
    dragBaselinesRef.current = map;
  }, []);

  const onNodeDragStop = useCallback<OnNodeDrag<MorphoFlowNode>>((_event, _node, dragged) => {
    const baselines = dragBaselinesRef.current;
    dragBaselinesRef.current = new Map();
    const actions: DeliveryMove[] = [], joins = new Map<string,DeliveryJoin>();
    const canvas=projectionRef.current;
    for (const item of dragged) {
      const base = baselines.get(item.id);
      const node=canvas.nodes.find(n=>n.instanceId===item.id);
      if (!base || !node || node.locked) continue;
      const nextX = Math.round(item.position.x+snapDelta.current.x);
      const nextY = Math.round(item.position.y+snapDelta.current.y);
      if (Math.abs(nextX - base.x) < 1 && Math.abs(nextY - base.y) < 1) continue;
      const geometry={x:nextX,y:nextY,width:base.width,height:base.height,order:base.order};
      const target=deliveryAt(canvas,geometry,node.sectionId);
      if(target && target.id!==node.sectionId) {
        const join=joins.get(target.id)??{target:{id:target.id,rowVersion:target.rowVersion},items:[]};
        join.items.push({...deliveryIdentity(node),instanceVersion:base.expectedRowVersion});
        joins.set(target.id,join);
        continue;
      }
      actions.push({
        type: 'layout',
        instanceId: item.id,
        expectedRowVersion: base.expectedRowVersion,
        geometry
      });
    }
    snapDelta.current={x:0,y:0};setGuides({});
    if (!actions.length && !joins.size) return;
    const request=joins.size ? props.onJoinDelivery([...joins.values()],actions) : onCommand({type:'batch',actions});
    void request.then(ok => {
      if (!ok || joins.size) {
        setNodes(toFlowNodes(projectId, projectionRef.current, editingRef.current, mediaNonce, selectedIdsRef.current));
      }
    });
  }, [onCommand, props.onJoinDelivery, projectId, mediaNonce]);

  const handleResizeStart = useCallback((proj: CanvasNodeProjection) => {
    resizeBaselinesRef.current.set(proj.instanceId, { order: proj.geometry.order, expectedRowVersion: proj.instanceRowVersion });
  }, []);

  const handleResizeEnd = useCallback((proj: CanvasNodeProjection, params: ResizeParams) => {
    const base = resizeBaselinesRef.current.get(proj.instanceId) ?? { order: proj.geometry.order, expectedRowVersion: proj.instanceRowVersion };
    resizeBaselinesRef.current.delete(proj.instanceId);
    if (presenting.current) return;
    const width = Math.max(48, Math.round(params.width));
    const height = Math.max(48, Math.round(params.height));
    const x = Math.round(params.x);
    const y = Math.round(params.y);
    const save = onCommand({
      type: 'batch',
      actions: [{
        type: 'layout',
        instanceId: proj.instanceId,
        expectedRowVersion: base.expectedRowVersion,
        geometry: { x, y, width, height, order: base.order }
      }]
    });
    leave();
    void save.then(ok => {
      if (!ok) setNodes(toFlowNodes(projectId, projectionRef.current, editingRef.current, mediaNonce, selectedIdsRef.current));
    });
  }, [onCommand, projectId, mediaNonce, leave]);

  const onThumbnail=useCallback<CanvasNodeActions['onThumbnail']>((n)=>
    window.morpho.selectionAction({action:'thumbnail',projectId,...n}),[projectId]);
  const canPreviewDelivery = !disabled && !props.modalOpen && (!mode || mode==='free');
  const onPreview=useCallback<CanvasNodeActions['onPreview']>(async ({objectId,instanceId,revisionId})=>{
    if (!canPreviewDelivery) return;
    try {
      return await window.morpho.selectionAction({
        action:mode==='free'?'previewReadOnly':'preview',projectId,objectId,instanceId,revisionId
      });
    } catch(error) {props.onMessage(String(error));return undefined;}
  },[canPreviewDelivery,mode,projectId,props.onMessage]);
  const nodeActions = useMemo<CanvasNodeActions>(() => ({
    canResize:!disabled && !props.modalOpen && !mode,
    canPreviewDelivery,
    onPreview,
    onThumbnail,
    onResizeStart: handleResizeStart,
    onResizeEnd: handleResizeEnd,
    onStartEdit:n=>{if(!mode)onStartEdit(n);},
    onChangeDraft,
    onCommitEdit,
    onCancelEdit,
    onViewSource:n=>{
      if (mode) return;
      if (n.excerpt) props.onViewOriginal(n.excerpt);
      else {
        setGroupId(null);
        setNodes(prev=>prev.map(item=>({...item,selected:item.id===n.instanceId})));
        selectedIdsRef.current=new Set([n.instanceId]);
        setDetails(true);setRelations(true);
      }
    },
    onOpenDocument:n=>{if(!mode||mode==='free')onOpenDocument(n);},
    onOpenExternal:url=>{if(!mode)onOpenExternal(url);}
  }), [mode,disabled,props.modalOpen,canPreviewDelivery,props.onViewOriginal,onPreview,onThumbnail,
    handleResizeStart, handleResizeEnd, onStartEdit, onChangeDraft, onCommitEdit, onCancelEdit, onOpenDocument, onOpenExternal]);

  const visibleNodes=nodes.filter(n=>!n.data.projection.stackId || expanded.has(n.data.projection.stackId));
  const visibleMap=new Map(visibleNodes.map(n=>[n.id,n]));
  const selected=[...selectedIdsRef.current].flatMap(id=>{const n=visibleMap.get(id);return n?.selected?[n.data.projection]:[];});
  const selectedImageCount=selected.filter(node=>node.kind==='image').length;
  const deliveryCard = selected.length===1 && selected[0].kind==='deliverable' &&
    selected[0].assets.some(ref=>ref.role==='entry') ? selected[0] : undefined;
  const deliveryTarget = deliveryCard && {projectId,objectId:deliveryCard.objectId,
    revisionId:deliveryCard.revisionId,instanceId:deliveryCard.instanceId};
  const compareState=validateCompareSelection(selected.length,selectedImageCount);
  const showCompare=selected.length>=2&&selectedImageCount>0;
  const triggerCompare=()=>{if(compareState.ok)props.onPreviewImages(selected);else props.onMessage(compareState.message);};
  const canStack = selected.length >= 2 && selected.every(node => node.kind === 'image');
  useEffect(()=>{if(!selected.length){setDetails(false);setRelations(false);}},[selected.length]);
  const spaceContextRef = useRef({ disabled, modalOpen: props.modalOpen, menu, quick, group, selected, onPreviewImages: props.onPreviewImages });
  spaceContextRef.current = { disabled, modalOpen: props.modalOpen, menu, quick, group, selected, onPreviewImages: props.onPreviewImages };
  useEffect(() => {
    if (disabled || props.modalOpen || menu || quick || group || selected.length !== 1 || selected[0].kind !== 'image') {
      spaceTapRef.current = null;
    }
  }, [disabled, props.modalOpen, menu, quick, group, selected]);
  useEffect(() => {
    const clear = () => { spaceTapRef.current = null; };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceTapRef.current) return;
      const tap = spaceTapRef.current;
      spaceTapRef.current = null;
      const ctx = spaceContextRef.current;
      if (tap.panned || ctx.disabled || ctx.modalOpen || ctx.menu || ctx.quick || ctx.group || document.querySelector('dialog[open]')) return;
      const focused = document.activeElement;
      if (!(focused instanceof HTMLElement) || !containerRef.current?.contains(focused)) return;
      if (isEditableTarget(focused) || focused.closest('[data-focus-panel],button,a,summary,[role="button"],[role="menuitem"]')) return;
      if (ctx.selected.length === 1 && ctx.selected[0].kind === 'image' && ctx.selected[0].instanceId === tap.instanceId) {
        ctx.onPreviewImages([ctx.selected[0]]);
      }
    };
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', clear);
    };
  }, []);
  const commit=(actions:WorkspaceAction[])=>{
    if (!actions.length) return Promise.resolve(false);
    const result = onCommand({type:'batch',actions});
    leave();
    return result;
  };
  function organize(list:CanvasNodeProjection[], flags:Partial<Pick<CanvasNodeProjection,'locked'|'hidden'|'sectionId'|'stackId'>>) {
    return commit(list.map(n=>({type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,...flags})));
  }
  function duplicate(copy:boolean) {
    if(!selected.length)return;
    const items=selected.map(n=>({revisionId:n.revisionId,geometry:n.geometry,fixed:!!n.fixedRevisionId}));
    if(items.length>MAX_BATCH_ACTIONS/2){props.onMessage(t("每次最多复制 {0} 项，本次 {1} 项", (MAX_BATCH_ACTIONS/2), (items.length)));return;}
    if(copy)void window.morpho.copyCanvas({projectId,items}).catch(e=>props.onMessage(String(e)));
    else void commit(copyPlacements(items,24,24,nextOrder(projection.nodes)));
  }
  function createGroup(kind:CanvasGroup['kind'],list:CanvasNodeProjection[],geometry:Geometry,wrapSelection=false) {
    const id=crypto.randomUUID(), field=kind==='section'?'sectionId':'stackId';
    const deliveryIds=new Set(groups.filter(g=>g.delivery).map(g=>g.id));
    if(kind==='section'){
      const stacks=new Set(list.flatMap(n=>n.stackId?[n.stackId]:[])), ids=new Set(list.map(n=>n.instanceId));
      list=projection.nodes.filter(n=>(ids.has(n.instanceId)||!!n.stackId&&stacks.has(n.stackId)) && (!n.sectionId||!deliveryIds.has(n.sectionId)));
      if(wrapSelection){
        if(!list.length){props.onMessage(t("普通分区不影响已选用的交付区成员"));return;}
        geometry=bounds(list);
      }
    } else if(list.some(n=>n.sectionId&&deliveryIds.has(n.sectionId)) && !list.every(n=>n.sectionId===list[0].sectionId)){
      props.onMessage(t("交付区成员不能与区外内容混成叠卡。"));
      return;
    }
    const actions:WorkspaceAction[]=[{type:'group',groupId:id,kind,title:kind==='section'?'普通分区':'图片叠卡',geometry}];
    const sectionId=list[0]?.sectionId??null;
    for(const n of list) actions.push({type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,[field]:id,
      ...(kind==='stack'?{sectionId}:{})});
    void commit(actions).then(ok=>{if(ok){setGroupId(id);setNodes(prev=>prev.map(n=>({...n,selected:false})));selectedIdsRef.current.clear();}});
  }
  function dissolve(g:CanvasGroup,remove:boolean){
    if (remove && !window.confirm(t("移出此容器及其全部成员？"))) return;
    const actions:WorkspaceAction[]=members(g,projection.nodes).map(n=>remove?{type:'remove',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion}:
      {type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,[g.kind==='section'?'sectionId':'stackId']:null});
    if(remove && g.kind==='section') for(const s of groups.filter(s=>s.kind==='stack' && members(g,projection.nodes).some(n=>n.stackId===s.id)))
      actions.push({type:'updateGroup',groupId:s.id,expectedRowVersion:s.rowVersion,removed:true});
    actions.push({type:'updateGroup',groupId:g.id,expectedRowVersion:g.rowVersion,removed:true});
    void commit(actions);
  }
  function arrange(){
    const movable=selected.filter(n=>!n.locked);
    if(movable.length!==selected.length)props.onMessage(t("锁定摆放保留原位"));
    if(!movable.length)return;
    const box=bounds(movable), geometries=layoutPlacementGeometries(movable.map(n=>n.geometry),{x:box.x+box.width/2,y:box.y+box.height/2},0);
    void commit(movable.map((n,i)=>({type:'layout',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,geometry:{...geometries[i],order:n.geometry.order}})));
  }
  function reorder(direction:'top'|'bottom'|'up'|'down'){
    const ids=new Set(selected.map(n=>n.instanceId));
    const sorted=[...projection.nodes];
    if(direction==='top'||direction==='bottom')sorted.sort((a,b)=>(Number(ids.has(a.instanceId))-Number(ids.has(b.instanceId)))*(direction==='top'?1:-1));
    else{
      if(direction==='up')sorted.reverse();
      for(let i=1;i<sorted.length;i++)if(ids.has(sorted[i].instanceId)&&!ids.has(sorted[i-1].instanceId))[sorted[i-1],sorted[i]]=[sorted[i],sorted[i-1]];
      if(direction==='up')sorted.reverse();
    }
    void commit(sorted.flatMap((n,order)=>order===n.geometry.order?[]:[{type:'organize',instanceId:n.instanceId,expectedRowVersion:n.instanceRowVersion,order}]));
  }
  const createTopicAt = useCallback(async (point: { x: number; y: number }) => {
    const objectId = crypto.randomUUID();
    const revisionId = crypto.randomUUID();
    const instanceId = crypto.randomUUID();
    const geometry = {
      x: Math.round(point.x - DEFAULT_TOPIC_SIZE.width / 2),
      y: Math.round(point.y - DEFAULT_TOPIC_SIZE.height / 2),
      width: DEFAULT_TOPIC_SIZE.width,
      height: DEFAULT_TOPIC_SIZE.height,
      order: nextOrder(projectionRef.current.nodes)
    };
    const save = onCommand({
      type: 'batch',
      actions: [
        { type: 'create', objectId, revisionId, kind: 'topic', origin:'manual', content: { version: 1, title: '主题卡', text: '' }, assets: [], inputs: [], files: [] },
        { type: 'place', instanceId, objectId, geometry }
      ]
    });
    leave();
    const ok = await save;
    if (ok) {
      onToolChange('select');
      onStartEdit({
        instanceId,
        objectId,
        kind: 'topic',
        objectRowVersion: 1,
        instanceRowVersion: 1,
        headRevisionId: revisionId,
        revisionId,
        fixedRevisionId: null,
        geometry,
        content: { version: 1, title: '主题卡', text: '' },
        assets: [],
        inputs: [],
        files: [],
        primaryAsset: null,
        primaryFile: null
      });
    }
  }, [onCommand, onToolChange, onStartEdit, leave]);

  const removeSelected = useCallback(async () => {
    const byId = new Map(visibleNodes.map(n=>[n.id,n.data.projection]));
    const actions: WorkspaceAction[] = [];
    for (const id of selectedIdsRef.current) {
      const proj = byId.get(id);
      if (proj) actions.push({ type: 'remove', instanceId: proj.instanceId, expectedRowVersion: proj.instanceRowVersion });
    }
    if (actions.length === 0) return;
    const save = onCommand({ type: 'batch', actions });
    leave();
    await save;
  }, [onCommand,visibleNodes,leave]);

  const fitAll = useCallback(async () => {
    const all=[...visibleNodes.map(n=>n.data.projection),...groups.map(g=>({geometry:g.geometry}))];
    if(all.length && groups.length)await rf.fitBounds(bounds(all),{padding:0.16,duration:150});
    else await rf.fitView({ padding: 0.16, duration: 150 });
    await persistViewportNow();
  }, [rf, persistViewportNow,visibleNodes,groups]);
  useEffect(() => {
    registerViewportBridge({
      remember, back, locate, locateSection, fit:fitAll,captureCanvas,
      captureSelection: () => ({ instances: [...selectedIdsRef.current], group: groupId, expanded: [...expanded] }),
      showStep:(target,immediate)=>{
        // Snap to the current transform first so a jump or free pan interrupts the previous flight.
        void rf.setViewport(rf.getViewport());
        const subject=target&&presentationSubject(projectionRef.current,target);
        if(!subject)return;
        const stack=subject.node?.stackId;
        if(stack)setExpanded(old=>new Set([...old,stack]));
        const duration=immediate||matchMedia('(prefers-reduced-motion: reduce)').matches?0:260;
        void rf.fitBounds(subject.geometry,{padding:.24,duration,interpolate:'linear',ease:progress=>progress*progress*(3-2*progress)});
      },
      selection: () => group ? projection.nodes.filter(n => !n.hidden && (n.sectionId===group.id || n.stackId===group.id)) : selected,
      workLocation: () => buildViewState(rf.getViewport()).workLocation,
      goToWork: ({ viewport, focusInstanceId },save=true) => {
        if(save)remember();
        setGroupId(null);
        const node = projectionRef.current.nodes.find(n => n.instanceId === focusInstanceId && !n.hidden);
        if (node?.stackId) setExpanded(old => new Set([...old,node.stackId!]));
        selectedIdsRef.current = new Set(node ? [node.instanceId] : []);
        setNodes(prev => prev.map(n => ({ ...n, selected: n.id === node?.instanceId })));
        void rf.setViewport(viewport).then(() => persistViewportNow());
      },
      selectImported:ids=>{
      if(projectionRef.current.nodes.some(n=>ids.includes(n.instanceId))){
        selectedIdsRef.current=new Set(ids);setNodes(prev=>prev.map(n=>({...n,selected:ids.includes(n.id)})));
      }else imported.current=ids;
    }, flush: () => persistViewportNow(), center: getViewportCenter,
    inView:point=>{
      const rect=containerRef.current?.getBoundingClientRect(), screen=rf.flowToScreenPosition(point);
      return !!rect && screen.x>=rect.left&&screen.x<=rect.right&&screen.y>=rect.top&&screen.y<=rect.bottom;
    } });
  });

  const focusSelection = useCallback(async () => {
    if (group) {
      await rf.fitBounds(group.geometry, { padding: 0.25, duration: 150 });
      await persistViewportNow();
      return;
    }
    const selected = [...selectedIdsRef.current].map(id => ({ id }));
    if (selected.length === 0) return;
    await rf.fitView({ nodes: selected, padding: 0.25, duration: 150 });
    await persistViewportNow();
  }, [rf, persistViewportNow, group]);

  const resetZoom100 = useCallback(async () => {
    const current = rf.getViewport();
    await rf.setViewport({ x: current.x, y: current.y, zoom: 1 }, { duration: 120 });
    await persistViewportNow({ x: current.x, y: current.y, zoom: 1 });
  }, [rf, persistViewportNow]);

  const selectAllVisible = useCallback(() => {
    setGroupId(null);
    setNodes(prev => {
      const next = prev.map(n => ({ ...n, selected: !n.data.projection.stackId || expanded.has(n.data.projection.stackId) }));
      selectedIdsRef.current = new Set(next.filter(n=>n.selected).map(n => n.id));
      return next;
    });
  }, [expanded]);

  function closeDetails() {
    setDetails(false);
    setRelations(false);
    containerRef.current?.focus({preventScroll:true});
  }
  function toggleDetails() {
    if (details) closeDetails();
    else if (selected.length) setDetails(true);
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const target=event.target;
    if (disabled || event.nativeEvent.isComposing || event.keyCode===229 || event.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (!(target instanceof HTMLElement) || !containerRef.current?.contains(target) || target.closest('.m-exploration-tray')) return;
    const focusPanel=target.closest('[data-focus-panel],.m-menu,.m-quick-image,details[open]');
    if (props.modalOpen && !(event.key==='Escape' && focusPanel)) return;
    if (event.key==='Escape' && event.repeat) { event.preventDefault();return; }
    const editable = isEditableTarget(target);
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const detailKey = key==='i' && !editable && !mod && !event.altKey && !event.shiftKey && !event.repeat;
    if(mode) {
      if(mode==='free'&&event.code==='Space'&&!event.repeat&&!target.closest('button,a,input,textarea')&&
        !event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey) {
        if(selected.length>1&&selected.every(n=>n.kind==='image')) {
          event.preventDefault();triggerCompare();
        } else if(selected.length===1&&selected[0].kind==='image') spaceTapRef.current={instanceId:selected[0].instanceId,panned:false};
      }
      return;
    }
    if (menu || quick) {
      if (event.key==='Escape') {
        event.preventDefault();
        if (menu) setMenu(null);
        else if (!setQuick(null)) return;
        containerRef.current.focus({preventScroll:true});
      } else if (!editable && matchesShortcut(event.nativeEvent,'back',props.shortcuts)) event.preventDefault();
      return;
      }
    if (target.closest('[data-focus-panel]')) {
      if (event.key==='Escape' || detailKey) { event.preventDefault(); closeDetails(); }
      return;
    }
    const popup = target.closest<HTMLDetailsElement>('details[open]');
    if (popup) {
      if (event.key==='Escape') {
        event.preventDefault();
        popup.open=false;
        popup.querySelector('summary')?.focus();
      }
      return;
    }
      if (editable) {
        if (event.key === 'Escape' && editingRef.current && !editingRef.current.saving) {
          event.preventDefault();
          onCancelEdit(editingRef.current.instanceId);
        }
        return;
      }
      if (event.code === 'Space') {
        if (!event.repeat && !mod && !event.altKey && !event.shiftKey
          && !target.closest('button,a,summary,[role="button"],[role="menuitem"]')
          && !group && selected.length === 1 && selected[0].kind === 'image') {
          spaceTapRef.current = { instanceId: selected[0].instanceId, panned: false };
        } else if (!event.repeat) {
          spaceTapRef.current = null;
        }
        return;
      }
      spaceTapRef.current = null;
      if(mod && (key==='c'||key==='d')){event.preventDefault();duplicate(key==='c');return;}
      if(mod && key==='h'){event.preventDefault();void organize(selected,{hidden:true});return;}
      if (mod && event.shiftKey && key === 'g') {
        if (group?.kind === 'stack') { event.preventDefault(); dissolve(group, false); }
        else if (!group && canStack) { event.preventDefault(); createGroup('stack', selected, bounds(selected)); }
        return;
      }
      if(detailKey){if(selected.length){event.preventDefault();toggleDetails();}return;}
      if (event.key==='Delete' || event.key==='Backspace') {
        if (mod || event.altKey || event.repeat || target.closest('button,a,summary,[role="button"],[role="menuitem"]')) return;
        if (group || selected.length) {
          event.preventDefault();
          if (group) dissolve(group,event.key==='Delete' && event.shiftKey);
          else void removeSelected();
        }
        return;
      }
      if (mod && key === 'z' && !event.shiftKey) {
        event.preventDefault();
        void onCommand({ type: 'undo' });
      } else if ((mod && key === 'z' && event.shiftKey) || (mod && key === 'y')) {
        event.preventDefault();
        void onCommand({ type: 'redo' });
      } else if (mod && key === 'v') {
        event.preventDefault();
        void onPasteClipboard(getViewportCenter());
      } else if (mod && key === 'a') {
        event.preventDefault();
        selectAllVisible();
      } else if (matchesShortcut(event.nativeEvent, 'resetZoom', props.shortcuts)) {
        event.preventDefault();
        void resetZoom100();
      } else if (matchesShortcut(event.nativeEvent, 'fit', props.shortcuts)) {
        event.preventDefault();
        void fitAll();
      } else if (matchesShortcut(event.nativeEvent, 'selection', props.shortcuts)) {
        event.preventDefault();
        void focusSelection();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (editingRef.current) {
          if (!editingRef.current.saving) onCancelEdit(editingRef.current.instanceId);
        } else if (details && selected.length) {
          closeDetails();
        } else if (tray) {
          props.explorationActions.close();
        } else if (toolRef.current !== 'select') {
          onToolChange('select');
        } else if (group) {
          setGroupId(null);
        } else if (selectedIdsRef.current.size > 0) {
          setNodes(prev => prev.map(n => (n.selected ? { ...n, selected: false } : n)));
          selectedIdsRef.current = new Set();
        }
      } else {
        const next = (['select', 'hand', 'section', 'topic'] as const)
          .find(action => matchesShortcut(event.nativeEvent, action, props.shortcuts));
        if (next) { event.preventDefault(); onToolChange(next); }
      }
  };

  const handleDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (disabled || mode) return;
    const anchor = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const point = { x: Math.round(anchor.x), y: Math.round(anchor.y) };
    const exploration=readExplorationDrag(event.dataTransfer);
    if (exploration) {
      props.onDropExploration(exploration.batchId,exploration.ids,point);
      return;
    }
    if (event.dataTransfer.files.length > 0) {
      leave();
      void onDropExternalFiles(Array.from(event.dataTransfer.files), point);
      return;
    }
    const fileIds=event.dataTransfer.getData('application/x-morpho-file'), folder=event.dataTransfer.types.includes('application/x-morpho-folder');
    if (fileIds || folder) {
      leave();
      void onDropResourceFile(fileIds?fileIds.split(','):[],point,folder);
      return;
    }
    const objectIds = event.dataTransfer.getData('application/x-morpho-object');
    if (objectIds) {
      leave();
      void onDropResourceObject(objectIds.split(','), point);
    }
  }, [disabled, mode, rf, onDropExternalFiles, onDropResourceFile, onDropResourceObject, props.onDropExploration, leave]);

  const occupied = visibleNodes.map(n=>n.data.projection.geometry);
  for(const stack of groups.filter(g=>g.kind==='stack'&&!expanded.has(g.id))){
    const list=members(stack,projection.nodes).filter(n=>!n.hidden),cover=list.find(n=>n.instanceId===stack.coverId)??list[0];
    if(cover)occupied.push({...cover.geometry,x:stack.geometry.x,y:stack.geometry.y,height:cover.geometry.height+32});
  }
  return (
    <div
      tabIndex={-1} ref={containerRef} onKeyDown={onKeyDown}
      onClickCapture={event=>{
        if(mode!=='compose')return;
        const card=(event.target as HTMLElement).closest<HTMLElement>('[data-instance-id]');
        if(!card?.dataset.instanceId)return;
        event.preventDefault();event.stopPropagation();
        presentation?.pick({kind:'instance',id:card.dataset.instanceId});
      }}
      onDoubleClickCapture={event=>{
        if(mode==='compose'||mode==='play'){event.preventDefault();event.stopPropagation();}
      }}
      onPointerMoveCapture={event => {
        if (spaceTapRef.current && event.buttons !== 0) spaceTapRef.current.panned = true;
        const start = rightStart.current;
        if (start && event.buttons & 2 && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 3) start.dragged = true;
      }}
      onContextMenuCapture={event => {
        if (event.button !== 2 || !rightStart.current?.dragged) return;
        rightStart.current = null;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDownCapture={e=>{
        if (spaceTapRef.current) spaceTapRef.current.panned = true;
        const target=e.target as HTMLElement;
        rightStart.current = e.button === 2 && props.navigation.rightDrag && !!target.closest('.react-flow')
          ? { x: e.clientX, y: e.clientY, dragged: false } : null;
        if(target.closest('.react-flow__pane,.react-flow__node')&&!target.closest('input,textarea,button,[contenteditable]'))containerRef.current?.focus({preventScroll:true});
        if(!target.closest('.m-menu'))setMenu(null);
        if(disabled||mode||(tool!=='section'&&tool!=='delivery')||panKeyPressed||!target.closest('.react-flow')||target.closest('.m-exploration-tray,.m-exploration-anchor')||e.button!==0)return;
        e.preventDefault();e.stopPropagation();
        const host=e.currentTarget, start=rf.screenToFlowPosition({x:e.clientX,y:e.clientY});
        host.focus({preventScroll:true});
        host.setPointerCapture(e.pointerId);
        const rect=(p:PointerEvent)=>{const end=rf.screenToFlowPosition({x:p.clientX,y:p.clientY});return {x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),width:Math.abs(start.x-end.x),height:Math.abs(start.y-end.y),order:groups.length};};
        host.onpointermove=p=>setDragRect(rect(p));
        const clear=()=>{host.onpointermove=null;host.onpointerup=null;host.onpointercancel=null;setDragRect(null);onToolChange('select');};
        host.onpointercancel=clear;
        host.onpointerup=p=>{
          clear();
          const r=rect(p);if(r.width<16||r.height<16)return;
          if(tool==='delivery'){leave();void props.onJoinDelivery([{target:{geometry:r},items:[]}]);return;}
          const deliveryIds=new Set(groups.filter(g=>g.delivery).map(g=>g.id));
          const stackGeometry=new Map(groups.filter(g=>g.kind==='stack').map(g=>[g.id,g.geometry]));
          const inside=projection.nodes.filter(n=>{
            if(n.sectionId&&deliveryIds.has(n.sectionId))return false;
            const box=(n.stackId&&stackGeometry.get(n.stackId))||n.geometry;
            const cx=box.x+box.width/2, cy=box.y+box.height/2;
            return cx>=r.x&&cx<=r.x+r.width&&cy>=r.y&&cy<=r.y+r.height;
          });
          createGroup('section',inside,r);
        };
      }}
      className={`m-canvas-host${dragActive ? ' is-drop-target' : ''}${tool === 'topic' ? ' is-topic-mode' : ''}${mode?' m-canvas-presentation m-canvas-'+mode:''}`}
      data-testid="canvas-host"
      onDragOver={(e) => { e.preventDefault(); if(mode)return; e.dataTransfer.dropEffect = 'copy'; if (!dragActive) setDragActive(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false); }}
      onDrop={handleDrop}
    >
      <CanvasNodeActionsContext.Provider value={nodeActions}>
        <ReactFlow<MorphoFlowNode>
          elevateNodesOnSelect={false}
          nodes={mode ? visibleNodes.map(node=>({...node,draggable:false,selected:mode==='free'&&node.selected})) : visibleNodes}
          edges={[]}
          nodeTypes={nodeTypes}
          defaultViewport={initialViewport}
          onNodesChange={onNodesChange}
          onNodeDragStart={(...args)=>{leave();onNodeDragStart(...args);}}
          onNodeClick={()=>{if(!mode)setGroupId(null);}}
          onNodeContextMenu={(e,n)=>{e.preventDefault();if(mode)return;setGroupId(null);if(!selectedIdsRef.current.has(n.id)){selectedIdsRef.current=new Set([n.id]);setNodes(prev=>prev.map(i=>({...i,selected:i.id===n.id})));}setMenu({x:e.clientX,y:e.clientY,blank:false});}}
          onPaneContextMenu={e=>{e.preventDefault();if(!mode)setMenu({x:e.clientX,y:e.clientY,blank:true});}}

          onNodeDrag={(event,node,dragged)=>{
            const ids=new Set(dragged.map(n=>n.id)), tolerance=6/rf.getZoom(), guide:{x?:number;y?:number}={};
            const delta={x:0,y:0};
            if(!('ctrlKey' in event && event.ctrlKey)){
              for(const axis of ['x','y'] as const){
                const size=axis==='x'?'width':'height', start=node.position[axis], length=node.data.projection.geometry[size];
                let best=tolerance;
                const targets=visibleNodes.filter(n=>!ids.has(n.id)).map(n=>n.data.projection.geometry);
                for(const other of targets)for(const offset of [0,length/2,length])for(const line of [other[axis],other[axis]+other[size]/2,other[axis]+other[size]]){
                  const diff=line-start-offset;if(Math.abs(diff)<best){best=Math.abs(diff);delta[axis]=diff;guide[axis]=line;}
                }
                const cross=axis==='x'?'y':'x',extent=cross==='x'?'width':'height';
                const aligned=targets.filter(g=>g[cross]<node.position[cross]+node.data.projection.geometry[extent] && g[cross]+g[extent]>node.position[cross]);
                const left=aligned.reduce((edge,g)=>g[axis]+g[size]<=start?Math.max(edge,g[axis]+g[size]):edge,-Infinity);
                const right=aligned.reduce((edge,g)=>g[axis]>=start+length?Math.min(edge,g[axis]):edge,Infinity);
                const center=(left+right-length)/2,offset=center-start;
                if(Math.abs(offset)<best){delta[axis]=offset;guide[axis]=center+length/2;}
              }
            }
            snapDelta.current=delta;setGuides(guide);
          }}
          onNodeDragStop={onNodeDragStop}
          onNodeDoubleClick={(_event, node) => {
            if(mode){if(mode==='free'&&!props.modalOpen&&node.data.projection.kind==='image')props.onPreviewImages([node.data.projection]);return;}
            if (!disabled && !props.modalOpen && node.data.projection.kind === 'image') {
              if (!setQuick(null)) return;
              setMenu(null); props.onEditImage(node.data.projection);
            }
          }}
          onMoveStart={()=>{if(spaceTapRef.current)spaceTapRef.current.panned=true;}}
          onMove={(_event, vp) => {if(spaceTapRef.current)spaceTapRef.current.panned=true;setZoomPercent(Math.round(vp.zoom * 100));}}
          onMoveEnd={(_event, vp) => {if(!disabled)scheduleViewportSave(vp);}}
          onPaneClick={(event) => {
            if(mode || disabled || panKeyPressed || event.button!==0)return;
            setGroupId(null);
            if (tool === 'topic' && !disabled) {
              const point = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY });
              void createTopicAt(point);
            } else leave();
          }}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={['Shift', 'Control', 'Meta']}
          nodesDraggable={!mode}
          elementsSelectable={!mode||mode==='free'}
          nodesFocusable={!mode||mode!=='play'}
          selectionOnDrag={!mode && tool === 'select'}
          selectionMode={props.navigation.selection === 'partial' ? SelectionMode.Partial : SelectionMode.Full}
          panOnDrag={mode==='play'?false:mode==='free'||tool==='hand' ? (props.navigation.rightDrag ? [0, 1, 2] : [0, 1]) : (props.navigation.rightDrag ? [1, 2] : [1])}
          panActivationKeyCode={mode==='play'?null:panActivationKey}
          panOnScroll={mode!=='play'&&props.navigation.wheel === 'pan'}
          zoomOnScroll={mode!=='play'&&props.navigation.wheel === 'zoom'}
          zoomOnPinch={mode!=='play'}
          zoomActivationKeyCode={mode==='play'?null:'Control'}
          zoomOnDoubleClick={false}
          minZoom={0.1}
          maxZoom={4}
          onlyRenderVisibleElements
          proOptions={{ hideAttribution: true }}
        >
          <ViewportPortal>
            {!mode&&[...anchors].map(([key,b])=>{
              const position=explorationAnchorGeometry(projection,b.anchor);
              if (!position) return null;
              return <button key={key} className="m-exploration-anchor nodrag nopan" aria-label={t("展开来源探索")}
                title={b.title} style={{left:position.x+position.width+7,top:position.y+5}}
                onClick={e=>{e.stopPropagation(); props.explorationActions.open(b.id,'float');}}>◇</button>;
            })}
            {!mode&&tray?.mode==='inline' && batch && trayGeometry && <ExplorationTray key={batch.id} state={tray} batch={batch}
              siblings={siblings} projection={projection} projectId={projectId} settings={props.imageSettings} cards={props.imageCards}
              actions={props.explorationActions} geometry={trayGeometry} dropPoint={getViewportCenter()} frame={containerRef.current} nonce={mediaNonce}/>}
            {guides.x!==undefined&&<div className="m-guide" style={{left:guides.x,top:-50000,height:100000,width:1}}/>}
            {guides.y!==undefined&&<div className="m-guide" style={{top:guides.y,left:-50000,width:100000,height:1}}/>}
            {!mode&&details&&relations&&selected.length===1&&<svg width={1} height={1} style={{position:'absolute',overflow:'visible',pointerEvents:'none'}}>
              {visibleNodes.filter(n=>selected[0].inputs.some(i=>i.revisionId===n.data.projection.revisionId)||n.data.projection.inputs.some(i=>i.revisionId===selected[0].revisionId)).map(n=><line key={n.id}
                x1={selected[0].geometry.x+selected[0].geometry.width/2} y1={selected[0].geometry.y+selected[0].geometry.height/2}
                x2={n.position.x+n.data.projection.geometry.width/2} y2={n.position.y+n.data.projection.geometry.height/2} stroke="light-dark(#687c70, var(--dark-accent))" strokeDasharray="6 4"/>)}</svg>}
            {groups.map(g=><GroupFrame key={g.id} group={g} groups={groups} nodes={projection.nodes} projectId={projectId} mediaNonce={mediaNonce}
            selected={g.id===groupId} expanded={expanded.has(g.id)} toggle={()=>setExpanded(old=>{const next=new Set(old);if(next.has(g.id))next.delete(g.id);else next.add(g.id);return next;})}
            select={focus=>{
              setGroupId(g.id);setNodes(prev=>prev.map(n=>({...n,selected:false})));selectedIdsRef.current.clear();
              if (focus) containerRef.current?.focus({preventScroll:true});
            }}
            commit={a=>void commit(a)} dissolve={remove=>dissolve(g,remove)}
            askDisabled={!props.canAskAi} ask={list=>g.delivery?props.onAskSection(g,list):onAskAi(list.map(toExplicitAiRef))}
            exportSection={()=>props.onExportSection(g,members(g,projection.nodes))}
            dropStack={next=>{
              const list=members(g,projection.nodes), current=list[0]?.sectionId;
              const target=deliveryAt(projection,next,current);
              if(!target||target.id===current)return false;
              void props.onJoinDelivery([{target:{id:target.id,rowVersion:target.rowVersion},items:list.map(deliveryIdentity)}]);
              return true;
            }}
            presentation={presentation&&{mode:presentation.mode,pick:()=>presentation.pick({id:g.id,kind:'section'}),
              number:mode==='compose'?(presentation.steps.findIndex(step=>step.target.kind==='section'&&step.target.id===g.id)+1)||undefined:undefined}}/>)}
            {mode==='compose'&&presentation?.steps.map((step,index)=>{
              const item=step.target.kind==='instance'&&visibleMap.get(step.target.id)?.data.projection;
              return item ? <span key={step.id} className="m-step-number m-canvas-step-number"
                style={{left:item.geometry.x+5,top:item.geometry.y+5}}>{index+1}</span> : null;
            })}
            {dragRect&&<div className="m-group" style={{left:dragRect.x,top:dragRect.y,width:dragRect.width,height:dragRect.height}}/>}
          </ViewportPortal>
          <ViewportPortal>{!mode&&props.imageCards.filter(c=>c.status==='approved'&&autoPlaceImage(c.plan)).flatMap(c=>c.slots.map(s=>{
            const latest=s.attempts.at(-1);
            if(s.cancelled||latest?.saved)return null;
            const geometry = resultGeometry(c.plan, s.position, projection, occupied);
            occupied.push(geometry);
            const {x,y,width,height}=geometry;
            return <div key={s.id} className="m-image-placeholder nodrag nopan" style={{left:x,top:y,width,height}}>
              <small>{c.plan.prompt.slice(0,72)}</small><SlotActions projectId={projectId} card={c} slot={s} getWorkPoint={getViewportCenter}/></div>;
          }))}</ViewportPortal>
          <Background gap={24} size={1} />
        </ReactFlow>
      </CanvasNodeActionsContext.Provider>
      {!mode&&tray?.mode==='float' && batch && trayGeometry && <ExplorationTray key={batch.id} state={tray} batch={batch}
        siblings={siblings} projection={projection} projectId={projectId} settings={props.imageSettings} cards={props.imageCards}
        actions={props.explorationActions} geometry={trayGeometry} dropPoint={getViewportCenter()} frame={containerRef.current} nonce={mediaNonce}/>}

      {!mode&&props.showEmptyHint && projection.nodes.length === 0 && (
        <div className="m-canvas-empty" data-testid="canvas-empty">
          {t("拖入或粘贴资料，也可以新建主题卡。")}
        </div>
      )}

      {editing && editing.originalText.length>480 && (()=>{const n=projection.nodes.find(n=>n.instanceId===editing.instanceId);return n&&
        <dialog ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={e=>{e.preventDefault();if(!editing.saving)onCancelEdit(n.instanceId);}} className="m-full-topic">
          <input aria-label={t("主题卡标题")} value={editing.title} onChange={e=>onChangeDraft(n.instanceId,{title:e.target.value,text:editing.text})}/>
          <textarea autoFocus aria-label={t("主题卡全文")} value={editing.text} onChange={e=>onChangeDraft(n.instanceId,{title:editing.title,text:e.target.value})}/>
          <button disabled={editing.saving} onClick={()=>onCommitEdit(n)}>{t("保存修改")}</button><button disabled={editing.saving} onClick={()=>onCancelEdit(n.instanceId)}>{t("取消")}</button></dialog>;})()}
      {!mode&&details&&selected.length>0&&<ObjectDetails key={selected.map(n=>n.instanceId).join(',')} projectId={projectId} selected={selected} nodes={projection.nodes}
        relations={relations} setRelations={setRelations} commit={commit} locate={locate} close={closeDetails}
        message={props.onMessage} onReadDocument={props.onReadDocument} onViewOriginal={props.onViewOriginal}
        onEditImage={(target,reset)=>{const node=projection.nodes.find(n=>n.instanceId===target.instanceId);if(node)props.onEditImage(node,reset);}}
        onEvolution={props.onEvolution}
        onLocatePresentation={props.onLocatePresentation} onLocateSection={locateSection} mediaNonce={mediaNonce}
        sourceHead={projection.contents.find(item=>item.objectId===selected[0].deliverySource?.objectId)?.headRevisionId}
        onToggleAttribute={props.onToggleAttribute} pendingAttributes={props.pendingAttributes} onExport={props.onExport}
        onAskHtml={props.onAskHtml} onEditHtml={props.onEditHtml}/>}
      {!mode&&menu&&<div className="m-menu" role="menu" style={{left:Math.min(menu.x,innerWidth-215),top:Math.max(4,Math.min(menu.y,innerHeight-425))}} onClick={()=>{setMenu(null);containerRef.current?.focus();}}>
        {menu.blank?<><button onClick={()=>void onPasteClipboard(rf.screenToFlowPosition(menu))}>{t("粘贴")}</button><button onClick={()=>void onImportFiles(rf.screenToFlowPosition(menu))}>{t("导入资料")}</button>
          <button onClick={()=>void createTopicAt(rf.screenToFlowPosition(menu))}>{t("新建主题卡")}</button><button onClick={()=>onToolChange('section')}>{t("绘制分区")}</button>
          <button onClick={()=>void fitAll()}>{t("适应全画布")}</button><button onClick={selectAllVisible}>{t("全选")}</button></>:<>
          <button onClick={()=>onAskAi(selected.map(toExplicitAiRef))}>{t("问 AI")}</button>
          {selected.length>0&&<button onClick={()=>props.onExport(selected.map(({instanceId,objectId,revisionId})=>
            ({kind:'object',instanceId,objectId,revisionId})),selected.some(n=>n.kind==='deliverable'))}>{t("导出所选")}</button>}
          {selected.length>0&&<button onClick={()=>props.onChooseDelivery(selected)}>{t("加入交付区")}</button>}
          {showCompare&&<button disabled={!compareState.ok && compareState.kind==='mixed'} title={compareState.ok?undefined:compareState.message} onClick={triggerCompare}>{t("对比")}</button>}
          {selected.length===1&&selected[0].kind==='image'&&<button onClick={()=>setQuick({...menu,instanceId:selected[0].instanceId,revisionId:selected[0].revisionId})}>{t("快速生图")}</button>}
          {selected.length===1&&selected[0].kind==='image'&&<>
            <button onClick={()=>props.onEditImage(selected[0])}>{t("编辑图像")}</button>
            <button onClick={()=>props.onPreviewImages([selected[0]])}>{t("预览 (Space)")}</button>
            <button disabled={props.pendingAttributes.has(selected[0].objectId)} onClick={()=>void props.onToggleAttribute(selected[0].objectId,'starred',!selected[0].attributes?.starred)}>{selected[0].attributes?.starred?t("取消星标"):t("星标")}</button>
            <button disabled={props.pendingAttributes.has(selected[0].objectId)} onClick={()=>void props.onToggleAttribute(selected[0].objectId,'benchmark',!selected[0].attributes?.benchmark)}>{selected[0].attributes?.benchmark?t("取消视觉基准"):t("设为视觉基准")}</button>
          </>}
          {selected.length===1&&selected[0].kind==='topic'&&!selected[0].fixedRevisionId&&<button onClick={()=>onStartEdit(selected[0])}>{t("编辑主题卡")}</button>}
          {selected.length===1&&selected[0].kind==='document'&&<button onClick={()=>onOpenDocument(selected[0])}>{t("阅读文档")}</button>}
          {selected.length===1&&selected[0].excerpt&&<button onClick={()=>props.onViewOriginal(selected[0].excerpt!)}>{t("查看原文")}</button>}
          {selected.length===1&&selected[0].kind==='link'&&<button onClick={()=>onOpenExternal(selected[0].content.url!)}>{t("打开链接")}</button>}
          {deliveryCard && deliveryTarget && <>
            <button onClick={()=>void onPreview(deliveryCard)}>{t("安全预览")}</button>
            <button onClick={()=>void window.morpho.selectionAction({...deliveryTarget,action:'browser'}).catch(e=>props.onMessage(String(e)))}>
              {t("浏览器打开")}
            </button>
            {!deliveryCard.fixedRevisionId && deliveryCard.content.htmlDelivery && <button onClick={()=>props.onEditHtml(deliveryTarget)}>{t("修改文字")}</button>}
          </>}
          {selected.length===1&&(selected[0].primaryAsset||selected[0].primaryFile)&&(['folder','open'] as const)
            .filter(action=>action==='folder'||selected[0].kind!=='deliverable')
            .map(action=><button key={action} onClick={()=>void window.morpho.selectionAction({action,projectId,objectId:selected[0].objectId,revisionId:selected[0].revisionId,instanceId:selected[0].instanceId}).catch(e=>props.onMessage(String(e)))}>{action==='folder'?t("所在目录"):selected[0].primaryAsset?.ownership==='snapshot'||selected[0].fixedRevisionId?t("打开所用版本"):t("打开原文件")}</button>)}
          <button onClick={()=>duplicate(true)}>{t("复制到剪贴板")}</button><button onClick={()=>duplicate(false)}>{t("创建独立副本")}</button>
          <button onClick={()=>createGroup('section',selected,bounds(selected),true)}>{t("包入分区")}</button>
          {canStack&&<button onClick={()=>createGroup('stack',selected,bounds(selected))}>{t("收成叠卡")}</button>}
          {selected.length>=3&&<button onClick={arrange}>{t("整理选区")}</button>}
          <button onClick={()=>void organize(selected,{locked:!selected.every(n=>n.locked)})}>{selected.every(n=>n.locked)?t("解锁"):t("锁定")}</button>
          {(['top','up','down','bottom'] as const).map((d,i)=><button key={d} onClick={()=>reorder(d)}>{t(['置于顶层','上移一层','下移一层','置底'][i])}</button>)}
          <button onClick={()=>setDetails(true)}>{t("对象详情")}</button><button onClick={()=>void organize(selected,{hidden:true})}>{t("隐藏")}</button><button onClick={()=>void removeSelected()}>{t("移出画布")}</button>
        </>}
      </div>}
      {!mode&&quick&&<div className="m-quick-image" style={{left:Math.max(8,Math.min(quick.x,window.innerWidth-310)),top:Math.max(8,Math.min(quick.y,window.innerHeight-270))}}>
        <QuickImage key={quick.revisionId+':'+quick.instanceId} draft={props.quickDraft} remember={props.rememberQuick} projectId={projectId} instanceId={quick.instanceId} revisionId={quick.revisionId}
          sourceTitle={projection.nodes.find(node => node.instanceId === quick.instanceId)?.content.title}
          deliverySections={groups.filter(g=>g.delivery)}
          settings={props.imageSettings} getWorkPoint={getViewportCenter} close={()=>showQuick(null)}/></div>}
      {mode==='free'&&compareState.ok&&<div className="m-selection-bar"><button onClick={triggerCompare}>{t("对比图片")}</button></div>}
      {!mode&&selected.length > 0 && (
        <div className="m-selection-bar" role="toolbar" aria-label={t("选中操作")} data-testid="selection-bar">
          <button onClick={e=>setMenu({x:e.clientX,y:e.clientY,blank:false})}>{t("更多")}</button><button onClick={toggleDetails}>{t("详情")}</button>
          {showCompare&&<button type="button" className="m-btn-sm" disabled={!compareState.ok && compareState.kind==='mixed'} title={compareState.ok?undefined:compareState.message} onClick={triggerCompare}>{t("对比")}</button>}
          {selected.length>1&&<button onClick={()=>props.onChooseDelivery(selected)}>{t("加入交付区")}</button>}
          {canStack&&<button onClick={()=>createGroup('stack',selected,bounds(selected))}>{t("收成叠卡")}</button>}
          {selected.length>=3&&<button onClick={arrange}>{t("整理选区")}</button>}
          <span className="m-meta">{t("已选")}{' '} {selected.length} {' '}{t("项")}</span>
          <button
            type="button"
            className="m-btn-sm m-btn-primary"
            title={t("拖到 AI 输入区")}
            draggable
            onDragStart={event => {
              event.dataTransfer.effectAllowed = 'copy';
              dragRefs(event.dataTransfer,projectId,selected.map(toExplicitAiRef));
            }}
            onClick={() => onAskAi(selected.map(toExplicitAiRef))}
          >
            {t("问 AI")}
          </button>
          {selected.length===1&&selected[0].kind==='image'&&<button disabled={disabled} onClick={()=>{
            const n=selected[0],point=rf.flowToScreenPosition({x:n.geometry.x+n.geometry.width,y:n.geometry.y});setQuick({...point,instanceId:n.instanceId,revisionId:n.revisionId});}}>{t("生图")}</button>}
          {selected.length===1&&selected[0].kind==='image'&&<button disabled={disabled}
            onClick={()=>{if(setQuick(null))props.onEditImage(selected[0]);}}>{t("编辑")}</button>}
          {selected.length===1&&selected[0].kind==='image'&&<button type="button" className={`m-btn-sm${selected[0].attributes?.benchmark?' is-active':''}`}
            aria-pressed={!!selected[0].attributes?.benchmark} disabled={disabled||props.pendingAttributes.has(selected[0].objectId)}
            onClick={()=>void props.onToggleAttribute(selected[0].objectId,'benchmark',!selected[0].attributes?.benchmark)}>{t("基准")}</button>}
          {selected.length === 1 && selected[0].kind === 'topic' && selected[0].fixedRevisionId === null && (
            <button type="button" className="m-btn-sm" onClick={() => onStartEdit(selected[0])}>{t("编辑")}</button>
          )}
          {selected.length === 1 && selected[0].kind === 'document' && (
            <button type="button" className="m-btn-sm" onClick={() => onOpenDocument(selected[0])}>{t("查看")}</button>
          )}
          {deliveryCard && <button onClick={()=>void onPreview(deliveryCard)}>{t("安全预览")}</button>}
          {selected.length===1&&selected[0].excerpt&&<button onClick={()=>props.onViewOriginal(selected[0].excerpt!)}>{t("查看原文")}</button>}
          {selected.length === 1 && selected[0].kind === 'link' && selected[0].content.url && (
            <button type="button" className="m-btn-sm" onClick={() => onOpenExternal(selected[0].content.url!)}>{t("打开链接")}</button>
          )}
          <button type="button" className="m-btn-sm" disabled={disabled} onClick={() => void removeSelected()}>{t("移出画布")}</button>
        </div>
      )}

      {!mode&&<div className="m-canvas-toolbar" role="toolbar" aria-label={t("画布工具")} data-testid="canvas-toolbar">
        <button type="button" className={tool === 'select' ? 'is-active' : ''} aria-pressed={tool === 'select'} onClick={() => onToolChange('select')}>{t("选择 (")}{props.shortcuts.select ?? shortcutDefaults.select.key})</button>
        <button type="button" className={tool === 'hand' ? 'is-active' : ''} aria-pressed={tool === 'hand'} onClick={() => onToolChange('hand')}>{t("抓手 (")}{props.shortcuts.hand ?? shortcutDefaults.hand.key})</button>
        <button
          type="button"
          className={tool === 'topic' ? 'is-active' : ''}
          aria-pressed={tool === 'topic'}
          disabled={disabled}
          onClick={() => onToolChange(tool === 'topic' ? 'select' : 'topic')}
        >
          {t("主题卡 (")}{props.shortcuts.topic ?? shortcutDefaults.topic.key})
        </button>
        <button aria-pressed={tool==='section'} onClick={()=>onToolChange('section')}>{t("分区 (")}{props.shortcuts.section ?? shortcutDefaults.section.key})</button>
        <details className="m-group-menu"><summary aria-label={t("分区类型")}>▾</summary>
          <div><button onClick={event=>{event.currentTarget.closest('details')?.removeAttribute('open');onToolChange('section');}}>{t("普通分区")}</button>
            <button onClick={event=>{event.currentTarget.closest('details')?.removeAttribute('open');onToolChange('delivery');}}>{t("交付区")}</button></div>
        </details>
        <button type="button" disabled={disabled} onClick={e=>setQuick({x:e.clientX,y:e.clientY-200})}>{t("文字生图")}</button>
        <button type="button" disabled={disabled} onClick={() => void createTopicAt(getViewportCenter())}>{t("新建主题卡")}</button>
        <span className="m-sep" />
        <button type="button" disabled={disabled} onClick={() => void onImportFiles(getViewportCenter())}>{t("导入")}</button>
        <span className="m-sep" />
        <button type="button" disabled={disabled || !projection.canUndo} onClick={() => void onCommand({ type: 'undo' })}>{t("撤销")}</button>
        <button type="button" disabled={disabled || !projection.canRedo} onClick={() => void onCommand({ type: 'redo' })}>{t("重做")}</button>
        <span className="m-sep" />
        <span className="m-zoom-readout" data-testid="zoom-readout">{zoomPercent}%</span>
        <button type="button" onClick={() => void fitAll()}>{t("适应全画布")}</button>
        <button type="button" disabled={!group && selected.length === 0} onClick={() => void focusSelection()}>{t("聚焦选区")}</button>
        <button type="button" onClick={() => void resetZoom100()}>100%</button>
      </div>}
    </div>
  );
}
