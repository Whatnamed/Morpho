# 当前模型接入服务（PM-05）

PM-05 交付全局设置、BYOK、OpenAI-compatible Responses 调用和出站传输。首页和工作台共用模型设置入口。真实服务商验收状态及实测记录见[M0 阶段验收记录](../operations/m0-validation.md#pm-05-模型接入验证)。

## 配置与凭证

- utilityProcess 的 `ModelConfigService` 管理 `~/.morpho/model-config.json`。版本 1 使用共享 Zod 合同，校验档案、默认角色和连接关系，并通过临时文件与原子替换保存。读取失败会返回可见错误并保留原文件。测试可通过 `MORPHO_DATA_DIRECTORY` 隔离。
- 服务商的稳定 `id` 关联多个模型档案。不同服务商可有相同的请求 `modelId`。对话档案保存窗口、视觉、工具结果图像、思考档位和缓存策略。pi-ai 目录的 OpenAI Responses 档案可用作填写参考。GrsAI 图像档案记录编辑、参考图上限、Mask、Outpaint、比例与分辨率，未知项可留空。产品设置中的能力值由用户为实际端点确认。
- 默认对话、辅助和图像模型按档案类型校验。消费辅助角色时使用 `defaults.auxiliary ?? 会话选定模型 ?? defaults.chat`。依赖已删除、改接线或重新标识的档案时，先重新指定默认角色，或在变更时明确清除。图像默认比例与分辨率来自所选图像档案。
- Main 在独立的信任窗口接收密码字段。Renderer 只看到 `missing/saved/temporary/unavailable/unreadable`。Windows `safeStorage` 的密文记录位于全局根目录 `credentials/<credentialRef>.json`。加密内容绑定服务商 ID、协议和 Base URL。修改连接生成新引用，旧凭证失效。当次使用仅存在 Main 内存，替换旧记录后重启需重录。
- utilityProcess 按当前服务商档案向 Main 请求凭证。凭证原值仅通过内部进程能力传给请求方。工作台 IPC 暴露配置、已配置服务商的模型列表、凭证录入/删除和诊断启动/停止。请求目标由已保存的协议和 Base URL 决定。HTTPS 校验证书，带凭证的 HTTP 请求要求本机回环目标与本机代理或直连。模型请求和列表拦截重定向。

## 调用面

| 消费方 | 当前入口 |
| --- | --- |
| PM-06 | `ModelAdapter.stream` 为 Pi 提供实时原生事件；与诊断共用下方 Responses 调用、终止校验及出站配置。详见[当前 Runtime 服务](runtime-services.md)。 |
| PM-06 / PM-07 | `ModelConfigService.read()` 读取有效档案。`ModelAdapter.run(connection, context, options)` 使用冻结的配置、凭证、`AbortSignal` 和 pi-ai `Context`，提供实时文本/思考增量及最终 `AssistantMessage`。 |
| PM-06 / PM-07 | `convertToLlm(profile, context)` 校验图片输入。在不支持原生工具结果图像的视觉端点上，工具结果留下文本和 call ID，图像作为紧随其后的只读观察消息发送。后端负责从真实资产物化像素。 |
| PM-08 / PM-16 | 消费对应全局配置及 `OutboundNetwork.withRoute(network, signal, run)`。在回调中发起请求并消费响应体，回调退出后关闭本次出站连接。模型、列表、普通图片下载和搜索请求形态已通过同一传输验证，PM-08 图像客户端已接入同一网络策略，搜索客户端归 PM-16。 |
| PM-09 | 复用纯 Node `ModelAdapter` 和 `OutboundNetwork`。系统代理解析及凭证查询由调用宿主注入。 |

Responses 使用 pi-ai 1.6.1 的公开适配器，提供真实 SSE 语义与原有工具调用结构。档案没有声明所选思考档位时提前拒绝。若服务商报告用量，以 `ModelCompletion.usage` 为准，字段缺失时保持未知，包括缓存或推理计数。pi-ai 消息里的标准化默认值不用于对外报告。本任务没有估算计费。当前只对接 Responses 的隐式缓存路径。

诊断用独立请求 ID 关联增量和结束状态，使用后端生成的蓝色 PNG。诊断请求最长 45 秒，列表 25 秒。取消关停本地请求，错误使用固定分类，保留已到达的输出。连接测试会向所选模型实际发送一次推理请求。退出设置会取消界面中的在途诊断。

## 系统代理边界

跟随系统时，Main 用独立 Electron Session 对实际目标 URL 调用 `resolveProxy`，Node 使用该结果创建显式 dispatcher。首条结果为 `DIRECT` 时直连。当前识别 HTTP CONNECT、HTTPS CONNECT 和 SOCKS5。手工代理支持无认证的 HTTP CONNECT 与 SOCKS5。系统 PAC 返回多条候选时只使用首条，失败后停止，避免对交付状态不明的推理重发。系统 SOCKS4、代理认证或集成认证暂未接通。直连显式使用普通连接池。[代理诊断](../operations/m0-validation.md#pm-05-模型接入验证) · [Electron Session](https://www.electronjs.org/docs/latest/api/session#sesresolveproxyurl) · [Chromium 代理解析](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md)
