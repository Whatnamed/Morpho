# 模型、搜索服务接入与出站策略

> 对话、诊断、辅助推理与 Agent Lab 共用同一套 Pi 适配器；图像执行见 [统一 ImageService](image-service.md)。验证边界：历史真实公网实测仅覆盖 AiJWS Responses（[PM-05](../operations/m0-validation.md#pm-05-模型接入验证) / [PM-09](../operations/pm-09-agent-lab-validation.md)）与 GrsAI 国内节点（[PM-08](../operations/pm-08-image-validation.md)）；GR-04 新增的 OpenAI Chat Completions、Anthropic Messages 与 Google Gemini Developer API 已完成离线 SDK/回环与 Windows 宿主验证，**尚未执行真网公网端点实测**（[GR-04 验证](../operations/gr-04-model-protocols-validation.md)）。

## 配置与凭证

- utilityProcess 的 `ModelConfigService` 管理 `~/.morpho/model-config.json`。版本 1 使用共享 Zod 合同，校验档案、默认角色和连接关系，并通过临时文件与原子替换保存。读取失败会返回可见错误并保留原文件。测试可通过 `MORPHO_DATA_DIRECTORY` 隔离。
- 服务商的稳定 `id` 关联多个模型档案。不同服务商可有相同的请求 `modelId`。对话档案保存窗口、视觉、工具结果图像、思考档位和缓存策略。Pi 本地目录仅作填写参考。图像档案记录编辑、参考图上限、Mask、Outpaint、比例与分辨率，未知项可留空。产品设置中的能力值由用户为实际端点确认。
- 默认对话、辅助和图像模型按档案类型校验。消费辅助角色时使用 `defaults.auxiliary ?? 会话选定模型 ?? defaults.chat`。依赖已删除、改接线或重新标识的档案时，先重新指定默认角色，或在变更时明确清除。图像默认比例与分辨率来自所选图像档案。
- Main 在独立的信任窗口接收密码字段。Renderer 只看到 `missing/saved/temporary/unavailable/unreadable`。Windows `safeStorage` 的密文记录位于全局根目录 `credentials/<credentialRef>.json`。加密内容绑定服务商 ID、协议和 Base URL。修改连接生成新引用，旧凭证失效。当次使用仅存在 Main 内存，替换旧记录后重启需重录。
- utilityProcess 按当前服务商档案向 Main 请求凭证。工作台读取有效档案与凭证状态，独立设置窗负责配置写入、模型列表、录入和诊断。凭证输入窗由设置窗持有，保存前复核连接绑定。请求目标由已保存的协议和 Base URL 决定。HTTPS 校验证书，带凭证的 HTTP 请求要求本机回环目标与本机代理或直连。出站请求拦截重定向。
- `model-config.json` 的可选 `search` 字段持有 Tavily 的启用状态、服务标识和独立凭证引用。Main 按固定 `https://api.tavily.com` 绑定凭证。设置中的连接测试发出一次小型搜索请求，搜索与抽取共享全局代理、请求取消和凭证存储。使用 [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) 与 [Tavily Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract)。

## 调用面

| 消费方 | 现行入口 |
| --- | --- |
| `AgentRuntime`（流式步进） | `ModelAdapter.stream` 为 Pi 提供实时原生事件；与诊断共用按协议选择的 SDK、终止校验及出站配置。详见 [Runtime 服务](runtime-services.md)。 |
| `AgentRuntime`（辅助摘要/诊断） | `ModelConfigService.read()` 读取有效档案；`ModelAdapter.run(connection, context, options)` 使用冻结配置、凭证、`AbortSignal` 与 pi-ai `Context`，提供增量与最终 `AssistantMessage`。 |
| `AgentRuntime`（多模态转换） | `convertToLlm(profile, context)` 校验图片输入。在不支持原生工具结果图像的视觉端点上，工具结果保留文本和 call ID，本批工具结果配对后按顺序发送只读图像观察。 |
| `ImageService` / Tavily / 列表 | 模型、列表、GrsAI 与 fal 任务及 Tavily 搜索/抽取共用 `OutboundNetwork.withRoute(network, signal, run)`，回调退出后关闭连接。 |
| Agent Lab | 直接复用纯 Node `ModelAdapter` 与 `OutboundNetwork`；系统代理解析与凭证查询由宿主注入。 |

## 对话协议与出站绑定

[protocols.ts](../../src/backend/models/protocols.ts) 静态调用 `@earendil-works/pi-ai` 1.6.1 的公开 `api/*`。每条连接只使用所选协议与显式凭证。下表路径追加在已保存的 Base URL 后。OpenAI 两类各自可用所绑定连接的 `GET /models`，其他协议手填 ID。

| 协议 | Base URL 示例与推理 POST | 认证、目录和能力 |
| --- | --- | --- |
| OpenAI Responses | `https://api.openai.com/v1` → `/responses` | Bearer。OpenAI 目录。沿用 `morpho-responses-<credentialRef>`，支持显式声明的工具结果图片。 |
| OpenAI Chat Completions | `https://api.openai.com/v1` → `/chat/completions` | Bearer。官方使用 `max_completion_tokens`，兼容地址使用 `max_tokens`。Pi 的 OpenAI 目录仅含 Responses，Chat 手填能力，`https://api.deepseek.com` 可套用对应 DeepSeek 目录。工具图片始终放在结果批次之后。 |
| Anthropic Messages | `https://api.anthropic.com` → `/v1/messages?beta=true` | `x-api-key`。Pi 使用 SDK 的 beta 方法，关闭额外 beta 功能、线程和自动续接。按 Anthropic 目录区分 adaptive effort 与预算式思考，后者在调用上限内为回答预留 1024 tokens。档案可选择显式临时缓存和原生工具结果带图。 |
| Google Gemini Developer API | `https://generativelanguage.googleapis.com/v1beta` → `/models/{id}:streamGenerateContent?alt=sse` | `x-goog-api-key`。Base URL 已带版本，ID 不含 `models/`。按 Google 目录和模型系列映射 thinking level 或 budget。Gemini 3 及以上可声明原生工具结果图片。未接入 Vertex、OAuth。 |

自定义端点的同名档案只是参考。手填参数以实际服务能力为准。主进程启动后端与 Lab 启动时移除影响 SDK 路由、凭证和调试日志的环境选项。注入的 fetch 在发送前核对完整 URL、方法和认证头，按协议只转发所需头。各 SDK 使用当前请求的路由和取消信号，传输层执行一次 POST，不跟随重定向。关闭 Pi 及 SDK 重试。上下文超限、限流、流中断和不确定提交不自动重发。

## 流、历史与用量

[StreamReport](../../src/backend/models/stream-report.ts) 与 Pi 的最终消息共同判断成功。Responses 需要 `response.completed`，达到输出上限可接受对应的 `response.incomplete`。Chat 需要有效 `finish_reason`，继续收取末尾的 usage-only chunk。Anthropic 核对消息起止、内容块配对及停止原因。Gemini 核对单个候选的 `STOP` 或 `MAX_TOKENS`，拒绝被拦截的回复。缺失终止、无有效内容或畸形工具批次不能派发工具。正常长度截断保留已有输出与已报告用量，Pi 阻止执行不完整调用。

同一协议、凭证引用及模型 ID 下保留必要的 Responses reasoning、Chat reasoning 字段和 details、Anthropic 签名、Gemini thoughtSignature。切换后由 Pi 转换调用与结果，去掉不兼容的思考和签名。Anthropic 缺签名的思考不转成可见回复。辅助压缩单独提取可见回复及工具事实，避免把内部推理序列化成用户文字。调试记录按实际 wire 结构去除签名和编码数据，能从本轮已登记像素唯一对应时记录真实来源。

`UsageReport` 仅记录提供方事件中的非负整数，缺项保持未知，明确返回的 0 保留。总计只取报告值，不估算费用。不同协议的输入、输出和缓存不能直接相加比较。

- Responses 使用原始 input/output 和 details。Chat 取 prompt/completion、total 及实际缓存和推理明细。
- [Anthropic](https://platform.claude.com/docs/en/build-with-claude/streaming) 的 `input_tokens` 不含缓存读写，两类缓存单列。以起始事件和后续累计值按字段更新，不累加 delta，不计算跨口径缓存比例。
- [Gemini](https://ai.google.dev/api/generate-content) 使用 `usageMetadata`。输入取 prompt，缓存计入输入并单列。输出取 candidates，thoughts 单列。

诊断使用独立请求 ID 和内置蓝色 PNG。对话诊断调用一次模型，普通输出上限 256 tokens，选用 Anthropic 思考时上限 2048，仍受档案限制。图像生成服务只展示本地凭证状态。具体诊断、列表与出站超时以 [`src/backend/models/adapter.ts`](../../src/backend/models/adapter.ts) 与 [`src/main/backend.ts`](../../src/main/backend.ts) 为准；设置窗关闭时取消自己的在途请求。

## 系统代理边界

跟随系统时，Main 用独立 Electron Session 对实际目标 URL 调用 `resolveProxy`，Node 使用该结果创建显式 dispatcher。首条结果为 `DIRECT` 时直连。当前识别 HTTP CONNECT、HTTPS CONNECT 和 SOCKS5。手工代理支持无认证的 HTTP CONNECT 与 SOCKS5。系统 PAC 返回多条候选时只使用首条，失败后停止，避免对交付状态不明的推理重发。系统 SOCKS4、代理认证或集成认证暂未接通。直连显式使用普通连接池。[代理诊断](../operations/m0-validation.md#pm-05-模型接入验证) · [Electron Session](https://www.electronjs.org/docs/latest/api/session#sesresolveproxyurl) · [Chromium 代理解析](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md)
