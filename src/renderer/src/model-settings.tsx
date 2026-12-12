import { useText } from "./text";
import { cloneElement, useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import {
  Defaults, DiagnosticInput, ModelProfile, NetworkProfile, ProviderInput, tavily, Thinking,
  type ModelRequest, type ModelResult, type ModelSettings as Settings, type Provider, type UsageReport
} from '../../shared/model-config';
import type { DesktopProjectValue, SettingsLocation, SettingsSection } from '../../shared/contracts';
import { OperationSettings } from './operation-settings';
import { AppStorageDiagnostics, GeneralPreferences } from './preference-settings';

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
  const t = useText();
  const [error, setError] = useState('');
  const [protocol, setProtocol] = useState<Provider['protocol']>(provider?.protocol ?? 'openai-responses');
  const [url, setUrl] = useState(provider?.baseUrl ?? '');
  return <form onSubmit={submit(fields => {
    const parsed = ProviderInput.safeParse({
      id: provider?.id, name: fields.get('name'), protocol: fields.get('protocol'), baseUrl: fields.get('url')
    });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setError('');
    void request({ type: 'provider', provider: parsed.data }).then(result => { if (result?.kind === 'settings') close(); });
  })}>
    <Field title={t("服务商名称")}><input name="name" defaultValue={provider?.name} required maxLength={300} /></Field>
    {!provider && <div className="actions">
      <button type="button" onClick={() => { setProtocol('openai-responses'); setUrl('https://api.openai.com/v1'); }}>{t("OpenAI 官方地址")}</button>
      <button type="button" onClick={() => { setProtocol('grsai'); setUrl('https://grsai.dakka.com.cn'); }}>{t("GrsAI 实测地址")}</button>
    </div>}
    <Field title={t("协议")}><select name="protocol" value={protocol} onChange={event => setProtocol(event.target.value as Provider['protocol'])}>
      {Object.entries(protocolLabel).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
    </select></Field>
    <Field title="Base URL"><input name="url" placeholder="https://example.com/v1" value={url} onChange={event => setUrl(event.target.value)} required /></Field>
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button type="submit">{t("保存服务商")}</button><button type="button" onClick={close}>{t("取消编辑")}</button></div>
  </form>;
}

function ModelForm({ provider, profile, request, close, active }: { provider: Provider; profile?: ModelProfile; request: Request; close: () => void; active: boolean }) {
  const t = useText();
  const id = useRef(profile?.id ?? crypto.randomUUID());
  const [modelId, setModelId] = useState(profile?.modelId ?? '');
  const modelIdRef = useRef(modelId);
  const [preset, setPreset] = useState<ModelProfile | undefined>(profile);
  const [fieldVersion, setFieldVersion] = useState(0);
  const [ids, setIds] = useState<string[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const listRequest = useRef<string>(undefined);
  const [error, setError] = useState('');
  const [presetMessage, setPresetMessage] = useState('');
  const reasoning = preset?.kind === 'reasoning' ? preset : undefined;
  const image = preset?.kind === 'image' ? preset : undefined;
  const reasoningProtocol = provider.protocol === 'openai-responses';
  useEffect(() => {
    if (!active) { setListBusy(false); return; }
    return () => {
      if (listRequest.current) void window.morpho.model({ type: 'cancel', requestId: listRequest.current }).catch(() => undefined);
      listRequest.current = undefined;
    };
  }, [active]);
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
    if (!modelId.trim()) { setError(t("请先填写模型 ID。")); return; }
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
    const requestId = crypto.randomUUID();
    listRequest.current = requestId;
    setListBusy(true);
    setError('');
    void window.morpho.model({ type: 'listModels', providerId: provider.id, requestId }).then(result => {
      if (listRequest.current !== requestId) return;
      if (result.kind === 'error') setError(result.message + t(" 可手填模型 ID。"));
      if (result?.kind !== 'modelIds') return;
      setIds(result.ids);
      setPresetMessage(result.ids.length ? '已取得模型 ID，端点能力需单独验证。' : '服务未返回模型 ID，可以手填。');
    }).catch(() => { if (listRequest.current === requestId) setError(t("模型列表未取得，可手填模型 ID。")); })
      .finally(() => { if (listRequest.current === requestId) { listRequest.current = undefined; setListBusy(false); } });
  }
  const tri = (name: string, title: string, value?: boolean | null) => <Field title={title}>
    <select name={name} defaultValue={value == null ? 'unknown' : String(value)}>
      <option value="unknown">{t("未知")}</option><option value="true">{t("支持（自声明）")}</option><option value="false">{t("不支持（自声明）")}</option>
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
    <Field title={t("模型 ID")}><input value={modelId} onChange={event => updateModelId(event.target.value)} required maxLength={300} /></Field>
    {reasoningProtocol && <div className="actions">
      <button type="button" onClick={getIds} disabled={listBusy}>{listBusy ? t("正在获取…") : t("获取模型列表")}</button>
      {ids.length > 0 && <Field title={t("服务商模型")}><select value={ids.includes(modelId) ? modelId : ''} onChange={event => updateModelId(event.target.value)}>
        <option value="">{t("选择列表中的 ID")}</option>{ids.map(item => <option key={item}>{item}</option>)}
      </select></Field>}
      <button type="button" onClick={applyPreset}>{t("套用目录能力")}</button>
    </div>}
    {!reasoningProtocol&&<><p>{t("GrsAI 使用手填模型 ID。")}</p><button type="button" onClick={applyPreset}>{t("套用实测图像档案")}</button></>}
    {presetMessage && <p>{presetMessage}</p>}
    <Field title={t("模型显示名（可选）")}><input name="displayName" defaultValue={profile?.name} maxLength={300} /></Field>
    <details open={!profile || fieldVersion > 0}>
    <summary>{t("高级能力")}</summary>
    <div key={fieldVersion} className="m-model-fields">
      {reasoningProtocol ? <>
        <Field title={t("上下文窗口")}><input name="context" type="number" min="16" defaultValue={reasoning?.contextWindow ?? 8192} required /></Field>
        <Field title={t("最大输出 Token")}><input name="output" type="number" min="16" defaultValue={reasoning?.maxOutputTokens ?? 1024} required /></Field>
        <label><input name="vision" type="checkbox" defaultChecked={reasoning?.supportsVision} /> {' '}{t("支持视觉")}</label>
        <label><input name="toolImages" type="checkbox" defaultChecked={reasoning?.supportsToolResultImages} /> {' '}{t("原生支持工具结果带图")}</label>
        <label><input name="reasoning" type="checkbox" defaultChecked={reasoning?.supportsReasoning} /> {' '}{t("支持思考")}</label>
        <fieldset><legend>{t("已知可用思考档位")}</legend>{Thinking.options.map(level =>
          <label key={level}><input type="checkbox" name="thinking" value={level} defaultChecked={reasoning?.thinkingLevels.includes(level)} /> {level} </label>)}</fieldset>
        <Field title={t("提示缓存")}><select name="cache" defaultValue={reasoning?.promptCacheMode ?? 'unknown'}>
          <option value="unknown">{t("未知")}</option><option value="implicit">{t("隐式前缀缓存")}</option><option value="disabled">{t("禁用客户端缓存选项")}</option>
        </select></Field>
      </> : <>
        <p className="m-muted">{t("图像能力由用户声明。比例、分辨率留空表示未知。")}</p>
        {tri('edits', '传图编辑', image?.edits)}{tri('mask', '原生 Mask', image?.mask)}{tri('outpaint', '原生 Outpaint', image?.outpaint)}
        <Field title={t("参考图上限")}><input name="refs" type="number" min="0" max="100" defaultValue={image?.maxReferences ?? ''} /></Field>
        <Field title={t("比例（逗号分隔）")}><input name="ratios" defaultValue={image?.ratios.join(', ')} /></Field>
        <Field title={t("分辨率（逗号分隔）")}><input name="resolutions" defaultValue={image?.resolutions.join(', ')} /></Field>
      </>}
    </div>
    </details>
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button type="submit">{t("保存模型")}</button><button type="button" onClick={close}>{t("取消编辑")}</button></div>
  </form>;
}

function DefaultRoles({ config, request }: { config: Settings['config']; request: Request }) {
  const t = useText();
  const [imageId, setImageId] = useState(config.defaults.image ?? '');
  const image = config.models.find(item => item.id === imageId);
  const option = (model: ModelProfile) => <option key={model.id} value={model.id}>
    {model.name ?? model.modelId} · {config.providers.find(item => item.id === model.providerId)?.name}
  </option>;
  return <section><h3>{t("默认角色")}</h3><form onSubmit={submit(fields => {
    const value = (name: string) => fields.get(name) || null;
    void request({ type: 'defaults', defaults: Defaults.parse({
      chat: value('chat'), auxiliary: value('auxiliary'), image: value('image'), ratio: value('ratio'), resolution: value('resolution')
    }) });
  })}>
    {(['chat', 'auxiliary'] as const).map(role => <Field key={role} title={role === 'chat' ? t("默认对话模型") : t("辅助模型")}>
      <select name={role} defaultValue={config.defaults[role] ?? ''}>
        <option value="">{role === 'chat' ? t("未配置") : t("使用会话有效模型")}</option>{config.models.filter(item => item.kind === 'reasoning').map(option)}
      </select>
    </Field>)}
    <Field title={t("默认图像模型")}><select name="image" value={imageId} onChange={event => setImageId(event.target.value)}>
      <option value="">{t("未配置")}</option>{config.models.filter(item => item.kind === 'image').map(option)}
    </select></Field>
    {image?.kind === 'image' && <div className="m-model-fields" key={imageId}>
      <Field title={t("默认图像比例")}><select name="ratio" defaultValue={imageId === config.defaults.image ? config.defaults.ratio ?? '' : ''}>
        <option value="">{t("未配置")}</option>{image.ratios.map(item => <option key={item}>{item}</option>)}
      </select></Field>
      <Field title={t("默认图像分辨率")}><select name="resolution" defaultValue={imageId === config.defaults.image ? config.defaults.resolution ?? '' : ''}>
        <option value="">{t("未配置")}</option>{image.resolutions.map(item => <option key={item}>{item}</option>)}
      </select></Field>
    </div>}
    <button type="submit">{t("保存默认角色")}</button>
  </form></section>;
}

function NetworkForm({ network, request }: { network: NetworkProfile; request: Request }) {
  const t = useText();
  const [mode, setMode] = useState(network.mode);
  const [error, setError] = useState('');
  const manual = mode === 'http' || mode === 'socks5';
  return <section><h3>{t("网络代理")}</h3><form onSubmit={submit(fields => {
    const parsed = NetworkProfile.safeParse(manual ? { mode, address: fields.get('proxy') } : { mode });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setError('');
    void request({ type: 'network', network: parsed.data });
  })}>
    <Field title={t("出站模式")}><select value={mode} onChange={event => setMode(event.target.value as NetworkProfile['mode'])}>
      <option value="system">{t("跟随系统")}</option><option value="direct">{t("直连")}</option>
      <option value="http">{t("手动 HTTP")}</option><option value="socks5">{t("手动 SOCKS5")}</option>
    </select></Field>
    {manual && <Field title={t("代理地址")}><input name="proxy" placeholder="127.0.0.1:8080" required defaultValue={'address' in network ? network.address : ''} /></Field>}
    {error && <p role="alert">{error}</p>}
    <button type="submit">{t("保存代理")}</button>
  </form></section>;
}

function GlobalInstructionsForm({ ready }: { ready: boolean }) {
  const t = useText();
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
    }).catch(() => { if (active) setStatus(t("无法读取全局自定义指令。")); });
    return () => { active = false; };
  }, [ready]);
  return <section><h3>{t("全局自定义指令")}</h3>
    <p className="m-muted">{t("适用于所有项目的个人偏好，可被项目指令覆盖；不写入项目备份或项目记忆。")}</p>
    <form onSubmit={submit(() => {
      setBusy(true); setStatus('');
      void window.morpho.preferences({ type: 'setGlobalInstructions', instructions: text }).then(res => {
        if (res.ok) { setText(res.value.globalInstructions ?? ''); setStatus(t("已保存全局自定义指令。")); }
        else setStatus(res.error.message);
      }).catch(() => setStatus(t("全局自定义指令保存失败。"))).finally(() => setBusy(false));
    })}>
      <Field title={t("全局自定义指令")}><textarea aria-label={t("全局自定义指令")} rows={3} maxLength={16000} disabled={!ready || busy} value={text} onChange={e => setText(e.target.value)} /></Field>
      {status && <p role="status" data-testid="global-instructions-status">{status}</p>}
      <button type="submit" disabled={!ready || busy}>{t("保存全局指令")}</button>
    </form>
  </section>;
}

