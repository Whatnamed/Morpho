import { setImmediate as yieldToHost } from 'node:timers/promises';
import type { AssetService } from '../assets/service';
import type { MemoryService } from '../memory/service';
import type { ProjectService } from '../projects/service';
import { materialSource, type Source } from '../../shared/assets';
import { documentMime, DocumentMime } from '../../shared/documents';
import type { SearchCategory, SearchHit, SearchRequest, SearchResponse, SearchTarget } from '../../shared/search';
import { presentationOrder } from '../workspace/presentation';
import { presentationSubject } from '../../shared/canvas-placement';
import { transaction } from '../storage/database';
import { fragments, literal, matchTerms, words, type DocumentIndex } from './text';

type Project = ReturnType<ProjectService['context']>;
type SearchSource = Exclude<Source, { kind: 'frozen' }>;
type Entry = { target: SearchTarget; categories: SearchCategory[]; title: string; detail?: string; agent: boolean };
type Record = { stamp: string; text: string[]; entries: Entry[] };
type Document = { stamp: string; source: SearchSource; mime: DocumentMime|'text/html'; entries: Entry[];
  observed?: { bytes: number; mtime: number; ctime?: number } };
type Cached = { observation: string; state: 'pending' | 'failed' | DocumentIndex['state']; version: string | null };
type State = { stop: AbortController; dirty: boolean; scanning: boolean; scanError?: string; error?: string;
  records: Map<string, Record>; documents: Map<string, Document>; cache: Map<string, Cached>; run?: Promise<void>; generation:number };
type Match = { source: string; unit: number; offset: number; body: string; score: number };
const documentKey = (source: SearchSource) => `${source.kind}:${source.id}`;
const cacheFormat = '1';

function dropSource(db: Project['db'], source: string) {
  db.prepare(`INSERT INTO search_substrings(search_substrings,rowid,body)
    SELECT 'delete',id,body FROM search_fragments WHERE source=?`).run(source);
  db.prepare('DELETE FROM search_terms WHERE rowid IN (SELECT id FROM search_fragments WHERE source=?)').run(source);
  db.prepare('DELETE FROM search_fragments WHERE source=?').run(source);
  db.prepare('DELETE FROM search_documents WHERE source=?').run(source);
}

function insertParts(db: Project['db'], source: string, parts: DocumentIndex['parts']) {
  const fragment = db.prepare('INSERT INTO search_fragments(source,unit,offset,body) VALUES (?,?,?,?)');
  const term = db.prepare('INSERT INTO search_terms(rowid,words,short) VALUES (?,?,?)');
  const substring = db.prepare('INSERT INTO search_substrings(rowid,body) VALUES (?,?)');
  for (const part of parts) {
    const id = fragment.run(source, part.unit, part.offset, part.body).lastInsertRowid;
    term.run(id, part.words, part.short);
    substring.run(id, part.body);
  }
}

function remember(db: Project['db'], key: string, value: Cached) {
  db.prepare(`INSERT INTO search_documents VALUES (?,?,?,?) ON CONFLICT(source) DO UPDATE SET
    observation=excluded.observation, version=excluded.version, state=excluded.state`).run(key,value.observation,value.version,value.state);
}

function matchText(query: string, text: string) {
  const exact = new RegExp(literal(query), 'iu').exec(text);
  if (exact) return exact;
  for (const word of words(query).sort((a,b)=>b.length-a.length)) {
    const match = new RegExp(literal(word), 'iu').exec(text);
    if (match) return match;
  }
}

export class SearchService {
  private states = new WeakMap<Project, State>();
  constructor(private projects: ProjectService, private assets: AssetService, private memory: MemoryService) {
    const invalidate = (projectId: string) => {
      const p = projects.connections().find(connection => connection.info.id === projectId);
      const state = p && this.states.get(p);
      if (p && state && !state.stop.signal.aborted) { state.dirty = true; this.schedule(p, state); }
    };
    projects.subscribe(change => invalidate(change.projectId));
    memory.subscribe(change => invalidate(change.projectId));
  }

  track(p: Project) {
    const running = this.states.get(p);
    if (running) return running;
    const state: State = { stop: new AbortController(), dirty: true, scanning: true,
      records: new Map(), documents: new Map(), cache: new Map(),generation:0 };
    this.states.set(p, state);
    this.schedule(p, state);
    return state;
  }

