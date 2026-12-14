import { useText } from "./text";
import { useEffect, useState, type Ref } from 'react';
import type { ProjectInstructions } from '../../shared/preferences';
import type { ProjectInfo } from '../../shared/projects';
import { SkillsPanel, type NewSkill } from './skills-panel';
import type { SkillDraft, SkillEditor } from './skill-file-editor';

export type ProjectSettingsDraft = {
  creation?: NewSkill;
  name?: { base: string; value: string };
  details?: { base: ProjectInstructions; overview: string; instructions: string };
};

export function ProjectSettingsPanel({
  open,
  project,
  onRename,
  ready,
  onShare, onBackup, onTrash,
  draft = {}, change, saving,
  onClose, skillEditor, skillDraft, onSkillDraft
}: {
  open: boolean;
  project: ProjectInfo;
  onRename: (name: string, expectedName: string) => Promise<boolean>;
  ready: boolean;
  onShare: () => void;
  onTrash: () => void;
  onBackup: (type: 'backup' | 'copy') => void;
  draft?: ProjectSettingsDraft;
  change: (patch: Partial<ProjectSettingsDraft>) => void;
  saving: (value: boolean) => void;
  onClose: () => void;
  skillEditor: Ref<SkillEditor>;
  skillDraft: SkillDraft | null;
  onSkillDraft: (draft: SkillDraft | null) => void;
}) {
  const t = useText();
  const projectId = project.id;
  const [info, setInfo] = useState<ProjectInstructions | null>(null);
  const name = draft.name?.value ?? project.name;
  const overview = draft.details?.overview ?? info?.overview ?? '';
  const instructions = draft.details?.instructions ?? info?.instructions ?? '';
  const nameConflict = draft.name && draft.name.base !== project.name;
  const conflict = draft.details && info && draft.details.base.rowVersion !== info.rowVersion;
  function updateDetails(nextOverview: string, nextInstructions: string, base = draft.details?.base ?? info) {
    if (!base) return;
    setStatus('');
    change({ details: nextOverview === base.overview && nextInstructions === base.instructions ? undefined :
      { base, overview: nextOverview, instructions: nextInstructions } });
  }
  const [busy, markBusy] = useState(false);
  function setBusy(value: boolean) { saving(value); markBusy(value); }
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!open || !ready || busy) return;
    setInfo(null);
    let cancelled = false;
    void window.morpho.preferences({ type: 'getProject', projectId }).then(res => {
      if (cancelled) return;
      if (res.ok && res.value.project) {
        setInfo(res.value.project);
      } else if (!res.ok) setStatus(res.error.message);
    }).catch(error => { if (!cancelled) setStatus(String(error)); });
    return () => { cancelled = true; };
  }, [open, ready, projectId, busy]);

  const save = async () => {
    if (!info || conflict || busy) return;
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
        if (res.error.code === 'conflict' && res.error.current) {
          setInfo(res.error.current);
          return;
        }
        setStatus(res.error.message);
        return;
      }
      if (res.value.project) {
        setInfo(res.value.project);
        setStatus('');
    change({ details: undefined });
      }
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
        <form onSubmit={event => {
          event.preventDefault();
          if (name.trim() && !nameConflict && !busy) {
            setBusy(true);
            void onRename(name.trim(), project.name).then(ok => {
              if (ok) { change({ name: undefined }); setStatus(t("已更新项目名称。")); }
            }).finally(() => setBusy(false));
          }
        }}>
          <label>{t("项目名称")}<input name="name" required maxLength={200} value={name} onChange={event => {
            const value = event.target.value, base = draft.name?.base ?? project.name;
            setStatus('');
            change({ name: value === base ? undefined : { base, value } });
          }} disabled={!ready || busy} /></label>
          <button type="submit" className="m-btn-sm" disabled={!ready || busy || !!nameConflict}>{t("保存名称")}</button>
          {nameConflict && <p role="alert">{t("当前项目名称")} · {project.name}
            <button type="button" onClick={() => change({ name: name === project.name ? undefined :
              { base: project.name, value: name } })}>{t("已核对，保留输入")}</button></p>}
          {draft.name && <button type="button" disabled={busy} onClick={() => change({ name: undefined })}>{t("放弃名称修改")}</button>}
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
            onChange={(e) => updateDetails(e.target.value, instructions)}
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
            onChange={(e) => updateDetails(overview, e.target.value)}
          />
        </label>
        {conflict && <div role="alert">
          <p>{t("项目指令已有新版，请核对后再保存。")}</p>
          <pre>{info.overview}{'\n'}{info.instructions}</pre>
          <button type="button" onClick={() => updateDetails(overview, instructions, info)}>{t("已核对，保留输入")}</button>
        </div>}
        {status && <p role="status" data-testid="project-instructions-status">{status}</p>}
        <div className="actions">
          <button type="button" className="m-btn-sm m-btn-primary" disabled={!ready || busy || !info || !!conflict} onClick={() => void save()}>
            {t("保存项目指令")}
          </button>
          {draft.details && <button type="button" disabled={busy} onClick={() => change({ details: undefined })}>{t("放弃概况和指令修改")}</button>}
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
                    if (!res.ok) { setStatus(res.error.message); return; }
                    if (res.value.project) setInfo(res.value.project);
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
          <button type="button" disabled={!ready} onClick={onTrash}>{t("回收站")}</button>
          <button type="button" disabled={!ready} onClick={onShare}>{t("打包导出")}</button>
          <button type="button" disabled={!ready} onClick={() => onBackup('backup')}>{t("项目备份")}</button>
          <button type="button" disabled={!ready} onClick={() => onBackup('copy')}>{t("复制项目")}</button>
        </div>
      </section>
      </>}
      <div className="m-panel-section">
        <SkillsPanel key={projectId} projectId={projectId} ready={ready && open} creation={draft.creation} onCreation={creation=>change({creation})}
          editor={skillEditor} draft={skillDraft} onDraft={onSkillDraft} />
      </div>
    </aside>
  );
}
