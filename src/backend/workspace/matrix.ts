import { randomUUID } from 'node:crypto';
import { MatrixConfig, MatrixImage, MatrixViewState, WorkspaceObject,
  type DesignClassification, type MatrixCell, type MatrixCommand, type MatrixDimension,
  type MatrixProjection, type MatrixTarget, type WorkspaceAction } from '../../shared/projects';
import { matrixAxes, matrixCoverKey, matrixKey, matrixMembership, matrixName } from '../../shared/matrix';
import type { ReadableProject } from '../projects/service';
import { ProjectError } from '../storage/database';

function viewSetting(project: ReadableProject, key: string) {
  const row = project.db.prepare('SELECT value FROM view_settings WHERE key=?').get(key);
  return row ? JSON.parse(String(row.value)) as unknown : undefined;
}

function imageAttributes(project: ReadableProject, activeOnly: boolean) {
  return project.db.prepare(`SELECT id,row_version AS rowVersion,attributes FROM objects WHERE kind='image'${activeOnly?' AND active=1':''}`)
    .all().map(row=>({id:String(row.id),rowVersion:Number(row.rowVersion),attributes:WorkspaceObject.shape.attributes.parse(JSON.parse(String(row.attributes)))}));
}

function configFor(project: ReadableProject, discover = false) {
  const saved = viewSetting(project,'matrix');
  const config: MatrixConfig = saved ? MatrixConfig.parse(saved) : {
    axes:{route:[],role:['主视图','背面','细节','使用场景'].map(name=>({id:randomUUID(),name})),cmf:[],round:[]},
    retired:{route:[],role:[],cmf:[],round:[]},excluded:[],pinned:null,covers:{}
  };
  if (!discover) return config;
  const images = imageAttributes(project,true);
  for (const axis of matrixAxes) {
    const known = new Set([...config.retired[axis],...config.axes[axis].map(item=>matrixName(item.name))]);
    for (const image of images) {
      const name = image.attributes?.[axis]?.trim(), key = matrixName(name);
      if (!name || !key || known.has(key)) continue;
      config.axes[axis].push({id:randomUUID(),name});
      known.add(key);
    }
  }
  if (!project.info.saveError && JSON.stringify(config)!==JSON.stringify(saved))
    project.db.prepare("INSERT INTO view_settings VALUES ('matrix',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(JSON.stringify(config),Date.now());
  return config;
}

export function readMatrix(project: ReadableProject): MatrixProjection {
  const config = configFor(project,true), canvas = project.workspace.canvas();
  const ordinary = new Map<string,string>(), batches = new Map<string,string>();
  for (const node of canvas.nodes)
    if (!node.hidden && !node.fixedRevisionId) ordinary.set(node.objectId,node.instanceId);
  for (const batch of canvas.exploration ?? []) {
    for (const item of batch.items) if (item.promotedAt===null) batches.set(item.objectId,batch.id);
  }
  const images = canvas.contents.filter(content=>content.kind==='image').map(content=>MatrixImage.parse({
    objectId:content.objectId,headRevisionId:content.headRevisionId,rowVersion:content.rowVersion,title:content.title,
    attributes:content.attributes,primaryAsset:content.primaryAsset,primaryFile:content.primaryFile,
    instanceId:ordinary.get(content.objectId),batchId:batches.get(content.objectId),
    visibility:content.explorationOnly ? 'exploration' : content.visibleCount ? 'normal' :
      content.placedCount ? 'hidden' : content.previouslyPlaced ? 'removed' : 'normal'
  }));
  return {config,images};
}

export function matrixView(project: ReadableProject, state?: MatrixViewState) {
  if (state) {
    project.db.prepare("INSERT INTO view_settings VALUES ('matrix-view',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
      .run(JSON.stringify(state),Date.now());
    return state;
  }
  return MatrixViewState.nullable().parse(viewSetting(project,'matrix-view') ?? null);
}

function labels(config: MatrixConfig, dimension: MatrixDimension, cell: MatrixCell) {
  return {route:config.axes.route.find(item=>item.id===cell.routeId)?.name,
    column:config.axes[dimension].find(item=>item.id===cell.columnId)?.name};
}

export function matrixResultClassification(project: ReadableProject, target: MatrixTarget): DesignClassification {
  const {route,column} = labels(configFor(project),target.dimension,target);
  return {route,[target.dimension]:column};
}

export function assertMatrixGap(project: ReadableProject, target: MatrixTarget) {
  const config = configFor(project);
  const {route,column} = labels(config,target.dimension,target);
  if (route!==target.route || column!==target.column) throw new ProjectError('invalid','目标行列已变化，请重新选择补图位置。');
  const excluded = new Set(config.excluded);
  if (imageAttributes(project,true).some(image=>!excluded.has(image.id) &&
      matrixName(image.attributes?.route)===matrixName(route) &&
      matrixName(image.attributes?.[target.dimension])===matrixName(column)))
    throw new ProjectError('invalid','目标格已有图片。');
}

export function changeMatrix(project: ReadableProject, command: MatrixCommand) {
  if (project.info.saveError) throw new ProjectError('storage',project.info.saveError);
  const {config,images} = readMatrix(project);
  const actions:WorkspaceAction[] = [];
  let retired: {axis: keyof MatrixConfig['retired']; name: string} | undefined;
  if (command.type==='pin') {
    if (command.routeId && !config.axes.route.some(item=>item.id===command.routeId))
      throw new ProjectError('invalid','找不到该路线。');
    config.pinned = command.routeId;
  } else if (command.type==='participation') {
    const ids = new Set(config.excluded), active = new Set(images.map(image=>image.objectId));
    for (const id of command.objectIds) {
      if (!active.has(id)) throw new ProjectError('invalid','只有活动图片可加入或移出矩阵。');
      if (command.include) ids.delete(id);
      else ids.add(id);
    }
    config.excluded = [...ids];
  } else if (command.type==='place' || command.type==='cover') {
    const {route,column} = labels(config,command.dimension,command.cell);
    if (!route || !column) throw new ProjectError('invalid','目标行列已移除。');
    if (command.type==='cover') {
      const members = matrixMembership(config,images,command.dimension).cells.get(matrixKey(command.cell));
      if (!members?.some(image=>image.objectId===command.objectId)) throw new ProjectError('invalid','主显图必须属于该格。');
      config.covers[matrixCoverKey(command.dimension,command.cell)] = command.objectId;
    } else {
      const active = new Set(images.filter(image=>!config.excluded.includes(image.objectId)).map(image=>image.objectId));
      for (const {objectId,rowVersion} of new Map(command.images.map(image=>[image.objectId,image])).values()) {
        if (!active.has(objectId)) throw new ProjectError('invalid','图片已移出矩阵或资源。');
        actions.push({type:'attributes',objectId,expectedRowVersion:rowVersion,attributes:{route,[command.dimension]:column}});
      }
      return project.workspace.execute({type:'batch',actions});
    }
  } else {
    const axis = command.axis, items = config.axes[axis];
    if (command.type==='add' || command.type==='rename') {
      const key = matrixName(command.name);
      if (!key || items.some(item=> (command.type==='add' || item.id!==command.id) && matrixName(item.name)===key))
        throw new ProjectError('invalid','同行列名称不能为空或重复。');
      config.retired[axis] = config.retired[axis].filter(name=>name!==key);
    }
    if (command.type==='add') items.push({id:randomUUID(),name:command.name});
    else {
      const index = items.findIndex(item=>item.id===command.id), item = items[index];
      if (!item) throw new ProjectError('invalid','行列已移除。');
      if (command.type==='reorder') {
        if (command.before===item.id) return;
        items.splice(index,1);
        const before = command.before===null ? items.length : items.findIndex(next=>next.id===command.before);
        if (before<0) throw new ProjectError('invalid','排序目标已移除。');
        items.splice(before,0,item);
      } else {
        if (command.type === 'rename' && command.name === item.name) return;
        const previous = matrixName(item.name);
        if (command.type==='remove' || matrixName(command.name)!==previous) {
          config.retired[axis].push(previous);
          retired = {axis,name:previous};
        }
        for (const image of imageAttributes(project,false)) if (matrixName(image.attributes?.[axis])===previous)
          actions.push({type:'attributes',objectId:image.id,expectedRowVersion:image.rowVersion,
            attributes:{[axis]:command.type==='rename'?command.name:null}});
        if (command.type==='rename') item.name = command.name;
        else {
          items.splice(index,1);
          if (config.pinned===item.id) config.pinned = null;
          for (const key of Object.keys(config.covers)) if (key.split(':').includes(item.id)) delete config.covers[key];
        }
      }
    }
  }
  project.workspace.saveMatrix(config,actions,retired);
}
