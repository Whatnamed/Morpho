import { app, BrowserWindow, dialog, ipcMain, screen } from 'electron';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { channels, FlushResult, type FlushRequest, type WorkbenchNotice } from '../shared/contracts';
import type { ProjectInfo, ProjectRequest, ProjectResult } from '../shared/projects';
import type { Backend } from './backend';
import { closePreviews } from './delivery-preview';
import { isTrustedFrame } from './security';
import { appBackground, workbenchPartition } from './app-preferences';
import type { StartupTabs } from '../shared/preferences';

function focus(window: BrowserWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function placement(point?: Electron.Point) {
  if (!point) return { width: 1280, height: 800 };
  const area = screen.getDisplayNearestPoint(point).workArea;
  const width = Math.min(1280, area.width), height = Math.min(800, area.height);
  return {
    width, height,
    x: Math.max(area.x, Math.min(point.x - 140, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(point.y - 45, area.y + area.height - height))
  };
}

function valueOf(result: ProjectResult) {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

export class Workbenches {
  private readonly windows = new Set<BrowserWindow>();
  private readonly owners = new Map<string, BrowserWindow>();
  // Retain the destination of in-memory drafts across a backend restart, without reopening projects.
  private readonly disconnected = new Map<string, BrowserWindow>();
  private readonly preparing = new Map<BrowserWindow, () => void>();
  private readonly closing = new Set<BrowserWindow>();
  private recent?: BrowserWindow;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private quitting = false;
  private preparingQuit = false;

  constructor(private readonly backend: Backend, private readonly entry: string,
    private readonly text: (zh: string, en: string) => string) {}

  // Only opens, moves and closes need ordering. Renderer flushes use normal project IPC.
  run<T>(operation: () => Promise<T>) {
    const next = this.lifecycle.then(operation);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  runFor<T>(window: BrowserWindow, operation: () => Promise<T>) {
    return this.run(() => {
      if (!this.live(window)) throw new Error('工作台窗口已关闭。');
      return operation();
    });
  }

  trusted(event: Electron.IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || !this.windows.has(window) || window.isDestroyed() ||
        !isTrustedFrame(event.sender.id, window.webContents.id, event.senderFrame, this.entry)) {
      throw new Error('Untrusted IPC sender');
    }
    return window;
  }

  current() {
    if (this.recent && this.windows.has(this.recent)) return this.recent;
    return [...this.windows].find(window => !this.preparing.has(window));
  }

  hasTrustedWindow() {
    return [...this.windows].some(window => this.live(window));
  }

  private live(window: BrowserWindow) {
    return this.windows.has(window) && !window.isDestroyed() && !window.webContents.isDestroyed() &&
      !window.webContents.isCrashed() && window.webContents.mainFrame.url === this.entry;
  }

  private send(window: BrowserWindow, channel: string, payload: unknown) {
    if (this.live(window)) window.webContents.send(channel, payload);
  }

  broadcast(channel: string, payload: unknown) {
    for (const window of this.windows) this.send(window, channel, payload);
  }

  catalogChanged() {
    this.broadcast(channels.workbench, { type: 'catalog' } satisfies WorkbenchNotice);
  }

  projectEvent(id: string, channel: string, payload: unknown) {
    const owner = this.owners.get(id);
    if (owner) this.send(owner, channel, payload);
  }

  disconnect() {
    closePreviews();
    for (const [id, window] of this.owners) this.disconnected.set(id, window);
    this.owners.clear();
  }

  requireAssetOwner(window: BrowserWindow, request: { type: string; projectId: string }) {
    // Background recovery supports source inspection and temporary frozen references.
    if (!this.owners.has(request.projectId) && (request.type === 'scan' || request.type === 'freeze')) return;
    this.requireOwner(window, request.projectId);
  }

  owns(window: BrowserWindow, id: string) {
    return this.owners.get(id) === window;
  }

  requireOwner(window: BrowserWindow, id: string) {
    if (!this.owns(window, id)) throw new Error('请在项目所属的工作台窗口中操作。');
  }

  private notice(window: BrowserWindow, notice: WorkbenchNotice) {
    this.send(window, channels.workbench, notice);
  }

  isPreparing(window: BrowserWindow) { return this.preparing.has(window); }

  ready(window: BrowserWindow) {
    this.preparing.get(window)?.();
  }

  private create(drop?: Electron.Point) {
    const window = new BrowserWindow({
      ...placement(drop), minWidth: 900, minHeight: 600, show: false, title: 'Morpho', backgroundColor: appBackground(),
      webPreferences: {
        partition: workbenchPartition, preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
        sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false
      }
    });
    this.windows.add(window);
    window.setMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('will-frame-navigate', event => event.preventDefault());
    window.on('focus', () => { this.recent = window; });
    window.on('closed', () => {
      this.windows.delete(window);
      if (this.recent === window) this.recent = undefined;
      for (const map of [this.owners, this.disconnected]) {
        for (const [id, owner] of map) if (owner === window) { map.delete(id); closePreviews(id); }
      }
    });
    window.on('close', event => {
      if (this.quitting || this.preparing.has(window)) return;
      event.preventDefault();
      if (this.preparingQuit || this.closing.has(window)) return;
      this.closing.add(window);
      void this.run(async () => {
        if (this.windows.size === 1) { setImmediate(() => app.quit()); return; }
        if (await this.confirmClose([window], false)) window.destroy();
      }).catch(error => dialog.showErrorBox(this.text('关闭未完成', 'Window could not close'), String(error)))
        .finally(() => { this.closing.delete(window); this.notice(window, { type: 'release' }); });
    });
    return window;
  }

  async start() {
    const window = this.create();
    await window.loadURL(this.entry);
    focus(window);
    return window;
  }

  async restoreTabs(window: BrowserWindow, snapshot: StartupTabs) {
    const restored: ProjectInfo[] = [], warnings: string[] = [];
    const { catalog, catalogError } = valueOf(await this.backend.project({ type: 'list' }));
    if (catalogError) warnings.push(catalogError);
    const records = new Map(catalog?.map(item => [item.id, item]));
    for (const id of new Set(snapshot.tabs)) {
      const item = records.get(id);
      if (!item || item.archived) continue;
      if (item.availability !== 'available') {
        warnings.push(item.name);
        continue;
      }
      try {
        const result = await this.submit(window, { type: 'open', path: item.path, expectedId: id });
        if (!result.ok) warnings.push(item.name + ' · ' + result.error.message);
        else if (result.value.project && this.owns(window, id)) restored.push(result.value.project);
      } catch (error) {
        warnings.push(item.name + ' · ' + String(error));
        if (this.backend.state.status !== 'ready') break;
      }
    }
    return { restored, warnings, activeId: restored.find(project => project.id === snapshot.activeId)?.id };
  }

  openEntry(window: BrowserWindow, path: string) {
    return this.submit(window, { type: 'open', path });
  }

  async systemEntry(pending: boolean) {
    const window = this.current() ?? await this.start();
    focus(window);
    if (pending) this.send(window, channels.entryPending, undefined);
  }

  private async prepareWindow(drop?: Electron.Point) {
    const window = this.create(drop);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = () => reject(new Error('新窗口未能启动，请重试。'));
        timer = setTimeout(failed, 15000);
        window.once('closed', failed);
        this.preparing.set(window, () => { window.off('closed', failed); resolve(); });
        void window.loadURL(this.entry).catch(failed);
      });
      if (!this.live(window) || this.backend.state.status !== 'ready') throw new Error('新窗口未能连接后端。');
      return window;
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      this.preparing.delete(window);
    }
  }

  claim(source: BrowserWindow, project: ProjectInfo, activate = false) {
    const owner = this.owners.get(project.id) ?? this.disconnected.get(project.id) ?? source;
    this.disconnected.delete(project.id);
    this.owners.set(project.id, owner);
    if (owner !== source || activate) {
      this.notice(owner, { type: 'activate', project });
      focus(owner);
    }
    this.catalogChanged();
  }

  async openWindow(source: BrowserWindow, path: string, expectedId: string) {
    const result = valueOf(await this.backend.project({ type: 'open', path, expectedId }));
    const project = result.project!;
    if (this.owners.has(project.id) || this.disconnected.has(project.id)) {
      this.claim(source, project, true);
      return;
    }
    // The backend has opened the project. Keep it accessible even if the OS refuses a new window.
    let target: BrowserWindow;
    try { target = await this.prepareWindow(); }
    catch (error) {
      if (this.backend.state.status === 'ready') this.claim(source, project, true);
      throw error;
    }
    this.claim(target, project, true);
  }

  async move(source: BrowserWindow, projectId: string, drop?: Electron.Point) {
    this.requireOwner(source, projectId);
    if (drop) {
      const bounds = source.getBounds();
      if (drop.x >= bounds.x && drop.x < bounds.x + bounds.width &&
          drop.y >= bounds.y && drop.y < bounds.y + bounds.height) return;
    }
    let target: BrowserWindow | undefined;
    try {
      const report = await this.flush(source, { type: 'move', projectId });
      if (report.risks.length) throw new Error(report.risks.join('。') + '。请先保存或取消编辑，再移动标签。');
      target = await this.prepareWindow(drop);
      const { project, failedCommands } = valueOf(await this.backend.project({ type: 'canvas', projectId }));
      if (!project || failedCommands?.length) throw new Error('请先处理未保存的命令。');
      this.requireOwner(source, projectId);
      if (!this.live(target)) throw new Error('新窗口未能启动。');
      closePreviews(projectId);
      this.owners.set(projectId, target);
      this.notice(target, { type: 'activate', project, selection: report.selection });
      this.notice(source, { type: 'removed', projectId });
      focus(target);
    } catch (error) {
      if (target && !target.isDestroyed() && this.owners.get(projectId) !== target) target.destroy();
      throw error;
    } finally { this.notice(source, { type: 'release' }); }
  }

  project(window: BrowserWindow, request: ProjectRequest) {
    const submit = () => this.submit(window, request);
    return ['open', 'create', 'initialize', 'relocate', 'close', 'remove'].includes(request.type)
      ? this.runFor(window, submit) : submit();
  }

  private async submit(window: BrowserWindow, request: ProjectRequest) {
    if ('projectId' in request) {
      const id = request.projectId;
      if (request.type === 'remove') {
        const owner = this.owners.get(id) ?? this.disconnected.get(id);
        if (owner && (owner !== window || !request.checkOnly)) {
          focus(owner);
          throw new Error('请先在所属窗口关闭项目，再从主页移除。');
        }
      } else if (!['catalogFlags', 'rename', 'setCover', 'relocate', 'workspace'].includes(request.type)) {
        this.requireOwner(window, id);
      }
    }
    const result = await this.backend.project(request);
    if (!result.ok) return result;
    if (request.type === 'matrix' || request.type === 'matrixCommand') this.requireOwner(window, request.projectId);
    if (request.type === 'close') this.releaseProject(request.projectId);
    if (result.value.project && ['open', 'create', 'initialize', 'relocate'].includes(request.type)) {
      this.claim(window, result.value.project);
    }
    if (['rename', 'catalogFlags', 'setCover', 'remove', 'close'].includes(request.type)) this.catalogChanged();
    if (result.value.opened) result.value.opened = result.value.opened.filter(p => this.owners.get(p.id) === window);
    return result;
  }

  private releaseProject(id: string) {
    closePreviews(id);
    this.owners.delete(id);
  }

  async beforeBackup(id: string) {
    const owner = this.owners.get(id) ?? this.disconnected.get(id);
    if (!owner) return;
    const report = await this.flush(owner, { type: 'backup', projectId: id });
    if (report.risks.length) throw new Error(report.risks.join('。') + '。请返回所属工作台保存或取消编辑。');
  }

  private async flush(window: BrowserWindow, request: FlushRequest) {
    if (!this.live(window)) throw new Error('工作台不可用，无法确认保存状态。');
    const contents = window.webContents, senderId = contents.id, id = randomUUID();
    return new Promise<FlushResult>((resolve, reject) => {
      const finish = (value: unknown) => {
        clearTimeout(timer);
        ipcMain.off(channels.flushed, receive);
        const result = FlushResult.safeParse(value);
        if (result.success) resolve(result.data);
        else reject(new Error('未能确认工作台的保存状态，请返回检查后重试。'));
      };
      const receive = (event: Electron.IpcMainEvent, reply: unknown, value: unknown) => {
        if (reply === id && this.live(window) && isTrustedFrame(event.sender.id, senderId, event.senderFrame, this.entry)) finish(value);
      };
      const timer = setTimeout(() => finish(null), 10000);
      ipcMain.on(channels.flushed, receive);
      try { contents.send(channels.flush, id, request); } catch { finish(null); }
    });
  }

  private async confirmClose(windows: BrowserWindow[], quit: boolean, extraRisks: () => string[] = () => [],
    onCheckpoint?: (snapshot: StartupTabs) => void) {
    const primaryWindow = quit ? this.current() : undefined;
    const reports = await Promise.all(windows.map(window => this.flush(window, { type: 'close' })));
    const risks = [...reports.flatMap(report => report.risks), ...extraRisks()];
    const discard = reports.flatMap(report => report.discard);
    const ids = [...this.owners].filter(([, owner]) => windows.includes(owner)).map(([id]) => id);
    const tasks = this.backend.state.status === 'ready'
      ? valueOf(await this.backend.inspectClose(discard, quit ? undefined : ids)).taskRisks ?? [] : [];
    if ((risks.length || tasks.length) && windows.length) {
      const action = quit ? '退出' : '关闭';
      const title = quit ? this.text('退出 Morpho', 'Quit Morpho') : this.text('关闭窗口', 'Close window');
      const proceed = risks.length ? this.text('放弃未保存工作并' + action, quit ? 'Discard changes and quit' : 'Discard changes and close')
        : this.text('继续' + action, quit ? 'Quit' : 'Close window');
      const { response } = await dialog.showMessageBox(quit ? this.current()! : windows[0], {
        type: 'warning', title, message: this.text(action + '前请确认以下项目', quit ? 'Review before quitting' : 'Review before closing'),
        detail: [...risks, ...tasks].join('\n'), buttons: [this.text('取消' + action, 'Cancel'), proceed],
        defaultId: 0, cancelId: 0, noLink: true
      });
      if (response !== 1) return false;
    }
    if (quit) {
      if (this.backend.state.status === 'ready') {
        valueOf(await this.backend.prepareShutdown(discard));
        const owned = windows.map((window, i) => ({
          ...reports[i].startupTabs,
          tabs: (reports[i].startupTabs?.tabs ?? []).filter(id => this.owns(window, id))
        }));
        if (windows.length && !this.disconnected.size && reports.every(report => report.startupTabs)) {
          const primary = owned[primaryWindow ? Math.max(0, windows.indexOf(primaryWindow)) : 0];
          const tabs = [...new Set([primary, ...owned].flatMap(report => report.tabs))];
          if (tabs.length !== this.owners.size) return true;
          onCheckpoint?.({ tabs, activeId: primary.activeId && primary.tabs.includes(primary.activeId) ? primary.activeId : null });
        }
      }
    } else {
      for (const projectId of ids) {
        valueOf(await this.backend.project({ type: 'close', projectId, discard: discard.find(d => d.projectId === projectId)?.commands }));
        this.releaseProject(projectId);
        this.notice(windows[0], { type: 'removed', projectId });
      }
      this.catalogChanged();
    }
    return true;
  }

  beforeQuit(event: Electron.Event, cleanup: (snapshot?: StartupTabs) => Promise<void>, extraRisks: () => string[], cancel: () => void) {
    if (this.quitting) return;
    event.preventDefault();
    if (this.preparingQuit) return;
    this.preparingQuit = true;
    void this.run(async () => {
      let snapshot: StartupTabs | undefined;
      if (!await this.confirmClose([...this.windows], true, extraRisks, value => { snapshot = value; })) return;
      const clean = await this.backend.stop();
      if (snapshot && !clean) dialog.showErrorBox(this.text('未保存启动恢复记录', 'Startup tabs were not saved'),
        this.text('后端未正常退出，已保留上次成功的启动恢复记录。', 'The backend did not exit cleanly. The previous startup record was kept.'));
      await cleanup(clean ? snapshot : undefined);
      this.quitting = true;
      app.quit();
    }).catch(error => dialog.showErrorBox(this.text('退出未完成', 'Morpho could not quit'), String(error)))
      .finally(() => {
        this.preparingQuit = false;
        if (!this.quitting) cancel();
        if (!this.quitting) for (const window of this.windows) this.notice(window, { type: 'release' });
      });
  }
}
