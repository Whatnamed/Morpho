import { useText } from "./text";
import { useEffect, useRef, useState } from 'react';
import type { MemoryState, MemoryRevisionInfo } from '../../shared/memory';
import type { SearchTarget } from '../../shared/search';

export type UnsavedMemoryDraft = { expectedVersion: number; content: string };
export type MemoryMatch = Extract<SearchTarget,{kind:'memory'}>;

export function MemoryPanel({
  projectId,
  memory,
  hit,
  unsavedDraft,
  onReload,
  onUnsavedChange,
  onMemorySaved,
  onClose,onEvolution,onSource,hasSession
}: {
  projectId: string;
  memory: MemoryState | null;
  hit?: MemoryMatch;
  unsavedDraft: UnsavedMemoryDraft | null;
  onReload: () => Promise<void>;
  onUnsavedChange: (draft: UnsavedMemoryDraft | null) => void;
  onMemorySaved: (info: { version: number; summary: string; undoToken?: string }) => void;
  onClose: () => void;
  onEvolution:(revisionId?:string)=>void;
  onSource:(info:MemoryRevisionInfo)=>void;
  hasSession:boolean;
}) {
  const t = useText();
  const [availableSource,setAvailableSource]=useState<string>();
  const source=memory?.lastChange;
  useEffect(()=>{
    if(!source?.sourceSeq || !hasSession)return;
    let current=true;
    void window.morpho.memory({type:'revision',projectId,revisionId:source.id}).then(result=>{
      if(current)setAvailableSource(result.ok && result.value.revision?.sourceAvailable ? source.id : undefined);
    });
    return ()=>{current=false;};
  },[projectId,source,hasSession]);
  const [editing, setEditing] = useState(Boolean(unsavedDraft));
  const [draft, setDraft] = useState(unsavedDraft?.content ?? memory?.content ?? '');
  const [expectedVersion, setExpectedVersion] = useState(unsavedDraft?.expectedVersion ?? memory?.version ?? 0);
  const [conflictCurrent, setConflictCurrent] = useState<MemoryState | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const mark = useRef<HTMLElement>(null);
  const matched = hit && memory?.revisionId===hit.revisionId && memory.version===hit.version ? hit : undefined;
  useEffect(()=>{mark.current?.scrollIntoView({block:'center'});},[matched]);
  const marked = matched && memory?.content && <pre data-testid="memory-content">{memory.content.slice(0,matched.start)}<mark ref={mark}>{memory.content.slice(matched.start,matched.end)}</mark>{memory.content.slice(matched.end)}</pre>;

  useEffect(() => {
    if (!editing && memory) {
      setDraft(memory.content);
      setExpectedVersion(memory.version);
      setConflictCurrent(null);
    }
  }, [editing, memory]);

  const startEdit = () => {
    const baseContent = memory?.content ?? '';
    const baseVersion = memory?.version ?? 0;
    setDraft(baseContent);
    setExpectedVersion(baseVersion);
    setConflictCurrent(null);
    setFeedback('');
    setEditing(true);
  };

  const handleDraftChange = (next: string) => {
    setDraft(next);
    if (next !== (memory?.content ?? '')) {
      onUnsavedChange({ expectedVersion, content: next });
    } else {
      onUnsavedChange(null);
    }
  };

  const save = async (versionOverride?: number) => {
    setBusy(true);
    setFeedback('');
    const targetVersion = versionOverride ?? expectedVersion;
    try {
      const res = await window.morpho.memory({
        type: 'save',
        projectId,
        expectedVersion: targetVersion,
        content: draft
      });
      if (!res.ok) {
        if (res.error.code === 'conflict' && res.error.current) {
          setConflictCurrent(res.error.current);
          setFeedback('项目记忆已有新版，当前草稿已保留。请对比新版后决定。');
          onUnsavedChange({ expectedVersion: targetVersion, content: draft });
          return;
        }
        if (res.error.code === 'storage') {
          onUnsavedChange({ expectedVersion: targetVersion, content: draft });
        }
        setFeedback(res.error.message);
        return;
      }
      setConflictCurrent(null);
      setEditing(false);
      onUnsavedChange(null);
      if (res.value.unchanged) {
        setFeedback('内容无变化，未创建新修订。');
      } else if (res.value.state) {
        onMemorySaved({
          version: res.value.state.version,
          summary: '已保存项目记忆',
          undoToken: res.value.undoToken
        });
      }
      await onReload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback(msg);
      onUnsavedChange({ expectedVersion: targetVersion, content: draft });
    } finally {
      setBusy(false);
    }
  };

  const exportMd = async () => {
    setBusy(true);
    setFeedback('');
    try {
      const res = await window.morpho.exportMemoryMarkdown(projectId);
      if (!res) return;
      if (!res.ok) {
        setFeedback(res.error.message);
        return;
      }
      setFeedback(`已导出 Markdown：${res.value.exportPath}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const discardFailure = async () => {
    setBusy(true);
    setFeedback('');
    try {
      const res = await window.morpho.memory({ type: 'discardFailure', projectId });
      if (!res.ok) {
        setFeedback(res.error.message);
        return;
      }
      onUnsavedChange(null);
      setFeedback('已清除项目记忆保存失败标记。');
      await onReload();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="m-memory-panel" aria-label={t("项目记忆")} data-testid="memory-panel">
      <div className="m-panel-header">
        <strong>{t("项目记忆 · v")}{memory?.version ?? 0}</strong>
        <div className="actions">
          <button type="button" className="m-btn-sm" onClick={()=>onEvolution()}>{t("查看演进")}</button>
          {memory?.revisionId&&<button type="button" className="m-btn-sm"
            onClick={()=>onEvolution(memory.revisionId!)}>{t("查看此版本关联")}</button>}
          {memory?.hasUnsavedFailure && (
            <button type="button" className="m-btn-sm" disabled={busy} onClick={() => void discardFailure()}>
              {t("放弃未保存记忆")}
            </button>
          )}
          {!editing && (
            <button type="button" className="m-btn-sm" disabled={busy} onClick={startEdit}>
              {t("编辑记忆")}
            </button>
          )}
          <button type="button" className="m-btn-sm" disabled={busy} onClick={() => void exportMd()}>
            {t("导出 Markdown")}
          </button>
          <button type="button" className="m-btn-sm" onClick={onClose}>
            {t("关闭记忆")}
          </button>
        </div>
      </div>

      {feedback && <p role="status">{feedback}</p>}
      {hit && memory && !matched && <p role="status">{t("记忆已更新，请重新搜索。")}</p>}

      {editing ? (
        <div className="m-memory-editor">
          <textarea
            aria-label={t("项目记忆正文")}
            rows={8}
            disabled={busy}
            value={draft}
            onChange={(e) => handleDraftChange(e.target.value)}
          />
          <div className="actions">
            <button type="button" className="m-btn-sm m-btn-primary" disabled={busy} onClick={() => void save()}>
              {t("保存记忆")}
            </button>
            <button
              type="button"
              className="m-btn-sm"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setConflictCurrent(null);
                setDraft(memory?.content ?? '');
                onUnsavedChange(null);
              }}
            >
              {t("取消编辑")}
            </button>
          </div>
          {conflictCurrent && (
            <div className="m-memory-conflict" role="alert" data-testid="memory-conflict">
              <strong>{t("当前权威版本（v")}{conflictCurrent.version}）</strong>
              <pre>{conflictCurrent.content || t("（空）")}</pre>
              <div className="actions">
                <button
                  type="button"
                  className="m-btn-sm"
                  disabled={busy}
                  onClick={() => void save(conflictCurrent.version)}
                >
                  {t("以当前草稿覆盖新版并保存")}
                </button>
                <button
                  type="button"
                  className="m-btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setDraft(conflictCurrent.content);
                    setExpectedVersion(conflictCurrent.version);
                    setConflictCurrent(null);
                    setEditing(false);
                    onUnsavedChange(null);
                    void onReload();
                  }}
                >
                  {t("采用新版并放弃草稿")}
                </button>
              </div>
            </div>
          )}
          {marked && <div className="m-memory-reader" aria-label={t("已保存记忆的搜索命中")}>{marked}</div>}
        </div>
      ) : (
        <div className="m-memory-reader">
          {memory?.content ? (
            marked ?? <pre data-testid="memory-content">{memory.content}</pre>
          ) : (
            <p className="m-muted" data-testid="memory-empty">
              {t("当前项目记忆为空。明确拍板或显式记入后将在此持续维护。")}
            </p>
          )}
          {memory?.lastChange && (
            <small className="m-muted" data-testid="memory-last-source">
              {t("最近更新：v")}{memory.lastChange.version} · {memory.lastChange.summary}{t("（来源：")}{t(({user_edit:'手动编辑',user_message:'用户消息',ui_explicit:'显式记入',undo:'撤销'})[memory.lastChange.sourceKind])}
              {memory.lastChange.sourceSeq ? t(" · 消息 #{0}", (memory.lastChange.sourceSeq)) : ''}
              {memory.lastChange.sourceExcerpt ? ` · “${memory.lastChange.sourceExcerpt.slice(0, 60)}”` : ''}）
              {hasSession && source && source.id===availableSource &&
                <button type="button" onClick={()=>onSource(source)}>{t('查看来源消息')}</button>}
            </small>
          )}
        </div>
      )}
    </section>
  );
}
