import { app, BrowserWindow, dialog, Menu, session, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { dirname, extname, join, resolve as absolutePath } from 'node:path';
import type { z } from 'zod';
import type { SelectionAction } from '../shared/contracts';
import { deliveryMime, htmlGroup, HTML_DELIVERY_BYTES } from '../shared/deliverables';
import { channels } from '../shared/contracts';
import type { Backend } from './backend';
import type { AssetResult, Source } from '../shared/assets';
import { documentFormats } from '../shared/documents';
import { readFixedBytes } from '../backend/assets/stable-copy';

const previews = new Map<AbortController, { project: string; window?: BrowserWindow }>();
const covers = new Map<string,string>();
export function closePreviews(project?: string) {
  for (const key of covers.keys()) if (!project || key.startsWith(project+':')) covers.delete(key);
  for (const [controller, view] of previews)
    if (!project || view.project === project) {
      controller.abort();
      view.window?.destroy();
      previews.delete(controller);
    }
}
export async function selectionAction(backend: Backend, parent: BrowserWindow, input: z.infer<typeof SelectionAction>,
  openDocumentCopy:(projectId:string,source:Source)=>Promise<AssetResult>, text:(zh:string,en:string)=>string) {
  const { action, ...identity } = input;
  const controller = new AbortController(),
    view: { project: string; window?: BrowserWindow } = { project: input.projectId };
  previews.set(controller, view);
  try {
    const found = await backend.project({ type: 'details', ...identity });
    if (!found.ok || !found.value.details) throw new Error(found.ok ? text('修订不可用',"Revision unavailable") : found.error.message);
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
      if (!r.ok || !r.value.path) throw new Error(r.ok ? text('文件不可用',"File unavailable") : r.error);
      return { ...r.value, path: r.value.path };
    }
    if (action === 'cover' || action === 'folder' || action === 'open') {
      if (action === 'cover' && kind !== 'image') throw new Error(text('请选择图片',"Select an image"));
      const source = found.value.details.mediaSource;
      if (!source) throw new Error(text('无可用源文件',"No source file available"));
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
        throw new Error(text('此文件类型无法直接打开',"This file type cannot be opened directly"));
      const error = await shell.openPath(path);
      if (error) throw new Error(error);
      return;
    }
    if (kind !== 'deliverable' || !primary || primary.role !== 'entry') throw new Error(text('交付物缺少 HTML 入口',"The deliverable has no HTML entry point"));
    if (action === 'browser') {
      const answer = await dialog.showMessageBox(parent, {
        type: 'question',
        message: text('将在外部浏览器打开所选修订及已登记附件。',"Open the selected revision and registered attachments in your browser?"),
        detail: text('外部浏览器不使用 Morpho 预览沙盒。导入稿可能含外部依赖，也可能与最新原始文件不同。',"Your browser runs outside the Morpho preview sandbox. Imported content may load external resources and may differ from the current source file."),
        buttons: [text('取消',"Cancel"), text('浏览器打开',"Open in browser")],
        cancelId: 0,
        defaultId: 0
      });
      if (answer.response!==1) return;
    }
    const entry = await resolve({ kind: 'asset', id: primary.assetId });
    if (entry.asset?.mime !== 'text/html' || deliveryMime(entry.path) !== 'text/html')
      throw new Error(text('入口不是已登记的 HTML',"Not a registered HTML entry point"));
    const manifest=htmlGroup(revision);
    const cacheKey=input.projectId+':'+revision.id+':'+entry.asset.id;
    if (action==='thumbnail' && covers.has(cacheKey)) return covers.get(cacheKey);
    const packageFiles=[];
    let bytes = 0;
    for (const {path,assetId} of manifest) {
      const mime=deliveryMime(path);
      const file = path==='index.html' ? entry : await resolve({kind:'asset',id:assetId});
      if (!file.asset || file.asset.mime!==mime || (bytes += file.asset.bytes) > HTML_DELIVERY_BYTES)
        throw new Error(text('附件类型不符或交付物超过 64 MiB',"Invalid attachment type or deliverable exceeds 64 MiB"));
      const data = await readFixedBytes(file.path,file.asset);
      packageFiles.push({path,disk:file.path,mime,bytes:Uint8Array.from(data)});
    }
    controller.signal.throwIfAborted();
    if (action === 'browser') {
      let openPath=entry.path, staging:string|undefined;
      try {
        if (!revision.content.htmlDelivery || packageFiles.some(file=>file.disk!==absolutePath(dirname(entry.path),file.path))) {
          staging=await mkdtemp(join(app.getPath('temp'),'morpho-delivery-'));
          const result=await backend.exportFiles({type:'write',projectId:input.projectId,format:'directory',destination:staging,
            selection:{kind:'selection',items:[{kind:'object',objectId:input.objectId,revisionId:input.revisionId}]}});
          if (result.status!=='complete') throw new Error(result.status==='failed'?result.message:text('无法准备所选修订的完整附件。',"Could not prepare all attachments for this revision."));
          const folder=(await readdir(result.path,{withFileTypes:true})).find(item=>item.isDirectory());
          if (!folder) throw new Error(text('未找到交付包入口。',"Delivery entry point not found."));
          openPath=join(result.path,folder.name,'index.html');
        }
        controller.signal.throwIfAborted();
        const error = await shell.openPath(openPath);
        if (error) throw new Error(error);
      } catch (error) {
        if (staging) await rm(staging,{recursive:true,force:true}).catch(()=>{});
        throw error;
      }
      return;
    }
    const origin = 'morpho-delivery://' + randomUUID(),
      index = origin + '/index.html';
    const files = new Map(packageFiles.map(file=>[file.path,file]));
    function registered(url:string) {
      try {
        const target=new URL(url);
        if (target.protocol+'//'+target.host===origin) return files.get(decodeURIComponent(target.pathname.slice(1)));
      } catch { /* Invalid URL or path. */ }
      return undefined;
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
    isolated.webRequest.onBeforeRequest((request, reply) => reply({ cancel: !registered(request.url) }));
    isolated.protocol.handle('morpho-delivery', (request) => {
      const file = registered(request.url);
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
      title: text('交付物预览 · ',"Deliverable preview · ")+revision.content.title,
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
    win.on('page-title-updated',event=>event.preventDefault());
    view.window = win;
    win.setMenu(null);
    const previewCommands = action==='preview' ? [
      {label:text('问 AI',"Ask AI"), key:'Y', run:()=>emit('ask')},
      {label:text('修改文字',"Edit text"), key:'T', run:()=>emit('text')},
      {label:text('浏览器打开',"Open in browser"), key:'B', run:()=>void selectionAction(backend,win,{...identity,instanceId:undefined,action:'browser'},openDocumentCopy,text)
        .catch(error=>emit('error',String(error)))},
      {label:text('导出',"Export"), key:'E', run:()=>emit('export')}
    ] : [];
    function emit(action:'ask'|'export'|'text'|'error', message?:string) {
      if (controller.signal.aborted || parent.isDestroyed()) return;
      if (action!=='error' && !win.isDestroyed()) win.close();
      parent.webContents.send(channels.deliveryPreviewAction,{...identity,action,message});
    }
    if (previewCommands.length && process.platform!=='darwin') {
      win.setMenu(Menu.buildFromTemplate([{label:text('交付物',"Deliverable"),submenu:[
        ...previewCommands.map(command=>({label:command.label,accelerator:'CmdOrCtrl+Shift+'+command.key,click:command.run})),
        {label:text('全屏 (F11)',"Full screen (F11)"),click:()=>win.setFullScreen(!win.isFullScreen())},
        {label:text('退出 (Esc)',"Close (Esc)"),click:()=>win.close()}
      ]}]));
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.on('will-frame-navigate', (event) => event.preventDefault());
    win.webContents.on('before-input-event', (event, key) => {
      if (key.type!=='keyDown') return;
      const command=key.shift && (process.platform==='darwin'?key.meta:key.control) && !key.alt &&
        previewCommands.find(command=>command.key===key.key.toUpperCase());
      if (command) {
        event.preventDefault();
        command.run();
      } else if (key.key==='F11') {
        event.preventDefault();
        win.setFullScreen(!win.isFullScreen());
      } else if (key.key === 'Escape') {
        event.preventDefault();
        if (win.isFullScreen()) win.setFullScreen(false);
        else win.close();
      }
    });
    win.on('closed', () => {
      files.clear();
      isolated.protocol.unhandle('morpho-delivery');
      previews.delete(controller);
    });
    await win.loadURL(index);
    controller.signal.throwIfAborted();
    if (action==='preview' || action==='previewReadOnly') win.show();
    const capture = await win.webContents.capturePage().catch(() => null);
    if (action==='thumbnail') win.destroy();
    if (!capture || capture.isEmpty() || controller.signal.aborted) return;
    const cover=capture.resize({ width: 240 }).toPNG().toString('base64');
    if (covers.size>=64) covers.delete(covers.keys().next().value!);
    covers.set(cacheKey,cover);
    return cover;
  } catch (error) {
    view.window?.destroy();
    throw error;
  } finally {
    if (!view.window) previews.delete(controller);
  }
}
