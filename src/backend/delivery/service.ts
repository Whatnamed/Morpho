import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import sharp from 'sharp';
import { deliveryMime, deliveryPath } from '../../shared/deliverables';
import { ExportHostRequest, type ExportHostResult, type ExportSelection, type ExportScope } from '../../shared/exports';
import type { Revision } from '../../shared/projects';
import type { Source } from '../../shared/assets';
import { entries, entryView, listSessions } from '../agent/store';
import { resourceFile } from '../assets/resource-files';
import { AssetService, stableCopy } from '../assets/service';
import { readState } from '../memory/service';
import { ProjectService, type ReadableProject } from '../projects/service';
import { pathKey, within } from '../storage/project-paths';
import { archivePath, exportName, externalDirectory, publishExport, uniqueName, writeText, writeZip } from './export-files';
import { verifyHtmlDependencies } from './html-export';

type File = { source: Exclude<Source, { kind: 'frozen' }>; path?: string; image?: boolean };
type Group = { title: string; key: string; mediaRevisionId?: string; lineage?:string; category?: string; folder?: boolean; files?: File[]; text?: string; session?: string; error?: string };
type Manifest = { groups: Group[]; name: string };
const issue = (error: unknown) => error instanceof Error ? error.message : String(error);
const heading = (title: string) => title.replace(/[\r\n]+/g, ' ').trim() || '未命名';
const imageExtensions = /\.(?:png|jpe?g|webp|gif|avif|tiff?|svg)$/i;
const formatExtension = (type: string, original: string) => {
  if (type === 'jpeg' && /^\.jpe?g$/i.test(original) || type === 'tiff' && /^\.tiff?$/i.test(original) ||
    '.' + type === original.toLowerCase()) return original;
  return '.' + type;
};

function generated(p: ReadableProject) {
  return p.db.prepare(`SELECT o.id, o.head_revision_id AS revisionId, json_extract(h.content, '$.title') AS title,
    (d.id IS NULL) AS candidate, a.path LIKE 'deliverables/%' AS deliverable
    FROM image_results r JOIN objects o ON o.id=r.objectId JOIN assets a ON a.id=r.assetId
    JOIN revisions h ON h.id=o.head_revision_id LEFT JOIN discoverable_objects d ON d.id=o.id
    WHERE o.active=1 AND NOT EXISTS (SELECT 1 FROM project_files f
      JOIN resource_trash_files t ON t.file_id=f.id WHERE f.assetId=r.assetId)
    ORDER BY o.rowid`).all().map(row => ({
    id: String(row.id), revisionId: String(row.revisionId), title: String(row.title), candidate: !!row.candidate, deliverable: !!row.deliverable
  }));
}
function originalFiles(p: ReadableProject) {
  return p.db.prepare(`SELECT f.id,f.path FROM active_project_files f LEFT JOIN assets a ON a.id=f.assetId
    WHERE lower(f.path) NOT LIKE 'generated/%' AND lower(f.path) NOT LIKE 'deliverables/%'
      AND coalesce(a.ownership,'user_file')='user_file' ORDER BY f.path COLLATE NOCASE, f.id`).all()
    .map(row => ({ id: String(row.id), title: String(row.path) }));
}

function htmlGroup(rev: Revision) {
  const files: File[] = [];
  const paths = new Set<string>();
  for (const ref of rev.assets) {
    if (ref.role !== 'entry' && !ref.role.startsWith('attachment:')) continue;
    const path = ref.role === 'entry' ? 'index.html' : ref.role.slice(11);
    const key = path.toLowerCase();
    if (!deliveryPath(path) || !deliveryMime(path) || [...paths].some(other =>
      other === key || other.startsWith(key + '/') || key.startsWith(other + '/'))) throw new Error('附件路径、类型或名称冲突。');
    paths.add(key);
    files.push({ path, source: { kind: 'asset', id: ref.assetId } });
  }
  if (!rev.assets.some(ref => ref.role === 'entry')) throw new Error('交付物缺少 HTML 入口。');
  return files;
}