  async close(p: Project) {
    const state = this.states.get(p);
    if (!state) return;
    state.stop.abort();
    await state.run;
    this.states.delete(p);
  }

  private sync(p: Project, state: State) {
    if (!state.dirty) return;
    const records = new Map<string, Record>(), documents = new Map<string, Document>();
    const add = (key: string, stamp: string, entry: Entry, text: string[]) => {
      const prior = records.get(key);
      if (prior) prior.entries.push(entry);
      else records.set(key, { stamp: `${cacheFormat}:${stamp}`, entries: [entry], text });
    };
    const files = this.assets.projectFiles(p), filesById = new Map(files.map(file => [file.id, file]));
    const observations = new Map(p.db.prepare('SELECT file_id,ctime FROM file_observations').all().map(row=>[row.file_id,Number(row.ctime)]));
    const fixed = p.db.prepare(`SELECT a.sha256,a.mime,a.path,f.id AS fileId FROM located_assets a
      LEFT JOIN active_project_files f ON f.path=a.path WHERE a.id=?`);
    const addDocument = (raw: SearchSource, entry: Entry) => {
      const source = raw.kind === 'file' ? { kind: 'file' as const, id: p.workspace.fileIdentity(raw.id) } : raw;
      const key = documentKey(source), existing = documents.get(key);
      if (existing) { existing.entries.push(entry); return; }
      const file = source.kind === 'file' ? filesById.get(source.id) : undefined;
      const asset = source.kind === 'asset' ? fixed.get(source.id) : undefined;
      const mime = file ? documentMime(file.type) : asset?.mime==='text/html' ? asset.mime : DocumentMime.safeParse(asset?.mime).data;
      if (!mime || file?.status === 'missing') return;
      const observed = file && { bytes: file.bytes, mtime: file.mtime, ctime: observations.get(file.id) };
      const assetFile = filesById.get(String(asset?.fileId));
      const stamp = JSON.stringify([cacheFormat, mime, file?.path, observed, asset?.sha256, asset?.path,
        assetFile?.status, assetFile?.mtime, assetFile && observations.get(assetFile.id)]);
      documents.set(key, { source, mime, stamp, observed, entries: [entry] });
    };

    for (const file of files) {
      const target = { kind:'file', fileId:file.id, state:file.status } as const;
      const delivery = /^deliverables\//i.test(file.path) && /^(html?|svg)$/i.test(file.type);
      const entry: Entry = { target, categories: delivery ? ['delivery','resources'] : ['resources'], title:file.name, detail:file.path, agent:true };
      add(`name:${file.id}`, JSON.stringify([file.name,file.path]), entry,[file.name,file.path]);
      if (file.status !== 'missing') addDocument({ kind:'file', id:file.id },entry);
    }

    const canvas = p.workspace.canvas(), nodes = new Map<string, typeof canvas.nodes>();
    for (const node of canvas.nodes) {
      const key = `${node.objectId}:${node.revisionId}`;
      const placements = nodes.get(key);
      if (placements) placements.push(node);
      else nodes.set(key, [node]);
    }
    const sectionNames = new Map((canvas.groups ?? []).filter(group=>group.kind==='section'&&!group.removed).map(group=>[group.id,group.title]));
    const discoverable = new Set(p.db.prepare('SELECT id FROM discoverable_objects').all().map(row=>row.id));
    const generated = new Map(p.db.prepare(`SELECT r.objectId,r.revisionId,s.operationId FROM image_results r
      JOIN image_attempts a ON a.id=r.attemptId JOIN image_slots s ON s.id=a.slotId`).all().map(row=>[row.objectId,row]));
    const exploration = new Map((canvas.exploration ?? []).flatMap(batch=>batch.items.map(item=>[item.objectId,batch] as const)));

    function objectEntry(objectId: string, revisionId: string, kind: Extract<SearchTarget,{kind:'object'}>['objectKind'],
      title: string, text: string, previouslyPlaced: boolean, main: boolean, source: SearchSource | null) {
      const key = `${objectId}:${revisionId}`, placements = nodes.get(key) ?? [];
      const preferred = (items: typeof placements): (typeof placements)[number] | undefined => items.find(n=>!n.hidden) ?? items[0];
      const ordinary = preferred(placements.filter(n=>!n.fixedRevisionId)), fixed = preferred(placements.filter(n=>!!n.fixedRevisionId));
      const node = ordinary && !ordinary.hidden ? ordinary : preferred(placements);
      const generatedResult = generated.get(objectId);
      const operationId = generatedResult && (main || generatedResult.revisionId===revisionId) ? String(generatedResult.operationId) : undefined;
      const batchId = exploration.get(objectId)?.id;
      const entryFor = (placement: typeof node, canvasOnly = false): Entry => {
        const state = placement ? placement.hidden ? 'hidden' : 'visible' : previouslyPlaced ? 'removed' : 'unplaced';
        const categories: SearchCategory[] = [kind==='deliverable'?'delivery':batchId?'exploration':placement?'canvas':'resources'];
        if (placement && !categories.includes('canvas')) categories.push('canvas');
        if (main && state!=='hidden' && (state!=='unplaced' || !batchId) && !canvasOnly && !categories.includes('resources')) categories.push('resources');
        const target: SearchTarget = { kind:'object', objectId, revisionId, objectKind:kind, instanceId:placement?.instanceId,
          fixed:!!placement?.fixedRevisionId, operationId,batchId,state };
        const section = placement?.sectionId && sectionNames.get(placement.sectionId);
        return {target,categories,title,detail:section || undefined,
          agent:state!=='hidden' && (!!batchId || discoverable.has(objectId))};
      };
      const entry = entryFor(node);
      add(`object:${key}`, revisionId, entry, [title,text]);
      if (kind!=='document' && kind!=='deliverable') return;
      const ordinarySource = ordinary && materialSource(ordinary.primaryAsset,ordinary.primaryFile?.id);
      const fixedSource = fixed && materialSource(fixed.primaryAsset,undefined,true);
      // An adopted asset can back both kinds of placement; show that source only once.
      if (ordinarySource && fixedSource && documentKey(ordinarySource)===documentKey(fixedSource)) {
        addDocument(ordinarySource,entry);
      } else {
        if (ordinarySource) addDocument(ordinarySource,entryFor(ordinary));
        if (fixedSource) addDocument(fixedSource,entryFor(fixed,kind==='document' && !!ordinary));
        if (!node && source) addDocument(source,entry);
      }
    }

    for (const content of canvas.contents) {
      const source = materialSource(content.primaryAsset,content.primaryFile?.id);
      objectEntry(content.objectId,content.headRevisionId,content.kind,content.title,content.text,!!content.previouslyPlaced,true,source);
    }
    const headIds = new Set(canvas.contents.map(content=>content.headRevisionId));
    for (const placements of nodes.values()) {
      const node = placements[0];
      if (!headIds.has(node.revisionId)) objectEntry(node.objectId,node.revisionId,node.kind,node.content.title,node.content.text,true,false,null);
    }
    for (const group of canvas.groups??[]) {
      if(group.kind!=='section'||group.removed)continue;
      const {id:sectionId,title,delivery}=group;
      add(`section:${sectionId}`, JSON.stringify([title,delivery]),
        { target:{kind:'section',sectionId}, categories:delivery?['delivery','canvas']:['canvas'],title,agent:true },
        delivery?[title,'交付区 Delivery section']:[title]);
    }
    for(const {id,target} of presentationOrder(p)) {
      const subject=presentationSubject(canvas,target);
      if(!subject)continue;
      add('presentation:'+id,subject.title,{target:{kind:'presentation',stepId:id,target},categories:['delivery'],
        title:subject.title,agent:false},[subject.title,'画布演示 Canvas presentation']);
    }
    for (const batch of canvas.exploration ?? []) if (batch.items.length || batch.images.length) {
      add(`exploration:${batch.id}`,batch.title,{target:{kind:'exploration',batchId:batch.id},
        categories:['exploration'],title:batch.title,agent:true},[batch.title]);
    }
    const memory = this.memory.get(p.info.id);
    if (memory.revisionId) add('memory',memory.revisionId,{ target:{kind:'memory', revisionId:memory.revisionId,
      version:memory.version,start:0,end:0}, categories:['memory'],title:'项目记忆',agent:true },[memory.content]);

    const cache = new Map(p.db.prepare('SELECT * FROM search_documents').all().map(row=>[String(row.source),row as unknown as Cached]));
    const removed = [...cache].filter(([key, value]) => value.observation !== (records.get(key) ?? documents.get(key))?.stamp);
    const added = [...records].filter(([key, record]) => cache.get(key)?.observation !== record.stamp);
    if (removed.length || added.length) transaction(p.db, () => {
      for (const [key] of removed) { dropSource(p.db,key); cache.delete(key); }
      for (const [key, record] of added) {
        insertParts(p.db,key,record.text.flatMap((part,i)=>fragments(part,-i-1)));
        const value: Cached = { observation:record.stamp, state:'complete', version:null };
        remember(p.db,key,value);
        cache.set(key,value);
      }
    });
    state.cache = cache;
    state.records = records;
    state.documents = documents;
    state.dirty = false;
  }

