import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatDraft, SessionRequest, SessionResult, SessionView } from '../../shared/sessions';

const empty: ChatDraft = { text: '', refs: [] };
type Items = Extract<SessionResult, { kind: 'sessions' }>['items'];
type LocalDraft = { sessionId: string; draft: ChatDraft };
export type MemoryReceipt = { version: number; summary: string; undoToken?: string };

export function useChat(projectId: string, recovered: LocalDraft | null, remember: (local: LocalDraft | null) => void) {
  const [items, setItems] = useState<Items>([]),
    [view, setView] = useState<SessionView | null>(null);
  const [draft, setDraft] = useState<ChatDraft>(recovered?.draft ?? empty),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [memoryReceipt, setMemoryReceipt] = useState<MemoryReceipt | null>(null);
  const selected = useRef(''),
    dirty = useRef<LocalDraft | null>(recovered);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    seq = useRef(0),
    locked = useRef(false);
  const saving = useRef<{ local: LocalDraft; work: Promise<void> } | null>(null);
  const call = useCallback(async (request: SessionRequest) => {
    const result = await window.morpho.session(request);
    if (result.kind === 'sessionError') throw new Error(result.message);
    return result;
  }, []);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    const local = dirty.current;
    if (!local) return;
    if (saving.current?.local === local) return saving.current.work;
    const work = call({ type: 'draft', projectId, sessionId: local.sessionId, draft: local.draft }).then(result => {
      if (result.kind !== 'saved') throw new Error('未能确认会话草稿已保存。');
      if (dirty.current === local) {
        dirty.current = null;
        remember(null);
      }
    }).catch(e => {
      setError(String(e));
      throw e;
    }).finally(() => { if (saving.current?.local === local) saving.current = null; });
    saving.current = { local, work };
    return work;
  }, [projectId, call, remember]);
  const change = (next: ChatDraft) => {
    if (!selected.current || locked.current) return;
    setDraft(next);
    dirty.current = { sessionId: selected.current, draft: next };
    remember(dirty.current);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush().catch(() => undefined), 250);
  };
  const refresh = useCallback(
    async (id: string, loadDraft = false) => {
      const generation = ++seq.current;
      const r = await call({ type: 'get', projectId, sessionId: id });
      if (selected.current !== id || r.kind !== 'session' || generation !== seq.current) return;
      setView((prev) =>
        prev?.live && r.view.live && prev.live.runId === r.view.live.runId && prev.live.version > r.view.live.version
          ? { ...r.view, live: prev.live }
          : r.view
      );
      setItems((prev) => prev.map((item) => (item.id === id ? { id, name: r.view.session.name } : item)));
      if (loadDraft) {
        const next = dirty.current?.sessionId === id ? dirty.current.draft : r.view.session.draft;
        setDraft(next);
      }
    },
    [call, projectId]
  );
  useEffect(() => {
    let active = true;
    void call({ type: 'list', projectId })
      .then(async (r) => {
        if (!active || r.kind !== 'sessions') return;
        selected.current = r.selected;
        setItems(r.items);
        await refresh(r.selected, true);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    const unsubscribe = window.morpho.onSession((e) => {
      if (e.projectId !== projectId) return;
      if (e.type === 'warning') {
        setView((v) => (v ? { ...v, saveError: e.value || null } : v));
        return;
      }
      if (e.type === 'memory') {
        setMemoryReceipt({ version: e.versionNumber, summary: e.value, undoToken: e.undoToken });
        if (e.sessionId === selected.current) void refresh(e.sessionId).catch(() => undefined);
        return;
      }
      if (e.sessionId !== selected.current) return;
      if (e.type === 'changed') void refresh(e.sessionId).catch((err) => setError(String(err)));
      else if (e.type === 'reading') {
        setView((prev) =>
          prev?.live?.runId === e.runId && prev.live.version < e.version
            ? {
                ...prev,
                live: {
                  ...prev.live,
                  version: e.version,
                  readingObjectIds: e.objectIds.length ? e.objectIds : undefined,
                  readingLabel: e.value || undefined
                }
              }
            : prev
        );
      } else
        setView((prev) =>
          prev?.live?.runId === e.runId && prev.live.version < e.version
            ? {
                ...prev,
                live: {
                  ...prev.live,
                  version: e.version,
                  [e.type]: e.type === 'tool' ? e.value : prev.live[e.type as 'text' | 'reasoning'] + (e.value ?? '')
                }
              }
            : prev
        );
    });
    return () => {
      active = false;
      selected.current = '';
      unsubscribe();
      clearTimeout(timer.current);
    };
  }, [projectId, call, refresh]);
  const action = async (request: SessionRequest) => {
    if (request.type === 'stop') {
      try {
        await call(request);
        if (selected.current === request.sessionId) await refresh(request.sessionId);
      } catch (e) {
        setError(String(e));
      }
      return;
    }
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      if (request.type !== 'retrySave') await flush();
      const result = await call(request);
      if (request.type === 'create' && result.kind === 'sessions') {
        selected.current = result.selected;
        setItems(result.items);
        await refresh(result.selected, true);
      } else if (request.type === 'select' && result.kind === 'session') {
        selected.current = request.sessionId;
        await refresh(request.sessionId, true);
      } else {
        if (result.kind === 'accepted' || request.type === 'steer') {
          setDraft(empty);
          remember(null);
        }
        await refresh(selected.current);
      }
    } catch (e) {
      setError(String(e));
      if (selected.current) await refresh(selected.current).catch(() => undefined);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return {
    items,
    view,
    draft,
    busy,
    error,
    memoryReceipt,
    setMemoryReceipt,
    change,
    flush,
    action,
    projectId
  };
}
export type Chat = ReturnType<typeof useChat>;
