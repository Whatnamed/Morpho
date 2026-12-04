import { scopeLabel } from '../../shared/documents';
import { useCallback, useEffect, useState, type Ref } from 'react';
import type { ModelSettings } from '../../shared/model-config';
import type { MemoryState } from '../../shared/memory';
import type { SkillCatalog } from '../../shared/skills';
import type { Chat } from './use-chat';
import { ImageOperationCard } from './image-generation';
import type { ImageCard } from '../../shared/images';
import type { CanvasPoint } from '../../shared/projects';
import { MemoryPanel, type MemoryMatch, type UnsavedMemoryDraft } from './memory-panel';

const labels = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
  awaiting_approval: '等待确认'
};
const purposeOptions = ['', '主体', '参考材质', '参考结构', '参考局部', '参考风格', '参考环境'];

export function AskAiPanel({
  open,imageCards,inputRef,
  chat,
  settings,
  skillCatalog,
  unsavedMemory,
  memoryView,onMemoryView,
  onUnsavedMemoryChange,
  onSaveFailure,
  onClose,
  onSettings,
  onLocate,
  getWorkPoint
}: {
  imageCards:ImageCard[];
  open: boolean;
  inputRef: Ref<HTMLTextAreaElement>;
  chat: Chat;
  settings: ModelSettings | null;
  skillCatalog: SkillCatalog | null;
  unsavedMemory: UnsavedMemoryDraft | null;
  memoryView: { hit?:MemoryMatch } | null;
  onMemoryView:(value:{ hit?:MemoryMatch } | null)=>void;
  onUnsavedMemoryChange: (draft: UnsavedMemoryDraft | null) => void;
  onSaveFailure: (message: string) => void;
  onClose: () => void;
  onSettings: () => void;
  onLocate: (instanceId: string) => void;
  getWorkPoint: () => CanvasPoint | undefined;
}) {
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

  if (!open) return null;

  const session = view?.session;
  const run = view?.runs.at(-1);
  const active = run?.status === 'running' && !!view?.live;
  const id = { projectId, sessionId: session?.id ?? '' };
  const profiles = settings?.config.models.filter((m) => m.kind === 'reasoning') ?? [];
  const model = profiles.find((m) => m.id === (session?.modelId ?? settings?.config.defaults.chat));
  const credential = model && settings?.credentials[model.providerId];
  const available = credential === 'saved' || credential === 'temporary';
  const effectiveSkills =
    skillCatalog?.skills.filter((s) => s.effectiveEnabled && !s.conflict && s.status === 'valid') ?? [];
  const selectedSkills = draft.skills ?? [];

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
      if (res.error.code === 'storage') onSaveFailure(res.error.message);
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

  return (
    <aside className="m-side-panel m-ai-panel" aria-label="问 AI" data-testid="ask-ai-panel">
      <div className="m-panel-header">
        <strong>问 AI</strong>
        <div className="actions">
          <button
            type="button"
            className={`m-btn-sm${memoryOpen ? ' is-active' : ''}`}
            onClick={() => onMemoryView(memoryOpen?null:{})}
          >
            项目记忆 (v{memory?.version ?? 0})
          </button>
          <button onClick={onClose}>收起</button>
        </div>
      </div>

      {memoryReceipt && (
        <div className="m-memory-receipt" role="status" data-testid="memory-receipt">
          <span>
            已更新项目记忆 v{memoryReceipt.version} · {memoryReceipt.summary}
          </span>
          <div className="actions">
            <button type="button" className="m-btn-sm" onClick={() => onMemoryView({})}>
              查看/编辑记忆
            </button>
            {memoryReceipt.undoToken && (
              <button
                type="button"
                className="m-btn-sm"
                onClick={() => void handleUndoMemory(memoryReceipt.undoToken)}
              >
                撤销记忆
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
          onSaveFailure={onSaveFailure}
          onMemorySaved={(info) => setMemoryReceipt(info)}
          onClose={() => onMemoryView(null)}
        />
      )}

      <div className="m-panel-section">
        <label>
          会话{' '}
          <select
            aria-label="当前会话"
            disabled={busy || !session}
            value={session?.id ?? ''}
            onChange={(e) => void action({ ...id, type: 'select', sessionId: e.target.value })}
          >
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <button disabled={busy || !session} onClick={() => void action({ projectId, type: 'create' })}>
          新建会话
        </button>
        <label>
          对话模型{' '}
          <select
            disabled={busy || !session}
            value={session?.modelId ?? ''}
            onChange={(e) => void action({ ...id, type: 'settings', modelId: e.target.value || null, thinking: null })}
          >
            <option value="">继承默认</option>
            {session?.modelId && !profiles.some((m) => m.id === session.modelId) && (
              <option value={session.modelId}>所选模型已移除</option>
            )}
            {profiles.map((m) => (
              <option value={m.id} key={m.id}>
                {m.name ?? m.modelId}
              </option>
            ))}
          </select>
        </label>
        {model?.supportsReasoning && (
          <label>
            思考档位{' '}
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
              <option value="">默认</option>
              {model.thinkingLevels.map((level) => (
                <option key={level}>{level}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="m-chat-history" aria-label="消息历史">
        {view?.runs.map((item) => (
          <section key={item.id}>
            {view.entries
              .filter((e) => e.runId === item.id)
              .map((e) => (
                <article key={e.seq} data-entry-seq={e.seq} data-entry-role={e.role}>
                  <strong>
                    {e.role === 'assistant'
                      ? '助手'
                      : e.role === 'toolResult'
                        ? (e.isError ? '工具未完成 · ' : '工具结果 · ') + e.tool
                        : e.role === 'queued'
                          ? item.status === 'running'
                            ? '补充已排队'
                            : '补充未被本轮采用'
                          : e.role==='observation'?'图像结果':'你'}
                  </strong>
                  {e.deliveryStatus && (
                    <span className="m-badge" data-testid="tool-delivery-status">
                      {e.deliveryStatus === 'sent' ? '已送达模型' : '已读取，尚未送达'}
                    </span>
                  )}
                  {e.skillUsed && (
                    <span className="m-badge" data-testid="skill-used-badge">
                      Skill · {e.skillUsed.name} ({e.skillUsed.path})
                    </span>
                  )}
                  {e.explicitSkills && e.explicitSkills.length > 0 && (
                    <small data-testid="explicit-skills-used">
                      显式 Skill：{e.explicitSkills.map((s) => s.name).join('、')}
                    </small>
                  )}
                  {e.readingRange && (
                    <small data-testid="reading-range">{e.readingRange}</small>
                  )}
                  {e.reasoning && (
                    <details>
                      <summary>思考</summary>
                      {e.reasoning}
                    </details>
                  )}
                  <p>{e.text}</p>
                  <div className="actions">
                    {e.instanceId && <button onClick={() => onLocate(e.instanceId!)}>定位到画布</button>}
                    {e.memoryUpdate?.undoToken && (
                      <button
                        type="button"
                        className="m-btn-sm"
                        onClick={() => void handleUndoMemory(e.memoryUpdate!.undoToken)}
                      >
                        撤销记忆 v{e.memoryUpdate.version}
                      </button>
                    )}
                    {(e.role === 'user' || e.role === 'assistant') && e.text.trim() && (
                      <button
                        type="button"
                        className="m-btn-sm"
                        disabled={busy}
                        onClick={() => void handleRecordExplicit(e)}
                      >
                        记入记忆
                      </button>
                    )}
                  </div>
                  {e.memoryRef && (
                    <small data-testid="assistant-memory-ref">
                      本步记忆：v{e.memoryRef.memoryVersion}（{e.memoryRef.coverage}）
                    </small>
                  )}
                  {e.usage && (
                    <small>
                      服务商用量 · 输入 {e.usage.input ?? '未知'} / 输出 {e.usage.output ?? '未知'}
                    </small>
                  )}
                </article>
              ))}
            {imageCards.filter(c=>c.runId===item.id && c.sessionId===session?.id).map(card=><ImageOperationCard key={card.id} projectId={projectId} card={card} settings={settings} getWorkPoint={getWorkPoint}/>)}
            {item.status==='awaiting_approval'&&imageCards.some(c=>c.runId===item.id&&c.plan.review&&c.reviewState==='available')&&<button onClick={()=>void action({...id,type:'stop',runId:item.id})}>停止后续评阅</button>}
            {imageCards.filter(c=>c.runId===item.id && c.plan.review && c.reviewState!=='started' && c.slots.some(s=>s.attempts.some(a=>a.saved))).map(c=>
              <button key={c.id} disabled={busy||active} onClick={()=>void action({...id,type:'reviewImages',operationId:c.id})}>继续评阅结果</button>)}
            <small>
              {labels[item.status]} {item.reason}
            </small>
          </section>
        ))}
        {view?.live && (
          <div data-testid="chat-live">
            {view.live.reasoning && <small>{view.live.reasoning}</small>}
            <p>{view.live.text}</p>
            {view.live.readingLabel && <small data-testid="live-reading">{view.live.readingLabel}</small>}
            {view.live.tool}
          </div>
        )}
      </div>

      <div className="m-panel-section">
        {draft.refs.length ? (
          <ul className="m-ref-list" aria-label="已带入引用" data-testid="ai-ref-list">
            {draft.refs.map((ref) => (
              <li
                key={ref.key}
                className="m-ref-chip"
                data-testid="ai-ref-item"
                data-object-id={ref.objectId}
                data-revision-id={ref.revisionId}
              >
                <div>
                  <strong>{ref.title}</strong>
                  <small>
                    {' '}
                    {'documentScope' in ref ? `${scopeLabel(ref.documentScope,ref.documentMime)} · ${ref.documentVersion.slice(0,8)}`
                      : ref.revisionId ? 'rev '+ref.revisionId.slice(0,8) : '项目文件'}
                    {ref.isFixedRevision ? ' · 固定版本' : ''}
                  </small>
                  {ref.kind === 'image' && (
                    <select
                      aria-label={`图片用途 ${ref.title}`}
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
                      {purposeOptions.map((opt) => (
                        <option key={opt || 'none'} value={opt}>
                          {opt || '用途（可选）'}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <button
                  disabled={busy}
                  aria-label={'移除 ' + ref.title}
                  onClick={() => change({ ...draft, refs: draft.refs.filter((r) => r.key !== ref.key) })}
                >
                  移除
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-muted" data-testid="ai-refs-empty">
            尚未带入内容。可从画布或资料中显式带入。
          </p>
        )}

        <div className="m-skill-picker">
          <label>
            显式选用 Skill{' '}
            <select
              aria-label="显式选用 Skill"
              disabled={busy || !session}
              value=""
              onChange={(e) => {
                const chosen = e.target.value;
                if (!chosen || selectedSkills.includes(chosen)) return;
                change({ ...draft, skills: [...selectedSkills, chosen] });
              }}
            >
              <option value="">添加有效 Skill…</option>
              {effectiveSkills
                .filter((s) => !selectedSkills.includes(s.id))
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.source})
                  </option>
                ))}
            </select>
          </label>
          {selectedSkills.length > 0 && (
            <ul className="m-ref-list" aria-label="已选用 Skill" data-testid="selected-skill-list">
              {selectedSkills.map((skillId) => {
                const info = skillCatalog?.skills.find((s) => s.id === skillId);
                return (
                  <li key={skillId} className="m-ref-chip" data-testid="selected-skill-chip" data-skill-id={skillId}>
                    <span>{info ? info.name : skillId}</span>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`移除 Skill ${info?.name ?? skillId}`}
                      onClick={() => {
                        const next = selectedSkills.filter((id) => id !== skillId);
                        change({ ...draft, ...(next.length ? { skills: next } : { skills: undefined }) });
                      }}
                    >
                      移除
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <textarea
          aria-label="问 AI 输入"
          ref={inputRef}
          disabled={!session || busy}
          rows={3}
          value={draft.text}
          onChange={(e) => change({ ...draft, text: e.target.value })}
        />
        <small>
          估算历史占用 {view?.estimate ?? 0} tokens{view?.checkpoint ? ' · 已压缩至消息 ' + view.checkpoint : ''}
        </small>
        <button disabled={!session || busy || active} onClick={() => void action({ ...id, type: 'compact' })}>
          压缩历史
        </button>
      </div>
      <div className="m-ai-footer">
        {error && <p role="alert">{error}</p>}
        {view?.saveError && (
          <p role="alert">
            {view.saveError} <button onClick={() => void action({ ...id, type: 'retrySave' })}>重试本地保存</button>
          </p>
        )}
        <p className="m-muted" data-testid="ai-not-connected">
          {model
            ? (model.name ?? model.modelId) + (available ? ' 已配置。' : ' 的凭证不可用。')
            : '尚未设置可用对话模型。'}
        </p>
        <button onClick={onSettings}>配置模型</button>
        {active && run ? (
          <>
            <button
              disabled={busy || !draft.text.trim() || !!draft.refs.length}
              onClick={() => void action({ ...id, type: 'steer', runId: run.id, text: draft.text })}
            >
              补充
            </button>
            <button onClick={() => void action({ ...id, type: 'stop', runId: run.id })}>停止</button>
          </>
        ) : (
          <button
            disabled={!session || busy || !available || (!draft.text.trim() && !draft.refs.length)}
            onClick={() => void action({ ...id, type: 'send', draft, workPoint: getWorkPoint() })}
          >
            {available ? '发送' : '发送（未接入模型）'}
          </button>
        )}
      </div>
    </aside>
  );
}
