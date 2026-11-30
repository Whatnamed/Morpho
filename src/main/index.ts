import { app, BrowserWindow, ipcMain, protocol, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { Backend } from './backend';
import { assetStatus, isTrustedFrame } from './security';
import { channels, ConnectionState, EmptyRequest, RuntimeInfo } from '../shared/contracts';

protocol.registerSchemesAsPrivileged([{ scheme: 'morpho-asset', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true
} }]);
const backend = new Backend();
let window: BrowserWindow | undefined;
let quitting = false;
const entry = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  ? new URL(process.env.ELECTRON_RENDERER_URL).href
  : new URL('../renderer/index.html', import.meta.url).href;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.whenReady().then(async () => {
    const workbench = session.fromPartition('persist:morpho-workbench');
    workbench.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    workbench.setPermissionCheckHandler(() => false);
    workbench.protocol.handle('morpho-asset', (request) => new Response(null, { status: assetStatus(request.url) }));
    const devOrigin = new URL(entry).origin;
    const csp = app.isPackaged || !process.env.ELECTRON_RENDERER_URL
      ? "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' morpho-asset:; connect-src morpho-asset:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'"
      : `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' morpho-asset:; connect-src ${devOrigin} ${devOrigin.replace('http:', 'ws:')} morpho-asset:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
    workbench.webRequest.onHeadersReceived((details, callback) => callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] }
    }));
    window = new BrowserWindow({
      width: 900, height: 600, title: 'Morpho', backgroundColor: '#f7f7f5',
      webPreferences: {
        session: workbench, preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
        sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false
      }
    });
    window.setMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
    for (const channel of [channels.state, channels.runtime, channels.reconnect]) {
      ipcMain.handle(channel, async (event, input: unknown) => {
        if (!window || !isTrustedFrame(event.sender.id, window.webContents.id, event.senderFrame, entry)) throw new Error('Untrusted IPC sender');
        EmptyRequest.parse(input);
        if (channel === channels.runtime) return RuntimeInfo.parse(await backend.runtime());
        if (channel === channels.reconnect) await backend.connect();
        return ConnectionState.parse(backend.state);
      });
    }
    backend.on('state', (state: ConnectionState) => {
      if (window && !window.isDestroyed() && window.webContents.mainFrame.url === entry) window.webContents.send(channels.changed, state);
    });
    await window.loadURL(entry);
    backend.connect().catch((error: unknown) => console.error('Backend connection failed:', error));
  }).catch((error: unknown) => { console.error(error); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    backend.stop().catch((error: unknown) => console.error('Backend shutdown failed:', error)).finally(() => app.quit());
  });
}
