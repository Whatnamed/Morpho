import type { CanvasClipboard } from '../../../shared/contracts';
import type { CanvasGroup, CanvasNodeProjection, WorkspaceAction } from '../../../shared/projects';

export function copyPlacements(
  items: CanvasClipboard['items'],
  dx: number,
  dy: number,
  order: number
): WorkspaceAction[] {
  return items.flatMap(({ revisionId, geometry, fixed }, index) => {
    const objectId = crypto.randomUUID();
    return [
      { type: 'copy', sourceRevisionId: revisionId, fixedSource: fixed, revisionId: crypto.randomUUID(), objectId },
      {
        type: 'place',
        instanceId: crypto.randomUUID(),
        objectId,
        geometry: { ...geometry, x: geometry.x + dx, y: geometry.y + dy, order: order + index }
      }
    ] as WorkspaceAction[];
  });
}
export function members(group: CanvasGroup, nodes: CanvasNodeProjection[]) {
  return nodes.filter((n) => (group.kind === 'section' ? n.sectionId : n.stackId) === group.id);
}
export function bounds(nodes: Pick<CanvasNodeProjection, 'geometry'>[]) {
  const x = Math.min(...nodes.map((n) => n.geometry.x)) - 16,
    y = Math.min(...nodes.map((n) => n.geometry.y)) - 36;
  return {
    x,
    y,
    width: Math.max(...nodes.map((n) => n.geometry.x + n.geometry.width)) - x + 16,
    height: Math.max(...nodes.map((n) => n.geometry.y + n.geometry.height)) - y + 16,
    order: 0
  };
}
