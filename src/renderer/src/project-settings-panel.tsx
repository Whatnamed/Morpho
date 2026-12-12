import { useText } from "./text";
import { useEffect, useState, type Ref } from 'react';
import type { ProjectInstructions } from '../../shared/preferences';
import type { ProjectInfo } from '../../shared/projects';
import { SkillsPanel } from './skills-panel';
import type { SkillDraft, SkillEditor } from './skill-file-editor';

export function ProjectSettingsPanel({
  open,
  project,
  onRename,
  ready,
  onShare, onBackup,
  onSaveFailure, onDirty,
  onClose, skillEditor, skillDraft, onSkillDraft
}: {
  open: boolean;
  project: ProjectInfo;
  onRename: (name: string) => Promise<boolean>;
  ready: boolean;
  onShare: () => void;
  onBackup: (type: 'backup' | 'copy') => void;
  onDirty: (dirty: boolean) => void;
  onSaveFailure: (message: string) => void;
  onClose: () => void;
  skillEditor: Ref<SkillEditor>;
  skillDraft: SkillDraft | null;
  onSkillDraft: (draft: SkillDraft | null) => void;
}) {
  const t = useText();
  const projectId = project.id;
  const [name, setName] = useState(project.name);
  useEffect(() => { setName(project.name); }, [project.name, open]);
  const [info, setInfo] = useState<ProjectInstructions | null>(null);
  const [overview, setOverview] = useState('');
  const [instructions, setInstructions] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    setInfo(null);
    if (!open || !ready) return;
    let cancelled = false;
    void window.morpho.preferences({ type: 'getProject', projectId }).then(res => {
      if (cancelled) return;
      if (res.ok && res.value.project) {
        setInfo(res.value.project);
        setOverview(res.value.project.overview);
        setInstructions(res.value.project.instructions);
      } else if (!res.ok) setStatus(res.error.message);
    }).catch(error => { if (!cancelled) setStatus(String(error)); });
    return () => { cancelled = true; };
  }, [open, ready, projectId]);

  const dirty = open && (name !== project.name || !!info && (overview !== info.overview || instructions !== info.instructions));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);

  const save = async () => {
    if (!info) return;
    setBusy(true);
    setStatus('');
    try {
      const res = await window.morpho.preferences({
        type: 'setProjectInstructions',
        projectId,
        expectedRowVersion: info.rowVersion,
        overview,
        instructions
      });
      if (!res.ok) {
        if (res.error.code === 'storage') onSaveFailure(res.error.message);
        if (res.error.code === 'conflict' && res.error.current) {
          setInfo(res.error.current);
          setStatus(t("项目指令已有新版，请核对后再保存。"));
          return;
        }
        setStatus(res.error.message);
        return;
      }
      if (res.value.project) {
        setInfo(res.value.project);
        setOverview(res.value.project.overview);
        setInstructions(res.value.project.instructions);
      }
      onSaveFailure('');
      setStatus(t("已保存项目指令。"));
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside hidden={!open} className="m-side-panel m-project-settings-panel" aria-label={t("项目设置")} data-testid="project-settings-panel">
      {open && <>
      <div className="m-panel-header">
        <strong>{t("项目设置")}</strong>
        <button type="button" onClick={onClose}>
          {t("收起")}
        </button>
      </div>
      <div className="m-panel-section">
        <form key={project.name} onSubmit={event => {
          event.preventDefault();
          if (name.trim() && name.trim() !== project.name) {
            setBusy(true);
            void onRename(name.trim()).then(ok => { if (ok) setStatus(t("已更新项目名称。")); }).finally(() => setBusy(false));
          }
        }}>
          <label>{t("项目名称")}<input name="name" required maxLength={200} value={name} onChange={event => setName(event.target.value)} disabled={!ready || busy} /></label>
          <button type="submit" className="m-btn-sm" disabled={!ready || busy}>{t("保存名称")}</button>
        </form>
        <div className="m-label">
          <span>{t("项目位置")}</span><small>{project.path}</small>
          <div className="actions">
            <button type="button" disabled={!ready} onClick={() => void window.morpho.desktopProject({ type: 'copyPath', projectId }).then(() => setStatus(t("已复制路径。"))).catch(error => setStatus(String(error)))}>{t("复制路径")}</button>
            <button type="button" disabled={!ready} onClick={() => void window.morpho.desktopProject({ type: 'folder', projectId }).catch(error => setStatus(String(error)))}>{t("打开所在文件夹")}</button>
          </div>
        </div>
        <label>
          {t("项目概况")}
          <textarea
            aria-label={t("项目概况")}
            rows={2}
            maxLength={8000}
            disabled={!ready || busy || !info}
            value={overview}
            onChange={(e) => setOverview(e.target.value)}
          />
        </label>
        <label>
          {t("项目指令（优先于全局自定义指令）")}
          <textarea
            aria-label={t("项目指令")}
            rows={4}
            maxLength={16000}
            disabled={!ready || busy || !info}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
          />
        </label>
        {status && <p role="status" data-testid="project-instructions-status">{status}</p>}
        <div className="actions">
          <button type="button" className="m-btn-sm m-btn-primary" disabled={!ready || busy || !info} onClick={() => void save()}>
            {t("保存项目指令")}
          </button>
          {info?.hasUnsavedFailure && (
            <button
              type="button"
              className="m-btn-sm"
              disabled={!ready || busy}
              onClick={() => {
                setBusy(true);
                void window.morpho
                  .preferences({ type: 'discardProjectFailure', projectId })
                  .then((res) => {
                    if (res.ok && res.value.project) setInfo(res.value.project);
                    onSaveFailure('');
                    setStatus(t("已清除项目指令保存失败标记。"));
                  })
                  .finally(() => setBusy(false));
              }}
            >
              {t("放弃未保存失败")}
            </button>
          )}
        </div>
      </div>
      <section className="m-panel-section" aria-label={t("管理 · 导出与备份")}>
        <strong>{t("导出与备份")}</strong>
        <div className="actions">
          <button type="button" disabled={!ready} onClick={onShare}>{t("打包导出")}</button>
          <button type="button" disabled={!ready} onClick={() => onBackup('backup')}>{t("项目备份")}</button>
          <button type="button" disabled={!ready} onClick={() => onBackup('copy')}>{t("复制项目")}</button>
        </div>
      </section>
      </>}
      <div className="m-panel-section">
        <SkillsPanel key={projectId} projectId={projectId} ready={ready && open} editor={skillEditor} draft={skillDraft} onDraft={onSkillDraft} />
      </div>
    </aside>
  );
}
