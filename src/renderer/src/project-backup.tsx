import { useText } from "./text";
import { useEffect, useState } from 'react';
import type { BackupAction, BackupResult } from '../../shared/backup';
import type { ProjectInfo } from '../../shared/projects';
import { ProjectDialog } from './project-dialog';

export type BackupDialog = { type: 'backup' | 'copy'; projectId: string; name: string } | { type: 'restore' };

export function ProjectBackupDialog({ action, onOpen, onClose }: {
  action: BackupDialog;
  onOpen: (project: ProjectInfo) => Promise<void>;
  onClose: () => void;
}) {
  const t = useText();
  const [includesChat, setIncludesChat] = useState(true);
  const [token, setToken] = useState<string>();
  const [name, setName] = useState('');
  const [parent, setParent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [completed, setCompleted] = useState<Extract<BackupResult, { status: 'complete' }>>();
  const isBackup = action.type === 'backup', restore = action.type === 'restore';
  const title = t(isBackup ? '项目备份' : restore ? '恢复项目备份' : '复制项目');

  useEffect(() => {
    if (action.type !== 'copy') return;
    let disposed = false;
    const initial = (action.name.slice(0, 190) + ' 副本').trim();
    void window.morpho.backup({ type: 'location', name: initial }).then(result => {
      if (disposed) return;
      if (result.status === 'location') { setParent(result.parent); setName(result.name); }
      else if (result.status === 'failed') setError(result.message);
    }).catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; };
  }, [action]);

  async function choose(chooseArchive: boolean) {
    setBusy(true);
    setError('');
    try {
      let suggestion = name || (action.type === 'copy' ? action.name.slice(0, 190) + ' 副本' : '恢复项目');
      if (chooseArchive) {
        const input = await window.morpho.backup({ type: 'inspect' });
        if (input.status === 'failed') throw new Error(input.message);
        if (input.status !== 'inspected') return;
        setToken(input.token);
        setIncludesChat(input.includesChat);
        suggestion = input.name.slice(0, 200);
        setName(suggestion);
      }
      const location = await window.morpho.backup({ type: 'location', name: suggestion, choose: !chooseArchive });
      if (location.status === 'failed') throw new Error(location.message);
      if (location.status === 'location') {
        setParent(location.parent);
        setName(location.name);
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function run() {
    setBusy(true);
    setError('');
    try {
      const request: BackupAction = action.type === 'restore' ? { type: 'restore', token: token!, parent, name } :
        action.type === 'copy' ? { type: 'copy', projectId: action.projectId, includesChat, name, parent } :
          { type: 'backup', projectId: action.projectId, includesChat, name: action.name.slice(0, 200) };
      const result = await window.morpho.backup(request);
      if (result.status === 'failed') throw new Error(result.message);
      if (result.status === 'cancelled') { onClose(); return; }
      if (result.status !== 'complete') return;
      setCompleted(result);
      if (result.project) await onOpen(result.project);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return <ProjectDialog title={title} onCancel={() => { if (!busy) onClose(); }}>
    {completed ? <>
      <p role="status">{isBackup ? t("已保存项目备份。") : restore ? t("已恢复项目。") : t("已创建独立副本。")}</p>
      {!completed.includesChat && <p>{t("保留项目记忆和来源，完整对话未包含。")}</p>}
      {!!completed.missing.length && <details><summary>{t("资料状态")}</summary><ul>
        {completed.missing.map(item => <li key={item}>{item}</li>)}
      </ul></details>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="button" onClick={() => void window.morpho.showExport(completed.locationId).catch(e => setError(String(e)))}>{t("打开所在位置")}</button>
        <button type="button" onClick={onClose}>{t("关闭")}</button>
      </div>
    </> : <form onSubmit={event => {
      event.preventDefault();
      if (!busy && (isBackup || parent && name.trim() && (!restore || token))) void run();
    }}>
      {restore ? <>
        <button type="button" disabled={busy} onClick={() => void choose(true)}>{token ? t("重新选择 ZIP") : t("选择备份 ZIP")}</button>
        {token && <p>{includesChat ? t("此备份包含完整对话。") : t("此备份保留项目记忆和来源，完整对话未包含。")}</p>}
      </> : <label className="m-label"><span><input type="checkbox" checked={includesChat} disabled={busy}
        onChange={event => setIncludesChat(event.target.checked)} /> {' '}{t("包含完整对话")}</span></label>}
      {!isBackup && (!restore || token) && <>
        <label className="m-label">{t("项目名称")}<input required maxLength={200} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
        <div className="m-label"><span>{t("保存位置")}</span><small>{parent}</small>
          <button type="button" disabled={busy} onClick={() => void choose(false)}>{t("选择保存位置")}</button></div>
      </>}
      {busy && <p role="status">{t("正在处理，请稍候…")}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        {(!restore || token) && <button type="submit" className="m-btn-primary"
          disabled={busy || (!isBackup && (!parent || !name.trim()))}>{isBackup ? t("选择位置并备份") : restore ? t("恢复项目") : t("复制项目")}</button>}
        <button type="button" disabled={busy} onClick={onClose}>{t("取消")}</button>
      </div>
    </form>}
  </ProjectDialog>;
}
