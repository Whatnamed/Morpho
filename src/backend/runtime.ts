import { fileURLToPath } from 'node:url';
import { RuntimeInfo } from '../shared/contracts';

export function getRuntime(probe?: RuntimeInfo['probe']): RuntimeInfo {
  return RuntimeInfo.parse({
    pid: process.pid, node: process.versions.node, electron: process.versions.electron ?? 'node',
    entry: fileURLToPath(import.meta.url), ...(probe ? { probe } : {})
  });
}
