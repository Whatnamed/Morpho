import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ChatPosition, SessionView } from '../../shared/sessions';

type Scroll = NonNullable<ChatPosition['scroll']>;
export type ChatEntry = SessionView['entries'][number];

export function matchesEntry(entry: ChatEntry, query: string) {
  return !!query && [entry.text, entry.reasoning, ...(entry.calls ?? []), entry.readingRange,
    entry.skillUsed?.name, ...(entry.sources ?? []).map(source => source.title)]
    .some(text => text?.toLocaleLowerCase().includes(query));
}

export function useChatHistory({ session, open, revision, savePosition, onError }: {
  session: SessionView['session'] | undefined;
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
  const previous = useRef<{ id: string; revision: unknown }>(null);
  const id = session?.id;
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
      .find(entry => entry.getClientRects().length && entry.getBoundingClientRect().bottom > top);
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
    function restore() {
      const position = positions.current.get(id!) ?? session?.position?.scroll;
      if (!position || position.bottom) node!.scrollTop = node!.scrollHeight;
      else {
        const row = position.seq ? node!.querySelector<HTMLElement>(`[data-entry-seq="${position.seq}"]`) : null;
        node!.scrollTop = row?.getClientRects().length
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
  }, [id, open, revision, session?.position?.scroll]);
  return { history, onScroll, bottom, unread, flush, goBottom: () => {
    if (history.current) history.current.scrollTop = history.current.scrollHeight;
    onScroll();
  } };
}
