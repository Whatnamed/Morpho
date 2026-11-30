import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ConnectionState, RuntimeInfo } from '../../shared/contracts';
import './style.css';
import { Projects } from './projects';

function App() {
  const [state, setState] = useState<ConnectionState>({ status: 'connecting', message: '正在连接后端' });
  const [runtime, setRuntime] = useState<RuntimeInfo>();
  const [error, setError] = useState('');
  useEffect(() => {
    const unsubscribe = window.morpho.onState(setState);
    window.morpho.getState().then(setState).catch((error: Error) => setError(error.message));
    return unsubscribe;
  }, []);
  useEffect(() => {
    let active = true;
    if (state.status !== 'ready') return;
    window.morpho.getRuntime().then((info) => { if (active) { setRuntime(info); setError(''); } })
      .catch((error: Error) => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [state]);
  return <main>
    <h1>Morpho</h1>
    <p role="status" data-status={state.status}>{state.message}</p>
    {state.status === 'ready' && runtime && <dl>
      <dt>Electron</dt><dd>{runtime.electron}</dd>
      <dt>Node</dt><dd>{runtime.node}</dd>
      <dt>后端进程</dt><dd>{runtime.pid}</dd>
    </dl>}
    {error && <p role="alert">{error}</p>}
    <button disabled={state.status === 'connecting' || state.status === 'stopping'} onClick={() => {
      setError('');
      window.morpho.reconnect().then(setState).catch((error: Error) => setError(error.message));
    }}>重新连接</button>
    <Projects ready={state.status === 'ready'} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<App />);