function selected(p: ReadableProject, item: ExportSelection): Group {
  if (item.kind === 'file') {
    const file = resourceFile(p, item.fileId);
    return { title: file.name, key: 'file:' + file.id, files: [{ source: { kind: 'file', id: file.id } }] };
  }
  const object = p.workspace.object(item.objectId), rev = p.workspace.revision(item.revisionId);
  if (!object.active || rev.objectId !== object.id) throw new Error('选择的对象或修订已失效。');
  const instance = item.instanceId && p.workspace.instance(item.instanceId);
  if (instance && (instance.removed || instance.objectId !== object.id || (instance.fixedRevisionId ?? object.headRevisionId) !== rev.id))
    throw new Error('摆放版本已变化，请重新选择。');
  if (item.current && (instance || object.headRevisionId !== rev.id)) throw new Error('当前修订已变化，请重新选择。');
  const lineage=p.workspace.deliverySource(rev.id)?.revisionId??rev.id;
  const group = { title: rev.content.title, key: 'revision:' + rev.id,lineage };
  if (object.kind === 'topic') return { ...group, text: `# ${heading(group.title)}\n\n${rev.content.text}` };
  if (object.kind === 'link') {
    if (!rev.content.url) throw new Error('所选链接没有登记 URL。');
    return { ...group, text: `# ${heading(group.title)}\n\n${rev.content.url}\n` };
  }
  if (object.kind === 'deliverable') return { ...group, folder: true, files: htmlGroup(rev) };
  const source = p.workspace.revisionMediaSource(rev, instance ? !!instance.fixedRevisionId : !item.current);
  if (!source) throw new Error('所选修订没有可用的文件。');
  return { ...group, key: `${group.key}:${source.kind}:${source.id}`, mediaRevisionId: rev.id,
    files: [{ source, image: object.kind === 'image' }] };
}

function conversation(p: ReadableProject, id: string, name: string) {
  const text: string[] = [];
  const result = p.db.prepare(`SELECT json_extract(r.content,'$.title') AS title FROM objects o
    JOIN revisions r ON r.id=o.head_revision_id WHERE o.id=? AND o.active=1`);
  const images = p.db.prepare(`SELECT json_extract(h.content,'$.title') AS title FROM image_results r
    JOIN image_attempts a ON a.id=r.attemptId JOIN image_slots s ON s.id=a.slotId
    JOIN revisions h ON h.id=r.revisionId JOIN objects o ON o.id=r.objectId
    WHERE s.operationId=? AND o.active=1 ORDER BY s.position,a.rowid`);
  const history = entries(p.db, id);
  const consumed = new Set(history.flatMap(entry => entry.steerId && !entry.queued ? [entry.steerId] : []));
  for (const stored of history) {
    if (stored.queued && stored.steerId && consumed.has(stored.steerId)) continue;
    const entry = entryView(stored);
    if (entry.role === 'user' || entry.role === 'assistant' || entry.role === 'queued') {
      if (!entry.text.trim() && !entry.sources?.length) continue;
      text.push(`## ${{ user: '用户', assistant: '助手', queued: '用户（已排队）' }[entry.role]}\n\n${entry.text}`);
      if (entry.sources?.length) text.push(...entry.sources.map(source => `- 引用：${heading(source.title)}（附件未随此记录嵌入）`));
    } else if (entry.role === 'toolResult' && !entry.isError) {
      const title = entry.resultObjectId ? result.get(entry.resultObjectId)?.title : undefined;
      if (title) text.push('生成的内容：' + heading(String(title)));
      if (entry.operationId) for (const item of images.all(entry.operationId)) text.push('生成的图片：' + heading(String(item.title)));
      if (entry.readingRange) text.push('读取范围：' + entry.readingRange);
      if (entry.webLinks?.length) text.push(...entry.webLinks.map(url => '- 参考：' + url));
    }
  }
  return text.length ? `# ${heading(name)}\n\n${text.join('\n\n')}\n` : '';
}

