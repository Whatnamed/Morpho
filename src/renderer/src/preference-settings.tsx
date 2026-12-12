import { useText } from "./text";
import { useEffect, useId, useState } from 'react';
import { AppLocale, StartupMode, ThemeMode, sameProfile, type Profile } from '../../shared/preferences';
import { savePreference, useAppPreferences } from './app-preferences';

export function ProfileAvatar({ profile }: { profile: Profile }) {
  return profile.avatar ? <img className="m-profile-avatar" src={profile.avatar} alt="" />
    : <span className="m-profile-avatar" aria-hidden="true">{Array.from(profile.nickname)[0] ?? '●'}</span>;
}

function ProfileEditor({ profile, ready, onDirty, onClose }: {
  profile: Profile; ready: boolean; onDirty: (dirty: boolean) => void; onClose: () => void;
}) {
  const t = useText();
  const [baseline, setBaseline] = useState(profile);
  const [draft, setDraft] = useState(profile);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const conflicted = !sameProfile(profile, baseline);
  function change(next: Profile) {
    setDraft(next);
    onDirty(!sameProfile(next, baseline));
  }
  async function run(operation: () => Promise<void>) {
    setPending(true);
    setError('');
    try { await operation(); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  }
  return <form onSubmit={event => {
    event.preventDefault();
    void run(async () => {
      await savePreference({ type: 'setProfile', baselineProfile: baseline, profile: draft });
      onClose();
    });
  }}>
    <fieldset disabled={!ready || pending}>
      <legend>{t("编辑个人资料")}</legend>
      <div className="m-profile-actions actions">
        <ProfileAvatar profile={draft} />
        <button type="button" onClick={() => void run(async () => {
          const { avatar } = await savePreference({ type: 'pickAvatar' });
          if (avatar) change({ ...draft, avatar });
        })}>{t("选择头像")}</button>
        <button type="button" disabled={!draft.avatar} onClick={() => change({ ...draft, avatar: null })}>{t("恢复默认头像")}</button>
      </div>
      <label>{t("昵称")}<input autoFocus value={draft.nickname} maxLength={60} onChange={event => change({ ...draft, nickname: event.target.value })} /></label>
      <label>{t("个人简介（可选）")}<textarea value={draft.bio} maxLength={400} onChange={event => change({ ...draft, bio: event.target.value })} /></label>
      {conflicted && <div role="status">
        <p>{t("个人资料已在另一窗口更新。")}</p>
        <button type="button" onClick={() => {
          setDraft(profile); setBaseline(profile); setError(''); onDirty(false);
        }}>{t("放弃草稿并读取最新资料")}</button>
      </div>}
      {error && <p role="alert">{t(error)}</p>}
      <div className="actions">
        <button type="submit" disabled={conflicted || sameProfile(draft, baseline)}>{t("保存个人资料")}</button>
        <button type="button" onClick={onClose}>{t("取消编辑")}</button>
      </div>
    </fieldset>
  </form>;
}

export function GeneralPreferences({ ready, editing, openEditor, closeEditor, onDirty }: {
  ready: boolean; editing: boolean; openEditor: () => void; closeEditor: () => void; onDirty: (dirty: boolean) => void;
}) {
  const t = useText();
  const ids = useId();
  const { profile, appearance, startup, error: readError } = useAppPreferences();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  function save(request: Parameters<typeof savePreference>[0]) {
    setPending(true);
    setError('');
    void savePreference(request).catch(error => setError(error.message)).finally(() => setPending(false));
  }
  return <>
    <section>
      <h3>{t("个人资料")}</h3>
      {editing ? <ProfileEditor profile={profile} ready={ready && !readError} onDirty={onDirty} onClose={closeEditor} /> :
        <div className="m-profile-actions actions">
          <ProfileAvatar profile={profile} />
          <div className="m-profile-text"><strong>{profile.nickname || t("本地用户")}</strong>{profile.bio && <p>{profile.bio}</p>}</div>
          <button type="button" disabled={!ready || !!readError} onClick={openEditor}>{t("编辑个人资料")}</button>
        </div>}
    </section>
    <fieldset className="m-settings-preferences" disabled={!ready || pending || !!readError}>
      <legend>{t("外观与启动")}</legend>
      <label className="m-label"><span id={ids + 'theme'}>{t("主题")}</span>
        <select aria-labelledby={ids + 'theme'} value={appearance.theme} onChange={event => save({ type: 'setTheme', theme: ThemeMode.parse(event.target.value) })}>
        <option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option><option value="system">{t("跟随系统")}</option>
      </select></label>
      <label className="m-label"><span id={ids + 'language'}>{t("界面语言")}</span>
        <select aria-labelledby={ids + 'language'} value={appearance.locale} onChange={event => save({ type: 'setLocale', locale: AppLocale.parse(event.target.value) })}>
        <option value="zh-CN">{t("简体中文")}</option><option value="en">English</option>
      </select></label>
      <label className="m-label"><span id={ids + 'startup'}>{t("启动时")}</span>
        <select aria-labelledby={ids + 'startup'} value={startup} onChange={event => save({ type: 'setStartup', startup: StartupMode.parse(event.target.value) })}>
        <option value="home">{t("进入主页")}</option><option value="restore">{t("恢复上次项目标签")}</option>
      </select></label>
      {(readError || error) && <p role="alert">{t(readError || error)}</p>}
    </fieldset>
  </>;
}

export function AppStorageDiagnostics() {
  const t = useText();
  const { appearance } = useAppPreferences();
  const [diagnostics, setDiagnostics] = useState<Awaited<ReturnType<typeof savePreference>>['diagnostics']>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let current = true;
    void savePreference({ type: 'getDiagnostics' }).then(result => { if (current) setDiagnostics(result.diagnostics); })
      .catch(error => { if (current) setError(error.message); }).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, []);
  const measure = new Intl.NumberFormat(appearance.locale, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 2 });
  const size = !error && diagnostics ? (diagnostics.cacheBytes < 10_000
    ? new Intl.NumberFormat(appearance.locale, { style: 'unit', unit: 'byte' }).format(diagnostics.cacheBytes)
    : measure.format(diagnostics.cacheBytes / 1_000_000)) : undefined;
  return <section>
    <h3>{t("应用缓存")}</h3>
    <p>{t("工作台的可重建 HTTP 缓存")}</p>
    <div className="actions">
      <output aria-live="polite">{size ?? (busy ? t("正在统计…") : t("体积不可用"))}</output>
      <button type="button" disabled={busy} onClick={() => {
        setBusy(true);
        setError('');
        void savePreference({ type: 'clearAppCache' }).then(result => setDiagnostics(result.diagnostics))
          .catch(error => setError(error.message)).finally(() => setBusy(false));
      }}>{t("清理应用缓存")}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {diagnostics && <dl className="m-app-versions">
      <dt>Morpho</dt><dd>{diagnostics.version}</dd><dt>Electron</dt><dd>{diagnostics.electron}</dd><dt>Chromium</dt><dd>{diagnostics.chromium}</dd>
    </dl>}
  </section>;
}
