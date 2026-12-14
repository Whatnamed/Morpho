import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNode, parseDocument, stringify, visit } from 'yaml';
import { z } from 'zod';
import {
  MAX_SKILL_FILE_BYTES,
  SkillCatalog,
  SkillManagementRequest,
  SkillOpenRequest,
  SkillProjectOverride,
  SkillRequest,
  type SkillChangeEvent,
  type SkillDetail,
  type SkillManagementResult,
  type SkillOpenTarget,
  type SkillResult,
  SkillSummary,
  type SkillSource
} from '../../shared/skills';
import type { AppPreferencesService } from '../config/app-preferences';
import type { ProjectService } from '../projects/service';
import { replaceFileAtomically } from '../storage/atomic-file';
import { ProjectError, transaction } from '../storage/database';
import { pathKey, resourceName, within } from '../storage/project-paths';
import { copyPackage, fileActions, ordinaryPath, packageEntries, skillFile } from './files';
import { SkillWatch } from './watch';

const SKILL_FILE = 'SKILL.md';
const STANDARD_YAML_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:seq',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float'
]);

const Frontmatter = z.object({
  name: z.string().trim().min(1, 'frontmatter 缺少有效 name').max(120),
  description: z.string().trim().min(1, 'frontmatter 缺少有效 description').max(1000)
});

type DiscoveredSkill = {
  id: string;
  source: SkillSource;
  mountId?: string;
  sourceRoot: string;
  skillRoot: string;
  relativePath: string;
  name: string;
  description: string;
  status: 'valid' | 'invalid';
  error?: string;
};

type SourceRoot = { source: SkillSource; path: string; mountId?: string; projectRoot?: string };

export type SkillReadResult = {
  skillId: string;
  skillName: string;
  path: string;
  text: string;
  startChar: number;
  endChar: number;
  totalChars: number;
  truncated: boolean;
};

export type EffectiveSkillEntry = {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
};

function defaultBuiltinSkillsDir(): string {
  const candidates: string[] = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'skills'));
  }
  const here = dirname(fileURLToPath(import.meta.url));
  candidates.push(
    resolve(here, '../../../resources/skills'),
    resolve(here, '../../resources/skills'),
    resolve(here, '../resources/skills'),
    resolve(process.cwd(), 'resources/skills')
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {
        /* try next candidate */
      }
    }
  }
  return resolve(process.cwd(), 'resources/skills');
}

function parseSkillFrontmatter(raw: string): { ok: true; name: string; description: string } | { ok: false; error: string } {
  const normalized = raw.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { ok: false, error: 'SKILL.md 缺少合法的 YAML frontmatter（--- ... ---）。' };
  const doc = parseDocument(match[1], { schema: 'core', uniqueKeys: true });
  if (doc.errors.length > 0) {
    return { ok: false, error: `YAML frontmatter 解析失败：${doc.errors[0].message}` };
  }
  let disallowedTag: string | null = null;
  visit(doc, (_key, node) => {
    if (isNode(node) && node.tag && !STANDARD_YAML_TAGS.has(node.tag)) {
      disallowedTag = node.tag;
      return visit.BREAK;
    }
    return undefined;
  });
  if (disallowedTag) {
    return { ok: false, error: `禁止在 SKILL.md frontmatter 中使用自定义 YAML 标签：${disallowedTag}` };
  }
  const value = doc.toJS({ maxAliasCount: 0 });
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'SKILL.md frontmatter 必须是键值映射。' };
  }
  const parsed = Frontmatter.safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'SKILL.md frontmatter 字段无效。' };
  }
  return { ok: true, name: parsed.data.name, description: parsed.data.description };
}

