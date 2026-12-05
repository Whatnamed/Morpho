import { z } from 'zod';

export const shortcuts = {
  settings: { label: '打开设置', scope: '应用', key: 'Ctrl+,' },
  search: { label: '搜索项目', scope: '工作台', key: 'Ctrl+K' },
  ask: { label: '问 AI', scope: '工作台', key: 'Ctrl+L' },
  back: { label: '返回工作位置', scope: '工作台', key: 'Alt+ArrowLeft' },
  select: { label: '选择工具', scope: '画布', key: 'V' },
  hand: { label: '手形工具', scope: '画布', key: 'H' },
  section: { label: '区域工具', scope: '画布', key: 'S' },
  topic: { label: '主题工具', scope: '画布', key: 'T' },
  resetZoom: { label: '实际大小', scope: '画布', key: 'Ctrl+0' },
  fit: { label: '适应全部内容', scope: '画布', key: 'Shift+1' },
  selection: { label: '适应选区', scope: '画布', key: 'Shift+2' }
} as const;
const Action = z.enum(Object.keys(shortcuts) as [keyof typeof shortcuts, ...(keyof typeof shortcuts)[]]);
export type ShortcutAction = z.infer<typeof Action>;
const fixed = new Set(['Ctrl+A','Ctrl+B','Ctrl+C','Ctrl+D','Ctrl+E','Ctrl+F','Ctrl+H','Ctrl+I','Ctrl+U','Ctrl+V','Ctrl+X','Ctrl+Y','Ctrl+Z',
  'Ctrl+Shift+Z','Ctrl+Shift+G','Ctrl+S','Ctrl+W','Ctrl+N','Ctrl+O','Ctrl+P','Ctrl+R','Ctrl+T','Ctrl+Shift+I','I']);

export const ShortcutOverrides = z.partialRecord(Action, z.string()).superRefine((values, ctx) => {
  const used = new Map<string, ShortcutAction>();
  for (const action of Action.options) {
    const shortcut = values[action] ?? shortcuts[action].key;
    const scope = shortcuts[action].scope;
    const valid = /^(?:(?:Ctrl\+|Alt\+)?(?:Shift\+)?[A-Z0-9,]|Alt\+Arrow(?:Left|Right))$/.test(shortcut) &&
      (scope === '画布' || /^(Ctrl|Alt)\+/.test(shortcut)) &&
      !fixed.has(shortcut) && !fixed.has(shortcut.replace('Ctrl+Shift+', 'Ctrl+'));
    const conflict = used.get(shortcut);
    if (!valid || conflict) ctx.addIssue({ code: 'custom', path: [action], message: conflict
      ? `${shortcuts[action].label}与${shortcuts[conflict].label}均使用 ${shortcut}。`
      : `${shortcuts[action].label}的按键不可用。请避开系统和文本编辑组合键。` });
    used.set(shortcut, action);
  }
});
export type ShortcutOverrides = z.infer<typeof ShortcutOverrides>;

type KeyEvent = {
  key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean;
  isComposing: boolean; keyCode: number; repeat: boolean;
};
export function keyChord(event: KeyEvent) {
  if (event.isComposing || event.keyCode === 229 || event.repeat || event.ctrlKey && event.altKey) return '';
  const key = event.code.startsWith('Digit') ? event.code.slice(5) : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  const modifier = event.ctrlKey || event.metaKey ? 'Ctrl+' : event.altKey ? 'Alt+' : '';
  return modifier + (event.shiftKey ? 'Shift+' : '') + key;
}
export function matchesShortcut(event: KeyEvent, action: ShortcutAction, overrides: ShortcutOverrides) {
  return keyChord(event) === (overrides[action] ?? shortcuts[action].key);
}