function manifest(p: ReadableProject, scope: ExportScope): Manifest {
  const groups: Group[] = [];
  let name=scope.kind==='share' ? p.info.name+' - 分享包' : 'Morpho 成果';
  const add = (item: ExportSelection, category?: string, title?: string) => {
    try { groups.push({ ...selected(p, item), category }); }
    catch (error) {
      const id = item.kind === 'file' ? item.fileId : item.revisionId;
      groups.push({ title: title ?? id, key: 'missing:' + id, error: issue(error) });
    }
  };
  const memory = () => {
    const content = readState(p.db, p.info.id).content;
    if (content.trim() || scope.kind === 'memory') groups.push({ key: 'memory', title: '项目记忆', text: content });
  };
  const addSection=(id:string,category?:string)=>{
    const rows=p.db.prepare(`SELECT i.id,i.object_id,coalesce(i.fixed_revision_id,o.head_revision_id) AS revision_id
      FROM instances i JOIN objects o ON o.id=i.object_id WHERE i.sectionId=? AND i.removed=0 AND o.active=1 ORDER BY i.rowid`).all(id);
    for(const row of rows) add({kind:'object',instanceId:String(row.id),objectId:String(row.object_id),revisionId:String(row.revision_id)},category);
  };
  if (scope.kind === 'selection') {
    for (const item of scope.items) add(item);
  } else if (scope.kind==='section') {
    const section=p.workspace.deliverySection(scope.id);
    if(!section || section.rowVersion!==scope.rowVersion) throw new Error('交付区范围已变化，请重新打开导出。');
    name=section.title;
    addSection(section.id);
  } else if (scope.kind === 'memory') memory();
  else {
    const settings = scope.scope, images = generated(p);
    for(const id of new Set(settings.deliverySections)) {
      const section=p.workspace.deliverySection(id);
      if(section) addSection(id,'交付区 - '+exportName(section.title)+' - '+id.slice(0,8));
      else groups.push({title:id,key:'missing-section:'+id,error:'所选交付区已解散。'});
    }
    const deliveryOnly = (id:string) => !!p.db.prepare(`SELECT 1 FROM instances i JOIN canvas_groups g ON g.id=i.sectionId
      WHERE i.object_id=? AND i.removed=0 AND g.delivery=1 AND NOT EXISTS (
        SELECT 1 FROM instances other LEFT JOIN canvas_groups s ON s.id=other.sectionId
        WHERE other.object_id=i.object_id AND other.removed=0 AND coalesce(s.delivery,0)=0)`).get(id);
    for (const { id, revisionId, title, deliverable, candidate } of images) {
      const wantsImage = settings.images === 'all' || settings.images === 'visible' && !candidate ||
        Array.isArray(settings.images) && settings.images.includes(id);
      if (settings.outputs && deliverable && !candidate && !deliveryOnly(id) || wantsImage)
        add({ kind: 'object', objectId: id, revisionId }, deliverable ? '成品' : '高清图', title);
    }
    if (Array.isArray(settings.images)) for (const id of new Set(settings.images)) {
      if (!images.some(image => image.id === id)) groups.push({ title: id, key: 'missing-image:' + id, error: '所选生成图已不在项目范围内。' });
    }
    if (settings.outputs || settings.topics) {
      const objects = p.db.prepare(`SELECT o.id,o.kind,r.id AS revisionId,json_extract(r.content,'$.title') AS title FROM discoverable_objects o
        JOIN revisions r ON r.id=o.head_revision_id WHERE o.kind IN ('topic','deliverable')
        ORDER BY o.sort_id`).all();
      for (const row of objects) {
        if (row.kind === 'topic' ? !settings.topics : !settings.outputs) continue;
        if (deliveryOnly(String(row.id))) continue;
        add({ kind: 'object', objectId: String(row.id), revisionId: String(row.revisionId) }, row.kind === 'topic' ? '文案' : '成品', String(row.title));
      }
    }
    if (settings.sources !== 'none') {
      const files = originalFiles(p), ids = settings.sources;
      for (const { id, title } of files) {
        if (ids !== 'all' && !ids.includes(id)) continue;
        const segments = title.split('/');
        const category = ['原始资料', ...segments.slice(0, -1)].join('/');
        add({ kind: 'file', fileId: id }, category, title);
      }
      if (ids !== 'all') for (const id of new Set(ids)) {
        if (!files.some(file => file.id === id)) groups.push({ title: id, key: 'missing-file:' + id, error: '所选原始资料已不在项目范围内。' });
      }
    }
    if (settings.memory) memory();
    if (settings.conversations) for (const row of listSessions(p.db))
      groups.push({ title: String(row.name), key: String(row.id), category: '对话整理', session: String(row.id) });
  }
  // The chosen delivery sections come first and keep their folder when a general scope also selects the output.
  const unique=new Map<string,Group>();
  for(const group of groups) if(!unique.has(group.key)) unique.set(group.key,group);
  return {groups:[...unique.values()],name:exportName(name)};
}

export class ExportService {
  constructor(private projects: ProjectService, private assets: AssetService) {}

