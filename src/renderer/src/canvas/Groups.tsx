import { useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import type { CanvasGroup, CanvasNodeProjection, WorkspaceAction } from '../../../shared/projects';
import { members } from './organization';
import { resolveNodeMediaUrl } from './placement';

export function GroupFrame({
  group,
  groups,
  nodes,
  projectId,
  mediaNonce,
  expanded,
  toggle,
  selected,
  select,
  commit,
  ask,
  dissolve
}: {
  group: CanvasGroup;
  groups: CanvasGroup[];
  nodes: CanvasNodeProjection[];
  projectId: string;
  mediaNonce: number;
  expanded: boolean;
  selected: boolean;
  toggle: () => void;
  select: () => void;
  commit: (actions: WorkspaceAction[]) => void;
  ask: (nodes: CanvasNodeProjection[]) => void;
  dissolve: (remove: boolean) => void;
}) {
  const rf = useReactFlow();
  const [page, setPage] = useState(0),
    [rename, setRename] = useState(false);
  const [delta, setDelta] = useState({ x: 0, y: 0 });
  const all = members(group, nodes),
    visible = all.filter((n) => !n.hidden);
  const isStack = group.kind === 'stack',
    index =
      (Math.max(
        0,
        visible.findIndex((n) => n.instanceId === group.coverId)
      ) +
        page) %
      visible.length,
    cover = visible[index];
  const image = cover && resolveNodeMediaUrl(projectId, cover, 'thumb', 1, mediaNonce);
  const geometry = group.geometry;
  function start(e: React.PointerEvent, resize = false) {
    if (e.button !== 0) return;
    if (group.locked) {
      select();
      return;
    }
    e.stopPropagation();
    select();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const at = (event: PointerEvent) => ({
      x: Math.round((event.clientX - e.clientX) / rf.getZoom()),
      y: Math.round((event.clientY - e.clientY) / rf.getZoom())
    });
    target.onpointermove = (event) => {
      if (!resize) setDelta(at(event));
    };
    const clear = () => {
      target.onpointermove = null;
      target.onpointerup = null;
      target.onpointercancel = null;
      setDelta({ x: 0, y: 0 });
    };
    target.onpointercancel = clear;
    target.onpointerup = (event) => {
      const d = at(event);
      clear();
      if (!d.x && !d.y) return;
      const next = resize
        ? { ...geometry, width: Math.max(100, geometry.width + d.x), height: Math.max(64, geometry.height + d.y) }
        : { ...geometry, x: geometry.x + d.x, y: geometry.y + d.y };
      const actions: WorkspaceAction[] = [
        { type: 'updateGroup', groupId: group.id, expectedRowVersion: group.rowVersion, geometry: next }
      ];
      if (!resize && !(e.altKey && !isStack)) {
        for (const n of all)
          actions.push({
            type: 'carry',
            instanceId: n.instanceId,
            expectedRowVersion: n.instanceRowVersion,
            groupId: group.id,
            delta: d
          });
        if (!isStack)
          for (const stack of groups.filter((s) => s.kind === 'stack' && all.some((n) => n.stackId === s.id))) {
            actions.push({
              type: 'updateGroup',
              groupId: stack.id,
              expectedRowVersion: stack.rowVersion,
              geometry: { ...stack.geometry, x: stack.geometry.x + d.x, y: stack.geometry.y + d.y }
            });
          }
      }
      if (!resize && isStack) {
        const cx = next.x + next.width / 2,
          cy = next.y + next.height / 2;
        const section = groups
          .filter(
            (g) =>
              g.kind === 'section' &&
              cx >= g.geometry.x &&
              cy >= g.geometry.y &&
              cx <= g.geometry.x + g.geometry.width &&
              cy <= g.geometry.y + g.geometry.height
          )
          .sort((a, b) => b.geometry.order - a.geometry.order)[0];
        for (const n of all)
          if ((n.sectionId ?? null) !== (section?.id ?? null))
            actions.push({
              type: 'organize',
              instanceId: n.instanceId,
              expectedRowVersion: n.instanceRowVersion + 1,
              sectionId: section?.id ?? null
            });
      }
      commit(actions);
    };
  }
  const collapsed = isStack && !expanded;
  return (
    <div
      className={'m-group ' + group.kind + (selected ? ' selected' : '')}
      style={{
        left: geometry.x + delta.x,
        top: geometry.y + delta.y,
        width: collapsed ? (cover?.geometry.width ?? 200) : geometry.width,
        height: collapsed ? (cover?.geometry.height ?? 100) + 32 : geometry.height
      }}
    >
      <header className="nodrag nopan" onClick={select}>
        {rename ? (
          <input
            autoFocus
            defaultValue={group.title}
            maxLength={200}
            aria-label="容器名称"
            onBlur={(e) => {
              setRename(false);
              if (e.target.value !== group.title)
                commit([
                  {
                    type: 'updateGroup',
                    groupId: group.id,
                    expectedRowVersion: group.rowVersion,
                    title: e.target.value
                  }
                ]);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        ) : (
          <button onPointerDown={(e) => start(e)} onDoubleClick={() => setRename(true)}>
            {group.title}
          </button>
        )}
        {isStack && (
          <>
            <button onClick={() => setPage((p) => p + 1)}>
              {visible.length ? 1 + index : 0}/{visible.length}
            </button>
            <button onClick={toggle}>{expanded ? '收起' : '展开'}</button>
          </>
        )}
        {selected && (
          <>
            <button onClick={() => void rf.fitBounds(geometry, { padding: 0.15 })}>聚焦</button>
            {isStack && cover && (
              <button
                onClick={() => {
                  commit([
                    {
                      type: 'updateGroup',
                      groupId: group.id,
                      expectedRowVersion: group.rowVersion,
                      coverId: cover.instanceId
                    }
                  ]);
                  setPage(0);
                }}
              >
                设为主显
              </button>
            )}
            <button
              onClick={() =>
                commit([
                  {
                    type: 'updateGroup',
                    groupId: group.id,
                    expectedRowVersion: group.rowVersion,
                    locked: !group.locked
                  }
                ])
              }
            >
              {group.locked ? '解锁' : '锁定位置'}
            </button>
            <button onClick={() => ask(visible)}>问 AI</button>
            <button onClick={() => dissolve(false)}>解散</button>
          </>
        )}
      </header>
      {collapsed &&
        (image ? (
          <img
            src={image}
            alt={cover.content.title}
            draggable={false}
            onPointerDown={(e) => start(e)}
            onDoubleClick={toggle}
          />
        ) : (
          <span>无可见图片</span>
        ))}
      {!isStack && selected && (
        <button className="m-group-size" aria-label="调整分区大小" onPointerDown={(e) => start(e, true)}>
          ↘
        </button>
      )}
    </div>
  );
}
