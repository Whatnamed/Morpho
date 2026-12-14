import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ImagePlan } from '../../shared/images';
import { resourceName, resourcePath } from '../storage/project-paths';

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const ignored = new Set(('请 请帮我 帮我 帮 我 给 为 让 需要 想要 生成 绘制 制作 创建 设计 输出 渲染 修改 优化 指令 ' +
  '一 一把 把 一个 一张 一款 一幅 一组 个 张 款 幅 组 的 了 在 将 把 从 到 对 按 和 与 并 以 是 为 用 使用 采用 改成 变成 ' +
  '图 图片 图像 参考 参考图 原图 主体 用途 保持 保留 构图 不变 画面 清晰 高清 高质量 高品质 超 高 质量 精细 细节 写实 真实 感 效果 效果图 ' +
  'a an the of in on to and with for please make create generate render rendering image picture photo realistic photorealistic ' +
  'ultra high quality detailed resolution reference use keep design').split(' '));

export function resultName(plan: ImagePlan) {
  const edit = plan.editor;
  // The guide instructions in the compiled prompt describe transport, not the design.
  const subject = edit ? [edit.userPrompt, edit.optimizedPrompt, ...(edit.notes ?? []).map(note => note.text)].join(' ')
    : plan.matrix ? [plan.matrix.route, plan.matrix.column, ...plan.prompt.split('\n').slice(1)].join(' ') : plan.prompt;
  const text = subject.normalize('NFKC')
    .replace(/根据该方向绘制一张概念预览。|方向:/g, ' ')
    .replace(/(?:参考)?图\s*\d+|参考用途|一[款张把台个幅组]|请帮我|高质量|高品质|超高清|超写实|效果图|(?:[1248]|16)K\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ');
  const seen = new Set<string>();
  let name = '';
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    const key = segment.toLowerCase();
    if (!isWordLike || ignored.has(key) || seen.has(key) || /^\d+$/.test(segment)) continue;
    seen.add(key);
    const gap = name && !/\p{Script=Han}$/u.test(name) && !/^\p{Script=Han}/u.test(segment) ? ' ' : '';
    name += gap + segment;
    if (name.length >= 36 || seen.size >= 8) break;
  }
  return truncate(name, 40) || (edit?.expand ? '扩图' : edit ? '编辑图' : '生成图');
}

function truncate(text: string, length: number) {
  return text.slice(0, length).replace(/[\ud800-\udbff]$/, '').trim();
}

const formats = ['png', 'jpeg', 'webp'];
const destination = (output?: string) => output === 'deliverable' ? 'deliverables' : 'generated';

export function reserveStem(db: DatabaseSync, root: string, nested: string[], plan: ImagePlan, assetId: string) {
  const folder = destination(plan.output);
  const dir = resourcePath(root, folder, nested);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error('图像输出目录已被占用。');
  const suffix = assetId.replaceAll('-', '').slice(0, 12);
  const taken = db.prepare('SELECT 1 FROM image_attempts WHERE stem=? COLLATE NOCASE');
  const registered = db.prepare('SELECT 1 FROM project_files WHERE path=? COLLATE NOCASE UNION ALL SELECT 1 FROM assets WHERE path=? COLLATE NOCASE');
  for (let index = 0; ; index++) {
    const tail = '-' + suffix + (index ? '-' + index : '');
    const budget = 259 - join(dir, tail + '.webp').length;
    if (budget < 2) throw new Error('图像输出路径过长，请缩短项目路径。');
    const title = truncate(plan.resultName ?? '生成图', budget);
    const stem = folder + '/' + resourceName(title + tail);
    if (!taken.get(stem) && formats.every(format => {
      const path = stem + '.' + format;
      return !registered.get(path, path) && !lstatSync(join(root, path), { throwIfNoEntry: false });
    })) return stem;
  }
}

type Identity = { assetId: string; stem: string | null };
export type Publication = Identity & { objectId: string; digest: string; format: string; processed: boolean };

export function publicationPaths({ assetId, stem }: Identity, output?: string) {
  const folder = destination(output);
  const name = stem === null ? assetId : stem.slice(folder.length + 1);
  if (!/^[a-f0-9-]{36}$/.test(assetId) || stem !== null && (stem !== folder + '/' + name || name.length > 100))
    throw new Error('无效的图像文件身份。');
  resourceName(name);
  const temporary = '.morpho/tmp/' + assetId;
  return {
    temporary, original: temporary + '-0', folder,
    path(format: string) {
      if (!formats.includes(format)) throw new Error('无效的图像格式。');
      return folder + '/' + name + '.' + format;
    }
  };
}
