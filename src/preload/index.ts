import { contextBridge, ipcRenderer } from 'electron';
import { channels, ConnectionState, EmptyRequest, RuntimeInfo, type DesktopApi } from '../shared/contracts';

const api: DesktopApi = {
  getState: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.state, EmptyRequest.parse({}))),
  getRuntime: async () => RuntimeInfo.parse(await ipcRenderer.invoke(channels.runtime, EmptyRequest.parse({}))),
  reconnect: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.reconnect, EmptyRequest.parse({}))),
  onState(listener) {
    const receive = (_event: unknown, value: unknown) => listener(ConnectionState.parse(value));
    ipcRenderer.on(channels.changed, receive);
    return () => { ipcRenderer.removeListener(channels.changed, receive); };
  }
};
contextBridge.exposeInMainWorld('morpho', api);
