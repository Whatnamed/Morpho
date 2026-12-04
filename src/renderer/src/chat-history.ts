import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ChatPosition, SessionView } from '../../shared/sessions';

type Scroll = NonNullable<ChatPosition['scroll']>;
export type ChatEntry = SessionView['entries'][number];
const historyPageSize = 24;

const visibleEntry = (entry: HTMLElement) => entry.getClientRects().length && !entry.closest('details:not([open])');

export function matchesEntry(entry: ChatEntry, query: string) {
  return !!query && [entry.text, entry.reasoning, ...(entry.calls ?? []), entry.readingRange,
    entry.skillUsed?.name, ...(entry.sources ?? []).map(source => source.title)]
    .some(text => text?.toLocaleLowerCase().includes(query));
}

export function useChatHistory({ view, open, revision, savePosition, onError }: {
  view: SessionView | null;
  open: boolean;
  revision: unknown;
  savePosition: (id: string, position: ChatPosition) => Promise<void>;
  onError: (message: string) => void;
}) {
  const history = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, Scroll>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [bottom, setBottom] = useState(true);
  const [unread, setUnread] = useState(false);
  const [loaded, setLoaded] = useState<{ id: string; count: number }>();
  const previous = useRef<{ id: string; revision: unknown }>(null);
  const session = view?.session;
  const id = session?.id;
  const position = id ? positions.current.get(id) ?? session?.position?.scroll : undefined;
  const anchor = position && !position.bottom ? view?.entries.find(entry => entry.seq === position.seq) : undefined;
  const anchorIndex = anchor && view ? view.runs.findIndex(run => run.id === anchor.runId) : -1;
  const runCount = view?.runs.length ?? 0;
  const requested = loaded && loaded.id === id ? loaded.count : historyPageSize;
  const limit = Math.max(requested, anchorIndex < 0 ? 0 : runCount - anchorIndex);
  const firstRun = Math.max(0, runCount - limit);
  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    const position = id && positions.current.get(id);
    if (id && position) await savePosition(id, { scroll: position });
  }, [id, savePosition]);

  const onScroll = () => {
    const node = history.current;
    if (!open || !node || !id) return;
    const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
    const top = node.getBoundingClientRect().top;
    const row = [...node.querySelectorAll<HTMLElement>('[data-entry-seq]')]
      .find(entry => visibleEntry(entry) && entry.getBoundingClientRect().bottom > top);
    positions.current.set(id, { bottom: atEnd, top: node.scrollTop,
      ...(row && { seq: Number(row.dataset.entrySeq), offset: row.getBoundingClientRect().top - top }) });
    setBottom(atEnd);
    if (atEnd) setUnread(false);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush().catch(e => onError(String(e))), 400);
  };
  useLayoutEffect(() => {
    const node = history.current;
    if (!open || !node || !id) return;
    // Keep the restored range loaded while the user scrolls within it.
    if (loaded?.id !== id || loaded.count !== limit) setLoaded({ id, count: limit });
    function restore() {
      const position = positions.current.get(id!) ?? session?.position?.scroll;
      if (!position || position.bottom) node!.scrollTop = node!.scrollHeight;
      else {
        const selector = `[data-entry-seq="${position.seq}"]`;
        const rows = [...node!.querySelectorAll<HTMLElement>(selector)];
        const row = rows.find(visibleEntry) ?? rows[0];
        if (previous.current?.id !== id && row && !visibleEntry(row)) {
          const details = row.closest('details');
          if (details) details.open = true;
        }
        node!.scrollTop = row && visibleEntry(row)
          ? node!.scrollTop + row.getBoundingClientRect().top - node!.getBoundingClientRect().top - (position.offset ?? 0)
          : position.top;
      }
      setBottom(!position || position.bottom);
      if (!position || position.bottom || previous.current?.id !== id) setUnread(false);
      else if (previous.current?.revision !== revision) setUnread(true);
      previous.current = { id: id!, revision };
    }
    restore();
    const observer = new ResizeObserver(restore);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [id, open, revision, session?.position?.scroll, firstRun, loaded, limit]);
  return { history, onScroll, bottom, unread, flush, firstRun,
    loadOlder: () => { if (id) setLoaded({ id, count: limit + historyPageSize }); }, goBottom: () => {
    if (history.current) history.current.scrollTop = history.current.scrollHeight;
    onScroll();
  } };
}
