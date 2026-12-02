import { useState } from 'react';
import type { CatalogItem, ProjectInfo, ProjectRequest } from '../../shared/projects';

interface HomeViewProps {
  ready: boolean;
  busy: boolean;
  catalog?: CatalogItem[];
  catalogError?: string;
  opened: ProjectInfo[];
  rawPath?: string;
  onRawPath: (path: string) => void;
  onRun: (request: ProjectRequest) => Promise<void>;
  onOpenActive: (projectId: string) => void;
  onRefresh: () => Promise<void>;
  onChooseDirectory: (action: (path: string) => Promise<void>) => Promise<void>;
}

export function HomeView(props: HomeViewProps) {
  const { ready, busy, catalog, catalogError, opened, rawPath, onRawPath, onRun, onOpenActive, onRefresh, onChooseDirectory } = props;
  const [name, setName] = useState('新项目');

  return (
    <section className="m-home" aria-label="Morpho 主页" data-testid="home-view">
      <div className="m-home-header">
        <div>
          <h1>项目</h1>
          <p className="m-muted">新建本地项目、打开已有项目目录，或原地初始化普通素材目录。</p>
        </div>
        <button type="button" disabled={!ready || busy} onClick={() => void onRefresh()}>刷新目录</button>
      </div>

      <fieldset className="m-home-card" disabled={!ready || busy}>
        <legend>创建或打开本地项目</legend>
        <label className="m-label">
          项目名称
          <input value={name} onChange={e => setName(e.target.value)} />
        </label>
        <div className="actions">
          <button type="button" className="m-btn-primary" onClick={() => void onChooseDirectory(async parent => onRun({ type: 'create', parent, name }))}>
            选择父目录并新建
          </button>
          <button type="button" onClick={() => void onChooseDirectory(async path => { onRawPath(path); await onRun({ type: 'open', path }); })}>
            打开项目目录
          </button>
          <button type="button" onClick={() => void onChooseDirectory(async path => onRun({ type: 'initialize', path, name }))}>
            选择素材目录并原地初始化
          </button>
          {rawPath && (
            <button type="button" onClick={() => void onChooseDirectory(async directory => onRun({ type: 'rescueRaw', path: rawPath, directory }))}>
              导出所选目录原始数据库
            </button>
          )}
        </div>
      </fieldset>

      {opened.length > 0 && (
        <fieldset className="m-home-card" disabled={!ready || busy}>
          <legend>已打开项目</legend>
          <ul className="m-catalog-list">
            {opened.map(item => (
              <li key={item.id}>
                <button type="button" className="m-btn-primary" onClick={() => onOpenActive(item.id)}>进入：{item.name}</button>
                <small>{item.path}</small>
                <button type="button" onClick={() => void onRun({ type: 'close', projectId: item.id })}>关闭</button>
              </li>
            ))}
          </ul>
        </fieldset>
      )}

      <fieldset className="m-home-card" disabled={!ready || busy}>
        <legend>已登记项目目录</legend>
        {catalogError ? (
          <p className="m-banner-alert" role="alert">{catalogError}</p>
        ) : !catalog ? null : catalog.length === 0 ? (
          <p className="m-muted">暂无已登记项目。</p>
        ) : (
          <ul className="m-catalog-list" data-testid="project-catalog">
            {catalog.map(item => (
              <li key={item.id}>
                <button type="button" onClick={() => void onRun({ type: 'open', path: item.path, expectedId: item.id })}>
                  {item.name}
                </button>
                <span className={`m-badge${item.availability !== 'available' ? ' is-warn' : ''}`}>{item.availability}</span>
                <small>{item.path}</small>
                <button type="button" onClick={() => void onChooseDirectory(async path => onRun({ type: 'relocate', projectId: item.id, path }))}>
                  重新定位
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
    </section>
  );
}
