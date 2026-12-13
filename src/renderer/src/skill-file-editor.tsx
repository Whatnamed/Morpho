import { useText } from "./text";
import { useEffect, useRef } from 'react';
import { MAX_SKILL_FILE_BYTES } from '../../shared/skills';

export type SkillSelection = { id: string; file: string };
export type SkillDraft = SkillSelection & { version: string; original: string; text: string; crlf: boolean };
export type SkillEditor = { confirmLeave: () => boolean; flush: () => Promise<void> };

export function createSkillDraft(target: SkillSelection, version: string, text: string): SkillDraft {
  const original = text.replace(/\r\n?/g, '\n');
  const crlf = text.includes('\r\n') && !/[\r\n]/.test(text.replaceAll('\r\n', ''));
  return { ...target, version, original, text: original, crlf };
}

export function isSkillDraftDirty(draft: SkillDraft | null | undefined) {
  return !!draft && draft.original !== draft.text;
}

export function SkillFileEditor({ draft, ready, busy, error, onChange, save, cancel }: {
  draft: SkillDraft;
  ready: boolean;
  busy: boolean;
  error: string;
  onChange: (draft: SkillDraft) => void;
  save: () => void;
  cancel: () => void;
}) {
  const t = useText();
  const field = useRef<HTMLTextAreaElement>(null);
  const dirty = isSkillDraftDirty(draft);
  useEffect(() => { if (ready) field.current?.focus(); }, [ready]);
  return <div className="m-skill-editor" onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) cancel();
  }}>
    <label>
      {t("编辑")}{' '} {draft.file}
      <textarea ref={field} aria-label={t("Skill 文件内容")} rows={12} spellCheck={false} readOnly={busy}
        maxLength={MAX_SKILL_FILE_BYTES} value={draft.text} onChange={event => onChange({ ...draft, text: event.target.value })} />
    </label>
    <div className="actions">
      <button type="button" className="m-btn-sm" disabled={!ready || busy || !dirty} onClick={save}>{t("保存")}</button>
      <button type="button" className="m-btn-sm" disabled={busy} onClick={cancel}>{t("取消编辑")}</button>
      {dirty && <small>{t("未保存")}</small>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}
