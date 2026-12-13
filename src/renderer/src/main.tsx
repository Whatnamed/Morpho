import { useText } from "./text";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConnectionState, DesktopProjectValue, FlushResult, RuntimeInfo } from '../../shared/contracts';
import type { ModelSettings as Settings } from '../../shared/model-config';
import { defaultNavigation } from '../../shared/preferences';
import { matchesShortcut } from '../../shared/shortcuts';
import { type WorkspaceCommand, type CatalogItem, type Content, type ProjectActivity, type ProjectInfo, type ProjectRequest, type ProjectValue } from '../../shared/projects';
import { ProjectBackupDialog, type BackupDialog } from './project-backup';
import { HomeView } from './home';
import { AppPreferencesProvider, useAppPreferences } from './app-preferences';
import { ModelSettings } from './model-settings';
import { ProjectDialog, ProjectMenu, ProjectNameDialog, type MenuAction } from './project-dialog';
import { ProjectWorkbench, defaultProjectUiState, type PendingCommand, type FlushWorkbench, type ProjectUiState } from './workbench';
import type { NewSkill } from './skills-panel';
import { isSkillDraftDirty, type SkillDraft, type SkillEditor } from './skill-file-editor';
import './style.css';

function pendingKey(item: Pick<PendingCommand, 'projectId' | 'command' | 'unconfirmed' | 'attemptId'>) {
  return item.projectId + ':' + (item.unconfirmed ? item.attemptId : JSON.stringify(item.command));
}

