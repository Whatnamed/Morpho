import { cloneElement, useEffect, useId, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import {
  Defaults, DiagnosticInput, ModelProfile, NetworkProfile, ProviderInput, Thinking,
  type ModelRequest, type ModelResult, type ModelSettings as Settings, type Provider, type UsageReport
} from '../../shared/model-config';
import { SkillsPanel } from './skills-panel';

type Request = (input: ModelRequest) => Promise<ModelResult | undefined>;

function Field({ title, children }: { title: string; children: ReactElement<{ 'aria-labelledby'?: string }> }) {
  const labelId = useId();
  return <label className="m-label"><span id={labelId}>{title}</span>{cloneElement(children, { 'aria-labelledby': labelId })}</label>;
}
function submit(run: (fields: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); run(new FormData(event.currentTarget)); };
}
const statusLabel = {
  missing: '未录入', saved: '已加密保存', temporary: '仅当次使用', unavailable: '系统安全存储不可用', unreadable: '无法解密，请重新录入'
};
const protocolLabel = { 'openai-responses': 'OpenAI-compatible Responses', grsai: 'GrsAI 图像' };

function ProviderForm({ provider, request, close }: { provider?: Provider; request: Request; close: () => void }) {
  const [error, setError] = useState('');
  return <form onSubmit={submit(fields => {
    const parsed = ProviderInput.safeParse({
      id: provider?.id, name: fields.get('name'), protocol: fields.get('protocol'), baseUrl: fields.get('url')
    });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setError('');
    void request({ type: 'provider', provider: parsed.data }).then(result => { if (result?.kind === 'settings') close(); });
  })}>
    <Field title="服务商名称"><input name="name" defaultValue={provider?.name} required maxLength={300} /></Field>
    <Field title="协议"><select name="protocol" defaultValue={provider?.protocol}>
      {Object.entries(protocolLabel).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></Field>
    <Field title="Base URL"><input name="url" placeholder="https://example.com/v1" defaultValue={provider?.baseUrl} required /></Field>
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button type="submit">保存服务商</button><button type="button" onClick={close}>取消编辑</button></div>
  </form>;
}

function ModelForm({ provider, profile, request, close }: { provider: Provider; profile?: ModelProfile; request: Request; close: () => void }) {
  const id = useRef(profile?.id ?? crypto.randomUUID());
  const [modelId, setModelId] = useState(profile?.modelId ?? '');
  const modelIdRef = useRef(modelId);
  const [preset, setPreset] = useState<ModelProfile | undefined>(profile);
  const [fieldVersion, setFieldVersion] = useState(0);
  const [ids, setIds] = useState<string[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const [error, setError] = useState('');
  const [presetMessage, setPresetMessage] = useState('');
  const reasoning = preset?.kind === 'reasoning' ? preset : undefined;
  const image = preset?.kind === 'image' ? preset : undefined;
  const reasoningProtocol = provider.protocol === 'openai-responses';
  function updateModelId(value: string) {
    modelIdRef.current = value;
    setModelId(value);
    if (preset && preset !== profile && preset.modelId !== value.trim()) {
      setPreset(profile);
      setFieldVersion(version => version + 1);
      setPresetMessage('');
    }
  }
  function applyPreset() {
    if (!modelId.trim()) { setError('请先填写模型 ID。'); return; }
    setError('');
    void request({ type: 'catalog', providerId: provider.id, modelId }).then(result => {
      if (result?.kind !== 'preset' || modelIdRef.current !== modelId) return;
      if (!result.model) { setPresetMessage(reasoningProtocol?'pi-ai 目录没有此档案，请手填能力。':'此端点与模型没有实测档案。'); return; }
      setPreset(result.model);
      setFieldVersion(version => version + 1);
      setPresetMessage(reasoningProtocol?'已套用 pi-ai 目录参考值，请按实际端点核对。':'已套用 PM-08 实测参数。参考图上限未知，默认仅发送实测张数以内的参考。');
    });
  }
  function getIds() {
    setListBusy(true);
    void request({ type: 'listModels', providerId: provider.id }).then(result => {
      if (result?.kind !== 'modelIds') return;
      setIds(result.ids);
      setPresetMessage(result.ids.length ? '已取得模型 ID，端点能力需单独验证。' : '服务未返回模型 ID，可以手填。');
    }).finally(() => setListBusy(false));
  }
  const tri = (name: string, title: string, value?: boolean | null) => <Field title={title}>
    <select name={name} defaultValue={value == null ? 'unknown' : String(value)}>
      <option value="unknown">未知</option><option value="true">支持（自声明）</option><option value="false">不支持（自声明）</option>
    </select>
  </Field>;
  return <form onSubmit={submit(fields => {
    const flag = (field: string) => fields.has(field);
    const capability = (field: string) => fields.get(field) === 'unknown' ? null : fields.get(field) === 'true';
    const values = (field: string) => String(fields.get(field) ?? '').split(/[,，]/).map(item => item.trim()).filter(Boolean);
    const parsed = ModelProfile.safeParse({
      id: id.current, providerId: provider.id, modelId, name: String(fields.get('displayName') ?? '').trim() || undefined,
      ...(reasoningProtocol ? {
        kind: 'reasoning', contextWindow: Number(fields.get('context')), maxOutputTokens: Number(fields.get('output')),
        supportsVision: flag('vision'), supportsToolResultImages: flag('toolImages'), supportsReasoning: flag('reasoning'),
        thinkingLevels: fields.getAll('thinking'), promptCacheMode: fields.get('cache')
      } : {
        kind: 'image', edits: capability('edits'), mask: capability('mask'), outpaint: capability('outpaint'),
        maxReferences: fields.get('refs') === '' ? null : Number(fields.get('refs')), ratios: values('ratios'), resolutions: values('resolutions')
      })
    });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setError('');
    void request({ type: 'model', model: parsed.data }).then(result => { if (result?.kind === 'settings') close(); });
  })}>
    <Field title="模型 ID"><input value={modelId} onChange={event => updateModelId(event.target.value)} required maxLength={300} /></Field>
    {reasoningProtocol && <div className="actions">
      <button type="button" onClick={getIds} disabled={listBusy}>{listBusy ? '正在获取…' : '获取模型列表'}</button>
      {ids.length > 0 && <Field title="服务商模型"><select value={ids.includes(modelId) ? modelId : ''} onChange={event => updateModelId(event.target.value)}>
        <option value="">选择列表中的 ID</option>{ids.map(item => <option key={item}>{item}</option>)}
      </select></Field>}
      <button type="button" onClick={applyPreset}>套用目录能力</button>
    </div>}
    {!reasoningProtocol&&<button type="button" onClick={applyPreset}>套用实测图像档案</button>}
    {presetMessage && <p>{presetMessage}</p>}
    <Field title="模型显示名（可选）"><input name="displayName" defaultValue={profile?.name} maxLength={300} /></Field>
    <div key={fieldVersion} className="m-model-fields">
      {reasoningProtocol ? <>
        <Field title="上下文窗口"><input name="context" type="number" min="16" defaultValue={reasoning?.contextWindow ?? 8192} required /></Field>
        <Field title="最大输出 Token"><input name="output" type="number" min="16" defaultValue={reasoning?.maxOutputTokens ?? 1024} required /></Field>
        <label><input name="vision" type="checkbox" defaultChecked={reasoning?.supportsVision} /> 支持视觉</label>
        <label><input name="toolImages" type="checkbox" defaultChecked={reasoning?.supportsToolResultImages} /> 原生支持工具结果带图</label>
        <label><input name="reasoning" type="checkbox" defaultChecked={reasoning?.supportsReasoning} /> 支持思考</label>
        <fieldset><legend>已知可用思考档位</legend>{Thinking.options.map(level =>
          <label key={level}><input type="checkbox" name="thinking" value={level} defaultChecked={reasoning?.thinkingLevels.includes(level)} /> {level} </label>)}</fieldset>
        <Field title="提示缓存"><select name="cache" defaultValue={reasoning?.promptCacheMode ?? 'unknown'}>
          <option value="unknown">未知</option><option value="implicit">隐式前缀缓存</option><option value="disabled">禁用客户端缓存选项</option>
        </select></Field>
      </> : <>
        <p className="m-muted">图像能力由用户声明。比例、分辨率留空表示未知。</p>
        {tri('edits', '传图编辑', image?.edits)}{tri('mask', '原生 Mask', image?.mask)}{tri('outpaint', '原生 Outpaint', image?.outpaint)}
        <Field title="参考图上限"><input name="refs" type="number" min="0" max="100" defaultValue={image?.maxReferences ?? ''} /></Field>
        <Field title="比例（逗号分隔）"><input name="ratios" defaultValue={image?.ratios.join(', ')} /></Field>
        <Field title="分辨率（逗号分隔）"><input name="resolutions" defaultValue={image?.resolutions.join(', ')} /></Field>
      </>}
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button type="submit">保存模型</button><button type="button" onClick={close}>取消编辑</button></div>
  </form>;
}

function DefaultRoles({ config, request }: { config: Settings['config']; request: Request }) {
  const [imageId, setImageId] = useState(config.defaults.image ?? '');
  const image = config.models.find(item => item.id === imageId);
  const option = (model: ModelProfile) => <option key={model.id} value={model.id}>
    {model.name ?? model.modelId} · {config.providers.find(item => item.id === model.providerId)?.name}
  </option>;
  return <section><h3>默认角色</h3><form onSubmit={submit(fields => {
    const value = (name: string) => fields.get(name) || null;
    void request({ type: 'defaults', defaults: Defaults.parse({
      chat: value('chat'), auxiliary: value('auxiliary'), image: value('image'), ratio: value('ratio'), resolution: value('resolution')
    }) });
  })}>
    {(['chat', 'auxiliary'] as const).map(role => <Field key={role} title={role === 'chat' ? '默认对话模型' : '辅助模型'}>
      <select name={role} defaultValue={config.defaults[role] ?? ''}>
        <option value="">{role === 'chat' ? '未配置' : '继承默认对话模型'}</option>{config.models.filter(item => item.kind === 'reasoning').map(option)}
      </select>
    </Field>)}
    <Field title="默认图像模型"><select name="image" value={imageId} onChange={event => setImageId(event.target.value)}>
      <option value="">未配置</option>{config.models.filter(item => item.kind === 'image').map(option)}
    </select></Field>
    {image?.kind === 'image' && <div className="m-model-fields" key={imageId}>
      <Field title="默认图像比例"><select name="ratio" defaultValue={imageId === config.defaults.image ? config.defaults.ratio ?? '' : ''}>
        <option value="">未配置</option>{image.ratios.map(item => <option key={item}>{item}</option>)}
      </select></Field>
      <Field title="默认图像分辨率"><select name="resolution" defaultValue={imageId === config.defaults.image ? config.defaults.resolution ?? '' : ''}>
        <option value="">未配置</option>{image.resolutions.map(item => <option key={item}>{item}</option>)}
      </select></Field>
    </div>}
    <button type="submit">保存默认角色</button>
  </form></section>;
}

function NetworkForm({ network, request }: { network: NetworkProfile; request: Request }) {
  const [mode, setMode] = useState(network.mode);
  const [error, setError] = useState('');
  const manual = mode === 'http' || mode === 'socks5';
  return <section><h3>网络代理</h3><form onSubmit={submit(fields => {
    const parsed = NetworkProfile.safeParse(manual ? { mode, address: fields.get('proxy') } : { mode });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setError('');
    void request({ type: 'network', network: parsed.data });
  })}>
    <Field title="出站模式"><select value={mode} onChange={event => setMode(event.target.value as NetworkProfile['mode'])}>
      <option value="system">跟随系统</option><option value="direct">直连</option>
      <option value="http">手动 HTTP</option><option value="socks5">手动 SOCKS5</option>
    </select></Field>
    {manual && <Field title="代理地址"><input name="proxy" placeholder="127.0.0.1:8080" required defaultValue={'address' in network ? network.address : ''} /></Field>}
    {error && <p role="alert">{error}</p>}
    <button type="submit">保存代理</button>
  </form></section>;
}

function GlobalInstructionsForm({ ready }: { ready: boolean }) {
  const [text, setText] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!ready) return;
    let active = true;
    void window.morpho.preferences({ type: 'getGlobal' }).then(res => {
      if (!active) return;
      if (res.ok) setText(res.value.globalInstructions ?? '');
      else setStatus(res.error.message);
    }).catch(() => { if (active) setStatus('无法读取全局自定义指令。'); });
    return () => { active = false; };
  }, [ready]);
  return <section><h3>全局自定义指令</h3>
    <p className="m-muted">适用于所有项目的个人偏好，可被项目指令覆盖；不写入项目备份或项目记忆。</p>
    <form onSubmit={submit(() => {
      setBusy(true); setStatus('');
      void window.morpho.preferences({ type: 'setGlobalInstructions', instructions: text }).then(res => {
        if (res.ok) { setText(res.value.globalInstructions ?? ''); setStatus('已保存全局自定义指令。'); }
        else setStatus(res.error.message);
      }).catch(() => setStatus('全局自定义指令保存失败。')).finally(() => setBusy(false));
    })}>
      <Field title="全局自定义指令"><textarea aria-label="全局自定义指令" rows={3} maxLength={16000} disabled={!ready || busy} value={text} onChange={e => setText(e.target.value)} /></Field>
      {status && <p role="status" data-testid="global-instructions-status">{status}</p>}
      <button type="submit" disabled={!ready || busy}>保存全局指令</button>
    </form>
  </section>;
}

