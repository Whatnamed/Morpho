import type { MatrixCell, MatrixConfig, MatrixDimension, MatrixDisplay, MatrixImage, MatrixViewState } from './projects';

export const dimensionLabel = {role:'视角',cmf:'CMF',round:'轮次'} as const;
export const matrixAxes = ['route','role','cmf','round'] as const;
export const matrixName = (name: string | undefined) => name?.normalize('NFKC').trim().toLowerCase() ?? '';
export const matrixKey = ({routeId,columnId}: MatrixCell) => routeId+':'+columnId;
export const matrixCoverKey = (dimension: MatrixDimension,cell:MatrixCell) => dimension+':'+matrixKey(cell);
export const initialMatrixDisplay: MatrixDisplay = {
  viewport:{x:0,y:0,zoom:1},starred:false,expanded:false,exploration:false,removed:false,hidden:false,transpose:false
};
export const initialMatrixView: MatrixViewState = {
  dimension:'role',displays:{role:initialMatrixDisplay,cmf:initialMatrixDisplay,round:initialMatrixDisplay}
};

export function matrixMembership<T extends Pick<MatrixImage, 'objectId'|'attributes'>>(config: MatrixConfig, images: T[], dimension: MatrixDimension) {
  const routes = new Map(config.axes.route.map(item=>[matrixName(item.name),item.id]));
  const columns = new Map(config.axes[dimension].map(item=>[matrixName(item.name),item.id]));
  const excluded = new Set(config.excluded), cells = new Map<string,T[]>(), unassigned: T[] = [];
  for (const image of images) {
    if (excluded.has(image.objectId)) continue;
    const routeId = routes.get(matrixName(image.attributes?.route));
    const columnId = columns.get(matrixName(image.attributes?.[dimension]));
    if (!routeId || !columnId) { unassigned.push(image); continue; }
    const key = matrixKey({routeId,columnId});
    const members = cells.get(key);
    if (members) members.push(image);
    else cells.set(key,[image]);
  }
  return {cells,unassigned};
}
