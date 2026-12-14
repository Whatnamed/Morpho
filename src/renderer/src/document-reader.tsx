import { useText } from "./text";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { AssetRequest, Source } from '../../shared/assets';
import type { ExplicitAiRef } from '../../shared/projects';
import { documentFormats, documentMime, documentUnit, locatorUnit, scopeLabel, type DocumentExcerpt, type DocumentIdentity,
  type DocumentInfo, type DocumentLocator, type DocumentPart, type DocumentScope, type DocumentSelection, type ExcerptEntry,
  type PdfRegion, type ReadingPosition } from '../../shared/documents';
import { isEditableTarget, materialUrl } from './canvas/placement';
import { matchesShortcut, type ShortcutOverrides } from '../../shared/shortcuts';

export type DocumentTarget = {source:Exclude<Source,{kind:'frozen'}>; identity?:DocumentIdentity; name?:string;
  historicalObjectId?:string; readOnly?:boolean;
  locator?:DocumentLocator; version?:string; fromSearch?:boolean;
  location?:{highlight?:DocumentLocator; position:ReadingPosition; top:number; left:number; full:boolean; guide:'navigation'|'excerpts'|null}};
export function originalDocument(excerpt:DocumentExcerpt):DocumentTarget {
  return {source:{kind:'asset',id:excerpt.assetId},identity:{fileId:excerpt.fileId,revisionId:excerpt.revisionId},
    name:excerpt.name,locator:excerpt.selection,version:excerpt.version};
}
type Props = {
  projectId:string; target:DocumentTarget; active:boolean; changed:boolean; changeToken:unknown;
  shortcuts:ShortcutOverrides;
  onClose:()=>void; onBack:()=>void; onRefresh:(unit:number)=>void; onOpen:(target:DocumentTarget)=>void;
  onAsk:(refs:ExplicitAiRef[])=>boolean; onLocate:(item:ExcerptEntry)=>void;
  anchor:()=>{x:number;y:number}; registerFlush:(flush:()=>Promise<void>)=>void;
  captureLocation?:(read:()=>DocumentTarget)=>void;
};
type Match = {unit:number;from:number;to:number};
const initialPosition:ReadingPosition={unit:1,zoom:1,fit:'width'};
const formatName = (mime:string) => documentFormats.find(format=>documentMime(format)===mime)?.toUpperCase() ?? mime;
const errorText = (error:unknown) => error instanceof Error ? error.message : String(error);
const maxSpan = 8;

function markup(text:string, offset:number, hits:Match[], focus?:Match) {
  const ranges = hits.flatMap(hit => {
    const from = Math.max(0,hit.from-offset), to = Math.min(text.length,hit.to-offset);
    return from < to ? [{from,to,active:focus===hit}] : [];
  });
  if (!ranges.length) return text;
  let cursor = 0;
  return <>{ranges.map((hit,i)=>{
    if (hit.to<=cursor) return null;
    const before=text.slice(cursor,hit.from), body=text.slice(Math.max(cursor,hit.from),hit.to);
    cursor=hit.to;
    return <span key={i}>{before}<mark data-reader-hit={hit.active?'active':undefined}>{body}</mark></span>;
  })}{text.slice(cursor)}</>;
}

function point(node:Node, offset:number, end:boolean) {
  let element = node instanceof Element ? node : node.parentElement;
  if (!element) return;
  if (node instanceof Element && node.childNodes.length) {
    const child = node.childNodes[Math.max(0,Math.min(node.childNodes.length-1,offset-(end?1:0)))];
    element = child instanceof Element ? child : child.parentElement;
  }
  const unit = element?.closest<HTMLElement>('[data-reader-unit]');
  const runs = unit?.querySelectorAll<HTMLElement>('[data-reader-offset]');
  if (!unit || !runs?.length) return;
  const run = element?.closest<HTMLElement>('[data-reader-offset]') ?? (end ? runs[runs.length-1] : runs[0]);
  const range=document.createRange();
  range.selectNodeContents(run);
  if (run.contains(node)) range.setEnd(node,offset);
  else if (!end) range.collapse(true);
  return {unit:Number(unit.dataset.readerUnit),offset:Number(run.dataset.readerOffset)+range.toString().length};
}

