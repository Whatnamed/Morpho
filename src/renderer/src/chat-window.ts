import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { ChatWindow } from '../../shared/projects';

type Rect = NonNullable<ChatWindow['rect']>;
const margin = 8;
const minWidth = 360;
const minHeight = 300;
export const chatLayouts: Record<ChatWindow['mode'], string> = {
  float: '自由浮窗', 'dock-left': '贴靠左侧', 'dock-right': '贴靠右侧',
  'half-left': '左半屏', 'half-right': '右半屏', full: '全屏'
};
export const resizeEdges = ['n','ne','e','se','s','sw','w','nw'];

function bounds(rect: Rect, width: number, height: number): Rect {
  const w = Math.max(1, Math.min(rect.width, width - 2 * margin));
  const h = Math.max(1, Math.min(rect.height, height - 2 * margin));
  return { x: Math.max(margin, Math.min(rect.x, width - margin - w)),
    y: Math.max(margin, Math.min(rect.y, height - margin - h)), width: w, height: h };
}

export function useChatWindow(layout: ChatWindow, onLayout: (layout: ChatWindow) => void) {
  const frame = useRef<HTMLElement>(null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [moving, setMoving] = useState<Rect>();
  const drag = useRef<{ id: number; x: number; y: number; rect: Rect; next: Rect; edge: string } | null>(null);
  useLayoutEffect(() => {
    const parent = frame.current?.parentElement;
    if (!parent) return;
    const update = () => {
      if (parent.clientWidth && parent.clientHeight) setArea({ width: parent.clientWidth, height: parent.clientHeight });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const { width, height } = area;
  const defaultHeight = Math.max(300, Math.min(520, height - 138));
  const floating = bounds(layout.rect ?? {
    x: width - 496, y: height - defaultHeight - 80, width: Math.min(480, width), height: defaultHeight
  }, width, height);
  const dockWidth = layout.mode.startsWith('half') ? width / 2 : Math.min(width, Math.max(minWidth, floating.width));
  const rect = moving ?? (layout.mode === 'float' ? floating : layout.mode === 'full'
    ? { x: 0, y: 0, width, height }
    : { x: layout.mode.endsWith('left') ? 0 : width - dockWidth, y: 0, width: dockWidth, height });
  function gesture(edge: string) {
    return {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (event.button !== 0 || event.target instanceof Element && event.target.closest('button,input,select,summary')) return;
        if (layout.mode === 'full' || edge && layout.mode !== 'float') return;
        const initial = edge || layout.mode === 'float' ? rect : bounds({
          ...floating, x: rect.x + floating.width / 4, y: margin
        }, width, height);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, rect: initial, next: initial, edge };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (d?.id !== event.pointerId) return;
        const dx = event.clientX - d.x, dy = event.clientY - d.y;
        let { x, y, width: w, height: h } = d.rect;
        if (!d.edge) { x += dx; y += dy; }
        const minW = Math.min(minWidth, width - 2 * margin), minH = Math.min(minHeight, height - 2 * margin);
        if (d.edge.includes('w')) { const delta = Math.max(margin - x, Math.min(w - minW, dx)); x += delta; w -= delta; }
        if (d.edge.includes('n')) { const delta = Math.max(margin - y, Math.min(h - minH, dy)); y += delta; h -= delta; }
        if (d.edge.includes('e')) w = Math.max(minW, Math.min(width - margin - x, w + dx));
        if (d.edge.includes('s')) h = Math.max(minH, Math.min(height - margin - y, h + dy));
        d.next = bounds({ x, y, width: w, height: h }, width, height);
        setMoving(d.next);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const d = drag.current;
        if (d?.id !== event.pointerId) return;
        drag.current = null;
        setMoving(undefined);
        if (d.next === d.rect) return;
        const parent = frame.current!.parentElement!.getBoundingClientRect();
        const at = event.clientX - parent.left;
        const mode = d.edge ? 'float' : at < 28 ? 'dock-left' : at > width - 28 ? 'dock-right' : 'float';
        onLayout({ mode, rect: mode === 'float' ? d.next : layout.rect ?? floating });
      },
      onLostPointerCapture() { drag.current = null; setMoving(undefined); }
    };
  }
  return {
    frame, gesture, choose: (mode: ChatWindow['mode']) => onLayout({ mode, rect: layout.mode === 'float' ? floating : layout.rect }),
    style: { left: rect.x, top: rect.y, width: rect.width, height: rect.height }
  };
}
