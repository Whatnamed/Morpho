import { resultGeometry,type ImageCard } from '../../../shared/images';
import { canvasWorkPoint } from '../../../shared/canvas-placement';
import { QuickImage,SlotActions } from '../image-generation';
import type { ModelSettings } from '../../../shared/model-config';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,ViewportPortal,
  ReactFlow,
  SelectionMode,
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

export type CanvasTool = 'select' | 'hand' | 'topic';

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
  imageSettings:ModelSettings|null;
  imageCards:ImageCard[];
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
  onDropResourceFile: (fileId: string, anchor: { x: number; y: number }) => Promise<void>;
  onDropResourceObject: (objectId: string, anchor: { x: number; y: number }) => Promise<void>;
  onPasteClipboard: (anchor: { x: number; y: number }) => Promise<void>;
  onAskAi: (refs: ExplicitAiRef[]) => void;
  onOpenDocument: (projection: CanvasNodeProjection) => void;
  onOpenExternal: (url: string) => void;
  onSaveViewState: (viewState: CanvasViewState) => Promise<void>;
  registerViewportBridge: (bridge: { locate:(id:string)=>void; flush: () => Promise<void>; center: () => { x: number; y: number } }) => void;
}

function toFlowNodes(
  projectId: string,
  projection: CanvasProjection,
  editing: EditingTopic | null,
  mediaNonce: number,
  selectedIds: Set<string>,
  readingIds: Set<string> = new Set()
): MorphoFlowNode[] {
  return projection.nodes.map(item => ({
    id: item.instanceId,
    type: item.kind,
    position: { x: item.geometry.x, y: item.geometry.y },
    width: item.geometry.width,
    height: item.geometry.height,
    style: { width: item.geometry.width, height: item.geometry.height },
    zIndex: item.geometry.order,
    selected: selectedIds.has(item.instanceId),
    draggable: editing?.instanceId !== item.instanceId,
    data: {
      projectId,
      projection: item,
      editing: editing?.instanceId === item.instanceId && item.fixedRevisionId === null,
      saving: Boolean(editing?.instanceId === item.instanceId && editing.saving),
      reading: readingIds.has(item.objectId),
      draft: editing?.instanceId === item.instanceId ? { title: editing.title, text: editing.text } : undefined,
      mediaNonce
    }
  }));
}

