import { app, dialog, nativeTheme, type BrowserWindow, type Session } from 'electron';
import type { AppLocale, Appearance } from '../shared/preferences';
import { normalizeAvatar } from './profile-avatar';

export const workbenchPartition = 'persist:morpho-workbench';

export function appBackground() {
  return nativeTheme.shouldUseDarkColors ? '#171a19' : '#f7f7f5';
}

export function applyAppearance(appearance: Appearance) {
  nativeTheme.themeSource = appearance.theme;
}

export async function pickAvatar(parent: BrowserWindow, locale: AppLocale) {
  const english = locale === 'en';
  const selected = await dialog.showOpenDialog(parent, {
    title: english ? 'Choose a profile photo' : '选择头像', properties: ['openFile'],
    filters: [{ name: english ? 'Images' : '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'tif', 'tiff'] }]
  });
  if (!selected.canceled && selected.filePaths[0]) return normalizeAvatar(selected.filePaths[0]);
}

export async function appDiagnostics(workbench: Session, clear: boolean) {
  if (clear) await workbench.clearCache();
  return { version: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome,
    cacheBytes: await workbench.getCacheSize() };
}