  private schedule(p: Project, state: State) {
    if (state.run) return;
    state.run = (async () => {
      await yieldToHost();
      const { signal } = state.stop;
      if (signal.aborted) return;
      while (!signal.aborted && this.projects.context(p.info.id) === p) {
        if (state.scanning) {
          try { await this.assets.scan(p.info.id); state.scanError = undefined; }
          catch { state.scanError = '文件扫描未完成，可刷新资源或重新索引。'; }
          state.scanning = false;
          state.dirty = true;
          if (signal.aborted) return;
        }
        this.sync(p,state);
        const next = [...state.documents].find(([key])=>!state.cache.get(key)?.state || state.cache.get(key)?.state==='pending');
        if (!next) break;
        const [key, doc] = next;
        const generation=state.generation;
        let extracted: DocumentIndex | undefined, failure: Cached['state'] = 'failed';
        try { extracted = await this.assets.indexDocument(p,doc.source,doc.mime,signal,doc.observed); }
        catch (error) {
          if (/上限|预算/.test(String(error))) failure = 'budget';
        }
        if (signal.aborted || this.projects.context(p.info.id)!==p) break;
        this.sync(p,state);
        if (state.generation!==generation || state.documents.get(key)?.stamp !== doc.stamp) continue;
        const value: Cached = { observation:doc.stamp, state:extracted?.state ?? failure, version:extracted?.version ?? null };
        transaction(p.db,()=>{
          dropSource(p.db,key);
          remember(p.db,key,{...value,state:'pending'});
        });
        const parts = extracted?.parts ?? [];
        for (let start=0; start<parts.length; start+=64) {
          await yieldToHost();
          if (signal.aborted || this.projects.context(p.info.id)!==p) return;
          this.sync(p,state);
          if (state.generation!==generation || state.documents.get(key)?.stamp !== doc.stamp) break;
          transaction(p.db,()=>insertParts(p.db,key,parts.slice(start,start+64)));
        }
        if (state.generation!==generation || state.documents.get(key)?.stamp !== doc.stamp) continue;
        remember(p.db,key,value);
        state.cache.set(key,value);
      }
      state.error = undefined;
    })().catch(()=>{ state.error = '搜索索引暂不可用，请重新索引。'; }).finally(()=>{ state.run = undefined; });
  }

