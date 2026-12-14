import { useEffect, useMemo, useRef, useState } from 'react';
import { Stage, Layer, Group, Image, Rect, Circle, Line, Text } from 'react-konva';
import type Konva from 'konva';
import { clampPixel, drawMask, effectiveSize, noteInFrame, overlap, pixelBox, pixelFrame, toImage, toRoot,
  type Expansion, type ImageNote, type MaskStroke, type PixelBox, type PixelPoint, type PixelTransform } from '../../shared/image-edit';
import type { EditorSource } from '../../shared/images';
import type { CanvasNavigation } from '../../shared/preferences';
import { materialUrl } from './canvas/placement';

export type EditTool = 'select' | 'hand' | 'brush' | 'erase' | 'rectangle' | 'lasso' | 'note' | 'crop' | 'expand';

type Props = {
  projectId: string; editor: EditorSource; transform: PixelTransform;
  navigation: CanvasNavigation; tool: EditTool; space: boolean; zoom: number | null;
  setZoom: (zoom: number | null) => void; reset: number; brush: number; setBrush: (size: number) => void;
  strokes: MaskStroke[]; showMask: boolean; addStroke: (stroke: MaskStroke) => void;
  notes: ImageNote[]; selectedNotes: string[]; onNote: (start: PixelPoint, end: PixelPoint, id?: string) => void;
  crop: PixelBox | null; cropRatio: number | null; onCrop: (crop: PixelBox) => void;
  expansion: Expansion; onExpansion: (expansion: Expansion, side: keyof Expansion) => void; onError: (error: string) => void;
};
type Pointer = Konva.KonvaEventObject<PointerEvent>;
type Drag =
  | { kind: 'pan' | 'brushSize'; start: PixelPoint; from: PixelPoint; brush: number }
  | { kind: 'expand'; side: keyof Expansion; start: PixelPoint; expansion: Expansion; zoom: number }
  | { kind: 'crop' | 'rectangle' | 'note' | 'brush' | 'erase' | 'lasso'; start: PixelPoint; points: PixelPoint[]; note?: string };

const clampZoom = (value: number) => Math.max(0.025, Math.min(16, value));
const transformBox = (box: PixelBox, root: EditorSource['root'], t: PixelTransform) =>
  pixelBox(toImage(box, root, t), toImage({ x: box.x + box.width, y: box.y + box.height }, root, t))!;

