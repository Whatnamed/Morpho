import { useText } from "./text";
import { useEffect, useMemo, useState, type MouseEvent, type RefObject } from 'react';
import type { BackupDialog } from './project-backup';
import { DeliveryExportDialog } from './delivery-export';
import type { CatalogItem, ProjectRequest } from '../../shared/projects';
import { ProjectDialog, ProjectMenu, ProjectNameDialog, type MenuAction } from './project-dialog';
import { SkillsPanel, type NewSkill } from './skills-panel';
import type { SkillDraft, SkillEditor } from './skill-file-editor';
import { HomeOrder } from '../../shared/preferences';
import { savePreference, useAppPreferences } from './app-preferences';
import { ProfileAvatar } from './preference-settings';

interface HomeViewProps {
  creation?: NewSkill;
  onCreation: (value?: NewSkill) => void;
  skillsVisit: number;
  skillEditor: RefObject<SkillEditor | null>;
  skillDraft: SkillDraft | null;
  onSkillDraft: (draft: SkillDraft | null) => void;
  ready: boolean; busy: boolean; catalog?: CatalogItem[]; catalogError?: string; sampleError: string; problem: string;
  onBackup: (action: BackupDialog) => void;
  onRun: (request: ProjectRequest) => Promise<boolean>;
  onRemove: (item: CatalogItem, trash: boolean) => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onChooseDirectory: (action: (path: string) => Promise<void>) => Promise<void>;
  onNew: () => void; onSettings: (editProfile?: true) => void; onSample: () => Promise<void>; onMessage: (message: string) => void;
}

type Dialog = { type: 'initialize'; path: string } | { type: 'rename'; item: CatalogItem } | { type: 'remove'; item: CatalogItem; trash: boolean };

function Cover({ item }: { item: CatalogItem }) {
  const t = useText();
  const [failed, setFailed] = useState(false);
  return <span className="m-project-cover">
    {item.cover && !failed ? <img alt="" loading="lazy" src={'morpho-asset://cover/' + item.id + '/' + item.cover} onError={() => setFailed(true)} />
      : failed ? <small>{t("封面暂不可用")}</small> : null}
  </span>;
}

