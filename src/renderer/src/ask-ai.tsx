import { acceptsRefs } from './ai-drag';
import { imagePurposes } from '../../shared/images';
import { useText } from "./text";
import { scopeLabel, scopeUsesVision } from '../../shared/documents';
import type { ExportItems } from './delivery-export';
import type { Source } from '../../shared/assets';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type Ref } from 'react';
import { autoCompactRatio, inputBudget, type ModelSettings } from '../../shared/model-config';
import type { MemoryState, MemoryRevisionInfo } from '../../shared/memory';
import type { SkillCatalog } from '../../shared/skills';
import type { Chat } from './use-chat';
import { ImageOperationCard } from './image-generation';
import type { ImageCard, ImageParameters } from '../../shared/images';
import type { CanvasPoint, ChatWindow, ExplicitAiRef, WorkLocation } from '../../shared/projects';
import { MemoryPanel, type MemoryMatch, type UnsavedMemoryDraft } from './memory-panel';

import type { ChatSource, TopicConflict } from '../../shared/sessions';
import type { SendShortcut } from '../../shared/preferences';
import { chatLayouts, resizeEdges, useChatWindow } from './chat-window';
import { matchesEntry, useChatHistory, type ChatEntry } from './chat-history';
import { materialUrl } from './canvas/placement';

const imageRef = (ref: ExplicitAiRef) => ref.kind === 'image' || 'documentScope' in ref && scopeUsesVision(ref.documentScope);
const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase();

function highlighted(text: string, query: string) {
  if (!query) return text;
  const lower = text.toLocaleLowerCase();
  const result = [];
  let end = 0, start: number;
  while ((start = lower.indexOf(query, end)) !== -1) {
    result.push(text.slice(end, start), <mark key={start}>{text.slice(start, start + query.length)}</mark>);
    end = start + query.length;
  }
  return result.length ? [...result,text.slice(end)] : text;
}

const labels = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
  awaiting_approval: '等待确认'
};