function DebugTraceSettings({ ready }: { ready: boolean }) {
  const t = useText();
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
    }).catch(() => { if (active) setError(t("无法读取调试记录设置。")); });
    return () => { active = false; };
  }, [ready]);
  return <section><h3>{t("调试记录")}</h3>
    <p className="m-muted">{t("记录可能包含项目正文。关闭后停止记录后续请求，已开始的记录会完成保存。")}</p>
    <label><input type="checkbox" checked={enabled ?? false} disabled={!ready || enabled === null || busy}
      onChange={event => {
        const checked = event.target.checked;
        setBusy(true);
        void window.morpho.preferences({ type: 'setDebugTraces', enabled: checked }).then(result => {
          if (result.ok) { setEnabled(result.value.debugTraces ?? false); setError(result.value.debugTraceError ?? ''); }
          else { setEnabled(enabled); setError(result.error.message); }
        }).catch(() => { setEnabled(enabled); setError(t("无法保存调试记录设置。")); }).finally(() => setBusy(false));
      }} /> {' '}{t("启用调试记录")}</label>
    {' '}<button type="button" disabled={!ready} onClick={() => {
      void window.morpho.preferences({ type: 'openDebugTraces' }).then(result => {
        if (!result.ok) setError(result.error.message);
      }).catch(() => setError(t("无法打开调试目录。")));
    }}>{t("打开调试目录")}</button>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function formatUsage(usage: UsageReport | null) {
  if (!usage) return '用量未知';
  const fields = { input: '输入', output: '输出', total: '合计', cacheRead: '缓存读取', cacheWrite: '缓存写入', reasoning: '思考' } as const;
  return '服务商用量 · ' + (Object.keys(fields) as (keyof typeof fields)[])
    .map(key => fields[key] + ' ' + (usage[key] ?? '未知')).join(' · ');
}