export function HomeView({ ready, busy, catalog, catalogError, sampleError, problem, onRun, onRemove, onRefresh, onChooseDirectory,
  onNew, onSettings, onSample, onMessage, skillsVisit, onBackup, skillEditor, skillDraft, onSkillDraft, creation, onCreation }: HomeViewProps) {
  const t = useText();
  const [section, setSection] = useState<'projects' | 'archived' | 'skills'>('projects');
  useEffect(() => { if (skillsVisit) setSection('skills'); }, [skillsVisit]);
  const [query, setQuery] = useState('');
  const { profile, homepage, appearance } = useAppPreferences();
  const [profileMenu, setProfileMenu] = useState(false);
  const [savingHome, setSavingHome] = useState(false);
  const order = homepage.order;
  const compact = homepage.layout === 'compact';
  const date = useMemo(() => new Intl.DateTimeFormat(appearance.locale, { dateStyle: 'medium', timeStyle: 'short' }), [appearance.locale]);
  const collator = useMemo(() => new Intl.Collator(appearance.locale, { numeric: true }), [appearance.locale]);
  function saveHome(request: Parameters<typeof savePreference>[0]) {
    setSavingHome(true);
    void savePreference(request).catch(error => onMessage(error.message)).finally(() => setSavingHome(false));
  }
  const [importMenu, setImportMenu] = useState(false);
  const [dialog, setDialog] = useState<Dialog>();
  const [dialogError, setDialogError] = useState('');
  const [rawPath, setRawPath] = useState<string>();
  const [menu, setMenu] = useState<{ x: number; y: number; actions: MenuAction[] }>();
  const [handling, setHandling] = useState(false);
  const [shareProject, setShareProject] = useState<string>();
  const disabled = busy || handling || !ready;
  const searched = query.trim().toLocaleLowerCase();
  const records = catalog?.filter(item => item.archived === (section === 'archived')) ?? [];
  const shown = records.filter(item => !searched || [item.name, item.overview, item.path].some(value => value.toLocaleLowerCase().includes(searched)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
      (order === 'name' ? collator.compare(a.name, b.name) :
        order === 'updated' ? (b.updatedAt ?? -1) - (a.updatedAt ?? -1) : b.lastOpened.localeCompare(a.lastOpened)) ||
      collator.compare(a.name, b.name));

  async function importDirectory(path: string) {
    setRawPath(path);
    setHandling(true);
    onMessage('');
    try {
      const result = await window.morpho.project({ type: 'classify', path });
      if (!result.ok) { onMessage(result.error.code + ': ' + result.error.message); return; }
      if (result.value.directoryKind === 'project') await onRun({ type: 'open', path });
      else showDialog({ type: 'initialize', path });
    } catch (error) { onMessage(String(error)); }
    finally { setHandling(false); }
  }
  function showDialog(next: Dialog) {
    onMessage('');
    setDialogError('');
    setDialog(next);
  }
  function runDialog(work: () => Promise<boolean>) {
    setDialogError('');
    setHandling(true);
    void work().then(success => { if (success) setDialog(undefined); else setDialogError('操作未完成，请查看提示或重试。'); })
      .catch(error => setDialogError(String(error))).finally(() => setHandling(false));
  }
  function relocate(item: CatalogItem) {
    void onChooseDirectory(async path => { await onRun({ type: 'relocate', projectId: item.id, path }); });
  }
  function open(item: CatalogItem) {
    if (item.availability === 'missing') { relocate(item); return; }
    setRawPath(item.path);
    void onRun({ type: 'open', path: item.path, expectedId: item.id });
  }
  function hostAction(type: 'folder' | 'chooseCover', item: CatalogItem) {
    setHandling(true);
    onMessage('');
    void window.morpho.desktopProject({ type, projectId: item.id }).then(async result => {
      if (!result.cancelled && type === 'chooseCover') await onRefresh();
    }).catch(error => onMessage(String(error))).finally(() => setHandling(false));
  }
  function flags(item: CatalogItem, state: { pinned?: boolean; archived?: boolean }) {
    void onRun({ type: 'catalogFlags', projectId: item.id, ...state });
  }
  function cardMenu(event: MouseEvent, item: CatalogItem) {
    event.preventDefault();
    if (disabled) return;
    const available = item.availability === 'available', location = event.currentTarget.getBoundingClientRect();
    setMenu({ x: event.clientX || location.left, y: event.clientY || location.bottom, actions: [
      { label: t("打开"), run: () => open(item), disabled: !available },
      { label: t("在新窗口打开"), disabled: !available, run: () => {
        setHandling(true);
        onMessage('');
        void window.morpho.desktopProject({ type: 'openWindow', projectId: item.id, path: item.path })
          .catch(error => onMessage(String(error))).finally(() => setHandling(false));
      } },
      { label: t("重新定位文件夹"), run: () => relocate(item) },
      { label: item.pinned ? t("取消置顶") : t("置顶"), run: () => flags(item, { pinned: !item.pinned }) },
      { label: t("重命名"), run: () => showDialog({ type: 'rename', item }), disabled: !available },
      { label: t("更换封面"), run: () => hostAction('chooseCover', item), disabled: !available },
      ...(item.manualCover ? [{ label: t("恢复自动预览"), disabled: !available,
        run: () => { void onRun({ type: 'setCover', projectId: item.id, source: null }); } }] : []),
      { label: t("打开所在文件夹"), run: () => hostAction('folder', item), disabled: !available },
      { label: t("复制项目"), disabled: !available, run: () => onBackup({ type: 'copy', projectId: item.id, name: item.name }) },
      { label: t("项目备份"), disabled: !available, run: () => onBackup({ type: 'backup', projectId: item.id, name: item.name }) },
      { label: t("打包导出"), disabled: !available, run: () => setShareProject(item.id) },
      { label: item.archived ? t("取消归档") : t("归档"), run: () => flags(item, { archived: !item.archived }) },
      { label: t("从列表移除"), run: () => showDialog({ type: 'remove', item, trash: false }) },
      { label: t("删除项目"), run: () => showDialog({ type: 'remove', item, trash: true }), disabled: !available }
    ] });
  }
  const cancel = () => { if (!disabled) setDialog(undefined); };
  const nav = (next: typeof section) => {
    if (section === 'skills' && next !== 'skills' && skillEditor.current?.confirmLeave() === false) return;
    setSection(next); setQuery(''); setImportMenu(false); setMenu(undefined);
  };
  const title = section === 'archived' ? '已归档' : '项目';

  return <section className="m-home" aria-label={t("Morpho 主页")} data-testid="home-view"
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      if (disabled) return;
      if (event.dataTransfer.files.length !== 1) { onMessage(t("请一次拖入一个本地文件夹。")); return; }
      void window.morpho.droppedProject(event.dataTransfer.files[0]).then(importDirectory).catch(error => onMessage(String(error)));
    }}>
    <aside className="m-home-sidebar" aria-label={t("主页导航")}>
      <div>
        <button type="button" aria-pressed={section === 'projects'} onClick={() => nav('projects')}>{t("项目")}</button>
        <button type="button" aria-pressed={section === 'archived'} onClick={() => nav('archived')}>{t("已归档")}</button>
      </div>
      <div>
        <small>{t("设计能力")}</small>
        <button type="button" aria-pressed={section === 'skills'} onClick={() => nav('skills')}>Skills</button>
        <span>{t("灵感参考库")}</span><span>{t("设计知识库")}</span><span>{t("产品调研")}</span>
      </div>
      <footer>
        <button type="button" onClick={() => onSettings()}>{t("设置")}</button>
        <div className="m-home-profile" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setProfileMenu(false);
        }} onKeyDown={event => {
          if (event.key === 'Escape' && profileMenu) {
            event.preventDefault();
            event.currentTarget.querySelector('button')?.focus();
            setProfileMenu(false);
          }
        }}>
          <button type="button" className="m-profile-actions" aria-expanded={profileMenu} onClick={() => setProfileMenu(!profileMenu)}>
            <ProfileAvatar profile={profile} /><span>{profile.nickname || t("本地用户")}</span>
          </button>
          {profileMenu && <div className="m-profile-menu">
            <button type="button" onClick={() => { setProfileMenu(false); onSettings(true); }}>{t("编辑个人资料")}</button>
          </div>}
        </div>
      </footer>
    </aside>
    <div className="m-home-content">
      <section hidden={section !== 'skills'}><h1>Skills</h1><SkillsPanel creation={creation} onCreation={onCreation} ready={ready && section === 'skills'} editor={skillEditor} draft={skillDraft} onDraft={onSkillDraft} /></section>
      {section !== 'skills' && <>
        <header className="m-home-header">
          <h1>{t(title)}</h1>
          <div className="actions">
            <div className="m-home-import">
              <button type="button" disabled={disabled} aria-expanded={importMenu} onClick={() => setImportMenu(value => !value)}>{t("导入")}</button>
              {importMenu && <div className="m-import-list">
                <button type="button" disabled={disabled} onClick={() => { setImportMenu(false); void onChooseDirectory(importDirectory); }}>{t("本地文件夹")}</button>
                <button type="button" disabled={disabled} onClick={() => { setImportMenu(false); onBackup({ type: 'restore' }); }}>{t("项目备份")}</button>
              </div>}
            </div>
            <button type="button" className="m-btn-primary" disabled={disabled} onClick={onNew}>{t("＋ 新建项目")}</button>
          </div>
        </header>
        <div className="m-home-filters actions">
          <input type="search" aria-label={t("搜索项目")} placeholder={t("搜索项目名称、概况或路径")} value={query} onChange={event => setQuery(event.target.value)} />
          <select aria-label={t("项目排序")} value={order} disabled={!ready || savingHome}
            onChange={event => saveHome({ type: 'setHomeOrder', order: HomeOrder.parse(event.target.value) })}>
            <option value="opened">{t("最近打开")}</option><option value="updated">{t("最近更新")}</option><option value="name">{t("名称")}</option>
          </select>
          <button type="button" disabled={!ready || savingHome} aria-pressed={!compact} onClick={() => saveHome({ type: 'setHomeLayout', layout: 'grid' })}>{t("网格")}</button>
          <button type="button" disabled={!ready || savingHome} aria-pressed={compact} onClick={() => saveHome({ type: 'setHomeLayout', layout: 'compact' })}>{t("列表")}</button>
          <button type="button" disabled={disabled} onClick={() => void onRefresh()}>{t("刷新目录")}</button>
        </div>
        {catalogError && <p className="m-banner-alert" role="alert">{catalogError}</p>}
        {sampleError && <div className="actions"><p role="alert">{sampleError}</p><button type="button" disabled={disabled} onClick={() => void onSample()}>{t("重新创建示例项目")}</button></div>}
        {rawPath && <button className="m-btn-sm" type="button" disabled={disabled}
          onClick={() => void onChooseDirectory(async directory => { await onRun({ type: 'rescueRaw', path: rawPath, directory }); })}>{t("导出所选目录原始数据库")}</button>}
        {shown.length ? <ul className={'m-project-cards' + (compact ? ' is-compact' : '')} data-testid="project-catalog">
          {shown.map(item => <li key={item.id} className="m-project-card" onContextMenu={event => cardMenu(event, item)}>
            <button className="m-project-card-open" type="button" disabled={disabled} aria-label={item.name} title={item.path} onClick={() => open(item)}>
              <Cover key={item.cover ?? 'empty'} item={item} />
              <span className="m-project-card-text">
                <strong>{item.name}</strong>
                <small>{item.lastOpened && Number.isFinite(Date.parse(item.lastOpened)) ? date.format(new Date(item.lastOpened)) : t("尚未打开")}</small>
                {item.availability !== 'available' && <small className="m-path-warning">{item.availability === 'missing' ? t("路径未找到") : t("路径不可访问")}</small>}
              </span>
            </button>
            <span className={'m-card-actions' + (item.pinned || item.availability !== 'available' ? ' is-visible' : '')}>
              <button type="button" aria-label={(item.pinned ? t("取消置顶 ") : t("置顶 ")) + item.name} title={item.pinned ? t("取消置顶") : t("置顶")}
                disabled={disabled} onClick={() => flags(item, { pinned: !item.pinned })}>{item.pinned ? '★' : '☆'}</button>
              <button type="button" aria-label={item.name + t(" 的更多操作")} disabled={disabled} onClick={event => cardMenu(event, item)}>⋯</button>
            </span>
          </li>)}
        </ul> : catalog && <div className="m-home-empty">
          <p>{searched ? t("未找到匹配的项目。") : section === 'archived' ? t("暂无已归档项目。") : t("暂无项目。")}</p>
          {searched ? <button type="button" onClick={() => setQuery('')}>{t("清空搜索")}</button> : section === 'projects' && !sampleError &&
            <button type="button" disabled={disabled} onClick={() => void onSample()}>{t("重新创建示例项目")}</button>}
        </div>}
      </>}
    </div>
    {menu && <ProjectMenu menu={menu} onClose={() => setMenu(undefined)} />}
    {shareProject && <DeliveryExportDialog projectId={shareProject} selection="share" close={() => setShareProject(undefined)} />}
    {dialog?.type === 'initialize' && <ProjectNameDialog title={t("初始化本地文件夹")} initial={dialog.path.split(/[\\/]+/).at(-1) || '新项目'}
      initializePath={dialog.path} onCancel={cancel} busy={disabled} error={problem || dialogError}
      onSave={name => runDialog(() => onRun({ type: 'initialize', path: dialog.path, name }))} />}
    {dialog?.type === 'rename' && <ProjectNameDialog title={t("重命名")} initial={dialog.item.name} onCancel={cancel} busy={disabled}
      error={problem || dialogError} onSave={name => runDialog(() => onRun({ type: 'rename', projectId: dialog.item.id, name }))} />}
    {dialog?.type === 'remove' && <ProjectDialog title={dialog.trash ? t("删除项目") : t("从列表移除")} onCancel={cancel}>
      <p><strong>{dialog.item.path}</strong></p>
      <p>{dialog.trash ? t("整个项目文件夹将移到系统回收站，包括原地初始化时已有的所有文件。") : t("仅移除 Morpho 的列表记录，磁盘文件保留。")}</p>
      {(problem || dialogError) && <p role="alert">{problem || dialogError}</p>}
      <div className="actions">
        <button type="button" onClick={cancel} disabled={disabled}>{t("取消")}</button>
        <button type="button" disabled={disabled} onClick={() => runDialog(() => onRemove(dialog.item, dialog.trash))}>{dialog.trash ? t("移到系统回收站") : t("确认移除")}</button>
      </div>
    </ProjectDialog>}
  </section>;
}