  async request(input: SearchRequest, agent = false): Promise<SearchResponse> {
    const empty = { hits:[], pending:0, incomplete:0, scanning:false } satisfies SearchResponse;
    try {
      const p = this.projects.context(input.projectId);
      if (p.background) return { ...empty,error:'请先打开项目。' };
      const state = this.track(p);
      if (state.stop.signal.aborted) return empty;
      if (input.rebuild && !agent) {
        transaction(p.db,()=>p.db.exec(`DELETE FROM search_terms;
          INSERT INTO search_substrings(search_substrings) VALUES ('delete-all'); DELETE FROM search_fragments; DELETE FROM search_documents;`));
        state.generation++;
        state.dirty=true;state.scanning=true;
        this.schedule(p,state);
      }
      this.sync(p,state);
      const relevant = [...state.documents].filter(([,doc])=>doc.entries.some(entry=>
        (!agent || entry.agent) && (!input.category || entry.categories.includes(input.category))));
      const pending = relevant.filter(([key])=>!state.cache.has(key)||state.cache.get(key)?.state==='pending').length;
      const incomplete = relevant.filter(([key])=>['budget','failed'].includes(state.cache.get(key)?.state ?? '')).length;
      const hits = input.query ? this.query(p,state,input,agent) : [];
      return { hits, pending, incomplete, scanning:state.scanning, error:state.error ?? state.scanError };
    } catch { return { ...empty,error:'搜索索引暂不可用，请重新索引。' }; }
  }

