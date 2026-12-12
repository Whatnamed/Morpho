import { BrowserWindow, ipcMain, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { CredentialSubmission } from '../shared/model-config';
import type { AppLocale } from '../shared/preferences';
import { appBackground } from './app-preferences';
import { isTrustedFrame } from './security';

export function openCredentialWindow(parent: BrowserWindow, locale: AppLocale,
  save: (submission: ReturnType<typeof CredentialSubmission.parse>) => Promise<void>) {
  const copy = (zh: string, en: string) => locale === 'en' ? en : zh;
  const title = copy('Morpho 安全凭证', 'Morpho secure credential');
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>${title}</title>
<style>:root{color-scheme:light dark}body{font:16px system-ui;margin:25px;color:CanvasText;background:Canvas}form{display:grid;gap:12px}input[type=password]{display:block;width:97%;padding:7px}button{padding:7px}p{margin:0}</style>
<form id="morpho-credential" autocomplete="off">
<label>API Key<input id="key" type="password" required maxlength="8192" autocomplete="off" autofocus></label>
<label><input id="temporary" type="checkbox">${copy('仅当次使用（退出后清除）', 'This session only (cleared on exit)')}</label>
<p>${copy('重新录入会替换旧凭证。', 'Saving replaces the previous credential.')}</p><p id="credential-feedback" role="alert"></p>
<button type="submit">${copy('保存凭证', 'Save credential')}</button><button id="cancel" type="button">${copy('取消', 'Cancel')}</button></form></html>`;
  const entry = 'data:text/html;charset=UTF-8,' + encodeURIComponent(html);
  const child = new BrowserWindow({
    parent, modal: true, show: false, width: 440, height: 365, resizable: false,
    title, backgroundColor: appBackground(),
    webPreferences: {
      session: session.fromPartition('morpho-credential'),
      preload: fileURLToPath(new URL('../preload/index.cjs', import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, devTools: false
    }
  });
  child.setMenu(null);
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.webContents.on('will-navigate', event => event.preventDefault());
  child.webContents.on('will-frame-navigate', event => event.preventDefault());
  const submit = 'credential-input:submit';
  const cancel = 'credential-input:cancel';
  return new Promise<void>((resolve, reject) => {
    child.once('closed', () => {
      ipcMain.removeHandler(submit);
      ipcMain.removeHandler(cancel);
      resolve();
    });
    const trusted = (event: Electron.IpcMainInvokeEvent) =>
      isTrustedFrame(event.sender.id, child.webContents.id, event.senderFrame, entry);
    let saving = false;
    ipcMain.handle(submit, async (event, raw) => {
      if (!trusted(event) || saving) return copy('凭证入口不可用。', 'Credential entry is unavailable.');
      const result = CredentialSubmission.safeParse(raw);
      if (!result.success) return copy('请输入有效的 API Key。', 'Enter a valid API key.');
      saving = true;
      try {
        await save(result.data);
        if (!child.isDestroyed()) child.close();
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : '无法保存凭证。';
      } finally { saving = false; }
    });
    ipcMain.handle(cancel, event => { if (trusted(event) && !saving) child.close(); });
    child.loadURL(entry).then(() => child.show()).catch(() => {
      reject(new Error('无法打开安全凭证输入窗口。'));
      if (!child.isDestroyed()) child.destroy();
    });
  });
}
