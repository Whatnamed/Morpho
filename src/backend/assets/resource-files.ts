import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { ProjectFile, type ResourceTarget, TrashEntry } from '../../shared/assets';
import { imageRecoveryPending, unpublishedImageFiles } from '../images/store';
import type { ProjectService } from '../projects/service';
import { transaction } from '../storage/database';
import { pathKey, resourceName, resourcePath, trashPath, within } from '../storage/project-paths';

type Project = ReturnType<ProjectService['context']>;
const inspect = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const parentOf = (path: string) => dirname(path).replaceAll('\\','/').replace(/^\.$/,'');
const childOf = (path: string, parent: string) => pathKey(path) === pathKey(parent) || pathKey(path).startsWith(pathKey(parent)+'/');
const at = (parent: string, name: string) => parent ? parent+'/'+name : name;
const fileColumns = 'id,path,name,type,bytes,mtime,status,assetId';

export function resourceFile(p: Pick<Project, 'db'>, id: string) {
  const row = p.db.prepare('SELECT '+fileColumns+' FROM active_project_files WHERE id=coalesce((SELECT target_id FROM file_aliases WHERE file_id=?),?)').get(id,id);
  if (!row) throw new Error('文件已移出资源或不存在。');
  if(p.db.prepare('SELECT source,destination FROM resource_move').all().some(move=>[move.source,move.destination].some(path=>childOf(String(row.path),String(path)))))
    throw new Error('文件移动尚待恢复，请在回收站查看实际位置。');
  return ProjectFile.parse(row);
}

type TreeEntry = {relative:string;directory:boolean;device:string;inode:string};
function checkedTree(path: string, check: (path: string) => string, relative = ''): TreeEntry[] {
  const disk=relative?check(relative):path;
  const info=lstatSync(disk,{throwIfNoEntry:false,bigint:true});
  if (info?.isFile()) return [{relative,directory:false,device:String(info.dev),inode:String(info.ino)}];
  if (!info?.isDirectory()) throw new Error('目录中存在链接、缺失或无法移动的项目。');
  return [{relative,directory:true,device:String(info.dev),inode:String(info.ino)}, ...readdirSync(disk).flatMap(name => {
    resourceName(name);
    return checkedTree(path,check,at(relative,name));
  })];
}
type TrashFilesDetails = {files:ProjectFile[];assets:{id:string;path:string;valid:boolean}[];tree:TreeEntry[]};

/** No-replace file move on the project volume. Windows directory rename cannot replace an existing directory. */
function moveDisk(source: string, destination: string) {
  if (inspect(destination)) throw new Error('目标已存在，请选择其他名称或位置。');
  if (inspect(source)?.isDirectory()) {
    renameSync(source,destination);
  } else {
    linkSync(source,destination);
    try { unlinkSync(source); }
    catch (error) { unlinkSync(destination); throw error; }
  }
}

