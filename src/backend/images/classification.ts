import type { DesignClassification, WorkspaceObject } from '../../shared/projects';
import { matrixAxes } from '../../shared/matrix';

export function generationClassification(explicit?: DesignClassification, source?: WorkspaceObject): DesignClassification | undefined {
  const intent:DesignClassification = {};
  for (const axis of matrixAxes) {
    const name = explicit?.[axis]?.trim() || (axis==='route' ? source?.attributes?.route?.trim() : undefined);
    if (name) intent[axis] = name;
  }
  return Object.keys(intent).length ? intent : undefined;
}
