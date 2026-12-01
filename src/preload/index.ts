import { AssetRequest, AssetResult } from '../shared/assets';
import { contextBridge, ipcRenderer } from 'electron';
import { channels, ConnectionState, EmptyRequest, RuntimeInfo, type DesktopApi } from '../shared/contracts';
import { z } from 'zod';
import { Change, ProjectRequest, ProjectResult } from '../shared/projects';

const api: DesktopApi = {
  asset: async input => AssetResult.parse(await ipcRenderer.invoke(channels.asset, AssetRequest.parse(input))),
  importFiles: async projectId => z.array(AssetResult).parse(await ipcRenderer.invoke(channels.importFiles, z.uuid().parse(projectId))),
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
