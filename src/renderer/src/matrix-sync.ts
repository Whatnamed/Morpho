import type { MatrixCommand, MatrixProjection, MatrixViewState, ProjectResult } from '../../shared/projects';

function matrixResult(result: ProjectResult) {
  if (!result.ok) throw new Error(result.error.message);
  const {matrix,matrixView} = result.value;
  if (!matrix) throw new Error('矩阵响应缺少投影。');
  return {matrix,matrixView};
}

export async function requestMatrixCommand(bridge: Pick<typeof window.morpho,'project'>, projectId: string, command: MatrixCommand) {
  return matrixResult(await bridge.project({type:'matrixCommand',projectId,command})).matrix;
}

// One subscription per active, ready project. The workspace sequence describes
// the commits visible in the response, independently of request/arrival order.
export function subscribeMatrix(
  projectId: string,
  bridge: Pick<typeof window.morpho,'project'|'onProjectChange'>,
  publish: (matrix: MatrixProjection) => void,
  loadView: (view: MatrixViewState|null) => void,
  report: (error: string) => void
) {
  let closed = false, reading = false, commands = 0, accepted = -1;
  let workspaceId: string|undefined, timer: ReturnType<typeof setTimeout>|undefined;
  const observed = new Map<string,number>();
  let noticeCount = 0;
  const pending = () => workspaceId ? (observed.get(workspaceId) ?? -1) > accepted : observed.size > 0;
  const accept = (matrix: MatrixProjection) => {
    if (closed) return;
    const {workspaceId:source,sequence} = matrix.version;
    workspaceId ??= source;
    if (source !== workspaceId || sequence <= accepted || sequence < (observed.get(source) ?? -1)) return;
    accepted = sequence;
    publish(matrix);
  };
  const schedule = () => {
    if (closed || reading || commands || timer || !pending()) return;
    timer = setTimeout(()=>{
      timer = undefined;
      if (!closed && !commands && pending()) void read();
    },80);
  };
  const read = async () => {
    reading = true;
    const observedAtStart = noticeCount;
    let failed = false;
    try {
      const {matrix,matrixView} = matrixResult(await bridge.project({type:'matrix',projectId}));
      if (closed) return;
      accept(matrix);
      if (matrix.version.workspaceId === workspaceId) loadView(matrixView ?? null);
    } catch (error) {
      failed = true;
      if (!closed) report(String(error));
    } finally {
      reading = false;
      // A failed read alone does not start a retry loop. A change seen while it
      // was pending still gets a chance to request a newer snapshot.
      if (!failed || observedAtStart !== noticeCount) schedule();
    }
  };
  const off = bridge.onProjectChange(({projectId:id,matrixVersion})=>{
    if (closed || id!==projectId || !matrixVersion) return;
    const {workspaceId:source,sequence} = matrixVersion;
    if (workspaceId && source !== workspaceId) return;
    if (sequence <= (observed.get(source) ?? -1)) return;
    observed.set(source,sequence);
    noticeCount++;
    schedule();
  });
  void read();
  return {
    async command(command: MatrixCommand) {
      commands++;
      try {
        const matrix = await requestMatrixCommand(bridge,projectId,command);
        accept(matrix);
        return matrix;
      } finally {
        commands--;
        schedule();
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      off();
    }
  };
}
