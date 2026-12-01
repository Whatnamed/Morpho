import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNode, parseDocument, visit } from 'yaml';
import { z } from 'zod';
import {
  SkillCatalog,
  SkillProjectOverride,
  SkillRequest,
  SkillResult,
  SkillSummary,
  type SkillSource
} from '../../shared/skills';
import type { AppPreferencesService } from '../config/app-preferences';
import type { ProjectService } from '../projects/service';
import { ProjectError, transaction } from '../storage/database';
import { pathKey, projectPath } from '../storage/project-paths';

const MAX_SKILL_FILE_BYTES = 256 * 1024;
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

function isWithin(target: string, root: string): boolean {
  const rel = relative(pathKey(root), pathKey(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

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
        if (statSync(candidate).isDirectory()) return realpathSync(candidate);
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

function decodeUtf8Text(filePath: string): string {
  const info = statSync(filePath);
  if (!info.isFile()) throw new ProjectError('invalid', '目标不是普通文件。');
  if (info.size > MAX_SKILL_FILE_BYTES) {
    throw new ProjectError('invalid', `文件体积超过 ${Math.round(MAX_SKILL_FILE_BYTES / 1024)} KB 上限。`);
  }
  const raw = readFileSync(filePath);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  if (text.includes('\0')) throw new ProjectError('invalid', 'Skill 文件包含非法空字节，拒绝作为文本读取。');
  return text;
}

function validateRelativeSkillFile(relPath: string): string {
  if (!relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':') || isAbsolute(relPath)) {
    throw new ProjectError('invalid', 'Skill 相对路径不合法（禁止绝对路径、盘符、UNC 或反斜杠）。');
  }
  if (relPath.startsWith('/')) throw new ProjectError('invalid', 'Skill 相对路径不能以 / 开头。');
  const segments = relPath.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new ProjectError('invalid', 'Skill 相对路径禁止包含 .. 或空段。');
  }
  return segments.join('/');
}

export class SkillService {
  private readonly dataDirectory: string;
  private readonly builtinDir: string;
  private readonly userSkillsDir: string;
  private watchers = new Map<string, FSWatcher>();
  private refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private dirty = true;

  constructor(
    dataDirectory: string,
    private projects: ProjectService,
    private prefs: AppPreferencesService,
    options: { builtinDir?: string } = {}
  ) {
    this.dataDirectory = dataDirectory;
    this.builtinDir = options.builtinDir ?? defaultBuiltinSkillsDir();
    this.userSkillsDir = join(dataDirectory, 'skills');
  }

  private authorizeSourceRoot(
    source: SkillSource,
    rootDir: string,
    projectRoot?: string
  ): { status: 'missing' } | { status: 'ok'; realRoot: string } | { status: 'rejected'; error: string } {
    if (source === 'project') {
      if (!projectRoot) return { status: 'rejected', error: '缺少项目根目录授权。' };
      try {
        const checked = projectPath(projectRoot, '.morpho/skills');
        if (!existsSync(checked)) return { status: 'missing' };
        const realProject = realpathSync(projectRoot);
        const realRoot = realpathSync(checked);
        if (!isWithin(realRoot, realProject) || !statSync(realRoot).isDirectory()) {
          return { status: 'rejected', error: '项目 .morpho/skills 越出项目根目录，已拒绝访问。' };
        }
        return { status: 'ok', realRoot };
      } catch {
        return { status: 'rejected', error: '项目 .morpho/skills 经符号链接或目录联接越出项目根目录，已拒绝访问。' };
      }
    }

    if (!existsSync(rootDir)) return { status: 'missing' };

    if (source === 'user') {
      try {
        const realData = realpathSync(this.dataDirectory);
        const realRoot = realpathSync(rootDir);
        if (!isWithin(realRoot, realData) || !statSync(realRoot).isDirectory()) {
          return { status: 'rejected', error: '用户 Skill 目录越出应用数据根目录，已拒绝访问。' };
        }
        return { status: 'ok', realRoot };
      } catch {
        return { status: 'rejected', error: '无法验证用户 Skill 目录授权边界，已拒绝访问。' };
      }
    }

    if (source === 'external') {
      try {
        const linfo = lstatSync(rootDir);
        if (linfo.isSymbolicLink() || !linfo.isDirectory()) {
          return { status: 'rejected', error: '外部挂载 Skill 目录已被重定向或不再是有效目录，已拒绝访问。' };
        }
        const realRoot = realpathSync(rootDir);
        if (pathKey(realRoot) !== pathKey(rootDir)) {
          return { status: 'rejected', error: '外部挂载 Skill 目录路径已发生重定向，请重新挂载确认授权。' };
        }
        return { status: 'ok', realRoot };
      } catch {
        return { status: 'rejected', error: '外部挂载 Skill 目录不可访问或已重定向，已拒绝访问。' };
      }
    }

    try {
      const linfo = lstatSync(rootDir);
      if (linfo.isSymbolicLink() || !linfo.isDirectory()) {
        return { status: 'rejected', error: '内置 Skill 目录路径无效。' };
      }
      return { status: 'ok', realRoot: realpathSync(rootDir) };
    } catch {
      return { status: 'missing' };
    }
  }

  private ensureWatch(dir: string) {
    if (!existsSync(dir)) return;
    let real: string;
    try {
      if (!statSync(dir).isDirectory()) return;
      real = realpathSync(dir);
    } catch {
      return;
    }
    const key = pathKey(real);
    if (this.watchers.has(key)) return;
    try {
      const watcher = watch(real, { persistent: false }, () => {
        const prev = this.refreshTimers.get(key);
        if (prev) clearTimeout(prev);
        this.refreshTimers.set(
          key,
          setTimeout(() => {
            this.dirty = true;
            this.refreshTimers.delete(key);
          }, 150)
        );
      });
      watcher.on('error', () => {
        this.watchers.delete(key);
        watcher.close();
      });
      this.watchers.set(key, watcher);
    } catch {
      /* Watching is an advisory hint; explicit refresh/re-scan still works. */
    }
  }

  closeProject(projectId: string) {
    try {
      const p = this.projects.context(projectId);
      const dir = join(p.info.path, '.morpho', 'skills');
      const key = pathKey(existsSync(dir) ? realpathSync(dir) : dir);
      this.watchers.get(key)?.close();
      this.watchers.delete(key);
      const timer = this.refreshTimers.get(key);
      if (timer) clearTimeout(timer);
      this.refreshTimers.delete(key);
    } catch {
      /* ignore if already closed */
    }
    this.dirty = true;
  }

  shutdown() {
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    this.refreshTimers.clear();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
  }

  private scanRoot(source: SkillSource, rootDir: string, mountId?: string, projectRoot?: string): DiscoveredSkill[] {
    const auth = this.authorizeSourceRoot(source, rootDir, projectRoot);
    if (auth.status === 'missing') return [];
    if (auth.status === 'rejected') {
      const id = source === 'external' ? `external:${mountId}:_root` : `${source}:_root`;
      return [
        {
          id,
          source,
          mountId,
          sourceRoot: rootDir,
          skillRoot: rootDir,
          relativePath: '.',
          name: basename(rootDir) || source,
          description: '',
          status: 'invalid',
          error: auth.error
        }
      ];
    }
    const realRoot = auth.realRoot;
    this.ensureWatch(realRoot);

    const inspectSkillDir = (dirPath: string, relDir: string): DiscoveredSkill | null => {
      const skillMd = join(dirPath, 'SKILL.md');
      if (!existsSync(skillMd)) return null;
      const id =
        source === 'external'
          ? `external:${mountId}:${relDir || '.'}`
          : `${source}:${relDir || basename(dirPath)}`;
      try {
        const realSkillDir = realpathSync(dirPath);
        if (!isWithin(realSkillDir, realRoot)) {
          return {
            id,
            source,
            mountId,
            sourceRoot: realRoot,
            skillRoot: realSkillDir,
            relativePath: relDir || '.',
            name: relDir || basename(dirPath),
            description: '',
            status: 'invalid',
            error: 'Skill 目录通过符号链接或目录联接越出授权根目录。'
          };
        }
        const realMd = realpathSync(skillMd);
        if (!isWithin(realMd, realSkillDir)) {
          return {
            id,
            source,
            mountId,
            sourceRoot: realRoot,
            skillRoot: realSkillDir,
            relativePath: relDir || '.',
            name: relDir || basename(dirPath),
            description: '',
            status: 'invalid',
            error: 'SKILL.md 通过链接越出所属 Skill 目录。'
          };
        }
        const text = decodeUtf8Text(realMd);
        const parsed = parseSkillFrontmatter(text);
        if (!parsed.ok) {
          return {
            id,
            source,
            mountId,
            sourceRoot: realRoot,
            skillRoot: realSkillDir,
            relativePath: relDir || '.',
            name: relDir || basename(dirPath),
            description: '',
            status: 'invalid',
            error: parsed.error
          };
        }
        return {
          id,
          source,
          mountId,
          sourceRoot: realRoot,
          skillRoot: realSkillDir,
          relativePath: relDir || '.',
          name: parsed.name,
          description: parsed.description,
          status: 'valid'
        };
      } catch (error) {
        return {
          id,
          source,
          mountId,
          sourceRoot: realRoot,
          skillRoot: dirPath,
          relativePath: relDir || '.',
          name: relDir || basename(dirPath),
          description: '',
          status: 'invalid',
          error: error instanceof Error ? error.message : '无法读取 SKILL.md。'
        };
      }
    };

    const results: DiscoveredSkill[] = [];
    // Support mounting a single skill directory directly as well as a parent folder of skill directories.
    const selfSkill = inspectSkillDir(realRoot, '');
    if (selfSkill) {
      results.push(selfSkill);
      return results;
    }

    let entries;
    try {
      entries = readdirSync(realRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childPath = join(realRoot, entry.name);
      const st = lstatSync(childPath, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || st.isDirectory()) {
        const info = statSync(childPath, { throwIfNoEntry: false });
        if (!info?.isDirectory()) continue;
        const found = inspectSkillDir(childPath, entry.name);
        if (found) results.push(found);
      }
    }
    return results;
  }

  private readProjectOverrides(projectId: string): Map<string, SkillProjectOverride> {
    const p = this.projects.context(projectId);
    const rows = p.db.prepare('SELECT skill_id,mode FROM project_skill_overrides').all();
    return new Map(rows.map((row) => [String(row.skill_id), SkillProjectOverride.parse(String(row.mode))]));
  }

  private buildCatalog(projectId?: string, forceRefresh = false): { catalog: SkillCatalog; discovered: Map<string, DiscoveredSkill> } {
    const prefs = this.prefs.readGlobal();
    const items: DiscoveredSkill[] = [];
    items.push(...this.scanRoot('builtin', this.builtinDir));
    items.push(...this.scanRoot('user', this.userSkillsDir));
    for (const mount of prefs.skills.mountedDirs) {
      items.push(...this.scanRoot('external', mount.path, mount.id));
    }

    let projectSkillsDir: string | null = null;
    let projectOverrides = new Map<string, SkillProjectOverride>();
    if (projectId) {
      const p = this.projects.context(projectId);
      projectSkillsDir = join(p.info.path, '.morpho', 'skills');
      items.push(...this.scanRoot('project', projectSkillsDir, undefined, p.info.path));
      projectOverrides = this.readProjectOverrides(projectId);
    }

    if (forceRefresh || this.dirty) this.dirty = false;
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
    const cat = this.catalog(projectId, true);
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
    const { catalog: cat, discovered: discoveredMap } = this.buildCatalog(projectId, true);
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

    const projectRoot = discovered.source === 'project' ? this.projects.context(projectId).info.path : undefined;
    const rootAuth = this.authorizeSourceRoot(discovered.source, discovered.sourceRoot, projectRoot);
    if (rootAuth.status !== 'ok') {
      throw new ProjectError('invalid', rootAuth.status === 'rejected' ? rootAuth.error : 'Skill 来源根目录不可访问。');
    }

    const cleanRel = validateRelativeSkillFile(relativePath);
    const realSourceRoot = rootAuth.realRoot;
    const realSkillRoot = realpathSync(discovered.skillRoot);
    if (!isWithin(realSkillRoot, realSourceRoot)) {
      throw new ProjectError('invalid', 'Skill 目录已越出授权作用域，拒绝读取。');
    }

    const candidate = resolve(realSkillRoot, cleanRel);
    if (!isWithin(candidate, realSkillRoot)) {
      throw new ProjectError('invalid', '目标路径越出 Skill 根目录，拒绝读取。');
    }
    const linfo = lstatSync(candidate, { throwIfNoEntry: false });
    if (!linfo) throw new ProjectError('invalid', `Skill 内不存在文件：${cleanRel}`);
    const realTarget = realpathSync(candidate);
    if (!isWithin(realTarget, realSkillRoot)) {
      throw new ProjectError('invalid', '目标文件经符号链接或目录联接越出 Skill 根目录，拒绝读取。');
    }
    const text = decodeUtf8Text(realTarget);
    const boundedStart = Math.max(0, Math.min(startChar, text.length));
    const boundedMax = Math.max(1, Math.min(maxChars, 24_000));
    const slice = text.slice(boundedStart, boundedStart + boundedMax);
    const endChar = boundedStart + slice.length;
    return {
      skillId,
      skillName: summary.name,
      path: cleanRel,
      text: slice,
      startChar: boundedStart,
      endChar,
      totalChars: text.length,
      truncated: endChar < text.length || boundedStart > 0
    };
  }

  setGlobalState(skillId: string, enabled: boolean, projectId?: string): SkillCatalog {
    if (skillId.startsWith('project:')) {
      throw new ProjectError('invalid', '项目专属 Skill 只能在对应项目内启用或停用。');
    }
    this.prefs.updateGlobal((current) => ({
      ...current,
      skills: {
        ...current.skills,
        states: { ...current.skills.states, [skillId]: enabled ? 'enabled' : 'disabled' }
      }
    }));
    return this.catalog(projectId, true);
  }

  setProjectOverride(projectId: string, skillId: string, mode: SkillProjectOverride): SkillCatalog {
    const p = this.projects.context(projectId);
    if (skillId.startsWith('project:') && mode === 'inherit') {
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
    return this.catalog(projectId, true);
  }

  mountDirectory(rawPath: string, label?: string, projectId?: string): SkillCatalog {
    let realDir: string;
    try {
      realDir = realpathSync(rawPath);
      if (!statSync(realDir).isDirectory()) throw new Error('Not a directory');
    } catch {
      throw new ProjectError('invalid', '所选外部 Skill 目录不存在或不可访问。');
    }
    this.prefs.updateGlobal((current) => {
      if (current.skills.mountedDirs.some((d) => pathKey(d.path) === pathKey(realDir))) return current;
      const mountedDirs = [
        ...current.skills.mountedDirs,
        { id: randomUUID(), path: realDir, label: (label?.trim() || basename(realDir) || '外部目录').slice(0, 200) }
      ];
      return { ...current, skills: { ...current.skills, mountedDirs } };
    });
    return this.catalog(projectId, true);
  }

  unmountDirectory(mountId: string, projectId?: string): SkillCatalog {
    let removedPath: string | undefined;
    this.prefs.updateGlobal((current) => {
      const target = current.skills.mountedDirs.find((d) => d.id === mountId);
      removedPath = target?.path;
      const mountedDirs = current.skills.mountedDirs.filter((d) => d.id !== mountId);
      const states = Object.fromEntries(
        Object.entries(current.skills.states).filter(([id]) => !id.startsWith(`external:${mountId}:`))
      );
      return { ...current, skills: { mountedDirs, states } };
    });
    if (removedPath) {
      const key = pathKey(removedPath);
      this.watchers.get(key)?.close();
      this.watchers.delete(key);
    }
    return this.catalog(projectId, true);
  }

  request(raw: SkillRequest): SkillResult {
    try {
      const r = SkillRequest.parse(raw);
      if (r.type === 'list') return { ok: true, value: this.catalog(r.projectId, false) };
      if (r.type === 'refresh') return { ok: true, value: this.catalog(r.projectId, true) };
      if (r.type === 'setGlobal') return { ok: true, value: this.setGlobalState(r.skillId, r.enabled, r.projectId) };
      if (r.type === 'setProject') return { ok: true, value: this.setProjectOverride(r.projectId, r.skillId, r.mode) };
      if (r.type === 'mount') return { ok: true, value: this.mountDirectory(r.path, r.label, r.projectId) };
      return { ok: true, value: this.unmountDirectory(r.mountId, r.projectId) };
    } catch (error) {
      if (error instanceof ProjectError) {
        const code = error.code === 'closed' || error.code === 'storage' ? error.code : 'invalid';
        return { ok: false, error: { code, message: error.message } };
      }
      return {
        ok: false,
        error: { code: 'invalid', message: error instanceof Error ? error.message : 'Skill 请求无效。' }
      };
    }
  }
}
