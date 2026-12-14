import { isImageProtocol } from '../shared/model-config';
import { Workbenches } from './workbenches';
import { selectionAction } from './delivery-preview';
import { BackupAction, type BackupResult } from '../shared/backup';
import { exportName } from '../backend/delivery/export-files';
import { desktopExport, rememberExport, showExport } from './delivery-export';
import { DesktopExport } from '../shared/exports';
import { createHash, randomUUID } from 'node:crypto';
import { ImageRequest, type ImageEvent } from '../shared/images';
import { SessionRequest, type SessionEvent } from '../shared/sessions';
import { AssetRequest, type AssetResult, type Source } from '../shared/assets';
import { SearchRequest } from '../shared/search';
import { defaultAppearance, PreferencesRequest, type PreferencesResult, type StartupTabs } from '../shared/preferences';
import { AppPreferencesService } from '../backend/config/app-preferences';
import { appBackground, appDiagnostics, applyAppearance, pickAvatar, workbenchPartition } from './app-preferences';
import { MemoryRequest, type MemoryChangeEvent } from '../shared/memory';
import { SkillManagementRequest, SkillOpenRequest, SkillRequest, type SkillChangeEvent, type SkillOpenResult } from '../shared/skills';
import { documentFormats, documentMime } from '../shared/documents';
import { z } from 'zod';
import { app, BrowserWindow, ClipboardItem, clipboard, dialog, ipcMain, protocol, safeStorage, session, shell, net } from 'electron';
import { createReadStream, lstatSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Backend } from './backend';
import { assetStatus, classifyClipboardText, isSafeExternalUrl, isSupportedMaterialExtension, isTrustedFrame, materialExtensions } from './security';
import { SelectionAction, CanvasClipboard, channels, ConnectionState, DesktopProjectAction, EmptyRequest, PasteResult, RuntimeInfo, SettingsAction, type SettingsScope, type SettingsLocation, type SettingsNotice, type ProjectEntries, type SaveStatus } from '../shared/contracts';
import { MAX_BATCH_ACTIONS, Change, ProjectRequest, type ProjectResult } from '../shared/projects';
import { CredentialRequest, type DiagnosticEvent, type ModelConfig, ModelRequest, ModelResult, tavily } from '../shared/model-config';
import { Credentials } from './credentials';
import { openCredentialWindow } from './credential-window';
import { traceDirectory } from '../backend/models/debug-traces';
import { pathKey } from '../backend/storage/project-paths';
import { defaultProjectLocation, entryArguments, registerProjectAssociation, safeTrashTarget, syncFolder } from './project-desktop';

