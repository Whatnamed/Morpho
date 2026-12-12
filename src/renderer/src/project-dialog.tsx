import { useText } from "./text";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DesktopProjectValue } from '../../shared/contracts';

export function ProjectDialog({ title, onCancel, children }: { title: string; onCancel: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="m-project-dialog" aria-label={title} onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h2>{title}</h2>
    {children}
  </dialog>;
}

export function ProjectNameDialog({ title, initial, location, initializePath, onChoose, onCancel, onSave, busy, error }: {
  title: string; initial: string; location?: DesktopProjectValue; initializePath?: string;
  onChoose?: () => Promise<void>; onCancel: () => void; onSave: (name: string) => void; busy: boolean; error: string;
}) {
  const t = useText();
  const [name, setName] = useState(initial);
  const parent = location?.parent ?? '';
  const separator = /^[a-z]:|^\\/i.test(parent) ? '\\' : '/';
  const target = parent ? [parent.replace(/[\\/]+$/, ''), name.trim()].join(separator) : '';
  return <ProjectDialog title={title} onCancel={onCancel}>
    <form onSubmit={event => { event.preventDefault(); if (name.trim() && !busy && (!onChoose || parent)) onSave(name.trim()); }}>
      {initializePath && <p>{t("在")}{' '} <strong>{initializePath}</strong> {' '}{t("原地初始化。现有文件将保留并进入资料面板。")}</p>}
      <label className="m-label">{t("项目名称")}<input autoFocus required maxLength={200} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
      {onChoose && <div className="m-label">
        <span>{t("保存位置")}</span>
        <div className="actions"><span>{parent || t("正在读取保存位置…")}</span><button type="button" disabled={busy} onClick={() => void onChoose()}>{t("选择保存位置")}</button></div>
        {location?.syncWarning && <small>{t("这是同步目录，请留意同步对本地数据库的影响。")}</small>}
        {target && <small data-testid="project-target-path">{target}</small>}
      </div>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="m-btn-primary" disabled={busy || !name.trim() || (!!onChoose && !parent)}>{initializePath ? t("确认初始化") : title}</button>
        <button type="button" disabled={busy} onClick={onCancel}>{t("取消")}</button>
      </div>
    </form>
  </ProjectDialog>;
}

export type MenuAction = { label: string; run: () => void; disabled?: boolean };

export function ProjectMenu({ menu, onClose }: { menu: { x: number; y: number; actions: MenuAction[] }; onClose: () => void }) {
  const t = useText();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener('pointerdown', onDown);
    ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
    return () => window.removeEventListener('pointerdown', onDown);
  }, [menu, onClose]);
  return <div className="m-project-menu" ref={ref} role="menu" aria-label={t("项目操作")}
    style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 230)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 36 * menu.actions.length - 16)) }}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); onClose(); }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const index = items.findIndex(item => item === document.activeElement);
        items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
      }
    }}>
    {menu.actions.map(action => <button key={action.label} type="button" role="menuitem" disabled={action.disabled} onClick={() => { onClose(); action.run(); }}>{action.label}</button>)}
  </div>;
}
