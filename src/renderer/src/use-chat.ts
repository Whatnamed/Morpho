import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatDraft, ChatPosition, SessionRequest, SessionResult, SessionView } from '../../shared/sessions';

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
  const draftRef = useRef(recovered?.draft ?? empty);
  const selected = useRef(''),
    dirty = useRef<LocalDraft | null>(recovered);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined),
    seq = useRef(0),
    listSeq = useRef(0),
    locked = useRef(false);
  const saving = useRef<{ local: LocalDraft; work: Promise<void> } | null>(null);
  const call = useCallback(async (request: SessionRequest) => {
    const result = await window.morpho.session(request);
    if (result.kind === 'sessionError') throw new Error(result.message);
    return result;
  }, []);
  const flush = useCallback(async function flushDraft(): Promise<void> {
    clearTimeout(timer.current);
    if (saving.current) {
      await saving.current.work;
      if (dirty.current) return flushDraft();
      return;
    }
    const local = dirty.current;
    if (!local) return;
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
  const change = (update: ChatDraft | ((current: ChatDraft) => ChatDraft), sessionId = selected.current) => {
    if (!sessionId || selected.current !== sessionId || locked.current) return false;
    const next = typeof update === 'function' ? update(draftRef.current) : update;
    if (next === draftRef.current) return false;
    draftRef.current = next;
    setDraft(next);
    dirty.current = { sessionId, draft: next };
    remember(dirty.current);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush().catch(() => undefined), 250);
    return true;
  };
  const updateItems = useCallback(async () => {
    const generation = ++listSeq.current;
    const r = await call({ type: 'list', projectId });
    if (r.kind === 'sessions' && generation === listSeq.current) setItems(r.items);
    return r;
  }, [call, projectId]);
  const savePosition = useCallback(async (sessionId: string, position: ChatPosition) => {
    await call({ type: 'position', projectId, sessionId, position });
  }, [projectId, call]);
  const refresh = useCallback(
    async (id: string) => {
      const generation = ++seq.current;
      const r = await call({ type: 'get', projectId, sessionId: id });
      if (selected.current !== id || r.kind !== 'session' || generation !== seq.current) return;
      setView((prev) =>
        prev?.live && r.view.live && prev.live.runId === r.view.live.runId && prev.live.version > r.view.live.version
          ? { ...r.view, live: prev.live }
          : r.view
      );
    },
    [call, projectId]
  );
  useEffect(() => {
    let active = true;
    void updateItems().then(async r => {
      if (!active || r.kind !== 'sessions') return;
      const recoveredId = dirty.current?.sessionId;
      const id = recoveredId && r.items.some(item => item.id === recoveredId) ? recoveredId : r.selected;
      const result = await call({ type: id === r.selected ? 'get' : 'select', projectId, sessionId: id });
      if (!active || result.kind !== 'session') return;
      selected.current = id;
      draftRef.current = dirty.current?.sessionId === id ? dirty.current.draft : result.view.session.draft;
      setDraft(draftRef.current);
      setView(result.view);
      await refresh(id);
    }).catch(e => { if (active) setError(String(e)); });
    const offImage = window.morpho.onImage(e => {
      if (e.projectId === projectId) void updateItems().catch(() => undefined);
    });
    const unsubscribe = window.morpho.onSession((e) => {
      if (e.projectId !== projectId) return;
      if (e.type === 'changed' || e.type === 'warning') void updateItems().catch(() => undefined);
      if (e.type === 'warning') {
        if (e.sessionId !== selected.current) return;
        setView((v) => (v ? { ...v, saveError: e.value || null } : v));
        return;
      }
      if (e.type === 'memory') {
        if (e.sessionId !== selected.current) return;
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
      offImage();
      clearTimeout(timer.current);
    };
  }, [projectId, call, refresh, updateItems]);
  const switchView = (next: SessionView) => {
    ++seq.current;
    selected.current = next.session.id;
    draftRef.current = next.session.draft;
    setDraft(draftRef.current);
    setMemoryReceipt(null);
    setView(next);
  };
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
      if (result.kind === 'sessions') {
        ++listSeq.current;
        setItems(result.items);
      }
      if (result.kind === 'sessions' && result.selected !== selected.current) {
        const next = await call({ type: 'get', projectId, sessionId: result.selected });
        if (next.kind === 'session') switchView(next.view);
      } else if (request.type === 'select' && result.kind === 'session') {
        switchView(result.view);
      } else if (request.type === 'send' || request.type === 'steer') {
        draftRef.current = empty;
        setDraft(empty);
        remember(null);
      }
      if (selected.current) await refresh(selected.current);
      void updateItems().catch(() => undefined);
      return true;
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
    currentSession: () => selected.current,
    savePosition,
    flush,
    action,
    projectId
  };
}
export type Chat = ReturnType<typeof useChat>;