  private query(p: Project, state: State, {query, category, limit = 24}: SearchRequest, agent: boolean) {
    const db = p.db, term = matchTerms(query), matches: Array<Match & { id:number }> = [];
    if (term) matches.push(...db.prepare(`SELECT f.*, bm25(search_terms,1.0,0.2) AS score FROM search_terms
      JOIN search_fragments f ON f.id=search_terms.rowid WHERE search_terms MATCH ? ORDER BY score,f.id LIMIT 1200`).all(term) as unknown as typeof matches);
    if (Array.from(query).length >= 3) matches.push(...db.prepare(`SELECT f.*, 0 AS score FROM search_substrings
      JOIN search_fragments f ON f.id=search_substrings.rowid WHERE search_substrings MATCH ? ORDER BY f.id LIMIT 1200`)
      .all(`"${query.replaceAll('"','""')}"`) as unknown as typeof matches);
    else matches.push(...db.prepare(`SELECT f.*, 0 AS score FROM (SELECT * FROM search_fragments ORDER BY id LIMIT 6000) f
      WHERE f.body LIKE ? ESCAPE char(92) LIMIT 1200`).all(`%${query.replace(/[\\%_]/g,'\\$&')}%`) as unknown as typeof matches);

    const hits: Array<{ hit: SearchHit; rank: number; key: string; document: boolean }> = [];
    const shown = new Set<number>();
    for (const match of matches) {
      if (shown.has(match.id)) continue;
      shown.add(match.id);
      const doc = state.documents.get(match.source), cached = state.cache.get(match.source);
      if (doc && (!cached?.version || !['complete','budget'].includes(cached.state) || state.scanning && doc.source.kind==='file')) continue;
      const entries = doc?.entries ?? state.records.get(match.source)?.entries ?? [];
      const found = matchText(query,match.body);
      if (!found) continue;
      const start = match.offset + found.index, end = start + found[0].length;
      const snippet = match.body.slice(Math.max(0,found.index-55),found.index+found[0].length+90).trim();
      for (const entry of entries) {
        if (agent && !entry.agent || category && !entry.categories.includes(category)) continue;
        let target = entry.target, document: SearchHit['document'];
        if (target.kind==='memory') target = {...target,start,end};
        if (doc && doc.mime!=='text/html' && cached?.version) document = { source:doc.source, version:cached.version, mime:doc.mime,
          locator:{ kind:'text',from:{unit:match.unit,offset:start},to:{unit:match.unit,offset:end} } };
        if (target.kind==='file') target = {...target,body:state.cache.get(`file:${target.fileId}`)?.state ??
          (state.documents.has(`file:${target.fileId}`)?'pending':undefined)};
        if (category==='resources' && !document && target.kind==='object' && target.state==='visible') target = {...target,instanceId:undefined};
        const key = target.kind==='object' ? `${target.objectId}:${target.revisionId}` : target.kind==='file' ? target.fileId :
          target.kind==='presentation' ? target.stepId : target.kind==='section' ? target.sectionId : target.kind==='exploration' ? target.batchId : target.revisionId;
        const rank = (new RegExp(literal(query),'iu').test(entry.title) ? -10 : 0) +
          (found[0].length === query.length ? -2 : 0) + (match.unit===-1 && target.kind!=='memory' ? -1 : 0) + Math.max(-1,match.score/100);
        const hit: SearchHit = { id:`${key}:${match.source}:${match.unit}:${start}`, category:category??entry.categories[0],
          title:entry.title,snippet,detail:entry.detail,target,document };
        hits.push({hit,rank,key:document?`${match.source}:${cached?.version}:${match.unit}:${key}`:key,document:!!document});
      }
    }
    const result: SearchHit[] = [], seen = new Set<string>(), counts = new Map<string, number>();
    const referencedFiles = !category && new Set(hits.filter(({hit})=>hit.document?.source.kind==='file' && hit.target.kind==='object').map(({hit})=>hit.document!.source.id));
    for (const {hit,key} of hits.sort((a,b)=>a.rank-b.rank || Number(b.document)-Number(a.document) || a.hit.id.localeCompare(b.hit.id))) {
      if (seen.has(key) || referencedFiles && hit.target.kind==='file' && hit.document && referencedFiles.has(hit.target.fileId)) continue;
      const source = hit.document && `${hit.document.source.kind}:${hit.document.source.id}:${hit.target.kind==='object'?hit.target.objectId:''}`;
      if (source && (counts.get(source) ?? 0)>=3) continue;
      seen.add(key);
      if (source) counts.set(source,(counts.get(source) ?? 0)+1);
      result.push(hit);
      if (result.length===limit) break;
    }
    return result;
  }
}
