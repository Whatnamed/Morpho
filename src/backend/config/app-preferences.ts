import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AppPreferences,
  InstructionText,
  OverviewText,
  sameProfile,
  PreferencesRequest,
  PreferencesResult,
  ProjectInstructions
} from '../../shared/preferences';
import { ProjectError, transaction } from '../storage/database';
import type { ProjectService } from '../projects/service';
import { writeAtomicJson } from './atomic-json';

export class AppPreferencesService {
  readonly path: string;
  constructor(
    directory: string,
    private projects?: ProjectService
  ) {
    this.path = join(directory, 'preferences.json');
  }

  readGlobal(): AppPreferences {
    try {
      return AppPreferences.parse(JSON.parse(readFileSync(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return AppPreferences.parse({ version: 1 });
      throw new ProjectError('storage', '无法读取应用偏好配置（preferences.json），原文件已保留。');
    }
  }

  updateGlobal(mutate: (current: AppPreferences) => AppPreferences): AppPreferences {
    const current = this.readGlobal();
    const next = AppPreferences.parse(mutate(structuredClone(current)));
    try {
      writeAtomicJson(this.path, next);
    } catch {
      throw new ProjectError('storage', '无法保存应用偏好配置，原配置已保留。');
    }
    return next;
  }

  getGlobalInstructions(): string {
    return this.readGlobal().globalInstructions;
  }

  setGlobalInstructions(raw: string): string {
    const instructions = InstructionText.parse(raw);
    return this.updateGlobal((current) => ({ ...current, globalInstructions: instructions })).globalInstructions;
  }

  getProjectInstructions(projectId: string): ProjectInstructions {
    if (!this.projects) throw new ProjectError('closed', '项目服务不可用。');
    const p = this.projects.context(projectId);
    const hasUnsavedFailure = p.failures.has('project-settings');
    const row = p.db
      .prepare('SELECT overview,instructions,row_version AS rowVersion,updated_at AS updatedAt FROM project_settings WHERE project_id=?')
      .get(projectId);
    if (!row) {
      return { projectId, overview: '', instructions: '', rowVersion: 1, updatedAt: 0, hasUnsavedFailure };
    }
    return ProjectInstructions.parse({
      projectId,
      overview: String(row.overview),
      instructions: String(row.instructions),
      rowVersion: Number(row.rowVersion),
      updatedAt: Number(row.updatedAt),
      hasUnsavedFailure
    });
  }

  private clearProjectFailure(projectId: string) {
    if (!this.projects) return;
    const p = this.projects.context(projectId);
    if (p.failures.delete('project-settings')) {
      p.info.saveError = [...p.failures.values()].at(-1) ?? null;
    }
  }

  discardProjectFailure(projectId: string): ProjectInstructions {
    this.clearProjectFailure(projectId);
    return this.getProjectInstructions(projectId);
  }

  setProjectInstructions(
    projectId: string,
    expectedRowVersion: number,
    rawOverview: string,
    rawInstructions: string
  ): ProjectInstructions {
    if (!this.projects) throw new ProjectError('closed', '项目服务不可用。');
    const overview = OverviewText.parse(rawOverview);
    const instructions = InstructionText.parse(rawInstructions);
    const p = this.projects.context(projectId);
    const now = Date.now();
    try {
      transaction(p.db, () => {
        const existing = p.db
          .prepare('SELECT overview,instructions,row_version AS rowVersion,updated_at AS updatedAt FROM project_settings WHERE project_id=?')
          .get(projectId);
        if (!existing) {
          if (expectedRowVersion !== 1) {
            throw new ProjectError('conflict', '项目指令版本已变化，请刷新后重试。', expectedRowVersion, {
              projectId,
              overview: '',
              instructions: '',
              rowVersion: 1,
              updatedAt: 0
            });
          }
          p.db
            .prepare('INSERT INTO project_settings(project_id,overview,instructions,row_version,updated_at) VALUES(?,?,?,2,?)')
            .run(projectId, overview, instructions, now);
          return;
        }
        const current: ProjectInstructions = {
          projectId,
          overview: String(existing.overview),
          instructions: String(existing.instructions),
          rowVersion: Number(existing.rowVersion),
          updatedAt: Number(existing.updatedAt),
          hasUnsavedFailure: p.failures.has('project-settings')
        };
        if (current.rowVersion !== expectedRowVersion) {
          throw new ProjectError('conflict', '项目指令已有新版，请核对后再保存。', expectedRowVersion, current);
        }
        if (current.overview === overview && current.instructions === instructions) return;
        const result = p.db
          .prepare('UPDATE project_settings SET overview=?,instructions=?,row_version=row_version+1,updated_at=? WHERE project_id=? AND row_version=?')
          .run(overview, instructions, now, projectId, expectedRowVersion);
        if (result.changes !== 1) {
          throw new ProjectError('conflict', '项目指令已有新版，请核对后再保存。', expectedRowVersion, this.getProjectInstructions(projectId));
        }
      });
    } catch (error) {
      if (error instanceof ProjectError) throw error;
      const message = `项目指令保存失败：${error instanceof Error ? error.message : String(error)}`;
      p.failures.set('project-settings', message);
      p.info.saveError = message;
      throw new ProjectError('storage', message);
    }
    this.clearProjectFailure(projectId);
    return this.getProjectInstructions(projectId);
  }

  request(raw: PreferencesRequest, debugTraceError: string | null = null): PreferencesResult {
    try {
      const r = PreferencesRequest.parse(raw);
      switch (r.type) {
        case 'setProfile': {
          const { profile } = this.updateGlobal(current => {
            if (!sameProfile(current.profile, r.baselineProfile)) {
              throw new ProjectError('conflict', '个人资料已在另一窗口更新，请重新读取后编辑。');
            }
            return { ...current, profile: r.profile };
          });
          return { ok: true, value: { profile } };
        }
        case 'setTheme':
        case 'setLocale': {
          const { appearance } = this.updateGlobal(current => ({
            ...current, appearance: r.type === 'setTheme' ? { ...current.appearance, theme: r.theme } :
              { ...current.appearance, locale: r.locale }
          }));
          return { ok: true, value: { appearance } };
        }
        case 'setStartup': {
          const { startup } = this.updateGlobal(current => ({ ...current, startup: r.startup }));
          return { ok: true, value: { startup } };
        }
        case 'setHomeOrder':
        case 'setHomeLayout': {
          const { homepage } = this.updateGlobal(current => ({
            ...current, homepage: r.type === 'setHomeOrder' ? { ...current.homepage, order: r.order } :
              { ...current.homepage, layout: r.layout }
          }));
          return { ok: true, value: { homepage } };
        }
        case 'pickAvatar': case 'getDiagnostics': case 'clearAppCache':
          return { ok: false, error: { code: 'invalid', message: '此操作需要桌面宿主。' } };
      }
      if (r.type === 'setProjectParent') {
        const saved = r.onlyIfUnset ? this.readGlobal().projectParent : undefined;
        if (saved) return { ok: true, value: { projectParent: saved } };
        const { projectParent } = this.updateGlobal(current => ({ ...current, projectParent: r.parent }));
        return { ok: true, value: { projectParent } };
      }
      if (r.type === 'setSendShortcut') {
        const { sendShortcut } = this.updateGlobal(current => ({ ...current, sendShortcut: r.shortcut }));
        return { ok: true, value: { sendShortcut } };
      }
      if (r.type === 'setCanvasNavigation') {
        const { canvasNavigation } = this.updateGlobal(current => ({ ...current, canvasNavigation: r.navigation }));
        return { ok: true, value: { canvasNavigation } };
      }
      if (r.type === 'setShortcuts') {
        const { shortcuts } = this.updateGlobal(current => ({ ...current, shortcuts: r.shortcuts }));
        return { ok: true, value: { shortcuts } };
      }
      if (r.type === 'getGlobal' || r.type === 'setDebugTraces') {
        const config = r.type === 'getGlobal' ? this.readGlobal() :
          this.updateGlobal(current => ({ ...current, debugTraces: r.enabled }));
        const { globalInstructions, sendShortcut, canvasNavigation, shortcuts, debugTraces, projectParent, sampleCreated,
          profile, appearance, startup, homepage } = config;
        return { ok: true, value: { globalInstructions, sendShortcut, canvasNavigation, shortcuts, debugTraces, debugTraceError,
          projectParent, sampleCreated, profile, appearance, startup, homepage } };
      }
      if (r.type === 'openDebugTraces') return { ok: false, error: { code: 'invalid', message: '请从桌面设置打开调试目录。' } };
      if (r.type === 'setGlobalInstructions') {
        return { ok: true, value: { globalInstructions: this.setGlobalInstructions(r.instructions) } };
      }
      if (r.type === 'getProject') return { ok: true, value: { project: this.getProjectInstructions(r.projectId) } };
      if (r.type === 'discardProjectFailure') {
        return { ok: true, value: { project: this.discardProjectFailure(r.projectId) } };
      }
      return {
        ok: true,
        value: { project: this.setProjectInstructions(r.projectId, r.expectedRowVersion, r.overview, r.instructions) }
      };
    } catch (error) {
      if (error instanceof ProjectError) {
        const code =
          error.code === 'conflict' || error.code === 'closed' || error.code === 'storage' ? error.code : 'invalid';
        return {
          ok: false,
          error: {
            code,
            message: error.message,
            ...(error.baseline !== undefined ? { baseline: error.baseline } : {}),
            ...(error.current ? { current: error.current as ProjectInstructions } : {})
          }
        };
      }
      return {
        ok: false,
        error: { code: 'invalid', message: error instanceof Error ? error.message : '偏好请求无效。' }
      };
    }
  }
}
