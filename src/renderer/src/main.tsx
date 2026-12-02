import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConnectionState, FlushResult, RuntimeInfo } from '../../shared/contracts';
import type { ModelSettings as Settings } from '../../shared/model-config';
import { WorkspaceCommand, type CatalogItem, type Content, type FailedCommand, type ProjectInfo, type ProjectRequest, type ProjectValue } from '../../shared/projects';
import { HomeView } from './home';
import { ModelSettings } from './model-settings';
import { ProjectWorkbench, defaultProjectUiState, type ProjectUiState } from './workbench';
import './style.css';

function App() {
  const [state, setState] = useState<ConnectionState>({ status: 'connecting', message: '正在连接后端' });
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const [hostError, setHostError] = useState('');
  const [diagOpen, setDiagOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelSettings, setModelSettings] = useState<Settings | null>(null);

  const [catalog, setCatalog] = useState<CatalogItem[]>();
  const [catalogError, setCatalogError] = useState<string>();
  const [opened, setOpened] = useState<ProjectInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<FailedCommand[]>([]);
  const [extraFailures, setExtraFailures] = useState<Record<string, string>>({});
  const [sessions, setSessions] = useState<Record<string, ProjectUiState>>({});
  const [rawPath, setRawPath] = useState<string>();
  const [confirmClose, setConfirmClose] = useState<{ projectId: string; report: FlushResult }>();

  const beforeLeaveRef = useRef<{ projectId: string; flush: () => Promise<void> } | null>(null);
  const sessionsRef = useRef(sessions);
  const pendingRef = useRef(pending);
  const knownProjects = useRef(new Map<string, ProjectInfo>());
  const ready = state.status === 'ready';

  const updatePending = useCallback((update: (items: FailedCommand[]) => FailedCommand[]) => {
    pendingRef.current = update(pendingRef.current);
    setPending(pendingRef.current);
  }, []);

  const mergeFailedCommands = useCallback((commands: FailedCommand[]) => {
    updatePending(items => {
      const merged = new Map(items.map(item => [`${item.projectId}:${JSON.stringify(item.command)}`, item]));
      for (const item of commands) merged.set(`${item.projectId}:${JSON.stringify(item.command)}`, item);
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
    let active = true;
    if (ready) void window.morpho.model({ type: 'get' }).then(result => {
      if (active) setModelSettings(result.kind === 'settings' ? result.settings : null);
    }).catch(() => { if (active) setModelSettings(null); });
    return () => { active = false; };
  }, [ready]);

  const callProject = useCallback(async (request: ProjectRequest): Promise<ProjectValue | undefined> => {
    const result = await window.morpho.project(request);
    if (!result.ok) {
      setMessage(`${result.error.code}: ${result.error.message}`);
      if (result.error.code === 'storage' && 'projectId' in request) {
        if (request.type === 'command') {
          mergeFailedCommands([{ projectId: request.projectId, command: WorkspaceCommand.parse(request.command), message: result.error.message }]);
        } else {
          setExtraFailures(prev => ({ ...prev, [request.projectId]: result.error.message }));
        }
      }
      return undefined;
    }
    return result.value;
  }, [mergeFailedCommands]);

  const updateOpened = useCallback((projects: ProjectInfo[]) => {
    for (const project of projects) knownProjects.current.set(project.id, project);
    setOpened(projects);
  }, []);

  const refreshList = useCallback(async () => {
    const list = await callProject({ type: 'list' });
    if (list) {
      setCatalog(list.catalog);
      setCatalogError(list.catalogError);
      updateOpened(list.opened ?? []);
    }
    return list;
  }, [callProject, updateOpened]);

  useEffect(() => {
    // Keep per-project in-memory drafts/pending commands so rescue data is preserved across disconnects/reopens.
    setActiveId(null);
    setOpened([]);
    setConfirmClose(undefined);
    if (ready) void refreshList().catch(err => setMessage(String(err)));
  }, [ready, refreshList]);

  const updateProjectSession = useCallback((projectId: string, updater: (prev: ProjectUiState) => ProjectUiState) => {
    sessionsRef.current = { ...sessionsRef.current, [projectId]: updater(sessionsRef.current[projectId] ?? defaultProjectUiState()) };
    setSessions(sessionsRef.current);
  }, []);

  const closeReport = useCallback((only?: string): FlushResult => {
    const report: FlushResult = { risks: [], discard: [] };
    const ids = only ? [only] : new Set([...Object.keys(sessionsRef.current), ...pendingRef.current.map(item => item.projectId)]);
    for (const id of ids) {
      const ui = sessionsRef.current[id];
      const edit = ui?.editing;
      const commands = pendingRef.current.filter(item => item.projectId === id).map(item => item.command);
      const reasons: string[] = [];
      if (edit && (edit.title !== edit.originalTitle || edit.text !== edit.originalText)) reasons.push('主题卡编辑');
      if (ui?.unsavedChat) reasons.push('聊天草稿');
      if (ui?.unsavedMemory) reasons.push('项目记忆草稿');
      if (ui?.unsavedView) reasons.push('画布视口');
      if (commands.length) {
        reasons.push(`${commands.length} 条失败命令`);
        report.discard.push({ projectId: id, commands });
      }
      if (reasons.length) {
        const project = knownProjects.current.get(id);
        report.risks.push(`「${project?.name ?? id}」${project ? `（${project.path}）` : ''}有未保存的${reasons.join('、')}`);
      }
    }
    return report;
  }, []);

  const runHomeRequest = useCallback(async (request: ProjectRequest): Promise<boolean> => {
    setBusy(true);
    setMessage('');
    try {
      if (request.type==='close') {
        const activity=await window.morpho.session({type:'activity',projectId:request.projectId});
        if (activity.kind === 'sessionError') throw new Error(activity.message);
        if (activity.kind==='activity' && activity.count && !window.confirm('关闭项目将停止其中的活动会话。继续关闭？')) return false;
      }
      const value = await callProject(request);
      if (!value) {
        if (request.type === 'close') {
          const result = await window.morpho.project({ type: 'canvas', projectId: request.projectId });
          if (result.ok && result.value.failedCommands?.length) mergeFailedCommands(result.value.failedCommands);
        }
        return false;
      }
      if (value.exportPath) setMessage(`已导出可抢救数据：${value.exportPath}`);
      if (request.type === 'close') {
        const opened = value.opened ?? [];
        updateOpened(opened);
        updatePending(items => items.filter(item => item.projectId !== request.projectId));
        const next = { ...sessionsRef.current };
        delete next[request.projectId];
        sessionsRef.current = next;
        setSessions(next);
        setExtraFailures(prev => {
          const next = { ...prev };
          delete next[request.projectId];
          return next;
        });
        setActiveId(curr => (curr === request.projectId ? (opened[0]?.id ?? null) : curr));
        void refreshList().catch(err => setMessage(String(err)));
      } else {
        await refreshList();
        if (value.project && (request.type === 'create' || request.type === 'open' || request.type === 'initialize' || request.type === 'relocate')) {
          setActiveId(value.project.id);
        }
      }
      return true;
    } catch (error) {
      setMessage(`请求未确认，请重新查询项目状态：${String(error)}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [callProject, mergeFailedCommands, refreshList, updateOpened, updatePending]);

  const executeCommand = useCallback(async (projectId: string, command: WorkspaceCommand, retry = false): Promise<boolean> => {
    setBusy(true);
    setMessage('');
    try {
      const value = await callProject({ type: 'command', projectId, command, ...(retry ? { retry: true } : {}) });
      if (!value) return false;
      if (retry) {
        const serialized = JSON.stringify(command);
        updatePending(items => items.filter(item => item.projectId !== projectId || JSON.stringify(item.command) !== serialized));
      }
      if (value.project) {
        setOpened(items => items.map(item => (item.id === projectId ? value.project! : item)));
      }
      return true;
    } catch (error) {
      setMessage(`请求未确认，请重新查询项目状态：${String(error)}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [callProject, updatePending]);

  const discardFailed = useCallback(async (projectId: string, command: WorkspaceCommand) => {
    setBusy(true);
    try {
      const value = await callProject({ type: 'discardFailedCommand', projectId, command });
      if (!value) return;
      const serialized = JSON.stringify(command);
      updatePending(items => items.filter(item => item.projectId !== projectId || JSON.stringify(item.command) !== serialized));
      if (value.project) {
        setOpened(items => items.map(item => (item.id === projectId ? value.project! : item)));
      }
    } finally {
      setBusy(false);
    }
  }, [callProject, updatePending]);

  const chooseDirectory = useCallback(async (action: (path: string) => Promise<void>) => {
    try {
      const path = await window.morpho.chooseDirectory();
      if (path) await action(path);
    } catch (error) {
      setMessage(String(error));
    }
  }, []);

  const rescueProject = useCallback(async (projectId: string) => {
    const commands = pending.filter(item => item.projectId === projectId).map(item => item.command);
    await chooseDirectory(async directory => {
      const ui = sessionsRef.current[projectId];
      const draft: Content = { version: 1, title: ui?.editing?.title ?? '', text: ui?.editing?.text ?? '' };
      await runHomeRequest({ type: 'rescue', projectId, directory, uncommitted: {
        commands,
        draft,
        chatDraft: ui?.unsavedChat ?? undefined,
        memoryDraft: ui?.unsavedMemory ?? undefined
      } });
    });
  }, [pending, chooseDirectory, runHomeRequest]);

  const switchProject = useCallback(async (nextId: string | null) => {
    if (nextId === activeId) return;
    setConfirmClose(undefined);
    await beforeLeaveRef.current?.flush();
    setActiveId(nextId);
  }, [activeId]);

  const closeProject = useCallback(async (projectId: string) => {
    if (beforeLeaveRef.current?.projectId === projectId) await beforeLeaveRef.current.flush();
    const report = closeReport(projectId);
    if (report.risks.length) setConfirmClose({ projectId, report });
    else await runHomeRequest({ type: 'close', projectId });
  }, [closeReport, runHomeRequest]);

  const handleSaveFailure = useCallback((projectId: string, msg: string) => {
    setExtraFailures(prev => ({ ...prev, [projectId]: msg }));
  }, []);

  const handleGoHome = useCallback(() => switchProject(null), [switchProject]);

  const registerBeforeLeave = useCallback((projectId: string, flush: () => Promise<void>) => {
    const registration = { projectId, flush };
    beforeLeaveRef.current = registration;
    return () => { if (beforeLeaveRef.current === registration) beforeLeaveRef.current = null; };
  }, []);

  useEffect(() => window.morpho.onFlush(async () => {
    await beforeLeaveRef.current?.flush();
    return closeReport();
  }), [closeReport]);

  const activeProject = opened.find(item => item.id === activeId);

  return (
    <div className="m-app-shell">
      <nav className="m-top-shell" aria-label="应用导航">
        <div className="m-shell-left">
          <span className="m-brand">Morpho</span>
          <button type="button" className={`m-tab${!activeProject ? ' is-active' : ''}`} onClick={() => void switchProject(null)}>
            主页
          </button>
          {opened.map(item => (
            <button
              key={item.id}
              type="button"
              className={`m-tab${activeProject?.id === item.id ? ' is-active' : ''}`}
              onClick={() => void switchProject(item.id)}
            >
              {item.name}
            </button>
          ))}
        </div>
        <div className="m-shell-right">
          <span className="m-status-pill" role="status" data-status={state.status}>{state.message}</span>
          <button
            type="button"
            className="m-btn-sm"
            disabled={state.status === 'connecting' || state.status === 'stopping'}
            onClick={() => {
              setHostError('');
              window.morpho.reconnect().then(setState).catch((error: Error) => setHostError(error.message));
            }}
          >
            重新连接
          </button>
          <button type="button" className="m-btn-sm" aria-expanded={diagOpen} onClick={() => setDiagOpen(v => !v)}>系统</button>
          <button type="button" className="m-btn-sm" onClick={() => setSettingsOpen(true)}>模型设置</button>
        </div>
      </nav>

      {diagOpen && state.status === 'ready' && runtime && (
        <div className="m-diag-strip" data-testid="runtime-diagnostics">
          <dl>
            <dt>Electron</dt><dd>{runtime.electron}</dd>
            <dt>Node</dt><dd>{runtime.node}</dd>
            <dt>后端进程</dt><dd>{runtime.pid}</dd>
          </dl>
        </div>
      )}

      {hostError && <p className="m-banner-alert" role="alert">{hostError}</p>}
      {message && <p className="m-banner-info" aria-live="polite" data-testid="project-message">{message}</p>}
      {confirmClose && (
        <div className="m-close-confirm" role="alert" data-testid="unsaved-close-confirm">
          <span>{confirmClose.report.risks[0]}。确认后将放弃这些内容。</span>
          <div className="actions">
            <button type="button" className="m-btn-sm m-btn-primary" disabled={!ready || busy} onClick={() => {
              setConfirmClose(undefined);
              void runHomeRequest({ type: 'close', projectId: confirmClose.projectId, discard: confirmClose.report.discard[0]?.commands });
            }}>确认仍关闭</button>
            <button type="button" className="m-btn-sm" onClick={() => setConfirmClose(undefined)}>取消关闭</button>
          </div>
        </div>
      )}

      <main className="m-shell-main">
        {activeProject ? (
          <ProjectWorkbench
            key={activeProject.id}
            project={activeProject}
            ready={ready}
            busy={busy}
            uiState={sessions[activeProject.id] ?? defaultProjectUiState()}
            onUpdateUiState={updateProjectSession}
            unresolved={pending.filter(item => item.projectId === activeProject.id)}
            onFailedCommands={mergeFailedCommands}
            extraFailure={extraFailures[activeProject.id]}
            onExecuteCommand={executeCommand}
            onDiscardFailed={discardFailed}
            onRescue={rescueProject}
            onSaveFailure={handleSaveFailure}
            onCloseProject={closeProject}
            onGoHome={handleGoHome}
            onMessage={setMessage}
            registerBeforeLeave={registerBeforeLeave}
            modelSettings={ready ? modelSettings : null}
            onModelSettings={() => setSettingsOpen(true)}
          />
        ) : (
          <HomeView
            ready={ready}
            busy={busy}
            catalog={catalog}
            catalogError={catalogError}
            opened={opened}
            rawPath={rawPath}
            onRawPath={setRawPath}
            onRun={async req => { if (req.type === 'close') await closeProject(req.projectId); else await runHomeRequest(req); }}
            onOpenActive={id => void switchProject(id)}
            onRefresh={async () => { await refreshList(); }}
            onChooseDirectory={chooseDirectory}
          />
        )}
      </main>
      {settingsOpen && <ModelSettings value={modelSettings} ready={ready} onUpdate={setModelSettings} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