function App() {
  const t = useText();
  const preferences = useAppPreferences();
  const [state, setState] = useState<ConnectionState>({ status: 'connecting', message: '正在连接后端' });
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const [hostError, setHostError] = useState('');
  const [diagOpen, setDiagOpen] = useState(false);
  const [modelSettings, setModelSettings] = useState<Settings | null>(null);
  const operations = { navigation: preferences.values.canvasNavigation ?? defaultNavigation,
    shortcuts: preferences.values.shortcuts ?? {}, sendShortcut: preferences.values.sendShortcut ?? 'enter' };
  const [skillsVisit, setSkillsVisit] = useState(0);

  const [catalog, setCatalog] = useState<CatalogItem[]>();
  const [catalogError, setCatalogError] = useState<string>();
  const [opened, setOpened] = useState<ProjectInfo[]>([]);
  const [backupDialog, setBackupDialog] = useState<BackupDialog>();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [closeFailure, setCloseFailure] = useState<{projectId: string; message: string}>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingCommand[]>([]);
  const [sessions, setSessions] = useState<Record<string, ProjectUiState>>({});
  const [location, setLocation] = useState<DesktopProjectValue>();
  const [choosingLocation, setChoosingLocation] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [sampleError, setSampleError] = useState('');
  const [confirmClose, setConfirmClose] = useState<{ report: FlushResult; tasks: string[]; resolve: (accepted: boolean) => void }>();
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; actions: MenuAction[] }>();
  const [activity, setActivity] = useState<Partial<Record<string, ProjectActivity>>>({});

  const beforeLeaveRef = useRef(new Map<string, FlushWorkbench>());
  const homeSkillEditor = useRef<SkillEditor>(null);
  const [creation,setCreation] = useState<NewSkill>();
  const homeSkillDraftRef = useRef<SkillDraft | null>(null);
  const [homeSkillDraft, setHomeSkillDraft] = useState<SkillDraft | null>(null);
  const updateHomeSkillDraft = useCallback((draft: SkillDraft | null) => {
    homeSkillDraftRef.current = draft;
    setHomeSkillDraft(draft);
  }, []);
  const openedRef = useRef(opened);
  const entriesReady = useRef(false);
  const activeRef = useRef(activeId);
  const switchRevision = useRef(0);
  const drag = useRef<{ id: string; pointer: number; x: number; y: number; moving: boolean } | null>(null);
  const cancelDrag = () => { drag.current = null; };
  const listRevision = useRef(0);
  const closing = useRef(false);
  const [closingTabs,setClosingTabs] = useState<string[]>([]);
  const locationRevision = useRef(0);
  const sessionsRef = useRef(sessions);
  const pendingRef = useRef(pending);
  const knownProjects = useRef(new Map<string, ProjectInfo>());
  const ready = state.status === 'ready';

  const updateActivity = useCallback(async (projectId: string) => {
    try {
      const result = await window.morpho.project({ type: 'activity', projectId });
      if (!openedRef.current.some(item => item.id === projectId)) return;
      const signal = result.ok ? result.value.activity : undefined;
      setActivity(previous => ({ ...previous,
        [projectId]: signal === 'idle' && (activeRef.current === projectId || !previous[projectId]) ? undefined : signal }));
    } catch { setActivity(previous => ({ ...previous, [projectId]: undefined })); }
  }, []);

  const updatePending = useCallback((update: (items: PendingCommand[]) => PendingCommand[]) => {
    pendingRef.current = update(pendingRef.current);
    setPending(pendingRef.current);
  }, []);

  const mergeFailedCommands = useCallback((commands: PendingCommand[]) => {
    updatePending(items => {
      const merged = new Map(items.map(item => [pendingKey(item), item]));
      for (const item of commands) {
        // Only the same attempt can turn an unbound undo/redo into a known failure.
        if (item.attemptId) merged.delete(item.projectId + ':' + item.attemptId);
        merged.set(pendingKey(item), item);
      }
      return [...merged.values()];
    });
  }, [updatePending]);

  useEffect(() => {
    const unsubscribe = window.morpho.onState(setState);
    window.morpho.getState().then(setState).catch((error: Error) => setHostError(error.message));
    return unsubscribe;
  }, []);

  useEffect(() => {
    let active = true;
    if (!ready) return;
    window.morpho.getRuntime()
      .then((info) => { if (active) { setRuntime(info); setHostError(''); } })
      .catch((error: Error) => { if (active) setHostError(error.message); });
    return () => { active = false; };
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    let active = true, modelRead = 0;
    const readModels = async () => {
      const revision = ++modelRead;
      try {
        const result = await window.morpho.model({ type: 'get' });
        if (active && revision === modelRead) setModelSettings(result.kind === 'settings' ? result.settings : null);
      } catch { if (active && revision === modelRead) setModelSettings(null); }
    };
    const unsubscribe = window.morpho.onSettingsNotice(notice => {
      if (notice === 'models') void readModels();
    });
    void readModels();
    return () => { active = false; unsubscribe(); };
  }, [ready]);

  const callProject = useCallback(async (request: ProjectRequest): Promise<ProjectValue | undefined> => {
    const result = await window.morpho.project(request);
    if (!result.ok) {
      if (request.type === 'command' && result.error.failedCommand) {
        mergeFailedCommands([{ projectId: request.projectId, command: result.error.failedCommand, message: result.error.message, attemptId: request.attemptId }]);
      } else if (request.type === 'close') {
        const {projectId} = request;
        const current = await window.morpho.project({ type: 'canvas', projectId });
        if (current.ok && current.value.failedCommands?.length) mergeFailedCommands(current.value.failedCommands);
        // A busy checkpoint leaves the project open for rescue without making its committed data unsaved.
        if (result.error.code === 'storage' && current.ok && !current.value.project?.saveError) {
          setCloseFailure({projectId, message: result.error.message});
          if (activeRef.current === projectId) return undefined;
        }
      }
      setMessage(request.type === 'command' && request.command.type !== 'batch'
        ? result.error.message : `${result.error.code}: ${result.error.message}`);
      return undefined;
    }
    return result.value;
  }, [mergeFailedCommands]);

  const updateOpened = useCallback((projects: ProjectInfo[], restoredOrder?: ProjectInfo[]) => {
    const previous = openedRef.current;
    const order = restoredOrder ? [...restoredOrder, ...previous.filter(item => !restoredOrder.some(project => project.id === item.id))] : previous;
    const next = order.flatMap(item => projects.filter(project => project.id === item.id));
    const added = projects.filter(project => !order.some(item => item.id === project.id));
    openedRef.current = [...next, ...added];
    for (const project of projects) knownProjects.current.set(project.id, project);
    setOpened(openedRef.current);
    for (const project of openedRef.current) if (!previous.some(item => item.id === project.id)) void updateActivity(project.id);
  }, [updateActivity]);

  const refreshList = useCallback(async () => {
    const revision = listRevision.current;
    const list = await callProject({ type: 'list' });
    if (list && revision === listRevision.current) {
      setCatalog(list.catalog);
      setCatalogError(list.catalogError);
      updateOpened(list.opened ?? []);
    }
    return list;
  }, [callProject, updateOpened]);

  useEffect(() => {
    ++listRevision.current;
    ++switchRevision.current;
    // Keep per-project in-memory drafts/pending commands so rescue data is preserved across disconnects/reopens.
    activeRef.current = null;
    setActiveId(null);
    openedRef.current = [];
    setOpened([]);
    setActivity({});
    setCloseFailure(undefined);
    if (ready) void refreshList().catch(err => setMessage(String(err)));
  }, [ready, refreshList]);

  const updateProjectSession = useCallback((projectId: string, updater: (prev: ProjectUiState) => ProjectUiState) => {
    if (!knownProjects.current.has(projectId)) return;
    sessionsRef.current = { ...sessionsRef.current, [projectId]: updater(sessionsRef.current[projectId] ?? defaultProjectUiState()) };
    setSessions(sessionsRef.current);
  }, []);

  const closeReport = useCallback((only?: string): FlushResult => {
    const report: FlushResult = { risks: [], discard: [] };
    if (!only && (isSkillDraftDirty(homeSkillDraftRef.current) || creation?.name || creation?.description)) report.risks.push(t('主页有未保存的 Skill 编辑'));
    const ids = only ? [only] : new Set([...Object.keys(sessionsRef.current), ...pendingRef.current.map(item => item.projectId)]);
    for (const id of ids) {
      const ui = sessionsRef.current[id];
      const edit = ui?.editing;
      const actions = pendingRef.current.filter(item => item.projectId === id);
      const unconfirmed = actions.filter(item => item.unconfirmed).length;
      const reasons: string[] = [];
      if (edit && (edit.title !== edit.originalTitle || edit.text !== edit.originalText)) reasons.push(t('主题卡编辑'));
      if (ui?.unsavedChat) reasons.push(t('聊天草稿'));
      if (ui?.unsavedMemory) reasons.push(t('项目记忆草稿'));
      if (ui?.unsavedView) reasons.push(t('画布视口'));
      if (ui?.settingsDraft?.name || ui?.settingsDraft?.details) reasons.push(t('项目设置'));
      if (isSkillDraftDirty(ui?.skillDraft) || ui?.settingsDraft?.creation?.name || ui?.settingsDraft?.creation?.description) reasons.push(t('Skill 编辑'));
      if (ui?.htmlDraft) reasons.push(t('交付稿文字'));
      if (ui?.imageDraft) reasons.push(t('图像编辑'));
      if (ui?.quickDraft?.edited || ui?.evolutionDraft?.edited) reasons.push(t('快速生图'));
      if (ui?.fillDraft?.edited) reasons.push(t('矩阵补图'));
      if (actions.length) {
        if (actions.length > unconfirmed) reasons.push(t('{0} 条失败命令', actions.length - unconfirmed));
        if (unconfirmed) reasons.push(t('{0} 条结果未确认的命令', unconfirmed));
        report.discard.push({ projectId: id, commands: actions.map(item => item.command) });
      }
      if (reasons.length) {
        const project = knownProjects.current.get(id);
        const localized = preferences.appearance.locale === 'en';
        report.risks.push(t('「{0}」{1}有未保存的{2}', project?.name ?? id,
          project ? localized ? ` (${project.path})` : `（${project.path}）` : '', reasons.join(localized ? ', ' : '、')));
      }
    }
    return report;
  }, [preferences.appearance.locale, t, creation]);

  const switchProject = useCallback(async (nextId: string | null) => {
    if (nextId && !openedRef.current.some(item => item.id === nextId)) return;
    // Clicking the current tab cancels an older switch still waiting for a flush.
    const revision = ++switchRevision.current;
    const previous = activeRef.current;
    if (nextId === previous) return;
    if (!previous && homeSkillEditor.current?.confirmLeave() === false) return;
    if (previous) await beforeLeaveRef.current.get(previous)?.();
    if (revision !== switchRevision.current) return;
    if (nextId && !openedRef.current.some(item => item.id === nextId)) return;
    activeRef.current = nextId;
    setActiveId(nextId);
    if (nextId) setActivity(previous => previous[nextId] === 'idle' ? { ...previous, [nextId]: undefined } : previous);
    else await refreshList().catch(error => setMessage(String(error)));
  }, [refreshList]);

  useEffect(() => window.morpho.onSettingsNotice(notice => {
    if (notice === 'skills') void switchProject(null).then(() => setSkillsVisit(value => value + 1))
      .catch(error => setMessage(String(error)));
    if (notice === 'sample') void refreshList().then(() => setSampleError('')).catch(error => setMessage(String(error)));
    if (notice === 'location') {
      const revision = ++locationRevision.current;
      void window.morpho.desktopProject({ type: 'location' }).then(result => {
        if (revision === locationRevision.current) setLocation(result);
      }).catch(error => setMessage(String(error)));
    }
  }), [refreshList, switchProject]);

  const forgetProject = useCallback((projectId: string) => {
    ++listRevision.current;
    knownProjects.current.delete(projectId);
    beforeLeaveRef.current.delete(projectId);
    const tabIndex = openedRef.current.findIndex(item => item.id === projectId);
    updateOpened(openedRef.current.filter(item => item.id !== projectId));
    updatePending(items => items.filter(item => item.projectId !== projectId));
    const next = { ...sessionsRef.current };
    delete next[projectId];
    sessionsRef.current = next;
    setSessions(next);
    if (activeRef.current === projectId) {
      ++switchRevision.current;
      activeRef.current = (openedRef.current[tabIndex] ?? openedRef.current[tabIndex - 1])?.id ?? null;
      setActiveId(activeRef.current);
    }
  }, [updateOpened, updatePending]);

  const runHomeRequest = useCallback(async (request: ProjectRequest): Promise<boolean> => {
    const opensProject = request.type === 'create' || request.type === 'open' || request.type === 'initialize' || request.type === 'relocate';
    const activation = opensProject ? ++switchRevision.current : undefined;
    setBusy(true);
    setMessage('');
    try {
      if (request.type==='close') setCloseFailure(undefined);
      const value = await callProject(request);
      if (!value) return false;
      if (value.exportPath) setMessage(t("已导出可抢救数据：{0}", (value.exportPath)));
      if (request.type === 'close') {
        forgetProject(request.projectId);
        await refreshList();
      } else {
        await refreshList();
        if (value.catalogError) setMessage(value.catalogError);
        if (value.project && activation === switchRevision.current) {
          await switchProject(value.project.id);
        }
      }
      return true;
    } catch (error) {
      setMessage(t("请求未确认，请重新查询项目状态：{0}", (String(error))));
      return false;
    } finally {
      setBusy(false);
    }
  }, [callProject, forgetProject, refreshList, switchProject, t]);

  const executeCommand = useCallback(async (projectId: string, command: WorkspaceCommand, retry = false): Promise<boolean> => {
    setBusy(true);
    setMessage('');
    const attemptId = crypto.randomUUID();
    const retryKey = retry ? pendingKey({ projectId, command }) : undefined;
    const withoutRetry = (items: PendingCommand[]) => retryKey ? items.filter(item => pendingKey(item) !== retryKey) : items;
    try {
      const value = await callProject({ type: 'command', projectId, command, attemptId, retry });
      if (!value) return false;
      if (retry) updatePending(withoutRetry);
      if (value.project) {
        setOpened(items => items.map(item => (item.id === projectId ? value.project! : item)));
      }
      return true;
    } catch (error) {
      const message = t("请求未确认，请重新查询项目状态：{0}", String(error));
      updatePending(items => {
        if (items.some(item => item.projectId === projectId && item.attemptId === attemptId)) return items;
        return [...withoutRetry(items), { projectId, command, message, attemptId, unconfirmed: retry ? 'retry' : 'initial' }];
      });
      return false;
    } finally {
      setBusy(false);
    }
  }, [callProject, updatePending, t]);

  const discardFailed = useCallback(async (item: PendingCommand) => {
    setBusy(true);
    setMessage('');
    const { projectId, command } = item;
    try {
      if (item.unconfirmed === 'initial') {
        updatePending(items => items.filter(current => current !== item));
        return;
      }
      // A timed-out retry may still have its original failure registered.
      const value = await callProject(item.unconfirmed ? { type: 'canvas', projectId } : { type: 'discardFailedCommand', projectId, command });
      if (!value) return;
      updatePending(items => items.filter(current => current !== item));
      if (value.failedCommands?.length) mergeFailedCommands(value.failedCommands);
      if (value.project) {
        setOpened(items => items.map(item => (item.id === projectId ? value.project! : item)));
      }
    } catch (error) {
      setMessage(t("请求未确认，请重新查询项目状态：{0}", String(error)));
    } finally {
      setBusy(false);
    }
  }, [callProject, mergeFailedCommands, updatePending, t]);

  const chooseDirectory = useCallback(async (action: (path: string) => Promise<void>) => {
    try {
      const path = await window.morpho.chooseDirectory();
      if (path) await action(path);
    } catch (error) {
      setMessage(String(error));
    }
  }, []);

  const rescueProject = useCallback(async (projectId: string) => {
    await chooseDirectory(async directory => {
      const ui = sessionsRef.current[projectId];
      const actions = pendingRef.current.filter(item => item.projectId === projectId);
      const unconfirmed = actions.filter(item => item.unconfirmed).map(item => item.command);
      const draft: Content = { version: 1, title: ui?.editing?.title ?? '', text: ui?.editing?.text ?? '' };
      await runHomeRequest({ type: 'rescue', projectId, directory, uncommitted: {
        commands: actions.filter(item => !item.unconfirmed).map(item => item.command),
        unconfirmedCommands: unconfirmed.length ? unconfirmed : undefined,
        viewState: ui?.unsavedView ?? undefined,
        draft,
        chatDraft: ui?.unsavedChat ?? undefined,
        memoryDraft: ui?.unsavedMemory ?? undefined
      } });
    });
  }, [chooseDirectory, runHomeRequest]);

  const closeTabs = useCallback(async (ids: string[]) => {
    if (closing.current) return false;
    closing.current = true;
    const targets = ids.filter(id => openedRef.current.some(item => item.id === id));
    setClosingTabs(targets);
    const tasks: string[] = [];
    try {
      for (const projectId of targets) {
        await beforeLeaveRef.current.get(projectId)?.('close');
        const activity = await callProject({ type:'activity', projectId });
        if (!activity) return false;
        tasks.push(...activity.taskRisks ?? []);
      }
      const reports = targets.map(id => closeReport(id));
      const risks = reports.flatMap(report => report.risks);
      const discard = reports.flatMap(report => report.discard);
      if (risks.length) {
        const report = { risks, discard };
        if (!await new Promise<boolean>(resolve => setConfirmClose({ report, tasks, resolve }))) return false;
      } else if (tasks.length && !window.confirm(tasks.join('\n') + t("\n继续关闭项目？"))) return false;
      for (const projectId of targets) {
        if (!await runHomeRequest({ type:'close', projectId, discard: discard.find(item => item.projectId === projectId)?.commands })) return false;
      }
      return true;
    } catch(error) { setMessage(String(error)); return false; }
    finally { closing.current = false; setClosingTabs([]); }
  }, [callProject, closeReport, runHomeRequest]);
  const closeProject = useCallback(async (id: string) => { await closeTabs([id]); }, [closeTabs]);

  const removeProject = useCallback(async (item: CatalogItem, trash: boolean) => {
    const removal = { type: 'remove', projectId: item.id, expectedPath: item.path, trash } as const;
    if (!await runHomeRequest({ ...removal, checkOnly: true }) || !await closeTabs([item.id])) return false;
    return runHomeRequest(removal);
  }, [runHomeRequest, closeTabs]);

  const handleGoHome = useCallback(() => switchProject(null), [switchProject]);

  const registerBeforeLeave = useCallback((projectId: string, flush: FlushWorkbench) => {
    const entries = beforeLeaveRef.current;
    entries.set(projectId, flush);
    return () => { if (entries.get(projectId) === flush) entries.delete(projectId); };
  }, []);

  useEffect(() => window.morpho.onFlush(async request => {
    if (request.type !== 'backup') document.getElementById('root')!.inert = true;
    const id = request.type === 'close' ? undefined : request.projectId;
    try {
      if (request.type === 'close') {
        const results = await Promise.allSettled([
          homeSkillEditor.current?.flush(), ...[...beforeLeaveRef.current.values()].map(flush => flush('close'))
        ]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        return { ...closeReport(), startupTabs: entriesReady.current ?
          { tabs: openedRef.current.map(project => project.id), activeId: activeRef.current } : undefined };
      }
      const flush = beforeLeaveRef.current.get(request.projectId);
      if (!flush && request.type === 'move') throw new Error('工作台尚未就绪。');
      const selection = await flush?.(request.type);
      return { ...closeReport(id), selection };
    } catch (error) {
      if (request.type === 'close') { setMessage(String(error)); throw error; }
      const report = closeReport(id);
      report.risks.push(String(error));
      return report;
    }
  }), [closeReport]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.morpho.onWorkbench(notice => {
      if (notice.type === 'release') document.getElementById('root')!.inert = false;
      if (notice.type === 'removed') forgetProject(notice.projectId);
      if (notice.type === 'catalog' && !timer && ready) {
        timer = setTimeout(() => {
          timer = undefined;
          void refreshList().catch(error => setMessage(String(error)));
        }, 200);
      }
      if (notice.type === 'activate') {
        const { project, selection } = notice;
        ++listRevision.current;
        knownProjects.current.set(project.id, project);
        if (selection) updateProjectSession(project.id, prev => ({ ...prev, initialSelection: selection }));
        if (!openedRef.current.some(item => item.id === project.id)) updateOpened([...openedRef.current, project]);
        void switchProject(project.id).catch(error => setMessage(String(error)));
      }
    });
    if (ready) void window.morpho.desktopProject({ type: 'ready' }).catch(error => setMessage(String(error)));
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [ready, forgetProject, refreshList, switchProject, updateOpened, updateProjectSession]);

  useEffect(() => {
    if (!ready) return;
    let disposed = false, entryQueue = Promise.resolve();
    entriesReady.current = false;
    const takeEntries = async () => {
      if (disposed) return;
      const { results, restored, activeId, warnings } = await window.morpho.takeProjectEntries();
      if (disposed) return;
      const errors = results.flatMap(result => result.ok ? [] : [result.error.message]);
      if (warnings.length) errors.unshift((document.documentElement.lang === 'en' ? 'Some projects could not be restored: ' : '部分项目未能恢复：') + warnings.join(' · '));
      if (errors.length) setMessage(errors.join('\n'));
      if (restored.length) {
        ++listRevision.current;
        updateOpened([...openedRef.current, ...restored.filter(project => !openedRef.current.some(other => other.id === project.id))], restored);
      }
      if (results.length || restored.length) await refreshList();
      if (!disposed && activeId) await switchProject(activeId);
      if (!disposed) entriesReady.current = true;
    };
    const take = () => { entryQueue = entryQueue.then(takeEntries).catch(error => { if (!disposed) setMessage(String(error)); }); };
    const unsubscribe = window.morpho.onProjectEntry(take);
    take();
    return () => { disposed = true; unsubscribe(); };
  }, [ready, refreshList, switchProject, updateOpened]);

  useEffect(() => {
    if (!ready) return;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    let homeTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshHome = () => {
      if (activeRef.current) return;
      clearTimeout(homeTimer);
      homeTimer = setTimeout(() => void refreshList().catch(error => setMessage(String(error))), 250);
    };
    const signal = (id: string) => {
      if (!openedRef.current.some(item => item.id === id)) { refreshHome(); return; }
      if (!timers.has(id)) timers.set(id, setTimeout(() => { timers.delete(id); void updateActivity(id); }, 100));
      refreshHome();
    };
    const stops = [window.morpho.onSession(event => {
      if (event.type === 'changed' || event.type === 'warning') signal(event.projectId);
    }), window.morpho.onImage(event => signal(event.projectId)), window.morpho.onMemoryChange(refreshHome)];
    return () => { for (const stop of stops) stop(); for (const timer of timers.values()) clearTimeout(timer); clearTimeout(homeTimer); };
  }, [ready, refreshList, updateActivity]);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    const revision = locationRevision.current;
    void window.morpho.desktopProject({ type: 'location' }).then(result => {
      if (!disposed && locationRevision.current === revision) setLocation(result);
    })
      .catch(error => { if (!disposed) setMessage(String(error)); });
    void window.morpho.desktopProject({ type: 'sample', automatic: true }).then(() => {
      if (!disposed) { setSampleError(''); void refreshList().catch(error => setMessage(String(error))); }
    })
      .catch(error => { if (!disposed) setSampleError('示例项目未能创建。' + String(error)); });
    return () => { disposed = true; };
  }, [ready, refreshList]);

  const chooseLocation = async () => {
    setChoosingLocation(true);
    try {
      const value = await window.morpho.desktopProject({ type: 'chooseLocation' });
      if (!value.cancelled) { locationRevision.current++; setLocation(value); setMessage(''); }
    } catch (error) { setMessage(String(error)); }
    finally { setChoosingLocation(false); }
  };
  const createSample = async () => {
    try {
      await window.morpho.desktopProject({ type: 'sample', automatic: false });
      setSampleError('');
      await refreshList();
    } catch (error) { setSampleError('示例项目未能创建。' + String(error)); }
  };
  const openSettings = useCallback(() => {
    void window.morpho.settingsWindow({ type: 'open', section: 'models' }).catch(error => setMessage(String(error)));
  }, []);
  const openCreate = () => { setMessage(''); setNewOpen(true); };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drag.current) {
        cancelDrag();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (document.getElementById('root')!.inert) { event.stopImmediatePropagation(); return; }
      const hasModal = Array.from(document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]'))
        .some(el => !el.closest('[inert]'));
      if (!event.defaultPrevented && matchesShortcut(event, 'settings', operations.shortcuts) && !hasModal) {
        event.preventDefault();
        void window.morpho.settingsWindow({ type: 'open' }).catch(error => setMessage(String(error)));
      }
    };
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [operations.shortcuts]);

  function moveProject(projectId: string, drop?: { x: number; y: number }) {
    if (busy || closing.current) return;
    setMessage('');
    setBusy(true);
    void window.morpho.desktopProject({ type: 'move', projectId, drop })
      .catch(error => setMessage(String(error))).finally(() => setBusy(false));
  }
  function showTabMenu(event: MouseEvent, item: ProjectInfo) {
    event.preventDefault();
    if (!ready || busy) return;
    const ids = openedRef.current.map(project => project.id), index = ids.indexOf(item.id);
    setTabMenu({ x: event.clientX, y: event.clientY, actions: [
      { label: t("移至新窗口"), run: () => moveProject(item.id) },
      { label: t("打开所在文件夹"), run: () => { void window.morpho.desktopProject({ type: 'folder', projectId: item.id }).catch(error => setMessage(String(error))); } },
      { label: t("关闭标签页"), run: () => { void closeTabs([item.id]); } },
      { label: t("关闭其他标签页"), disabled: ids.length < 2, run: () => { void closeTabs(ids.filter(id => id !== item.id)); } },
      { label: t("关闭右侧标签页"), disabled: index === ids.length - 1, run: () => { void closeTabs(ids.slice(index + 1)); } }
    ] });
  }
  function reorder(source: string, target: string) {
    const ids = openedRef.current;
    const from = ids.findIndex(item => item.id === source), to = ids.findIndex(item => item.id === target);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...ids];
    next.splice(to, 0, next.splice(from, 1)[0]);
    openedRef.current = next; setOpened(next);
  }

  const activeProject = opened.find(item => item.id === activeId);

  return (
    <div className="m-app-shell">
      <nav className="m-top-shell" aria-label={t("应用导航")}>
        <div className="m-shell-left">
          <button type="button" className={`m-tab${!activeProject ? ' is-active' : ''}`} onClick={() => void switchProject(null)}>
            {t("主页")}
          </button>
          {opened.map(item => (
            <div className={'m-project-tab' + (activeProject?.id === item.id ? ' is-active' : '')}
              key={item.id} data-testid="project-tab" data-project={item.id} onContextMenu={event => showTabMenu(event, item)}
              onPointerDown={event => {
                if (event.button !== 0 || !ready || busy || (event.target as Element).closest('.m-tab-close')) return;
                drag.current = { id: item.id, pointer: event.pointerId, x: event.clientX, y: event.clientY, moving: false };
              }}
              onPointerMove={event => {
                const start = drag.current;
                if (!start || start.pointer !== event.pointerId || start.moving || !(event.buttons & 1)) return;
                if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 5) return;
                start.moving = true;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}
              onPointerUp={event => {
                const start = drag.current;
                cancelDrag();
                if (!start?.moving || start.pointer !== event.pointerId || event.button !== 0) return;
                const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.m-project-tab');
                if (target?.dataset.project) reorder(start.id, target.dataset.project);
                else if (event.clientX < 0 || event.clientY < 0 || event.clientX >= innerWidth || event.clientY >= innerHeight) {
                  moveProject(start.id, { x: Math.round(event.screenX), y: Math.round(event.screenY) });
                }
              }}>
              <button type="button" className="m-tab" aria-current={activeId === item.id ? 'page' : undefined}
                onClick={() => void switchProject(item.id)}>{item.name}</button>
              {ready && activeId !== item.id && activity[item.id] && <small className="m-tab-activity">
                {activity[item.id] === 'running' ? t("运行中") : activity[item.id] === 'attention' ? t("待处理") : t("就绪")}
              </small>}
              <button className="m-tab-close" type="button" disabled={!ready || busy} aria-label={t("关闭标签：") + item.name}
                onClick={() => void closeProject(item.id)}>×</button>
            </div>
          ))}
          <button type="button" className="m-tab" aria-label={t("标签栏新建项目")} disabled={!ready || busy} onClick={openCreate}>+</button>
        </div>
        <div className="m-shell-right">
          <span className="m-status-pill" role="status" data-status={state.status}>{t(state.message)}</span>
          <button
            type="button"
            className="m-btn-sm"
            disabled={state.status === 'connecting' || state.status === 'stopping'}
            onClick={() => {
              setHostError('');
              window.morpho.reconnect().then(setState).catch((error: Error) => setHostError(error.message));
            }}
          >
            {t("重新连接")}
          </button>
          <button type="button" className="m-btn-sm" aria-expanded={diagOpen} onClick={() => setDiagOpen(v => !v)}>{t("系统")}</button>
          <button type="button" className="m-btn-sm" onClick={openSettings}>{t("模型设置")}</button>
        </div>
      </nav>

      {diagOpen && state.status === 'ready' && runtime && (
        <div className="m-diag-strip" data-testid="runtime-diagnostics">
          <dl>
            <dt>Electron</dt><dd>{runtime.electron}</dd>
            <dt>Node</dt><dd>{runtime.node}</dd>
            <dt>{t("后端进程")}</dt><dd>{runtime.pid}</dd>
          </dl>
        </div>
      )}

      {hostError && <p className="m-banner-alert" role="alert">{hostError}</p>}
      {message && <p className="m-banner-info" aria-live="polite" data-testid="project-message">{message}</p>}
      {confirmClose && <ProjectDialog title={t("关闭项目")} onCancel={() => { confirmClose.resolve(false); setConfirmClose(undefined); }}>
        <div data-testid="unsaved-close-confirm">
          {confirmClose.report.risks.map((risk,index) => <div key={index}>{risk}{t("。确认后将放弃这些内容。")}</div>)}
          {confirmClose.tasks.map((risk,index) => <div key={index}>{risk}</div>)}
          <div className="actions">
            <button type="button" className="m-btn-sm m-btn-primary" disabled={!ready || busy} onClick={() => {
              confirmClose.resolve(true);
              setConfirmClose(undefined);
            }}>{t("确认仍关闭")}</button>
            <button type="button" className="m-btn-sm" onClick={() => { confirmClose.resolve(false); setConfirmClose(undefined); }}>{t("取消关闭")}</button>
          </div>
        </div>
      </ProjectDialog>}

      <main className="m-shell-main">
        {opened.map(project => <div key={project.id} className="m-project-surface" data-active={project.id === activeId} inert={project.id !== activeId || closingTabs.includes(project.id)}>
          <ProjectWorkbench
            active={project.id === activeId && !newOpen && !confirmClose && !tabMenu}
            project={project}
            ready={ready}
            busy={busy}
            uiState={sessions[project.id] ?? defaultProjectUiState()}
            onUpdateUiState={updateProjectSession}
            unresolved={pending.filter(item => item.projectId === project.id)}
            onFailedCommands={mergeFailedCommands}
            closeFailure={closeFailure?.projectId === project.id ? closeFailure.message : undefined}
            dismissCloseFailure={() => setCloseFailure(undefined)}
            onExecuteCommand={executeCommand}
            onDiscardFailed={discardFailed}
            onRescue={rescueProject}
            onBackup={setBackupDialog}
            onRename={(name, expectedName) => runHomeRequest({ type: 'rename', projectId: project.id, name, expectedName })}
            onCloseProject={closeProject}
            onGoHome={handleGoHome}
            onMessage={setMessage}
            registerBeforeLeave={registerBeforeLeave}
            modelSettings={ready ? modelSettings : null}
            {...operations}
            onModelSettings={openSettings}
          />
        </div>)}
        <div className="m-project-surface" data-active={!activeProject} inert={!!activeProject}>
          <HomeView
            creation={creation} onCreation={setCreation}
            skillEditor={homeSkillEditor}
            skillDraft={homeSkillDraft}
            onSkillDraft={updateHomeSkillDraft}
            ready={ready}
            busy={busy}
            catalog={catalog}
            catalogError={catalogError}
            sampleError={sampleError}
            problem={message || t(preferences.error)}
            skillsVisit={skillsVisit}
            onRun={runHomeRequest}
            onBackup={setBackupDialog}
            onRemove={removeProject}
            onNew={openCreate}
            onSettings={editProfile => void window.morpho.settingsWindow({ type: 'open', section: 'general', editProfile }).catch(error => setMessage(String(error)))}
            onSample={createSample}
            onMessage={setMessage}
            onRefresh={async () => { await refreshList(); }}
            onChooseDirectory={chooseDirectory}
          />
        </div>
      </main>
      {backupDialog && <ProjectBackupDialog action={backupDialog} onClose={() => setBackupDialog(undefined)}
        onOpen={async project => {
          await refreshList();
          await switchProject(project.id);
        }} />}
      {tabMenu && <ProjectMenu menu={tabMenu} onClose={() => setTabMenu(undefined)} />}
      {newOpen && <ProjectNameDialog title={t("新建项目")} initial="" location={location} onChoose={chooseLocation} busy={busy || choosingLocation} error={message}
        onCancel={() => { if (!busy && !choosingLocation) setNewOpen(false); }} onSave={name => {
          if (location?.parent) void runHomeRequest({ type: 'create', parent: location.parent, name }).then(ok => { if (ok) setNewOpen(false); });
        }} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <AppPreferencesProvider>{location.hash === '#settings' ? <ModelSettings /> : <App />}</AppPreferencesProvider>
);
