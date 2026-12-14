# 统一 ImageService

> 本文说明统一 `ImageService` 的付费账本、GrsAI 与 fal Queue 接入、扩图几何与语义命名及编辑/探索/交付集成边界。验证边界：GrsAI 国内节点已完成历史真实端点实测（[PM-08 验证](../operations/pm-08-image-validation.md)）；fal Queue 接入（[GR-04 验证](../operations/gr-04-model-protocols-validation.md)）与自由扩图几何/裁剪（[GR-05 验证](../operations/gr-05-image-outpaint-publication-validation.md)）已完成离线与回环验证，**生产连接当前维持固定支持比例联动，真网账号/计费/自由扩图构图保真待授权实测**。产品行为见 [图像生成与编辑](../product/image-generation-and-editor.md)。历史研究依据：[技术收口稿](https://github.com/Whatnamed/Morpho-Notes/blob/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2/drafts/2026-11-25-agent-harness-runtime-architecture.md)。

## 视觉生成、编辑与防重扣费

所有生图入口（AI 会话、画布快速生图、Image Editor、对照矩阵补图、探索样品盘预览、交付展板）统一调用本地后端的 `ImageService`，避免多套并行的生图与恢复代码。

### 备份与副本的任务历史

Schema 15 的 `image_operations.archived` 标记由备份与恢复写入隔离的 SQLite。保留原 operation、attempt、taskId、远端状态、费用、已登记结果及其来源，清理下载定位符与原凭据关联。后台发现、图像观察、提交、查询、再生成、确认及 Agent 评阅都检查该标记。继承任务不参与等待恢复、连接修改及项目删除提示；副本可以使用成功结果或显式发起新任务。

### 编译与图像编辑能力边界

复用或重建确定性编译、视觉参考解析与来源冻结能力；以实际选用的模型/服务商为适配范围，不做广泛接口普查。

- **统一视觉计划**：来源对象/修订/资产、参考用途、当前模型与参数、具体槽位及落点、像素选区/批注/扩图边界。待确认时已冻结参考输入；用户确认时校验允许调整的模型、比例、分辨率和张数，冻结最终执行计划，按[探索样品盘](../product/exploration.md) 和专用入口决定结果；在矩阵格、编辑器变体批次、交付区或主画布等真实目标中保存。
- **能力档案**：是否支持传图编辑、参考图上限、原生 Mask/Outpaint、支持的比例/分辨率等。支持原生参数且实际接口透传时发送真实原图与 Mask/扩图参数；支持传图编辑但无原生参数时，确定性生成视觉引导图（多图支持时另带干净原图）、留白扩展底图及编辑指令。不丢弃选区，不把引导式改图声称为像素精确的原生蒙版；纯文生图模型在编辑器内拦截并提示切换。实际接口无法表达必要输入时说明限制，不能静默降级。具体能力及效果依[图像生成与编辑](../product/image-generation-and-editor.md) 早期实测。
- **三个执行入口的共用机制**：快速生图和编辑器默认直接编译并调用 ImageService，不经过 Agent 推理；编辑器选用「优化指令」时先一次轻量推理再生成，使用相关项目记忆及明确参考；问 AI 只带入资料、选区、勾选批注进入对话，不直接提交付费生图。矩阵与样品盘等直接生成入口使用同一服务与授权。
- **本地编辑与 AI 生成**：裁剪、旋转/镜像、局部提取不调用生成模型；坐标绑定选定图像版本、正确映射有效像素。AI 改图创建新图，不继承可能错位的旧批注。可选「保留未选区域」仅在坐标可靠对应时本地合成，默认关闭，实际效果依[图像生成与编辑](../product/image-generation-and-editor.md) 验证，不新增二次付费调用。

### 付费暂停、执行与按需观察

```mermaid
sequenceDiagram
  participant PI as Pi Agent Core
  participant IMG as ImageService
  participant UI as Renderer UI
  participant P as 图像 Provider
  participant WS as Workspace / Assets

  PI->>IMG: 提交结构化生图意图
  IMG->>IMG: 编译并持久化 ImageOperation (awaiting_approval)
  IMG-->>PI: 返回 awaiting_approval (operationId)
  IMG-->>UI: 展示目标 / 参考 / 可调整参数 / 生成或取消
  Note over PI: finishTurn 结束当前 Run (零悬垂 Promise)

  UI->>IMG: approve(operationId, finalPlan)
  IMG->>IMG: 校验最终冻结计划与授权，独立槽位落盘 intent
  loop 每槽位独立生命周期
    IMG->>P: 提交单张生成请求并持久化 providerTaskId
    P-->>IMG: 返回图像或错误
    IMG->>WS: 先写资产后提交对象及目标落点
    IMG-->>UI: 增量推送可用图或单张失败 (不自动改变当前视口)
  end
  Note over IMG,PI: 仅原会话仍允许续接且任务需要后续评阅时追加结果观察并继续
```

- **不强制每次生图后自动回读像素**：彻底废除旧版正则锁（允许模型在需要时随时调用看图工具观察刚生成的新图）；同时不在每次生图后硬编码强制触发一次昂贵的多模态 LLM 回合。若用户只需出图，结果按对应入口归位即完成；若任务包含比较、评阅或连续修改（且原会话未被停止或开启新任务），再由 Runtime 追加结构化结果观察继续对话，由模型按需看图。

### 外部付费操作账本与四项必保兜底

参考历史 Web `externalEffectJournal.ts` 的“先写意图、再提交、不静默重发”语义与 `grsProvider.ts` 的任务轮询恢复能力 [M-EFF]，落为极简本地 `ImageOperation` 持久化账本（每个槽位独立跟踪 `intent → submitted(providerTaskId) → succeeded / failed / unknown / cancelled`），满足[AI 会话与记忆](../product/ai-and-memory.md)、[探索样品盘](../product/exploration.md) 的付费恢复要求：

1. **批量部分成功**：每张成功图立即原子落盘并立即可用；失败槽位绑定原冻结计划与参数，支持单张独立重试（记为新 attempt，保留原记录），绝不重跑整批。
2. **断网/重启状态不明（防重复扣费）**：应用启动时自动扫描未决槽位——已记录 `providerTaskId` 且 Provider 命名空间一致的 `submitted` 槽位先查询 Provider 取回结果（不发新扣费请求）；停在 `intent` 或无法查询的记为 `unknown`（「状态待确认」），仅在用户显式确认重发时才建新 attempt，**杜绝静默重复扣费**。
3. **手动停止与迟到结果**：停止 Agent 中断模型流与未执行工具，不撤销已完成操作、不自动批准待确认计划，也不把已提交独立图像任务标为取消；显式停止图像任务才取消未提交槽位，已提交按 Provider 实际取消/查询能力处理。结果归原任务及对应项目/会话/批次；迟到结果不覆盖主显、不自动改变当前视口、不自动续起已停止或已开始其他任务的 Agent。
4. **本地资产写失败**：先可靠完成资产文件落盘，再提交对象引用；写入失败时保留已收到的图像数据供重试或抢救导出，不通过重新扣费生图来修复。

变更图像服务地址、模型身份或凭证前，配置路径检查现有连接和已登记项目的只读账本。提示匹配原连接的未取回结果、提交状态未知和无法核对的项目。用户可以回原项目处理，或确认变更。原任务、回执和冻结资产仍由原账本持有，查询使用原提交身份。

## 持久化数据边界

**仅在外部付费图像边界维护精确持久状态机**：

- **三层记录**：`ImageOperation`（最终冻结计划、模型、张数与授权；执行前确认卡可临改参数，授权仅覆盖最终计划）→ `ImageSlot`（批量内独立位次与落点，支持部分成功与单张重试）→ `ImageAttempt`（单次外部提交意图、Provider 命名空间与 `providerTaskId`、执行状态、结果落盘状态与错误）。
- **与会话压缩的关系**：已保存的提案可进入压缩范围。批准仍核对原 `awaiting_approval` Run 与持久化工具结果，未决图像任务的身份和状态从账本读取。
- **远端状态与本地落盘分离**：严格区分 Provider 执行结果与本地落盘成功——远端已成功但本地写盘失败时，绝不把槽位改回失败后重新扣费生图，而是保留已收到字节或原结果下载地址供重试/抢救导出。
- **确定性结果路径与去重**。授权时在 `ImagePlan.resultName` 冻结本地提取的短语。新 attempt 在 POST 前与结果 ID 一起写入 `stem`，包含目标目录、可读名、资产 UUID 前 12 个十六进制字符和必要的冲突编号。此时检查路径长度、已登记项及可能扩展名的磁盘占用。文件扩展名取最终格式，旧 attempt 沿用资产 UUID。后续同名冲突不覆盖、不换名。结果以 `(attemptId, resultIndex)` 防重，重发使用独立 attempt。
- **副本与备份防二次扣费**：无论是「复制项目」还是从备份恢复创建的新项目，均须中和活动 Run 并将原项目未决的外部 `ImageAttempt` 降为仅保留历史的静态记录，**绝不在副本打开时自动续跑、自动轮询或重发原项目的付费任务**。

### 扩图工作画幅与返回映射

[共享参数](../../src/shared/image-capabilities.ts)按档案、实际接口和分辨率过滤有限画幅，排除 auto。GrsAI 未声明参考上限时仅 PM-08 实测端点的 GPT Image 2.6 和 Nano Banana 2.1 分别按 1、2 张处理，其他未知为 0。fal 取声明值与 8 的较小值，未知为 0。未启用编辑时容量为 0。普通编辑或全选无批注用一张，视觉引导占一张，容量允许时再加干净原图。附加参考在其后，审批、编辑器、快速生成与矩阵都按实际张数校验。

[扩图几何](../../src/shared/outpaint.ts)以变换后的有效原图为准。自由模式保留四边，将目标居中放入可覆盖它的最小支持画幅，首选画幅占用面积在最小值 110% 内时优先保留。像素型请求按真实宽高计算。当前生产连接均未验证自由扩图效果，使用固定画幅联动。后端按所选连接重新计算，固定模式要求目标和工作画幅在整数取整后吻合。Renderer 只传边界与编辑输入。

冻结的 `editor.outpaint` v1 记录工作画幅及其中原图、目标的半开像素框。引导图、干净原图和选中参考按实际字节固化，优化之后仍附加坐标约束。返回按 EXIF 正向像素映射，两轴缩放比之比上限为 1.015。以较小缩放比计算目标宽高并取整，按归一化中心定位裁剪框，不重采样。整幅保留原字节，实际裁剪输出 PNG。明显偏离时保持远端成功、原始结果可抢救，不创建成品。旧计划无该字段时不裁剪。

### 编辑输入与结果

编辑器通过既有 `image` IPC 打开项目内的对象和实际修订，获得临时固定图像及像素证明。执行前复核实际来源、对象版本、裁剪、选区和已勾选批注。GrsAI 按实际模型档案接收单张引导或引导在前、干净原图在后的双图，扩图使用有确定像素偏移的留白底图。附加参考和图像能力在授权落盘前校验。`image_operation_refs` 关联实际发送输入，`image_edit_assets` 外键保留编辑前有效像素、原图及原坐标和有效坐标的选区 PNG。显式指令优化使用视觉 `ModelAdapter`、有界记忆与图像预算，失败或取消先于图像授权。编辑器主动发送的任务共享原 operation、slot、attempt 和恢复路径。

Agent 计划按实际参考顺序保存资产、用途和可选区域。确认和提交复核冻结字节，按字节摘要、区域与有效用途识别重复。当前 GrsAI 的区域参考发送整图和 Prompt 中的像素坐标，区别于 `read_image` 的实际区域裁切。编辑器生成保存当次选用的有效批注，结果详情从冻结原图回看。提取局部保留 `extraction-root`，按原图坐标记录范围。

「问 AI」把冻结引导和参考关联到原修订，`image_draft_materials` 提供复核身份。编辑器返回引用与指令给发起时的会话草稿，由实际会话发送后装配视觉输入。该操作本身没有模型请求。

编辑器在原项目会话保留当前编辑数据，不保留旧 editorId、临时像素或撤销栈。editOpen 返回对象版本、入口图和编辑根图的 SHA-256，重开同一目标时比对这些基线和固定状态。editApply 成功返回新目标及已发布的基线，剩余生成输入转到该修订，即使后续重读失败也不重新应用已提交调整。写入时后端仍独立校验来源。

编辑器单张结果自动落在源摆放附近，多张保存在原批次供逐项比较和放置。普通快速生图及会话仍采用 1–2 张自动摆放。保留未选区域需原图、选区与原始结果的有效尺寸匹配及用户确认像素位置；采用后写本地修订，原 attempt 字节继续按原身份保存。扩图与尺寸不同时提供视觉比较。

### 探索关联

ImageService 按最终授权的目的地和张数关联探索批次，编辑器多变体保留胶片条。既有结果发布事务同时保存图像结果、Workspace 实体和探索条目。成功、失败和恢复仍以槽位与 attempt 为准。方向预览在同一批次内关联原方向，结果修订固定指向生成时的方向修订。原位自然全留决定与现有摆放一起提交，仍在处理的正常槽位用该工作点计算后续空位。

### 成品图落盘与交付区/矩阵接入

成品由已授权 `ImagePlan.output = 'deliverable'` 决定。每槽以冻结文件主名和实际格式发布到 `deliverables/`，复用同一暂存字节、哈希、Workspace 发布事务及原 task 恢复；原生成修订作为回执导出身份。画布按实际像素比例放置各张成品。旧计划和普通生图缺省仍写入 `generated/`，原有探索及编辑分流继续按各自计划执行。

PM-26 由快速生图或 Agent 确认卡显式选择 `deliverySectionId`。授权前验证目标仍为活动交付区，并随完整计划持久化。每个成功槽位在原发布事务内计算交付区空位并登记成员。区已解散或锁定且空间不足时保留主画布成品及对应回执说明。重试、恢复和备份继承任务继续使用原授权及任务状态。

矩阵补图每格登记一个 ImageOperation，每张图沿用现有槽位。提交前核对格子仍为空、行列匹配授权意图及实际参考版本。可变文件按选择时的 SHA-256 冻结。计划可保存共享设计分类，生成对象在结果发布事务中写入该分类。矩阵操作在发布时按稳定行列 ID 解析最新名称，再按主画布目的地放置。

## 桌面运行边界

`src/backend/images/service.ts` 与 `ProjectService`、`ModelService`、`AssetService` 共用 utilityProcess。图像账本表（`image_operations`、`image_operation_refs`、`image_edit_assets`、`image_draft_materials`、`image_slots`、`image_attempts`、`image_results`）以 [`database.ts`](../../src/backend/storage/database.ts) 为唯一来源。提交使用授权时选定的端点、模型和凭证身份；已知服务商 ID、下载地址与本地发布状态分别保存。

`AssetService.publishResult` 把完整文件同步到项目临时目录，再以硬链接发布到预分配路径。普通生成的原下载证明直接用于发布。扩图先同步暂存原下载，按冻结几何处理后另存最终 SHA-256 和格式。恢复先用有最终证明的暂存文件，已发布时还须同一硬链接。无可用成品时优先从原始暂存重建，有旧成品证明时必须完全匹配。成功登记后释放暂存。缺少可靠字节时，用原 Provider 身份查询原 task ID 取得下载地址，核验已记录的 SHA-256 与格式。过期或不匹配通过原 attempt 报告。持久化失败时未保存回执和可用字节进入项目抢救导出。

Workspace 在同一事务内登记资产、修订、可选摆放和结果关联。自动摆放在提交前读取最新画布几何，优先使用源实例，未找到源实例时使用发起时的画布工作位置。撤销生成图的摆放后，批次中仍可找到原对象。

任务卡按 attempt 区分可查询、待恢复保存、缺少任务 ID 和原连接不可用。查询入口要求有效任务 ID 与原连接身份匹配，执行查询前再次核验 Provider、模型与凭证。已收回的回执、结果地址或暂存字节优先走原 attempt 的保存路径。旧 `unknown` 继续参与付费风险和连接变更提示，明确重发成功也保留原记录。

一轮查询最多 120 次。最后一次仍在生成或队列中时，以原 attempt 的 `submitted` 回执写入查询结束说明，通过既有事件通知卡片。此状态仅允许查询原任务。`recover` 沿用同一 task ID 的 GET 和在途去重，新回执更新原状态并替换旧说明。

已提交任务随原项目恢复。应用启动从登记目录筛选未决任务，后台连接由前台打开时复用。关闭项目或退出先停止本地观察；重开只查询已有 ID，未提交的槽位由用户显式继续。具体样图、回执和验证入口见 [PM-08 记录](../operations/pm-08-image-validation.md)。

## 当前图像接入

[ImageProvider](../../src/backend/images/provider.ts) 按共享参数执行单次提交、原 ID 查询和受限下载。授权与失败恢复归 [ImageService](../../src/backend/images/service.ts)。两种协议都使用同一 `OutboundNetwork`、静态媒体解码、大小及像素上限、结果摘要和落盘事务。远端状态与本地保存分开处理，已知成功但下载或写库失败时只恢复原结果。

- GrsAI 使用 `/v1/api/generate` 和 `/v1/api/result`。`gpt-image-2`、`gpt-image-2.6` 使用像素尺寸和 PNG，`nano-banana-2.1` 使用画幅与 1K/2K/4K。仅对 PM-08 指定端点和两种已测模型提供实测预设。下载逐跳限制在 HTTPS 标准端口 `file<数字>.aitohumanize.com`。
- fal Queue 绑定 `https://queue.fal.run`。`fal-ai/nano-banana-2` [文生图](https://fal.ai/models/fal-ai/nano-banana-2/api)按槽位提交，带参考时使用 [/edit](https://fal.ai/models/fal-ai/nano-banana-2/edit/api)，`image_urls` 按冻结顺序发送 data URI。沿用 Morpho 最多 8 张及档案上限，开放 1K/2K/4K 和协议允许的画幅。两种路由都不发送原生 Mask / Outpaint 字段。
- [提交](https://fal.ai/docs/api-reference/inference-api/queue/submit)使用 `Authorization: Key`、`num_images=1`、`limit_generations=true`，请求关闭队列重试、[服务端 fallback](https://fal.ai/docs/documentation/model-apis/inference/reliability) 和[历史载荷存储](https://fal.ai/docs/documentation/model-apis/media-expiration)。这些头的实际执行由服务商决定。参考图无需单独上传，生成文件的 CDN 存储仍然独立。
- 收到 `request_id` 即返回回执。按原绑定、模型根路径及合法 ID 重建 `/requests/{id}`，忽略响应提供的跳转地址。轮询 [status](https://fal.ai/docs/api-reference/inference-api/queue/status)，`COMPLETED` 也可能表示失败或取消，需检查错误和实际结果。明确错误结束该 attempt，无法确认或过期保留原 ID 和不确定性。[取消](https://fal.ai/docs/api-reference/inference-api/queue/cancel)仅在用户明确操作后 PUT，继续查询实际结果。已完成的任务允许迟到成功。
- [原结果](https://fal.ai/docs/api-reference/inference-api/queue/result)一般只保留 1 小时，结果载荷达到 10 KB 时可能只有 6 分钟。及时取回单图地址，下载逐跳限制为标准 HTTPS、`v3` 后可带一位小写字母的 `fal.media` 子域及 `/files/` 路径，参见 [fal CDN](https://fal.ai/docs/documentation/model-apis/fal-cdn)。两种服务都不向下载地址发送凭证。新域名和服务商实际可用性须单独核对。

## 实施验证

[GR-05 扩图、命名与发布验证](../operations/gr-05-image-outpaint-publication-validation.md)

- 已验收的国内 GrsAI 异步路由无原生 Mask / Outpaint 字段。V11 验证了视觉引导、留白扩图和反遮罩本地合成。参考图上限仍未知，内置档案只开放观察到的参考图数量及参数。已知 task ID 的重启恢复含真实 L1 和离线故障回归。[实际能力与样图](../operations/pm-08-image-validation.md)

图像编辑的原图坐标、局部提取和内容修订见 [Workspace 数据](workspace-data.md)；物理文件提交与备份见 [项目存储](project-storage.md)；界面控制与授权信息见 [图像产品规格](../product/image-generation-and-editor.md) 与 [AI 会话](../product/ai-and-memory.md)。

## 引用依据

[M-EFF]: https://github.com/Whatnamed/Morpho/blob/6edb1ddc0d98d533802cb91ebb65d19110267ddd/src/server/ai/externalEffectJournal.ts
