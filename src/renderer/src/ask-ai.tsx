import type { ModelSettings } from '../../shared/model-config';
import type { Chat } from './use-chat';

const labels = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  interrupted: '已中断',
  awaiting_approval: '等待确认'
};
export function AskAiPanel({
  open,
  chat,
  settings,
  onClose,
  onSettings,
  onLocate
}: {
  open: boolean;
  chat: Chat;
  settings: ModelSettings | null;
  onClose: () => void;
  onSettings: () => void;
  onLocate: (instanceId: string) => void;
}) {
  if (!open) return null;
  const { view, items, draft, action, change, projectId, busy, error } = chat;
  const session = view?.session,
    run = view?.runs.at(-1),
    active = run?.status === 'running' && !!view?.live;
  const id = { projectId, sessionId: session?.id ?? '' };
  const profiles = settings?.config.models.filter((m) => m.kind === 'reasoning') ?? [];
  const model = profiles.find((m) => m.id === (session?.modelId ?? settings?.config.defaults.chat));
  const credential = model && settings?.credentials[model.providerId];
  const available = credential === 'saved' || credential === 'temporary';
  return (
    <aside className="m-side-panel m-ai-panel" aria-label="问 AI" data-testid="ask-ai-panel">
      <div className="m-panel-header">
        <strong>问 AI</strong>
        <button onClick={onClose}>收起</button>
      </div>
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
                <article key={e.seq}>
                  <strong>
                    {e.role === 'assistant'
                      ? '助手'
                      : e.role === 'toolResult'
                        ? (e.isError ? '工具未完成 · ' : '工具结果 · ') + e.tool
                        : e.role === 'queued'
                          ? item.status === 'running'
                            ? '补充已排队'
                            : '补充未被本轮采用'
                          : '你'}
                  </strong>
                  {e.reasoning && (
                    <details>
                      <summary>思考</summary>
                      {e.reasoning}
                    </details>
                  )}
                  <p>{e.text}</p>
                  {e.instanceId && <button onClick={() => onLocate(e.instanceId!)}>定位到画布</button>}
                  {e.usage && (
                    <small>
                      服务商用量 · 输入 {e.usage.input ?? '未知'} / 输出 {e.usage.output ?? '未知'}
                    </small>
                  )}
                </article>
              ))}
            <small>
              {labels[item.status]} {item.reason}
            </small>
          </section>
        ))}
        {view?.live && (
          <div data-testid="chat-live">
            {view.live.reasoning && <small>{view.live.reasoning}</small>}
            <p>{view.live.text}</p>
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
                    rev {ref.revisionId.slice(0, 8)}
                    {ref.isFixedRevision ? ' · 固定版本' : ''}
                  </small>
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
        <textarea
          aria-label="问 AI 输入"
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
            <button disabled={busy} onClick={() => void action({ ...id, type: 'stop', runId: run.id })}>
              停止
            </button>
          </>
        ) : (
          <button
            disabled={!session || busy || !available || (!draft.text.trim() && !draft.refs.length)}
            onClick={() => void action({ ...id, type: 'send', draft })}
          >
            {available ? '发送' : '发送（未接入模型）'}
          </button>
        )}
      </div>
    </aside>
  );
}
