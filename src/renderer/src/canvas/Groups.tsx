import { useText } from "../text";
import { useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import type { CanvasGroup, CanvasNodeProjection, Geometry, WorkspaceAction } from '../../../shared/projects';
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
  askDisabled,
  dissolve, exportSection, dropStack, presentation
}: {
  group: CanvasGroup;
  groups: CanvasGroup[];
  nodes: CanvasNodeProjection[];
  projectId: string;
  mediaNonce: number;
  expanded: boolean;
  selected: boolean;
  toggle: () => void;
  select: (focus?: boolean) => void;
  commit: (actions: WorkspaceAction[]) => void;
  ask: (nodes: CanvasNodeProjection[]) => void;
  askDisabled: boolean;
  dissolve: (remove: boolean) => void;
  exportSection?:()=>void;
  dropStack:(next:Geometry)=>boolean;
  presentation?:{mode:'compose'|'play'|'free';number?:number;pick:()=>void};
}) {
  const t = useText();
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
    if (e.button !== 0 || presentation) return;
    e.preventDefault();
    e.stopPropagation();
    select(true);
    if (group.locked) {
      return;
    }
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const zoom = rf.getZoom();
    const at = (event: PointerEvent) => ({
      x: Math.round((event.clientX - e.clientX) / zoom),
      y: Math.round((event.clientY - e.clientY) / zoom)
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
      if (!isStack && !group.delivery && (resize || e.altKey)) {
        if (next.x !== geometry.x || next.y !== geometry.y || next.width !== geometry.width || next.height !== geometry.height)
          commit([{type:'reframeSection', groupId:group.id, expectedRowVersion:group.rowVersion, geometry:next}]);
        return;
      }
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
        if(dropStack(next))return;
        const cx = next.x + next.width / 2,
          cy = next.y + next.height / 2;
        const section = groups
          .filter(
            (g) =>
              g.kind === 'section' && (!g.delivery || all.every(node=>node.sectionId===g.id)) &&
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
      className={'m-group ' + group.kind + (group.delivery ? ' m-delivery-group' : '') + (selected ? ' selected' : '')}
      data-delivery-section={group.delivery ? group.id : undefined}
      style={{
        left: geometry.x + delta.x,
        top: geometry.y + delta.y,
        width: collapsed ? (cover?.geometry.width ?? 200) : geometry.width,
        height: collapsed ? (cover?.geometry.height ?? 100) + 32 : geometry.height
      }}
    >
      <header className="nodrag nopan" onClick={presentation?undefined:()=>select()}>
        {rename && !presentation ? (
          <input
            autoFocus
            defaultValue={group.title}
            maxLength={200}
            aria-label={t("容器名称")}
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
          <button onPointerDown={(e) => start(e)} onDoubleClick={()=>{if(!presentation)setRename(true);}}
            disabled={presentation?.mode==='play' || !!presentation && presentation.mode!=='compose' && !isStack}
            onClick={presentation?.mode==='compose' && !isStack ? presentation.pick : undefined}>
            {presentation?.number && <span className="m-step-number">{presentation.number}</span>}
            {group.title}
          </button>
        )}
        {isStack && presentation?.mode!=='play' && (
          <>
            <button onClick={() => setPage((p) => p + 1)}>
              {visible.length ? 1 + index : 0}/{visible.length}
            </button>
            <button onClick={toggle}>{expanded ? t("收起") : t("展开")}</button>
          </>
        )}
        {group.delivery && !presentation && <>
          <button disabled={askDisabled} onClick={()=>ask(all)}>{t("问 AI")}</button><button onClick={exportSection}>{t("导出此区")}</button>
        </>}
        {selected && !presentation && (
          <>
            <button onClick={() => void rf.fitBounds(geometry, { padding: 0.15 })}>{t("聚焦")}</button>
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
                {t("设为主显")}
              </button>
            )}
            {group.delivery ? <details className="m-group-menu">
              <summary aria-label={t("交付区操作")}>⋯</summary><div>
                <button onClick={()=>setRename(true)}>{t("重命名")}</button>
                <button onClick={()=>commit([{type:'updateGroup',groupId:group.id,expectedRowVersion:group.rowVersion,locked:!group.locked}])}>
                  {group.locked?t("解锁"):t("锁定位置")}</button>
                <button onClick={()=>dissolve(false)}>{t("解散")}</button>
              </div>
            </details> : <><button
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
              {group.locked ? t("解锁") : t("锁定位置")}
            </button>
            <button disabled={askDisabled} onClick={() => ask(visible)}>{t("问 AI")}</button>
            <button onClick={() => dissolve(false)}>{t("解散")}</button></>}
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
          <span>{t("无可见图片")}</span>
        ))}
      {!isStack && selected && !presentation && (
        <button className="m-group-size" aria-label={t("调整分区大小")} onPointerDown={(e) => start(e, true)}>
          ↘
        </button>
      )}
    </div>
  );
}
