import { collapsedCanvasCards } from '../../shared/canvas-placement';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import sharp from 'sharp';
import { materialPath } from '../storage/project-paths';
import type { WorkspaceService } from '../workspace/workspace';
import { imageRecoveryPending } from '../images/store';

const width = 512, height = 288;

export function presentation(db: DatabaseSync, id: string, version = 7) {
  const updatedAt = version >= 7 ? db.prepare('SELECT updatedAt FROM project_presentation WHERE id=1').get()?.updatedAt : null;
  const settings = version >= 5 ? db.prepare('SELECT overview, updated_at FROM project_settings WHERE project_id=?').get(id) : undefined;
  const cover = version >= 7 ? db.prepare('SELECT revision,kind FROM project_covers WHERE data IS NOT NULL ORDER BY kind DESC LIMIT 1').get() : undefined;
  return {
    overview: String(settings?.overview ?? ''),
    updatedAt: updatedAt === null || updatedAt === undefined ? Number(settings?.updated_at) || null : Number(updatedAt),
    cover: cover ? String(cover.revision) : null,
    manualCover: cover?.kind === 'manual',
    recoveryPending: imageRecoveryPending(db, id, true),
    presentationCached: true
  };
}

export async function manualCover(source: string) {
  const info = lstatSync(source);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('请选择小于 32 MiB 的本地图像文件。');
  const pipeline = sharp(source, { limitInputPixels: 50_000_000 });
  const head = await pipeline.metadata();
  if (!['png', 'jpeg', 'webp', 'heif', 'gif', 'tiff'].includes(head.format)) throw new Error('请选择支持的位图文件。');
  return pipeline.rotate().resize(width, height, { fit: 'cover' }).png().toBuffer();
}

export async function refreshPreview(db: DatabaseSync, workspace: WorkspaceService, root: string) {
  const revision = String(db.prepare('SELECT canvasRevision FROM project_presentation WHERE id=1').get()?.canvasRevision);
  const existing = db.prepare("SELECT revision FROM project_covers WHERE kind='auto'").get();
  if (String(existing?.revision ?? '').startsWith(`${revision}-`)) return;
  const scene=workspace.canvas(),nodes=collapsedCanvasCards(scene).slice(0,48);
  const sections=scene.groups?.filter(g=>g.kind==='section').slice(0,48)??[];
  const layout=[...sections,...nodes];
  let png: Buffer | null = null;
  if (layout.length) {
    const canvas = createCanvas(width, height), ctx = canvas.getContext('2d');
    const left = Math.min(...layout.map(n => n.geometry.x)), top = Math.min(...layout.map(n => n.geometry.y));
    const right = Math.max(...layout.map(n => n.geometry.x + n.geometry.width));
    const bottom = Math.max(...layout.map(n => n.geometry.y + n.geometry.height));
    const scale = Math.min(2, (width - 32) / (right - left), (height - 32) / (bottom - top));
    ctx.fillStyle = '#f7f7f5'; ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle='#abb6ae';
    for(const section of sections){
      const {x,y,width:w,height:h}=section.geometry;
      ctx.strokeRect(16+(x-left)*scale,16+(y-top)*scale,w*scale,h*scale);
      ctx.fillStyle='#45504a';ctx.fillText(section.title,18+(x-left)*scale,27+(y-top)*scale,w*scale);
    }
    let images = 0;
    for (const node of nodes) {
      const { x, y, width: w, height: h } = node.geometry;
      const px = 16 + (x - left) * scale, py = 16 + (y - top) * scale, pw = w * scale, ph = h * scale;
      if (pw < 2 || ph < 2) continue;
      ctx.fillStyle = '#fff'; ctx.fillRect(px, py, pw, ph);
      ctx.strokeStyle = '#a7afa9'; ctx.strokeRect(px, py, pw, ph);
      const asset = node.primaryAsset;
      const file = node.primaryFile;
      const fixed=asset && (!file || asset.ownership!=='user_file') ? asset : undefined;
      const source=fixed ? (fixed.mime.startsWith('image/')?fixed.path:null) : file && file.status!=='missing'&&node.kind==='image'?file.path:null;
      if (source && images++ < 8) {
        try {
          const path = materialPath(root, source, !!fixed);
          const info = lstatSync(path);
          if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error('Image unavailable for preview');
          const input=await readFile(path);
          if (fixed && createHash('sha256').update(input).digest('hex')!==db.prepare('SELECT sha256 FROM assets WHERE id=?').get(fixed.id)?.sha256)
            throw new Error('Fixed image changed');
          const bytes = await sharp(input, { limitInputPixels: 50_000_000 }).resize(384, 216, { fit: 'inside' }).png().toBuffer();
          ctx.drawImage(await loadImage(bytes), px, py, pw, ph);
          continue;
        } catch { /* The card's text remains visible if its source is unavailable. */ }
      }
      if (pw > 16 && ph > 15) {
        ctx.font = '12px sans-serif'; ctx.fillStyle = '#222';
        ctx.fillText(node.content.title.slice(0, 80), px + 5, py + 14, pw - 10);
        if (ph > 32) {
          ctx.font = '10px sans-serif'; ctx.fillStyle = '#606560';
          ctx.fillText(node.content.text.split('\n')[0].slice(0, 100), px + 5, py + 29, pw - 10);
        }
      }
    }
    png = canvas.toBuffer('image/png');
  }
  if (String(db.prepare('SELECT canvasRevision FROM project_presentation WHERE id=1').get()?.canvasRevision)!==revision) return;
  db.prepare("INSERT INTO project_covers VALUES ('auto', ?, ?) ON CONFLICT(kind) DO UPDATE SET revision=excluded.revision,data=excluded.data")
    .run(`${revision}-${randomUUID()}`, png);
}