function DebugTraceSettings({ ready }: { ready: boolean }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!ready) return;
    let active = true;
    void window.morpho.preferences({ type: 'getGlobal' }).then(result => {
      if (!active) return;
      if (result.ok) { setEnabled(result.value.debugTraces ?? false); setError(result.value.debugTraceError ?? ''); }
      else setError(result.error.message);
    }).catch(() => { if (active) setError('无法读取调试记录设置。'); });
    return () => { active = false; };
  }, [ready]);
  return <section><h3>调试记录</h3>
    <p className="m-muted">记录可能包含项目正文。关闭后停止记录后续请求，已开始的记录会完成保存。</p>
    <label><input type="checkbox" checked={enabled ?? false} disabled={!ready || enabled === null || busy}
      onChange={event => {
        const checked = event.target.checked;
        setBusy(true);
        setEnabled(checked);
        void window.morpho.preferences({ type: 'setDebugTraces', enabled: checked }).then(result => {
          if (result.ok) { setEnabled(result.value.debugTraces ?? false); setError(result.value.debugTraceError ?? ''); }
          else { setEnabled(enabled); setError(result.error.message); }
        }).catch(() => { setEnabled(enabled); setError('无法保存调试记录设置。'); }).finally(() => setBusy(false));
      }} /> 启用调试记录</label>
    {' '}<button type="button" disabled={!ready} onClick={() => {
      void window.morpho.preferences({ type: 'openDebugTraces' }).then(result => {
        if (!result.ok) setError(result.error.message);
      }).catch(() => setError('无法打开调试目录。'));
    }}>打开调试目录</button>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function formatUsage(usage: UsageReport | null) {
  if (!usage) return '用量未知';
  const fields = { input: '输入', output: '输出', total: '合计', cacheRead: '缓存读取', cacheWrite: '缓存写入', reasoning: '思考' } as const;
  return '服务商用量 · ' + (Object.keys(fields) as (keyof typeof fields)[])
    .map(key => fields[key] + ' ' + (usage[key] ?? '未知')).join(' · ');
}

