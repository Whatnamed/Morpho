import { BrowserWindow, dialog, session, shell } from 'electron';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { z } from 'zod';
import type { SelectionAction } from '../shared/contracts';
import { deliveryMime, deliveryPath } from '../shared/deliverables';
import type { Backend } from './backend';
import type { AssetResult, Source } from '../shared/assets';
import { documentFormats } from '../shared/documents';

const previews = new Map<AbortController, { project: string; window?: BrowserWindow }>();
export function closePreviews(project?: string) {
  for (const [controller, view] of previews)
    if (!project || view.project === project) {
      controller.abort();
      view.window?.destroy();
      previews.delete(controller);
    }
}
export async function selectionAction(backend: Backend, parent: BrowserWindow, input: z.infer<typeof SelectionAction>,
  openDocumentCopy:(projectId:string,source:Source)=>Promise<AssetResult>) {
  const { action, ...identity } = input;
  const controller = new AbortController(),
    view: { project: string; window?: BrowserWindow } = { project: input.projectId };
  previews.set(controller, view);
  try {
    const found = await backend.project({ type: 'details', ...identity });
    if (!found.ok || !found.value.details) throw new Error(found.ok ? '修订不可用' : found.error.message);
    const { revision, kind } = found.value.details;
    const primary = revision.assets.find((a) => a.role === 'entry') ?? revision.assets[0];
    async function resolve(source: { kind: 'asset' | 'file'; id: string }) {
      const r = await backend.asset({
        type: 'resolve',
        projectId: input.projectId,
        source,
        variant: 'original',
        page: 1
      });
      controller.signal.throwIfAborted();
      if (!r.ok || !r.value.path) throw new Error(r.ok ? '文件不可用' : r.error);
      return { ...r.value, path: r.value.path };
    }
    if (action === 'cover' || action === 'folder' || action === 'open') {
      if (action === 'cover' && kind !== 'image') throw new Error('请选择图片');
      const source = found.value.details.mediaSource;
      if (!source) throw new Error('无可用源文件');
      if (action==='open' && kind==='document' && source.kind==='asset') {
        const result=await openDocumentCopy(input.projectId,source);
        if (!result.ok) throw new Error(result.error);
        return;
      }
      const { path } = await resolve(source);
      if (action === 'folder') {
        shell.showItemInFolder(path);
        return;
      }
      if (action === 'cover') {
        const r = await backend.project({ type: 'setCover', projectId: input.projectId, source: path });
        if (!r.ok) throw new Error(r.error.message);
        return;
      }
      if (
        !['.png', '.jpg', '.jpeg', '.webp', '.avif', '.tiff', '.gif', ...documentFormats.map(ext=>'.'+ext)].includes(
          extname(path).toLowerCase()
        )
      )
        throw new Error('此文件类型无法直接打开');
      const error = await shell.openPath(path);
      if (error) throw new Error(error);
      return;
    }
    if (kind !== 'deliverable' || !primary || primary.role !== 'entry') throw new Error('交付物缺少 HTML 入口');
    const entry = await resolve({ kind: 'asset', id: primary.assetId });
    if (entry.asset?.mime !== 'text/html' || deliveryMime(entry.path) !== 'text/html')
      throw new Error('入口不是已登记的 HTML');
    if (action === 'browser') {
      const answer = await dialog.showMessageBox(parent, {
        type: 'question',
        message: '外部浏览器打开此 HTML 后，不受 Morpho 预览沙盒限制。',
        buttons: ['取消', '浏览器打开'],
        cancelId: 0,
        defaultId: 0
      });
      if (answer.response === 1) {
        const original = revision.files.find((f) => f.role === 'entry' || f.role === 'source');
        const verified = await resolve(
          original ? { kind: 'file', id: original.fileId } : { kind: 'asset', id: primary.assetId }
        );
        if (deliveryMime(verified.path) !== 'text/html') throw new Error('请选择当前交付物的 HTML 入口');
        if (
          createHash('sha256')
            .update(await readFile(verified.path))
            .digest('hex') !== entry.asset.sha256
        )
          throw new Error('原文件已变更');
        controller.signal.throwIfAborted();
        const error = await shell.openPath(verified.path);
        if (error) throw new Error(error);
      }
      return;
    }
    const origin = 'morpho-delivery://' + randomUUID(),
      index = origin + '/index.html';
    const files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; mime: string }>();
    let bytes = 0;
    for (const ref of revision.assets) {
      if (ref.role !== 'entry' && !ref.role.startsWith('attachment:')) continue;
      const name = ref.role === 'entry' ? 'index.html' : ref.role.slice(11),
        mime = deliveryMime(name);
      if (!deliveryPath(name) || !mime) throw new Error('附件路径或类型不可用');
      const url = origin + '/' + name.split('/').map(encodeURIComponent).join('/');
      if (files.has(url)) throw new Error('重复附件路径');
      const file = ref === primary ? entry : await resolve({ kind: 'asset', id: ref.assetId });
      if (!file.asset || (bytes += file.asset.bytes) > 64 * 1024 * 1024) throw new Error('交付物预览上限 64 MiB');
      const data = await readFile(file.path);
      if (createHash('sha256').update(data).digest('hex') !== file.asset.sha256)
        throw new Error('已登记的文件内容发生变化');
      files.set(url, { bytes: Uint8Array.from(data), mime });
    }
    controller.signal.throwIfAborted();
    const isolated = session.fromPartition('preview-' + randomUUID());
    const csp =
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' " +
      origin +
      "; style-src 'unsafe-inline' " +
      origin +
      '; img-src data: ' +
      origin +
      '; font-src data: ' +
      origin +
      "; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; webrtc 'block'";
    isolated.setPermissionRequestHandler((_w, _p, reply) => reply(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.on('will-download', (e) => e.preventDefault());
    isolated.webRequest.onBeforeRequest((request, reply) => reply({ cancel: !files.has(request.url) }));
    isolated.protocol.handle('morpho-delivery', (request) => {
      const file = files.get(request.url);
      return file && request.method === 'GET'
        ? new Response(file.bytes, {
            headers: {
              'Content-Type': file.mime.startsWith('text/') ? file.mime + '; charset=utf-8' : file.mime,
              'X-DNS-Prefetch-Control': 'off',
              'Content-Security-Policy': csp,
              'X-Content-Type-Options': 'nosniff',
              'Access-Control-Allow-Origin': '*'
            }
          })
        : new Response(null, { status: 403 });
    });
    const win = new BrowserWindow({
      parent,
      width: 960,
      height: 640,
      show: false,
      title: '交付物预览',
      webPreferences: {
        session: isolated,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        devTools: false,
        disableBlinkFeatures: 'WebRTC'
      }
    });
    win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    view.window = win;
    win.setMenu(null);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('will-frame-navigate', (event) => event.preventDefault());
    win.webContents.on('before-input-event', (event, key) => {
      if (key.key === 'Escape') {
        event.preventDefault();
        win.close();
      }
    });
    win.on('closed', () => {
      files.clear();
      isolated.protocol.unhandle('morpho-delivery');
      previews.delete(controller);
    });
    await win.loadURL(index);
    controller.signal.throwIfAborted();
    win.show();
    const capture = await win.webContents.capturePage().catch(() => null);
    return capture && !capture.isEmpty() ? capture.resize({ width: 240 }).toPNG().toString('base64') : undefined;
  } catch (error) {
    view.window?.destroy();
    throw error;
  } finally {
    if (!view.window) previews.delete(controller);
  }
}
