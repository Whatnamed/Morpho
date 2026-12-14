import { useSettingsEdit } from './settings-edits';
import { useText } from "./text";
import { useState } from 'react';
import { useAppPreferences } from './app-preferences';
import { defaultNavigation, type CanvasNavigation, type PreferencesRequest, type SendShortcut } from '../../shared/preferences';
import { keyChord, shortcuts, ShortcutOverrides, type ShortcutAction } from '../../shared/shortcuts';

export function OperationSettings({ ready }: { ready: boolean }) {
  const t = useText();
  const {values, error: readError} = useAppPreferences();
  const loaded = !readError && !!values.canvasNavigation;
  const [navDraft,setNavDraft] = useState<{base:CanvasNavigation; value:CanvasNavigation}>();
  const [keyDraft,setKeyDraft] = useState<{base:ShortcutOverrides; value:ShortcutOverrides}>();
  const navigation = navDraft?.value ?? values.canvasNavigation ?? defaultNavigation;
  const keys = keyDraft?.value ?? values.shortcuts ?? {};
  const send = values.sendShortcut ?? 'enter';
  const navConflict = !!navDraft && JSON.stringify(navDraft.base) !== JSON.stringify(values.canvasNavigation);
  const keysConflict = !!keyDraft && JSON.stringify(keyDraft.base) !== JSON.stringify(values.shortcuts);
  function setNavigation(value: CanvasNavigation) {
    const base = navDraft?.base ?? navigation;
    setNavDraft(JSON.stringify(value) === JSON.stringify(base) ? undefined : {base,value});
    setMessage('');
  }
  function setKeys(value: ShortcutOverrides) {
    const base = keyDraft?.base ?? keys;
    const changed = Object.keys(shortcuts).some(id => {
      const action = id as ShortcutAction;
      return (value[action] ?? shortcuts[action].key) !== (base[action] ?? shortcuts[action].key);
    });
    setKeyDraft(changed ? {base,value} : undefined);
    setMessage('');
  }
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  useSettingsEdit('navigation', !!navDraft, busy);
  useSettingsEdit('shortcuts', !!keyDraft);

  async function save(request: PreferencesRequest) {
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await window.morpho.preferences(request);
      if (!result.ok) { setError(result.error.message); return; }
      if (request.type==='setCanvasNavigation') setNavDraft(undefined);
      if (request.type==='setShortcuts') setKeyDraft(undefined);
      setMessage(t("已保存。"));
    } catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  }

  function reset(action: ShortcutAction) {
    const next = { ...keys };
    delete next[action];
    setKeys(next);
  }

  const parsed = ShortcutOverrides.safeParse(keys);
  const mod = /Mac/.test(navigator.platform) ? 'Cmd' : 'Ctrl';
  const displayKey = (key:string) => key.replace(/^Ctrl\+/, mod + '+')
    .replace('ArrowLeft','←').replace('ArrowRight','→');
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
      {navConflict && <button type="button" onClick={() => setNavDraft(undefined)}>{t("导航偏好已有变化，放弃修改并读取新版")}</button>}
      <button type="button" disabled={navConflict} onClick={() => void save({ type: 'setCanvasNavigation', navigation })}>{t("保存导航偏好")}</button>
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
            <label>{t(shortcut.label)} <input readOnly aria-label={t(shortcut.label)} value={displayKey(keys[action] ?? shortcut.key)}
              onKeyDown={event => {
                if (event.key === 'Tab' || event.key === 'Escape' || ['Alt', 'Control', 'Meta', 'Shift'].includes(event.key)) return;
                event.preventDefault();
                const chord = keyChord(event.nativeEvent);
                if (chord) setKeys({ ...keys, [action]: chord });
              }} /></label>
            <button type="button" aria-label={t("恢复{0}", t(shortcut.label))} onClick={() => reset(action)}>{t("恢复默认")}</button>
          </div>;
        })}
      </section>)}
      <h3>{t("固定快捷键")}</h3>
      <ul>
        <li>{t("画布 · {0}+A 全选，{0}+C / {0}+V 复制粘贴，{0}+D 创建独立副本，{0}+H 隐藏，{0}+Shift+G 收成或解散叠卡。",mod)}</li>
        <li>{t("画布 · {0}+Z 撤销，{0}+Y 或 {0}+Shift+Z 重做。",mod)}</li>
        <li>{t("画布 · I 开关对象详情，Delete / Backspace 移出所选摆放或解散容器，Shift+Delete 确认后连同容器成员移出。")}</li>
        <li>{t("画布 · 单选图片时按 Space 预览，Space + 拖拽平移；Alt + 拖普通分区标题仅移动框。")}</li>
        <li>{t("Esc 关闭当前菜单、面板或预览。图像编辑器中先退出当前工具，再请求退出编辑器。")}</li>
        <li>{t("阅读器与聊天 · 在各自区域内按 {0}+F 查找。",mod)}</li>
      </ul>
      {!parsed.success && <p role="alert">{parsed.error.issues[0].message}</p>}
      <div className="actions">
        <button type="button" onClick={() => setKeys({})}>{t("恢复全部默认")}</button>
        {keysConflict && <button type="button" onClick={() => setKeyDraft(undefined)}>{t("快捷键已有变化，放弃修改并读取新版")}</button>}
        <button type="button" disabled={!parsed.success || keysConflict} onClick={() => void save({ type: 'setShortcuts', shortcuts: keys })}>{t("保存快捷键")}</button>
      </div>
    </fieldset>
    {message && <p role="status">{message}</p>}
    {(readError || error) && <p role="alert">{readError || error}</p>}
  </>;
}