function Diagnostics({ config, request, ready }: { config: Settings['config']; request: Request; ready: boolean }) {
  const models = config.models.filter(model => model.kind === 'reasoning');
  const [modelId, setModelId] = useState('');
  const [running, setRunning] = useState(false);
  const [text, setText] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [status, setStatus] = useState('');
  const active = useRef<string | null>(null);
  const id = models.some(item => item.id === modelId) ? modelId : models[0]?.id ?? '';
  const model = models.find(item => item.id === id);
  useEffect(() => {
    const unsubscribe = window.morpho.onDiagnostic(event => {
      if (event.requestId !== active.current) return;
      if (event.type === 'text') setText(current => current + event.delta);
      else if (event.type === 'reasoning') setReasoning(current => current + event.delta);
      else if (event.type === 'done' || event.type === 'error') {
        active.current = null;
        setRunning(false);
        setStatus(event.type === 'done' ? `已结束（${event.finish}） · ${formatUsage(event.usage)}`
          : (event.partial ? '输出中断 · ' : '') + event.message);
      }
    });
    return () => {
      unsubscribe();
      if (active.current) void window.morpho.model({ type: 'cancel', requestId: active.current }).catch(() => undefined);
      active.current = null;
    };
  }, []);
  useEffect(() => {
    if (!ready && active.current) {
      active.current = null;
      setRunning(false);
      setStatus('后端已断开，诊断结果未确认。');
    }
  }, [ready]);
  return <section><h3>连接测试与请求诊断</h3>
    <p className="m-muted">每次运行会向所选端点发出一次模型请求，可能产生费用。图像诊断使用内置蓝色样本。</p>
    <form onSubmit={submit(fields => {
      const diagnostic = DiagnosticInput.safeParse({
        requestId: crypto.randomUUID(), modelId: id, prompt: fields.get('prompt'), sample: fields.get('sample'), thinking: fields.get('thinking') || undefined
      });
      if (!diagnostic.success || active.current) { if (!active.current) setStatus('请选择模型并填写诊断输入。'); return; }
      const requestId = diagnostic.data.requestId;
      active.current = requestId;
      setRunning(true); setText(''); setReasoning(''); setStatus('正在等待响应…');
      void request({ type: 'diagnose', diagnostic: diagnostic.data }).then(result => {
        if (result?.kind === 'ack' || active.current !== requestId) return;
        active.current = null;
        setRunning(false);
        setStatus('诊断请求未确认。');
      });
    })}>
      <fieldset disabled={!ready || !id || running}>
        <Field title="诊断模型"><select value={id} onChange={event => setModelId(event.target.value)}>
          {models.map(item => <option key={item.id} value={item.id}>
            {item.name ?? item.modelId} · {config.providers.find(provider => provider.id === item.providerId)?.name}
          </option>)}
        </select></Field>
        <Field title="样本"><select name="sample"><option value="text">文本</option><option value="image">用户图片</option>
          <option value="tool-image">工具结果图片</option></select></Field>
        <Field title="思考档位"><select name="thinking" key={id}><option value="">服务默认</option>
          {model?.kind === 'reasoning' && model.thinkingLevels.map(level => <option key={level}>{level}</option>)}
        </select></Field>
        <Field title="诊断输入"><textarea name="prompt" rows={2} required maxLength={4000} defaultValue="请简短说明收到的内容。" /></Field>
        <button type="submit">运行模型测试</button>
      </fieldset>
      {running && <button type="button" onClick={() => { if (active.current) void request({ type: 'cancel', requestId: active.current }); }}>停止请求</button>}
    </form>
    {status && <p role="status" data-testid="model-diagnostic-status">{status}</p>}
    {reasoning && <section><h4>思考摘要</h4><pre data-testid="model-diagnostic-reasoning">{reasoning}</pre></section>}
    {text && <section><h4>模型输出</h4><pre data-testid="model-diagnostic-text">{text}</pre></section>}
  </section>;
}

