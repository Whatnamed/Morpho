import { useCallback, useEffect, useRef, useState } from 'react';
import type { SkillCatalog } from '../../shared/skills';

export function useSkillCatalog(projectId: string | undefined, ready: boolean) {
  const [state, setState] = useState<{ projectId?: string; catalog: SkillCatalog | null; error: string }>({ catalog: null, error: '' });
  const sequence = useRef(0);
  const adopt = useCallback((catalog: SkillCatalog) => {
    sequence.current++;
    setState({ projectId, catalog, error: '' });
  }, [projectId]);
  const reload = useCallback(async (type: 'list' | 'refresh' = 'list') => {
    if (!ready) return;
    const request = ++sequence.current;
    try {
      const result = await window.morpho.skills({ type, projectId });
      if (request !== sequence.current) return;
      if (result.ok) setState({ projectId, catalog: result.value, error: '' });
      else setState(previous => ({ projectId, catalog: previous.projectId === projectId ? previous.catalog : null, error: result.error.message }));
    } catch (error) {
      if (request === sequence.current) setState(previous => ({ projectId, catalog: previous.projectId === projectId ? previous.catalog : null, error: String(error) }));
    }
  }, [projectId, ready]);

  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.morpho.onSkillChange(event => {
      if (event.projectId && event.projectId !== projectId) return;
      clearTimeout(timer);
      timer = setTimeout(() => void reload(), 40);
    });
    void reload();
    return () => { sequence.current++; clearTimeout(timer); unsubscribe(); };
  }, [projectId, ready, reload]);

  return { catalog: ready && state.projectId === projectId ? state.catalog : null,
    error: ready && state.projectId === projectId ? state.error : '', reload, adopt };
}
