import type { ExplicitAiRef } from './canvas/placement';
import type { CredentialStatus } from '../../shared/model-config';

export type ChatModelStatus = { name: string; credential?: CredentialStatus };

interface AskAiPanelProps {
  open: boolean;
  refs: ExplicitAiRef[];
  draft: string;
  onDraftChange: (value: string) => void;
  onRemoveRef: (key: string) => void;
  onClose: () => void;
  model?: ChatModelStatus;
  onSettings: () => void;
}

const kindLabel: Record<ExplicitAiRef['kind'], string> = {
  image: '图片',
  document: '文档',
  topic: '主题卡',
  link: '链接',
  deliverable: '交付物'
};

export function AskAiPanel({ open, refs, draft, onDraftChange, onRemoveRef, onClose, model, onSettings }: AskAiPanelProps) {
  if (!open) return null;
  const available = model?.credential === 'saved' || model?.credential === 'temporary';
  return (
    <aside className="m-side-panel m-ai-panel" aria-label="问 AI" data-testid="ask-ai-panel">
      <div className="m-panel-header">
        <strong>问 AI（基础入口）</strong>
        <button type="button" className="m-btn-sm" onClick={onClose}>收起</button>
      </div>
      <div className="m-panel-section">
        <div className="m-section-label">已显式带入对象（{refs.length}）</div>
        {refs.length === 0 ? (
          <p className="m-muted" data-testid="ai-refs-empty">
            尚未带入内容。选中画布对象或资源后点击「问 AI」才带入；单击对象不会自动注入上下文。
          </p>
        ) : (
          <ul className="m-ref-list" aria-label="已带入引用" data-testid="ai-ref-list">
            {refs.map(ref => (
              <li key={ref.key} className="m-ref-chip" data-testid="ai-ref-item" data-object-id={ref.objectId} data-revision-id={ref.revisionId}>
                <div className="m-ref-info">
                  <span className="m-badge">{kindLabel[ref.kind]}</span>
                  <strong>{ref.title}</strong>
                  <small>rev {ref.revisionId.slice(0, 8)}{ref.isFixedRevision ? ' · 固定版本' : ''}</small>
                </div>
                <button type="button" className="m-btn-sm" aria-label={`移除 ${ref.title}`} onClick={() => onRemoveRef(ref.key)}>移除</button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="m-panel-section">
        <label className="m-label">
          输入问题或指令草稿
          <textarea
            aria-label="问 AI 输入"
            rows={5}
            placeholder="输入想问 AI 的内容（草稿会保留）"
            value={draft}
            onChange={e => onDraftChange(e.target.value)}
          />
        </label>
      </div>
      <div className="m-ai-footer">
        <p className="m-muted" role="note" data-testid="ai-not-connected">
          {model ? model.name + (available ? ' 已配置。' : ' 的凭证不可用。') : '尚未设置默认对话模型。'}
          {' '}Agent Runtime 尚未接入，草稿和显式引用会保留。
        </p>
        <button type="button" onClick={onSettings}>配置模型</button>
        <button type="button" disabled>{available ? '发送（Runtime 未接入）' : '发送（未接入模型）'}</button>
      </div>
    </aside>
  );
}