export function ModelSettings({ value, ready, onUpdate, onClose, projectOptions }: {
  value: Settings | null; ready: boolean; onUpdate: (value: Settings | null) => void; onClose: () => void; projectOptions?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [providerEdit, setProviderEdit] = useState<'new' | 'edit' | null>(null);
  const [modelEdit, setModelEdit] = useState('');
  const [confirmed, setConfirmed] = useState<{ text: string; input: ModelRequest } | null>(null);
  const config = value?.config;
  const provider = config?.providers.find(item => item.id === selectedId) ?? config?.providers[0];
  const models = config?.models.filter(item => item.providerId === provider?.id) ?? [];
  useEffect(() => { dialog.current?.showModal(); }, []);
  async function consume(operation: () => Promise<ModelResult>) {
    setMessage('');
    try {
      const result = await operation();
      if (result.kind === 'settings') onUpdate(result.settings);
      if (result.kind === 'error') {
        setMessage(result.message);
        if (result.code === 'config-read') onUpdate(null);
      }
      return result;
    } catch { setMessage('请求未确认，请检查后端连接后重新查询配置。'); }
  }
  const request: Request = async input => {
    const result = await consume(() => window.morpho.model(input));
    if (result?.kind === 'error' && result.code === 'reset-connection' && input.type === 'provider') {
      setConfirmed({ text: result.message, input: { ...input, resetConnection: true } });
    }
    if (result?.kind === 'error' && result.code === 'clear-defaults' &&
      (input.type === 'provider' || input.type === 'model' || input.type === 'deleteModel' || input.type === 'deleteProvider')) {
      setConfirmed({ text: result.message + '。也可取消并先重新选择默认模型。', input: { ...input, clearDefaults: true } });
    }
    return result;
  };
  useEffect(() => {
    if (!ready) return;
    let active = true;
    void window.morpho.model({ type: 'get' }).then(result => {
      if (!active) return;
      if (result.kind === 'settings') onUpdate(result.settings);
      else if (result.kind === 'error') { setMessage(result.message); onUpdate(null); }
    }).catch(() => { if (active) setMessage('无法查询模型设置。'); });
    return () => { active = false; };
  }, [ready, onUpdate]);
  return <dialog ref={dialog} className="m-model-settings" aria-label="模型设置" onCancel={event => { event.preventDefault(); onClose(); }}>
    <header><h2>模型设置</h2><button type="button" onClick={onClose}>关闭设置</button></header>
    {projectOptions}
    <button type="button" disabled={!ready} onClick={() => void request({ type: 'get' })}>重新查询模型设置</button>
    {!ready && <p>后端已断开。</p>}
    {message && <p role="alert">{message}</p>}
    {confirmed && <div role="group" aria-label="确认配置变更">
      <p>{confirmed.text}</p>
      <button type="button" disabled={!ready} onClick={() => {
        const input = confirmed.input;
        setConfirmed(null);
        void request(input).then(result => {
          if (result?.kind === 'settings') { setProviderEdit(null); setModelEdit(''); }
        });
      }}>确认清除并保存</button>
      <button type="button" onClick={() => setConfirmed(null)}>取消确认</button>
    </div>}
    {config && <>
      <fieldset disabled={!ready}>
        <legend>服务商与模型</legend>
        <div className="actions">
          <Field title="服务商"><select value={provider?.id ?? ''} onChange={event => { setSelectedId(event.target.value); setProviderEdit(null); setModelEdit(''); }}>
            {!provider && <option value="">未配置</option>}
            {config.providers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></Field>
          <button type="button" onClick={() => setProviderEdit('new')}>添加服务商</button>
          {provider && <>
            <button type="button" onClick={() => setProviderEdit('edit')}>编辑服务商</button>
            <button type="button" onClick={() => {
              if (window.confirm('删除该服务商及其模型和凭证？')) void request({ type: 'deleteProvider', id: provider.id });
            }}>删除服务商</button>
          </>}
        </div>
        {providerEdit && <ProviderForm key={providerEdit + provider?.id} provider={providerEdit === 'edit' ? provider : undefined} request={request} close={() => setProviderEdit(null)} />}
        {provider && <>
          <p>{protocolLabel[provider.protocol]} · {provider.baseUrl}</p>
          <div className="actions">
            <span data-testid="credential-status">凭证 · {statusLabel[value.credentials[provider.id] ?? 'missing']}</span>
            <button type="button" onClick={() => void consume(() => window.morpho.credential({ providerId: provider.id, action: 'enter' }))}>录入凭证</button>
            <button type="button" onClick={() => {
              if (window.confirm('删除当前服务商的凭证？')) void consume(() => window.morpho.credential({ providerId: provider.id, action: 'delete' }));
            }}>删除凭证</button>
          </div>
          <ul>{models.map(model => <li key={model.id}>
            <strong>{model.name ?? model.modelId}</strong> {model.kind === 'reasoning' ? '对话' : '图像'} · {model.modelId}
            {' '}<button type="button" onClick={() => setModelEdit(model.id)}>编辑 {model.modelId}</button>
            {' '}<button type="button" onClick={() => {
              if (window.confirm('删除模型 ' + model.modelId + '？')) void request({ type: 'deleteModel', id: model.id });
            }}>删除 {model.modelId}</button>
          </li>)}</ul>
          <button type="button" onClick={() => setModelEdit('new')}>添加模型</button>
          {modelEdit && <ModelForm key={provider.id + modelEdit} provider={provider} profile={models.find(item => item.id === modelEdit)} request={request} close={() => setModelEdit('')} />}
        </>}
      </fieldset>
      <fieldset disabled={!ready}>
        <legend>全局配置</legend>
        <DefaultRoles key={JSON.stringify([config.models, config.defaults])} config={config} request={request} />
        <NetworkForm key={JSON.stringify(config.network)} network={config.network} request={request} />
        <GlobalInstructionsForm ready={ready} />
        <DebugTraceSettings ready={ready} />
        <SkillsPanel ready={ready} />
      </fieldset>
      <Diagnostics config={config} request={request} ready={ready} />
    </>}
  </dialog>;
}
