import { ImageRequest,ImageResult,ImageEvent } from '../shared/images';
import { SessionRequest, SessionResult, SessionEvent } from '../shared/sessions';
import { AssetRequest, AssetResult } from '../shared/assets';
import { SearchRequest, SearchResponse } from '../shared/search';
import { BackupAction, BackupResult } from '../shared/backup';
import { DesktopExport, DesktopExportResult, ExportHostResult } from '../shared/exports';
import { PreferencesRequest, PreferencesResult } from '../shared/preferences';
import { MemoryChangeEvent, MemoryRequest, MemoryResult } from '../shared/memory';
import { SkillChangeEvent, SkillManagementRequest, SkillManagementResult, SkillOpenRequest, SkillOpenResult, SkillRequest, SkillResult } from '../shared/skills';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { SelectionAction, CanvasClipboard, channels, ConnectionState, DesktopProjectAction, DesktopProjectValue, EmptyRequest, FlushRequest, FlushResult, WorkbenchNotice, PasteResult, ProjectEntries, RuntimeInfo, SettingsAction, SettingsNotice, SettingsLocation, type DesktopApi } from '../shared/contracts';
import { z } from 'zod';
import { DeliveryPreviewAction } from '../shared/contracts';
import { MAX_BATCH_ACTIONS, Change, ProjectRequest, ProjectResult } from '../shared/projects';
import { CredentialRequest, DiagnosticEvent, ModelRequest, ModelResult } from '../shared/model-config';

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
  onWorkbench(listener) {
    const receive = (_event: unknown, value: unknown) => listener(WorkbenchNotice.parse(value));
    ipcRenderer.on(channels.workbench, receive);
    return () => { ipcRenderer.off(channels.workbench, receive); };
  },
  onFlush(listener) {
    const receive = async (_event:unknown,id:unknown,request:unknown) => {
      if (!z.uuid().safeParse(id).success) return;
      try { ipcRenderer.send(channels.flushed, id, FlushResult.parse(await listener(FlushRequest.parse(request)))); }
      catch { ipcRenderer.send(channels.flushed, id, null); }
    };
    ipcRenderer.on(channels.flush,receive);
    return () => { ipcRenderer.removeListener(channels.flush,receive); };
  },
  image:async input=>ImageResult.parse(await ipcRenderer.invoke(channels.image,ImageRequest.parse(input))),
  onImage:listener=>{ const receive=(_event:unknown,value:unknown)=>listener(ImageEvent.parse(value));ipcRenderer.on(channels.imageEvent,receive);return ()=>{ipcRenderer.removeListener(channels.imageEvent,receive);}; },
  session: async input => SessionResult.parse(await ipcRenderer.invoke(channels.session,SessionRequest.parse(input))),
  onSession(listener) {
    const receive = (_event:unknown,value:unknown) => listener(SessionEvent.parse(value));
    ipcRenderer.on(channels.sessionEvent,receive);
    return () => { ipcRenderer.removeListener(channels.sessionEvent,receive); };
  },
  preferences: async input => PreferencesResult.parse(await ipcRenderer.invoke(channels.preferences, PreferencesRequest.parse(input))),
  memory: async input => MemoryResult.parse(await ipcRenderer.invoke(channels.memory, MemoryRequest.parse(input))),
  exportMemoryMarkdown: async projectId => {
    const res = await ipcRenderer.invoke(channels.exportMemoryMarkdown, z.uuid().parse(projectId));
    return res === null ? null : MemoryResult.parse(res);
  },
  onMemoryChange(listener) {
    const receive = (_event: unknown, value: unknown) => listener(MemoryChangeEvent.parse(value));
    ipcRenderer.on(channels.memoryChanged, receive);
    return () => { ipcRenderer.removeListener(channels.memoryChanged, receive); };
  },
  skills: async input => SkillResult.parse(await ipcRenderer.invoke(channels.skills, SkillRequest.parse(input))),
  manageSkill: async input => SkillManagementResult.parse(await ipcRenderer.invoke(channels.manageSkill, SkillManagementRequest.parse(input))),
  openSkill: async input => SkillOpenResult.parse(await ipcRenderer.invoke(channels.openSkill, SkillOpenRequest.parse(input))),
  onSkillChange(listener) {
    const receive = (_event: unknown, value: unknown) => listener(SkillChangeEvent.parse(value));
    ipcRenderer.on(channels.skillChanged, receive);
    return () => { ipcRenderer.removeListener(channels.skillChanged, receive); };
  },
  mountSkillDirectory: async projectId => {
    const res = await ipcRenderer.invoke(channels.mountSkillDir, z.uuid().optional().parse(projectId));
    return res === null ? null : SkillResult.parse(res);
  },
  asset: async input => AssetResult.parse(await ipcRenderer.invoke(channels.asset, AssetRequest.parse(input))),
  search: async input => SearchResponse.parse(await ipcRenderer.invoke(channels.search, SearchRequest.parse(input))),
  backup: async input => BackupResult.parse(await ipcRenderer.invoke(channels.backup, BackupAction.parse(input))),
  exportFiles: async input => DesktopExportResult.parse(await ipcRenderer.invoke(channels.exportFiles, DesktopExport.parse(input))),
  exportChoices: async projectId => {
    const result = ExportHostResult.parse(await ipcRenderer.invoke(channels.exportChoices, z.uuid().parse(projectId)));
    if (result.status !== 'choices') throw new Error(result.status === 'failed' ? result.message : '无法读取导出范围。');
    return result.choices;
  },
  showExport: async locationId => { await ipcRenderer.invoke(channels.showExport, z.uuid().parse(locationId)); },
  importFiles: async projectId => z.array(AssetResult).parse(await ipcRenderer.invoke(channels.importFiles, z.uuid().parse(projectId))),
  importDroppedFiles: async (projectId, files) => {
    const id = z.uuid().parse(projectId);
    if (!Array.isArray(files) || files.length === 0 || files.length > MAX_BATCH_ACTIONS/2) throw new Error(`每次拖入 1 至 ${MAX_BATCH_ACTIONS/2} 份文件，本次 ${files.length} 份`);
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
  selectionAction: async value=>z.base64().optional().parse(await ipcRenderer.invoke(channels.selectionAction,SelectionAction.parse(value))),
  onDeliveryPreviewAction(listener) {
    const receive=(_event:unknown,value:unknown)=>listener(DeliveryPreviewAction.parse(value));
    ipcRenderer.on(channels.deliveryPreviewAction,receive);
    return ()=>{ipcRenderer.removeListener(channels.deliveryPreviewAction,receive);};
  },
  copyCanvas: async value => { await ipcRenderer.invoke(channels.copyCanvas,CanvasClipboard.parse(value)); },
  pasteClipboard: async projectId => PasteResult.parse(await ipcRenderer.invoke(channels.pasteClipboard, z.uuid().parse(projectId))),
  openExternal: async url => { await ipcRenderer.invoke(channels.openExternal, z.url().parse(url)); },
  getState: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.state, EmptyRequest.parse({}))),
  getRuntime: async () => RuntimeInfo.parse(await ipcRenderer.invoke(channels.runtime, EmptyRequest.parse({}))),
  reconnect: async () => ConnectionState.parse(await ipcRenderer.invoke(channels.reconnect, EmptyRequest.parse({}))),
  project: async input => ProjectResult.parse(await ipcRenderer.invoke(channels.project, ProjectRequest.parse(input))),
  desktopProject: async input => DesktopProjectValue.parse(await ipcRenderer.invoke(channels.desktopProject, DesktopProjectAction.parse(input))),
  droppedProject: async file => {
    const path = trustedDroppedPaths.get(file);
    if (!path) throw new Error('请从系统拖入一个本地文件夹。');
    trustedDroppedPaths.delete(file);
    return z.string().parse(await ipcRenderer.invoke(channels.droppedProject, path));
  },
  takeProjectEntries: async () => ProjectEntries.parse(await ipcRenderer.invoke(channels.takeEntries)),
  onProjectEntry(listener) {
    const receive = () => listener();
    ipcRenderer.on(channels.entryPending, receive);
    return () => { ipcRenderer.removeListener(channels.entryPending, receive); };
  },
  chooseDirectory: async () => z.string().nullable().parse(await ipcRenderer.invoke(channels.directory, {})),
  model: async input => ModelResult.parse(await ipcRenderer.invoke(channels.model, ModelRequest.parse(input))),
  settingsWindow: async input => SettingsLocation.optional().parse(await ipcRenderer.invoke(channels.settingsWindow, SettingsAction.parse(input))),
  onSettingsSection(listener) {
    const receive = (_event: unknown, value: unknown) => listener(SettingsLocation.parse(value));
    ipcRenderer.on(channels.settingsSection, receive);
    return () => { ipcRenderer.removeListener(channels.settingsSection, receive); };
  },
  onSettingsNotice(listener) {
    const receive = (_event: unknown, value: unknown) => listener(SettingsNotice.parse(value));
    ipcRenderer.on(channels.settingsNotice, receive);
    return () => { ipcRenderer.removeListener(channels.settingsNotice, receive); };
  },
  credential: async input => ModelResult.parse(await ipcRenderer.invoke(channels.credential, CredentialRequest.parse(input))),
  onDiagnostic(listener) {
    const receive = (_event: unknown, value: unknown) => listener(DiagnosticEvent.parse(value));
    ipcRenderer.on(channels.diagnostic, receive);
    return () => { ipcRenderer.removeListener(channels.diagnostic, receive); };
  },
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
if (location.protocol === 'data:') {
  window.addEventListener('DOMContentLoaded', () => {
    const form = document.querySelector<HTMLFormElement>('#morpho-credential');
    const key = document.querySelector<HTMLInputElement>('#key');
    const feedback = document.querySelector('#credential-feedback');
    const temporary = document.querySelector<HTMLInputElement>('#temporary');
    const submit = form?.querySelector<HTMLButtonElement>('button[type=submit]');
    if (!form || !key || !feedback || !temporary || !submit) return;
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!event.isTrusted || submit.disabled) return;
      const value = key.value;
      key.value = '';
      submit.disabled = true;
      void ipcRenderer.invoke('credential-input:submit', { key: value, temporary: temporary.checked }).then(message => {
        feedback.textContent = typeof message === 'string' ? message : '';
      }).catch(() => { feedback.textContent = '凭证入口不可用。'; }).finally(() => { submit.disabled = false; });
    });
    document.querySelector('#cancel')?.addEventListener('click', event => {
      if (event.isTrusted) void ipcRenderer.invoke('credential-input:cancel').catch(() => undefined);
    });
  });
} else if (location.hash === '#settings') {
  const { model, credential, preferences, desktopProject, getState, onState,
    settingsWindow, onSettingsSection, onSettingsNotice, onDiagnostic } = api;
  contextBridge.exposeInMainWorld('morpho', {
    model, credential, preferences, desktopProject, getState, onState,
    settingsWindow, onSettingsSection, onSettingsNotice, onDiagnostic
  });
} else {
  contextBridge.exposeInMainWorld('morpho', api);
}