  async request(raw: ExportHostRequest): Promise<ExportHostResult> {
    try {
      const request = ExportHostRequest.parse(raw);
      if (request.type === 'choices') return await this.assets.readForExport(request.projectId, true, async p => ({
        status: 'choices', choices: { images: generated(p).map(({ id, title, candidate }) => ({ id, title, candidate })), sources: originalFiles(p),
          deliverySections:p.db.prepare('SELECT id,title FROM canvas_groups WHERE delivery=1 AND removed=0 ORDER BY rowid').all()
            .map(row=>({id:String(row.id),title:String(row.title)})) }
      }));
      const read = <T>(work: (p: ReadableProject) => Promise<T>) =>
        this.assets.readForExport(request.projectId, request.selection.kind === 'share', work);
      if (request.type === 'suggest') return await read(async p => {
        const spec = manifest(p, request.selection);
        if (!spec.groups.length) throw new Error('所选范围没有可导出的内容。');
        if (request.format !== 'file') return { status: 'suggested', name: spec.name + (request.format === 'zip' ? '.zip' : '') };
        const group = this.single(spec);
        const file = group.files?.[0];
        if (!file) return { status: 'suggested', name: exportName(group.title, '.md') };
        const source = await this.assets.projectSource(p, file.source);
        return { status: 'suggested', name: await this.fileName(group, file, source.name, source.path) };
      });

      const roots = () => this.projects.exportRoots();
      const parent = await externalDirectory(request.format === 'directory' ? request.destination : dirname(request.destination), roots());
      const temporary = await mkdtemp(join(parent, '.morpho-export-'));
      try {
        const ready = join(temporary, 'ready');
        await mkdir(ready);
        const { paths, missing, warnings, name } = await read(async p => {
          await externalDirectory(parent, [...roots(), p.info.path]);
          const spec = manifest(p, request.selection);
          if (request.format === 'file') this.single(spec);
          return this.stage(p, spec, temporary, ready, request.selection.kind==='share');
        });
        if (!paths.length) throw new Error(missing.join('\n') || '所选范围没有可导出的内容。');
        if (missing.length || warnings.length) {
          const report = uniqueName('导出说明.md', new Set(paths.map(path => path.split('/')[0].toLowerCase())));
          await writeText(join(ready, report), '# 导出说明\n\n' + [...missing.map(item => '缺失：' + item), ...warnings]
            .map(item => '- ' + item.replace(/[\r\n]+/g, ' ')).join('\n') + '\n');
          paths.push(report);
        }
        let staged = ready, output = name;
        if (request.format === 'file') {
          if (missing.length || paths.length !== 1) throw new Error(missing.join('\n') || '此选择需要多文件导出。');
          staged = join(ready, paths[0]);
          output = basename(request.destination);
          const expected = extname(paths[0]).toLowerCase(), actual = extname(output).toLowerCase();
          if (expected !== actual && !(/\.jpe?g|\.tiff?/.test(expected) && formatExtension(expected.startsWith('.j') ? 'jpeg' : 'tiff', actual) === actual))
            throw new Error('请保留原格式扩展名 ' + expected + '。');
        } else if (request.format === 'zip') {
          output = basename(request.destination);
          if (extname(output).toLowerCase() !== '.zip') throw new Error('分享归档需要 .zip 扩展名。');
          staged = join(temporary, 'archive');
          await writeZip(ready, paths, staged);
        }
        const path = await publishExport(staged, parent, output, roots(), request.format === 'directory');
        return { status: missing.length ? 'partial' : 'complete', path, name: basename(path), missing, warnings };
      } finally { await rm(temporary, { recursive: true, force: true, maxRetries: 3 }); }
    } catch (error) { return { status: 'failed', message: issue(error) }; }
  }

  private single(spec: Manifest) {
    const picked = spec.groups[0];
    if (picked?.error) throw new Error(picked.error);
    if (!picked || spec.groups.length !== 1 || picked.folder || (picked.files?.length ?? 0) > 1)
      throw new Error('此选择需要多文件导出。');
    return picked;
  }

  private async fileName(group: Group, file: File, filename: string, disk: string) {
    const ext = extname(filename);
    let actual = ext;
    if (file.image || imageExtensions.test(ext)) {
      const meta = await sharp(disk).metadata();
      const format = meta.format === 'heif' && meta.compression === 'av1' ? 'avif' : meta.format;
      if (!imageExtensions.test('.' + format)) throw new Error('实际文件不是支持的原始图像格式。');
      actual = formatExtension(format, ext);
    }
    const name = group.key.startsWith('file:') ? basename(filename, ext) : group.title;
    return exportName(name, actual);
  }