function Diagnostics({ config, request, ready, providerId }: { config: Settings['config']; request: Request; ready: boolean; providerId: string }) {
  const t = useText();
  const models = config.models.filter(model => model.kind === 'reasoning' && model.providerId === providerId);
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
        setStatus(event.type === 'done' ? t("已结束（{0}） · {1}", (event.finish), (formatUsage(event.usage)))
          : (event.partial ? t("输出中断 · ") : '') + event.message);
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
      setStatus(t("后端已断开，诊断结果未确认。"));
    }
  }, [ready]);
  return <section><h3>{t("连接测试与请求诊断")}</h3>
    <p className="m-muted">{t("每次运行会向所选端点发出一次模型请求，可能产生费用。图像诊断使用内置蓝色样本。")}</p>
    <form onSubmit={submit(fields => {
      const diagnostic = DiagnosticInput.safeParse({
        requestId: crypto.randomUUID(), modelId: id, prompt: fields.get('prompt'), sample: fields.get('sample'), thinking: fields.get('thinking') || undefined
      });
      if (!diagnostic.success || active.current) { if (!active.current) setStatus(t("请选择模型并填写诊断输入。")); return; }
      const requestId = diagnostic.data.requestId;
      active.current = requestId;
      setRunning(true); setText(''); setReasoning(''); setStatus(t("正在等待响应…"));
      void request({ type: 'diagnose', diagnostic: diagnostic.data }).then(result => {
        if (result?.kind === 'ack' || active.current !== requestId) return;
        active.current = null;
        setRunning(false);
        setStatus(t("诊断请求未确认。"));
      });
    })}>
      <fieldset disabled={!ready || !id || running}>
        <Field title={t("诊断模型")}><select value={id} onChange={event => setModelId(event.target.value)}>
          {models.map(item => <option key={item.id} value={item.id}>
            {item.name ?? item.modelId} · {config.providers.find(provider => provider.id === item.providerId)?.name}
          </option>)}
        </select></Field>
        <Field title={t("样本")}><select name="sample"><option value="text">{t("文本")}</option><option value="image">{t("用户图片")}</option>
          <option value="tool-image">{t("工具结果图片")}</option></select></Field>
        <Field title={t("思考档位")}><select name="thinking" key={id}><option value="">{t("服务默认")}</option>
          {model?.kind === 'reasoning' && model.thinkingLevels.map(level => <option key={level}>{level}</option>)}
        </select></Field>
        <Field title={t("诊断输入")}><textarea name="prompt" rows={2} required maxLength={4000} defaultValue="请简短说明收到的内容。" /></Field>
        <button type="submit">{t("运行模型测试")}</button>
      </fieldset>
      {running && <button type="button" onClick={() => { if (active.current) void request({ type: 'cancel', requestId: active.current }); }}>{t("停止请求")}</button>}
    </form>
    {status && <p role="status" data-testid="model-diagnostic-status">{status}</p>}
    {reasoning && <section><h4>{t("思考摘要")}</h4><pre data-testid="model-diagnostic-reasoning">{reasoning}</pre></section>}
    {text && <section><h4>{t("模型输出")}</h4><pre data-testid="model-diagnostic-text">{text}</pre></section>}
  </section>;
}