function PdfSheet({part,src,scale,hits,focus,region,onStart,onMove,onEnd,regionMode}:{
  part:DocumentPart;src:string;scale:number;hits:Match[];focus?:Match;region?:PdfRegion;regionMode:boolean;
  onStart:(event:PointerEvent<HTMLDivElement>)=>void;onMove:(event:PointerEvent<HTMLDivElement>)=>void;onEnd:(event:PointerEvent<HTMLDivElement>)=>void
}) {
  const t = useText();
  const page=part.page!;
  const [ready,setReady]=useState(false), [failed,setFailed]=useState(false);
  const measures=useMemo(()=>{
    const context=document.createElement('canvas').getContext('2d');
    return page.runs.map(run=>{
      if (!context || !run.height) return 1;
      context.font=`${run.height}px sans-serif`;
      return run.width / Math.max(0.01,context.measureText(run.text).width);
    });
  },[page.runs]);
  return <>
    <div className={'m-pdf-sheet'+(regionMode?' m-pdf-region-mode':'')} data-pdf-sheet={part.position}
      style={{width:page.width*scale,height:page.height*scale}} onPointerDown={onStart} onPointerMove={onMove}
      onPointerUp={onEnd} onPointerCancel={onEnd}>
      <img src={src} alt={t("PDF 页面 {0}", (part.position))} draggable={false} onLoad={()=>setReady(true)} onError={()=>setFailed(true)}/>
      {!ready&&<span className="m-pdf-status" role={failed?'alert':'status'}>{failed?t("页面图像读取失败。"):t("正在绘制原页…")}</span>}
      {page.runs.map((run,i)=>{
        const ascent=run.ascent*run.height*scale;
        return <span key={run.offset} className="m-pdf-text" data-reader-offset={run.offset} style={{
          left:run.x*scale+Math.sin(run.angle)*ascent,top:run.y*scale-Math.cos(run.angle)*ascent,
          fontSize:run.height*scale,transform:`rotate(${run.angle}rad) scaleX(${measures[i]})`
        }}>{markup(run.text,run.offset,hits,focus)}</span>;
      })}
      {region&&<div className="m-pdf-region" data-reader-hit="active" style={{left:`${region.x*100}%`,top:`${region.y*100}%`,width:`${region.width*100}%`,height:`${region.height*100}%`}}/>}
    </div>
    {part.noText&&<p className="m-muted">{t("此页没有可选择的文字。可截图或用视觉模型读取。")}</p>}
  </>;
}

