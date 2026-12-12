import { useText } from "./text";
import { useEffect, useState } from 'react';
import { defaultNavigation, type CanvasNavigation, type PreferencesRequest, type SendShortcut } from '../../shared/preferences';
import { keyChord, shortcuts, ShortcutOverrides, type ShortcutAction } from '../../shared/shortcuts';

export function OperationSettings({ ready }: { ready: boolean }) {
  const t = useText();
  const [navigation, setNavigation] = useState<CanvasNavigation>(defaultNavigation);
  const [keys, setKeys] = useState<ShortcutOverrides>({});
  const [send, setSend] = useState<SendShortcut>('enter');
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!ready) return;
    let current = true;
    void window.morpho.preferences({ type: 'getGlobal' }).then(result => {
      if (!current) return;
      if (!result.ok) { setError(result.error.message); return; }
      setNavigation(result.value.canvasNavigation ?? defaultNavigation);
      setKeys(result.value.shortcuts ?? {});
      setSend(result.value.sendShortcut ?? 'enter');
      setLoaded(true);
    }).catch(error => { if (current) setError(String(error)); });
    const unsubscribe = window.morpho.onSettingsNotice(notice => {
      if (notice !== 'preferences') return;
      void window.morpho.preferences({ type: 'getGlobal' }).then(result => {
        if (current && result.ok && result.value.sendShortcut) setSend(result.value.sendShortcut);
      }).catch(error => { if (current) setError(String(error)); });
    });
    return () => { current = false; unsubscribe(); };
  }, [ready]);

  async function save(request: PreferencesRequest) {
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await window.morpho.preferences(request);
      if (!result.ok) { setError(result.error.message); return; }
      if (result.value.sendShortcut) setSend(result.value.sendShortcut);
      setMessage(t("已保存。"));
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  }

  function reset(action: ShortcutAction) {
    setKeys(previous => {
      const next = { ...previous };
      delete next[action];
      return next;
    });
  }

  const parsed = ShortcutOverrides.safeParse(keys);
  return <>
    <fieldset disabled={!ready || !loaded || busy}>
      <legend>{t("画布导航和框选")}</legend>
      <div className="actions">
        <button type="button" onClick={() => setNavigation(defaultNavigation)}>{t("鼠标预设")}</button>
        <button type="button" onClick={() => setNavigation({ ...defaultNavigation, wheel: 'pan', rightDrag: false })}>{t("触控板预设")}</button>
      </div>
      <label className="m-label">{t("滚轮")}<select value={navigation.wheel}
        onChange={event => setNavigation({ ...navigation, wheel: event.target.value === 'pan' ? 'pan' : 'zoom' })}>
        <option value="zoom">{t("缩放")}</option><option value="pan">{t("平移，按住 Ctrl 时缩放")}</option>
      </select></label>
      <label><input type="checkbox" checked={navigation.rightDrag}
        onChange={event => setNavigation({ ...navigation, rightDrag: event.target.checked })} /> {' '}{t("右键拖动平移（短按打开菜单）")}</label>
      <label className="m-label">{t("框选方式")}<select value={navigation.selection}
        onChange={event => setNavigation({ ...navigation, selection: event.target.value === 'full' ? 'full' : 'partial' })}>
        <option value="partial">{t("交叉即选中")}</option><option value="full">{t("完全包住才选中")}</option>
      </select></label>
      <p>{t("中键拖动、空格 + 左键拖动和手形工具可平移画布。")}</p>
      <button type="button" onClick={() => void save({ type: 'setCanvasNavigation', navigation })}>{t("保存导航偏好")}</button>
    </fieldset>
    <fieldset disabled={!ready || !loaded || busy}>
      <legend>{t("会话")}</legend>
      <label className="m-label">{t("发送方式")}<select value={send} onChange={event => {
        void save({ type: 'setSendShortcut', shortcut: event.target.value as SendShortcut });
      }}>
        <option value="enter">{t("Enter 发送 / Shift+Enter 换行")}</option>
        <option value="ctrl-enter">{t("Ctrl+Enter 发送 / Enter 换行")}</option>
      </select></label>
    </fieldset>
    <fieldset disabled={!ready || !loaded || busy}>
      <legend>{t("快捷键")}</legend>
      <p>{t("聚焦按键输入框后按下组合键，再保存。")}</p>
      {(['应用', '工作台', '画布'] as const).map(scope => <section key={scope}>
        <h3>{t(scope)}</h3>
        {Object.entries(shortcuts).map(([id, shortcut]) => {
          const action = id as ShortcutAction;
          if (shortcut.scope !== scope) return null;
          return <div className="m-shortcut-row" key={action}>
            <label>{t(shortcut.label)} <input readOnly aria-label={t(shortcut.label)} value={keys[action] ?? shortcut.key}
              onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape' || ['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)) return;
                event.preventDefault();
                const chord = keyChord(event.nativeEvent);
                if (chord) setKeys(previous => ({ ...previous, [action]: chord }));
              }} /></label>
            <button type="button" aria-label={t("恢复{0}", t(shortcut.label))} onClick={() => reset(action)}>{t("恢复默认")}</button>
          </div>;
        })}
      </section>)}
      <p>{t("画布编辑 · Ctrl+Z 撤销、Ctrl+Y / Ctrl+Shift+Z 重做、Ctrl+C / V 复制粘贴、Ctrl+A 全选、Ctrl+Shift+G 堆叠、Delete 删除。")}</p>
      <p>{t("阅读器与聊天 · 在各自区域内按 Ctrl+F 查找。")}</p>
      {!parsed.success && <p role="alert">{parsed.error.issues[0].message}</p>}
      <div className="actions">
        <button type="button" onClick={() => setKeys({})}>{t("恢复全部默认")}</button>
        <button type="button" disabled={!parsed.success} onClick={() => void save({ type: 'setShortcuts', shortcuts: keys })}>{t("保存快捷键")}</button>
      </div>
    </fieldset>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