  private async stage(p: ReadableProject, spec: Manifest, temporary: string, ready: string, share:boolean) {
    const paths: string[] = [], missing: string[] = [], warnings: string[] = [];
    const names = new Map<string, Set<string>>();
    const seenFiles = new Set<string>(), seenRevisionBytes = new Set<string>(), seenShare=new Set<string>();
    const root = await realpath(p.info.path);
    for (const group of spec.groups.sort((a,b) => Number(a.key.startsWith('file:')) - Number(b.key.startsWith('file:')))) {
      if (group.error) { missing.push(`${group.title} · ${group.error}`); continue; }
      const holding = join(temporary, randomUUID());
      await mkdir(holding);
      let mainName = exportName(group.title, group.text === undefined ? '' : '.md');
      let fileKey: string | undefined, revisionBytes: string | undefined;
      const staged: { disk: string; path: string }[] = [], dependencyWarnings: string[] = [];
      const fingerprint:string[]=[];
      try {
        const text = group.session ? conversation(p, group.session, group.title) || undefined : group.text;
        if (text !== undefined) {
          if(share && group.lineage) fingerprint.push(text);
          mainName = exportName(group.title, '.md');
          const disk = join(holding, 'text');
          await writeText(disk, text);
          staged.push({ disk, path: mainName });
        }
        for (const [index, file] of (group.files ?? []).entries()) {
          const source = await this.assets.projectSource(p, file.source);
          const disk = join(holding, String(index));
          if (file.path && (!source.asset || source.asset.mime !== deliveryMime(file.path) || source.asset.mime !== deliveryMime(source.name)))
            throw new Error('实际登记资产类型与附件类型不一致：' + file.path);
          const before = await lstat(source.path);
          const actual = await realpath(source.path);
          if (!before.isFile() || !within(actual, root))
            throw new Error('文件路径已变化。');
          const proof = await stableCopy(actual, disk, file.source.kind === 'asset' ? source.asset?.sha256 : undefined);
          if(share && group.lineage) fingerprint.push((file.path??'')+':'+proof.sha256);
          const current = await lstat(source.path);
          if (current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs ||
            current.ctimeMs !== before.ctimeMs || pathKey(await realpath(source.path)) !== pathKey(actual))
            throw new Error('文件在导出期间发生变化。');
          if (!group.folder) {
            fileKey = pathKey(actual) + '\0' + proof.sha256;
            if (group.mediaRevisionId) {
              revisionBytes = group.mediaRevisionId + ':' + proof.sha256;
              if (seenRevisionBytes.has(revisionBytes)) break;
            } else if (seenFiles.has(fileKey)) break;
            mainName = await this.fileName(group, file, source.name, disk);
          }
          staged.push({ disk, path: file.path ?? mainName });
        }
        if (group.folder) for (const dependency of await verifyHtmlDependencies(staged))
          dependencyWarnings.push(`${group.title} / ${dependency} 含外部依赖，外部资源未下载。`);
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (failure.code && (failure.path && failure.path.startsWith(holding) ||
          !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(failure.code))) throw error;
        missing.push(`${group.title} · ${issue(error)}`);
        await rm(holding, { recursive: true, force: true });
        continue;
      }
      if (fileKey) seenFiles.add(fileKey);
      if (revisionBytes) seenRevisionBytes.add(revisionBytes);
      if (!staged.length) { await rm(holding, { recursive: true, force: true }); continue; }
      if(share && group.lineage) {
        const key=JSON.stringify([group.lineage,...fingerprint.sort()]);
        if(seenShare.has(key)) {await rm(holding,{recursive:true,force:true}); continue;}
        seenShare.add(key);
      }
      const category = group.category ?? '';
      const taken = names.get(category.toLowerCase()) ?? new Set<string>();
      names.set(category.toLowerCase(), taken);
      mainName = uniqueName(mainName, taken, group.folder);
      for (const file of staged) {
        const relative = archivePath([category, mainName, group.folder ? file.path : ''].filter(Boolean).join('/'));
        const target = join(ready, relative);
        await mkdir(dirname(target), { recursive: true });
        await rename(file.disk, target);
        paths.push(relative);
      }
      warnings.push(...dependencyWarnings);
      await rm(holding, { recursive: true, force: true });
    }
    return { paths, missing, warnings, name: spec.name };
  }
}