const sections = {
  general: '通用', models: '模型与服务', ai: 'AI 偏好', operation: '操作与快捷键',
  network: '网络与搜索', storage: '存储与诊断'
} as const;

function ProjectOptions({ general, ready }: { general: boolean; ready: boolean }) {
  const t = useText();
  const [location, setLocation] = useState<DesktopProjectValue>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!ready || general) return;
    let current = true;
    void window.morpho.desktopProject({ type: 'location' }).then(value => {
      if (current) setLocation(value);
    }).catch(error => { if (current) setMessage(String(error)); });
    return () => { current = false; };
  }, [ready, general]);
  async function run(action: 'sample' | 'chooseLocation' | 'association') {
    setBusy(true); setMessage('');
    try {
      const result = await window.morpho.desktopProject(action === 'sample' ? { type: action, automatic: false } : { type: action });
      if (result.cancelled) return;
      if (action === 'chooseLocation') { setLocation(result); setMessage(t("已保存默认项目父目录。")); }
      if (action === 'sample') setMessage(t("已创建独立的示例项目。"));
      if (action === 'association') setMessage(t("已注册候选应用，请在系统设置中为 .morpho 选择 Morpho。"));
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  }
  return <section>
    {general ? <button type="button" disabled={!ready || busy} onClick={() => void run('sample')}>{t("重新创建示例项目")}</button> : <>
      <h3>{t("项目和文件")}</h3>
      {location?.parent && <p className="m-settings-path">{t("默认项目父目录")}{' '} <strong>{location.parent}</strong></p>}
      {location?.syncWarning && <p>{t("此父目录位于同步目录，项目打开时请避免跨设备同时编辑。")}</p>}
      <div className="actions">
        <button type="button" disabled={!ready || busy} onClick={() => void run('chooseLocation')}>{t("修改默认项目位置")}</button>
        {location?.canRegisterAssociation && <button type="button" disabled={!ready || busy}
          onClick={() => void run('association')}>{t("注册 .morpho 文件关联")}</button>}
      </div>
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

function TavilySettings({ value, request, credential, visible }: {
  value: Settings; request: Request; credential: (id: string, action: 'enter' | 'delete') => Promise<unknown>; visible: boolean;
}) {
  const t = useText();
  const [status, setStatus] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const active = useRef<string>(undefined);
  const canSearch = value.searchCredential === 'saved' || value.searchCredential === 'temporary';
  useEffect(() => {
    if (!visible) { setTesting(false); return; }
    return () => {
      if (active.current) void window.morpho.model({ type: 'cancel', requestId: active.current }).catch(() => undefined);
      active.current = undefined;
    };
  }, [visible]);
  async function testConnection() {
    const requestId = crypto.randomUUID();
    active.current = requestId;
    setTesting(true); setStatus('');
    const result = await window.morpho.model({ type: 'testSearch', requestId }).catch(() => null);
    if (active.current !== requestId) return;
    active.current = undefined;
    setTesting(false);
    setStatus(result?.kind === 'ack' ? t("Tavily 搜索端点已响应。")
      : result?.kind === 'error' ? result.message : t("未能确认 Tavily 测试结果。"));
  }
  return <section>
    <h3>{t("Tavily 搜索与网页正文")}</h3>
    <label><input type="checkbox" checked={value.config.search?.enabled ?? false} disabled={saving}
      onChange={event => {
        setSaving(true);
        void request({ type: 'search', enabled: event.target.checked }).finally(() => setSaving(false));
      }} /> {' '}{t("启用 Morpho 联网工具")}</label>
    <p>{t("Agent 可按需搜索公开网页、提取链接正文。搜索、提取与显式连接测试可能消耗 Tavily 额度。")}</p>
    <p>{t("此开关控制 Morpho 自己发出的请求。对话端点内部如何联网由服务商决定。")}</p>
    {value.config.search?.enabled && !canSearch && <p role="status">{t("录入可用的 Tavily 凭证后，会话才会获得联网工具。")}</p>}
    <div className="actions">
      <span data-testid="search-credential-status">{t("Tavily 凭证 ·")}{' '} {t(statusLabel[value.searchCredential ?? 'missing'])}</span>
      <button type="button" onClick={() => void credential(tavily.id, 'enter')}>{t("录入 Tavily 凭证")}</button>
      <button type="button" onClick={() => void credential(tavily.id, 'delete')}>{t("删除 Tavily 凭证")}</button>
      <button type="button" disabled={!canSearch || testing} onClick={() => void testConnection()}>{t("测试 Tavily 连接")}</button>
      {testing && <button type="button" onClick={() => { if (active.current) void request({ type: 'cancel', requestId: active.current }); }}>{t("停止测试")}</button>}
    </div>
    {status && <p role="status">{status}</p>}
  </section>;
}

export function ModelSettings() {
  const t = useText();
  const [value, setValue] = useState<Settings | null>(null);
  const [ready, setReady] = useState(false);
  const [section, setSection] = useState<SettingsSection>('general');
  const [profileEditing, setProfileEditing] = useState(false);
  const profileDirty = useRef(false);
  const [message, setMessage] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [providerEdit, setProviderEdit] = useState<'new' | 'edit' | null>(null);
  const [modelEdit, setModelEdit] = useState('');
  const [confirmed, setConfirmed] = useState<{ text: string; run: () => Promise<unknown> } | null>(null);
  const config = value?.config;
  const provider = config?.providers.find(item => item.id === selectedId) ?? config?.providers[0];
  const models = config?.models.filter(item => item.providerId === provider?.id) ?? [];
  function reportProfileDirty(dirty: boolean) {
    if (profileDirty.current === dirty) return;
    profileDirty.current = dirty;
    void window.morpho.settingsWindow({ type: 'profileDirty', dirty }).catch(error => setMessage(String(error)));
  }
  function closeProfile() {
    reportProfileDirty(false);
    setProfileEditing(false);
  }
  const switchSection = (next: SettingsSection) => {
    if (next !== 'general' && profileDirty.current && !window.confirm(t("放弃未保存的个人资料修改？"))) return;
    if (next !== 'general') closeProfile();
    setMessage(''); setConfirmed(null); setSection(next);
  };
  async function consume(operation: () => Promise<ModelResult>) {
    setMessage('');
    try {
      const result = await operation();
      if (result.kind === 'settings') setValue(result.settings);
      if (result.kind === 'error') {
        setMessage(result.message);
        if (result.code === 'config-read') setValue(null);
      }
      return result;
    } catch { setMessage(t("请求未确认，请检查后端连接后重新查询配置。")); }
  }
  async function credential(id: string, action: 'enter' | 'delete', confirmRecovery = false) {
    const result = await consume(() => window.morpho.credential({ providerId: id, action, confirmRecovery }));
    if (result?.kind === 'error' && result.code === 'unretrieved-images') {
      setMessage('');
      setConfirmed({ text: result.message, run: () => credential(id, action, true) });
    }
    return result;
  }
  const request: Request = async input => {
    const result = await consume(() => window.morpho.model(input));
    let retry: ModelRequest | undefined;
    if (result?.kind === 'error') {
      if (result.code === 'reset-connection' && input.type === 'provider') retry = { ...input, resetConnection: true };
      if (input.type === 'provider' || input.type === 'model' || input.type === 'deleteModel' || input.type === 'deleteProvider') {
        if (result.code === 'clear-defaults') retry = { ...input, clearDefaults: true };
        if (result.code === 'unretrieved-images') retry = { ...input, confirmRecovery: true };
      }
      if (retry) {
        const next = retry;
        setMessage('');
        setConfirmed({ text: result.message + (result.code === 'clear-defaults' ? t("。也可取消并先重新选择默认模型。") : ''), run: async () => {
          const saved = await request(next);
          if (saved?.kind === 'settings') { setProviderEdit(null); setModelEdit(''); }
        } });
      }
    }
    if (result?.kind === 'settings' && input.type === 'provider' && !input.provider.id) {
      setSelectedId(result.settings.config.providers.at(-1)?.id ?? '');
    }
    return result;
  };
  useEffect(() => {
    let current = true;
    const state = window.morpho.onState(result => setReady(result.status === 'ready'));
    const navigateTo = (location: SettingsLocation) => {
      switchSection(location.section);
      if (location.section === 'general' && location.editProfile) setProfileEditing(true);
    };
    const navigate = window.morpho.onSettingsSection(navigateTo);
    void window.morpho.getState().then(result => { if (current) setReady(result.status === 'ready'); })
      .catch(error => { if (current) setMessage(String(error)); });
    void window.morpho.settingsWindow({ type: 'section' }).then(location => {
      if (current && location) navigateTo(location);
    }).catch(error => { if (current) setMessage(String(error)); });
    return () => { current = false; state(); navigate(); };
  }, []);
  useEffect(() => {
    if (!ready) return;
    let current = true;
    let revision = 0;
    const read = () => {
      const token = ++revision;
      void window.morpho.model({ type: 'get' }).then(result => {
        if (!current || token !== revision) return;
        if (result.kind === 'settings') setValue(result.settings);
        if (result.kind === 'error') setMessage(result.message);
      }).catch(error => { if (current && token === revision) setMessage(String(error)); });
    };
    const unsubscribe = window.morpho.onSettingsNotice(notice => { if (notice === 'models') read(); });
    read();
    return () => { current = false; unsubscribe(); };
  }, [ready]);

  function close() {
    void window.morpho.settingsWindow({ type: 'close' }).catch(error => setMessage(String(error)));
  }
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      if (confirmed) setConfirmed(null);
      else if (profileEditing) {
        if (!profileDirty.current || window.confirm(t("放弃未保存的个人资料修改？"))) closeProfile();
      }
      else close();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [confirmed, profileEditing]);
  return <main className="m-model-settings" aria-label={t("Morpho 设置")}>
    <header><h1>{t("设置")}</h1><button type="button" onClick={close}>{t("关闭设置")}</button></header>
    <nav aria-label={t("设置分类")} className="actions">
      {Object.entries(sections).map(([id, title]) => <button type="button" key={id} aria-pressed={section === id}
        onClick={() => switchSection(id as SettingsSection)}>{t(title)}</button>)}
      <button type="button" onClick={() => void window.morpho.settingsWindow({ type: 'skills' })
        .catch(error => setMessage(String(error)))}>Skills</button>
    </nav>
    <h2>{t(sections[section])}</h2>
    {!ready && <p role="status">{t("正在等待后端连接。")}</p>}
    {message && <p role="alert">{message}</p>}
    {confirmed && <div role="group" aria-label={t("确认配置变更")}>
      <p>{confirmed.text}</p>
      <button type="button" disabled={!ready} onClick={() => {
        setConfirmed(null); void confirmed.run();
      }}>{t("确认清除并保存")}</button>
      <button type="button" onClick={() => setConfirmed(null)}>{t("取消确认")}</button>
    </div>}
    {section === 'general' && <>
      <GeneralPreferences ready={ready} editing={profileEditing} openEditor={() => setProfileEditing(true)}
        closeEditor={closeProfile} onDirty={reportProfileDirty} />
      <ProjectOptions general ready={ready} />
    </>}
    {section === 'storage' && <><ProjectOptions ready={ready} general={false} /><AppStorageDiagnostics /><DebugTraceSettings ready={ready} /></>}
    <div hidden={section !== 'operation'}><OperationSettings ready={ready} /></div>
    <div hidden={section !== 'ai'}>
      {config && <fieldset disabled={!ready}><DefaultRoles key={JSON.stringify([config.models, config.defaults])} config={config} request={request} /></fieldset>}
      <GlobalInstructionsForm ready={ready} />
    </div>
    {config && value && <fieldset hidden={section !== 'network'} disabled={!ready}>
      <NetworkForm key={JSON.stringify(config.network)} network={config.network} request={request} />
      <TavilySettings value={value} request={request} credential={credential} visible={section === 'network'} />
    </fieldset>}
    <div hidden={section !== 'models'}>
      <button type="button" disabled={!ready} onClick={() => void request({ type: 'get' })}>{t("重新查询模型设置")}</button>
      {config && value && <div className="m-settings-providers">
        <aside aria-label={t("服务商列表")}>
          <button type="button" disabled={!ready} onClick={() => { setProviderEdit('new'); setModelEdit(''); }}>{t("添加服务商")}</button>
          {config.providers.map(item => <button type="button" key={item.id} disabled={!ready}
            aria-pressed={provider?.id === item.id && providerEdit !== 'new'} aria-label={item.name} onClick={() => {
              setMessage(''); setConfirmed(null);
              setSelectedId(item.id); setProviderEdit(null); setModelEdit('');
            }}>
            <strong>{item.name}</strong><small>{t(protocolLabel[item.protocol])} · {t(statusLabel[value.credentials[item.id] ?? 'missing'])}</small>
          </button>)}
        </aside>
        <fieldset disabled={!ready}>
          <legend>{providerEdit === 'new' ? t("添加服务商") : provider?.name ?? t("服务商与模型")}</legend>
          {providerEdit && <ProviderForm key={providerEdit + provider?.id} provider={providerEdit === 'edit' ? provider : undefined}
            request={request} close={() => { setProviderEdit(null); setConfirmed(null); }} />}
          {providerEdit !== 'new' && provider && <>
            <p className="m-settings-path">{t(protocolLabel[provider.protocol])} · {provider.baseUrl}</p>
            <div className="actions">
              <button type="button" onClick={() => setProviderEdit('edit')}>{t("编辑服务商")}</button>
              <button type="button" onClick={() => {
                if (window.confirm(t("删除该服务商及其模型和凭证？"))) void request({ type: 'deleteProvider', id: provider.id });
              }}>{t("删除服务商")}</button>
            </div>
            <div className="actions">
              <span data-testid="credential-status">{t("凭证 ·")}{' '} {t(statusLabel[value.credentials[provider.id] ?? 'missing'])}</span>
              <button type="button" onClick={() => void credential(provider.id, 'enter')}>{t("录入凭证")}</button>
              <button type="button" onClick={() => {
                if (window.confirm(t("删除当前服务商的凭证？"))) void credential(provider.id, 'delete');
              }}>{t("删除凭证")}</button>
            </div>
            <h3>{t("模型")}</h3>
            <ul>{models.map(model => <li key={model.id}>
              <strong>{model.name ?? model.modelId}</strong> {model.kind === 'reasoning' ? t("对话") : t("图像")} · {model.modelId}
              {' '}<button type="button" onClick={() => setModelEdit(model.id)}>{t("编辑")}{' '} {model.modelId}</button>
              {' '}<button type="button" onClick={() => {
                if (window.confirm(t("删除模型 ") + model.modelId + '？')) void request({ type: 'deleteModel', id: model.id });
              }}>{t("删除")}{' '} {model.modelId}</button>
            </li>)}</ul>
            <button type="button" onClick={() => setModelEdit('new')}>{t("添加模型")}</button>
            {modelEdit && <ModelForm key={provider.id + provider.credentialRef + modelEdit} provider={provider}
              profile={models.find(item => item.id === modelEdit)} request={request} active={section === 'models'}
              close={() => { setModelEdit(''); setConfirmed(null); }} />}
            {provider.protocol === 'grsai' ? <p>{t("GrsAI 当前无已接入的独立连接测试。录入后可查看本地凭证状态。")}</p>
              : section === 'models' && <Diagnostics key={provider.id + provider.credentialRef} providerId={provider.id} config={config} request={request} ready={ready} />}
          </>}
        </fieldset>
      </div>}
    </div>
  </main>;
}
