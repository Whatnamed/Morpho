import { useCallback, useEffect, useState } from 'react';
import type { SkillCatalog, SkillProjectOverride, SkillSummary } from '../../shared/skills';

const sourceLabels: Record<SkillSummary['source'], string> = {
  builtin: '内置',
  user: '我的 Skills',
  external: '外部目录',
  project: '项目 Skills'
};

export function SkillsPanel({
  projectId,
  ready,
  onCatalogChange
}: {
  projectId?: string;
  ready: boolean;
  onCatalogChange?: (catalog: SkillCatalog) => void;
}) {
  const [catalog, setCatalog] = useState<SkillCatalog | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const apply = useCallback(
    async (run: () => ReturnType<typeof window.morpho.skills>) => {
      setBusy(true);
      setError('');
      try {
        const res = await run();
        if (!res.ok) {
          setError(res.error.message);
          return;
        }
        setCatalog(res.value);
        onCatalogChange?.(res.value);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onCatalogChange]
  );

  useEffect(() => {
    if (!ready) return;
    void apply(() => window.morpho.skills({ type: 'list', ...(projectId ? { projectId } : {}) }));
  }, [ready, projectId, apply]);

  const mountDir = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await window.morpho.mountSkillDirectory(projectId);
      if (!res) return;
      if (!res.ok) {
        setError(res.error.message);
        return;
      }
      setCatalog(res.value);
      onCatalogChange?.(res.value);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="m-skills-section" data-testid={projectId ? 'project-skills-panel' : 'global-skills-panel'}>
      <div className="actions">
        <strong>{projectId ? '项目 Skills 作用域' : '全局 Skills'}</strong>
        <button
          type="button"
          className="m-btn-sm"
          disabled={!ready || busy}
          onClick={() => void mountDir()}
        >
          挂载外部目录
        </button>
        <button
          type="button"
          className="m-btn-sm"
          disabled={!ready || busy}
          onClick={() =>
            void apply(() => window.morpho.skills({ type: 'refresh', ...(projectId ? { projectId } : {}) }))
          }
        >
          刷新 Skills
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {catalog && (
        <>
          <small className="m-muted">
            用户目录：{catalog.userSkillsDir}
            {catalog.projectSkillsDir ? ` · 项目目录：${catalog.projectSkillsDir}` : ''} · 当前生效 {catalog.effectiveIds.length} 项
          </small>
          {catalog.mountedDirs.length > 0 && (
            <ul className="m-skill-mounts" aria-label="已挂载外部 Skill 目录">
              {catalog.mountedDirs.map((dir) => (
                <li key={dir.id}>
                  <span>{dir.label}</span> <small>{dir.path}</small>{' '}
                  <button
                    type="button"
                    className="m-btn-sm"
                    disabled={!ready || busy}
                    onClick={() =>
                      void apply(() =>
                        window.morpho.skills({ type: 'unmount', mountId: dir.id, ...(projectId ? { projectId } : {}) })
                      )
                    }
                  >
                    解除挂载 {dir.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <ul className="m-skill-list" aria-label="Skill 列表">
            {catalog.skills.map((skill) => (
              <li key={skill.id} data-testid="skill-item" data-skill-id={skill.id}>
                <div>
                  <strong>{skill.name}</strong> <span className="m-badge">{sourceLabels[skill.source]}</span>{' '}
                  {skill.status === 'invalid' ? (
                    <span className="m-badge is-error">无效</span>
                  ) : skill.conflict ? (
                    <span className="m-badge is-warn">同名冲突</span>
                  ) : skill.effectiveEnabled ? (
                    <span className="m-badge">已生效</span>
                  ) : (
                    <span className="m-meta">未启用</span>
                  )}
                </div>
                <small>{skill.status === 'invalid' ? skill.error : skill.description}</small>
                {skill.conflict && (
                  <small role="alert">冲突副本：{skill.conflictWith.join('、')}（请停用重复副本）</small>
                )}
                {skill.status === 'valid' && (
                  <div className="actions">
                    {projectId ? (
                      <label>
                        项目状态{' '}
                        <select
                          aria-label={`项目 Skill ${skill.id}`}
                          disabled={!ready || busy}
                          value={skill.projectOverride ?? (skill.source === 'project' ? 'disable' : 'inherit')}
                          onChange={(e) =>
                            void apply(() =>
                              window.morpho.skills({
                                type: 'setProject',
                                projectId,
                                skillId: skill.id,
                                mode: e.target.value as SkillProjectOverride
                              })
                            )
                          }
                        >
                          {skill.source !== 'project' && <option value="inherit">继承全局</option>}
                          <option value="enable">启用</option>
                          <option value="disable">停用</option>
                        </select>
                      </label>
                    ) : (
                      skill.source !== 'project' && (
                        <label>
                          <input
                            type="checkbox"
                            aria-label={`全局启用 ${skill.id}`}
                            disabled={!ready || busy}
                            checked={Boolean(skill.globalEnabled)}
                            onChange={(e) =>
                              void apply(() =>
                                window.morpho.skills({
                                  type: 'setGlobal',
                                  skillId: skill.id,
                                  enabled: e.target.checked
                                })
                              )
                            }
                          />{' '}
                          全局启用
                        </label>
                      )
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
