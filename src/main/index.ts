import { AssetRequest, type AssetResult } from '../shared/assets';
import { z } from 'zod';
import { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, session, shell, net } from 'electron';
import { statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Backend } from './backend';
import { assetStatus, classifyClipboardText, isSafeExternalUrl, isSupportedMaterialExtension, isTrustedFrame } from './security';
import { channels, ConnectionState, EmptyRequest, PasteResult, RuntimeInfo } from '../shared/contracts';
import { Change, ProjectRequest } from '../shared/projects';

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
    workbench.protocol.handle('morpho-asset', async request => {
      if (assetStatus(request.url) === 400) return new Response(null, { status: 400 });
      if (!window || window.webContents.mainFrame.url !== entry) return new Response(null, {status:403});
      const url = new URL(request.url), [projectId, id, page] = url.pathname.slice(1).split('/');
      if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(id).success) return new Response(null,{status:403});
      const result = await backend.asset({ type:'resolve',projectId,source:{kind:url.hostname.startsWith('file-') ? 'file' : url.hostname.startsWith('frozen-') ? 'frozen' : 'asset',id},variant:url.hostname.endsWith('page') ? 'page' : url.hostname.endsWith('thumb') ? 'thumb' : 'original',page:Number(page ?? 1) }).catch(() => null);
      if (!result?.ok || !result.value.path) return new Response(null,{status:403});
      const response = await net.fetch(pathToFileURL(result.value.path).href);
      const headers = new Headers(response.headers); headers.set('Access-Control-Allow-Origin','*'); headers.set('Cache-Control','no-store');
      return new Response(response.body,{status:response.status,headers});
    });
    const devOrigin = new URL(entry).origin;
    const csp = app.isPackaged || !process.env.ELECTRON_RENDERER_URL
      ? "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' morpho-asset:; connect-src morpho-asset:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'"
      : `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' morpho-asset:; connect-src ${devOrigin} ${devOrigin.replace('http:', 'ws:')} morpho-asset:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
    workbench.webRequest.onHeadersReceived((details, callback) => callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] }
    }));
    window = new BrowserWindow({
      width: 1280, height: 800, minWidth: 900, minHeight: 600, title: 'Morpho', backgroundColor: '#f7f7f5',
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
    const directories = new Set<string>();
    function trusted(event: Electron.IpcMainInvokeEvent) {
      if (!window || !isTrustedFrame(event.sender.id, window.webContents.id, event.senderFrame, entry)) throw new Error('Untrusted IPC sender');
    }
    ipcMain.handle(channels.directory, async (event, input: unknown) => {
      trusted(event); EmptyRequest.parse(input);
      const result = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'] });
      const directory = result.canceled ? null : result.filePaths[0] ?? null;
      if (directory) directories.add(directory);
      return directory;
    });
    ipcMain.handle(channels.asset, async (event, input: unknown) => {
      trusted(event); const request = AssetRequest.parse(input);
      if (request.type === 'import' || request.type === 'resolve') throw new Error('Host-only file capability');
      return backend.asset(request);
    });
    ipcMain.handle(channels.importFiles, async (event, input: unknown) => {
      trusted(event); const projectId = z.uuid().parse(input);
      const selected = await dialog.showOpenDialog(window!, { properties:['openFile','multiSelections'], filters:[{name:'资料',extensions:['png','jpg','jpeg','webp','tiff','gif','avif','pdf','md']}] });
      const results: AssetResult[] = [];
      for (const path of selected.canceled ? [] : selected.filePaths) results.push(await backend.asset({type:'import',projectId,path}));
      return results;
    });
    const DroppedImport = z.strictObject({ projectId: z.uuid(), paths: z.array(z.string().min(1)).min(1).max(50) });
    ipcMain.handle(channels.importDropped, async (event, input: unknown) => {
      trusted(event);
      const { projectId, paths } = DroppedImport.parse(input);
      const results: AssetResult[] = [];
      for (const filePath of paths) {
        if (!isSupportedMaterialExtension(filePath)) {
          results.push({ ok: false, error: `${basename(filePath)}: 不支持的文件类型` });
          continue;
        }
        if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
          results.push({ ok: false, error: `${basename(filePath)}: 不是有效文件` });
          continue;
        }
        results.push(await backend.asset({ type: 'import', projectId, path: filePath }));
      }
      return results;
    });
    ipcMain.handle(channels.pasteClipboard, async (event, input: unknown) => {
      trusted(event);
      const projectId = z.uuid().parse(input);
      const items = await clipboard.read();
      const supportedImageMimes: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'image/tiff': '.tiff',
        'image/avif': '.avif'
      };
      for (const item of items) {
        const mime = item.types.find(type => type in supportedImageMimes);
        if (mime) {
          const blob = await item.getType(mime);
          if (blob instanceof Blob && blob.size > 0) {
            const tempDir = await mkdtemp(join(tmpdir(), 'morpho-paste-'));
            const tempPath = join(tempDir, `pasted-image${supportedImageMimes[mime]}`);
            try {
              await writeFile(tempPath, Buffer.from(await blob.arrayBuffer()));
              const result = await backend.asset({ type: 'import', projectId, path: tempPath });
              return PasteResult.parse({ kind: 'image', result });
            } finally {
              await rm(tempDir, { recursive: true, force: true });
            }
          }
        }
      }
      return PasteResult.parse(classifyClipboardText(await clipboard.readText()));
    });
    ipcMain.handle(channels.openExternal, async (event, input: unknown) => {
      trusted(event);
      const raw = z.url().parse(input);
      if (!isSafeExternalUrl(raw)) throw new Error('Only http(s) URLs are allowed');
      await shell.openExternal(new URL(raw).href);
    });
    ipcMain.handle(channels.project, async (event, input: unknown) => {
      trusted(event);
      const request = ProjectRequest.parse(input);
      for (const field of ['parent', 'path', 'directory'] as const) if (field in request && !directories.has(request[field as keyof typeof request] as string)) throw new Error('Directory has not been selected or registered');
      const result = await backend.project(request);
      if (result.ok) {
        for (const item of result.value.catalog ?? []) directories.add(item.path);
        if (result.value.project) directories.add(result.value.project.path);
      }
      return result;
    });
    backend.on('project-change', (change: Change) => {
      if (window && !window.isDestroyed() && window.webContents.mainFrame.url === entry) window.webContents.send(channels.projectChanged, change);
    });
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
