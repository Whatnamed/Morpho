import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConnectionState, RuntimeInfo } from '../../shared/contracts';
import type { ModelSettings as Settings } from '../../shared/model-config';
import type { CatalogItem, Content, ProjectInfo, ProjectRequest, ProjectValue, WorkspaceCommand } from '../../shared/projects';
import { HomeView } from './home';
import { ModelSettings } from './model-settings';
import { ProjectWorkbench, defaultProjectUiState, type FailedCommand, type ProjectUiState } from './workbench';
import './style.css';

function App() {
  const [state, setState] = useState<ConnectionState>({ status: 'connecting', message: '正在连接后端' });
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const [hostError, setHostError] = useState('');
  const [diagOpen, setDiagOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modelSettings, setModelSettings] = useState<Settings | null>(null);

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [opened, setOpened] = useState<ProjectInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<FailedCommand[]>([]);
  const [extraFailures, setExtraFailures] = useState<Record<string, string>>({});
  const [sessions, setSessions] = useState<Record<string, ProjectUiState>>({});
  const [rawPath, setRawPath] = useState<string>();

  const beforeLeaveRef = useRef<(() => Promise<void>) | null>(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const ready = state.status === 'ready';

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
          const serialized = JSON.stringify(request.command);
          setPending(items => [
            ...items.filter(item => item.projectId !== request.projectId || JSON.stringify(item.command) !== serialized),
            { projectId: request.projectId, command: request.command, message: result.error.message }
          ]);
        } else {
          setExtraFailures(prev => ({ ...prev, [request.projectId]: result.error.message }));
        }
      }
      return undefined;
    }
    return result.value;
  }, []);

  const refreshList = useCallback(async () => {
    const list = await callProject({ type: 'list' });
    if (list) {
      setCatalog(list.catalog ?? []);
      setOpened(list.opened ?? []);
    }
    return list;
  }, [callProject]);

  useEffect(() => {
    // Keep per-project in-memory drafts/pending commands so rescue data is preserved across disconnects/reopens.
    setActiveId(null);
    setOpened([]);
    if (ready) void refreshList().catch(err => setMessage(String(err)));
  }, [ready, refreshList]);

  const updateProjectSession = useCallback((projectId: string, updater: (prev: ProjectUiState) => ProjectUiState) => {
    setSessions(prev => ({ ...prev, [projectId]: updater(prev[projectId] ?? defaultProjectUiState()) }));
  }, []);

  const runHomeRequest = useCallback(async (request: ProjectRequest): Promise<boolean> => {
    setBusy(true);
    setMessage('');
    try {
      if (request.type==='close') {
        const activity=await window.morpho.session({type:'activity',projectId:request.projectId});
        if (activity.kind==='activity' && activity.count && !window.confirm('关闭项目将停止其中的活动会话。继续关闭？')) return false;
      }
      const value = await callProject(request);
      if (!value) return false;
      if (value.exportPath) setMessage(`已导出可抢救数据：${value.exportPath}`);
      const list = await refreshList();
      if (request.type === 'close') {
        const stillOpen = list?.opened?.some(p => p.id === request.projectId) ?? false;
        if (!stillOpen) {
          setPending(items => items.filter(item => item.projectId !== request.projectId));
          setSessions(prev => {
            const next = { ...prev };
            delete next[request.projectId];
            return next;
          });
          setExtraFailures(prev => {
            const next = { ...prev };
            delete next[request.projectId];
            return next;
          });
          setActiveId(curr => (curr === request.projectId ? (list?.opened?.[0]?.id ?? null) : curr));
        }
      } else if (value.project && (request.type === 'create' || request.type === 'open' || request.type === 'initialize' || request.type === 'relocate')) {
        setActiveId(value.project.id);
      }
      return true;
    } catch (error) {
      setMessage(`请求未确认，请重新查询项目状态：${String(error)}`);
      return false;
    } finally {
      setBusy(false);
    }
  }, [callProject, refreshList]);

  const executeCommand = useCallback(async (projectId: string, command: WorkspaceCommand, retry = false): Promise<boolean> => {
    setBusy(true);
    setMessage('');
    try {
      const value = await callProject({ type: 'command', projectId, command, ...(retry ? { retry: true } : {}) });
      if (!value) return false;
      if (retry) {
        const serialized = JSON.stringify(command);
        setPending(items => items.filter(item => item.projectId !== projectId || JSON.stringify(item.command) !== serialized));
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
  }, [callProject]);

  const discardFailed = useCallback(async (projectId: string, command: WorkspaceCommand) => {
    setBusy(true);
    try {
      const value = await callProject({ type: 'discardFailedCommand', projectId, command });
      if (!value) return;
      const serialized = JSON.stringify(command);
      setPending(items => items.filter(item => item.projectId !== projectId || JSON.stringify(item.command) !== serialized));
      if (value.project) {
        setOpened(items => items.map(item => (item.id === projectId ? value.project! : item)));
      }
    } finally {
      setBusy(false);
    }
  }, [callProject]);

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
    if (activeId && beforeLeaveRef.current) await beforeLeaveRef.current();
    setActiveId(nextId);
  }, [activeId]);

  const closeProject = useCallback(async (projectId: string): Promise<boolean> => {
    return runHomeRequest({ type: 'close', projectId });
  }, [runHomeRequest]);

  const handleSaveFailure = useCallback((projectId: string, msg: string) => {
    setExtraFailures(prev => ({ ...prev, [projectId]: msg }));
  }, []);

  const handleGoHome = useCallback(() => switchProject(null), [switchProject]);

  const registerBeforeLeave = useCallback((fn: () => Promise<void>) => {
    beforeLeaveRef.current = fn;
  }, []);

  useEffect(()=>window.morpho.onFlush(async()=>{ if (activeId) await beforeLeaveRef.current?.(); }),[activeId]);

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
            opened={opened}
            rawPath={rawPath}
            onRawPath={setRawPath}
            onRun={async req => { await runHomeRequest(req); }}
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