export function AskAiPanel({
  open,imageCards,inputRef,explorationByOperation,onOpenExploration,deliverySections,
  chat,
  settings,
  shortcut,
  skillCatalog,
  unsavedMemory,
  memoryView,onMemoryView,onMemoryEvolution,onMemorySource,memorySourceJump,
  onUnsavedMemoryChange,
  onClose,
  onSettings,
  onLocate, onExport,
  getWorkPoint, activeProject, layout, onLayout, onBeforeLeave, getWorkLocation, onWorkLocation, selectionLabel,
  attachments, attachmentSource, mediaNonce, onAttach, onImport, onDrop, onPreviewRef, onSource, onPlaceReply, onSaveConflict, onLocateObject
}: {
  imageCards:ImageCard[];
  deliverySections:import('../../shared/projects').CanvasGroup[];
  explorationByOperation:Map<string,string>;
  onOpenExploration:(id:string)=>void;
  activeProject: boolean;
  layout: ChatWindow;
  onLayout: (value: ChatWindow) => void;
  onBeforeLeave: (flush: () => Promise<void>) => void;
  getWorkLocation: () => WorkLocation | undefined;
  onWorkLocation: (location: WorkLocation) => void;
  selectionLabel: string;
  attachments: { ref: ExplicitAiRef; available: boolean }[];
  attachmentSource: (ref: ExplicitAiRef) => Exclude<Source, { kind: 'frozen' }> | null;
  mediaNonce: number;
  onAttach: (refs?: ExplicitAiRef[]) => void;
  onImport: () => void;
  onDrop: (event: DragEvent) => void;
  onPreviewRef: (ref: ExplicitAiRef) => void;
  onSource: (source: ChatSource) => void;
  onPlaceReply: (entry: ChatEntry) => void;
  onSaveConflict: (conflict: TopicConflict) => void;
  onLocateObject: (objectId: string, assetId?: string, preview?: boolean) => void;
  open: boolean;
  inputRef: Ref<HTMLTextAreaElement>;
  chat: Chat;
  settings: ModelSettings | null;
  shortcut: SendShortcut;
  skillCatalog: SkillCatalog | null;
  unsavedMemory: UnsavedMemoryDraft | null;
  memoryView: { hit?:MemoryMatch } | null;
  onMemoryView:(value:{ hit?:MemoryMatch } | null)=>void;
  onMemoryEvolution:(revisionId?:string)=>void;
  onMemorySource:(info:MemoryRevisionInfo)=>void;
  memorySourceJump?:{sessionId:string;seq:number};
  onUnsavedMemoryChange: (draft: UnsavedMemoryDraft | null) => void;
  onClose: () => void;
  onSettings: () => void;
  onLocate: (instanceId: string) => void;
  onExport: ExportItems;
  getWorkPoint: () => CanvasPoint | undefined;
}) {
  const t = useText();
  const { view, items, draft, action, change, projectId, busy, error, memoryReceipt, setMemoryReceipt } = chat;
  const memoryOpen=memoryView!==null;
  const [memory, setMemory] = useState<MemoryState | null>(null);
  const [memoryFeedback, setMemoryFeedback] = useState('');

  const loadMemory = useCallback(async () => {
    const res = await window.morpho.memory({ type: 'get', projectId });
    if (res.ok && res.value.state) setMemory(res.value.state);
  }, [projectId]);

  useEffect(() => {
    void loadMemory();
    return window.morpho.onMemoryChange((ev) => {
      if (ev.projectId !== projectId) return;
      void loadMemory();
    });
  }, [projectId, loadMemory]);

  const session = view?.session;
  const panel = useChatWindow(layout, onLayout);
  const [menu, setMenu] = useState<'sessions'|'layout'|'add'|'context'|null>(null);
  const [nameQuery, setNameQuery] = useState('');
  const [manager, setManager] = useState<{ type:'rename'|'delete'; id: string; name: string } | null>(null);
  const [rename, setRename] = useState('');
  const [picked, setPicked] = useState<ExplicitAiRef[]>([]);
  const [finding, setFinding] = useState(false), [query, setQuery] = useState(''), [hit,setHit] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [reviewParams, setReviewParams] = useState<Record<string, ImageParameters>>({});
  const [processOpen, setProcessOpen] = useState<Record<string, boolean>>({});
  const [savedWork,setSavedWork] = useState<{ id: string; location: WorkLocation }>();
  const findInput = useRef<HTMLInputElement>(null), focusBeforeFind = useRef<HTMLElement|null>(null);
  const composing = useRef(false), imeTimer = useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const historyRevision = useMemo(() => ({ view, imageCards }), [view,imageCards]);
  const history = useChatHistory({ view, open: open && activeProject && !memoryOpen, revision: historyRevision,
    savePosition: chat.savePosition, onError: setFeedback });
  onBeforeLeave(history.flush);
  useEffect(() => () => clearTimeout(imeTimer.current), []);
  const needle = finding ? query.trim().toLocaleLowerCase() : '';
  const hits = useMemo(() => {
    const entries = (view?.entries ?? []).filter(entry => matchesEntry(entry,needle));
    const live = view?.live;
    return live && needle && [live.text, live.reasoning, live.tool, live.readingLabel]
      .some(text => text?.toLocaleLowerCase().includes(needle))
      ? [...entries, { seq: 0, runId: live.runId }]
      : entries;
  }, [view?.entries, view?.live, needle]);
  const currentHit = hits[hit % hits.length];
  const runs = view?.runs ?? [];
  const neededRuns = new Set(imageCards.filter(card => card.sessionId === session?.id && (
    !card.archived && (card.status === 'pending' || card.slots.some(slot => !slot.cancelled && (!slot.attempts.length || !slot.attempts.at(-1)?.saved)))
  )).map(card => card.runId));
  const { firstRun } = history;
  const sourceEntry=memorySourceJump?.sessionId===session?.id&&memorySourceJump ?
    view?.entries.find(entry=>entry.seq===memorySourceJump.seq) : undefined;
  const visibleRuns = runs.filter((run, index) => index >= firstRun || neededRuns.has(run.id) || currentHit?.runId === run.id || sourceEntry?.runId===run.id);
  const hitSeq = finding?currentHit?.seq:sourceEntry?.seq ?? currentHit?.seq;
  useLayoutEffect(() => {
    if (finding) findInput.current?.focus({preventScroll:true});
  }, [finding]);
  useLayoutEffect(() => {
    if (hitSeq === undefined || !history.history.current) return;
    const selector = hitSeq === 0 ? '[data-testid="chat-live"]' : `[data-entry-seq="${hitSeq}"]`;
    const rows = [...history.history.current.querySelectorAll<HTMLElement>(selector)];
    const row = rows.find(candidate => candidate.querySelector('mark')) ?? rows[0];
    const details = row?.closest('details');
    if (details) details.open = true;
    if(row) {
      row.scrollIntoView({block:'center'});
      // Persist the jump before the history resize observer restores the old session anchor.
      history.onScroll();
    }
  }, [hitSeq, firstRun, history.history,memorySourceJump]);
  const run = view?.runs.at(-1);
  const active = run?.status === 'running' && view?.live?.runId === run.id;
  const id = { projectId, sessionId: session?.id ?? '' };
  const profiles = settings?.config.models.filter((m) => m.kind === 'reasoning') ?? [];
  const defaultModel = profiles.find(m => m.id === settings?.config.defaults.chat);
  const model = session?.modelId ? profiles.find(m => m.id === session.modelId) : defaultModel;
  const credential = model && settings?.credentials[model.providerId];
  const available = credential === 'saved' || credential === 'temporary';
  const effectiveSkills =
    skillCatalog?.skills.filter((s) => s.effectiveEnabled && !s.conflict && s.status === 'valid') ?? [];
  const selectedSkills = draft.skills ?? [];
  const needsVision = draft.refs.some(imageRef) && (!model?.supportsVision || !available);
  const toolNeeds = (kind: 'vision' | 'image') => view?.entries.some(e => e.runId === run?.id && e.modelRequired === kind);
  const visionChoices = profiles.filter(m => m.supportsVision && ['saved','temporary'].includes(settings!.credentials[m.providerId]));
  const showVision = needsVision || (toolNeeds('vision') && (!model?.supportsVision || !available));
  const modelLabel = (item: typeof profiles[number]) =>
    (item.name ?? item.modelId) + ' · ' + settings?.config.providers.find(p => p.id === item.providerId)?.name;
  function selectModel(modelId: string | null) {
    const next = modelId ? profiles.find(p => p.id === modelId) : defaultModel;
    if (view?.live?.requiresVision && !next?.supportsVision) {
      setFeedback(t("本轮已含图片或视觉读取。请等待本轮完成后切换到纯文本模型。")); return;
    }
    setFeedback('');
    void action({ ...id, type: 'settings', modelId, thinking: null });
  }
  const preparing = !active && !!view?.live;
  const budget = model ? inputBudget(model) : 0;
  const ratio = budget > 0 && view ? view.estimate / budget : null;
  const lastUsage = view?.entries.filter(entry => entry.usage).at(-1)?.usage;
  const rememberWork = async () => {
    const location = getWorkLocation();
    if (!session || !location) return;
    await chat.savePosition(session.id, { work: location });
    setSavedWork({ id: session.id, location });
  };
  const navigate = async (request: Parameters<typeof action>[0]) => {
    void Promise.all([history.flush(), rememberWork()]).catch(e => setFeedback(String(e)));
    if (await action(request)) {
      setMenu(current => current === 'layout' ? current : null);
      setManager(null);
      setFinding(false);
      setPicked([]);
    }
  };
  const submit = async () => {
    if (!session || busy || preparing || (!draft.text.trim() && !draft.refs.length)) return;
    if (active && run) {
      if (draft.refs.length || selectedSkills.length) { setFeedback('补充仅支持文字。请在本轮完成或停止后发送附件与 Skill。'); return; }
      await action({ ...id, type: 'steer', runId: run.id, text: draft.text });
    } else if (available && !needsVision) {
      void rememberWork().catch(e => setFeedback(String(e)));
      await action({ ...id, type: 'send', draft, workPoint: getWorkPoint() });
    }
  };
  const focusInput = () => panel.frame.current?.querySelector<HTMLElement>('[data-testid="chat-input"]')?.focus({preventScroll:true});
  const rollUp = () => {
    setMenu(null);
    void Promise.all([history.flush(), rememberWork()]).catch(e => setFeedback(String(e)));
    onClose();
  };
  const work = savedWork?.id === session?.id ? savedWork?.location : session?.position?.work;
  const list = <div className="m-chat-sessions">
    <label>{t("搜索会话名")}<input value={nameQuery} onChange={e => setNameQuery(e.target.value)} /></label>
    {items.filter(item => normalize(nameQuery).trim().split(/\s+/).every(word => normalize(item.name).includes(word))).map(item =>
      <div key={item.id} className="m-chat-session" data-session-id={item.id}>
        <button className={item.id === session?.id ? 'is-active' : ''} disabled={busy}
          onClick={() => void navigate({ projectId, sessionId: item.id, type: 'select' })}>{item.name}</button>
        <small>{[item.running && '运行中', item.approval && '等待确认', item.saveError && '待保存',
          item.images === 'attention' ? '图像待处理' : item.images === 'pending' ? '图像进行中' : item.images === 'ready' ? '结果就绪' : ''].filter((label): label is string => !!label).map(label => t(label)).join(' · ')}</small>
        <button disabled={busy} onClick={() => { setManager({ ...item, type: 'rename' }); setRename(item.name); }}>{t("重命名")}</button>
        <button disabled={busy} onClick={() => setManager({ ...item, type: 'delete' })}>{t("删除")}</button>
      </div>)}
    {manager && <form onSubmit={async event => {
      event.preventDefault();
      if (manager.type === 'rename') {
        if (await action({ projectId, sessionId: manager.id, type: 'rename', name: rename })) setManager(null);
      } else await navigate({ projectId, sessionId: manager.id, type: 'delete' });
    }}>
      {manager.type === 'rename'
        ? <input autoFocus aria-label={t("新会话名")} maxLength={100} required value={rename} onChange={e => setRename(e.target.value)} />
        : <p>{t("删除「")}{manager.name}{t("」及其草稿和对话？项目内容和图像账本会保留。")}</p>}
      <button type="submit" disabled={busy}>{manager.type === 'rename' ? t("保存名称") : t("确认删除")}</button>
      <button type="button" onClick={() => setManager(null)}>{t("取消")}</button>
    </form>}
  </div>;

  const handleUndoMemory = async (token?: string) => {
    if (!token) {
      setMemoryFeedback('该变更没有可用的撤销令牌。');
      return;
    }
    setMemoryFeedback('');
    const res = await window.morpho.memory({ type: 'undo', projectId, token });
    if (!res.ok) {
      setMemoryFeedback(res.error.message);
      return;
    }
    setMemoryReceipt(null);
    setMemoryFeedback(`已撤销项目记忆，当前版本 v${res.value.state?.version ?? 0}。`);
    await loadMemory();
  };

  const handleRecordExplicit = async (entry: NonNullable<typeof view>['entries'][number]) => {
    if (!session) return;
    setMemoryFeedback('');
    const currentRes = await window.morpho.memory({ type: 'get', projectId });
    if (!currentRes.ok || !currentRes.value.state) {
      setMemoryFeedback('无法读取当前项目记忆版本。');
      return;
    }
    const res = await window.morpho.memory({
      type: 'recordExplicit',
      projectId,
      expectedVersion: currentRes.value.state.version,
      sessionId: session.id,
      seq: entry.seq,
      runId: entry.runId,
      appendText: entry.text.slice(0, 16_000),
      summary: '用户从消息显式记入项目记忆'
    });
    if (!res.ok) {
      setMemoryFeedback(res.error.message);
      return;
    }
    if (res.value.state) {
      setMemory(res.value.state);
      setMemoryReceipt({
        version: res.value.state.version,
        summary: '已显式记入项目记忆',
        undoToken: res.value.undoToken
      });
    }
  };

  const byRun = useMemo(() => {
    const map = new Map<string, ChatEntry[]>();
    for (const entry of view?.entries ?? []) {
      const group = map.get(entry.runId) ?? [];
      group.push(entry);
      map.set(entry.runId, group);
    }
    return map;
  }, [view?.entries]);
  function renderAttachmentThumbnail(ref: ExplicitAiRef) {
    if (!imageRef(ref)) return null;
    const scope = 'documentScope' in ref ? ref.documentScope : undefined;
    const page = scope?.kind === 'range' ? scope.start : scope?.kind === 'region' ? scope.region.page : 1;
    const thumb = materialUrl(projectId, attachmentSource(ref), 'thumb', page, mediaNonce);
    return thumb && <img alt="" src={thumb} />;
  }
  async function showMemoryVersion(version:number) {
    const result=await window.morpho.memory({type:'history',projectId});
    if(chat.currentSession()!==session?.id)return;
    const info=result.ok && result.value.history?.revisions.find(item=>item.version===version);
    if(info)onMemoryEvolution(info.id);
    else setMemoryFeedback(t('该记忆版本不可用。'));
  }
  function resultActions(e:ChatEntry) {
    return <>
      {e.sources?.map((source, index) => <button key={index} onClick={() => onSource(source)}>{t("查看来源 ·")}{' '} {highlighted(source.title, needle)}{source.purpose ? ' · ' + source.purpose : ''}</button>)}
        {e.instanceId && <button onClick={() => onLocate(e.instanceId!)}>{t("定位到画布")}</button>}
        {!e.instanceId && e.resultObjectId && <button onClick={() => onLocateObject(e.resultObjectId!)}>{t("定位到项目")}</button>}
        {e.memoryUpdate && <button onClick={() => void showMemoryVersion(e.memoryUpdate!.version)}>{t("查看记忆 v")}{e.memoryUpdate.version}</button>}
        {e.memoryUpdate?.undoToken && <button onClick={() => void handleUndoMemory(e.memoryUpdate!.undoToken)}>{t("撤销记忆 v")}{e.memoryUpdate.version}</button>}
    </>;
  }
  function renderEntry(e: ChatEntry, process = false) {
    const body = e.htmlResult ? [e.htmlResult.title,e.htmlResult.placementNote].filter(Boolean).join(' · ') :
      process && e.role === 'assistant' ? [e.reasoning, ...(e.calls ?? [])].filter(Boolean).join('\n') : e.text;
    const actions = !process && (e.role === 'user' || e.role === 'assistant') && Boolean(e.text.trim());
    const conflict = e.conflict;
    return <article key={e.seq} data-entry-seq={e.seq} data-entry-role={e.role} className={e.seq === currentHit?.seq ? 'm-chat-hit' : undefined}>
      <strong>{e.role === 'assistant' ? process ? t("助手过程") : t("助手") : e.role === 'toolResult'
        ? (e.isError ? t("工具未完成 · ") : t("工具结果 · ")) + e.tool
        : e.role === 'queued' ? (runs.find(item => item.id === e.runId)?.status === 'running' ? t("补充已排队") : t("补充未被本轮采用"))
        : e.role === 'observation' ? t("图像观察") : t("你")}</strong>
      {e.deliveryStatus && <span className="m-badge" data-testid="tool-delivery-status">{e.deliveryStatus === 'sent' ? t("已送达模型") : e.readingRange ? t("已读取，尚未送达") : t("已执行，尚未送达")}</span>}
      {e.skillUsed && <span className="m-badge" data-testid="skill-used-badge">Skill · {highlighted(e.skillUsed.name, needle)} ({e.skillUsed.path})</span>}
      {e.selectedSkills?.length ? <small>{t("已选择 Skill ·")}{' '} {e.selectedSkills.map(id => skillCatalog?.skills.find(s => s.id === id)?.name ?? id).join('、')}</small> : null}
      {e.explicitSkills?.length ? <small data-testid="explicit-skills-used">{t("实际读取 Skill ·")}{' '} {e.explicitSkills.map(s => s.name).join('、')}</small> : null}
      {e.readingRange && <small data-testid="reading-range">{highlighted(e.readingRange, needle)}</small>}
      {body && <p>{highlighted(body,needle)}</p>}
      {e.webLinks?.map(url => <div key={url} className="actions">
        <input aria-label={t("网页地址")} value={url} readOnly onFocus={event => event.currentTarget.select()} />
        <button title={url} onClick={() => void window.morpho.openExternal(url)
          .catch(error => setFeedback(String(error)))}>{t("打开网页")}</button>
      </div>)}
      {!process && resultActions(e)}
      <div className="actions">
        {e.htmlResult && <button onClick={()=>void window.morpho.selectionAction({action:'preview',projectId,
          objectId:e.htmlResult!.objectId,revisionId:e.htmlResult!.revisionId}).catch(error=>setFeedback(String(error)))}>{t("预览交付稿")}</button>}
        {actions && <>
          <button onClick={() => void window.morpho.session({ ...id, type:'copyEntry', seq:e.seq, runId:e.runId })
            .then(result => setFeedback(result.kind === 'sessionError' ? result.message : '已复制正文'))
            .catch(error => setFeedback(String(error)))}>{t("复制")}</button>
          {e.role === 'assistant' && <button onClick={() => onPlaceReply(e)}>{t("放上画布")}</button>}
          <button disabled={busy} onClick={() => void handleRecordExplicit(e)}>{t("记入记忆")}</button>
        </>}
      </div>
      {conflict && <details>
        <summary>{t("已有新版 · 对比 / 另存")}</summary>
        {([['原版本', conflict.base], ['当前版本', conflict.current], ['本轮拟议', conflict.proposed]] as const).map(([label, content]) =>
          <section key={label}><strong>{t(label)} · {content.title}</strong><p>{content.text}</p></section>)}
        <button onClick={() => onSaveConflict(conflict)}>{t("另存为独立主题卡")}</button>
      </details>}
      {e.memoryRef && <small data-testid="assistant-memory-ref">{t("本步记忆 v")}{e.memoryRef.memoryVersion}（{e.memoryRef.coverage}）</small>}
      {e.usage && <small>{t("服务商用量 · 输入")}{' '} {e.usage.input ?? t("未知")} {' '}{t("/ 输出")}{' '} {e.usage.output ?? t("未知")}</small>}
    </article>;
  }
  return (
    <aside ref={panel.frame} hidden={!open} className={`m-side-panel m-ai-panel m-chat-${layout.mode}`} style={panel.style}
      onDragOver={event=>{
        if(!memoryOpen && session && acceptsRefs(event.dataTransfer,projectId)) {
          event.preventDefault();event.dataTransfer.dropEffect='copy';
        }
      }} onDrop={event=>{
        if(!memoryOpen && session && acceptsRefs(event.dataTransfer,projectId))onDrop(event);
      }}
      aria-label={t("AI 会话")} data-testid="ask-ai-panel" data-layout={layout.mode} onKeyDown={event => {
        if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          if (!finding) focusBeforeFind.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          setFinding(true); findInput.current?.focus(); return;
        }
        if (event.key !== 'Escape') return;
        event.preventDefault();
        if (manager) setManager(null);
        else if (menu) { setMenu(null); focusInput(); }
        else if (finding) { setFinding(false); focusBeforeFind.current?.focus(); }
        else if (memoryOpen) { onMemoryView(null); requestAnimationFrame(focusInput); }
        else rollUp();
      }}>
      <header className="m-chat-header" {...panel.gesture('')}>
        <div className="actions">
          {layout.mode !== 'full' && <span className="m-chat-grip" data-testid="ai-drag-handle" title={t("拖动会话窗口")} aria-label={t("移动会话窗口")}>⋮⋮</span>}
          <select aria-label={t("当前会话")} value={session?.id ?? ''} disabled={busy || !session}
            onChange={event => void navigate({ projectId, sessionId: event.target.value, type: 'select' })}>
            {items.map(item => <option key={item.id} value={item.id}>{item.name}{item.running ? t(" · 运行中") : item.approval ? t(" · 等待确认") : ''}</option>)}
          </select>
          {layout.mode !== 'full' && <button aria-expanded={menu === 'sessions'} onClick={() => setMenu(menu === 'sessions' ? null : 'sessions')}>{t("管理会话")}</button>}
          <button disabled={busy || !session} onClick={() => void navigate({ projectId, type: 'create' })}>{t("新建会话")}</button>
        </div>
        <div className="actions">
          <button onClick={() => onMemoryView(memoryOpen ? null : {})}>{t("项目记忆 (v")}{memory?.version ?? 0})</button>
          {work && <button onClick={() => onWorkLocation(work)}>{t("回到工作位置")}</button>}
          <button aria-expanded={menu === 'layout'} onClick={() => setMenu(menu === 'layout' ? null : 'layout')}>{t("布局")}</button>
          <button onClick={rollUp}>{t("收起")}</button>
        </div>
      </header>
      {layout.mode === 'float' && resizeEdges.map(edge => <span key={edge} aria-hidden className={`m-chat-resize ${edge}`} data-resize-edge={edge} {...panel.gesture(edge)} />)}
      {menu === 'layout' && <div className="actions m-chat-local-menu">
        {(Object.keys(chatLayouts) as ChatWindow['mode'][]).map(mode =>
          <button key={mode} aria-pressed={layout.mode === mode} onClick={() => { panel.choose(mode); setMenu(null); }}>{t(chatLayouts[mode])}</button>)}
      </div>}
      {menu === 'sessions' && layout.mode !== 'full' && list}
      <div className="m-chat-content">
        {layout.mode === 'full' && list}
        <div className="m-chat-main">
      {memoryReceipt && (
        <div className="m-memory-receipt" role="status" data-testid="memory-receipt">
          <span>
            {t("已更新项目记忆 v")}{memoryReceipt.version} · {memoryReceipt.summary}
          </span>
          <div className="actions">
            <button type="button" className="m-btn-sm" onClick={() => onMemoryView({})}>
              {t("查看/编辑记忆")}
            </button>
            <button type="button" className="m-btn-sm" onClick={()=>void showMemoryVersion(memoryReceipt.version)}>{t("查看记忆 v")}{memoryReceipt.version}</button>
            {memoryReceipt.undoToken && (
              <button
                type="button"
                className="m-btn-sm"
                onClick={() => void handleUndoMemory(memoryReceipt.undoToken)}
              >
                {t("撤销记忆")}
              </button>
            )}
          </div>
        </div>
      )}
      {memoryFeedback && <p role="status" data-testid="memory-feedback">{memoryFeedback}</p>}

      {memoryOpen && (
        <MemoryPanel
          projectId={projectId}
          memory={memory}
          hit={memoryView?.hit}
          unsavedDraft={unsavedMemory}
          onReload={loadMemory}
          onUnsavedChange={onUnsavedMemoryChange}
          onMemorySaved={(info) => setMemoryReceipt(info)}
          onEvolution={onMemoryEvolution} onSource={onMemorySource}
          hasSession={items.some(item=>item.id===memory?.lastChange?.sourceSessionId)}
          onClose={() => onMemoryView(null)}
        />
      )}

      {finding && <div className="m-chat-find actions">
        <input ref={findInput} aria-label={t("查找当前会话")} value={query} onChange={e => { setQuery(e.target.value); setHit(0); }}
          onKeyDown={e => { if (e.key === 'Enter' && hits.length && !e.nativeEvent.isComposing) {
            e.preventDefault(); setHit(n => (n + (e.shiftKey ? hits.length - 1 : 1)) % hits.length);
          } }} />
        <span role="status">{hits.length ? hit % hits.length + 1 : 0} / {hits.length} {' '}{t("条消息")}</span>
        <button disabled={!hits.length} onClick={() => setHit(n => (n + hits.length - 1) % hits.length)}>{t("上一处")}</button>
        <button disabled={!hits.length} onClick={() => setHit(n => (n + 1) % hits.length)}>{t("下一处")}</button>
        <button onClick={() => { setFinding(false); focusBeforeFind.current?.focus(); }}>{t("关闭查找")}</button>
      </div>}
      <div className="m-chat-history" ref={history.history} onScroll={history.onScroll} aria-label={t("消息历史")} hidden={memoryOpen}>
        <div>
        {firstRun > 0 && <button onClick={history.loadOlder}>{t("加载更早轮次")}</button>}
        {visibleRuns.map(item => {
          const entries = byRun.get(item.id) ?? [];
          const cards = imageCards.filter(c => c.runId === item.id && c.sessionId === session?.id);
          const process = entries.filter(e => !e.htmlResult && (e.role === 'toolResult' || e.reasoning || e.calls?.length));
          const processExpanded = processOpen[item.id] ?? (item.status === 'running' || process.some(e => e.isError));
          return <section key={item.id} data-chat-run={item.id}>
            {entries.filter(e => e.htmlResult || e.role !== 'toolResult' && (e.role !== 'assistant' || e.text)).map(e => renderEntry(e))}
            {entries.flatMap(e=>e.explorationId ? [<button key={e.seq} onClick={()=>onOpenExploration(e.explorationId!)}>{t("打开样品盘 ·")}{' '} {e.text}</button>] : [])}
            {process.filter(e=>e.role==='toolResult' && (e.sources?.length||e.instanceId||e.resultObjectId||e.memoryUpdate))
              .map(e=><div className="actions" key={e.seq}>{resultActions(e)}</div>)}
            {!!process.length && <details className="m-chat-process" open={processExpanded} onToggle={event => {
              const open = event.currentTarget.open;
              if (open !== processExpanded) setProcessOpen(previous => ({ ...previous, [item.id]: open }));
            }}>
              <summary>{t("执行过程 ·")}{' '} {process.filter(e => e.role === 'toolResult').length} {' '}{t("项工具结果")}</summary>
              {process.map(e => renderEntry(e, true))}
            </details>}
            {cards.map(card => <ImageOperationCard key={card.id} projectId={projectId} card={card} settings={settings} deliverySections={deliverySections}
              onOpenExploration={explorationByOperation.has(card.id) ? ()=>onOpenExploration(explorationByOperation.get(card.id)!) : undefined}
              getWorkPoint={getWorkPoint} onSettings={onSettings} onLocate={onLocateObject} onExport={onExport} parameters={reviewParams[card.id]}
              onParameters={value => setReviewParams(prev => ({ ...prev, [card.id]: value }))} />)}
            {item.status === 'awaiting_approval' && cards.some(c => !c.archived && c.plan.review && c.reviewState === 'available') &&
              <button onClick={() => void action({ ...id, type: 'stop', runId: item.id })}>{t("停止后续评阅")}</button>}
            {cards.filter(c => !c.archived && c.plan.review && c.reviewState !== 'started' && c.slots.some(s => s.attempts.some(a => a.saved))).map(c =>
              <button key={c.id} disabled={busy || active} onClick={() => void action({ ...id, type: 'reviewImages', operationId: c.id })}>{t("继续评阅结果")}</button>)}
            <small>{t(labels[item.status])} {item.reason}</small>
            {item.id===run?.id && ['stopped','failed','interrupted'].includes(item.status) && !view?.live &&
              !view?.saveError && !cards.some(c=>!c.archived && c.status==='pending') &&
              <button type="button" disabled={!activeProject||busy||preparing||!session} onClick={()=>{
                const instruction=t('请基于已有结果继续，先核对上轮操作，不要重复执行。');
                const text=[draft.text,instruction].filter(Boolean).join('\n\n');
                if(!draft.text.endsWith(instruction) && text.length<=64000)change({...draft,text},session?.id);
                setFeedback(t('发送后将开始新一轮，不会自动重放上轮操作。'));
                focusInput();
              }}>{t('准备继续对话')}</button>}
          </section>;
        })}
        {view?.checkpoint && <p className="m-muted">{t("上下文已压缩至消息 #")}{view.checkpoint}{t("，原消息仍可查看。")}</p>}
        {view?.live && <div data-testid="chat-live" className={hitSeq === 0 ? 'm-chat-hit' : undefined}>
          {view.live.reasoning && <details open><summary>{t("思考中")}</summary>{highlighted(view.live.reasoning,needle)}</details>}
          <p>{highlighted(view.live.text,needle)}</p>
          {view.live.readingLabel && <small data-testid="live-reading">{view.live.readingLabel}</small>}
          {view.live.tool || (preparing ? t("正在准备请求或压缩历史…") : '')}
        </div>}
        </div>
      </div>
      {!history.bottom && !memoryOpen && <button className="m-chat-bottom" onClick={history.goBottom}>
        {history.unread ? t("有新消息 · ") : ''}{t("回到底部")}</button>}

      <div className="m-chat-composer" hidden={memoryOpen}>
        {draft.refs.length ? (
          <ul className="m-ref-list" aria-label={t("已带入引用")} data-testid="ai-ref-list">
            {draft.refs.map((ref) => (
              <li
                key={ref.key}
                className="m-ref-chip"
                data-testid="ai-ref-item"
                data-object-id={ref.objectId}
                data-revision-id={ref.revisionId}
              >
                <div>
                  <button className="m-chat-attachment" onClick={() => onPreviewRef(ref)}>
                    {renderAttachmentThumbnail(ref)}
                    <strong>{ref.title}</strong>
                  </button>
                  <small>
                    {' '}
                    {'documentScope' in ref ? `${scopeLabel(ref.documentScope,ref.documentMime)} · ${ref.documentVersion.slice(0,8)}`
                      : t(({ image: '图片', document: '文档', topic: '主题卡', link: '链接', deliverable: '交付物' })[ref.kind])}
                    {ref.isFixedRevision ? t(" · 固定版本") : ''}
                  </small>
                  {imageRef(ref) && (
                    <select
                      aria-label={t("图片用途 {0}", (ref.title))}
                      disabled={busy}
                      value={ref.purpose ?? ''}
                      onChange={(e) =>
                        change({
                          ...draft,
                          refs: draft.refs.map((r) =>
                            r.key === ref.key ? { ...r, ...(e.target.value ? { purpose: e.target.value } : { purpose: undefined }) } : r
                          )
                        })
                      }
                    >
                      {ref.purpose && !imagePurposes.includes(ref.purpose) && <option value={ref.purpose}>{ref.purpose}</option>}
                      {imagePurposes.map((opt) => (
                        <option key={opt || 'none'} value={opt}>
                          {opt ? t(opt) : t("用途（可选）")}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <button
                  disabled={busy}
                  aria-label={t("移除 ") + ref.title}
                  onClick={() => change({ ...draft, refs: draft.refs.filter((r) => r.key !== ref.key) })}
                >
                  {t("移除")}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-muted" data-testid="ai-refs-empty">
            {t("尚未带入内容。可从画布或资料中显式带入。")}
          </p>
        )}

        <div className="m-skill-picker">
          {selectedSkills.length > 0 && (
            <ul className="m-ref-list" aria-label={t("已选用 Skill")} data-testid="selected-skill-list">
              {selectedSkills.map((skillId) => {
                const info = skillCatalog?.skills.find((s) => s.id === skillId);
                return (
                  <li key={skillId} className="m-ref-chip" data-testid="selected-skill-chip" data-skill-id={skillId}>
                    <span>{info ? info.name : skillId}</span>
                    {skillCatalog && !skillCatalog.effectiveIds.includes(skillId) && <small className="m-badge is-warn">{t("当前不可用，请移除或恢复启用")}</small>}
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={t("移除 Skill {0}", (info?.name ?? skillId))}
                      onClick={() => {
                        const next = selectedSkills.filter((id) => id !== skillId);
                        change({ ...draft, ...(next.length ? { skills: next } : { skills: undefined }) });
                      }}
                    >
                      {t("移除")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <textarea aria-label={t("问 AI 输入")} data-testid="chat-input" ref={inputRef} disabled={!session || busy} rows={3} value={draft.text}
          onChange={e => change({ ...draft, text: e.target.value })}
          onCompositionStart={() => { clearTimeout(imeTimer.current); composing.current = true; }}
          onCompositionEnd={() => { imeTimer.current = setTimeout(() => { composing.current = false; }, 0); }}
          onKeyDown={e => {
            if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.nativeEvent.isComposing || composing.current || e.keyCode === 229) return;
            if ((shortcut === 'ctrl-enter') !== (e.ctrlKey || e.metaKey)) return;
            e.preventDefault(); if (!e.repeat) void submit();
          }} />
        <div className="m-chat-tools actions">
          <button disabled={!session || busy} aria-label={t("添加内容")} aria-expanded={menu === 'add'} onClick={() => setMenu(menu === 'add' ? null : 'add')}>+</button>
        <label>
          {t("对话模型")}{' '}
          <select aria-label={t("对话模型")}
            disabled={busy || !session}
            value={session?.modelId ?? ''}
            onChange={e => selectModel(e.target.value || null)}
          >
            <option value="">{t("继承默认")}{defaultModel ? ' · ' + (defaultModel.name ?? defaultModel.modelId) : ''}</option>
            {session?.modelId && !profiles.some((m) => m.id === session.modelId) && (
              <option value={session.modelId}>{t("所选模型已移除")}</option>
            )}
            {profiles.map((m) => (
              <option value={m.id} key={m.id}>
                {modelLabel(m)}{m.supportsVision ? t(" · 视觉") : ''}
              </option>
            ))}
          </select>
        </label>
        {!!model?.thinkingLevels.length && (
          <label>
            {t("思考档位")}{' '}
            <select
              value={session?.thinking ?? ''}
              disabled={busy || !session}
              onChange={(e) =>
                void action({
                  ...id,
                  type: 'settings',
                  modelId: session?.modelId ?? null,
                  thinking: model.thinkingLevels.find((v) => v === e.target.value) ?? null
                })
              }
            >
              <option value="">{t("默认")}</option>
              {model.thinkingLevels.map((level) => (
                <option key={level}>{level}</option>
              ))}
            </select>
          </label>
        )}

          <button aria-expanded={menu === 'context'} className={ratio !== null && ratio > autoCompactRatio ? 'm-chat-pressure' : ''}
            onClick={() => setMenu(menu === 'context' ? null : 'context')}>{t("上下文")}{ratio !== null ? ` · ${Math.round(ratio * 100)}%` : ''}</button>
          <select aria-label={t("发送快捷键")} value={shortcut} onChange={async e => {
            const mode = e.target.value as SendShortcut;
            try {
              const result = await window.morpho.preferences({ type: 'setSendShortcut', shortcut: mode });
              if (!result.ok) setFeedback(result.error.message);
            } catch (error) { setFeedback(String(error)); }
          }}>
            <option value="enter">{t("Enter 发送")}</option><option value="ctrl-enter">{t("Ctrl+Enter 发送")}</option>
          </select>
          {preparing && view?.live && <button onClick={() => void action({ ...id, type: 'stop', runId: view.live!.runId })}>{t("停止准备")}</button>}
          {active && run ? <><button disabled={busy || !draft.text.trim()} onClick={() => void submit()}>{t("补充")}</button>
            <button onClick={() => void action({ ...id, type: 'stop', runId: run.id })}>{t("停止")}</button></> :
            <button disabled={!session || busy || preparing || !available || !!needsVision || (!draft.text.trim() && !draft.refs.length)}
              onClick={() => void submit()}>{available ? t("发送") : t("发送（未接入模型）")}</button>}
        </div>
        {menu === 'add' && <div className="m-chat-local-menu m-chat-add">
          <div className="actions">
            <button disabled={busy} onClick={() => { onAttach(); setMenu(null); }}>{selectionLabel}</button>
            <button disabled={busy} onClick={() => { onImport(); setMenu(null); }}>{t("本地文件")}</button>
            <label>{t("显式选用 Skill")}{' '} <select aria-label={t("显式选用 Skill")} value="" disabled={busy || selectedSkills.length >= 8}
              onChange={e => { if (e.target.value && change({ ...draft, skills: [...selectedSkills, e.target.value] })) setMenu(null); }}>
              <option value="">{t("添加有效 Skill…")}</option>
              {effectiveSkills.filter(s => !selectedSkills.includes(s.id)).map(s => <option key={s.id} value={s.id}>{s.name} ({s.source})</option>)}
            </select></label>
          </div>
          {selectedSkills.length >= 8 && <small>{t("每轮最多选用 8 项 Skill。")}</small>}
          <details><summary>{t("项目资源")}</summary>
            <div className="m-chat-attach-list">{attachments.map(({ ref, available }) =>
              <label key={ref.key}><input type="checkbox" disabled={!available} checked={picked.some(p => p.key === ref.key)}
                onChange={e => setPicked(prev => e.target.checked ? [...prev, ref] : prev.filter(p => p.key !== ref.key))} />{ref.title}{available ? '' : t(" · 文件缺失")}</label>)}</div>
            <button disabled={!picked.length || busy} onClick={() => { onAttach(picked); setPicked([]); setMenu(null); }}>{t("添加所选资源")}</button>
          </details>
        </div>}
        {menu === 'context' && <div className="m-chat-local-menu">
          <small>{budget > 0 ? t("历史、项目记忆与指令估算 {0} tokens · 有效输入 {1} · 预留输出 {2}。当前草稿和完整请求在发送时核验。", (view?.estimate ?? 0), (budget), (model!.contextWindow - budget)) : t("当前模型没有可用的输入预算。")}</small>
          {lastUsage && <small>{t("最近服务商用量 · 输入")}{' '} {lastUsage.input ?? t("未知")} {' '}{t("/ 输出")}{' '} {lastUsage.output ?? t("未知")}</small>}
          <button disabled={!session || busy || active || preparing || !available} onClick={() => void action({ ...id, type: 'compact' })}>{t("压缩历史")}</button>
        </div>}
        {showVision && <div className="actions" role="status">
          <small>{needsVision ? t("附件需要可用的视觉对话模型，输入已保留。") : t("工具未能读取图片，请切换视觉对话模型后再试。")}</small>
          {visionChoices.length ? <select aria-label={t("切换视觉对话模型")} disabled={!session || busy || preparing}
            value="" onChange={e => { if (e.target.value) selectModel(e.target.value); }}>
            <option value="">{t("切换视觉对话模型")}</option>
            {visionChoices.map(m => <option key={m.id} value={m.id}>{modelLabel(m)}</option>)}
          </select> : <button onClick={onSettings}>{t("配置视觉对话模型")}</button>}
        </div>}
        {toolNeeds('image') && <div className="actions" role="status">
          <small>{t("本次未生成图片。请检查图像生成模型和凭证，并在 AI 偏好中选择默认图像模型。")}</small>
          <button onClick={onSettings}>{t("配置图像生成模型")}</button>
        </div>}
        {active && (draft.refs.length > 0 || selectedSkills.length > 0) && <small>{t("补充仅支持文字。附件与 Skill 会保留在草稿中。")}</small>}
        {model && !model.supportsVision && view?.hasHistoricalPixels && <small>{t("此模型可延续历史文字和引用，本次请求不会重新送达历史像素。")}</small>}
      </div>
      <div className="m-ai-footer">
        {error && <p role="alert">{error}</p>}
        {feedback && <p role="status">{feedback}</p>}
        {view?.saveError && <p role="alert">{view.saveError} <button onClick={() => void action({ ...id, type: 'retrySave' })}>{t("重试本地保存")}</button></p>}
        <div className="actions">
          <small data-testid="ai-not-connected">{model ? (model.name ?? model.modelId) + (available ? t(" 已配置。") : t(" 的凭证不可用。"))
            : session?.modelId ? t("此会话选定的模型已移除，请重新选择。") : t("尚未设置可用对话模型。")}</small>
          {!available && <button onClick={onSettings}>{t("配置模型")}</button>}
        </div>
      </div>
        </div>
      </div>
    </aside>
  );
}