export class ResourceFiles {
  constructor(
    private projects: ProjectService,
    private hashFile: (path: string) => Promise<string>,
    private activeRun: (p: Project) => boolean
  ) {}
  private publicPath(p: Project, path: string, nested = this.projects.nestedProjectRoots(p.info.path)) {
    return resourcePath(p.info.path,path,nested);
  }
  private diskPath(p: Project,path: string) {
    return path.startsWith('.morpho/trash/') ? trashPath(p.info.path,path) : this.publicPath(p,path);
  }
  directory(p: Project, path: string) {
    const disk = this.publicPath(p,path);
    if (!inspect(disk)?.isDirectory()) throw new Error('目标文件夹不存在。');
    return disk;
  }
  mkdir(p: Project,parent: string,name: string) {
    this.directory(p,parent);
    mkdirSync(this.publicPath(p,at(parent,resourceName(name))));
  }
  target(p: Project,target: ResourceTarget) {
    if (target.kind === 'folder' && !target.path) throw new Error('不能操作项目根目录。');
    const path = target.kind === 'file' ? resourceFile(p,target.id).path : target.path;
    const disk = this.publicPath(p,path), info = inspect(disk);
    if (!(target.kind === 'file' ? info?.isFile() : info?.isDirectory())) throw new Error(path+'：文件或文件夹已缺失。');
    return {path,disk,info:info!};
  }
  assertTask(p: Project, object?: string, assetIds: string[] = [], scoped = false, usesRevision?: (id:string)=>boolean) {
    if (this.activeRun(p)) throw new Error('当前项目有运行中的 AI 会话，请完成或停止会话后重试。');
    if (p.imageRescue.size || (!scoped && imageRecoveryPending(p.db,p.info.id,true)))
      throw new Error('当前项目有待恢复或保存的图像结果，请在图像任务中处理后重试。');
    const refs = p.db.prepare(`SELECT DISTINCT r.objectId,r.assetId,r.operationId,r.revisionId FROM (
      SELECT objectId,assetId,operationId,revisionId FROM image_operation_refs UNION ALL
      SELECT NULL,assetId,operationId,NULL FROM image_edit_assets UNION ALL
      SELECT direction_id,NULL,operation_id,NULL FROM exploration_images WHERE direction_id IS NOT NULL
    ) r
      JOIN image_operations o ON o.id=r.operationId WHERE o.archived=0 AND (o.status='pending' OR
        (o.status='approved' AND EXISTS (
          SELECT 1 FROM image_slots s WHERE s.operationId=o.id AND s.cancelled=0 AND
            (NOT EXISTS(SELECT 1 FROM image_attempts a WHERE a.slotId=s.id) OR EXISTS(
              SELECT 1 FROM image_attempts a LEFT JOIN image_results done ON done.attemptId=a.id
              WHERE a.slotId=s.id AND a.remote!='failed' AND done.attemptId IS NULL
            ))
        )))`).all();
    const protectedRef = refs.find(row => row.objectId===object || assetIds.includes(String(row.assetId)) ||
      (row.revisionId && usesRevision?.(String(row.revisionId))));
    if (protectedRef) throw new Error('图像计划 '+protectedRef.operationId+' 正在使用此资料，请先处理该计划。');
  }
  cleanExploration(p: Project, batchId: string, preview: boolean) {
    const db = p.db;
    if (!db.prepare('SELECT 1 FROM exploration_batches WHERE id=?').get(batchId)) throw new Error('找不到探索批次。');
    const candidates = db.prepare(`SELECT e.object_id AS id,e.promoted_at,o.row_version AS version,
      json_extract(r.content,'$.title') AS title FROM exploration_items e JOIN objects o ON o.id=e.object_id
      JOIN revisions r ON r.id=o.head_revision_id WHERE e.batch_id=? AND o.active=1 ORDER BY e.position,e.rowid`).all(batchId);
    const history = new Set(p.workspace.historyRevisions());
    const promotion=db.prepare('SELECT promoted_at FROM exploration_items WHERE batch_id=? AND object_id=?');
    const revisions = db.prepare('SELECT id FROM revisions WHERE object_id=?');
    const downstream = db.prepare(`SELECT 1 FROM revision_inputs i JOIN revisions source ON source.id=i.input_id
      JOIN revisions consumer ON consumer.id=i.revision_id WHERE source.object_id=? AND consumer.object_id!=source.object_id LIMIT 1`);
    const material = db.prepare(`WITH candidate(id) AS (VALUES (?)), candidate_assets(id) AS (
      SELECT a.asset_id FROM revisions r JOIN revision_assets a ON a.revision_id=r.id
      WHERE r.object_id=(SELECT id FROM candidate) AND a.role IN ('entry','original')
    ), refs(value) AS (
      SELECT ref.value FROM sessions s,json_each(s.draft,'$.refs') ref WHERE s.deleted=0
      UNION ALL SELECT ref.value FROM session_entries e,json_each(e.payload,'$.inputs') ref
      UNION ALL SELECT json_extract(payload,'$.message.details') FROM session_entries WHERE
        json_extract(payload,'$.message.toolName') IN ('read_object','read_image','read_material') AND
        coalesce(json_extract(payload,'$.message.isError'),0)=0
    ) SELECT 1 FROM refs WHERE json_extract(value,'$.objectId')=(SELECT id FROM candidate) OR
      json_extract(value,'$.chatSource.objectId')=(SELECT id FROM candidate) OR
      json_extract(value,'$.assetId') IN candidate_assets OR json_extract(value,'$.chatSource.assetId') IN candidate_assets OR
      json_extract(value,'$.fileId') IN (SELECT id FROM project_files WHERE assetId IN candidate_assets) LIMIT 1`);
    const shared = db.prepare(`SELECT 1 FROM revision_assets a JOIN revisions own ON own.id=a.revision_id
      JOIN revision_assets b ON b.asset_id=a.asset_id JOIN revisions consumer ON consumer.id=b.revision_id
      WHERE own.object_id=? AND consumer.object_id!=own.object_id AND a.role IN ('entry','original') LIMIT 1`);
    return candidates.map(row=>{
      const id = String(row.id), name=String(row.title);
      const verify = () => {
        if (promotion.get(batchId,id)?.promoted_at!==null) throw new Error('曾放上画布');
        this.assertTask(p,id,[],true);
        if (downstream.get(id) || shared.get(id)) throw new Error('其他内容或历史修订正在引用');
        if (material.get(id)) throw new Error('会话或草稿已引用');
        if (revisions.all(id).some(rev=>history.has(String(rev.id)))) throw new Error('画布撤销或重做正在使用');
      };
      try {
        if (preview) verify();
        else p.workspace.trashObject(id,Number(row.version),verify);
        return {name};
      } catch (error) {
        return {name,error:error instanceof Error ? error.message : String(error)};
      }
    });
  }
  dismissMissing(p: Project, fileIds: string[]) {
    return [...new Set(fileIds)].map(id=>{
      let name=id;
      try {
        const file=resourceFile(p,id);
        name=file.path;
        if (file.id!==id || file.status!=='missing') throw new Error('文件登记已变化，请刷新后重试。');
        const disk=this.publicPath(p,file.path);
        if (unpublishedImageFiles(p.db).some(({final})=>final && pathKey(final.path)===pathKey(file.path)))
          throw new Error('此位置有待登记的图像结果，请先恢复保存。');
        const assets=new Set(p.db.prepare('SELECT id,path FROM located_assets WHERE path IS NOT NULL').all()
          .filter(row=>pathKey(String(row.path))===pathKey(file.path)).map(row=>String(row.id)));
        if(file.assetId)assets.add(file.assetId);
        this.protectFiles(p,[id],[...assets],true);
        if(inspect(disk))throw new Error('原位置已有文件或目录，请先刷新。');
        p.db.prepare('INSERT INTO resource_excluded_files VALUES (?)').run(id);
        return {name};
      } catch(error) { return {name,error:error instanceof Error?error.message:String(error)}; }
    });
  }
  private protectFiles(p: Project, fileIds: string[], assetIds: string[], dismiss = false) {
    const immutableIds = new Set(fileIds);
    for (const row of p.db.prepare('SELECT * FROM file_aliases').all()) if (immutableIds.has(String(row.target_id))) immutableIds.add(String(row.file_id));
    const activeRevisions = p.db.prepare(`SELECT o.head_revision_id AS id,o.id AS objectId FROM objects o WHERE o.active=1 OR
      EXISTS(SELECT 1 FROM resource_trash t WHERE t.id=o.id AND t.kind='object' AND t.purged=0)
      UNION SELECT i.fixed_revision_id,i.object_id FROM instances i JOIN objects o ON o.id=i.object_id
        WHERE i.fixed_revision_id IS NOT NULL AND (i.removed=0 OR EXISTS(SELECT 1 FROM resource_trash t WHERE t.id=o.id AND t.kind='object' AND t.purged=0))`).all();
    const matches = (id: string) => {
      const revision = p.workspace.revision(id);
      return revision.files.some(f => immutableIds.has(f.fileId)) || revision.assets.some(a => assetIds.includes(a.assetId)) ||
        !!revision.excerpt && (assetIds.includes(revision.excerpt.assetId) ||
          dismiss && !!revision.excerpt.fileId && immutableIds.has(revision.excerpt.fileId));
    };
    this.assertTask(p,undefined,assetIds,false,dismiss ? matches : undefined);
    const found = activeRevisions.find(row => matches(String(row.id)));
    if (found) throw new Error('内容「'+p.workspace.revision(String(found.id)).content.title+'」仍在使用此资料，请先处理该内容及其固定摆放。');
    if (p.workspace.historyRevisions().some(matches)) throw new Error('此资料仍由画布撤销或重做使用，关闭并重新打开项目后可重新检查。');
  }
  private moveRecord(p: Project, source: string,destination: string,operation: string,commit:()=>void) {
    const from = this.diskPath(p,source), to = this.diskPath(p,destination);
    const sameName = pathKey(from)===pathKey(to);
    if (source===destination) return;
    if (!sameName && inspect(to)) throw new Error('目标已存在，请选择其他名称或位置。');
    const stat = lstatSync(from,{bigint:true}), id = randomUUID();
    const temporary = sameName ? at(parentOf(source),'Morpho-move-'+id) : null;
    p.db.prepare('INSERT INTO resource_move VALUES (?,?,?,?,?,?,?)').run(id,source,destination,temporary,String(stat.dev),String(stat.ino),operation);
    try {
      if (temporary) {
        const path = this.diskPath(p,temporary);
        moveDisk(from,path);
        moveDisk(path,to);
      } else moveDisk(from,to);
      transaction(p.db,()=>{
        commit();
        p.db.prepare('DELETE FROM resource_move WHERE id=?').run(id);
      });
    } catch (error) {
      const issues = this.recoverMoves(p);
      if (issues.length) throw new Error('保存失败，已保留移动记录以便恢复。'+issues.join('；'),{cause:error});
      throw error;
    }
  }
  recoverMoves(p: Project) {
    const unresolved: string[] = [];
    for (const row of p.db.prepare('SELECT * FROM resource_move').all()) {
      const source = String(row.source), destination = String(row.destination);
      try {
        const from = this.diskPath(p,source);
        const candidates = [destination, ...(row.temporary ? [String(row.temporary)] : [])]
          .filter(path => {
            const parent=dirname(this.diskPath(p,path));
            return inspect(parent)?.isDirectory() && readdirSync(parent).includes(basename(path));
          });
        const same = (path: string) => {
          const info = lstatSync(path,{throwIfNoEntry:false,bigint:true});
          return info && !info.isSymbolicLink() && String(info.ino)===row.inode && String(info.dev)===row.device;
        };
        const original = readdirSync(dirname(from)).includes(basename(source)) && same(from);
        const remaining = candidates.map(path => this.diskPath(p,path)).filter(same);
        if (original) {
          for (const path of remaining) {
            if (!inspect(path)?.isFile()) throw new Error('存在多个目录位置，需要检查实际文件。');
            unlinkSync(path);
          }
        } else if (remaining.length===1) {
          const path = remaining[0];
          if (pathKey(path)===pathKey(from)) {
            const temporary = this.diskPath(p,String(row.temporary));
            moveDisk(path,temporary);
            moveDisk(temporary,from);
          } else moveDisk(path,from);
        } else throw new Error('无法识别原件位置。');
        p.db.prepare('DELETE FROM resource_move WHERE id=?').run(row.id!);
      } catch (error) { unresolved.push(source+' → '+destination+'：'+(error instanceof Error ? error.message : String(error))); }
    }
    return unresolved;
  }
  moveIssues(p: Project) {
    const rows=p.db.prepare('SELECT source,destination FROM resource_move').all();
    return rows.length ? '下列文件的移动尚待恢复：'+rows.map(row=>row.source+' → '+row.destination).join('；') : undefined;
  }
  private indexed(p: Project,path: string) {
    return p.db.prepare('SELECT '+fileColumns+' FROM active_project_files').all().filter(row=>childOf(String(row.path),path)).map(row=>ProjectFile.parse(row));
  }
  private location(p: Project,id: string,path: string | null) {
    p.db.prepare('INSERT INTO asset_locations VALUES (?,?) ON CONFLICT(asset_id) DO UPDATE SET path=excluded.path').run(id,path);
  }
  private async movableAssets(p: Project,path: string) {
    const matches = p.db.prepare('SELECT id,path,sha256 FROM located_assets WHERE path IS NOT NULL').all().filter(row=>childOf(String(row.path),path));
    return await Promise.all(matches.map(async row=>{
      const relative = String(row.path), disk = this.publicPath(p,relative), before = inspect(disk);
      const digest = before?.isFile() ? await this.hashFile(disk) : undefined;
      const after = inspect(disk);
      const unchanged = before && after && before.ino===after.ino && before.mtimeMs===after.mtimeMs && before.ctimeMs===after.ctimeMs;
      return {id:String(row.id),path:relative,original:unchanged && digest===row.sha256 ? before : undefined};
    }));
  }
  private removeDismissedMissing(p: Project, id: string) {
    p.db.prepare('DELETE FROM file_observations WHERE file_id=?').run(id);
    p.db.prepare('DELETE FROM resource_excluded_files WHERE file_id=?').run(id);
    p.db.prepare('DELETE FROM project_files WHERE id=?').run(id);
  }
  private resolvePathConflicts(p: Project, destinations: Set<string>, ownIds: Set<string>, conflictMessage: string) {
    const excluded = new Set(p.db.prepare('SELECT file_id FROM resource_excluded_files').all().map(row => String(row.file_id)));
    const trashed = new Set(p.db.prepare('SELECT file_id FROM resource_trash_files').all().map(row => String(row.file_id)));
    const conflicts = p.db.prepare('SELECT id,path,status FROM project_files').all()
      .filter(row => !ownIds.has(String(row.id)) && destinations.has(pathKey(String(row.path))));
    const evict: string[] = [];
    for (const row of conflicts) {
      const id = String(row.id);
      if (!excluded.has(id) || row.status !== 'missing' || trashed.has(id)) throw new Error(conflictMessage);
      const referenced = p.db.prepare(`SELECT 1 FROM revision_files WHERE file_id=?
        UNION ALL SELECT 1 FROM revision_excerpts WHERE file_id=?
        UNION ALL SELECT 1 FROM file_aliases WHERE file_id=? OR target_id=? LIMIT 1`).get(id, id, id, id);
      if (referenced) throw new Error('目标位置存在仍被历史修订引用的已移出文件登记，请选择其他位置或名称。');
      evict.push(id);
    }
    return evict;
  }
  private updateMovedFile(p:Project,file:ProjectFile,path:string,info?:ReturnType<typeof inspect>) {
    p.db.prepare('UPDATE project_files SET path=?,name=?,type=?,bytes=?,mtime=?,status=? WHERE id=?').run(
      path,basename(path),extname(path).slice(1).toLowerCase(),info?.size??file.bytes,info?.mtimeMs??file.mtime,info ? file.status==='missing'?'available':file.status : 'missing',file.id);
    if (info) p.db.prepare('INSERT OR REPLACE INTO file_observations VALUES (?,?,?)').run(file.id,info.ctimeMs,Number(file.status==='changed'));
  }
  async move(p: Project,target: ResourceTarget,destination: string,trash = false) {
    const {path,disk,info} = this.target(p,target);
    if (!trash && path===destination) return;
    if (unpublishedImageFiles(p.db).some(({final}) => final && (childOf(final.path,path) || childOf(final.path,destination))))
      throw new Error('此位置有待登记的图像结果，请先恢复保存。');
    const nested = this.projects.nestedProjectRoots(p.info.path);
    if (nested.some(project => within(project,disk))) throw new Error('文件夹包含其他已登记项目。');
    const tree = checkedTree(disk,relative=>this.publicPath(p,at(path,relative),nested));
    if (!trash) {
      const parent = this.directory(p,parentOf(destination));
      if (info.isDirectory() && within(parent,disk)) throw new Error('不能将文件夹移入自身。');
      this.publicPath(p,destination,nested);
    }
    const movedAssets = await this.movableAssets(p,path);
    if (this.projects.context(p.info.id)!==p) throw new Error('项目已关闭。');
    this.target(p,target);
    const verifiedTree=checkedTree(disk,relative=>this.publicPath(p,at(path,relative),nested));
    if (JSON.stringify(verifiedTree)!==JSON.stringify(tree)) throw new Error('目录在核对期间发生变化，请刷新后重试。');
    const indexed = this.indexed(p,path);
    const indexedPaths = new Set(indexed.map(f=>pathKey(f.path)));
    for (const node of tree) {
      if (node.directory) continue;
      const relative = at(path,node.relative).replace(/\/$/,'');
      if (indexedPaths.has(pathKey(relative))) continue;
      const stat = lstatSync(this.publicPath(p,relative,nested));
      indexed.push(ProjectFile.parse({id:randomUUID(),path:relative,name:basename(relative),type:extname(relative).slice(1).toLowerCase(),bytes:stat.size,mtime:stat.mtimeMs,status:'available',assetId:null}));
    }
    const destinations = new Set(indexed.map(f=>pathKey(destination+f.path.slice(path.length))));
    const ids = new Set(indexed.map(f=>f.id));
    const evict = this.resolvePathConflicts(p,destinations,ids,'目标已有登记文件，请选择其他位置。');
    if (trash) this.protectFiles(p,[...ids],movedAssets.map(a=>a.id));
    const observed = new Map(p.db.prepare('SELECT file_id,ctime FROM file_observations').all().map(row=>[row.file_id,row.ctime]));
    const treeFiles = new Set(tree.filter(node=>!node.directory).map(node=>pathKey(node.relative?at(path,node.relative):path)));
    const originalIndex=indexed.map(f=>{
      const exists=treeFiles.has(pathKey(f.path)), current=exists?inspect(this.publicPath(p,f.path,nested)):undefined;
      const changed=current && (current.size!==f.bytes||current.mtimeMs!==f.mtime||(observed.has(f.id)&&observed.get(f.id)!==current.ctimeMs));
      return {...f,exists,status:changed?'changed' as const:f.status};
    });
    const assetLocations = movedAssets.map(a=>{
      const current=inspect(this.publicPath(p,a.path,nested));
      return {id:a.id,path:a.path,valid:!!current && !!a.original && current.ino===a.original.ino && current.mtimeMs===a.original.mtimeMs && current.ctimeMs===a.original.ctimeMs};
    });
    const id = trash ? basename(destination) : undefined;
    this.moveRecord(p,path,destination,trash?'trash':'move',()=>{
      for (const oldId of evict) this.removeDismissedMissing(p,oldId);
      if (id) p.db.prepare('INSERT INTO resource_trash VALUES (?,?,?,?,?,0,?)').run(id,info.isDirectory()?'folder':'file',basename(path),path,Date.now(),JSON.stringify({assets:assetLocations,files:originalIndex,tree}));
      for (const f of originalIndex) {
        const newPath = destination+f.path.slice(path.length);
        p.db.prepare('INSERT OR IGNORE INTO project_files VALUES (?,?,?,?,?,?,?,?)').run(f.id,f.path,f.name,f.type,f.bytes,f.mtime,f.status,f.assetId);
        if (id) {
          this.updateMovedFile(p,f,newPath);
          p.db.prepare('INSERT INTO resource_trash_files VALUES (?,?)').run(f.id,id);
        } else {
          const current = f.exists ? inspect(this.publicPath(p,newPath,nested)) : undefined;
          this.updateMovedFile(p,{...f,status:assetLocations.some(a=>a.path===f.path&&!a.valid)?'changed':f.status},newPath,current);
        }
      }
      for (const a of assetLocations) this.location(p,a.id, !id && a.valid ? destination+a.path.slice(path.length) : null);
    });
  }
  async batch(p: Project,targets: ResourceTarget[], parent?: string) {
    if (parent!==undefined) this.directory(p,parent);
    const entries = targets.map(target=>{
      try { return {target,path:this.target(p,target).path}; }
      catch (error) { return {target,error:error instanceof Error ? error.message : String(error)}; }
    });
    const folders = entries.flatMap(entry=>entry.path && entry.target.kind==='folder'?[entry.path]:[]);
    const seen = new Set<string>();
    const outcomes = [];
    for (const entry of entries) {
      if (!entry.path) { outcomes.push({name:entry.target.kind==='file'?entry.target.id:entry.target.path,error:entry.error}); continue; }
      const path=entry.path;
      if (seen.has(pathKey(path)) || folders.some(folder=>folder!==path&&childOf(path,folder))) continue;
      seen.add(pathKey(path));
      const destination = parent===undefined ? '.morpho/trash/'+randomUUID() : at(parent,basename(path));
      try {
        if (parent===undefined) mkdirSync(dirname(trashPath(p.info.path,destination)),{recursive:true});
        await this.move(p,entry.target,destination,parent===undefined);
        outcomes.push({name:path});
      } catch (error) { outcomes.push({name:path,error:error instanceof Error?error.message:String(error)}); }
    }
    return outcomes;
  }
  list(p: Project): TrashEntry[] {
    return p.db.prepare(`SELECT t.id,t.kind,t.name,t.original,t.deleted_at AS deletedAt,o.kind AS objectKind FROM resource_trash t
      LEFT JOIN objects o ON t.kind='object' AND o.id=t.id WHERE t.purged=0 ORDER BY t.deleted_at DESC,t.id`).all().map(row=>{
      const entry = TrashEntry.parse(row);
      if (entry.kind!=='object') {
        try { entry.missing=!inspect(trashPath(p.info.path,'.morpho/trash/'+entry.id)); }
        catch (error) { entry.issue=error instanceof Error?error.message:String(error); }
      }
      return entry;
    });
  }
  private entry(p: Project,id: string) {
    const row = p.db.prepare('SELECT * FROM resource_trash WHERE id=? AND purged=0').get(id);
    if (!row) throw new Error('回收记录不存在。');
    return row;
  }
  async restore(p: Project,id: string,parent?: string,name?: string) {
    const row = this.entry(p,id);
    if (row.kind==='object') { this.assertTask(p,id); return p.workspace.restoreObject(id,String(row.details)); }
    const original = String(row.original), source = '.morpho/trash/'+id;
    const directory = parent??parentOf(original);
    this.directory(p,directory);
    const destination = at(directory,name===undefined?basename(original):resourceName(name));
    const from = trashPath(p.info.path,source), to = this.publicPath(p,destination);
    if (inspect(to) || this.indexed(p,destination).length) throw new Error('原位置已有文件，请选择其他位置或名称。');
    if (unpublishedImageFiles(p.db).some(({final}) => final && childOf(final.path,destination)))
      throw new Error('此位置有待登记的图像结果，请先恢复保存。');
    const details=JSON.parse(String(row.details)) as TrashFilesDetails;
    const restoredIds = new Set(details.files.map(f=>f.id));
    const destinations = new Set([pathKey(destination), ...details.files.map(f=>pathKey(destination+f.path.slice(original.length)))]);
    this.resolvePathConflicts(p,destinations,restoredIds,'原位置已有文件，请选择其他位置或名称。');
    this.trashTree(from,details.tree);
    const verified = await Promise.all(details.assets.map(async a=>{
      const relative = a.path.slice(original.length);
      const actual = relative ? resolve(from,relative.slice(1)) : from;
      const info = inspect(actual);
      const digest = p.db.prepare('SELECT sha256 FROM assets WHERE id=?').get(a.id)?.sha256;
      return { ...a, valid:a.valid && !!info?.isFile() && await this.hashFile(actual)===digest, info };
    }));
    if (this.projects.context(p.info.id)!==p) throw new Error('项目已关闭。');
    if (inspect(to) || this.indexed(p,destination).length) throw new Error('原位置已有文件，请选择其他位置或名称。');
    const evict = this.resolvePathConflicts(p,destinations,restoredIds,'原位置已有文件，请选择其他位置或名称。');
    this.trashTree(from,details.tree);
    this.moveRecord(p,source,destination,'restore',()=>{
      for (const oldId of evict) this.removeDismissedMissing(p,oldId);
      for (const f of details.files) {
        const newPath = destination+f.path.slice(original.length);
        const current=inspect(this.publicPath(p,newPath));
        const status=current&&(current.size!==f.bytes||current.mtimeMs!==f.mtime)?'changed':f.status;
        this.updateMovedFile(p,{...f,status},newPath,current);
      }
      for (const a of verified) {
        const newPath = destination+a.path.slice(original.length), current = inspect(this.publicPath(p,newPath));
        this.location(p,a.id,a.valid&&current&&current.ino===a.info?.ino&&current.mtimeMs===a.info?.mtimeMs?newPath:null);
      }
      p.db.prepare('DELETE FROM resource_trash_files WHERE trash_id=?').run(id);
      p.db.prepare('DELETE FROM resource_trash WHERE id=?').run(id);
    });
  }
  private trashTree(root: string, original: TreeEntry[]) {
    const expected = new Map(original.map(item=>[item.relative,item]));
    const tree=checkedTree(root,relative=>{
      let disk=root;
      for (const part of relative.split('/')) {
        disk=resolve(disk,resourceName(part));
        if (inspect(disk)?.isSymbolicLink()) throw new Error('回收目录内有链接，请先检查磁盘文件。');
      }
      return disk;
    });
    for (const entry of tree) {
      const before=expected.get(entry.relative);
      if (!before||entry.inode!==before.inode||entry.device!==before.device||entry.directory!==before.directory)
        throw new Error('回收位置含有未登记或已替换的文件，请先检查：'+(entry.relative||basename(root)));
    }
    return tree;
  }
  purge(p: Project,ids?: string[]) {
    const entries = ids ?? this.list(p).map(entry=>entry.id);
    return [...new Set(entries)].map(id=>{
      let name=id;
      try {
        const row=this.entry(p,id);
        name=String(row.name);
        if (row.kind==='object') this.assertTask(p,id);
        else {
          const {files,assets,tree:original}=JSON.parse(String(row.details)) as TrashFilesDetails;
          this.protectFiles(p,files.map(f=>f.id),assets.map(a=>a.id));
          const root=trashPath(p.info.path,'.morpho/trash/'+id);
          if (inspect(root)) {
            const tree=this.trashTree(root,original);
            for (const node of tree.reverse()) {
              const disk=node.relative?resolve(root,node.relative):root;
              if (node.directory) rmdirSync(disk); else unlinkSync(disk);
            }
          }
        }
        p.db.prepare('UPDATE resource_trash SET purged=1,details=? WHERE id=?').run('[]',id);
        return {name};
      } catch (error) { return {name,error:error instanceof Error?error.message:String(error)}; }
    });
  }
  async relink(p: Project,from: ProjectFile,to: ProjectFile,expectedDigest?: string) {
    if (from.id===to.id || from.status!=='missing') throw new Error('请选择缺失文件及不同的可用文件。');
    if (from.type!==to.type) throw new Error('新文件类型与原资料不一致。');
    const target=this.target(p,{kind:'file',id:to.id});
    if (inspect(this.publicPath(p,from.path))) throw new Error('原文件已重新出现，请先刷新。');
    const digest=expectedDigest??await this.hashFile(target.disk);
    if (this.projects.context(p.info.id)!==p) throw new Error('项目已关闭。');
    const current=inspect(target.disk);
    if (!current || current.ino!==target.info.ino || current.mtimeMs!==target.info.mtimeMs || current.ctimeMs!==target.info.ctimeMs) throw new Error('新文件在核对期间发生变化。');
    const oldAsset=from.assetId ? p.db.prepare('SELECT sha256 FROM assets WHERE id=?').get(from.assetId) : undefined;
    const same=!!oldAsset&&oldAsset.sha256===digest;
    transaction(p.db,()=>{
      p.db.prepare('UPDATE file_aliases SET target_id=? WHERE target_id=?').run(from.id,to.id);
      p.db.prepare('INSERT INTO file_aliases VALUES (?,?)').run(to.id,from.id);
      p.db.prepare('UPDATE project_files SET path=? WHERE id=?').run('.morpho/retired/'+to.id,to.id);
      this.updateMovedFile(p,{...from,status:same?'available':'changed'},to.path,current);
      p.db.prepare('UPDATE project_files SET assetId=? WHERE id=?').run(same?from.assetId:to.assetId,from.id);
      if (from.assetId) this.location(p,from.assetId,same?to.path:null);
    });
    return same ? '已重新关联，经校验与原固定字节相同。' : '已重新关联当前文件。采用新版可为指定内容保存新修订。';
  }
}