export function ImageEditorStage(props: Props) {
  const { projectId, editor, tool, navigation, transform, strokes, showMask, expansion, crop, notes } = props;
  const host = useRef<HTMLDivElement>(null), stage = useRef<Konva.Stage>(null);
  const drag = useRef<Drag | null>(null);
  const [size, setSize] = useState({ width: 1, height: 1 });
  const [pan, setPan] = useState<PixelPoint>({ x: 0, y: 0 });
  const [cursor, setCursor] = useState<PixelPoint | null>(null);
  const [shape, setShape] = useState<Drag | null>(null);
  const [image, setImage] = useState<HTMLImageElement>();
  const root = editor.root, t = tool === 'crop' ? { ...transform, crop: null } : transform;
  const frame = pixelFrame(root, t), effective = effectiveSize(root, t);
  const outer = tool === 'expand' ? expansion : { left: 0, right: 0, top: 0, bottom: 0 };
  const width = effective.width + outer.left + outer.right, height = effective.height + outer.top + outer.bottom;
  const fit = clampZoom(Math.min((size.width - 48) / width, (size.height - 48) / height, 4));
  const zoom = props.zoom ?? fit;
  const left = (size.width - width * zoom) / 2 + pan.x + outer.left * zoom;
  const top = (size.height - height * zoom) / 2 + pan.y + outer.top * zoom;
  const x = zoom === 1 ? Math.round(left) : left;
  const y = zoom === 1 ? Math.round(top) : top;
  const origin = toImage({ x: 0, y: 0 }, root, t);
  const onError = props.onError;

  useEffect(() => {
    const node = host.current!;
    const observer = new ResizeObserver(() => setSize({ width: node.clientWidth, height: node.clientHeight }));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const original = new window.Image();
    original.onload = () => setImage(original);
    original.onerror = () => onError('冻结图像无法显示，请刷新或重新选择。');
    original.src = materialUrl(projectId, editor.source, 'original')!;
    return () => { original.onload = original.onerror = null; };
  }, [projectId, editor.source, onError]);
  useEffect(() => { setPan({ x: 0, y: 0 }); }, [props.reset]);

  const mask = useMemo(() => {
    if (!showMask || !strokes.length) return;
    const ratio = Math.min(1, 2048 / Math.max(root.width, root.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(root.width * ratio);
    canvas.height = Math.ceil(root.height * ratio);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(ratio, ratio);
    ctx.fillStyle = ctx.strokeStyle = '#f72783';
    drawMask(ctx, root, strokes);
    return canvas;
  }, [showMask, strokes, root]);
  const checker = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 24;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#45494e'; ctx.fillRect(0, 0, 24, 24);
    ctx.fillStyle = '#55595e'; ctx.fillRect(0, 0, 12, 12); ctx.fillRect(12, 12, 12, 12);
    return canvas;
  }, []);
  const screenPoint = (e: Pointer) => e.target.getStage()?.getPointerPosition();
  const local = (p: PixelPoint) => ({ x: (p.x - x) / zoom, y: (p.y - y) / zoom });
  const rootPoint = (p: PixelPoint) => clampPixel(toRoot(clampPixel(local(p), effective), root, t), root);
  const nextCrop = (start: PixelPoint, end: PixelPoint) => {
    const edge = (p: PixelPoint) => ({ x: Math.round(p.x), y: Math.round(p.y) });
    const ratio = props.cropRatio;
    if (!ratio) return pixelBox(edge(start), edge(end));
    const a = toImage(start, root, t), b = toImage(end, root, t);
    const dx = b.x - a.x, dy = b.y - a.y;
    const maxX = dx < 0 ? a.x : effective.width - a.x, maxY = dy < 0 ? a.y : effective.height - a.y;
    const w = Math.min(Math.max(Math.abs(dx), Math.abs(dy) * ratio), maxX, maxY * ratio);
    return w >= 1 && w / ratio >= 1 ? pixelBox(start, toRoot({ x: a.x + Math.sign(dx || 1) * w,
      y: a.y + Math.sign(dy || 1) * (w / ratio) }, root, t)) : undefined;
  };

  function down(e: Pointer) {
    const p = screenPoint(e);
    if (!p || !image || drag.current) return;
    const key = e.target.name();
    const { button, altKey, ctrlKey } = e.evt;
    const brushTool = tool === 'brush' || tool === 'erase';
    if (brushTool && (button === 2 && altKey || button === 0 && altKey && ctrlKey)) {
      drag.current = { kind: 'brushSize', start: p, from: pan, brush: props.brush };
    } else if (props.space || tool === 'hand' && button === 0 || button === 1 || button === 2 && navigation.rightDrag) {
      drag.current = { kind: 'pan', start: p, from: pan, brush: props.brush };
    } else if (button !== 0 || tool === 'select' || tool === 'hand') return;
    else if (tool === 'expand') {
      if (!['left', 'right', 'top', 'bottom'].includes(key)) return;
      drag.current = { kind: 'expand', side: key as keyof Expansion, start: p, expansion, zoom };
    } else {
      const q = local(p), point = rootPoint(p);
      if (q.x < 0 || q.y < 0 || q.x > effective.width || q.y > effective.height) return;
      const note = key.startsWith('note:') ? key.slice(5) : undefined;
      let start = point;
      if (tool === 'crop' && crop && key.startsWith('crop:')) {
        const index = Number(key.slice(5));
        start = { x: crop.x + (index % 2 ? 0 : crop.width), y: crop.y + (index < 2 ? crop.height : 0) };
      }
      drag.current = { kind: tool, start, points: [point], note };
    }
    stage.current?.container().focus();
    const element = e.evt.target;
    if (element instanceof Element) element.setPointerCapture(e.evt.pointerId);
    setShape(drag.current);
    e.evt.preventDefault();
  }

  function move(e: Pointer) {
    const pointer = screenPoint(e), g = drag.current;
    if (!pointer) return;
    const point = rootPoint(pointer);
    setCursor(point);
    if (!g) return;
    const dx = pointer.x - g.start.x, dy = pointer.y - g.start.y;
    if (g.kind === 'pan') setPan({ x: g.from.x + dx, y: g.from.y + dy });
    else if (g.kind === 'brushSize') props.setBrush(Math.max(1, Math.min(1024, Math.round(g.brush + dx / zoom))));
    else if (g.kind === 'expand') {
      const delta = g.side === 'left' ? -dx : g.side === 'right' ? dx : g.side === 'top' ? -dy : dy;
      props.onExpansion({ ...g.expansion, [g.side]: Math.min(16_384, Math.max(0, Math.round(g.expansion[g.side] + delta / g.zoom))) }, g.side);
    } else if ('points' in g) {
      const last = g.points.at(-1)!;
      if (g.kind === 'brush' || g.kind === 'erase' || g.kind === 'lasso') {
        if (g.points.length < 4095 && Math.hypot(point.x - last.x, point.y - last.y) >= Math.max(0.25, 1 / zoom)) g.points.push(point);
      } else g.points[1] = point;
      setShape({ ...g });
    }
  }

  function up(e: Pointer) {
    const g = drag.current, p = screenPoint(e);
    drag.current = null;
    setShape(null);
    if (!g || !p || !('points' in g)) return;
    const end = rootPoint(p);
    if (g.kind === 'crop') {
      const box = nextCrop(g.start, end);
      if (box) props.onCrop(box);
    } else if (g.kind === 'rectangle') {
      const box = pixelBox(g.start, end);
      if (box) props.addStroke({ kind: g.kind, box });
    } else if (g.kind === 'note') props.onNote(g.start, end, g.note);
    else if (g.kind === 'brush' || g.kind === 'erase') {
      const last = g.points.at(-1)!;
      if (last.x !== end.x || last.y !== end.y) g.points.push(end);
      props.addStroke({ kind: g.kind, radius: props.brush / 2, points: g.points });
    } else if (g.points.length >= 2) props.addStroke({ kind: 'lasso', points: [...g.points, end] });
  }

  const cropBox = shape?.kind === 'crop' ? nextCrop(shape.start, shape.points.at(-1)!) ?? crop : crop;
  const drawBox = shape?.kind === 'rectangle' || shape?.kind === 'note' && !shape.note
    ? pixelBox(shape.start, shape.points.at(-1)!) : undefined;
  const guide = cropBox && tool === 'crop' ? transformBox(cropBox, root, t) : undefined;
  const handles = (box: PixelBox) => [
    { x: box.x, y: box.y }, { x: box.x + box.width, y: box.y },
    { x: box.x, y: box.y + box.height }, { x: box.x + box.width, y: box.y + box.height }
  ];
  return <div className="m-edit-stage" ref={host} data-testid="image-editor-stage"
    data-image-x={x} data-image-y={y} data-image-zoom={zoom} data-image-ready={!!image} onContextMenu={e => e.preventDefault()}>
    <Stage ref={stage} width={size.width} height={size.height} tabIndex={0}
      onPointerDown={down} onPointerMove={move} onPointerUp={up}
      onPointerCancel={() => { drag.current = null; setShape(null); }}
      onPointerLeave={() => setCursor(null)}
      onWheel={e => {
        e.evt.preventDefault();
        if (navigation.wheel === 'pan' && !e.evt.ctrlKey && !e.evt.metaKey) {
          setPan(prev => ({ x: prev.x - e.evt.deltaX, y: prev.y - e.evt.deltaY }));
          return;
        }
        const p = e.target.getStage()?.getPointerPosition();
        if (!p) return;
        const q = local(p);
        const next = clampZoom(zoom * Math.exp(-e.evt.deltaY * (e.evt.deltaMode === 1 ? 0.045 : 0.002)));
        props.setZoom(next);
        setPan({ x: p.x - q.x * next - (size.width - width * next) / 2 - outer.left * next,
          y: p.y - q.y * next - (size.height - height * next) / 2 - outer.top * next });
      }}>
      <Layer>
        <Group x={x} y={y} scaleX={zoom} scaleY={zoom}>
          <Rect x={-outer.left} y={-outer.top} width={width} height={height}
            fillPatternImage={checker as unknown as HTMLImageElement}
            fillPatternScaleX={1 / zoom} fillPatternScaleY={1 / zoom} listening={false} />
          <Group clipX={0} clipY={0} clipWidth={effective.width} clipHeight={effective.height}>
            <Group x={origin.x} y={origin.y} scaleX={t.mirror ? -1 : 1}>
              <Group rotation={t.turn * 90}>
                <Image image={image} width={root.width} height={root.height} listening={false} />
                {mask && <Image image={mask} width={root.width} height={root.height} opacity={0.42} listening={false} />}
                {drawBox && <Rect {...drawBox} stroke="#ffcf55" strokeWidth={1.5 / zoom} listening={false} />}
                {shape && 'points' in shape && ['lasso', 'brush', 'erase'].includes(shape.kind) &&
                  <Line points={shape.points.flatMap(p => [p.x, p.y])} lineCap="round" lineJoin="round"
                    stroke={shape.kind === 'erase' ? '#dedee0' : '#f72783'} opacity={0.55} listening={false}
                    strokeWidth={shape.kind === 'lasso' ? 1.5 / zoom : props.brush} />}
                {cursor && (tool === 'brush' || tool === 'erase') &&
                  <Circle {...cursor} radius={props.brush / 2} stroke="#fff" strokeWidth={1 / zoom} listening={false} />}
              </Group>
            </Group>
            {tool !== 'crop' && notes.filter(note => noteInFrame(note, frame)).map(note => {
              const area = note.area && overlap(note.area, frame);
              const rect = area && transformBox(area, root, t);
              const p = rect ?? toImage(note.at, root, t);
              const color = props.selectedNotes.includes(note.id) ? '#ffcb52' : '#cdcbce';
              return <Group key={note.id}>
                {rect && <Rect {...rect} stroke={color} strokeWidth={2 / zoom} name={'note:' + note.id} />}
                <Circle x={p.x} y={p.y} radius={10 / zoom} fill={color} stroke="#29272a" strokeWidth={1 / zoom} name={'note:' + note.id} />
                <Text x={p.x - 10 / zoom} y={p.y - 5 / zoom} width={20 / zoom} align="center" fontSize={10 / zoom}
                  text={String(note.number)} fill="#191a1c" listening={false} />
              </Group>;
            })}
          </Group>
          {guide && <>
            <Rect {...guide} stroke="#ffcf55" strokeWidth={2 / zoom} dash={[5 / zoom, 4 / zoom]} listening={false} />
            {handles(cropBox!).map((p, index) => <Circle key={index} {...toImage(p, root, t)} name={'crop:' + index}
              radius={6 / zoom} fill="#ffe487" />)}
          </>}
          {tool === 'expand' && <>
            <Rect x={-outer.left} y={-outer.top} width={width} height={height} stroke="#c5e0fd" strokeWidth={1 / zoom} listening={false} />
            {([
              ['left', -outer.left, height / 2 - outer.top], ['right', effective.width + outer.right, height / 2 - outer.top],
              ['top', width / 2 - outer.left, -outer.top], ['bottom', width / 2 - outer.left, effective.height + outer.bottom]
            ] as const).map(([side, xx, yy]) => <Circle key={side} name={side} x={xx} y={yy} radius={7 / zoom} fill="#b8d7fa" />)}
          </>}
        </Group>
      </Layer>
    </Stage>
  </div>;
}