function readUtf8Text(filePath: string) {
  const file = openSync(filePath, 'r');
  try {
    const info = fstatSync(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new ProjectError('invalid', '目标不是独立的普通文件。');
    const tooLarge = () => new ProjectError('invalid', '文件体积超过 256 KB 上限。');
    if (info.size > MAX_SKILL_FILE_BYTES) throw tooLarge();
    const size = Number(info.size);
    const raw = Buffer.allocUnsafe(size + 1);
    let length = 0;
    while (length < raw.length) {
      const count = readSync(file, raw, length, raw.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_SKILL_FILE_BYTES) throw tooLarge();
    const after = fstatSync(file, { bigint: true });
    if (length !== size || after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) {
      throw new ProjectError('conflict', '读取时 Skill 文件发生变化，请刷新。');
    }
    const bytes = raw.subarray(0, length);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw new ProjectError('invalid', 'Skill 文件包含非法空字节，拒绝作为文本读取。');
    return { text, bytes, info };
  } finally {
    closeSync(file);
  }
}

function editVersion(path: string, snapshot: ReturnType<typeof readUtf8Text>) {
  const { dev, ino, birthtimeNs } = snapshot.info;
  return createHash('sha256').update(JSON.stringify([pathKey(path), String(dev), String(ino), String(birthtimeNs)]))
    .update(snapshot.bytes).digest('hex');
}

function canEdit(skill: DiscoveredSkill) {
  return skill.source === 'user' || skill.source === 'project';
}

function skillFailure(error: unknown): Extract<SkillResult, { ok: false }> {
  const code = error instanceof ProjectError && (error.code === 'closed' || error.code === 'storage') ? error.code : 'invalid';
  return { ok: false as const, error: { code, message: error instanceof Error ? error.message : 'Skill 请求无效。' } };
}

export class SkillService {
  private readonly builtinDir: string;
  private readonly userSkillsDir: string;
  private readonly watch: SkillWatch;
  private readonly emit: (event: SkillChangeEvent) => void;

  constructor(
    private readonly dataDirectory: string,
    private projects: ProjectService,
    private prefs: AppPreferencesService,
    options: { builtinDir?: string; emit?: (event: SkillChangeEvent) => void } = {}
  ) {
    this.dataDirectory = resolve(dataDirectory);
    this.builtinDir = resolve(options.builtinDir ?? defaultBuiltinSkillsDir());
    this.userSkillsDir = join(this.dataDirectory, 'skills');
    this.emit = options.emit ?? (() => undefined);
    this.watch = new SkillWatch(this.emit);
  }

  private authorizeSourceRoot(root: SourceRoot): { status: 'missing' } | { status: 'ok' } | { status: 'rejected'; error: string } {
    try {
      if (root.source === 'project' && (!root.projectRoot || !ordinaryPath(root.projectRoot).isDirectory() ||
          !ordinaryPath(dirname(root.path)).isDirectory())) {
        throw new ProjectError('invalid', '项目目录不可访问。');
      }
      if (root.source === 'user') {
        let ancestor = this.dataDirectory;
        while (!lstatSync(ancestor, { throwIfNoEntry: false }) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
        if (!ordinaryPath(ancestor).isDirectory()) throw new ProjectError('invalid', '应用数据目录不可访问。');
      }
      if (!lstatSync(root.path, { throwIfNoEntry: false })) return { status: 'missing' };
      if (!ordinaryPath(root.path).isDirectory()) throw new ProjectError('invalid', '来源不是目录。');
      return { status: 'ok' };
    } catch {
      return { status: 'rejected', error: 'Skill 来源包含链接、目录联接或重定向，或目录不可访问。' };
    }
  }

  private projectRoot(projectId: string): SourceRoot {
    const projectRoot = this.projects.context(projectId).info.path;
    return { source: 'project', path: join(projectRoot, '.morpho', 'skills'), projectRoot };
  }

  closeProject(projectId: string) { this.watch.remove(projectId); }
  shutdown() { this.watch.shutdown(); }

  private scanRoot(root: SourceRoot, auth = this.authorizeSourceRoot(root)): DiscoveredSkill[] {
    const { source, path, mountId } = root;
    const idFor = (rel: string) => source === 'external' ? `external:${mountId}:${rel || '.'}` : `${source}:${rel || basename(path)}`;
    const pack = (relativePath: string): DiscoveredSkill => ({
      id: idFor(relativePath),
      source,
      mountId,
      sourceRoot: path,
      skillRoot: relativePath ? join(path, relativePath) : path,
      relativePath: relativePath || '.',
      name: relativePath || basename(path) || source,
      description: '',
      status: 'invalid'
    });
    if (auth.status === 'missing' && source !== 'external') return [];
    if (auth.status !== 'ok') {
      const error = auth.status === 'missing' ? '挂载目录已移除或不可访问。' : auth.error;
      return [{ ...pack(''), id: source === 'external' ? `external:${mountId}:_root` : `${source}:_root`, error }];
    }

    const inspectSkillDir = (relativePath: string): DiscoveredSkill | null => {
      const skill = pack(relativePath);
      try {
        if (!ordinaryPath(skill.skillRoot).isDirectory()) return null;
        if (relativePath) resourceName(relativePath);
        if (!lstatSync(join(skill.skillRoot, SKILL_FILE), { throwIfNoEntry: false })) return null;
        const parsed = parseSkillFrontmatter(readUtf8Text(skillFile(skill.skillRoot, SKILL_FILE)).text);
        return parsed.ok
          ? { ...skill, name: parsed.name, description: parsed.description, status: 'valid' }
          : { ...skill, error: parsed.error };
      } catch (error) {
        return { ...skill, error: skillFailure(error).error.message };
      }
    };

    const self = inspectSkillDir('');
    if (self) return [self];
    try {
      return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
        if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) return [];
        const found = inspectSkillDir(entry.name);
        return found ? [found] : [];
      });
    } catch {
      return [{ ...pack(''), error: '无法读取 Skill 来源目录。' }];
    }
  }

  private scanScope(scope: string, roots: SourceRoot[], refresh: boolean) {
    const sources = roots.map(root => {
      const auth = this.authorizeSourceRoot(root);
      return { path: root.path, authorized: auth.status === 'ok', items: this.scanRoot(root, auth) };
    });
    if (refresh || this.watch.needsUpdate(scope)) this.watch.update(scope, sources);
    return sources.flatMap(source => source.items);
  }

  private readProjectOverrides(projectId: string): Map<string, SkillProjectOverride> {
    const p = this.projects.context(projectId);
    const rows = p.db.prepare('SELECT skill_id,mode FROM project_skill_overrides').all();
    return new Map(rows.map((row) => [String(row.skill_id), SkillProjectOverride.parse(String(row.mode))]));
  }

  private buildCatalog(projectId?: string, forceRefresh = false): { catalog: SkillCatalog; discovered: Map<string, DiscoveredSkill> } {
    const prefs = this.prefs.readGlobal();
    const root = projectId ? this.projectRoot(projectId) : undefined;
    const items = this.scanScope('', [
      { source: 'builtin', path: this.builtinDir },
      { source: 'user', path: this.userSkillsDir },
      ...prefs.skills.mountedDirs.map(mount => ({ source: 'external' as const, path: mount.path, mountId: mount.id }))
    ], forceRefresh);
    const projectSkillsDir = root?.path ?? null;
    const projectOverrides = projectId ? this.readProjectOverrides(projectId) : new Map<string, SkillProjectOverride>();
    if (projectId && root) items.push(...this.scanScope(projectId, [root], forceRefresh));

    const discovered = new Map<string, DiscoveredSkill>();
    for (const item of items) discovered.set(item.id, item);

    const draftSummaries: SkillSummary[] = items.map((item) => {
      const globalEnabled =
        item.source === 'project'
          ? null
          : item.source === 'builtin'
            ? prefs.skills.states[item.id] !== 'disabled'
            : prefs.skills.states[item.id] === 'enabled';
      const projectOverride: SkillProjectOverride | null = projectId
        ? projectOverrides.get(item.id) ?? (item.source === 'project' ? 'disable' : 'inherit')
        : null;

      let effectiveEnabled = false;
      if (item.status === 'valid') {
        if (item.source === 'project') {
          effectiveEnabled = projectOverride === 'enable';
        } else if (projectId && projectOverride === 'enable') {
          effectiveEnabled = true;
        } else if (projectId && projectOverride === 'disable') {
          effectiveEnabled = false;
        } else {
          effectiveEnabled = Boolean(globalEnabled);
        }
      }

      return {
        id: item.id,
        source: item.source,
        ...(item.mountId ? { mountId: item.mountId } : {}),
        name: item.name,
        description: item.description,
        relativePath: item.relativePath,
        status: item.status,
        ...(item.error ? { error: item.error } : {}),
        globalEnabled,
        projectOverride,
        effectiveEnabled,
        conflict: false,
        conflictWith: []
      };
    });

    // Detect duplicate normalized names among enabled skills; conflicting copies must NOT both enter active L1.
    const byName = new Map<string, SkillSummary[]>();
    for (const skill of draftSummaries) {
      if (!skill.effectiveEnabled || skill.status !== 'valid') continue;
      const key = skill.name.trim().toLowerCase();
      const group = byName.get(key) ?? [];
      group.push(skill);
      byName.set(key, group);
    }
    for (const group of byName.values()) {
      if (group.length <= 1) continue;
      for (const skill of group) {
        skill.conflict = true;
        skill.conflictWith = group.filter((other) => other.id !== skill.id).map((other) => other.id);
        skill.effectiveEnabled = false;
      }
    }

    // Deterministic stable ordering by name then id.
    draftSummaries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
    const effectiveIds = draftSummaries.filter((s) => s.effectiveEnabled && !s.conflict && s.status === 'valid').map((s) => s.id);

    return {
      catalog: SkillCatalog.parse({
        skills: draftSummaries,
        mountedDirs: prefs.skills.mountedDirs,
        effectiveIds,
        userSkillsDir: this.userSkillsDir,
        projectSkillsDir
      }),
      discovered
    };
  }

  catalog(projectId?: string, forceRefresh = false): SkillCatalog {
    return this.buildCatalog(projectId, forceRefresh).catalog;
  }

  effectiveSkills(projectId: string): EffectiveSkillEntry[] {
    const cat = this.catalog(projectId);
    return cat.skills
      .filter((s) => s.effectiveEnabled && !s.conflict && s.status === 'valid')
      .map((s) => ({ id: s.id, name: s.name, description: s.description, source: s.source }));
  }

  validateSelection(projectId: string, skillIds: string[]): { ok: true; skills: SkillSummary[] } | { ok: false; message: string } {
    if (!skillIds.length) return { ok: true, skills: [] };
    const cat = this.catalog(projectId);
    const byId = new Map(cat.skills.map((s) => [s.id, s]));
    const selected: SkillSummary[] = [];
    const seenIds = new Set<string>();
    for (const id of skillIds) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const skill = byId.get(id);
      if (!skill) {
        return { ok: false, message: `所选 Skill 不可用或已移除：${id}。请移除后重试。` };
      }
      if (skill.status !== 'valid') {
        return { ok: false, message: `所选 Skill「${skill.name}」无效：${skill.error ?? '解析失败'}。` };
      }
      if (skill.conflict) {
        return {
          ok: false,
          message: `所选 Skill「${skill.name}」存在同名启用冲突（${skill.conflictWith.join('、')}），请停用重复副本后再发送。`
        };
      }
      if (!skill.effectiveEnabled) {
        return { ok: false, message: `所选 Skill「${skill.name}」当前未在项目中启用，请启用或移除后再发送。` };
      }
      selected.push(skill);
    }
    return { ok: true, skills: selected };
  }

  readSkillFile(
    projectId: string,
    skillId: string,
    relativePath = 'SKILL.md',
    startChar = 0,
    maxChars = 12_000
  ): SkillReadResult {
    const { catalog: cat, discovered: discoveredMap } = this.buildCatalog(projectId);
    const summary = cat.skills.find((s) => s.id === skillId);
    if (!summary) throw new ProjectError('invalid', `Skill 不在当前项目范围内或不存在：${skillId}`);
    if (summary.status !== 'valid') throw new ProjectError('invalid', `Skill 无效：${summary.error ?? '解析失败'}`);
    if (summary.conflict) {
      throw new ProjectError('invalid', `Skill「${summary.name}」存在同名启用冲突，请先在配置中明确启停副本。`);
    }
    if (!summary.effectiveEnabled) {
      throw new ProjectError('invalid', `Skill「${summary.name}」当前未启用，拒绝读取。`);
    }
    const discovered = discoveredMap.get(skillId);
    if (!discovered) throw new ProjectError('invalid', `找不到 Skill 路径：${skillId}`);

    const { text } = readUtf8Text(skillFile(this.packageRoot(discovered, projectId), relativePath));
    const boundedStart = Math.max(0, Math.min(startChar, text.length));
    const boundedMax = Math.max(1, Math.min(maxChars, 24_000));
    const slice = text.slice(boundedStart, boundedStart + boundedMax);
    const endChar = boundedStart + slice.length;
    return {
      skillId,
      skillName: summary.name,
      path: relativePath,
      text: slice,
      startChar: boundedStart,
      endChar,
      totalChars: text.length,
      truncated: endChar < text.length || boundedStart > 0
    };
  }

  private requireSkill(skillId: string, projectId?: string, valid = false) {
    const skill = this.buildCatalog(projectId).discovered.get(skillId);
    if (!skill || (valid && skill.status !== 'valid')) throw new ProjectError('invalid', 'Skill 不在当前作用域、已移除或无效。');
    return skill;
  }

  private packageRoot(skill: DiscoveredSkill, projectId?: string) {
    const root = skill.source === 'project' && projectId ? this.projectRoot(projectId) :
      { source: skill.source, path: skill.sourceRoot };
    const auth = this.authorizeSourceRoot(root);
    if (auth.status !== 'ok') throw new ProjectError('invalid', auth.status === 'rejected' ? auth.error : 'Skill 来源目录不存在。');
    const path = skill.relativePath === '.' ? root.path : join(root.path, resourceName(skill.relativePath));
    if (!ordinaryPath(path).isDirectory()) throw new ProjectError('invalid', 'Skill 包不是目录。');
    return path;
  }

  private ownRoot(projectId?: string) {
    const root = projectId ? this.projectRoot(projectId) : { source: 'user' as const, path: this.userSkillsDir };
    const auth = this.authorizeSourceRoot(root);
    if (auth.status === 'rejected') throw new ProjectError('invalid', auth.error);
    if (auth.status === 'missing') {
      mkdirSync(root.path, { recursive: true });
      if (this.authorizeSourceRoot(root).status !== 'ok') throw new ProjectError('invalid', '无法验证新建的 Skill 目录。');
      this.watch.invalidate(projectId ?? '');
    }
    return root;
  }

  private detail(skill: DiscoveredSkill, file: string, projectId?: string): SkillDetail {
    let root: string;
    try { root = this.packageRoot(skill, projectId); }
    catch (error) {
      return { kind: 'detail', file, files: [], omittedFiles: false, canOpen: false, canLocate: false, canDelete: false,
        preview: { kind: 'unavailable', message: skillFailure(error).error.message } };
    }
    const { entries, omitted } = packageEntries(root, false);
    const files = entries.filter(entry => !entry.directory && entry.path !== SKILL_FILE).map(entry => {
      const { previewable, openable } = fileActions(entry.path);
      return { path: entry.path, previewable, openable: openable && skill.source !== 'builtin' };
    }).sort((a, b) => a.path.localeCompare(b.path));
    let preview: SkillDetail['preview'];
    let canLocate = false;
    try {
      const target = skillFile(root, file);
      canLocate = true;
      const { previewable, markdown } = fileActions(file);
      if (!previewable) throw new ProjectError('invalid', '此文件类型可在目录中定位。');
      const snapshot = readUtf8Text(target);
      preview = { kind: 'text', text: snapshot.text, markdown: markdown && (file !== SKILL_FILE || skill.status === 'valid'),
        editVersion: canEdit(skill) ? editVersion(target, snapshot) : undefined };
    } catch (error) {
      preview = { kind: 'unavailable', message: skillFailure(error).error.message };
    }
    return { kind: 'detail', file, preview, files, omittedFiles: omitted, canOpen: true, canLocate,
      canDelete: skill.relativePath !== '.' && (skill.source === 'user' || skill.source === 'project') };
  }

  private saveFile(skill: DiscoveredSkill, request: Extract<SkillManagementRequest, { type: 'save' }>) {
    if (!canEdit(skill) || !fileActions(request.file).previewable) {
      throw new ProjectError('invalid', '只能就地保存自管 Skill 中可读取的文本文件。');
    }
    request.file.split('/').forEach(part => resourceName(part));
    const current = () => {
      let target: string;
      let snapshot: ReturnType<typeof readUtf8Text>;
      try {
        target = skillFile(this.packageRoot(skill, request.projectId), request.file);
        snapshot = readUtf8Text(target);
      } catch { throw new ProjectError('conflict', 'Skill 文件已变化或无法读取。草稿仍保留，请核对磁盘版本。'); }
      if (editVersion(target, snapshot) !== request.expectedVersion) {
        throw new ProjectError('conflict', 'Skill 文件已在其他位置修改或替换。草稿仍保留，请核对磁盘版本。');
      }
      return { target, snapshot };
    };
    const { target, snapshot } = current();
    const hasBom = snapshot.bytes[0] === 0xef && snapshot.bytes[1] === 0xbb && snapshot.bytes[2] === 0xbf;
    const text = hasBom ? '\ufeff' + request.text : request.text;
    const data = Buffer.from(text, 'utf8');
    if (text.includes('\0') || data.toString('utf8') !== text) {
      throw new ProjectError('invalid', 'Skill 文本包含无法保存为 UTF-8 的字符。');
    }
    if (data.length > MAX_SKILL_FILE_BYTES) throw new ProjectError('invalid', '文件体积超过 256 KB 上限。');
    if (snapshot.bytes.equals(data)) return;
    try {
      replaceFileAtomically(target, data, { mode: Number(snapshot.info.mode), beforeReplace: current });
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      throw new ProjectError('storage', '无法写入 Skill 文件，请检查文件权限或占用情况。');
    }
    this.emit(skill.source === 'project' ? { projectId: request.projectId } : {});
  }

  private publish(name: string, projectId: string | undefined, populate: (path: string) => void) {
    const root = this.ownRoot(projectId);
    if (lstatSync(join(root.path, SKILL_FILE), { throwIfNoEntry: false })) {
      throw new ProjectError('invalid', 'Skill 来源本身是单包目录，无法在其中创建独立的 Skill。');
    }
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'skill';
    const folder = `${slug}-${randomUUID()}`;
    const target = join(root.path, folder);
    const temporary = mkdtempSync(join(root.path, '.skill-'));
    try {
      populate(temporary);
      if (lstatSync(target, { throwIfNoEntry: false })) throw new ProjectError('invalid', '目标 Skill 目录已存在。');
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { recursive: true, force: true });
      throw error;
    }
    this.watch.invalidate(projectId ?? '');
    this.emit(projectId ? { projectId } : {});
    return `${root.source}:${folder}`;
  }

  private deleteSkill(skill: DiscoveredSkill, projectId?: string) {
    if (skill.relativePath === '.' || (skill.source !== 'user' && skill.source !== 'project')) {
      throw new ProjectError('invalid', '只能删除自管来源下的具体 Skill 包。');
    }
    const path = this.packageRoot(skill, projectId);
    packageEntries(path, true, Infinity);
    try {
      rmSync(path, { recursive: true });
    } finally {
      this.watch.invalidate(skill.source === 'project' ? projectId! : '');
      this.emit(skill.source === 'project' ? { projectId } : {});
    }
    try {
      if (skill.source === 'user' && Object.hasOwn(this.prefs.readGlobal().skills.states, skill.id)) {
        this.prefs.updateGlobal(current => {
          delete current.skills.states[skill.id];
          return current;
        });
      }
      for (const p of this.projects.connections()) {
        if (skill.source === 'user' || p.info.id === projectId) {
          transaction(p.db, () => p.db.prepare('DELETE FROM project_skill_overrides WHERE skill_id=?').run(skill.id));
        }
      }
    } catch (error) {
      throw new ProjectError('storage', `Skill 文件已删除，但无法清理部分配置：${skillFailure(error).error.message}`);
    }
  }

  manage(raw: SkillManagementRequest): SkillManagementResult {
    try {
      const request = SkillManagementRequest.parse(raw);
      const { projectId } = request;
      if (request.type === 'create') {
        // Titles are never used as paths. Keep path, control and reserved-name checks,
        // but allow ordinary editorial punctuation in the display name.
        resourceName(request.name.replace(/[<>:"|?*]/g,'-'));
        const fields = Frontmatter.parse(request);
        const markdown = `---\n${stringify(fields)}---\n\n# ${fields.name}\n`;
        const id = this.publish(fields.name, projectId, path => writeFileSync(join(path, SKILL_FILE), markdown, { flag: 'wx' }));
        return { ok: true, value: { kind: 'changed', skillId: id, catalog: this.catalog(projectId) } };
      }
      const skill = this.requireSkill(request.skillId, projectId, request.type === 'copy');
      if (request.type === 'detail') return { ok: true, value: this.detail(skill, request.file ?? SKILL_FILE, projectId) };
      if (request.type === 'save') {
        this.saveFile(skill, request);
        return { ok: true, value: { kind: 'saved' } };
      }
      if (request.type === 'delete') {
        this.deleteSkill(skill, projectId);
        return { ok: true, value: { kind: 'changed', skillId: skill.id, catalog: this.catalog(projectId) } };
      }
      const source = this.packageRoot(skill, projectId);
      if (within(this.userSkillsDir, source)) throw new ProjectError('invalid', '用户 Skill 目录位于待复制的包内。');
      const id = this.publish(skill.name, undefined, path => copyPackage(source, path));
      return { ok: true, value: { kind: 'changed', skillId: id, catalog: this.catalog(projectId) } };
    } catch (error) {
      if (error instanceof ProjectError && error.code === 'conflict') {
        return { ok: false, error: { code: 'conflict', message: error.message } };
      }
      return skillFailure(error);
    }
  }

  openTarget(raw: SkillOpenRequest): SkillOpenTarget {
    try {
      const request = SkillOpenRequest.parse(raw);
      const { projectId } = request;
      if (projectId) this.projects.context(projectId);
      if (request.type === 'root') return { ok: true, value: { path: this.ownRoot(projectId).path, action: 'open' } };
      if (request.type === 'mount') {
        const mount = this.prefs.readGlobal().skills.mountedDirs.find(dir => dir.id === request.mountId);
        if (!mount || this.authorizeSourceRoot({ source: 'external', path: mount.path }).status !== 'ok') {
          throw new ProjectError('invalid', '挂载目录已失效或不可访问。');
        }
        return { ok: true, value: { path: mount.path, action: 'open' } };
      }
      const skill = this.requireSkill(request.skillId, projectId);
      const root = this.packageRoot(skill, projectId);
      if (request.type === 'package') return { ok: true, value: { path: root, action: 'open' } };
      if (request.action === 'open' && (skill.source === 'builtin' || !fileActions(request.file).openable)) {
        throw new ProjectError('invalid', '此 Skill 文件只支持预览或定位。');
      }
      return { ok: true, value: { path: skillFile(root, request.file), action: request.action } };
    } catch (error) { return skillFailure(error); }
  }

  setGlobalState(skillId: string, enabled: boolean, projectId?: string): SkillCatalog {
    if (projectId) this.projects.context(projectId);
    this.requireSkill(skillId, undefined, true);
    this.prefs.updateGlobal((current) => ({
      ...current,
      skills: {
        ...current.skills,
        states: { ...current.skills.states, [skillId]: enabled ? 'enabled' : 'disabled' }
      }
    }));
    this.emit({});
    return this.catalog(projectId);
  }

  setProjectOverride(projectId: string, skillId: string, mode: SkillProjectOverride): SkillCatalog {
    const p = this.projects.context(projectId);
    const skill = this.requireSkill(skillId, projectId, true);
    if (skill.source === 'project' && mode === 'inherit') {
      throw new ProjectError('invalid', '项目专属 Skill 仅支持启用或停用，不支持继承全局。');
    }
    try {
      transaction(p.db, () => {
        if (mode === 'inherit') {
          p.db.prepare('DELETE FROM project_skill_overrides WHERE skill_id=?').run(skillId);
        } else {
          p.db
            .prepare(
              'INSERT INTO project_skill_overrides(skill_id,mode,updated_at) VALUES(?,?,?) ON CONFLICT(skill_id) DO UPDATE SET mode=excluded.mode,updated_at=excluded.updated_at'
            )
            .run(skillId, mode, Date.now());
        }
      });
    } catch (error) {
      throw new ProjectError('storage', `保存项目 Skill 设置失败：${error instanceof Error ? error.message : String(error)}`);
    }
    this.emit({ projectId });
    return this.catalog(projectId);
  }

  mountDirectory(rawPath: string, label?: string, projectId?: string): SkillCatalog {
    if (projectId) this.projects.context(projectId);
    let realDir: string;
    try {
      if (!ordinaryPath(resolve(rawPath)).isDirectory()) throw new Error('Not a directory');
      realDir = realpathSync(rawPath);
    } catch {
      throw new ProjectError('invalid', '所选外部 Skill 目录不存在、不可访问或已重定向。');
    }
    if (this.prefs.readGlobal().skills.mountedDirs.some(dir => pathKey(dir.path) === pathKey(realDir))) return this.catalog(projectId);
    this.prefs.updateGlobal((current) => {
      const mountedDirs = [
        ...current.skills.mountedDirs,
        { id: randomUUID(), path: realDir, label: (label?.trim() || basename(realDir) || '外部目录').slice(0, 200) }
      ];
      return { ...current, skills: { ...current.skills, mountedDirs } };
    });
    this.emit({});
    return this.catalog(projectId, true);
  }

  unmountDirectory(mountId: string, projectId?: string): SkillCatalog {
    if (projectId) this.projects.context(projectId);
    this.prefs.updateGlobal((current) => {
      const mountedDirs = current.skills.mountedDirs.filter((d) => d.id !== mountId);
      const states = Object.fromEntries(
        Object.entries(current.skills.states).filter(([id]) => !id.startsWith(`external:${mountId}:`))
      );
      return { ...current, skills: { mountedDirs, states } };
    });
    this.emit({});
    return this.catalog(projectId, true);
  }

  request(raw: SkillRequest): SkillResult {
    try {
      const r = SkillRequest.parse(raw);
      if (r.type === 'list') return { ok: true, value: this.catalog(r.projectId, false) };
      if (r.type === 'refresh') {
        const value = this.catalog(r.projectId, true);
        this.emit(r.projectId ? { projectId: r.projectId } : {});
        return { ok: true, value };
      }
      if (r.type === 'setGlobal') return { ok: true, value: this.setGlobalState(r.skillId, r.enabled, r.projectId) };
      if (r.type === 'setProject') return { ok: true, value: this.setProjectOverride(r.projectId, r.skillId, r.mode) };
      if (r.type === 'mount') return { ok: true, value: this.mountDirectory(r.path, r.label, r.projectId) };
      return { ok: true, value: this.unmountDirectory(r.mountId, r.projectId) };
    } catch (error) { return skillFailure(error); }
  }
}
