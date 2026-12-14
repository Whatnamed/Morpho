# Agent Harness 与 Runtime

> 本文定义 Pi Core 集成硬规则、三段式 Context、三档 `PolicyGate`、双通道结果、轻恢复与 Agent Lab 的架构边界；具体服务契约、工具分组与运行预算见 [Runtime 服务](runtime-services.md)，产品行为见 [产品规格](../product/README.md)，验收进度见 [Program Map](../operations/program-map.md)。历史研究依据：[技术收口稿](https://github.com/Whatnamed/Morpho-Notes/blob/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2/drafts/2026-11-25-agent-harness-runtime-architecture.md)。

## 架构选择与范围

采用 **`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` + Morpho 领域 Harness**，工具使用 Zod v4 单源定义、Pi 原生双通道结果，采用三段式 Context 和三档权限；同核 Agent Lab 直接调用 Runtime。ImageService 独立，不以 Agent Run 生命周期管理已提交图像任务。不预建多 Agent 编排、独立 Memory Agent、向量库、双引擎抽象、通用工具恢复账本或完整评测平台。

## 总体架构与状态所有权

### 分层与进程边界

桌面端使用一个 **Electron `utilityProcess`** 承载本地后端模块化单体（避免 PDF 解析、图片处理与流式模型处理阻塞 Main 与 UI 线程）[T1]；Renderer 通过 Main/Preload 暴露的受限 IPC/消息信道通信。Runtime 自身保持为纯 Node.js 模块（零 DOM/Electron 依赖），Agent Lab 在 Node.js 进程内直接 `import` 同一内核。

```mermaid
flowchart TB
  UI["Renderer: React / React Flow / Image Editor"]
  MAIN["Electron Main + Preload: 窗口 / 受限 IPC / 凭证管理"]

  subgraph BACKEND["本地 Node.js 后端 (Electron utilityProcess / Agent Lab 同构直连)"]
    RT["MorphoAgentRuntime: 每 Session 独立运行实例"]
    PI["Pi Agent Core: 模型-工具循环 / 流式事件 / Steer"]
    CTX["Context 装配与 Skill 加载"]
    TOOLS["Zod 领域工具 + PolicyGate (Tier 0/1/2)"]
    WS["Workspace 与 Memory 领域命令 (OCC / 撤销)"]
    IMG["ImageService: 计划编译 / 付费授权 / 槽位账本 / 恢复"]
    LLM["ModelAdapter: pi-ai + ModelProfile 能力护栏"]
  end

  STORE["本地存储与资产层 (与本地数据专题对齐)"]
  MPROV["推理模型 Provider"]
  IPROV["图像 Provider"]

  UI <--> MAIN
  MAIN <--> RT
  MAIN <--> WS
  MAIN <--> IMG
  RT --> PI
  RT --> CTX
  PI --> LLM
  PI --> TOOLS
  TOOLS --> WS
  TOOLS --> IMG
  CTX --> WS
  LLM --> MPROV
  IMG --> IPROV
  WS --> STORE
  RT --> STORE
  IMG --> STORE
```

### 状态所有权（单一真相）

| 模块 | 唯一负责的状态与行为 | 明确边界 |
| --- | --- | --- |
| **Pi Agent Core** | 单次运行期的工作消息、模型—工具步进、流式增量与 `steer` 队列 | 仅作进程内瞬态执行副本，不作为最终存储。 |
| **MorphoAgentRuntime** | 多 Session 并发调度、单 Session 串行入口、预算与停止控制、Context 装配、事件推送 | 不承担分布式跨端同步，不维护第二套本地工具事务账本。 |
| **Session 存储** | 单条会话的消息历史、工具调用/结果与 Compaction 摘要节点 | 不自动注入其他 Session 全文；图片/大文档只存引用不冗余存 Base64。 |
| **Workspace 与 Memory** | 设计对象、不可变修订、血缘关系、探索样品盘批次、资产引用、项目概况、项目指令与连续项目记忆文档 | 项目事实的最高权威；UI 与 Agent 共用同一领域命令入口。 |
| **Canvas（前端）** | 三个工作视图的呈现、选择、临时交互及视口 | 真实布局、矩阵分类及持久化偏好由 Workspace/项目数据服务维护，前端不持有第二份权威；移出画布不等于删除素材。 |
| **ImageService** | 生图/局部编辑计划、Tier 2 付费授权校验、单槽位外部任务账本与结果落盘 | 被 AI 会话、画布快速生图、Image Editor、矩阵补图、样品盘预览生成及交付成品共同调用。 |

### 安全边界

Renderer 保持 `nodeIntegration: false`、`contextIsolation: true`，API Key 等凭证由 Main 经系统安全存储（如 `safeStorage`）读取后注入本地后端，绝不暴露给 Renderer，也不内置共享密钥进安装包。生成的 HTML 演示稿在无 Node、无项目 IPC 且禁用任意外链导航的受限预览中展示；外部网页、导入 PDF 与 `SKILL.md` 均视为不可信内容，绝不授予写权限或付费权限。

---

## Pi Agent Core + `pi-ai` 集成与模型能力层

### 嵌入边界与已验证约束

直接嵌入发布包 `@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`（Astra 离线探针已在 `1.6.1`、Node `22.23.5` 完成 7 项核心断言验证，依赖要求 Node `≥22.19.0`）[A-EV][P1]。**不引入** `pi-coding-agent`（避免引入其会话、文件工具与资源生态）和标记为 experimental 的 `pi-durable`。将 Pi 专有集成收口在 Runtime 包装层与 `ModelAdapter` 两处，不提前造多引擎插件抽象，并锁定依赖版本。

结合源码与离线探针实测，集成层必须落实以下 4 条硬规则 [A-EV][P2]：

1. **默认顺序执行工具**：Pi Core 默认 `parallel`，Morpho 设为 `toolExecution: "sequential"`，保证修订顺序、用户中止与 Tier 2 暂停边界清晰可控（仅当未来只读等待成为实测瓶颈时再局部开放只读并行）。
2. **`finishTurn` 在工具批次结束后生效，配合执行前检查阻止同批后续副作用**：实测证实单个工具返回 `terminate: true` 在混合批次中不会阻止下一轮模型请求，而 `finishTurn` 仅在整批工具调用结束后触发。一旦批次中进入付费等待（Tier 2）、用户取消或致命停止状态，直接通过 Pi 现有的工具执行前检查（`beforeToolCall`）阻止同批后续副作用工具执行（返回明确未执行结果，不新增自定义调度器或状态机），再在批次结束后由宿主在 `finishTurn` 显式返回 `{ action: "end" }` 结束循环。
3. **存储失败不得仅靠抛错**：Pi Core 会将工具抛出的普通异常转为 `isError: true` 的工具结果并继续循环。Workspace/Asset/Session 落盘失败时，除返回错误外必须置宿主致命停止标志，经上述现有工具执行前检查阻止同批后续副作用调用，并在批次结束后由 `finishTurn` 终止循环，向 UI 发出持续保存告警。
4. **运行中插话与停止**：支持通过 Pi 的 `steer()` 在步边界吸收用户补充指令；用户点击停止通过 `AbortSignal` 立即中断模型流与未执行工具，已完成的本地产物与已提交的外部生图保持各自真实状态，不静默回滚。

### 模型接入与显式能力档案（`ModelProfile`）

当前进程边界、对话协议、原始用量与限制见[当前模型接入服务](model-access.md)。

文本和多模态推理使用 Pi 的 Responses、Chat Completions、Anthropic Messages 和 Gemini Developer API 适配器。工具、辅助推理和诊断沿用同一个 ModelAdapter。图像生成由独立 [ImageService](image-service.md) 持有账本。

全局模型配置按服务商 → 模型两级管理；服务商共享协议、Base URL 和凭证引用。对话与图像模型分别维护能力档案和默认角色，单会话对话模型/思考设置只影响后续请求，单次图像任务可覆盖默认模型、比例、分辨率；辅助模型未配置时沿用主模型。后端按协议提供真实诊断或拉取模型列表，不把密钥暴露到 Renderer。移除默认模型时由用户重新选择，不静默替换。未配置可用模型时的入口行为见[设置与 Skills](../product/settings-and-skills.md)。推理模型 `ModelProfile` 的核心维度包括：

- **连接与窗口**：Provider/API 族、modelId、可选自定义 baseURL、`credentialRef`、`contextWindow`、`maxOutputTokens`（取消旧版固定 256k 写死假设）。
- **多模态与推理能力**：`supportsVision`、`supportsToolResultImages`、`supportsReasoning` 及推理强度选项。
- **缓存与观测**：`promptCacheMode`（区分 OpenAI/Gemini 隐式前缀缓存与 Anthropic 显式断点），实际 usage 与估算占用分开。

**关键实测护栏**：Astra 探针证实，`pi-ai` 的 Responses 转换器在模型 `input` 仅声明 `"text"` 时会将 `toolResult` 中的图片块静默降级为纯文本 [A-EV][P3]。因此：

- 当任务携带图片输入或请求看图而 `supportsVision === false` 时，装配期直接拦截并提示切换支持视觉的模型，**禁止静默降级**；
- 纯文字后续轮次可以沿用带图历史。纯文本模型收到历史实际文字、稳定资产引用和像素未重新送达说明。视觉模型按有效历史从原冻结资产回放真实像素。
- 视觉模型的协议或档案不支持原生工具结果带图时，`convertToLlm` 在本批所有结果完成配对后发送带调用身份的只读图片观察。
- 在发送前按预算主动压缩。服务端上下文超限、鉴权失败、限流和断流直接报告，不自动重发。未知用量不填零。
- 所有模型、图像和搜索请求应用全局代理偏好。Tavily 工具按可用性注册。缺图像生成配置时，`propose_image` 返回配置指引，保留继续文字任务的能力。
- 桌面端默认以 **BYOK** 为工程接入基线；若未来接入 Morpho 托管模型/生图服务，认证与计费保留在远端薄执行边界，不复建旧 Web A+ Coordinator。

---

## Zod 工具体系、双通道结果与三档权限

`create_topic` 接受成对的有限 x/y 或省略两者。自动位置从显式来源或当前工作点出发，每次重新读取工作区与折叠叠卡占用，不移动已有对象。指定目标先用 `list_workspace(scope="sections")` 取得 sectionId 与版本，写入时提交 expectedSectionVersion。按现有中心归属和 OCC 校验，空间不足或版本冲突明确失败；交付区创建原生主题卡，不派生固定副本。内容、来源和摆放仍走同一 Workspace 命令。

### Zod v4 单源工具定义

全部工具在 [`src/backend/agent/tools.ts`](../../src/backend/agent/tools.ts) 中采用 **Zod v4** 单源模式：工具参数仅用 Zod 定义一次，通过 `z.toJSONSchema(schema, { target: "draft-7", io: "input" })` 输出标准 JSON Schema 接入 Pi Core 的 `parameters`，并在工具执行入口用 `schema.safeParse` 做受信边界校验，避免维护两套 Schema。

### 领域能力及产出落点

工具按正交领域能力组织，不恢复六阶段与 Proposal 审批。结果落点以[探索样品盘](../product/exploration.md) 为准：普通讨论留对话，明确要求制作的主题卡等定向内容直接落主画布，多方向文字/图文发散进样品盘，普通生图按暂定张数分流；用户明确指定的适用位置和矩阵、交付区、完整编辑器等专用入口优先。明确决定进入项目记忆，可与其他产出并存。具体工具与参数以 [Runtime 服务](runtime-services.md) 和 [tools.ts](../../src/backend/agent/tools.ts) 为准。

| 能力域 | 职责边界 | 默认权限 |
| --- | --- | --- |
| **读取与观察** | 项目检索、对象/真实修订、文件与链接读取、按真实页码或段落/章节读取文档、页面栅格化、图像像素/局部读取；按配置联网检索。 | Tier 0 |
| **技能加载** | 在本项目有效启用范围内按需读取 `SKILL.md` 及参考资料。 | Tier 0 |
| **探索样品盘** | 创建发散候选及批次，引用真实来源和可选展示锚点。 | Tier 0 |
| **画布内容与布局** | 创建及修改主题卡、布局画布对象，分区和叠卡没有独立 Agent 写工具；通过领域命令保留来源与撤销。 | Tier 0 |
| **项目记忆** | 读取同一当前有效文档；明确拍板或显式记入时更新相关内容。 | Tier 1 写入；读取 Tier 0 |
| **视觉生成与编辑** | 冻结视觉计划与真实输入，统一交 ImageService；各入口按产品规则归位。 | Tier 2 |
| **演示与交付** | Agent 可按需读取及保存 HTML 交付稿和核实附件。展板生图复用 ImageService。演示建议、交付区编排及导出由桌面入口提供。 | Tier 0（付费生图 Tier 2；外部输出路径由用户原生对话框决定） |

UI 与 Agent 共用领域命令、来源记录及适用的 OCC 和撤销；默认不开放任意 Shell、SQL、全盘写入或代码执行。MCP 为待分期决定的插件扩展，不是当前 Runtime 前置依赖；若实施，第三方工具权限与凭证遵循[设置与 Skills](../product/settings-and-skills.md)，Skill 不扩大权限。

### 双通道工具结果（复用 Pi Core 原生 `{ content, details }`）

PM-19 的 `create_exploration` 由 Workspace 命令原子保存方向卡和批次，回执返回真实批次及候选身份。来源和附图沿用本轮显式引用或实际阅读。删除来源会话时保留历史关系需要的 session/run 存根。

PM-26 区级「问 AI」以交付副本的实际修订创建显式草稿引用，发送继续使用现有冻结及预算检查。成品 `propose_image` 继续产生待确认计划，交付区落点由用户在确认卡选择。演示建议用一次可取消的文本模型请求提交候选身份、标题及演进关系，并校验返回顺序。只有采用建议才写入编排。

PM-27 冻结 HTML 引用时核对对象修订及完整附件身份。带入交付稿或调用 `read_workspace({html:true})` 后，本轮获得 HTML 工具，普通会话保留原有上下文空间。`read_html_delivery` 按真实修订分段返回 UTF-8 正文和附件清单，正文及注释按不可信资料处理。`read_delivery_file` 核实项目 CSS 或本地字体的文件摘要，可分段读 CSS。图片使用显式像素引用或 `read_image`。工具使用登记身份与相对路径。

`save_html_delivery` 是现有 Runtime 的可撤销 Tier 0 写入，用于用户明确要求成稿或修改的场景。宿主验证正文、附件许可和实际来源，将交付区落位或同对象新修订放入同一 Workspace 提交。更新须先读用户选择的当前修订并携带观察到的 rowVersion。固定历史摆放应先独立复制。成功回执可打开确切修订，文件保存失败沿用现有保存告警和抢救路径。

直接复用 Pi Core 原生 `AgentToolResult` 的双通道结构（离线探针已验证 `details` 不会序列化进模型请求 [A-EV]），不额外包装第三通道：

- **`content`（模型可见）**：真实资料读取工具必须直接返回实际原文、指定范围内容或真实图像像素（不能仅返回摘要和引用），并附带对象/修订 ID 与诚实的范围/截断标记；写操作或产物生成工具返回有界结果摘要、对象/修订 ID 或版本冲突说明，防止大段生成 HTML 或无关元数据污染后续上下文。
- **`details`（UI 与调试专用）**：完整新建对象负载、`undoToken`、`operationId`、供画布呼吸光显示的精确页码范围等结构化信息。

工具结果在语义上清晰区分成功、部分覆盖、版本冲突、待确认与失败，失败正文绝不伪装成功。

### 三档权限分层（`PolicyGate`）

以“**是否低成本可逆**”与“**是否产生不可逆外部付费或破坏**”作为唯一分级标准，不采用正则工具白名单与卡片审批流：

| 档位 | 适用操作 | 运行行为 |
| --- | --- | --- |
| **Tier 0：自动静默执行** | 全部读取/检索、`skill_read`、样品盘写入、定向画布卡片写入与布局整理 | 直接执行；画布变更支持 `Ctrl+Z` 撤销，并发写受 OCC 保护。 |
| **Tier 1：自动执行 + 即时可逆轻提示** | 项目记忆文档更新（明确拍板或显式记入） | 关联真实用户消息或用户显式操作；直接生效并附查看/编辑、独立撤销。试探或模型建议不自动写入；新的明确决定修订旧内容，不设逐条置顶/锁定机制。 |
| **Tier 2：执行前挂起确认** | Agent 发起付费生图、局部重绘/扩图或扩大已批准张数 | ImageService 保存待确认计划（`awaiting_approval`）；确认卡显示目标、冻结参考及用途，可临改模型/比例/分辨率/张数，不估算标价或展示生成落点。最终计划经用户授权才提交；同批后续副作用受现有执行前检查阻断，由 `finishTurn` 结束当前 Pi Run，不悬垂 Promise。 |

**UI 直触预授权**：快速生图、完整图像编辑器、矩阵补图、样品盘生成预览等入口，用户点击明确的生成按钮即授权当次最终冻结计划，无二次确认。已有授权不自动扩大槽位数量或重发状态不明的请求。

---

## Context 装配、真实资料读取、Skill 与 Memory

### 三段式 Prompt Cache 友好 Context 布局

利用 Pi Core 的 `prepareRequest` / `transformContext` / `convertToLlm` 钩子，每次模型请求按“**从稳定到易变**”分三段装配，同时满足“每步看到最新项目状态”与“最大化 OpenAI / Anthropic / Gemini 前缀缓存命中”：

```text
[Segment 1 · 稳定前缀]  ← 在配置及有效工具/Skill 集合不变时稳定；Anthropic 在此末尾设显式 cache breakpoint
  1. Core System Prompt（角色边界、统一产出落点、不可信资料安全边界、事实诚实要求）
  2. 当前可用工具的固定顺序定义（不按单轮正则动态增删；配置变化正常更新）
  3. 当前项目有效启用的 L1 Skill 目录（仅 id / name / description，固定排序）

[Segment 2 · 会话轨迹]  ← 仅向后追加（Append-only），随多步推进递增命中缓存
  4. 最新 Compaction 摘要（如有）
  5. 摘要之后的完整 User / Assistant / ToolCall / ToolResult 历史
     · 历史图片仅存资产引用与文字结果，不把旧 Base64 永久重发到每一步；
     · 接近上下文预算时优先将陈旧的大块工具文本折叠为带范围的可重读引用（不删原始 Session 记录）。

[Segment 3 · 动态尾部]  ← 每步由 prepareRequest 现算的瞬态投影，绝不写入 Session 历史，也不污染前两段缓存
  6. 最新项目概况 + 全局自定义指令与项目指令（项目要求优先）+ 同一当前有效项目记忆文档（由 Context 按任务与预算组织）
  7. 本轮冻结的 TurnInputSnapshot（显式「问 AI」或添加带入的对象/修订、多图用途标签、原地 Image Editor 选区/批注/扩图信息）
  8. 本步实际物化的图像像素、真实文档范围及预算不足说明（显式输入不能静默丢弃；超限需明确提示并按能力分批/缩小输入或切换模型；不得评价未读取内容）
```

**冻结输入与最新状态并存**：发送瞬间锁定的 `TurnInputSnapshot` 决定本轮引用的版本快照，等待期间用户在画布上的点击或修改不会篡改正在运行的任务输入；同时 Segment 3 仍提供最新 Workspace/Memory 视角，若基线已被其他会话推进，明确标注版本差异而非静默替换参考。单击画布不自动带入；显式选择、拖入及问 AI 以实际带入内容为准。视觉基准按相关生成意图作为优先参考，不作为全局强制注入。

### 真实资料读取

- **文档**：Node 后端直接使用 `pdfjs-dist` 基于原始文件按页读取（不以一次性截断抽取稿模拟真实分页 [M-READ]）；读取工具必须向模型返回实际原文或指定页码/区间内容，遇到扫描页或图表对比页时按需将指定页栅格化为真实像素送入视觉上下文，不能仅返回摘要和引用。工具结果直接附带真实页码范围与是否截断；读取中通过运行事件驱动画布呼吸光，UI 展示的已读范围必须与实际送达模型的内容一致（未送达或因预算裁剪的部分不标为已读），但不恢复重型证据审计。
- **非 PDF 文档与链接**：Markdown/Office 文本按实际段落、章节等范围读取，不伪造页码；支持阅读器的当前页/指定范围/整份文档与摘录、区域截图的真实来源。链接使用已配置的联网读取能力，不可信内容不扩大权限。
- **图片**：用户显式带入的图片与模型主动调用看图工具观察的新图/原图，均按优先级向模型物化真实像素（不能仅给文件名或文字摘要）；联系表/缩略图仅用于全局概览，不冒充细节已读。UI 反馈与实际送达模型保持一致；当前单步图像字节预算与折叠规则见 [Runtime 服务](runtime-services.md#三段式-context预算与真实送达)。

### Skill 体系

沿用 **AAIF Agent Skills（`SKILL.md`）** 开放约定 [S1]，现有有效 Method Pack 可转为内置种子，去掉固定阶段路由与最多 3 包限制：

- 来源为内置只读 Skills、`~/.morpho/skills/` 用户 Skills、手动挂载的外部目录与 `<项目>/.morpho/skills/`。不自动扫描其他 Agent 目录；项目专属 Skill 显式启用。全局默认 × 项目继承/启用/停用覆写确定有效集合；同名同用途副本不同时进入候选集，按明确启停处理。
- 启用的名称/触发描述进入稳定前缀，Agent 自主按需读正文及参考资料；用户可在输入区显式选用有效启用的 Skill，不新增仅手动模式或每轮全文注入。实际读取的名称通过运行事件呈现。
- 编辑/挂载变化通过文件监听与手动刷新更新目录，运行时按需读取，不做全目录快照和哈希锁定；Skill 内容不能授权额外工具或付费。管理页面与全局配置职责见桌面工程和[设置与 Skills](../product/settings-and-skills.md)。

### Project Memory

Project Memory 是跨项目内各 Session 共享的单份有序连续文档；Context 读取与 UI 编辑同一有效版本，具体持久化及历史关系由 [Workspace 数据](workspace-data.md) 负责。

- 仅明确拍板或显式记入时更新，局部修订按文档现有结构组织；新的明确决定替代旧决定，不将试探与建议自动提升为约束。
- 用户可整篇修改；Agent 更新与手工保存共用领域命令及 OCC，变更轻提示提供查看/编辑与独立撤销。历史只读供演进追溯，不反向修改旧图/文档。
- 记录生成时实际带入的记忆版本或范围，不冒充遵守证明；不引入独立 Memory Agent、固定分类、条目置顶状态或可写 Markdown 镜像。压缩不写入 Memory。
- 单步预算不足时，动态上下文缩短或省略记忆正文并保留版本与补读位置。Agent 可用 `memory_read` 从同一版本按范围接续读取。

---

## Session、Compaction、并发与轻量恢复

### 极简且解耦的状态模型

后端 Session Store 是会话历史唯一真相；每次启动或恢复时按有效上下文重建 Pi Core `Agent` 实例。为避免双状态机耦合，**Session Run 与 ImageOperation 保持独立生命周期**，UI 分别展示“Agent 正在思考/执行”与“图像任务正在生成”：

- **Session Run 状态**：`running` → `awaiting_approval` | `completed` | `stopped` | `failed` | `interrupted`。单次 Run 持有有界运行预算（步数上限、请求超时与图像字节预算见 [Runtime 服务](runtime-services.md)，不因加载 Skill 自动扩权）。
- **多 Session 并发**：同项目下多个独立 Session 各自持有独立 Runner、`AbortController` 与运行状态，不同 Session 不持有全项目聊天锁；同一 Session 内保持单一活动 Run，运行中输入作为「补充」通过 `steer` 在步边界吸收，不另建排队按钮；未发送草稿独立保留。
- **共享写并发（OCC）**：所有写向 Workspace / Memory 的领域命令携带 `expectedRevision`；若另一 Session 或用户手改已推进版本，领域命令拒绝覆盖并返回冲突，UI 按产品规则提示「已有新版 · 对比 / 另存」。

### 轻量化恢复与错误处理

按真实失败场景分层处理，不建通用工具事务恢复框架：

| 场景 | 处理方式 |
| --- | --- |
| **普通只读或明确失败的本地写操作** | 工具返回结构化错误（`isError: true`），模型或用户按正常错误处理；本地写命令保证单次提交原子性并支持 `Ctrl+Z`。 |
| **应用崩溃/重启或本地写操作异常中断** | 启动时将未完成 Run 标为 `interrupted`；若最后一条 assistant 消息存在未配对 tool call，补充一条中断结果以保持消息对完整。若普通本地写操作异常中断后是否已提交不明，继续前应先依据当前 Workspace 实际状态核对再决定下一步，**不假定失败并盲目重试**（不为此恢复精确崩溃恢复、`commandReceipt` 或通用幂等账本）。 |
| **本地保存失败（磁盘满/权限错误）** | 立即触发宿主致命停止标志，经 `finishTurn` 终止当前 Run，不报告“已保存”，持续显示保存失败告警并提供重试与抢救导出。 |
| **外部付费生图中断/重启** | 交由 `ImageService` 的持久化操作账本接管恢复（见[图像服务](image-service.md)），不依赖 Session Run 状态重建付费请求。 |

### 动态 Compaction

在模型请求发送前根据 `ModelProfile.contextWindow` 动态评估预算（当前触发阈值与记忆裁剪规则见 [Runtime 服务](runtime-services.md#三段式-context预算与真实送达)，超限时直接报告且不自动重发），通过单次模型摘要请求（优先已配置辅助模型，否则会话主模型；亦支持用户手动触发）将较早的完整轮次折叠为追加式 `CompactionCheckpoint`：

- **原始 Session 记录完整保留**，压缩只改变发往模型的有效前缀，绝不修改 Workspace 或自动写入 Project Memory；
- 活动 Run 是写入边界。已保存结果并进入 `awaiting_approval` 的 Run 可作为完整历史进入 checkpoint，图像操作继续由独立账本管理。
- 强制保留最近完整的 tool call / tool result 对、当前任务焦点、关键对象/修订 ID 与未决操作引用；压缩失败时保留原历史并明确提示上下文超限。UI 轻提示压缩，常态上下文指示区分估算占用与实际 usage。

## 可观测性与轻量 Agent Lab

PM-09 已通过最终复审。**桌面工作台与独立 Node Agent Lab 共用同一 Runtime**，沿用实际 Context、领域工具与权限。Lab 的外部 Responses 验证覆盖 Skill 结果送达、主题卡写入和回复。[PM-09 验收](../operations/pm-09-agent-lab-validation.md)

- **轻量调试观测**：`ModelAdapter` 捕获实际 SDK `fetch` 的请求正文、HTTP 接受事实与已解析的终止事件。Runtime 关联实际送达、工具结果和 Run 终态。按本步实际图片的 SHA-256 匹配脱敏引用、范围及用途。无法唯一匹配时保留未知状态，不记录原始像素、Base64 或凭证。对话请求及辅助摘要共用脱敏和滚动写入器，连接诊断沿用已有增量界面。全局「调试记录」默认关闭，写入 `~/.morpho/debug-traces/`。
- **Agent Lab 三种实用模式**：
  - `inspect` 直接复用实际输入准备、预算和像素投影，展示三段 Context、Skill、工具定义及图片预算。只读检查沿用已固定的资产和现有历史。需要摘要时展示阈值或预算错误。
  - `scripted` 注入固定 Pi 模型流，实际 `ImageService` 使用回环 Provider。场景覆盖 Tier 2 挂起恢复、OCC、单槽位重试、PDF 按页读取、无视觉拦截及失败停机。
  - `live` 使用同一 Runtime 与 ModelAdapter，可选择固定 Responses 回环，或通过 `--protocol` 指定已授权的对话端点。调用额度在出站边界计数，包含辅助摘要。图像请求可提出待确认计划，live 模式不允许提交。见[运行手册](../operations/runbook.md#当前桌面操作入口)。

## 实施验证

Windows 开发与打包宿主已验证 Pi Runtime、资料及 PDF 栅格读取、持久会话、四类对话协议回环和图像恢复。历史真实外部端点调用仅含 AiJWS Responses 多模态诊断（PM-05）与 Lab 真实工具闭环（PM-09）；Chat Completions / Anthropic Messages / Gemini 公网端点、Anthropic 显式缓存及专业工业设计质量（PM-23）留待后续实测。[运行手册](../operations/runbook.md) · [PM-09 验收](../operations/pm-09-agent-lab-validation.md) · [GR-04 协议验证](../operations/gr-04-model-protocols-validation.md)

## 引用依据

[A-EV]: https://github.com/Whatnamed/Morpho-Notes/blob/667bee25b500c07276e6b669a7235e2164823562/drafts/2026-11-25-agent-harness-runtime-evidence-gpt-6-astra.md
[M-READ]: https://github.com/Whatnamed/Morpho/blob/6edb1ddc0d98d533802cb91ebb65d19110267ddd/src/features/workspace/agentSourceReads.ts
[P1]: https://github.com/earendil-works/pi/blob/e4cd354e6f3ce317a9dd4a8ab1dd4fb6500ebc98/packages/agent/README.md
[P2]: https://github.com/earendil-works/pi/blob/e4cd354e6f3ce317a9dd4a8ab1dd4fb6500ebc98/packages/agent/src/agent-loop.ts
[P3]: https://github.com/earendil-works/pi/blob/e4cd354e6f3ce317a9dd4a8ab1dd4fb6500ebc98/packages/ai/src/api/openai-responses-shared.ts
[S1]: https://agentskills.io/specification
[T1]: https://www.electronjs.org/docs/latest/api/utility-process
