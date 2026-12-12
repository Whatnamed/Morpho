import { dialog, shell, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import type { DesktopExport, DesktopExportResult } from '../shared/exports';
import type { AppLocale } from '../shared/preferences';
import type { Backend } from './backend';

type Completed = Extract<DesktopExportResult, { locationId: string }>;
const locations = new Map<string, string>();

export function rememberExport(path: string) {
  const locationId = randomUUID();
  locations.set(locationId, path);
  if (locations.size > 32) locations.delete(locations.keys().next().value!);
  return locationId;
}

export function showExport(locationId: string) {
  const path = locations.get(locationId);
  if (path) shell.showItemInFolder(path);
}

export async function desktopExport(backend: Backend, window: BrowserWindow, request: DesktopExport, locale: AppLocale): Promise<
  DesktopExportResult | (Completed & { path: string })
> {
  try {
    const suggestion = await backend.exportFiles({ ...request, type: 'suggest' });
    if (suggestion.status !== 'suggested') return { status: 'failed', message: suggestion.status === 'failed' ? suggestion.message : '导出范围不可用。' };
    let picked: string | undefined;
    if (request.format === 'directory') {
      const choice = await dialog.showOpenDialog(window, {
        title: locale === 'en' ? 'Choose export folder' : '选择导出目录', properties: ['openDirectory', 'createDirectory']
      });
      if (!choice.canceled) picked = choice.filePaths[0];
    } else {
      const extension = extname(suggestion.name).slice(1);
      const choice = await dialog.showSaveDialog(window, { title: locale === 'en' ? 'Export file' : '导出文件', defaultPath: suggestion.name,
        filters: extension ? [{ name: extension.toUpperCase(), extensions: [extension] }] : undefined });
      if (!choice.canceled) picked = choice.filePath;
    }
    if (!picked) return { status: 'cancelled' };
    if (!isAbsolute(picked)) throw new Error('系统未返回有效的导出位置。');
    const destination = request.format === 'directory' ? await realpath(picked) : join(await realpath(dirname(picked)), basename(picked));
    const result = await backend.exportFiles({ ...request, type: 'write', destination });
    if (result.status === 'failed') return result;
    if (result.status !== 'complete' && result.status !== 'partial') throw new Error('未收到导出结果。');
    return { ...result, locationId: rememberExport(result.path) };
  } catch (error) { return { status: 'failed', message: error instanceof Error ? error.message : String(error) }; }
}