protocol.registerSchemesAsPrivileged([{ scheme: 'morpho-asset', privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true
} },{scheme:'morpho-delivery',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}]);
const dataDirectory = process.env.MORPHO_DATA_DIRECTORY ?? join(homedir(), '.morpho');
const credentials = new Credentials(dataDirectory, {
  available: () => safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
  encrypt: value => safeStorage.encryptString(value),
  decrypt: value => safeStorage.decryptString(value)
});
const backend = new Backend(async input => {
  if (input.type === 'credential') return { kind: 'credential', ...credentials.resolve(input.provider) };
  if (input.type === 'searchCredential') return { kind: 'credential', ...credentials.resolve(tavily) };
  if (input.type === 'trashProject') {
    try { await safeTrashTarget(input.path, dataDirectory); await shell.trashItem(input.path); return { kind: 'trash' }; }
    catch (error) { return { kind: 'trash', error: '无法将项目移到系统回收站：' + String(error) }; }
  }
  return { kind: 'proxy', route: await session.fromPartition('morpho-model-network').resolveProxy(input.url) };
});
const documentCopies = new Map<string,string>();
async function removeDocumentCopy(path: string, directory: string) {
  await unlink(path).catch(()=>{});
  await rmdir(directory).catch(()=>{});
  documentCopies.delete(path);
}
async function openDocumentCopy(projectId:string,source:Source,version?:string):Promise<AssetResult> {
  if (!version) {
    const read=await backend.asset({type:'document',projectId,source});
    if (!read.ok) return read;
    version=read.value.document?.version;
    if (!version) return {ok:false,error:'无可打开的文档。'};
  }
  const result = await backend.asset({type:'openDocumentExternal',projectId,source,version});
  if (!result.ok) return result;
  const extension = documentFormats.find(ext=>documentMime(ext)===result.value.metadata?.mime);
  if (!extension || !result.value.path) return {ok:false,error:'无可打开的文档。'};
  const directory = await mkdtemp(join(tmpdir(),'morpho-document-'));
  const name = basename(result.value.documentName ?? '文档',extname(result.value.documentName ?? '')).slice(0,120);
  const path = join(directory,`${name.replace(/[<>:"/\\|?*]/g,'_')}.${extension}`);
  documentCopies.set(path,directory);
  try {
    await copyFile(result.value.path,path);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    if (hash.digest('hex')!==version) throw new Error('原文版本已变化，请重新打开阅读。');
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
    return {ok:true,value:{notice:'已在系统应用打开当前所读版本的临时副本。'}};
  } catch (error) {
    await removeDocumentCopy(path,directory);
    return {ok:false,error:error instanceof Error?error.message:String(error)};
  }
}
const entry = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  ? new URL(process.env.ELECTRON_RENDERER_URL).href
  : new URL('../renderer/index.html', import.meta.url).href;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const appPreferences = new AppPreferencesService(dataDirectory);
  let appearance = defaultAppearance;
  const text = (zh: string, en: string) => appearance.locale === 'en' ? en : zh;
  const windows = new Workbenches(backend, entry, text);
  let restore: StartupTabs | undefined;
  let initialWindow: BrowserWindow | undefined;
  let settingsWindow: BrowserWindow | undefined;
  const edits = new Map<SettingsScope, { dirty: boolean; saving: boolean }>();
  const savingSettings = () => [...edits.values()].some(edit => edit.saving);
  function settingsRisks() {
    const labels: Record<SettingsScope,string> = {
      profile:text('个人资料','Profile'), navigation:text('画布导航','Canvas navigation'),
      shortcuts:text('快捷键','Shortcuts'), instructions:text('全局自定义指令','Custom instructions'),
      defaults:text('默认角色','Default roles'), network:text('网络代理','Proxy'),
      provider:text('服务商','Provider'), model:text('模型档案','Model profile'), configuration:text('模型设置','Model settings')
    };
    return [...edits].filter(([,edit]) => edit.dirty).map(([scope]) =>
      text(labels[scope]+'有未保存的编辑','Unsaved changes to '+labels[scope]));
  }
  const pendingEntries = entryArguments(process.argv.slice(app.isPackaged ? 1 : 2));
  app.on('second-instance', (_event, commandLine) => {
    const entries = entryArguments(commandLine.slice(app.isPackaged ? 1 : 2));
    pendingEntries.push(...entries);
    if (app.isReady()) void windows.run(() => windows.systemEntry(!!entries.length)).catch(console.error);
  });
  app.whenReady().then(async () => {
    try {
      const config = appPreferences.readGlobal();
      appearance = config.appearance;
      if (config.startup === 'restore') restore = config.startupTabs;
    } catch (error) { console.error(String(error)); }
    applyAppearance(appearance);
    const workbench = session.fromPartition(workbenchPartition);
    workbench.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    workbench.setPermissionCheckHandler(() => false);
    workbench.protocol.handle('morpho-asset', async request => {
      if (assetStatus(request.url) === 400) return new Response(null, { status: 400 });
      if (!windows.hasTrustedWindow()) return new Response(null, {status:403});
      const url = new URL(request.url), [projectId, id, page] = url.pathname.slice(1).split('/');
      if (url.hostname === 'cover') {
        if (!z.uuid().safeParse(projectId).success) return new Response(null, { status: 403 });
        const result = await backend.project({ type: 'cover', projectId, revision: id }).catch(() => null);
        if (!result?.ok || !result.value.coverData) return new Response(null, { status: 404 });
        return new Response(Uint8Array.from(Buffer.from(result.value.coverData, 'base64')), {
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }
        });
      }
      if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(id).success) return new Response(null,{status:403});
      const result = await backend.asset({ type:'resolve',projectId,source:{kind:url.hostname.startsWith('file-') ? 'file' : url.hostname.startsWith('frozen-') ? 'frozen' : 'asset',id},variant:url.hostname.endsWith('page') ? 'page' : url.hostname.endsWith('thumb') ? 'thumb' : 'original',page:Number(page ?? 1) }).catch(() => null);
      if (!result?.ok || !result.value.path) return new Response(null,{status:403});
      if (url.hostname.endsWith('original') && !/\.(?:png|jpe?g|webp|tiff?|avif|gif|md|pdf)$/i.test(result.value.path)) return new Response(null,{status:403});
      const response = await net.fetch(pathToFileURL(result.value.path).href);
      const headers = new Headers(response.headers); headers.set('Access-Control-Allow-Origin','*'); headers.set('Cache-Control','no-store');
      return new Response(response.body,{status:response.status,headers});
    });
    const devOrigin = new URL(entry).origin;
    const csp = app.isPackaged || !process.env.ELECTRON_RENDERER_URL
      ? "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: morpho-asset:; connect-src morpho-asset:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'"
      : `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: morpho-asset:; connect-src ${devOrigin} ${devOrigin.replace('http:', 'ws:')} morpho-asset:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'`;
    workbench.webRequest.onHeadersReceived((details, callback) => callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] }
    }));
    const settingsEntry = entry + '#settings';
    let settingsSource: BrowserWindow | undefined;
    function settingsOwner() {
      return settingsSource && !settingsSource.isDestroyed() ? settingsSource : windows.current();
    }
    let settingsLocation: SettingsLocation = { section: 'general', editProfile: false };
    let openSkillsOnClose = false;
    const settingsRequests = new Set<string>();
    const settingsSession = session.fromPartition('morpho-settings');
    settingsSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    settingsSession.setPermissionCheckHandler(() => false);
    settingsSession.webRequest.onHeadersReceived((details, callback) => callback({
      responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp.replaceAll(' morpho-asset:', '')] }
    }));
    function sendTo(target: BrowserWindow | undefined, url: string, channel: string, ...args: unknown[]) {
      if (target && !target.isDestroyed() && target.webContents.mainFrame.url === url) target.webContents.send(channel, ...args);
    }
    function notify(notice: SettingsNotice) {
      windows.broadcast(channels.settingsNotice, notice);
      sendTo(settingsWindow, settingsEntry, channels.settingsNotice, notice);
    }
    function isSettings(event: Electron.IpcMainInvokeEvent) {
      return settingsWindow && !settingsWindow.isDestroyed() &&
        isTrustedFrame(event.sender.id, settingsWindow.webContents.id, event.senderFrame, settingsEntry);
    }
    ipcMain.handle(channels.settingsWindow, async (event, input: unknown) => {
      const action = SettingsAction.parse(input);
      if (action.type === 'open') {
        settingsSource = trusted(event);
        settingsLocation = { section: action.section ?? settingsLocation.section, editProfile: !!action.editProfile };
        if (settingsWindow && !settingsWindow.isDestroyed()) {
          sendTo(settingsWindow, settingsEntry, channels.settingsSection, settingsLocation);
          if (settingsWindow.isMinimized()) settingsWindow.restore();
          settingsWindow.focus();
          return;
        }
        const child = new BrowserWindow({
          width: 930, height: 760, minWidth: 540, minHeight: 500, show: false,
          title: appearance.locale === 'en' ? 'Morpho Settings' : 'Morpho 设置', backgroundColor: appBackground(),
          webPreferences: {
            session: settingsSession, preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
            sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false
          }
        });
        settingsWindow = child;
        child.setMenu(null);
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        child.webContents.on('will-navigate', event => event.preventDefault());
        child.webContents.on('will-frame-navigate', event => event.preventDefault());
        child.on('close', event => {
          if (savingSettings()) { openSkillsOnClose = false; event.preventDefault(); return; }
          const risks = settingsRisks();
          if (!risks.length) return;
          const en = appearance.locale === 'en';
          if (dialog.showMessageBoxSync(child, { type: 'warning', message: risks.join('\n'),
            buttons: en ? ['Keep editing', 'Discard changes'] : ['继续编辑', '放弃修改'],
            defaultId: 0, cancelId: 0, noLink: true }) !== 1) { openSkillsOnClose = false; event.preventDefault(); }
        });
        child.once('closed', () => {
          settingsWindow = undefined;
          edits.clear();
          const owner = settingsOwner();
          settingsSource = undefined;
          if (owner) {
            if (owner.isMinimized()) owner.restore();
            owner.focus();
            if (openSkillsOnClose) sendTo(owner, entry, channels.settingsNotice, 'skills');
          }
          openSkillsOnClose = false;
          for (const requestId of settingsRequests) void backend.model({ type: 'cancel', requestId }).catch(() => {});
          settingsRequests.clear();
        });
        try { await child.loadURL(settingsEntry); if (!child.isDestroyed()) child.show(); }
        catch (error) { if (!child.isDestroyed()) child.destroy(); throw error; }
      } else {
        if (!isSettings(event)) throw new Error('Untrusted settings sender');
        if (action.type === 'section') return settingsLocation;
        if (action.type === 'editing') {
          if (action.dirty || action.saving) edits.set(action.scope, action);
          else edits.delete(action.scope);
          return;
        }
        openSkillsOnClose = action.type === 'skills';
        settingsWindow?.close();
      }
    });
    for (const channel of [channels.state, channels.runtime, channels.reconnect]) {
      ipcMain.handle(channel, async (event, input: unknown) => {
        if (channel !== channels.state || !isSettings(event)) trusted(event);
        EmptyRequest.parse(input);
        if (channel === channels.runtime) return RuntimeInfo.parse(await backend.runtime());
        if (channel === channels.reconnect) await backend.connect();
        return ConnectionState.parse(backend.state);
      });
    }
    const directories = new Set<string>();
    const trusted = (event: Electron.IpcMainInvokeEvent) => windows.trusted(event);
    function owned<T extends { projectId?: string }>(event: Electron.IpcMainInvokeEvent, request: T) {
      const window = trusted(event);
      if (request.projectId) windows.requireOwner(window, request.projectId);
      return request;
    }
    let suggestedParent: Promise<string> | undefined;
    const canRegisterAssociation = process.platform === 'win32' && app.isPackaged && !process.env.MORPHO_DATA_DIRECTORY;
    async function projectLocation() {
      const result = await backend.preferences({ type: 'getGlobal' });
      if (!result.ok) throw new Error(result.error.message);
      let defaultParent = result.value.projectParent;
      if (!defaultParent) {
        const suggested = await (suggestedParent ??= defaultProjectLocation(dataDirectory));
        const saved = await backend.preferences({ type: 'setProjectParent', parent: suggested, onlyIfUnset: true });
        if (!saved.ok) throw new Error(saved.error.message);
        defaultParent = saved.value.projectParent ?? suggested;
      }
      return { parent: defaultParent, sampleCreated: result.value.sampleCreated, syncWarning: syncFolder(defaultParent), canRegisterAssociation };
    }
    async function ensureProjectParent(parent: string) {
      const location = await projectLocation();
      if (parent !== location.parent && !directories.has(parent)) throw new Error('Directory has not been selected or authorized');
      if (parent === location.parent) await mkdir(parent, { recursive: true });
      if (!(await lstat(parent)).isDirectory()) throw new Error('保存位置必须是真实目录。');
    }
    function successful(result: ProjectResult) {
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    }
    function remember(result: ProjectResult) {
      if (result.ok) {
        for (const item of result.value.catalog ?? []) directories.add(item.path);
        if (result.value.project) directories.add(result.value.project.path);
      }
      return result;
    }
    function withStatus(config: ModelConfig): ModelResult {
      return { kind: 'settings', settings: { config, credentials: Object.fromEntries(
        config.providers.map(provider => [provider.id, credentials.resolve(provider).status])
      ), searchCredential: credentials.resolve(tavily).status } };
    }
    async function settings(): Promise<ModelResult> {
      const result = await backend.model({ type: 'get' });
      return result.kind === 'config' ? withStatus(result.config) : result;
    }
    let credentialWindowOpen = false;
    let mutation: Promise<unknown> = Promise.resolve();
    function serialize<T>(run: () => Promise<T>): Promise<T> {
      const next = mutation.then(run);
      mutation = next.catch(() => undefined);
      return next;
    }
    ipcMain.handle(channels.model, async (event, input: unknown) => {
      const request = ModelRequest.parse(input);
      const inSettings = isSettings(event);
      if (!inSettings) {
        trusted(event);
        if (request.type !== 'get') throw new Error('Use the settings window to change or test model connections');
      }
      if (request.type === 'get') return settings();
      if (request.type === 'checkImageRecovery') throw new Error('Host-only recovery check');
      const id = request.type === 'diagnose' ? request.diagnostic.requestId :
        request.type === 'listModels' || request.type === 'testSearch' ? request.requestId : undefined;
      if (id) {
        if (settingsRequests.has(id)) return { kind: 'error', code: 'duplicate', message: '请求标识已在使用。' };
        settingsRequests.add(id);
      }
      if (request.type === 'cancel' && !settingsRequests.has(request.requestId)) return { kind: 'ack' };
      if (request.type === 'provider' || request.type === 'deleteProvider') {
        return serialize(async () => {
          const before = await backend.model({ type: 'get' });
          if (before.kind !== 'config') return before;
          const result = await backend.model(request);
          if (result.kind !== 'config') return result;
          notify('models');
          const active = new Set(result.config.providers.map(provider => provider.credentialRef));
          for (const provider of before.config.providers) {
            if (active.has(provider.credentialRef)) continue;
            try { credentials.remove(provider.credentialRef); }
            catch { return { kind: 'error', code: 'credential-cleanup', message: '连接配置已保存，但旧加密凭证文件未能移除，请检查凭证目录权限。' }; }
          }
          return withStatus(result.config);
        });
      }
      try {
        const result = await backend.model(request);
        if (result.kind === 'config') {
          notify('models');
          return withStatus(result.config);
        }
        if (id && result.kind === 'error') settingsRequests.delete(id);
        return result;
      } finally {
        if (id && request.type !== 'diagnose') settingsRequests.delete(id);
      }
    });
    ipcMain.handle(channels.credential, async (event, input: unknown) => {
      if (!isSettings(event)) throw new Error('Untrusted settings sender');
      const owner = settingsWindow!;
      const request = CredentialRequest.parse(input);
      const config = await backend.model({ type: 'get' });
      if (config.kind !== 'config') return config;
      const provider = request.providerId === tavily.id ? tavily : config.config.providers.find(provider => provider.id === request.providerId);
      if (!provider) return { kind: 'error', code: 'invalid-provider', message: '服务商已移除。' };
      async function recoveryCheck() {
        if (!provider || provider.protocol === 'tavily' || !isImageProtocol(provider.protocol) || request.confirmRecovery) return { kind: 'ack' } as const;
        return backend.model({ type: 'checkImageRecovery', providerId: provider.id, credentialRef: provider.credentialRef });
      }
      const warning = await recoveryCheck();
      if (warning.kind !== 'ack') return warning;
      const apply = (action: () => void) => serialize(async () => {
        const current = await backend.model({ type: 'get' }).catch(() => null);
        if (owner.isDestroyed() || current?.kind !== 'config' || provider.protocol !== 'tavily' && !current.config.providers.some(item =>
          item.id === provider.id && item.credentialRef === provider.credentialRef && item.baseUrl === provider.baseUrl && item.protocol === provider.protocol)) {
          throw new Error('服务商连接已变更或不可用，请重新打开凭证入口。');
        }
        const warning = await recoveryCheck();
        if (warning.kind !== 'ack') throw new Error(warning.kind === 'error' ? warning.message : '请重新核对原图像任务。');
        if (owner.isDestroyed()) throw new Error('原设置窗口已关闭，请重新打开凭证入口。');
        action();
        notify('models');
      });
      if (request.action === 'delete') {
        try { await apply(() => credentials.remove(provider.credentialRef)); }
        catch (error) { return { kind: 'error', code: 'credential', message: (error as Error).message }; }
      } else if (!credentialWindowOpen) {
        credentialWindowOpen = true;
        try {
          if (!owner.isDestroyed()) await openCredentialWindow(owner, appearance.locale,
            submission => apply(() => credentials.save(provider, submission.key, submission.temporary)));
        } finally { credentialWindowOpen = false; }
      }
      return settings();
    });
    ipcMain.handle(channels.directory, async (event, input: unknown) => {
      const window = trusted(event); EmptyRequest.parse(input);
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
      const directory = result.canceled ? null : result.filePaths[0] ?? null;
      if (directory) directories.add(directory);
      return directory;
    });
    ipcMain.handle(channels.search, (event, input: unknown) => {
      return backend.search(owned(event, SearchRequest.parse(input)));
    });
    ipcMain.handle(channels.asset, async (event, input: unknown) => {
      const window = trusted(event); const request = AssetRequest.parse(input);
      windows.requireAssetOwner(window, request);
      if (request.type === 'import' || request.type === 'resolve' || request.type==='relinkExternal') throw new Error('Host-only file capability');
      if (request.type === 'copyDocumentSelection') {
        const result = await backend.asset({...request,type:'documentSelection'});
        if (!result.ok) return result;
        if (result.value.imageData) {
          const png = Uint8Array.from(Buffer.from(result.value.imageData,'base64'));
          await clipboard.write([new ClipboardItem({'image/png':new Blob([png],{type:'image/png'})})]);
        } else if (result.value.text) clipboard.writeText(result.value.text);
        else return {ok:false,error:'没有可复制的选区。'};
        return {ok:true,value:{notice:'已复制。'}};
      }
      if (request.type === 'openDocumentExternal') {
        return openDocumentCopy(request.projectId,request.source,request.version);
      }
      if (request.type==='chooseRelink') {
        const selected=await dialog.showOpenDialog(window,{properties:['openFile']});
        if (selected.canceled || !selected.filePaths[0]) return {ok:true,value:{cancelled:true}};
        windows.requireOwner(window, request.projectId);
        return backend.asset({type:'relinkExternal',projectId:request.projectId,fileId:request.fileId,path:selected.filePaths[0]});
      }
      if (request.type==='resourceShell') {
        const result=await backend.asset(request);
        if (!result.ok) return result;
        const path=result.value.path!;
        const info=await lstat(path).catch(()=>undefined);
        const actual=await realpath(path).catch(()=>null);
        if (!info || info.isSymbolicLink() || !actual || pathKey(actual)!==pathKey(path)) return {ok:false,error:'文件位置已变化，请刷新。'};
        if (request.action==='copy') { clipboard.writeText(path); return {ok:true,value:{notice:'已复制路径。'}}; }
        if (request.action==='open' && info.isFile() && !['.png','.jpg','.jpeg','.webp','.gif','.avif','.tiff','.txt','.xlsx',...documentFormats.map(ext=>'.'+ext)].includes(extname(path).toLowerCase())) {
          return {ok:false,error:'请从所在文件夹打开此类型，HTML 交付物可在 Morpho 中隔离预览。'};
        }
        const error=await shell.openPath(request.action==='directory' && info.isFile()?dirname(path):path);
        return error ? {ok:false,error} : {ok:true,value:{}};
      }
      return backend.asset(request);
    });
    ipcMain.handle(channels.importFiles, async (event, input: unknown) => {
      const window = trusted(event); const projectId = z.uuid().parse(input);
      windows.requireOwner(window, projectId);
      const selected = await dialog.showOpenDialog(window, {
        properties: ['openFile', 'multiSelections'], filters: [{ name: text('资料', 'Materials'), extensions: materialExtensions }]
      });
      if (selected.canceled) return [];
      if (selected.filePaths.length > MAX_BATCH_ACTIONS / 2) return [{ ok: false, error: `本次选中 ${selected.filePaths.length} 份文件，每次最多导入 ${MAX_BATCH_ACTIONS / 2} 份。` }];
      const results: AssetResult[] = [];
      for (const path of selected.filePaths) {
        windows.requireOwner(window, projectId);
        results.push(await backend.asset({type:'import',projectId,path}));
      }
      return results;
    });
    const DroppedImport = z.strictObject({ projectId: z.uuid(), paths: z.array(z.string().min(1)).min(1).max(MAX_BATCH_ACTIONS/2) });
    ipcMain.handle(channels.importDropped, async (event, input: unknown) => {
      const window = trusted(event);
      const { projectId, paths } = DroppedImport.parse(input);
      const results: AssetResult[] = [];
      for (const filePath of paths) {
        windows.requireOwner(window, projectId);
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
    ipcMain.handle(channels.selectionAction,async(event,input:unknown)=>{
      const window = trusted(event), request = SelectionAction.parse(input);
      windows.requireOwner(window, request.projectId);
      return selectionAction(backend, window, request, openDocumentCopy, text);
    });
    const clipboardMime = 'web application/x-morpho-canvas';
    ipcMain.handle(channels.copyCanvas, async (event,input:unknown) => {
      trusted(event);
      const bytes = JSON.stringify(CanvasClipboard.parse(input));
      await clipboard.write([new ClipboardItem({[clipboardMime]:new Blob([bytes],{type:'application/x-morpho-canvas'})})]);
    });
    ipcMain.handle(channels.pasteClipboard, async (event, input: unknown) => {
      const window = trusted(event);
      const projectId = z.uuid().parse(input);
      windows.requireOwner(window, projectId);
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
        if (item.types.includes(clipboardMime)) {
          const blob=await item.getType(clipboardMime);
          if (blob.size>1024*1024) throw new Error('剪贴板画布数据过大');
          return PasteResult.parse({kind:'canvas',value:JSON.parse(await blob.text())});
        }
        const mime = item.types.find(type => type in supportedImageMimes);
        if (mime) {
          const blob = await item.getType(mime);
          if (blob instanceof Blob && blob.size > 0) {
            const tempDir = await mkdtemp(join(tmpdir(), 'morpho-paste-'));
            const tempPath = join(tempDir, `pasted-image${supportedImageMimes[mime]}`);
            try {
              await writeFile(tempPath, Buffer.from(await blob.arrayBuffer()));
              windows.requireOwner(window, projectId);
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
      const window = trusted(event);
      const request = ProjectRequest.parse(input);
      if (request.type === 'cover' || request.type === 'folder' || request.type === 'sample' || request.type === 'setCover' && request.source !== null) {
        throw new Error('Use the dedicated host capability');
      }
      for (const field of ['path', 'directory'] as const) if (field in request && !directories.has(request[field as keyof typeof request] as string)) throw new Error('Directory has not been selected or registered');
      if (request.type === 'create') await ensureProjectParent(request.parent);
      return remember(await windows.project(window, request));
    });
    ipcMain.handle(channels.desktopProject, async (event, input: unknown) => {
      const action = DesktopProjectAction.parse(input);
      const inSettings = isSettings(event);
      if (inSettings && !['location', 'chooseLocation', 'sample', 'association'].includes(action.type))
        throw new Error('Project access is unavailable in settings');
      const owner = inSettings ? settingsWindow! : trusted(event);
      switch (action.type) {
        case 'ready': windows.ready(owner); return {};
        case 'move':
          await windows.runFor(owner, () => windows.move(owner, action.projectId, action.drop));
          return {};
        case 'openWindow':
          if (!directories.has(action.path)) throw new Error('Directory has not been selected or registered');
          await windows.runFor(owner, () => windows.openWindow(owner, action.path, action.projectId));
          return {};
        case 'location': {
          const { parent, syncWarning, canRegisterAssociation } = await projectLocation();
          return { parent, syncWarning, canRegisterAssociation };
        }
        case 'chooseLocation': {
          const selected = await dialog.showOpenDialog(owner, { properties: ['openDirectory', 'createDirectory'] });
          if (selected.canceled || !selected.filePaths[0]) return { cancelled: true };
          const parent = await realpath(selected.filePaths[0]);
          if (!(await lstat(parent)).isDirectory()) throw new Error('请选择真实目录。');
          const result = await backend.preferences({ type: 'setProjectParent', parent });
          if (!result.ok) throw new Error(result.error.message);
          directories.add(parent);
          notify('location');
          return { parent, syncWarning: syncFolder(parent), canRegisterAssociation };
        }
        case 'sample': {
          const location = await projectLocation();
          if (action.automatic && location.sampleCreated) return {};
          await ensureProjectParent(location.parent);
          successful(await backend.project({ type: 'sample', parent: location.parent, automatic: action.automatic }));
          if (!action.automatic && inSettings) notify('sample');
          return {};
        }
        case 'chooseCover': {
          const file = await dialog.showOpenDialog(owner, {
            properties: ['openFile'],
            filters: [{ name: text('图像', 'Images'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'tiff'] }]
          });
          if (file.canceled || !file.filePaths[0]) return { cancelled: true };
          const result = successful(await backend.project({ type: 'setCover', projectId: action.projectId, source: file.filePaths[0] }));
          windows.catalogChanged();
          if (result.catalogError) throw new Error(result.catalogError);
          return {};
        }
        case 'copyPath':
        case 'folder': {
          const result = successful(await backend.project({ type: 'folder', projectId: action.projectId }));
          if (action.type === 'copyPath') { clipboard.writeText(result.folder!); return {}; }
          const error = await shell.openPath(result.folder!);
          if (error) throw new Error('无法打开项目文件夹：' + error);
          return {};
        }
        case 'association': {
          if (!canRegisterAssociation) throw new Error('请在 Windows 的打包版 Morpho 中注册文件关联。');
          const { response } = await dialog.showMessageBox(owner, { type: 'question',
            message: text('将此 Morpho 注册为 .morpho 文件的可选应用？', 'Register this copy of Morpho for .morpho files?'),
            detail: process.execPath, buttons: [text('取消', 'Cancel'), text('注册并打开默认应用设置', 'Register and open default app settings')],
            defaultId: 0, cancelId: 0, noLink: true });
          if (response !== 1) return { cancelled: true };
          await registerProjectAssociation(process.execPath);
          await shell.openExternal('ms-settings:defaultapps?registeredAppUser=Morpho');
          return {};
        }
      }
    });
    ipcMain.handle(channels.droppedProject, async (event, input: unknown) => {
      trusted(event);
      const path = z.string().min(1).parse(input);
      if (!isAbsolute(path) || !(await lstat(path)).isDirectory()) throw new Error('请拖入真实的本地文件夹。');
      const root = await realpath(path);
      directories.add(root);
      return root;
    });
    ipcMain.handle(channels.takeEntries, event => {
      const window = trusted(event);
      const response: ProjectEntries = { results: [], restored: [], warnings: [] };
      if (windows.isPreparing(window)) return response;
      return windows.runFor(window, async () => {
        if (restore && window === initialWindow) {
          const snapshot = restore;
          restore = undefined;
          try { Object.assign(response, await windows.restoreTabs(window, snapshot)); }
          catch (error) { response.warnings.push(String(error)); }
        }
        for (const path of new Set(pendingEntries.splice(0))) {
          if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
            response.results.push({ ok: false, error: { code: 'invalid',
              message: text('找不到有效的 Morpho 入口文件：', 'Morpho entry file not found: ') + path } });
          } else {
            const result = remember(await windows.openEntry(window, path));
            response.results.push(result);
            if (result.ok && result.value.project) {
              const id = result.value.project.id;
              response.activeId = windows.owns(window, id) ? id : undefined;
            }
          }
        }
        return response;
      });
    });
    ipcMain.handle(channels.image,(event,input:unknown)=>{ return backend.image(owned(event, ImageRequest.parse(input))); });
    ipcMain.handle(channels.session,async (event,input:unknown) => {
      const result = await backend.session(owned(event, SessionRequest.parse(input)));
      if (result.kind !== 'copy') return result;
      clipboard.writeText(result.text);
      return { kind:'saved' };
    });
    const chosenAvatars = new WeakMap<Electron.WebContents, string>();
    ipcMain.handle(channels.preferences, async (event, input: unknown): Promise<PreferencesResult> => {
      const request = PreferencesRequest.parse(input);
      const fromSettings = isSettings(event);
      const window = fromSettings ? settingsWindow! : trusted(event);
      if ('projectId' in request) {
        if (fromSettings) throw new Error('Project preferences are unavailable in settings');
        windows.requireOwner(window, request.projectId);
      }
      const failed = (error: unknown): PreferencesResult => ({ ok: false, error: {
        code: 'storage', message: error instanceof Error ? error.message : String(error)
      } });
      if (request.type === 'pickAvatar') {
        try {
          const avatar = await pickAvatar(window, appearance.locale);
          if (avatar && !window.isDestroyed()) chosenAvatars.set(event.sender, avatar);
          return { ok: true, value: { avatar } };
        } catch (error) { return failed(error); }
      }
      if (request.type === 'setProfile' && request.profile.avatar && request.profile.avatar !== request.baselineProfile.avatar &&
        request.profile.avatar !== chosenAvatars.get(event.sender)) {
        return { ok: false, error: { code: 'invalid', message: '请先通过文件选择器选择头像。' } };
      }
      if (request.type === 'getDiagnostics' || request.type === 'clearAppCache') {
        if (!fromSettings) throw new Error('Use the settings window to manage application cache');
        try { return { ok: true, value: { diagnostics: await appDiagnostics(workbench, request.type === 'clearAppCache') } }; }
        catch (error) { return failed(error); }
      }
      if (request.type === 'setProjectParent') throw new Error('Use the directory picker to set the project location');
      if (request.type === 'getGlobal' && backend.state.status !== 'ready') return appPreferences.request(request);
      if (request.type !== 'openDebugTraces') {
        const result = await backend.preferences(request);
        if (result.ok && (request.type === 'setLocale' || request.type === 'setTheme')) {
          // Reread the current committed pair. Requests from different windows may overlap.
          appearance = appPreferences.readGlobal().appearance;
          applyAppearance(appearance);
          settingsWindow?.setTitle(appearance.locale === 'en' ? 'Morpho Settings' : 'Morpho 设置');
        }
        if (result.ok && request.type !== 'getGlobal' && !('projectId' in request)) notify('preferences');
        if (result.ok && request.type === 'setProjectInstructions') windows.catalogChanged();
        return result;
      }
      const path = join(dataDirectory, traceDirectory);
      try {
        const directory = lstatSync(path);
        if (directory.isDirectory() && !directory.isSymbolicLink() && !await shell.openPath(path)) return { ok: true, value: {} };
      } catch { /* The fixed directory first appears after a successful write. */ }
      return { ok: false, error: { code: 'storage', message: '无法打开调试目录。首次成功记录后会创建此目录。' } };
    });
    ipcMain.handle(channels.memory, (event, input: unknown) => {
      return backend.memory(owned(event, MemoryRequest.parse(input)));
    });
    const backupSources = new Map<string, string>();
    ipcMain.handle(channels.backup, async (event, raw: unknown): Promise<BackupResult> => {
      const window = trusted(event);
      const action = BackupAction.parse(raw);
      try {
        if (action.type === 'inspect') {
          const choice = await dialog.showOpenDialog(window, { title: text('选择项目备份', 'Choose project backup'),
            properties: ['openFile'], filters: [{ name: text('项目备份 ZIP', 'Project backup ZIP'), extensions: ['zip'] }] });
          if (choice.canceled || !choice.filePaths[0]) return { status: 'cancelled' };
          const source = choice.filePaths[0];
          const result = await backend.backup({ type: 'inspect', source });
          if (result.status !== 'inspected') return { status: 'failed', message: result.status === 'failed' ? result.message : '无法读取项目备份。' };
          const token = randomUUID();
          backupSources.set(token, source);
          if (backupSources.size > 16) backupSources.delete(backupSources.keys().next().value!);
          return { ...result, token };
        }
        if (action.type === 'location') {
          const location = await projectLocation();
          let parent = location.parent;
          if (action.choose) {
            const choice = await dialog.showOpenDialog(window, { title: text('选择保存位置', 'Choose save location'), properties: ['openDirectory', 'createDirectory'] });
            if (choice.canceled || !choice.filePaths[0]) return { status: 'cancelled' };
            parent = await realpath(choice.filePaths[0]);
            directories.add(parent);
          }
          const stem = exportName(action.name);
          let name = stem;
          for (let suffix = 2; (await lstat(join(parent, name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          })); suffix++) name = `${stem} (${suffix})`;
          return { status: 'location', parent, name };
        }
        return await windows.runFor(window, async (): Promise<BackupResult> => {
          const appData = app.getPath('userData');
          let result;
          if (action.type === 'backup') {
            const choice = await dialog.showSaveDialog(window, { title: text('保存项目备份', 'Save project backup'),
              defaultPath: exportName(action.name + text(' - 项目备份', ' - Project backup'), '.zip'),
              filters: [{ name: '项目备份 ZIP', extensions: ['zip'] }] });
            if (choice.canceled || !choice.filePath) return { status: 'cancelled' };
            const { projectId, includesChat } = action;
            await windows.beforeBackup(projectId);
            result = await backend.backup({ type: 'backup', projectId, includesChat, destination: choice.filePath, appData });
          } else {
            const source = action.type === 'restore' ? backupSources.get(action.token) : undefined;
            if (action.type === 'restore' && !source) throw new Error('请重新选择项目备份。');
            await ensureProjectParent(action.parent);
            const { parent, name } = action;
            if (action.type === 'copy') await windows.beforeBackup(action.projectId);
            result = await backend.backup(action.type === 'copy' ? { ...action, appData } : { type: 'restore', source: source!, parent, name, appData });
            if (result.status === 'complete' && action.type === 'restore') backupSources.delete(action.token);
          }
          if (result.status === 'failed') return result;
          if (result.status !== 'complete') throw new Error('未收到项目备份结果。');
          const { path, project, ...complete } = result;
          if (project) { directories.add(project.path); windows.claim(window, project); }
          return { ...complete, project, locationId: rememberExport(path) };
        });
      } catch (error) { return { status: 'failed', message: error instanceof Error ? error.message : String(error) }; }
    });
    ipcMain.handle(channels.exportFiles, async (event, input: unknown) => {
      const window = trusted(event);
      const request = DesktopExport.parse(input);
      if (request.selection.kind !== 'share') windows.requireOwner(window, request.projectId);
      const result = await desktopExport(backend, window, request, appearance.locale);
      if (!('path' in result)) return result;
      return { status: result.status, locationId: result.locationId, name: result.name, missing: result.missing, warnings: result.warnings };
    });
    ipcMain.handle(channels.exportChoices, (event, input: unknown) => {
      trusted(event);
      return backend.exportFiles({ type: 'choices', projectId: z.uuid().parse(input) });
    });
    ipcMain.handle(channels.showExport, (event, input: unknown) => {
      trusted(event);
      showExport(z.uuid().parse(input));
    });
    ipcMain.handle(channels.exportMemoryMarkdown, async (event, input: unknown) => {
      const window = trusted(event);
      const projectId = z.uuid().parse(input);
      windows.requireOwner(window, projectId);
      const result = await desktopExport(backend, window, { projectId, format: 'file', selection: { kind: 'memory' } }, appearance.locale);
      if (result.status === 'cancelled') return null;
      if ('path' in result) return { ok: true, value: { exportPath: result.path } };
      return { ok: false, error: { code: 'storage', message: result.status === 'failed' ? result.message : '项目记忆未导出。' } };
    });
    ipcMain.handle(channels.skills, (event, input: unknown) => {
      const request = owned(event, SkillRequest.parse(input));
      if (request.type === 'mount' && !directories.has(request.path)) {
        throw new Error('Directory has not been selected or authorized');
      }
      return backend.skills(request);
    });
    ipcMain.handle(channels.manageSkill, (event, input: unknown) => {
      const window = trusted(event), request = SkillManagementRequest.parse(input);
      // The Skill inspector can still be waiting for a response as its project closes.
      if (request.projectId && !windows.owns(window, request.projectId)) {
        return { ok: false, error: { code: 'closed', message: '项目未在此窗口打开。' } };
      }
      return backend.manageSkill(request);
    });
    ipcMain.handle(channels.openSkill, async (event, input: unknown): Promise<SkillOpenResult> => {
      const target = await backend.openSkill(owned(event, SkillOpenRequest.parse(input)));
      if (!target.ok) return target;
      const { path, action } = target.value;
      if (action === 'locate') shell.showItemInFolder(path);
      else {
        const error = await shell.openPath(path);
        if (error) return { ok: false, error: { code: 'storage', message: error } };
      }
      return { ok: true };
    });
    ipcMain.handle(channels.mountSkillDir, async (event, input: unknown) => {
      const window = trusted(event);
      const projectId = z.uuid().optional().parse(input);
      if (projectId) windows.requireOwner(window, projectId);
      const selected = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      const directory = selected.canceled ? null : selected.filePaths[0] ?? null;
      if (!directory) return null;
      directories.add(directory);
      if (projectId) windows.requireOwner(window, projectId);
      return backend.skills({ type: 'mount', path: directory, ...(projectId ? { projectId } : {}) });
    });
    backend.on('imageEvent', (event: ImageEvent) => windows.projectEvent(event.projectId, channels.imageEvent, event));
    backend.on('sessionEvent', (event: SessionEvent) => windows.projectEvent(event.projectId, channels.sessionEvent, event));
    backend.on('memoryEvent', (event: MemoryChangeEvent) => windows.projectEvent(event.projectId, channels.memoryChanged, event));
    backend.on('skillEvent', (event: SkillChangeEvent) => {
      if (event.projectId) windows.projectEvent(event.projectId, channels.skillChanged, event);
      else windows.broadcast(channels.skillChanged, event);
    });
    backend.on('saveStatus', (notice: SaveStatus) => windows.projectEvent(notice.projectId, channels.workbench, notice));
    backend.on('project-change', (change: Change) => {
      windows.projectEvent(change.projectId, channels.projectChanged, change);
      windows.catalogChanged();
    });
    backend.on('diagnostic', (event: DiagnosticEvent) => {
      if (!settingsRequests.has(event.requestId)) return;
      sendTo(settingsWindow, settingsEntry, channels.diagnostic, event);
      if (event.type === 'done' || event.type === 'error') settingsRequests.delete(event.requestId);
    });
    backend.on('state', (state: ConnectionState) => {
      if (state.status !== 'ready') windows.disconnect();
      windows.broadcast(channels.changed, state);
      sendTo(settingsWindow, settingsEntry, channels.changed, state);
    });
    initialWindow = await windows.start();
    backend.connect().catch((error: unknown) => console.error('Backend connection failed:', error));
  }).catch((error: unknown) => { console.error(error); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => windows.beforeQuit(event, async snapshot => {
    if (snapshot) {
      try { appPreferences.updateGlobal(current => ({ ...current, startupTabs: snapshot })); }
      catch (error) {
        const en = appearance.locale === 'en';
        dialog.showErrorBox(en ? 'Could not save startup tabs' : '无法保存启动恢复记录',
          en ? 'The previous startup record was kept.' : String(error));
      }
    }
    edits.clear();
    await Promise.allSettled([...documentCopies].map(([path,directory])=>removeDocumentCopy(path,directory)));
  }, () => {
    if (savingSettings()) throw new Error(text('设置正在保存，请稍后再退出。','Settings are being saved. Try quitting again shortly.'));
    settingsWindow?.setEnabled(false);
    return settingsRisks();
  }, () => settingsWindow?.setEnabled(true)));
}