export function DocumentReader(props:Props) {
  const t = useText();
  const {projectId,target,active,registerFlush}=props;
  const [read,setRead]=useState<{source:Source;info:DocumentInfo}|null>(null), [error,setError]=useState('');
  const [position,setPosition]=useState<ReadingPosition>(initialPosition), [pageInput,setPageInput]=useState('');
  const [full,setFull]=useState(target.location?.full??false), [guide,setGuide]=useState<'navigation'|'excerpts'|null>(target.location?.guide??null), [thumbs,setThumbs]=useState(false);
  const [excerpts,setExcerpts]=useState<ExcerptEntry[]>([]), [excerptRefresh,setExcerptRefresh]=useState(0);
  const [search,setSearch]=useState(false), [query,setQuery]=useState(''), [hits,setHits]=useState<Match[]>([]);
  const [searchStatus,setSearchStatus]=useState(''), [match,setMatch]=useState(-1);
  const [regionMode,setRegionMode]=useState(false), [selection,setSelection]=useState<DocumentSelection|null>(null);
  const [highlight,setHighlight]=useState<DocumentLocator|undefined>(target.location?.highlight??target.locator), [rubber,setRubber]=useState<PdfRegion|null>(null);
  const [aiMenu,setAiMenu]=useState(false), [range,setRange]=useState(false), [rangeStart,setRangeStart]=useState(1), [rangeEnd,setRangeEnd]=useState(1);
  const [operation,setOperation]=useState(false), [notice,setNotice]=useState('');
  const [area,setArea]=useState({width:640,height:600}), [parts,setParts]=useState<Record<number,DocumentPart>>({});
  const [visible,setVisible]=useState<number[]>([1]), [errors,setErrors]=useState<Record<number,string>>({});
  const root=useRef<HTMLElement>(null), scroll=useRef<HTMLDivElement>(null), searchInput=useRef<HTMLInputElement>(null);
  const positionRef=useRef(position), saved=useRef(''), firstJump=useRef<number|null>(null);
  positionRef.current=position;
  const current=useRef(true), alive=useRef(0);
  const positioned=useRef<DocumentLocator|Match|undefined>(target.location?.highlight);
  const drag=useRef<{page:number;x:number;y:number}|null>(null);
  const pending=useRef(new Set<number>()), heights=useRef(new Map<number,number>());
  const info=read?.info, pdf=info?.mime==='application/pdf', unitLabel=documentUnit(info?.mime ?? '');
  const pinned=target.source.kind==='asset', targetVersion=target.version;
  const unitName=(unit:number)=>t("第 {0} {1}", unit, t(unitLabel));

  useLayoutEffect(()=>{
    props.captureLocation?.(()=>{
      const position=positionRef.current, viewport=scroll.current;
      const unit=viewport?.querySelector<HTMLElement>(`[data-reader-unit="${position.unit}"]`);
      return {...target,version:info?.version??target.version,locator:undefined,
        location:{highlight:selection??highlight,position,top:Math.max(0,(viewport?.scrollTop??0)-(unit?.offsetTop??0)),left:viewport?.scrollLeft??0,full,guide}};
    });
  });

  useLayoutEffect(()=>{
    if (!active) return;
    root.current?.focus({preventScroll:true});
    const element=scroll.current;
    if (!element) return;
    const observer=new ResizeObserver(([entry])=>setArea({width:entry.contentRect.width,height:entry.contentRect.height}));
    observer.observe(element);
    return ()=>observer.disconnect();
  },[active]);

  useEffect(()=>{
    const generation=++alive.current;
    current.current=true;
    let leased:Source|undefined;
    const release=async(source:Source)=>{
      if (source.kind==='frozen') await window.morpho.asset({type:'release',projectId,source}).catch(()=>{});
    };
    async function load() {
      const frozen=await window.morpho.asset({type:'freeze',projectId,source:target.source,version:targetVersion});
      if (!frozen.ok || !frozen.value.source) throw new Error(frozen.ok?'原文不可用。':frozen.error);
      leased=frozen.value.source;
      if (alive.current!==generation) { await release(leased); return; }
      const result=await window.morpho.asset({type:'document',projectId,source:leased});
      if (!result.ok || !result.value.document) throw new Error(result.ok?'文档信息不可用。':result.error);
      const info=result.value.document;
      const reply=await window.morpho.asset({type:'readingPosition',projectId,source:target.source,version:info.version});
      if (alive.current!==generation) return;
      const position=target.location?.position ?? (reply.ok ? reply.value.readingPosition ?? initialPosition : initialPosition);
      const unit=target.locator ? locatorUnit(target.locator) : Math.min(info.total,position.unit);
      if (unit>info.total) throw new Error('指定阅读位置超出所读版本的范围。');
      firstJump.current=unit;
      setPosition({...position,unit});
      setVisible([unit]);
      setRead({source:leased,info});
    }
    void load().catch(error=>{if (alive.current===generation) setError(errorText(error));});
    return ()=>{
      current.current=false;
      alive.current++;
      if (leased) void release(leased);
    };
  },[projectId,target,targetVersion]);

  useEffect(()=>{
    if (!info) return;
    async function flush() {
      const position=positionRef.current, key=JSON.stringify(position);
      if (saved.current===key) return;
      const res=await window.morpho.asset({type:'readingPosition',projectId,source:target.source,version:info!.version,position}).catch(()=>null);
      if (res?.ok) saved.current=key;
    }
    registerFlush(flush);
    return ()=>{void flush();registerFlush(async()=>{});};
  },[info,projectId,target.source,registerFlush]);
  useEffect(()=>{
    if(!info || !active) return;
    const timer=setTimeout(()=>{
      const key=JSON.stringify(position);
      if (saved.current===key) return;
      void window.morpho.asset({type:'readingPosition',projectId,source:target.source,version:info.version,position})
        .then(result=>{if(result.ok)saved.current=key;}).catch(()=>{});
    },550);
    return ()=>clearTimeout(timer);
  },[position,info,projectId,target.source,active]);

  function jump(unit:number, focus?:DocumentLocator) {
    if (!info) return;
    const valid=Math.max(1,Math.min(info.total,unit));
    const element=scroll.current?.querySelector<HTMLElement>(`[data-reader-unit="${valid}"]`);
    if (element && scroll.current) scroll.current.scrollTop=element.offsetTop;
    setPosition(old=>({...old,unit:valid}));
    setVisible(old=>old.includes(valid)?old:[valid]);
    setPageInput('');
    positioned.current=undefined;
    setHighlight(focus?{...focus}:undefined);
  }
  useLayoutEffect(()=>{
    const unit=firstJump.current;
    if (!info||unit===null) return;
    if(target.location && !parts[unit] && !errors[unit])return;
    firstJump.current=null;
    const element=scroll.current?.querySelector<HTMLElement>(`[data-reader-unit="${unit}"]`);
    if (element && scroll.current) scroll.current.scrollTo({top:element.offsetTop+(target.location?.top??0),left:target.location?.left??0});
  },[info,target.location,parts,errors]);

  useEffect(()=>{
    if(!info || !active || !scroll.current) return;
    const observer=new IntersectionObserver(entries=>{
      setVisible(old=>{
        const next=new Set(old);
        for (const entry of entries) {
          const n=Number((entry.target as HTMLElement).dataset.readerUnit);
          if (entry.isIntersecting) next.add(n); else next.delete(n);
        }
        return [...next];
      });
    },{root:scroll.current,rootMargin:pdf?'350px 0px':'220px 0px'});
    scroll.current.querySelectorAll('[data-reader-unit]').forEach(node=>observer.observe(node));
    return ()=>observer.disconnect();
  },[info,active,pdf]);

  useEffect(()=>{
    if(!read || !active) return;
    const generation=alive.current, source=read.source, version=read.info.version;
    const need=[...new Set([position.unit,...visible])].sort((a,b)=>Math.abs(a-position.unit)-Math.abs(b-position.unit));
    const wanted=need.filter(unit=>!parts[unit]&&!pending.current.has(unit)&&!errors[unit]);
    const work=pdf?wanted.slice(0,Math.max(0,3-pending.current.size)):wanted.length&&!pending.current.size?[wanted[0]]:[];
    for(const unit of work) {
      pending.current.add(unit);
      const load=async()=>{
        const result=await window.morpho.asset({type:'read',projectId,source,version,start:unit,count:pdf?1:20,layout:pdf});
        if (!result.ok) throw new Error(result.error);
        const loaded=result.value.parts ?? [];
        // Display can continue a long unit beyond one IPC batch.
        const last=loaded.at(-1);
        if (last && last.text.length < (last.length ?? 0)) {
          let cursor=last.text.length;
          while (cursor < last.length! && generation===alive.current) {
            const continuation=await window.morpho.asset({type:'read',projectId,source,version,start:last.position,count:1,offset:cursor,layout:pdf});
            const part=continuation.ok?continuation.value.parts?.[0]:undefined;
            if(!part?.text.length) throw new Error('长单元未能继续读取。');
            last.text+=part.text;
            if(last.page && part.page) last.page.runs.push(...part.page.runs);
            cursor+=part.text.length;
          }
        }
        if(generation!==alive.current)return;
        setParts(old=>{
          const next={...old};
          for(const part of loaded) next[part.position]=part;
          if(pdf) {
            const nearest=Object.keys(next).map(Number).sort((a,b)=>Math.abs(a-positionRef.current.unit)-Math.abs(b-positionRef.current.unit));
            for(const n of nearest.slice(32))delete next[n];
          }
          return next;
        });
      };
      void load().catch(error=>{if(generation===alive.current)setErrors(old=>({...old,[unit]:errorText(error)}));})
        .finally(()=>pending.current.delete(unit));
    }
  },[read,active,visible,parts,errors,pdf,position.unit,projectId]);

  useEffect(()=>{
    if(!read||!search||!query.trim()||!active)return;
    let live=true;
    const needle=query.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const expression=new RegExp(needle,'giu');
    async function run() {
      const found:Match[]=[];
      let unit=1,offset=0,tail='',lastComplete=0;
      try {
        while(live) {
          const response=await window.morpho.asset({type:'read',projectId,source:read!.source,version:read!.info.version,start:unit,count:20,offset});
          if(!live)return;
          if(!response.ok)throw new Error(response.error);
          for(const part of response.value.parts ?? []) {
            const text=tail+part.text, base=(part.offset??0)-tail.length;
            for(const hit of text.matchAll(expression)) {
              if(hit.index+hit[0].length<=tail.length)continue;
              found.push({unit:part.position,from:base+hit.index,to:base+hit.index+hit[0].length});
              if(found.length>=20000) {
                setHits([...found]);setSearchStatus(`检索未完成。已匹配 ${found.length} 处，完整读至 ${lastComplete} ${unitLabel}。`);return;
              }
            }
            const complete=(part.offset??0)+part.text.length===part.length;
            tail=complete||query.trim().length===1?'':text.slice(-(query.trim().length-1));
            if(complete)lastComplete=part.position;
          }
          const next=response.value.next;
          setHits([...found]);
          setSearchStatus(next?`已检索 ${lastComplete} / ${read!.info.total} ${unitLabel}，找到 ${found.length} 处`:`共 ${found.length} 处`);
          if(!next)break;
          unit=next.unit;offset=next.offset;
        }
      } catch(error) {if(live)setSearchStatus(`检索未完成，已读 ${lastComplete} ${unitLabel}。 ${errorText(error)}`);}
    }
    const timer=setTimeout(()=>void run(),200);
    return()=>{live=false;clearTimeout(timer);};
  },[search,query,active,read,projectId,unitLabel]);

  useEffect(()=>{
    if (!read || guide!=='excerpts') return;
    let live=true;
    void window.morpho.asset({type:'excerpts',projectId,source:target.source,identity:target.identity??{},version:read.info.version})
      .then(result=>{
        if (!live) return;
        if(result.ok)setExcerpts(result.value.excerpts??[]);else setNotice(result.error);
      }).catch(error=>{if(live)setNotice(errorText(error));});
    return()=>{live=false;};
  },[read,guide,projectId,target,props.changeToken,excerptRefresh]);

  const activeHit=hits[match];
  useEffect(()=>{
    const destination=activeHit??highlight;
    if(!destination||positioned.current===destination)return;
    const targetUnit=activeHit?.unit ?? (highlight ? locatorUnit(highlight) : 0), viewport=scroll.current;
    if (!viewport || !parts[targetUnit]) return;
    const frame=requestAnimationFrame(()=>{
      const pagePoint=highlight&&'unit' in highlight&&highlight.pagePoint;
      const sheet=pagePoint&&viewport.querySelector<HTMLElement>(`[data-pdf-sheet="${targetUnit}"]`);
      const view=viewport.getBoundingClientRect();
      if(sheet&&pagePoint) {
        const box=sheet.getBoundingClientRect();
        viewport.scrollTop+=box.top+box.height*pagePoint.y-view.top-22;
        viewport.scrollLeft+=Math.max(0,box.left+box.width*pagePoint.x-view.left-22);
        positioned.current=destination;
        return;
      }
      const item=viewport.querySelector<HTMLElement>(`[data-reader-unit="${targetUnit}"] [data-reader-hit="active"]`);
      if (item) {
        const box=item.getBoundingClientRect();
        if(box.top<view.top || box.bottom>view.bottom)viewport.scrollTop+=box.top-view.top-32;
      }
      positioned.current=destination;
    });
    return()=>cancelAnimationFrame(frame);
  },[parts,highlight,activeHit]);

  function onScroll() {
    const viewport=scroll.current;
    if(!viewport||!info||firstJump.current!==null)return;
    let low=0,high=viewport.children.length-1;
    while(low<high) {
      const n=Math.ceil((low+high)/2);
      if((viewport.children[n] as HTMLElement).offsetTop<=viewport.scrollTop+24)low=n;else high=n-1;
    }
    const unit=low+1;
    setPosition(old=>old.unit===unit?old:{...old,unit});
  }
  function showSearch() {
    setSearch(true);
    requestAnimationFrame(()=>searchInput.current?.focus());
  }
  function nextMatch(delta:number) {
    if(!hits.length)return;
    const n=match<0?(delta<0?hits.length-1:0):(match+delta+hits.length)%hits.length;
    setMatch(n);setHighlight(undefined);jump(hits[n].unit);
  }
  function textSelection() {
    if (regionMode) return;
    const selected=window.getSelection();
    if(!selected?.rangeCount||selected.isCollapsed||!selected.toString().trim()) {setSelection(null);return;}
    const range=selected.getRangeAt(0);
    if(!scroll.current?.contains(range.startContainer)||!scroll.current?.contains(range.endContainer))return;
    const from=point(range.startContainer,range.startOffset,false),to=point(range.endContainer,range.endOffset,true);
    if (!from||!to) return;
    if (to.unit-from.unit>=maxSpan||selected.toString().length>16000) {
      setNotice(t("文字选区最多跨 8 个单元，共 16000 字符。"));setSelection(null);return;
    }
    setHighlight(undefined);setSelection({kind:'text',from,to});setNotice('');
  }
  function regionPoint(event:PointerEvent<HTMLDivElement>) {
    const box=event.currentTarget.getBoundingClientRect();
    return { page:Number(event.currentTarget.dataset.pdfSheet),x:Math.min(1,Math.max(0,(event.clientX-box.left)/box.width)),
      y:Math.min(1,Math.max(0,(event.clientY-box.top)/box.height)) };
  }
  function rectangle(event:PointerEvent<HTMLDivElement>) {
    if(!drag.current)return;
    const a=drag.current,b=regionPoint(event),x=Math.min(a.x,b.x),y=Math.min(a.y,b.y);
    return {page:a.page,x,y,width:Math.min(1-x,Math.abs(a.x-b.x)),height:Math.min(1-y,Math.abs(a.y-b.y))};
  }
  function ask(scope:DocumentScope) {
    if(!read||target.readOnly)return;
    if(scope.kind==='range'&&(!Number.isInteger(scope.start)||!Number.isInteger(scope.end)||scope.start<1||scope.end<scope.start||scope.end>read.info.total)) {
      setNotice(t("请输入有效的阅读范围。"));return;
    }
    const identity=target.identity;
    const added=props.onAsk([{key:crypto.randomUUID(),kind:'document', title:(target.name??read.info.name).slice(0,1000),
      ...(target.historicalObjectId ? {objectId:target.historicalObjectId,historical:true} as const : {}),
      revisionId:identity?.revisionId,instanceId:identity?.instanceId,
      assetId:pinned?target.source.id:undefined,fileId:pinned?identity?.fileId:target.source.id,
      isFixedRevision:pinned,documentMime:read.info.mime,documentScope:scope,documentVersion:read.info.version}]);
    if (added) {setAiMenu(false);setRange(false);setFull(false);setNotice(t("已带入 AI 输入。"));}
  }
  async function perform(type:'createExcerpt'|'copyDocumentSelection'|'openDocumentExternal') {
    if (!read || operation) return;
    const base={projectId,source:read.source,version:read.info.version};
    let request:AssetRequest;
    if(type==='openDocumentExternal')request={...base,type};
    else {
      if(!selection)return;
      request=type==='createExcerpt'?{...base,type,selection,identity:target.identity??{},anchor:props.anchor()}:{...base,type,selection};
    }
    setOperation(true);setNotice('');
    try {
      const res=await window.morpho.asset(request);
      if (!current.current) return;
      if (!res.ok) {setNotice(res.error);return;}
      setNotice(res.value.notice??'');
      if (type==='createExcerpt') {setExcerptRefresh(n=>n+1);clearSelection();}
    } catch(error) {if(current.current)setNotice(errorText(error));}
    finally {if(current.current)setOperation(false);}
  }
  function clearSelection() {
    if(scroll.current?.contains(window.getSelection()?.anchorNode??null)) window.getSelection()?.removeAllRanges();
    drag.current=null;setSelection(null);setRubber(null);setHighlight(undefined);
  }
  function closeSearch() {
    setSearch(false);setQuery('');setHits([]);setMatch(-1);setSearchStatus('');root.current?.focus({preventScroll:true});
  }
  function onKey(event:KeyboardEvent<HTMLElement>) {
    event.stopPropagation();
    if(event.nativeEvent.isComposing || event.keyCode===229 || event.defaultPrevented)return;
    const key=event.key.toLowerCase();
    if(!isEditableTarget(event.target) && matchesShortcut(event.nativeEvent,'back',props.shortcuts)){
      event.preventDefault();props.onBack();return;
    }
    if((event.ctrlKey||event.metaKey)&&key==='f'){event.preventDefault();showSearch();return;}
    if((event.ctrlKey||event.metaKey)&&key==='c'&&selection&&!(event.target as HTMLElement).closest('input')) {
      event.preventDefault();void perform('copyDocumentSelection');return;
    }
    if (event.target===root.current && event.key==='ArrowUp') {event.preventDefault();scroll.current?.scrollBy(0,-42);return;}
    if (event.target===root.current && event.key==='ArrowDown') {event.preventDefault();scroll.current?.scrollBy(0,42);return;}
    if(event.key!=='Escape')return;
    event.preventDefault();
    const popup=root.current?.querySelector('details[open]');
    if (popup) popup.removeAttribute('open');
    else if (range) setRange(false);
    else if(aiMenu)setAiMenu(false);
    else if(selection||rubber||highlight)clearSelection();
    else if(search)closeSearch();
    else props.onClose();
  }

  const currentScope:DocumentScope={kind:'range',start:position.unit,end:position.unit};
  const visibleUnits=new Set([position.unit,...visible]);
  const currentVersion=info?.version;
  const groupHits=new Map<number,Match[]>();
  for(const hit of hits) {
    const values=groupHits.get(hit.unit);
    if(values)values.push(hit);else groupHits.set(hit.unit,[hit]);
  }
  const highlightRange=highlight&&'kind' in highlight&&highlight.kind==='text'?highlight:undefined;
  function scale(part:DocumentPart) {
    if(!part.page)return position.zoom;
    const width=Math.max(120,area.width-32)/part.page.width;
    return position.fit==='manual'?position.zoom:position.fit==='width'?width:Math.min(width,Math.max(140,area.height-60)/part.page.height);
  }
  return <aside className={'m-document-reader'+(full?' is-full':'')} data-testid="document-reader" data-focus-panel
    tabIndex={-1} ref={root} onKeyDown={onKey} aria-label={t("文档阅读器")}>
    <header className="m-document-header">
      <button aria-pressed={!!guide} onClick={()=>setGuide(guide?null:'navigation')}>{t("导览")}</button>
      <strong title={target.name??info?.name}>{target.name??info?.name??t("文档阅读器")}</strong>
      {info&&<small title={info.version}>{formatName(info.mime)} · {pinned?t("固定版本"):t("文件版本")} {info.version.slice(0,8)}</small>}
      <button onClick={()=>setFull(!full)}>{full?t("返回分屏"):t("全屏")}</button>
      <button onClick={props.onClose}>{t("关闭查看")}</button>
    </header>
    {error&&<div className="m-document-feedback" role="alert">
      {error} {target.fromSearch&&t("请重新搜索以定位当前版本。")} <button onClick={()=>props.onRefresh(position.unit)}>{t("重新读取")}</button>
      {!pinned&&<><button onClick={()=>void window.morpho.asset({type:'chooseRelink',projectId,fileId:target.source.id})
        .then(r=>{if(!r.ok)setNotice(r.error);else if(!r.value.cancelled)props.onRefresh(position.unit);}).catch(e=>setNotice(errorText(e)))}>{t("重新关联")}</button>
        <button onClick={()=>void window.morpho.asset({type:'resourceShell',projectId,action:'open',target:{kind:'file',id:target.source.id}})
          .then(r=>{if(!r.ok)setNotice(r.error);}).catch(e=>setNotice(errorText(e)))}>{t("外部打开")}</button></>}
    </div>}
    {props.changed&&<div className="m-document-feedback" role="status">{t("原文件已有变更，当前阅读使用打开时的字节。")}{' '} <button onClick={()=>props.onRefresh(position.unit)}>{t("同步文件新版")}</button></div>}
    {!read&&!error&&<p role="status" className="m-document-feedback">{t("正在打开原文…")}</p>}
    {info&&<div className="m-document-tools">
      <button aria-label={t("上一{0}", t(unitLabel))} disabled={position.unit<=1} onClick={()=>jump(position.unit-1)}>‹</button>
      <form onSubmit={e=>{e.preventDefault();jump(Number(pageInput)||position.unit);}}>
        <input aria-label={pdf?t("页码"):t("{0}号", t(unitLabel))} type="number" min={1} max={info.total} value={pageInput||position.unit}
          onChange={e=>setPageInput(e.target.value)}/> <span>/ {info.total} {t(unitLabel)}</span>
      </form>
      <button aria-label={t("下一{0}", t(unitLabel))} disabled={position.unit>=info.total} onClick={()=>jump(position.unit+1)}>›</button>
      <button aria-pressed={search} onClick={()=>search?closeSearch():showSearch()}>{t("搜索")}</button>
      {!target.readOnly&&<button aria-expanded={aiMenu} onClick={()=>{setAiMenu(!aiMenu);setRange(false);}}>{t("问 AI ▾")}</button>}
      {pdf&&<button aria-pressed={regionMode} onClick={()=>{clearSelection();setRegionMode(!regionMode);}}>{regionMode?t("选择文字"):t("区域截图")}</button>}
      <details className="m-document-options"><summary>{t("阅读选项")}</summary><div>
        <button onClick={()=>{const part=parts[position.unit];setPosition(old=>({...old,fit:'manual',zoom:Math.max(.25,(part?scale(part):old.zoom)/1.2)}));}}>{t("缩小")}</button>
        <button onClick={()=>{const part=parts[position.unit];setPosition(old=>({...old,fit:'manual',zoom:Math.min(4,(part?scale(part):old.zoom)*1.2)}));}}>{t("放大")}</button>
        <button onClick={()=>setPosition(old=>({...old,fit:'width',zoom:1}))}>{t("适应宽度")}</button>
        {pdf&&<button onClick={()=>setPosition(old=>({...old,fit:'page'}))}>{t("适应页面")}</button>}
        <button disabled={operation} onClick={()=>void perform('openDocumentExternal')}>{t("外部打开")}</button>
      </div></details>
    </div>}
    {search&&<form className="m-document-tools" onSubmit={e=>{e.preventDefault();nextMatch(1);}}>
      <input aria-label={t("文内搜索")} ref={searchInput} value={query} maxLength={240} onChange={e=>{
        setQuery(e.target.value);setHits([]);setMatch(-1);setSearchStatus(e.target.value.trim()?'正在检索…':'');
      }}/>
      <button type="button" disabled={!hits.length} onClick={()=>nextMatch(-1)}>{t("上一处")}</button>
      <button className="m-btn-sm" disabled={!hits.length}>{t("下一处")}</button>
      <small role="status">{match>=0&&`${match+1} · `}{searchStatus}</small>
      <button type="button" onClick={closeSearch}>{t("关闭搜索")}</button>
    </form>}
    {aiMenu&&info&&<div className="m-document-tools" aria-label={t("文档 AI 范围")}>
      <button onClick={()=>ask(currentScope)}>{t("当前{0}", t(unitLabel))}</button>
      {pdf&&<button onClick={()=>ask({...currentScope,visual:true})}>{t("当前页像素")}</button>}
      <button onClick={()=>{setRange(!range);setRangeStart(position.unit);setRangeEnd(position.unit);}}>{t("指定范围")}</button>
      <button onClick={()=>ask({kind:'whole'})}>{t("整份文档")}</button>
      {range&&<form onSubmit={event=>{event.preventDefault();ask({kind:'range',start:rangeStart,end:rangeEnd});}}>
        <label>{t("起始{0}", t(unitLabel))} <input type="number" min={1} max={info.total} value={rangeStart} onChange={e=>setRangeStart(Number(e.target.value))}/></label>
        <label>{t("结束{0}", t(unitLabel))} <input type="number" min={1} max={info.total} value={rangeEnd} onChange={e=>setRangeEnd(Number(e.target.value))}/></label>
        <button>{t("带入范围")}</button>
      </form>}
    </div>}
    {selection&&info&&<div className="m-document-tools m-document-selection" aria-label={t("选区操作")}>
      <small>{scopeLabel(selection,info.mime)}</small>
      {!target.readOnly&&<button disabled={operation} onClick={()=>void perform('createExcerpt')}>{t("摘录到画布")}</button>}
      {!target.readOnly&&<button disabled={operation} onClick={()=>ask(selection)}>{t("问 AI")}</button>}
      <button disabled={operation} onClick={()=>void perform('copyDocumentSelection')}>{t("复制")}</button>
      <button onClick={clearSelection}>{t("取消选区")}</button>
    </div>}
    {notice&&<p role="status" className="m-document-feedback">{notice}</p>}
    {info?.notice&&<p className="m-document-feedback m-muted">{info.notice}</p>}
    <div className="m-document-body">
      {guide&&read&&<nav className="m-document-guide" aria-label={t("阅读导览")}>
        <div className="m-tabs"><button aria-pressed={guide==='navigation'} onClick={()=>setGuide('navigation')}>{t("导航")}</button>
          <button aria-pressed={guide==='excerpts'} onClick={()=>setGuide('excerpts')}>{t("摘录")}</button></div>
        {guide==='navigation'&&<>
          {read.info.outline.length>0&&<button onClick={()=>setThumbs(!thumbs)}>
            {pdf?(thumbs?t("查看书签"):t("页面缩略图")):(thumbs?t("查看章节"):t("查看{0}", (unitLabel==='段'?'段落':unitLabel)))}
          </button>}
          {!thumbs&&read.info.outline.length>0?read.info.outline.map((entry,i)=><button key={i} style={{paddingInlineStart:8+entry.depth*10}} onClick={()=>jump(entry.unit,{unit:entry.unit,pagePoint:entry.pagePoint})}>
            {entry.title} · {unitName(entry.unit)}</button>):Array.from({length:read.info.total},(_,i)=><button key={i} onClick={()=>jump(i+1)} aria-current={position.unit===i+1?'location':undefined}>
            {pdf&&Math.abs(i+1-position.unit)<=5&&<img loading="lazy" alt="" src={materialUrl(projectId,read.source,'thumb',i+1)??undefined}/>}
            {unitName(i+1)}{parts[i+1]?.title&&' · '+parts[i+1].title}</button>)}
        </>}
        {guide==='excerpts'&&(!excerpts.length?<p className="m-muted">{t("暂无摘录。")}</p>:excerpts.map(item=><div key={item.objectId}>
          <button onClick={()=>{
            if(item.excerpt.version===currentVersion) {clearSelection();setMatch(-1);jump(locatorUnit(item.excerpt.selection),item.excerpt.selection);}
            else props.onOpen(originalDocument(item.excerpt));
          }}>{item.title} · {scopeLabel(item.excerpt.selection,item.excerpt.mime)}</button>
          <small>{item.excerpt.version===currentVersion?t("当前所读版本"):t("历史版本")} {item.excerpt.version.slice(0,8)}</small>
          <button onClick={()=>props.onLocate(item)}>{item.placement==='visible'?t("定位画布"):item.placement==='hidden'?t("已隐藏 · 查看"):t("未摆放 · 查看")}</button>
        </div>))}
      </nav>}
      <div className="m-document-scroll" tabIndex={0} ref={scroll} onScroll={onScroll}
        onPointerUp={textSelection} onKeyUp={event=>{if(event.shiftKey)textSelection();}}>
        {read&&Array.from({length:read.info.total},(_,index)=>{
          const unit=index+1, part=parts[unit], shown=visibleUnits.has(unit), localHits=groupHits.get(unit)??[];
          const anchored=highlightRange&&unit>=highlightRange.from.unit&&unit<=highlightRange.to.unit?
            {unit,from:unit===highlightRange.from.unit?highlightRange.from.offset:0,to:unit===highlightRange.to.unit?highlightRange.to.offset:Infinity}
            :highlight&&'unit' in highlight&&unit===highlight.unit&&highlight.offset!==undefined?
              {unit,from:highlight.offset,to:highlight.offset+1}:undefined;
          const display=anchored?[anchored]:localHits, focus=anchored??activeHit;
          const region=[rubber,selection?.kind==='region'?selection.region:undefined,highlight&&'kind' in highlight&&highlight.kind==='region'?highlight.region:undefined]
            .find((item):item is PdfRegion=>!!item&&item.page===unit);
          return <section key={unit} data-reader-unit={unit} aria-label={unitName(unit)}
            ref={el=>{if(el&&shown&&part){const box=el;requestAnimationFrame(()=>{if(box.isConnected)heights.current.set(unit,box.offsetHeight);});}}}
            className="m-document-unit" style={!shown||!part?{minHeight:heights.current.get(unit)??(pdf?Math.round(area.height*.82):80)}:undefined}>
            {shown&&<>{errors[unit]?<p role="alert">{errors[unit]} <button onClick={()=>setErrors(old=>({...old,[unit]:''}))}>{t("重试")}</button></p>:
              !part?<small className="m-muted">{unitName(unit)} {' '}{t("· 正在读取…")}</small>:part.page?
              <><small>{unitName(unit)}</small><PdfSheet part={part} src={materialUrl(projectId,read.source,'page',unit)!}
                scale={scale(part)} hits={display} focus={focus} region={region} regionMode={regionMode}
                onStart={event=>{
                  if(!regionMode||event.button!==0)return;
                  event.preventDefault();clearSelection();drag.current=regionPoint(event);event.currentTarget.setPointerCapture(event.pointerId);
                }} onMove={event=>{const area=rectangle(event);if(area)setRubber(area);}}
                onEnd={event=>{
                  const selected=rectangle(event);drag.current=null;setRubber(null);
                  if(event.type==='pointercancel'||!selected)return;
                  const bounds=event.currentTarget.getBoundingClientRect();
                  if(selected.width*bounds.width>=5&&selected.height*bounds.height>=5)setSelection({kind:'region',region:selected});
                }}/></>:
              <><small>{unitName(unit)}</small>
              <div className={'m-document-text'+(part.title?' is-heading':'')} data-reader-offset={0} style={{fontSize:`${1.08*position.zoom}rem`}}>
                {part.noText?<span className="m-muted">{t("无可读文字")}</span>:markup(part.text,0,display,focus)}</div></>}</>}
          </section>;
        })}
      </div>
    </div>
  </aside>;
}