export function CanvasView(props: CanvasViewProps) {
  const {
    projectId, projection, disabled, mediaNonce, readingObjectIds, resourcesOpen, tool, onToolChange,
    editing, onStartEdit, onChangeDraft, onCommitEdit, onCancelEdit,
    onCommand, onImportFiles, onDropExternalFiles, onDropResourceFile, onDropResourceObject,
    onPasteClipboard, onAskAi, onOpenDocument, onOpenExternal, onSaveViewState, registerViewportBridge
  } = props;

  const [quick,setQuick]=useState<{instanceId?:string;revisionId?:string;x:number;y:number}|null>(null);
  const rf = useReactFlow<MorphoFlowNode>();
  const containerRef = useRef<HTMLDivElement>(null);
  const initialViewport = useMemo(() => projection.viewState?.viewport ?? DEFAULT_VIEWPORT, [projectId]);
  const [zoomPercent, setZoomPercent] = useState(() => Math.round(initialViewport.zoom * 100));
  const readingKey = (readingObjectIds ?? []).join(',');
  const selectedIdsRef = useRef(new Set(projection.viewState?.workLocation.focusInstanceId ? [projection.viewState.workLocation.focusInstanceId] : []));
  const [nodes, setNodes] = useState<MorphoFlowNode[]>(() => toFlowNodes(projectId, projection, editing, mediaNonce, selectedIdsRef.current, new Set(readingObjectIds ?? [])));
  const [dragActive, setDragActive] = useState(false);

  const projectionRef = useRef(projection);
  projectionRef.current = projection;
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
      const selected = new Set(prev.filter(n => n.selected).map(n => n.id));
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
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = undefined; }
    const current = vp ?? rf.getViewport();
    setZoomPercent(Math.round(current.zoom * 100));
    await onSaveViewState(buildViewState(current));
  }, [rf, onSaveViewState, buildViewState]);

  const scheduleViewportSave = useCallback((vp: RfViewport) => {
    setZoomPercent(Math.round(vp.zoom * 100));
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = undefined;
      void onSaveViewState(buildViewState(vp));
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

  useEffect(() => {
    registerViewportBridge({ locate:id=>{ if(rf.getNode(id)) void rf.fitView({nodes:[{id}],maxZoom:1}); }, flush: () => persistViewportNow(), center: getViewportCenter });
  }, [registerViewportBridge, persistViewportNow, getViewportCenter, rf]);

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  const onNodesChange = useCallback((changes: NodeChangeset<MorphoFlowNode>) => {
    setNodes(prev => {
      const next = changes.applyTo(prev);
      selectedIdsRef.current = new Set(next.filter(n => n.selected).map(n => n.id));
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
    const actions: WorkspaceAction[] = [];
    for (const item of dragged) {
      const base = baselines.get(item.id);
      if (!base) continue;
      const nextX = Math.round(item.position.x);
      const nextY = Math.round(item.position.y);
      if (Math.abs(nextX - base.x) < 1 && Math.abs(nextY - base.y) < 1) continue;
      actions.push({
        type: 'layout',
        instanceId: item.id,
        expectedRowVersion: base.expectedRowVersion,
        geometry: { x: nextX, y: nextY, width: base.width, height: base.height, order: base.order }
      });
    }
    if (actions.length === 0) return;
    void onCommand({ type: 'batch', actions }).then(ok => {
      if (!ok) {
        setNodes(toFlowNodes(projectId, projectionRef.current, editingRef.current, mediaNonce, selectedIdsRef.current));
      }
    });
  }, [onCommand, projectId, mediaNonce]);

  const handleResizeStart = useCallback((proj: CanvasNodeProjection) => {
    resizeBaselinesRef.current.set(proj.instanceId, { order: proj.geometry.order, expectedRowVersion: proj.instanceRowVersion });
  }, []);

  const handleResizeEnd = useCallback((proj: CanvasNodeProjection, params: ResizeParams) => {
    const base = resizeBaselinesRef.current.get(proj.instanceId) ?? { order: proj.geometry.order, expectedRowVersion: proj.instanceRowVersion };
    resizeBaselinesRef.current.delete(proj.instanceId);
    const width = Math.max(48, Math.round(params.width));
    const height = Math.max(48, Math.round(params.height));
    const x = Math.round(params.x);
    const y = Math.round(params.y);
    void onCommand({
      type: 'batch',
      actions: [{
        type: 'layout',
        instanceId: proj.instanceId,
        expectedRowVersion: base.expectedRowVersion,
        geometry: { x, y, width, height, order: base.order }
      }]
    }).then(ok => {
      if (!ok) {
        setNodes(toFlowNodes(projectId, projectionRef.current, editingRef.current, mediaNonce, selectedIdsRef.current));
      }
    });
  }, [onCommand, projectId, mediaNonce]);

  const nodeActions = useMemo<CanvasNodeActions>(() => ({
    onResizeStart: handleResizeStart,
    onResizeEnd: handleResizeEnd,
    onStartEdit,
    onChangeDraft,
    onCommitEdit,
    onCancelEdit,
    onOpenDocument,
    onOpenExternal
  }), [handleResizeStart, handleResizeEnd, onStartEdit, onChangeDraft, onCommitEdit, onCancelEdit, onOpenDocument, onOpenExternal]);

  const selectedProjections = useMemo(() => {
    const byId = new Map(projection.nodes.map(n => [n.instanceId, n]));
    return nodes.filter(n => n.selected).map(n => byId.get(n.id)).filter((n): n is CanvasNodeProjection => Boolean(n));
  }, [nodes, projection.nodes]);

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
    const ok = await onCommand({
      type: 'batch',
      actions: [
        { type: 'create', objectId, revisionId, kind: 'topic', content: { version: 1, title: '主题卡', text: '' }, assets: [], inputs: [], files: [] },
        { type: 'place', instanceId, objectId, geometry }
      ]
    });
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
  }, [onCommand, onToolChange, onStartEdit]);

  const removeSelected = useCallback(async () => {
    const byId = new Map(projectionRef.current.nodes.map(n => [n.instanceId, n]));
    const actions: WorkspaceAction[] = [];
    for (const id of selectedIdsRef.current) {
      const proj = byId.get(id);
      if (proj) actions.push({ type: 'remove', instanceId: proj.instanceId, expectedRowVersion: proj.instanceRowVersion });
    }
    if (actions.length === 0) return;
    await onCommand({ type: 'batch', actions });
  }, [onCommand]);

  const fitAll = useCallback(async () => {
    await rf.fitView({ padding: 0.16, duration: 150 });
    await persistViewportNow();
  }, [rf, persistViewportNow]);

  const focusSelection = useCallback(async () => {
    const selected = [...selectedIdsRef.current].map(id => ({ id }));
    if (selected.length === 0) return;
    await rf.fitView({ nodes: selected, padding: 0.25, duration: 150 });
    await persistViewportNow();
  }, [rf, persistViewportNow]);

  const resetZoom100 = useCallback(async () => {
    const current = rf.getViewport();
    await rf.setViewport({ x: current.x, y: current.y, zoom: 1 }, { duration: 120 });
    await persistViewportNow({ x: current.x, y: current.y, zoom: 1 });
  }, [rf, persistViewportNow]);

  const selectAllVisible = useCallback(() => {
    setNodes(prev => {
      const next = prev.map(n => ({ ...n, selected: true }));
      selectedIdsRef.current = new Set(next.map(n => n.id));
      return next;
    });
  }, []);

  // Scoped canvas keyboard shortcuts: never hijack inputs, textareas, or inline editors.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (disabled) return;
      if (isEditableTarget(event.target)) {
        if (event.key === 'Escape' && editingRef.current && !editingRef.current.saving) {
          event.preventDefault();
          onCancelEdit(editingRef.current.instanceId);
        }
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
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
      } else if (mod && key === '0') {
        event.preventDefault();
        void resetZoom100();
      } else if (event.shiftKey && event.key === '!') {
        event.preventDefault();
        void fitAll();
      } else if (event.shiftKey && event.key === '@') {
        event.preventDefault();
        void focusSelection();
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedIdsRef.current.size > 0) {
          event.preventDefault();
          void removeSelected();
        }
      } else if (event.key === 'Escape') {
        if (editingRef.current) {
          if (!editingRef.current.saving) onCancelEdit(editingRef.current.instanceId);
        } else if (toolRef.current !== 'select') {
          onToolChange('select');
        } else if (selectedIdsRef.current.size > 0) {
          setNodes(prev => prev.map(n => (n.selected ? { ...n, selected: false } : n)));
          selectedIdsRef.current = new Set();
        }
      } else if (!mod && !event.altKey && !event.shiftKey) {
        if (key === 'v') onToolChange('select');
        else if (key === 'h') onToolChange('hand');
        else if (key === 't') onToolChange('topic');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [disabled, onCommand, onPasteClipboard, getViewportCenter, selectAllVisible, resetZoom100, fitAll, focusSelection, removeSelected, onCancelEdit, onToolChange]);

  const handleDrop = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (disabled) return;
    const anchor = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const point = { x: Math.round(anchor.x), y: Math.round(anchor.y) };
    if (event.dataTransfer.files.length > 0) {
      void onDropExternalFiles(Array.from(event.dataTransfer.files), point);
      return;
    }
    const fileId = event.dataTransfer.getData('application/x-morpho-file');
    if (fileId) {
      void onDropResourceFile(fileId, point);
      return;
    }
    const objectId = event.dataTransfer.getData('application/x-morpho-object');
    if (objectId) {
      void onDropResourceObject(objectId, point);
    }
  }, [disabled, rf, onDropExternalFiles, onDropResourceFile, onDropResourceObject]);

  const occupied = projection.nodes.map(n => n.geometry);
  return (
    <div
      ref={containerRef}
      className={`m-canvas-host${dragActive ? ' is-drop-target' : ''}${tool === 'topic' ? ' is-topic-mode' : ''}`}
      data-testid="canvas-host"
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!dragActive) setDragActive(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragActive(false); }}
      onDrop={handleDrop}
    >
      <CanvasNodeActionsContext.Provider value={nodeActions}>
        <ReactFlow<MorphoFlowNode>
          nodes={nodes}
          edges={[]}
          nodeTypes={nodeTypes}
          defaultViewport={initialViewport}
          onNodesChange={onNodesChange}
          onNodeDragStart={onNodeDragStart}
          onNodeContextMenu={(e,n)=>{if(n.type==='image'){e.preventDefault();setQuick({instanceId:n.id,revisionId:n.data.projection.revisionId,x:e.clientX,y:e.clientY});}}}
          onNodeDragStop={onNodeDragStop}
          onMove={(_event, vp) => setZoomPercent(Math.round(vp.zoom * 100))}
          onMoveEnd={(_event, vp) => scheduleViewportSave(vp)}
          onPaneClick={(event) => {
            if (tool === 'topic' && !disabled) {
              const point = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY });
              void createTopicAt(point);
            }
          }}
          deleteKeyCode={null}
          selectionOnDrag={tool === 'select'}
          selectionMode={SelectionMode.Partial}
          panOnDrag={tool === 'hand' ? true : [1, 2]}
          panOnScroll={false}
          zoomOnScroll
          zoomOnDoubleClick={false}
          minZoom={0.1}
          maxZoom={4}
          onlyRenderVisibleElements
          proOptions={{ hideAttribution: true }}
        >
          <ViewportPortal>{props.imageCards.filter(c=>c.status==='approved'&&c.plan.parameters.count<=2).flatMap(c=>c.slots.map(s=>{
            const latest=s.attempts.at(-1);
            if(s.cancelled||latest?.saved)return null;
            const geometry = resultGeometry(c.plan, s.position, projection, occupied);
            occupied.push(geometry);
            const {x,y,width,height}=geometry;
            return <div key={s.id} className="m-image-placeholder nodrag nopan" style={{left:x,top:y,width,height}}>
              <small>{c.plan.prompt.slice(0,72)}</small><SlotActions projectId={projectId} card={c} slot={s} getWorkPoint={getViewportCenter}/></div>;
          }))}</ViewportPortal>
          <Background gap={24} size={1} color="#d6d8d2" />
        </ReactFlow>
      </CanvasNodeActionsContext.Provider>

      {props.showEmptyHint && projection.nodes.length === 0 && (
        <div className="m-canvas-empty" data-testid="canvas-empty">
          拖入或粘贴资料，也可以新建主题卡。
        </div>
      )}

      {quick&&<div className="m-quick-image" style={{left:Math.max(8,Math.min(quick.x,window.innerWidth-310)),top:Math.max(8,Math.min(quick.y,window.innerHeight-270))}}>
        <QuickImage key={quick.instanceId??'text'} projectId={projectId} instanceId={quick.instanceId} revisionId={quick.revisionId} settings={props.imageSettings} getWorkPoint={getViewportCenter} close={()=>setQuick(null)}/></div>}
      {selectedProjections.length > 0 && (
        <div className="m-selection-bar" role="toolbar" aria-label="选中操作" data-testid="selection-bar">
          <span className="m-meta">已选 {selectedProjections.length} 项</span>
          <button
            type="button"
            className="m-btn-sm m-btn-primary"
            onClick={() => onAskAi(selectedProjections.map(toExplicitAiRef))}
          >
            问 AI
          </button>
          {selectedProjections.length===1&&selectedProjections[0].kind==='image'&&<button disabled={disabled} onClick={()=>{
            const n=selectedProjections[0],point=rf.flowToScreenPosition({x:n.geometry.x+n.geometry.width,y:n.geometry.y});setQuick({...point,instanceId:n.instanceId,revisionId:n.revisionId});}}>生图</button>}
          {selectedProjections.length === 1 && selectedProjections[0].kind === 'topic' && selectedProjections[0].fixedRevisionId === null && (
            <button type="button" className="m-btn-sm" onClick={() => onStartEdit(selectedProjections[0])}>编辑</button>
          )}
          {selectedProjections.length === 1 && selectedProjections[0].kind === 'document' && (
            <button type="button" className="m-btn-sm" onClick={() => onOpenDocument(selectedProjections[0])}>查看</button>
          )}
          {selectedProjections.length === 1 && selectedProjections[0].kind === 'link' && selectedProjections[0].content.url && (
            <button type="button" className="m-btn-sm" onClick={() => onOpenExternal(selectedProjections[0].content.url!)}>打开链接</button>
          )}
          <button type="button" className="m-btn-sm" disabled={disabled} onClick={() => void removeSelected()}>移出画布</button>
        </div>
      )}

      <div className="m-canvas-toolbar" role="toolbar" aria-label="画布工具" data-testid="canvas-toolbar">
        <button type="button" className={tool === 'select' ? 'is-active' : ''} aria-pressed={tool === 'select'} onClick={() => onToolChange('select')}>选择 (V)</button>
        <button type="button" className={tool === 'hand' ? 'is-active' : ''} aria-pressed={tool === 'hand'} onClick={() => onToolChange('hand')}>抓手 (H)</button>
        <button
          type="button"
          className={tool === 'topic' ? 'is-active' : ''}
          aria-pressed={tool === 'topic'}
          disabled={disabled}
          onClick={() => onToolChange(tool === 'topic' ? 'select' : 'topic')}
        >
          主题卡 (T)
        </button>
        <button type="button" disabled={disabled} onClick={e=>setQuick({x:e.clientX,y:e.clientY-200})}>文字生图</button>
        <button type="button" disabled={disabled} onClick={() => void createTopicAt(getViewportCenter())}>新建主题卡</button>
        <span className="m-sep" />
        <button type="button" disabled={disabled} onClick={() => void onImportFiles(getViewportCenter())}>导入</button>
        <span className="m-sep" />
        <button type="button" disabled={disabled} onClick={() => void onCommand({ type: 'undo' })}>撤销</button>
        <button type="button" disabled={disabled} onClick={() => void onCommand({ type: 'redo' })}>重做</button>
        <span className="m-sep" />
        <span className="m-zoom-readout" data-testid="zoom-readout">{zoomPercent}%</span>
        <button type="button" onClick={() => void fitAll()}>适应全画布</button>
        <button type="button" disabled={selectedProjections.length === 0} onClick={() => void focusSelection()}>聚焦选区</button>
        <button type="button" onClick={() => void resetZoom100()}>100%</button>
      </div>
    </div>
  );
}
