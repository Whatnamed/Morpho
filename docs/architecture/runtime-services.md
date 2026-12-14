# 当前 Agent Runtime、Context、记忆与 Skill 服务

PM-06（[`bb326f9`](https://github.com/Whatnamed/Morpho/commit/bb326f9926220afe49b73c0edd92822151b33a69) / [CI 46622234089](https://github.com/Whatnamed/Morpho/actions/runs/46622234089)）与 PM-07（[`27325d9`](https://github.com/Whatnamed/Morpho/commit/27325d981ba5929db570ff245f1c041414bdacdf) / [CI 46655938188](https://github.com/Whatnamed/Morpho/actions/runs/46655938188)）均已通过网页端最终复审（accepted）。PM-07 补齐三段式 Context、按需资料与像素读取、连续项目记忆及 Skill 读取。PM-08 的 Tier 2 图像提案和确认、PM-09 的同核 Lab 和实际 Responses 调试入口均已验收。I1 已达成。[PM-08 验收](../operations/pm-08-image-validation.md) · [PM-09 验收](../operations/pm-09-agent-lab-validation.md)

纯 Node 入口为 `src/backend/agent/runtime.ts` 的 `AgentRuntime(projects, assets, models, emit, options?)`，并通过 `options` 共享纯 Node `AppPreferencesService`、`MemoryService` 与 `SkillService`。PM-09 直接实例化该 Runtime、Workspace、Asset 和 ImageService。离线只注入 `streamFn` 与回环服务商，保留生产工具和权限。纯 Node `inspect` 复用输入准备与请求投影。

## 运行服务与存储所有权

当前项目库见[项目存储](project-storage.md)。 PM-07 的 Schema 5 通过加表迁移（4→5）在原项目 SQLite 中追加：`project_settings`（项目概况与项目指令，含 `row_version` OCC）、`project_skill_overrides`（项目级 Skill `inherit/enable/disable`）、`memory_revisions`（不可变记忆修订与来源存根）、`memory_state`（唯一当前指针与 OCC `row_version`）、`revision_memory_refs`（产物修订实际带入的记忆版本/覆盖范围，不可变触发器保护）、`run_deliveries`（单次 Run 实际送达模型的最大消息序号及记忆送达范围）。全局自定义指令与 Skill 全局配置/外部挂载目录存于应用数据目录 `preferences.json`，独立于 `model-config.json` 与安全凭证。

| 入口 | 行为与边界 |
| --- | --- |
| `AgentRuntime.request` / `window.morpho.session` | 当前 [`SessionRequest`](../../src/shared/sessions.ts) 除 `list/create/select/get/draft/settings/send/steer/stop/compact/retrySave/activity` 外，还提供 `rename/delete/position/copyEntry/reviewImages`。`ChatDraft` 可选 `skills`（最多 8 项），发送前校验有效性/冲突与预算，失败保留草稿。 |
| `AppPreferencesService` / `window.morpho.preferences` | [`PreferencesRequest`](../../src/shared/preferences.ts) 管理全局指令、发送方式、画布导航与快捷键、默认父目录和调试设置；项目 `overview`/`instructions` 单独按 `rowVersion` 保存。重新成功保存或显式 `discardProjectFailure` 只解除该项保存故障。模型、代理与 Tavily 配置另走模型服务，凭证不经过该接口。 |
| `MemoryService` / `window.morpho.memory` | 单份连续 Markdown 文档的读取、手工整篇保存（OCC）、UI 显式记入（校验消息身份）、Agent Tier 1 局部更新（`append/replace/remove`，要求唯一 `targetText`）、独立进程内前向撤销（不触碰画布 Ctrl+Z 栈，遇后续新版拒绝覆盖）、显式故障解除（`discardFailure` 或后续手工成功保存仅解除记忆失败，不重放 Agent 操作）及经 Main 原生对话框的只读 Markdown 导出（`exportMemoryMarkdown`）。 |
| `SkillService` / `window.morpho.skills` | 四类来源：内置只读 `resources/skills`（打包经 `extraResources` 位于 `resources/skills`）、`<dataDir>/skills`、经 Main 原生对话框挂载的外部目录（`mountSkillDirectory`）、`<project>/.morpho/skills`。扫描与读取均校验来源根目录及包内完整权限链（拒根目录 junction/重定向与包内逃逸）；安全 YAML 1.2 解析拒绝自定义标签；内置默认启用、非内置与项目专属默认停用；同名启用的副本标记冲突并排除出有效 L1。 |
| `window.morpho.onSession` / `onMemoryChange` | 增量文本、思考、工具进度、画布对象读取呼吸事件（`reading`）、记忆更新轻回执（`memory`）及保存告警均按 `projectId/sessionId/runId` 隔离。 |

PM-17 在同一个 `SkillService` 中实现 `manageSkill`（详情、参考文件、新建、复制、删除）和 `openSkill`。管理读取可访问未生效的包，Agent 的 `skill_read` 仍须通过项目有效集合。详情按 UTF-8 读取单个不超过 256 KiB 的文件。复制接受至多 2,000 个文件和目录、合计 64 MiB，写入临时同级目录后发布新身份。移动、重定向、链接与不支持的目标在宿主校验，设置窗口沿用独立 preload。`openSkill` 由后端从身份解析真实目标，Main 调用系统打开或定位，Renderer 收到操作结果。

PM-29 在 `manageSkill` 增加 `save`。Renderer 提交作用域、包身份、文件相对路径、读取时的版本和 UTF-8 文本，不提供任意磁盘路径。只有自管来源的安全可读文本携带编辑版本。后端复核路径、文件身份、字节内容和 256 KiB 上限，再通过公用的同目录原子写入替换；写入后复用 `SkillChangeEvent` 及现有文件监听更新管理与 Agent 有效集合。该版本仅用于当前文件的乐观并发检查，不持久化、不冻结全目录。草稿仅留在拥有编辑器的 Renderer，接入既有窗口保存状态与关闭风险检查。

PM-30 扩展现有应用偏好合同。版本 1 配置缺少新字段时沿用默认值。更新按具体字段针对最新已提交配置写入，个人资料保存校对编辑基线。Agent 继续从同一模块读取 `globalInstructions`，个人资料和界面语言留在桌面偏好。

Windows 仅对已授权来源根递归监听，对上级监听命名条目的创建或替换。重叠来源共用监听，变更按全局或项目作用域合并后经 `onSkillChange` 通知消费者。目录与详情按请求重新扫描和读取，手动刷新重建监听，项目关闭及解除挂载释放对应监听。配置继续写入原 `preferences.json` 与项目 SQLite 表。[PM-17 实施验证](../operations/pm-17-skill-management-validation.md)

## 三段式 Context、预算与真实送达

1. **稳定前缀（Segment 1）**：Core System Prompt（角色、产出落点、诚实边界与不可信资料约束）+ 固定顺序的有效工具声明 + 当前项目有效非冲突 L1 Skill 目录（`id/name/description` 固定排序）。有效 Skill 和工具集合变化时，在 step 边界更新前缀。
2. **会话轨迹（Segment 2）**：最新 `CompactionCheckpoint` 及其后的有效消息与配对 `toolCall`/`toolResult`。已持久化的 `awaiting_approval` Run 可纳入压缩，保留最近完整轮次和仍在写入的 Run。每次从 checkpoint 装配历史时，按覆盖序号读取图像账本，附上仍待批准或有未决槽位的操作 ID 与状态。付费授权、恢复和评阅继续读取原始记录。
3. **动态尾部（Segment 3）**：每步由 `transformContext` 现算瞬态投影，绝不持久化或跨步累积。包含实时项目概况/对象与摆放前 20 项及总数提示、项目指令（优先）与全局指令、当前权威项目记忆（附 `memoryRevisionId/memoryVersion/coverage/deliveredChars/totalChars`）、本轮冻结引用与最新 head 的差异标注、本会话可引用的真实用户消息 `seq` 列表及预算折叠说明。

- **分级预算与能力护栏**：先折叠较早轮次的历史像素，再折叠陈旧大块工具正文（>800 字符，保留原 `seq`、范围与 ID，不改 SQLite、不拆 call/result 对）。自动压缩沿用 72% 阈值，可让出的记忆正文不会单独触发辅助请求。最终投影使用同一序列化 UTF-8 估算裁剪记忆正文，保留版本与实际 `full/partial/omitted/empty` 范围，整步通过预算后方可出站。请求级总图像字节预算默认 12 MB，优先收敛较早历史像素，当前显式图片或本轮工具图像超限时明确报错并保留草稿。纯文本续聊沿用带图历史文字与引用；本轮含显式图片或运行中已产生图像观察时，切至无视觉模型立即以 `vision-required` 阻断。
- **诚实送达状态**：`ModelAdapter` 仅在服务商返回 HTTP 2xx 接受请求后回调 `onDispatched` 更新 `run_deliveries.delivered_through_seq`，且序号严格取自本次实际进入有效模型输入的消息集合。发送前网络/代理/鉴权失败或工具后停止均保持「已读取，尚未送达」。

## 工具、Tier 1 授权与 PM-08/09 接口

`workspaceTools` 提供 `list_workspace`（分页/过滤发现超 20 项对象、摆放与文件）、`read_workspace`、`read_object`（读取项目保存的链接信息）、`search_project`（**Tier 0** 项目内检索）、`read_material`（真实 PDF 页、Markdown/DOCX 段和 PPTX 幻灯片，PDF 可读原页像素）、`read_image`（`overview` 默认 512px / `detail` 默认 1536px / `region` 原图坐标裁切，`maxSide` 参数上限 2048px，区分原图与送达尺寸，普通文件记录观察时 SHA-256 防止改写后冒充历史）、`memory_read`、`memory_update`（**Tier 1**）、`skill_read`（严格校验来源根目录授权、有效作用域及词法+`realpath` 边界，拒绝 `..`/绝对路径/盘符/UNC/符号链接/Windows junction 逃逸）、`create_topic`、`edit_topic`、`layout_canvas`。

Tavily 已启用且应用能取得相应凭证时，Runtime 注册 Tier 0 的 `search_web` 和 `read_link`。前者只发送查询和结果限制，返回至多 10 条真实 URL、标题和有界摘要。后者向固定 Extract API 发送单条公开 URL，保留实际来源和最多 4,000 字符的 Markdown，并标记截断。工具执行前复核当前配置与凭证，出站使用 Run 的取消信号。网页资料使用现有 ToolResult 持久化、预算和送达记录，在会话执行过程可打开或复制 URL。

`search_project` 与桌面项目搜索共用后端核心；Agent 单次最多 20 条，默认排除全隐藏对象、回收及其他会话正文。版本、位置及索引覆盖仅是发现线索，不登记为已读。使用返回的身份、版本和偏移调用 `read_material`，源已变更则要求重新检索；已有冻结输入仍按实际冻结版本和授权范围读取。

[TurnMaterials](../../src/backend/agent/materials.ts) 只保留本轮冻结引用和实际读取结果。对象发现和 `read_object` 的图片元数据不能授权执行。读取返回可复用的 `refKey`，同一素材的不同区域保留独立选择。无歧义时仍可用修订 ID。多个匹配项会返回选择信息，选择器各字段必须一致。文件读取后用于持久来源或付费计划时核对观察到的 SHA-256。

`create_topic`、`edit_topic`、`create_exploration` 和 `save_html_delivery` 的 `sources` 接受修订 ID 或本轮引用标识。方向附图、HTML 图片附件和 `propose_image` 可带 `refKey`。整图附件不能用区域观察代替。方向再次带入时核对原方向修订和具体附图。

阅读器在会话草稿内记录实际版本及期望范围。发送时从文件或已固定资产冻结，普通原件已变则要求重新带入。同源的多个范围按 `refKey` 分别解析。`read_material` 仍支持 `assetId/fileId/objectId`，一次最多读取 8 个单元、合计 4000 字符，返回真实送达及 `next.unit/offset`，全文请求可逐批补读。显式文字选区随冻结引用送达。页图及区域截图走现有像素预算和会话重放，以实际送达宽高标识。纯文本模型不会接收显式图片，历史像素可沿用已验收的文字化继续路径。

普通会话工具还包括 `create_exploration`。HTML 上下文按需开放 `read_html_delivery`、`read_delivery_file` 和 `save_html_delivery`。`read_image` 遇无视觉能力模型时返回未读取状态。`modelRequired` 区分视觉阅读和图像生成两类引导。

- **Tier 2 图像提案**：生产工具 `propose_image` 执行时核对默认图像档案、参数及凭证。缺配置时返回工具错误和配置入口，不插入图像计划、不暂停文字工作。可用时仅持久化计划。Pi 的工具结果和 Run 挂起均已保存后，Renderer 才可授权；回执、轮询与落盘由独立 [ImageService](image-service.md) 负责。按需评阅使用原会话 Pi 内核，结果观察单列展示，不构成记忆授权来源。
- **Tier 0 记忆补读**：`memory_read` 默认从头读取，单次最多 1,024 个 UTF-16 代码单元。`startChar` 从 0 起算，`endChar` 为下次起点，切片保持完整字符。指定的 `version` 已过期时，返回当前版本、`revisionId` 与从头重读提示。会话保留实际返回的正文和范围，折叠旧工具正文时保留版本及范围。动态尾部送达记录仅对应当步附带的记忆前缀。
- **Tier 1 记忆授权**：`beforeToolCall` 仅放行 `memory_update`，未知 Tier 1 仍拒；后端核验 `sourceSeq` 为当前项目、当前会话中真实且非 `queued` 的 `role='user'` 消息（含已取用 `steer`），拒绝助手、工具、未取用补充、伪造或跨会话来源。`memory_update` 遇 SQLite 存储故障立即触发 fatal-stop 阻断同批后续副作用，未落盘内容随 `memory.json`、`sessions.json` 与 `uncommitted.json.memoryDraft` 一并抢救。
- **PM-08 / PM-09 消费面**：
  - `ExplicitAiRef.purpose` / `FrozenInput.purpose`：多图用途标签随输入冻结。
  - `MemoryProvenance`（`memoryRevisionId/memoryVersion/coverage/deliveredChars/totalChars/sessionId/runId`）：随每步模型请求记录并在 `create_topic`/`edit_topic` 事务内写入不可变 `revision_memory_refs`，记录模型实际看到的版本（不被并发新版漂移），供 PM-08 `ImageService` 直接复用。
  - `AgentRuntime` 与 `ModelAdapter` 按项目、会话、Run、step 和 request 关联调试记录。每个模型请求在工具批次结束、进入下一步或 Run 结束时归档。摘要另以 `compaction` 标记。摘要输入去除助手的内部思考、签名及加密内容，保留可见事实、引用和工具配对。各协议历史及调试脱敏规则见[模型接入](model-access.md)。

## PM-15 会话与消息

`stopped`、`failed`、`interrupted` 均为已结束的运行。继续动作只准备原 session 的本地输入，显式 send 才以新 runId 使用已有历史；不复用旧运行、重放工具或触发 ImageService。存储阻塞、活动运行和待确认图像沿用各自入口。

`SessionRequest` 通过原会话 IPC 管理新建、选择、名称、删除和位置。轻量列表以最新活动排序，聚合实际运行、待确认和图像处理状态。Renderer 仅刷新当前会话的详细消息，切换前保存原草稿。首步使用准备阶段捕获的模型与思考档位，后续请求在 step 边界读取该会话配置。

PM-22 在独立快照中把继承的活动与待审批 Run 记作中断，保留已提交历史，拒绝继续执行原任务。排除完整对话时，删除正文、工具消息、压缩摘要与草稿，保留项目记忆及必要来源身份。

Schema 12 的删除事务清理草稿、正文、压缩摘要和会话恢复偏好。记忆已有不可变来源摘录和 Session/Run/seq。图像账本和修订记忆引用需要的 Session/Run 作为内部来源存根保留。活动、未保存、待确认及未决图像阻止删除。删除结束后仍可从工作台生图结果处理原任务，自动评阅只针对有效会话。

消息投影区分正文、执行过程、已读取范围和 Run 的实际送达。读取文档时记录真实版本和定位，历史文件变动时应查看稳定资产或已存摘录。主题卡并发冲突保留实际基线、当前版本与拟议内容，另存经同一 Workspace 命令提交。

操作与验收入口见[桌面运行手册](../operations/runbook.md#当前桌面操作入口)及[M0 阶段验收记录](../operations/m0-validation.md#pm-07-context连续记忆与-skill-验证)。
