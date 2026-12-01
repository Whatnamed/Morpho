import { AssetRequest, AssetResult } from '../shared/assets';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { channels, ConnectionState, EmptyRequest, PasteResult, RuntimeInfo, type DesktopApi } from '../shared/contracts';
import { z } from 'zod';
import { Change, ProjectRequest, ProjectResult } from '../shared/projects';

// Only OS-backed File objects observed in a browser-trusted drop event receive host paths.
const trustedDroppedPaths = new WeakMap<File, string>();
window.addEventListener('drop', (event) => {
  if (!event.isTrusted || !event.dataTransfer?.files.length) return;
  for (const file of Array.from(event.dataTransfer.files)) {
    const resolved = webUtils.getPathForFile(file);
    if (resolved) trustedDroppedPaths.set(file, resolved);
  }
}, true);

const api: DesktopApi = {
  asset: async input => AssetResult.parse(await ipcRenderer.invoke(channels.asset, AssetRequest.parse(input))),
  importFiles: async projectId => z.array(AssetResult).parse(await ipcRenderer.invoke(channels.importFiles, z.uuid().parse(projectId))),
  importDroppedFiles: async (projectId, files) => {
    const id = z.uuid().parse(projectId);
    if (!Array.isArray(files) || files.length === 0 || files.length > 50) throw new Error('No dropped files provided');
    const paths: string[] = [];
    for (const file of files) {
      if (!(file instanceof File)) throw new Error('Dropped item must be a real File');
      const resolved = trustedDroppedPaths.get(file);
      if (!resolved) throw new Error('Unauthorized file drop source');
      trustedDroppedPaths.delete(file);
      paths.push(resolved);
    }
    return z.array(AssetResult).parse(await ipcRenderer.invoke(channels.importDropped, { projectId: id, paths }));
  },
  pasteClipboard: async projectId => PasteResult.parse(await ipcRenderer.invoke(channels.pasteClipboard, z.uuid().parse(projectId))),
  openExternal: async url => { await ipcRenderer.invoke(channels.openExternal, z.url().parse(url)); },
  getState: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.state, EmptyRequest.parse({}))),
  getRuntime: async () => RuntimeInfo.parse(await ipcRenderer.invoke(channels.runtime, EmptyRequest.parse({}))),
  reconnect: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.reconnect, EmptyRequest.parse({}))),
  project: async input => ProjectResult.parse(await ipcRenderer.invoke(channels.project, ProjectRequest.parse(input))),
  chooseDirectory: async () => z.string().nullable().parse(await ipcRenderer.invoke(channels.directory, {})),
  onProjectChange(listener) {
    const receive = (_event: unknown, value: unknown) => listener(Change.parse(value));
    ipcRenderer.on(channels.projectChanged, receive);
    return () => { ipcRenderer.removeListener(channels.projectChanged, receive); };
  },
  onState(listener) {
    const receive = (_event: unknown, value: unknown) => listener(ConnectionState.parse(value));
    ipcRenderer.on(channels.changed, receive);
    return () => { ipcRenderer.removeListener(channels.changed, receive); };
  }
};
contextBridge.exposeInMainWorld('morpho', api);
