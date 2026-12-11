import { useEffect, useRef, useState } from 'react';
import type { DesktopExportResult, ExportChoices, ExportSelection, ShareScope } from '../../shared/exports';
import { ProjectDialog } from './project-dialog';

export type ExportItems = (items: ExportSelection[], multiple?: boolean) => void;
export type ExportDialogSelection = { items: ExportSelection[]; multiple?: boolean } |
  {section:{id:string;rowVersion:number;title:string;count:number;hidden:number}} | 'share';

const defaults: ShareScope = { outputs: true, topics: true, images: 'visible', sources: 'all', memory: false, conversations: false };

export function DeliveryExportDialog({ projectId, selection, close }: {
  projectId: string; selection: ExportDialogSelection; close: () => void;
}) {
  const share = selection === 'share';
  const section = !share && 'section' in selection ? selection.section : null;
  const single = !share && 'items' in selection && selection.items.length === 1 && !selection.multiple;
  const [scope, setScope] = useState<ShareScope>(defaults);
  const [format, setFormat] = useState<'directory' | 'zip'>('directory');
  const [choices, setChoices] = useState<ExportChoices>();
  const [choicesError, setChoicesError] = useState('');
  const [busy, setBusy] = useState(single);
  const [result, setResult] = useState<DesktopExportResult>();
  const started = useRef(false);
  const focus = useRef(document.activeElement);
  useEffect(() => () => {
    if (focus.current instanceof HTMLElement && focus.current.isConnected) focus.current.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!share || choices) return;
    let current = true;
    void window.morpho.exportChoices(projectId).then(value => {
      if (current) setChoices(value);
    }).catch(error => {
      if (current) setChoicesError(String(error));
    });
    return () => { current = false; };
  }, [share, choices, projectId]);
  async function submit() {
    setBusy(true);
    setResult(undefined);
    try {
      const value = await window.morpho.exportFiles({
        projectId, format: single ? 'file' : format,
        selection: share ? { kind: 'share', scope } : 'items' in selection ? { kind: 'selection', items: selection.items } :
          {kind:'section',id:selection.section.id,rowVersion:selection.section.rowVersion}
      });
      if (single && value.status === 'cancelled') close();
      else setResult(value);
    } catch (error) { setResult({ status: 'failed', message: String(error) }); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (single && !started.current) {
      started.current = true;
      void submit();
    }
  });
  const prepared = scope.outputs || scope.topics || scope.memory || scope.conversations || !!scope.deliverySections?.length ||
    (typeof scope.images === 'string' ? scope.images !== 'none' : scope.images.length > 0) ||
    (typeof scope.sources === 'string' ? scope.sources !== 'none' : scope.sources.length > 0);
  const checklist = (key: 'images' | 'sources' | 'deliverySections', items: { id: string; title: string; candidate?: boolean }[], ids: string[]) =>
    <div className="m-export-choices">
      {choicesError && <p role="alert">{choicesError}</p>}
      {!choices && !choicesError && <p role="status">正在读取范围…</p>}
      {choices && !items.length && <p>此范围没有可选内容。</p>}
      {items.map(item => <label key={item.id}><input type="checkbox" checked={ids.includes(item.id)}
        onChange={() => setScope({ ...scope, [key]: ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id] })} />
        {item.title}{item.candidate ? ' · 隐藏或探索候选' : ''}</label>)}
    </div>;

  return <ProjectDialog title={share ? '打包导出' : section ? `导出交付区 · ${section.title}` : '导出所选成果'} onCancel={() => { if (!busy) close(); }}>
    {section && <p>{section.count} 项选用内容{section.hidden ? `，含 ${section.hidden} 项已隐藏成员` : ''}。</p>}
    {share && <fieldset disabled={busy}>
      <legend>分享范围</legend>
      <p>导出可在外部打开的普通文件，用于分享和交接。</p>
      {choicesError && <p role="alert">{choicesError}</p>}
      {!choices && !choicesError && <p role="status">正在读取交付区…</p>}
      {!!choices?.deliverySections?.length && <fieldset><legend>交付区选用内容（含隐藏成员）</legend>
        {checklist('deliverySections',choices.deliverySections,scope.deliverySections??[])}
      </fieldset>}
      {(['outputs', 'topics', 'memory', 'conversations'] as const).map(key => <label key={key} className="m-export-option">
        <input type="checkbox" checked={scope[key]} onChange={event => setScope({ ...scope, [key]: event.target.checked })} />
        {{ outputs: '成品图与已登记交付物', topics: '主题卡文案', memory: '项目记忆', conversations: '对话整理' }[key]}
      </label>)}
      <label className="m-export-option">高清图 <select value={Array.isArray(scope.images) ? 'selected' : scope.images}
        onChange={event => {
          const value = event.currentTarget.value as 'none' | 'visible' | 'all' | 'selected';
          setChoicesError(''); setScope({ ...scope, images: value === 'selected' ? [] : value });
        }}>
        <option value="none">不包含</option><option value="visible">可见内容的有效版本</option>
        <option value="all">全部生成图的有效版本（含候选）</option><option value="selected">选择生成图</option>
      </select></label>
      {Array.isArray(scope.images) && checklist('images', choices?.images ?? [], scope.images)}
      <label className="m-export-option">原始资料 <select value={Array.isArray(scope.sources) ? 'selected' : scope.sources}
        onChange={event => {
          const value = event.currentTarget.value as 'none' | 'all' | 'selected';
          setChoicesError(''); setScope({ ...scope, sources: value === 'selected' ? [] : value });
        }}>
        <option value="none">不包含</option><option value="all">全部原始资料</option><option value="selected">选择原始资料</option>
      </select></label>
      {Array.isArray(scope.sources) && checklist('sources', choices?.sources ?? [], scope.sources)}
    </fieldset>}
    {!single && <label className="m-export-option">输出格式 <select value={format} disabled={busy} onChange={event =>
      setFormat(event.currentTarget.value === 'zip' ? 'zip' : 'directory')}>
      <option value="directory">普通文件夹</option><option value="zip">ZIP</option>
    </select></label>}
    {busy && <p role="status">正在导出…</p>}
    {result?.status === 'failed' && <p role="alert" style={{ whiteSpace: 'pre-wrap' }}>{result.message}</p>}
    {result?.status === 'cancelled' && <p role="status">已取消导出。</p>}
    {(result?.status === 'complete' || result?.status === 'partial') && <>
      <p role="status">{result.status === 'complete' ? '已导出' : '部分导出'} · {result.name}</p>
      {!!(result.missing.length || result.warnings.length) && <ul>
        {[...result.missing, ...result.warnings].map((message, index) => <li key={index}>{message}</li>)}
      </ul>}
    </>}
    <div className="actions">
      <button disabled={busy} onClick={close}>{result ? '关闭' : '取消'}</button>
      {(!single || result?.status === 'failed') && <button disabled={busy || share && !prepared} onClick={() => void submit()}>
        {single ? '重新选择保存位置' : '选择位置并导出'}
      </button>}
      {result && 'locationId' in result && <button onClick={() => void window.morpho.showExport(result.locationId)}>打开所在文件夹</button>}
    </div>
  </ProjectDialog>;
}
