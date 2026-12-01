import { BrowserWindow, ipcMain, session } from 'electron';
import { fileURLToPath } from 'node:url';
import { CredentialSubmission } from '../shared/model-config';
import { isTrustedFrame } from './security';

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>Morpho 安全凭证</title>
<style>body{font:16px system-ui;margin:25px}form{display:grid;gap:12px}input[type=password]{display:block;width:97%;padding:7px}button{padding:7px}p{margin:0;color:#555}</style>
<form id="morpho-credential" autocomplete="off">
<label>API Key<input id="key" type="password" required maxlength="8192" autocomplete="off" autofocus></label>
<label><input id="temporary" type="checkbox">仅当次使用（退出后清除）</label>
<p>重新录入会替换旧凭证。</p><p id="credential-feedback" role="alert"></p>
<button type="submit">保存凭证</button><button id="cancel" type="button">取消</button></form></html>`;
const entry = 'data:text/html;charset=UTF-8,' + encodeURIComponent(html);

export function openCredentialWindow(parent: BrowserWindow, save: (submission: ReturnType<typeof CredentialSubmission.parse>) => Promise<void>) {
  const child = new BrowserWindow({
    parent, modal: true, show: false, width: 440, height: 365, resizable: false,
    title: 'Morpho 安全凭证',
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
      if (!trusted(event) || saving) return '凭证入口不可用。';
      const result = CredentialSubmission.safeParse(raw);
      if (!result.success) return '请输入有效的 API Key。';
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
