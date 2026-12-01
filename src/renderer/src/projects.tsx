import { Materials } from './materials';
import { useEffect, useState } from 'react';
import type { ProjectInfo, CatalogItem, ProjectRequest, ProjectValue, Workspace } from '../../shared/projects';

const geometry = { x: 0, y: 0, width: 300, height: 180, order: 0 };
type FailedCommand = { request: Extract<ProjectRequest, { type: 'command' }>; message: string };
export function Projects({ ready }: { ready: boolean }) {
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [opened, setOpened] = useState<ProjectInfo[]>([]);
  const [active, setActive] = useState<ProjectInfo>();
  const [workspace, setWorkspace] = useState<Workspace>();
  const [name, setName] = useState('新项目');
  const [title, setTitle] = useState('主题卡');
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ projectId: string; message: string }>();
  const [pending, setPending] = useState<FailedCommand[]>([]);
  const [rawPath, setRawPath] = useState<string>();
  async function call(request: ProjectRequest): Promise<ProjectValue | undefined> {
    const result = await window.morpho.project(request);
    if (!result.ok) {
      setMessage(`${result.error.code}: ${result.error.message}`);
      if (result.error.code === 'storage' && 'projectId' in request) {
        if (request.type === 'command') setPending(items => [...items.filter(item => item.request.projectId !== request.projectId || JSON.stringify(item.request.command) !== JSON.stringify(request.command)), { request, message: result.error.message }]);
        else setFailure({ projectId: request.projectId, message: result.error.message });
      }
      return;
    }
    return result.value;
  }
  async function refresh(projectId?: string) {
    const list = await call({ type: 'list' });
    if (list) { setCatalog(list.catalog!); setOpened(list.opened!); }
    if (projectId) {
      const value = await call({ type: 'workspace', projectId });
      if (value) { setWorkspace(value.workspace); setActive(value.project); }
    }
  }
  useEffect(() => {
    setActive(undefined); setWorkspace(undefined);
    if (ready) refresh().catch(error => setMessage(String(error)));
  }, [ready]);
  useEffect(() => window.morpho.onProjectChange(change => {
    if (change.projectId === active?.id) refresh(change.projectId).catch(error => setMessage(String(error)));
  }), [active?.id]);
  async function run(request: ProjectRequest) {
    setBusy(true); setMessage('');
    try {
      const value = await call(request);
      if (!value) return;
      if (value.exportPath) setMessage(`已导出可抢救数据：${value.exportPath}`);
      if ((request.type === 'command' && request.retry) || request.type === 'discardFailedCommand') setPending(items => items.filter(item => item.request.projectId !== request.projectId || JSON.stringify(item.request.command) !== JSON.stringify(request.command)));
      if (request.type === 'close') { setActive(undefined); setWorkspace(undefined); }
      await refresh(value.project?.id ?? (request.type === 'command' || request.type === 'discardFailedCommand' ? request.projectId : undefined));
    } catch (error) { setMessage(`请求未确认，请重新查询项目状态：${String(error)}`); }
    finally { setBusy(false); }
  }
  async function directory(action: (path: string) => Promise<void>) {
    try { const path = await window.morpho.chooseDirectory(); if (path) await action(path); }
    catch (error) { setMessage(String(error)); }
  }
  const unresolved = pending.filter(item => item.request.projectId === active?.id);
  const alert = unresolved[0]?.message || active?.saveError || (active?.id === failure?.projectId ? failure?.message : undefined);
  return <section aria-label="项目存储">
    <h2>项目</h2>
    {alert && <div role="alert" data-testid="save-failure">保存失败：{alert}
      {unresolved.map((item, index) => <div key={index}>未保存操作 {index + 1}
        <button disabled={!ready || busy} onClick={() => void run({ ...item.request, retry: true })}>重试保存</button>
        <button disabled={!ready || busy} onClick={() => void run({ type: 'discardFailedCommand', projectId: item.request.projectId, command: item.request.command })}>放弃此未保存操作</button>
      </div>)}
      {active && <button disabled={!ready || busy} onClick={() => void directory(async directory => run({ type: 'rescue', projectId: active.id, directory, uncommitted: { commands: unresolved.map(item => item.request.command), draft: { version: 1, title, text } } }))}>抢救导出</button>}
    </div>}
    {message && <p aria-live="polite" data-testid="project-message">{message}</p>}
    <fieldset disabled={!ready || busy}>
      <legend>本地目录</legend>
      <label>项目名称 <input value={name} onChange={event => setName(event.target.value)} /></label>
      <div className="actions">
        <button onClick={() => void directory(async parent => run({ type: 'create', parent, name }))}>选择父目录并新建</button>
        <button onClick={() => void directory(async path => { setRawPath(path); await run({ type: 'open', path }); })}>打开项目目录</button>
        <button onClick={() => void directory(async path => run({ type: 'initialize', path, name }))}>选择素材目录并原地初始化</button>
        <button onClick={() => void refresh().catch(error => setMessage(String(error)))}>刷新目录</button>
        {rawPath && <button onClick={() => void directory(async directory => run({ type: 'rescueRaw', path: rawPath, directory }))}>导出所选目录原始数据库</button>}
      </div>
      <ul>{catalog.map(item => <li key={item.id}>
        <button onClick={() => void run({ type: 'open', path: item.path, expectedId: item.id })}>{item.name}</button> · {item.availability} · <small>{item.path}</small>
        <button onClick={() => void directory(async path => run({ type: 'relocate', projectId: item.id, path }))}>重新定位</button>
      </li>)}</ul>
      {opened.length > 0 && <label>已打开项目 <select value={active?.id ?? ''} onChange={event => void refresh(event.target.value)}>
        <option value="">选择项目</option>{opened.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
    </fieldset>
    {active && workspace && <fieldset disabled={!ready || busy}>
      <legend>{active.name}</legend>
      <Materials key={active.id} projectId={active.id} onSaveFailure={message=>setFailure({projectId:active.id,message})} />
      <p><small>{active.path} · Schema {active.schemaVersion}</small></p>
      <div className="actions">
        <button onClick={() => void run({ type: 'close', projectId: active.id })}>关闭项目</button>
        <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'undo' } })}>撤销</button>
        <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'redo' } })}>重做</button>
      </div>
      <label>卡片标题 <input value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>卡片正文 <textarea value={text} onChange={event => setText(event.target.value)} /></label>
      <button onClick={() => {
        const objectId = crypto.randomUUID();
        void run({ type: 'command', projectId: active.id, command: { type: 'batch', actions: [
          { type: 'create', objectId, revisionId: crypto.randomUUID(), kind: 'topic', content: { version: 1, title, text }, assets: [], inputs: [] },
          { type: 'place', instanceId: crypto.randomUUID(), objectId, geometry }
        ] } });
      }}>创建主题卡及摆放</button>
      <ul>{workspace.objects.filter(object => object.active).map(object => {
        const revision = workspace.revisions.find(revision => revision.id === object.headRevisionId)!;
        return <li key={object.id} data-testid="workspace-object">
          <strong>{revision.content.title}</strong> · v{object.rowVersion}<p>{revision.content.text}</p>
          <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'batch', actions: [{ type: 'edit', objectId: object.id, revisionId: crypto.randomUUID(), expectedRowVersion: object.rowVersion, content: { ...revision.content, title, text }, assets: revision.assets, inputs: revision.inputs }] } })}>以输入内容修改</button>
          <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'batch', actions: [{ type: 'copy', sourceRevisionId: revision.id, objectId: crypto.randomUUID(), revisionId: crypto.randomUUID() }] } })}>独立复制</button>
        </li>;
      })}</ul>
      <ul>{workspace.instances.filter(instance => !instance.removed).map(instance => <li key={instance.id}>
        摆放 · ({instance.geometry.x}, {instance.geometry.y}) · v{instance.rowVersion}
        <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'batch', actions: [{ type: 'layout', instanceId: instance.id, expectedRowVersion: instance.rowVersion, geometry: { ...instance.geometry, x: instance.geometry.x + 20 } }] } })}>右移 20</button>
        <button onClick={() => void run({ type: 'command', projectId: active.id, command: { type: 'batch', actions: [{ type: 'remove', instanceId: instance.id, expectedRowVersion: instance.rowVersion }] } })}>移出画布</button>
      </li>)}</ul>
    </fieldset>}
  </section>;
}
