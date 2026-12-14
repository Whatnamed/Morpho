import { useText } from "./text";
import { useEffect, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from 'react';
import { createSkillDraft, isSkillDraftDirty, SkillFileEditor, type SkillDraft, type SkillEditor, type SkillSelection } from './skill-file-editor';
import type { SkillDetail, SkillManagementRequest, SkillOpenRequest, SkillProjectOverride, SkillRequest, SkillSummary } from '../../shared/skills';
import { SkillPreview } from './skill-preview';
import { useSkillCatalog } from './use-skill-catalog';

const sourceLabels = {
  builtin: '内置', user: '我的 Skills', external: '外部目录', project: '项目 Skills'
} as const;
const mainFile = 'SKILL.md';

function SkillState({ skill, projectId, disabled, change }: {
  skill: SkillSummary; projectId?: string; disabled: boolean; change: (request: SkillRequest) => void;
}) {
  const t = useText();
  if (skill.status !== 'valid') return null;
  if (projectId) return <label>
    {t("项目状态")}{' '}
    <select aria-label={t("项目 Skill ") + skill.id} disabled={disabled} value={skill.projectOverride ?? 'disable'}
      onChange={event => change({ type: 'setProject', projectId, skillId: skill.id, mode: event.target.value as SkillProjectOverride })}>
      {skill.source !== 'project' && <option value="inherit">{t("继承全局（")}{skill.globalEnabled ? t("启用") : t("停用")}）</option>}
      <option value="enable">{t("启用")}</option>
      <option value="disable">{t("停用")}</option>
    </select>
  </label>;
  return <label>
    <input type="checkbox" aria-label={t("全局启用 ") + skill.id} disabled={disabled} checked={Boolean(skill.globalEnabled)}
      onChange={event => change({ type: 'setGlobal', skillId: skill.id, enabled: event.target.checked })} />{' '}
    {t("全局启用")}
  </label>;
}

function ReferenceTree({ files, chosen, prefix = '', select }: {
  files: SkillDetail['files']; chosen: string; prefix?: string; select: (path: string) => void;
}) {
  const folders = new Map<string, SkillDetail['files']>();
  const direct = files.filter(file => {
    const name = file.path.slice(prefix.length);
    const slash = name.indexOf('/');
    if (slash < 0) return true;
    const dir = name.slice(0, slash);
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir)!.push(file);
    return false;
  });
  return <ul className="m-skill-references">
    {[...folders].map(([dir, entries]) => <li key={dir}><details open>
      <summary>{dir}</summary>
      <ReferenceTree files={entries} chosen={chosen} prefix={prefix + dir + '/'} select={select} />
    </details></li>)}
    {direct.map(file => <li key={file.path}>
      <button type="button" className="m-btn-sm" aria-pressed={chosen === file.path} onClick={() => select(file.path)}>
        {file.path.slice(prefix.length)}
      </button>
    </li>)}
  </ul>;
}

