# GR-04 模型协议与图像接入验证

2026-12-13，基于 `d8622b6` 的 Windows 候选。产品、测试提交和 Windows Quality 结果见[整改 Map](morpho-global-review-remediation-map-2026-12-12.md#gr-04--主流模型协议与图像-provider-接入)。实际合同见[模型接入](../architecture/model-access.md)、[Agent Runtime](../architecture/agent-runtime.md)和[图像服务](../architecture/image-service.md)。

## 授权与证据范围

本轮真实服务商对话、辅助请求、图像生成、外部素材上传均为 **0 次**，未产生本轮调用费用。只核对本机 Morpho 连接类别（Responses、GrsAI）和既有授权记录，未读取用户密钥。旧额度有特定用途，本轮没有新的外部请求授权。测试均使用临时数据、合成密钥、合成项目及回环服务。模型名用于选择实际序列化逻辑，不代表已验证官方服务或账户可用性。

此前真实结果分见 [PM-05](m0-validation.md#pm-05-模型接入验证)、[PM-08](pm-08-image-validation.md) 和 [PM-09](pm-09-agent-lab-validation.md)。本轮没有复测历史中转、外部账户额度、代理在公网的连通性、实际思考效果、计费、fal CDN 可用性或图像质量。

## 选型与实现取舍

- `package-lock.json` 和 `npm ls` 确认 Pi 两包 1.6.1（MIT），Node 22.23.5。使用 `pi-ai` 已公开的 `./api/*`、`./providers/*` 与随包 SDK。OpenAI 7.59.0、Google GenAI 3.6.1 为 Apache-2.0，Anthropic SDK 0.129.0 为 MIT。没有升级 Pi、安装新依赖或更改配置版本、项目 Schema。
- 现有 GrsAI 单图异步接口继续直连。现有 Responses 连接没有可据以确认的图像队列合同。同步 OpenAI Images、Google 图像及 Pi [OpenRouter Images](https://github.com/earendil-works/pi/blob/v1.6.1/packages/ai/src/api/openrouter-images.ts) 没有在本轮确认可先保存再查询的原任务。后者支持引用图片、注入 fetch、取消与关闭重试，但 `responseId` 随最终的内联结果返回，无法据此恢复中途断开的请求。
- [Vercel generateImage](https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-image) 能统一结果、拆批和调整重试。[Fal 图像实现](https://github.com/vercel/ai/blob/main/packages/fal/src/fal-image-model.ts)（核对源码时 [@ai-sdk/fal 3.0.89](https://github.com/vercel/ai/blob/main/packages/fal/package.json)，Apache-2.0）提交后在内部取图。即使注入 fetch、禁用重试，也缺少提交完成即交给本地账本的独立回执。
- [fal JS client](https://github.com/fal-ai/fal-js/blob/main/libs/client/package.json)（源码标示 1.11.0，MIT）的 [queue](https://github.com/fal-ai/fal-js/blob/main/libs/client/src/queue.ts) 可以单独提交、查询及取消，但自带文件转换和队列重试配置。直接使用 [Queue HTTP](https://fal.ai/docs/documentation/model-apis/inference/queue) 即可复用现有网络、冻结引用、任务账本和受限下载。选取 Nano Banana 2 验证文生图及参考编辑，客户端不拆分槽位、不另传图床。服务商保留时限及结果域限制见[具体协议](../architecture/image-service.md#当前图像接入)。

## 组合验证

| 验证入口 | 已验证行为 |
| --- | --- |
| [Responses 与代理](../../src/backend/models/model-access.test.ts)、[凭证](../../src/main/credentials.test.ts) | 流式文本、思考、工具与实际图片、缺失或零用量、超时及取消。原配置保留、换地址重绑、同地址改协议拒用原凭证。回环 direct/system、HTTP CONNECT、SOCKS5、重定向拒绝、TLS 证书校验。 |
| [新增三协议](../../src/backend/models/protocols.test.ts)、[协议服务器](../../tests/protocol-fixture.ts) | `custom-chat`、`claude-sonnet-4-6`、`gemini-3-flash-preview` 的真实 SDK。核对 URL、方法、认证、思考、原始用量、双工具批次、图片字节、同连接签名和跨连接隔离。限流、服务错误、鉴权、上下文超限、缺终止、截断、错误参数、空回复、拦截、取消、非本机代理拒绝及 POST 计数。 |
| [Runtime](../../src/backend/agent/runtime.test.ts)、[Lab](../../src/backend/agent/lab.test.ts) | SQLite 项目中读取真实图片并创建主题卡，重开同一会话切回 Responses，旧推理不会送至新连接。指定新增协议为辅助模型，验证 checkpoint。截断工具不产生新对象。Lab 覆盖 Gemini 回环对话及摘要计数、Responses CLI 额度和待批生图。 |
| [图像](../../src/backend/images/service.test.ts) | GrsAI 三模型映射、已知任务、孤立 unknown、撤销、数据抢救及重开。fal 重复授权只提交一次，重启换凭证不查询，恢复原凭证后用原 ID 取回。拒绝错误主机，恢复下载并比对保存文件。用原图做参考编辑，检查原始字节及无认证下载。丢回执后只有明确重发会新增 POST。取消请求后仍查询，失败和结果过期分别保留。 |
| [桌面模型](../../tests/model-access.spec.ts)、[设置与网络](../../tests/pm16-settings-network.spec.ts) | Windows 生产与打包宿主验证新增 SDK 实际请求，独立设置及凭证窗、列表或手填、套用能力、编辑及默认角色、思考与工具图片诊断。已采用图片和文档源文件失效后，切换视觉模型保留会话、文字和附件。缺生图模型时工具明确失败且可打开设置，未建立付费任务。 |

真实兼容范围由各端点决定。Chat 需支持流式工具、`stream_options.include_usage` 与对应的输出上限字段。Anthropic 需兼容 SDK 的请求路径和所选思考方式。Gemini 的合成工具诊断与跨端点历史是否被实际服务接受仍待授权实测。没有为未知服务伪造签名或重放其他模型的加密内容。
