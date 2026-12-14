import { documentUnit, locatorUnit } from '../../shared/documents';
import { english } from './english';
import { useText } from "./text";
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SearchCategory, SearchHit, SearchResponse } from '../../shared/search';

export const searchCommands = { section:'绘制分区', resources:'打开资源', ai:'聚焦 AI', fit:'适应全画布',
  canvas:'切换主画布',matrix:'切换矩阵',evolution:'切换演进',presentation:'画布演示',backup:'导出备份',share:'打包导出',trash:'回收站' };
export type SearchCommand = keyof typeof searchCommands;
export type SearchAction = 'open' | 'restore' | 'locate' | 'resources';
const filters = { all:'全部', canvas:'画布', resources:'资源', exploration:'探索', memory:'记忆', delivery:'交付', command:'命令' };
type Filter = keyof typeof filters;
const placement = { hidden:'已隐藏', unplaced:'未摆放', removed:'已移出', visible:'' };
const coverage = { pending:'正文待索引', empty:'无可读文字', complete:'', failed:'正文解析失败', budget:'正文超过索引预算' };

export function ProjectSearch({ projectId, close, onHit, onCommand }: {
  projectId: string; close:(restore?:boolean)=>void; onHit:(hit:SearchHit,action:SearchAction)=>Promise<boolean>; onCommand:(action:SearchCommand)=>void;
}) {
  const t = useText();
  const [query,setQuery] = useState(''), [filter,setFilter] = useState<Filter>('all');
  const [reply,setReply] = useState<{ key:string; data:SearchResponse }>(), [selected,setSelected] = useState(0);
  const [busy,setBusy] = useState(false), [error,setError] = useState(''), [refresh,setRefresh] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null), field = useRef<HTMLInputElement>(null), composing = useRef(false);
  const key = JSON.stringify([projectId,query,filter,refresh]);
  const data = reply?.key===key ? reply.data : undefined;
  useLayoutEffect(()=>{
    const element = dialog.current!;
    element.showModal();
    field.current?.focus();
    return ()=>element.close();
  },[]);

  useEffect(()=>{
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    if (filter==='command') return;
    async function search() {
      const response = await window.morpho.search({projectId,query,category:filter==='all'?undefined:filter as SearchCategory}).catch(()=>
        ({hits:[],pending:0,incomplete:0,scanning:false,error:'暂时无法查询项目。'} satisfies SearchResponse));
      if (!current) return;
      setReply({key,data:response});
      timer = setTimeout(()=>void search(),response.pending || response.scanning ? 500 : 1500);
    }
    timer = setTimeout(()=>void search(),120);
    return ()=>{ current=false; clearTimeout(timer); };
  },[key,filter,projectId,query]);

  const commands = (filter==='all' || filter==='command' ? Object.keys(searchCommands) as SearchCommand[] : [])
    .filter(command=>[searchCommands[command],english[searchCommands[command]],command,command==='section'?'新建分区':'']
      .some(label=>label?.toLowerCase().includes(query.trim().toLowerCase())));
  const items = [...(data?.hits ?? []),...commands];
  const index = Math.min(selected,items.length-1), active = items[index];
  const pick = async (item: SearchHit | SearchCommand, action: SearchAction = 'open') => {
    if (busy) return;
    if (typeof item==='string') { onCommand(item); close(false); return; }
    setBusy(true); setError('');
    try {
      if (await onHit(item,action)) close(false);
      else setError(t("目标已变化。请重新搜索，或从资源查看当前版本。"));
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  async function rebuild() {
    setBusy(true);
    try {
      const response = await window.morpho.search({projectId,query:'',rebuild:true});
      setError(response.error ?? ''); setRefresh(value=>value+1);
    } catch { setError(t("无法重新索引，请重试。")); }
    finally { setBusy(false); }
  }
  return <dialog className="m-project-search" aria-label={t("项目搜索")} ref={dialog} onCancel={event=>{event.preventDefault(); close();}}
    onKeyDown={event=>{
      event.stopPropagation();
      if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode===229) return;
      if (event.key==='Escape') {event.preventDefault();close();return;}
      if (event.target!==field.current) return;
      if (event.key==='ArrowDown'||event.key==='ArrowUp') {
        event.preventDefault(); if (!items.length) return;
        const next = (Math.max(0,index)+(event.key==='ArrowDown'?1:items.length-1))%items.length;
        setSelected(next); dialog.current?.querySelector(`#project-search-option-${next}`)?.scrollIntoView({block:'nearest'});
      }
      if (event.key==='Enter') {event.preventDefault(); if (active) void pick(active);}
    }}>
    <div className="m-panel-header"><strong>{t("项目搜索")}</strong><button onClick={()=>close()}>{t("关闭搜索")}</button></div>
    <input aria-label={t("搜索项目")} role="combobox" aria-expanded="true" aria-controls="project-search-results"
      aria-activedescendant={active?`project-search-option-${index}`:undefined} maxLength={160} ref={field}
      placeholder={t("搜索项目内容、文件名或命令")} value={query}
      onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}}
      onChange={event=>{setQuery(event.target.value);setSelected(0);setError('');}} />
    <div className="m-tabs" aria-label={t("搜索分类")}>
      {Object.entries(filters).map(([id,label])=><button key={id} aria-pressed={filter===id} onClick={()=>{
        setFilter(id as Filter);setSelected(0);setError('');field.current?.focus();
      }}>{t(label)}</button>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {filter!=='command' && <div className="m-search-status">
      <span role="status">{[data?.scanning?t('正在扫描项目文件'):null,data?.pending?t('{0} 份文档待索引，结果可能不完整',data.pending):null,
        data?.incomplete?t('{0} 份文档未能完整索引',data.incomplete):null,data?.error].filter(Boolean).join(' · ')}</span>
      <button onClick={()=>void rebuild()} disabled={busy}>{t("重新索引")}</button>
    </div>}
    <ul id="project-search-results" role="listbox" aria-label={t("搜索结果")}>
      {items.map((item,i)=>{
        const command = typeof item==='string', target = command ? undefined : item.target;
        const state = target?.kind==='object' ? t(placement[target.state]) : target?.kind==='file' ?
          [target.state==='missing'?t('缺失'):target.state==='changed'?t('文件已更新'):'',target.body&&t(coverage[target.body])].filter(Boolean).join(' · ') : '';
        return <li id={`project-search-option-${i}`} role="option" aria-selected={i===index} key={command?item:item.id}>
          <button disabled={busy} className="m-search-hit" onClick={()=>void pick(item)}>
            <strong>{command?t(searchCommands[item]):target?.kind==='memory'?t('项目记忆'):item.title||t("未命名")}</strong>
            <small>{command?t("命令"):[t(filters[item.category]),target?.kind==='presentation'?t('画布演示'):item.detail,
              target?.kind==='object' && target.fixed && t('固定版本')+' '+target.revisionId.slice(0,8),
              target?.kind==='object' && target.objectKind==='deliverable' && t('HTML 交付物'),
              item.document&&t('第 {0} {1}',locatorUnit(item.document.locator),t(documentUnit(item.document.mime))),state].filter(Boolean).join(' · ')}</small>
            {!command && item.snippet && <span>{item.snippet}</span>}
          </button>
          {!command && target?.kind==='object' && target.state==='hidden' && <button disabled={busy} onClick={()=>void pick(item,'restore')}>{t("恢复并定位")}</button>}
          {!command && target?.kind==='object' && target.instanceId && target.state==='visible' &&
            (item.document||item.category==='delivery'||item.category==='exploration') &&
            <button disabled={busy} onClick={()=>void pick(item,'locate')}>{t("在画布定位")}</button>}
          {!command && target?.kind==='file' && target.state!=='missing' && <button disabled={busy} onClick={()=>void pick(item,'resources')}>{t("在资源中查看")}</button>}
        </li>;
      })}
    </ul>
    {!items.length && <p className="m-muted">{!query.trim()?t("输入关键词搜索当前项目。"):filter==='command'||data?t("未找到匹配结果。"):t("正在搜索…")}</p>}
  </dialog>;
}