export type NewSkill = { name: string; description: string };
export function SkillsPanel({ projectId, ready, editor, draft, onDraft, creation, onCreation }: {
  projectId?: string;
  ready: boolean;
  editor: Ref<SkillEditor>;
  draft: SkillDraft | null;
  onDraft: (draft: SkillDraft | null) => void;
  creation?: NewSkill;
  onCreation: (value?: NewSkill) => void;
}) {
  const t = useText();
  const { catalog, error: catalogError, reload, adopt } = useSkillCatalog(projectId, ready);
  const [query, setQuery] = useState('');
  const [selection, select] = useState<SkillSelection | null>(draft);
  const [detailState, setDetail] = useState<{ id: string; file: string; value?: SkillDetail; error?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const operation = useRef<Promise<void> | null>(null);
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const dirty = isSkillDraftDirty(draft);
  const { name = '', description = '' } = creation ?? {};
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const words = query.trim().toLowerCase().split(/\s+/);
  const visible = (catalog?.skills ?? []).filter(skill => {
    const mount = catalog?.mountedDirs.find(dir => dir.id === skill.mountId)?.label ?? '';
    const text = [skill.name, skill.description, skill.relativePath, mount].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
  const selected = catalog?.skills.find(skill => skill.id === selection?.id);
  const id = selected?.id;
  const file = draft?.file ?? selection?.file ?? mainFile;
  const first = (visible.find(skill => skill.status === 'valid') ?? visible[0])?.id;
  const detail = detailState?.id === id && detailState?.file === file ? detailState : null;
  const unavailable = !ready || busy;
  const own = projectId ? sourceLabels.project : sourceLabels.user;

  function confirmLeave() {
    if (operation.current) return false;
    if (dirty && !window.confirm(t("此 Skill 文件有未保存的编辑。放弃修改并继续？"))) return false;
    if (draft) onDraft(null);
    setSaveError('');
    return true;
  }

  useImperativeHandle(editor, () => ({
    confirmLeave,
    flush: async () => { await operation.current; }
  }));

  const editing = !!draft;

  function navigate(next: SkillSelection) {
    if (next.id === selection?.id && next.file === selection.file) return;
    if (confirmLeave()) select(next);
  }

  useEffect(() => {
    if (editing || !catalog || id || (!selection && !first)) return;
    select(first ? { id: first, file: mainFile } : null);
  }, [catalog, editing, first, id, selection]);

  useEffect(() => {
    if (!catalog || !id || !ready) return;
    let current = true;
    void window.morpho.manageSkill({ type: 'detail', projectId, skillId: id, file }).then(result => {
      if (!current) return;
      if (!result.ok) setDetail({ id, file, error: result.error.message });
      else if (result.value.kind === 'detail') {
        if (!editing && file !== mainFile && !result.value.files.some(entry => entry.path === file)) select({ id, file: mainFile });
        else setDetail({ id, file, value: result.value });
      }
    }).catch(err => { if (current) setDetail({ id, file, error: String(err) }); });
    return () => { current = false; };
  }, [catalog, editing, file, id, projectId, ready]);

  function act(run: () => Promise<void>, report = setError) {
    if (operation.current) return;
    setBusy(true);
    setError('');
    operation.current = run().catch(err => { report(err instanceof Error ? err.message : String(err)); }).finally(() => {
      operation.current = null;
      setBusy(false);
    });
  }

  function beginEdit(target: SkillSelection, preview: SkillDetail['preview']) {
    if (preview.kind !== 'text' || !preview.editVersion) return;
    setSaveError('');
    onDraft(createSkillDraft(target, preview.editVersion, preview.text));
  }

  function save() {
    if (!draft || !dirty || unavailable) return;
    setSaveError('');
    act(async () => {
      const text = draft.crlf ? draft.text.replaceAll('\n', '\r\n') : draft.text;
      const result = await window.morpho.manageSkill({
        type: 'save', projectId, skillId: draft.id, file: draft.file, expectedVersion: draft.version, text
      });
      if (!result.ok) throw new Error(result.error.message);
      setDetail(null);
      onDraft(null);
      await reload();
    }, setSaveError);
  }

  function change(request: SkillRequest) {
    void act(async () => {
      const result = await window.morpho.skills(request);
      if (!result.ok) throw new Error(result.error.message);
      adopt(result.value);
    });
  }

  function manage(request: SkillManagementRequest) {
    return act(async () => {
      const result = await window.morpho.manageSkill(request);
      if (!result.ok) {
        await reload();
        throw new Error(result.error.message);
      }
      if (result.value.kind !== 'changed') return;
      adopt(result.value.catalog);
      if (request.type === 'delete') setDeleteId(null);
      if (request.type === 'create') onCreation();
      if (request.type !== 'delete') {
        const skillId = result.value.skillId;
        const target = { id: skillId, file: mainFile };
        select(target);
        const next = await window.morpho.manageSkill({ type: 'detail', projectId, skillId, file: mainFile });
        if (!next.ok) throw new Error('Skill 包已创建，打开编辑失败。' + next.error.message);
        if (next.value.kind === 'detail') beginEdit(target, next.value.preview);
      }
    });
  }

  function open(request: SkillOpenRequest) {
    void act(async () => {
      const result = await window.morpho.openSkill(request);
      if (!result.ok) throw new Error(result.error.message);
    });
  }

  function create(event: FormEvent) {
    event.preventDefault();
    if (confirmLeave()) manage({ type: 'create', name, description, projectId });
  }

  function rows(skills: SkillSummary[]) {
    return <ul className="m-skill-list">
      {skills.map(skill => <li key={skill.id} data-testid="skill-item" data-skill-id={skill.id}>
        <button type="button" disabled={unavailable} aria-pressed={id === skill.id} className="m-skill-select"
          onClick={() => navigate({ id: skill.id, file: mainFile })}>
          <strong>{skill.name}</strong>
          <small>{skill.relativePath} · {skill.status === 'invalid' ? t("无效") : skill.conflict ? t("同名冲突") :
            skill.effectiveEnabled ? t("已生效") : t("未生效")}</small>
        </button>
        {skill.status === 'invalid' && skill.error && <small>{skill.error}</small>}
        <SkillState skill={skill} projectId={projectId} disabled={unavailable} change={change} />
      </li>)}
    </ul>;
  }

  return <section className={'m-skills-section' + (projectId ? ' is-compact' : '')}
    data-testid={projectId ? 'project-skills-panel' : 'global-skills-panel'} onKeyDown={event => {
      if (draft && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
          !event.nativeEvent.isComposing && event.key.toLowerCase() === 's') {
        event.preventDefault();
        event.stopPropagation();
        save();
      }
    }}>
    <div className="actions">
      <button type="button" disabled={unavailable} onClick={() => {
        if (!creation && confirmLeave()) { onCreation({ name:'', description:'' }); setError(''); }
      }}>{t("新建")}</button>
      <button type="button" disabled={unavailable} onClick={() => void act(async () => {
        const result = await window.morpho.mountSkillDirectory(projectId);
        if (!result) return;
        if (!result.ok) throw new Error(result.error.message);
        adopt(result.value);
      })}>{t("挂载外部目录")}</button>
      <details className="m-skill-actions">
        <summary>{t("更多")}</summary>
        <div className="actions">
          <button type="button" className="m-btn-sm" disabled={unavailable} onClick={() => open({ type: 'root', projectId })}>{t("打开目录")}</button>
          <button type="button" className="m-btn-sm" disabled={unavailable} onClick={() => void act(() => reload('refresh'))}>{t("刷新 Skills")}</button>
        </div>
      </details>
    </div>
    {projectId && <small className="m-muted">{t("外部目录的挂载与解除对所有项目生效。")}</small>}
    {(error || catalogError) && <p role="alert">{error || catalogError}</p>}
    {creation && <form className="m-skill-form" onSubmit={create}>
      <strong>{t("新建到")}{t(own)}</strong>
      <label>{t("名称")}<input autoFocus required disabled={busy} value={name} onChange={event => onCreation({name:event.target.value,description})} maxLength={120} /></label>
      <label>{t("触发描述")}<textarea required disabled={busy} value={description} onChange={event => onCreation({name,description:event.target.value})} maxLength={1000} /></label>
      <div className="actions">
        <button type="submit" disabled={unavailable}>{t("创建 Skill")}</button>
        <button type="button" disabled={busy} onClick={() => onCreation()}>{t("取消创建")}</button>
      </div>
    </form>}
    {!catalog && ready && !catalogError && <p role="status">{t("正在加载 Skills…")}</p>}
    {(catalog || draft) && <div className="m-skill-layout">
      {catalog && <div className="m-skill-sidebar">
        <input type="search" aria-label={t("搜索 Skills")} placeholder={t("搜索 Skill 名称或描述")} value={query} onChange={event => setQuery(event.target.value)} />
        {!visible.length && <p>{query ? t("没有匹配的 Skills。") : t("暂无 Skills。")}</p>}
        {(['builtin', 'user', ...(projectId ? ['project'] as const : [])] as const).map(source => {
          const skills = visible.filter(skill => skill.source === source);
          return skills.length ? <section key={source} aria-label={t(sourceLabels[source])}><h3>{t(sourceLabels[source])}</h3>{rows(skills)}</section> : null;
        })}
        {catalog.mountedDirs.length > 0 && <section aria-label={t("外部目录")}>
          <h3>{t("外部目录")}</h3>
          {catalog.mountedDirs.map(dir => {
            const skills = visible.filter(skill => skill.mountId === dir.id);
            if (query.trim() && !skills.length && !dir.label.toLowerCase().includes(query.trim().toLowerCase())) return null;
            return <section key={dir.id} className="m-skill-mount">
              <strong>{dir.label}</strong>
              <small>{dir.path}</small>
              <div className="actions">
                <button type="button" className="m-btn-sm" disabled={unavailable} onClick={() => open({ type: 'mount', mountId: dir.id, projectId })}>{t("打开挂载目录")}</button>
                <button type="button" className="m-btn-sm" disabled={unavailable}
                  onClick={() => change({ type: 'unmount', mountId: dir.id, projectId })}>{t("解除挂载")}{' '} {dir.label}</button>
              </div>
              {rows(skills)}
              {!query && !skills.length && <small>{t("此目录暂无 Skills。")}</small>}
            </section>;
          })}
        </section>}
      </div>}
      <div className="m-skill-detail" data-testid="skill-detail">
        {!selected && !draft && <p>{t("请选择 Skill。")}</p>}
        {selected && catalog && <article>
          <h2>{selected.name}</h2>
          <small>{t(sourceLabels[selected.source])}{selected.mountId ? ' · ' + catalog.mountedDirs.find(dir => dir.id === selected.mountId)?.label : ''}
            {' · ' + selected.relativePath}
          </small>
          {selected.description && <p>{selected.description}</p>}
          {selected.globalEnabled !== null && <small>{t("全局")}{selected.globalEnabled ? t("启用") : t("停用")} · </small>}
          <small>{selected.conflict ? t("同名冲突") : selected.effectiveEnabled ? t("已生效") : t("未生效")}</small>
          {selected.error && <p role="alert">{selected.error}</p>}
          {selected.conflict && <p role="alert">{t("停用重复副本以解除冲突。")}{selected.conflictWith.join('、')}</p>}
          {detail?.error && <p role="alert">{detail.error}</p>}
          {!detail && <p role="status">{t("正在读取 Skill…")}</p>}
          {detail?.value && <div>
            <div className="actions">
              {detail.value.canOpen && <button type="button" className="m-btn-sm" disabled={unavailable}
                onClick={() => open({ type: 'package', projectId, skillId: selected.id })}>{t("打开包目录")}</button>}
              {selected.status === 'valid' && detail.value.canOpen && selected.source !== 'user' &&
                <button type="button" className="m-btn-sm" disabled={unavailable}
                  onClick={() => { if (confirmLeave()) manage({ type: 'copy', projectId, skillId: selected.id }); }}>{t("复制到我的 Skills")}</button>}
              {detail.value.canDelete && (!projectId || selected.source === 'project') &&
                <button type="button" className="m-btn-sm" disabled={unavailable} onClick={() => setDeleteId(selected.id)}>{t("删除 Skill")}</button>}
            </div>
            {deleteId === selected.id && <div role="group" aria-label={t("确认删除 Skill")} className="m-skill-confirm">
              <p>{t("删除「")}{selected.name}」（{t(sourceLabels[selected.source])}{t("）及包目录")}{' '} {selected.source === 'project' ? catalog.projectSkillsDir : catalog.userSkillsDir}/{selected.relativePath}{t("。文件删除后无法恢复。")}</p>
              <div className="actions">
                <button type="button" disabled={unavailable} onClick={() => {
                  if (confirmLeave()) manage({ type: 'delete', projectId, skillId: selected.id });
                }}>{t("确认删除")}</button>
                <button type="button" disabled={busy} onClick={() => setDeleteId(null)}>{t("取消删除")}</button>
              </div>
            </div>}
            <h3>{file}</h3>
            <div className="actions">
              {!draft && detail.value.preview.kind === 'text' && detail.value.preview.editVersion &&
                <button type="button" className="m-btn-sm" disabled={unavailable}
                  onClick={() => beginEdit({ id: selected.id, file }, detail.value!.preview)}>{t("编辑")}</button>}
              {detail.value.canLocate && <>
              <button type="button" className="m-btn-sm" disabled={unavailable}
                onClick={() => open({ type: 'file', projectId, skillId: selected.id, file, action: 'locate' })}>{t("定位文件")}</button>
              {(file === mainFile ? selected.source !== 'builtin' : detail.value.files.some(entry => entry.path === file && entry.openable)) &&
                <button type="button" className="m-btn-sm" disabled={unavailable}
                  onClick={() => open({ type: 'file', projectId, skillId: selected.id, file, action: 'open' })}>{t("外部打开")}</button>}
              </>}
            </div>
            {!draft && <div className="m-skill-preview" data-testid="skill-preview">
              {detail.value.preview.kind === 'text' ? <SkillPreview {...detail.value.preview} /> : <p>{detail.value.preview.message}</p>}
            </div>}
            {file !== mainFile && <button type="button" className="m-btn-sm" onClick={() => navigate({ id: selected.id, file: mainFile })}>{t("返回 SKILL.md")}</button>}
            <section aria-label={t("参考文件")}>
              <h3>{t("参考文件")}</h3>
              {detail.value.files.length ? <ReferenceTree files={detail.value.files} chosen={file}
                select={path => navigate({ id: selected.id, file: path })} /> : <small>{t("暂无可访问的参考文件。")}</small>}
              {detail.value.omittedFiles && <p>{t("文件列表已省略无法访问的路径或超出 2,000 项上限的条目。")}</p>}
            </section>
          </div>}
        </article>}
        {draft && <SkillFileEditor draft={draft} ready={ready} busy={busy} error={saveError}
          onChange={onDraft} save={save} cancel={confirmLeave} />}
      </div>
    </div>}
  </section>;
}
