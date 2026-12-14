# 项目与 Workspace 服务

> 本文说明 `ProjectService` 与 `WorkspaceService` 的现行服务接口、连接/多窗与断连生命周期、OCC/历史身份、保存故障/抢救及投影刷新契约。领域不变量见 [Workspace 数据](workspace-data.md)，物理存储与备份见 [项目存储](project-storage.md)，历史验收见 [Program Map](../operations/program-map.md)。

## 项目服务与连接

- `src/backend/projects/service.ts`：纯 Node `ProjectService(dataDirectory?)`，默认 `~/.morpho`；`request(ProjectRequest): Promise<ProjectResult>` 串行执行（PM-03 耗时资料请求使用独立通道），`subscribe` 返回 unsubscribe，`shutdown` 关闭全部连接。
- `src/shared/projects.ts`：Zod 合同及同名 TS 类型。结果为 `{ok:true,value}` 或 `{ok:false,error}`，错误码有 `conflict / invalid / closed / corrupt / newer-schema / storage / identity / not-project`。
- `classify` 将选择或拖入的目录分为有效项目与可初始化素材目录。`create` 接收父目录和名称，`open` 接收目录或入口文件。从列表打开携带 `expectedId`，系统入口及直接选择目录以真实库身份为准。原地初始化在新建 `.morpho` 前检查入口和外部布局占位。
- `rename`、`setCover` 通过同一项目服务更新已打开项目或短时访问关闭项目的库。项目设置改名附带编辑前的 `expectedName`，项目服务拒绝覆盖已变化的名称。概况与指令独立检查 `rowVersion`。`catalogFlags` 只写置顶和归档。
- `remove` 核对确认路径与连接。原库可用时读取实际图像账本，原路径缺失、为空目录或由其他项目占用时保留标记了未决付费结果的记录，其余失效记录可从列表移出。回收目录还需重新验证真实路径与项目身份，并检查登记路径和已打开连接，发现子项目则列出受影响项目。通过检查后由 Main 调用系统回收站。
- `list` 返回前台 `opened` 与 `catalog`。目录读取失败时返回实际 `opened` 和 `catalogError`。后台图像发现需要可读目录，关闭和退出使用实际连接，包含尚未显示为标签的后台项目。
- `ImageService` 在写入新提交意图前读取现有持久化登记，核对登记所指的真实目录和数据库身份。本地编辑、抢救及已有图像任务查询继续通过打开的原项目进行。
- 目录保留暂时不可用的登记记录。`relocate` 匹配已登记 `projectId` 并保留列表属性。realpath（Windows 忽略大小写）复用相同目录连接。相同身份的第二个有效目录拒绝激活。坏索引仍显示真实错误，直接选择有效目录可进入工作台。
- 每项目唯一写连接在 utilityProcess，Main 不导入 SQLite。关闭执行 `wal_checkpoint(TRUNCATE)`，busy 时保留打开状态并返回错误。退出等待全部关闭，超时沿用 PM-01 有界终止。
- 可信工作台先 flush 聊天草稿和视口，再列出各项目剩余的未保存内容。宿主在暂停图像观察、停止会话前检查抢救数据、失败命令和 checkpoint。普通失败命令可逐条处理，或随关闭确认放弃已列出的命令。会话、记忆及图像抢救数据仍阻止关闭，已发布的磁盘文件留在原项目。抢救导出同时纳入宿主独立持有的失败命令。
- `MORPHO_DATA_DIRECTORY` 是宿主侧隔离目录覆盖；测试不使用真实用户索引，Renderer 无法更改。
- 内部路径通过 `storage/project-paths.ts` 核对 realpath；数据库、SQLite sidecar、入口文件及原始抢救源不得经 junction/symlink 越出已授权项目根目录。已打开项目再次访问也检查内部路径；合法的项目内链接与根目录别名仍可使用。

## Schema 与迁移

当前 Schema 版本为 **`SCHEMA_VERSION = 18`**（`PRAGMA application_id = 0x4d4f5250`），完整表结构、不可变触发器与 17 条顺序迁移（2→18）以 [`src/backend/storage/database.ts`](../../src/backend/storage/database.ts) 为唯一来源，不在此手抄完整 DDL。核心记录族概览如下：

- **项目与展示（Schema 1 / 7）**：`project`、`project_presentation`、`project_covers`（内容事务同步更新活动时间与画布计数，视口浏览不推进项目时间）。
- **对象、修订、空间与血缘（Schema 1 / 3 / 8 / 16 / 17）**：`objects`（含 `attributes` JSON）、`revisions`、`assets`、`revision_assets`、`revision_files`、`revision_inputs`（含可空 `media` 明细）、`instances`、`canvas_groups`（含 `delivery` 标记）、`delivery_sources`、`view_settings`。
- **文件生命周期、摘录与检索（Schema 2 / 9 / 10 / 11）**：`project_files`、`asset_metadata`、`file_observations`、`file_aliases`、`asset_locations`、`resource_trash` / `resource_trash_files`、`resource_excluded_files`、`resource_move`、`revision_activity`、`resource_origins`、`revision_excerpts`，以及可重建的 FTS5 派生检索表（`search_documents` / `search_fragments` / `search_terms` / `search_substrings`）。
- **会话、记忆与项目配置（Schema 4 / 5 / 12）**：`sessions`、`runs`、`session_entries`、`compaction_checkpoints`、`project_settings`、`project_skill_overrides`、`memory_revisions`、`memory_state`、`revision_memory_refs`、`run_deliveries`。
- **图像账本与探索批次（Schema 6 / 13 / 14 / 15 / 18）**：`image_operations`（含只读历史 `archived`）、`image_operation_refs`、`image_edit_assets`、`image_draft_materials`、`image_slots`、`image_attempts`（含语义发布 `stem` 与原始/最终字节证明）、`image_results`，以及 `exploration_batches` / `exploration_sources` / `exploration_items` / `exploration_images`。

head 使用延迟复合外键，固定摆放校验修订归属；修订、资产与已建引用受不可变触发器保护。打开项目前先只读检查版本与完整性，较新 Schema 由旧版应用只读拒写；写连接按序执行待升级步骤，每步在独立事务内经 `quick_check` / `foreign_key_check` 校验后才推进 `user_version`。`consistentBackup` 仅在待执行迁移包含 `irreversible: true` 步骤时于升级前自动触发；现行 Schema 2→18 全部为只增表/可空或默认列的可逆迁移（`irreversible: false`），不改写或删除既有用户行。

## Workspace 命令与画布投影

请求合同与全部 `ProjectRequest` / `WorkspaceAction` 联合类型以 [`src/shared/projects.ts`](../../src/shared/projects.ts) 为唯一来源（15 类 `WorkspaceAction`，45 类 `ProjectRequest`）。`command = { type: 'batch', actions: [...] }` 最多 2,048 项动作，整批单短事务提交，涵盖对象创建/编辑/改字/复制/属性更新、资产登记、摆放/布局/重划分区/容器携带/组织/移出及空间容器创建/更新。调用者用平台 `randomUUID` 产生新 ID 且不重用；请求不是可自动重放的幂等操作。

kind 为 `image/document/topic/link/deliverable`；布局与属性版本分别对应 `instances.row_version` 与 `objects.row_version`。`organize` 禁止将普通摆放直接改挂至交付区，也禁止在无同事务位移的情况下将已选用交付区成员改挂至普通分区或混入跨区叠卡（显式解散/移出交付区与同交付区内叠卡照常允许）。

- `{type:'canvas',projectId}` 返回精简 `CanvasProjection`（仅活动摆放的解析后修订 `nodes`、活动空间容器 `groups`、内容摘要 `contents`、`viewState` 与实时历史可用性 `canUndo/canRedo`），不将完整修订史或图片 Base64 发送给 React Flow。`fixedRevisionId` 摆放只解析该固定修订与不可变资产，绝不回退到可变普通文件。
- `matrix` 与 `matrixCommand` 成功时均返回带版本的完整矩阵（轻量批量读取活跃图片与媒体事实）。版本以本次打开的 Workspace 实例 ID 与进程内递增序号标记；影响矩阵的数据提交携带同一版本合同，渲染端跳过已覆盖通知、合并未覆盖变更并丢弃早于已接纳序号的迟到响应。
- `{type:'saveViewState',projectId,viewState}` 低频写入 `view_settings`，不推进对象/摆放 `rowVersion`，不进入撤销栈，不广播内容变更事件。
- 跨模块复用边界：
  - **Runtime**：通过同一 `command` 提交画布变更，借助 `onProjectChange` 刷新工作台，消费经后端核验并冻结的 `ExplicitAiRef`。
  - **ImageService**：由 `AssetService.publishResult` 发布到 attempt 预分配路径后，在同一 Workspace 事务提交资产、对象、可选摆放、探索条目与结果记录。
  - **多窗口与归属**：应用壳只挂载本窗口拥有的前台项目。移动标签只改变 [Main 窗口归属](desktop.md)，项目注册表、SQLite 连接、Workspace 撤销栈及运行任务继续由原后端持有。关闭单窗先 flush 该窗未保存工作并由 `inspectClose` 检查抢救数据、失败命令与 checkpoint；退出应用聚合各窗 flush 并执行一次 `prepareShutdown`。断连保留原窗本地草稿与归属线索，重开按项目身份返回原窗，绝不自动重放命令。

冲突返回 `error={code:'conflict',message,baseline,current}`，current 为冲突时实体；整笔事务回滚。对象、摆放和容器各自使用 OCC，无关实体互不冲突。成功返回 change 及适用的 undoToken；COMMIT 后发送 Change，包含 projectId、受影响 objects/instances/groups 的 id/rowVersion 和 assets ID，消费者按需查询。

`command={type:'undo',token?}` 撤销最近一项或指定令牌，`{type:'redo'}` 重做最近撤销项。对象、实例与空间容器共用同一历史，最多 100 项，关闭即清除。每组检查全部预期版本后写入，COMMIT 前校验受影响关系的最终状态：活动摆放必须关联活动对象；非法恢复整组回滚，版本与栈均不推进。同批对象/摆放恢复合法，不按中间写入顺序误拒。连续栈操作只重定位已知相邻版本，不替后续修改解除冲突；仅包含可撤销对象/摆放变更的新 batch 才清空 redo，纯资产登记或快照固化不破坏已有 redo。资产登记本身不提供物理删除撤销。

Workspace 首次选择历史项时绑定 `historyId`，初值复用 `undoToken`，每次成功移动到另一栈后更新。明确指定的撤销令牌仍定位同一组。失败记录保留方向、原选择方式及当次身份。历史重试必须命中当前连接的确切失败记录，并按原方式仍能选中同一项，再执行原有 OCC 检查。相对重试不能跳过新栈顶。

## 已发布资产

[资产服务](asset-services.md)完成临时文件、flush/close、格式检查及唯一最终路径发布后，调用同一 batch 的 asset/create/edit 提交资产与引用，不直接写 SQL。

Asset 为 `{id,path,ownership,mime,bytes,sha256}`；ownership 为 `user_file/morpho_output/snapshot/internal`。服务在事务前验证实际文件、大小、SHA-256、路径及 realpath 不越界；对输入路径和解析后的实际路径均排除 `.morpho/tmp`、DB/sidecar，Windows 比较忽略大小写，内部链接别名不能绕过。DB 引用仍在同步短事务中提交，失败最多保留尚未引用的已发布文件，不删除共享文件。发布准备凭据同时携带本次 ProjectFile，Workspace 在同一短事务写入资产、元数据及公开文件索引/绑定，COMMIT 后才通知；snapshot 不进入普通文件索引，不以全项目扫描作为发布收尾。

修订 assets 为 `[{assetId,role}]`，inputs 为 `[{revisionId,purpose,intent}]`，intent 支持 `directed_edit/variation/derived_from/cropped_from/sourced_from`。引用须已存在或在 batch 前序 action 建立。普通 copy 共享不可变字节，副本编辑单独追加修订。

## IPC、失败与抢救

Renderer 通过单入口沙盒 preload 暴露的 `window.morpho` 调用项目、选择目录与变更订阅（完整 API 清单见 [`src/shared/contracts.ts`](../../src/shared/contracts.ts) 与 [桌面工程](desktop.md)）。Main 校验可信 frame、Zod 请求及路径是否经系统选择或来自真实索引；backend 再检查打开归属、引用和版本。Preload 无 SQL、文件写入、Shell 或测试故障开关。

打开的项目按 Workspace 命令、画布视口、已发布未登记路径、会话、记忆、项目设置和图像写入身份登记实际存储故障。各写入方保有待保存内容，通过 `setFailure` 更新或解除自己的记录。`ProjectInfo.saveError` 取最近一条未解决故障，全部解除后为 `null`。Host 通过所属窗口的 `onWorkbench` 发送 `saveStatus`，保存状态变化不触发内容提交事件。普通校验失败与 OCC 冲突不登记。

命令写入失败时，`error.failedCommand` 与 `saveStatus.failedCommand` 携带同一条实际登记的命令。Renderer 每次发送命令生成的 `attemptId` 只用于把迟到失败通知与本项目对应的未确认提示配对，不进入命令或历史身份。重试原样传回失败命令并标记 `retry:true`，成功后仅解除这一项。`discardFailedCommand` 只放弃对应失败记录，不撤回已提交数据。移除未确认提示不放弃后端失败项。超时或断连不自动重放，重连后查询实际状态。视口成功覆盖后只解除画布视口故障，Renderer 仅清除与该响应对应的本地输入。

rescue(projectId,directory,uncommitted?) 写入唯一新目录，包含可读 workspace.json、一致 SQLite 副本及 report.json；读取/备份失败列入 missing。可选 uncommitted 写入 uncommitted.json 并标记 `status:'uncommitted'`。其中 `commands` 保留已知失败命令，`unconfirmedCommands` 单列结果未确认的请求，`viewState` 保留未保存的画布视口，`draft` 保留主题卡编辑，`chatDraft` 保存 Renderer 仍持有的未落盘会话草稿（`{ sessionId, draft: { text, refs, skills? } }`），`memoryDraft` 保留未落盘的项目记忆编辑草稿（`{ expectedVersion, content }`）。即使草稿超出日常保存的字数或引用数量限制，也可导出。后端握有的未落盘 Session 与 Memory 数据分别写 `sessions.json` 与 `memory.json`。抢救导出只读取已有数据，不执行命令。PM-03 的发布后登记失败也进入同一进程内 saveError/failures；report.json.saveFailures 列出各项失败及已发布未登记路径，无关成功命令不会清除这些失败。内部路径拒绝访问时，仍可导出未提交数据并列出不可读内容。已提交的可读资料及可核对的已发布未登记产物收集至 `files/`。`report.json` 列出缺失或拒读项。该目录用于抢救工作与诊断。rescueRaw(path,directory) 仅对未打开目录导出原始 DB/WAL/SHM 与说明，先核对全部源路径，越界则拒绝，保留原库。备份、直接复制及恢复由 `ProjectBackupService` 处理。Main 取得 ZIP 与目标位置，后端读取 SQLite 一致快照与实际文件，复核后发布。复制及恢复通过 ProjectService 登记和打开，再进入常规资源、检索和图像初始化。详情见 [PM-22 格式与发布](project-storage.md#pm-22-备份格式与发布)。

## 画布组织与读取

`group / updateGroup` 操作空间容器，`organize` 改摆放属性与归属，`carry` 使用本事务中容器的实际位移移动对应成员。新增摆放和普通移动按对象中心判定分区。重叠时优先保留已有合法分区，否则采用层序最高的有效分区。展开的叠卡中，拖动图片使其中心越过叠卡边界时才脱离，叠卡只剩一张图片时自动解散。普通分区移空框和缩放使用 [Workspace 的重划命令](workspace-data.md#作用域清晰的进程内撤销undo--redo)。临时翻页、展开和返回位置保存在当前工作台。显式主显、锁定与隐藏可撤销。

一个 Workspace batch 最多 2,048 项动作。原生导入与文件拖入每次最多 1,024 份，正常放置使用一个批次。已发布文件在摆放失败时仍可从资料找回。视口更新独立于领域历史。

投影保留活动摆放及其可见性。资源的已放置计数包含隐藏实例。默认 Agent facts 和 `list_workspace` 共用 `discoverable_objects`，保留未摆放对象以及至少一处可见的对象。明确请求时可使用 `includeHidden` 或读取已知 ID；历史冻结引用保持原义。UI 由项目 COMMIT 事件刷新投影；重连、文件刷新单独重读。

`details` 核对项目、对象、修订及可选摆放身份，查询输入、反向使用、图像结果与历史记忆。每个方向最多读取 100 个关联。手工改名及主题卡文字编辑通过 `editText` 生成不可变修订，以 `previous_revision` 连到修改前的同一对象修订，沿用素材引用。`details` 沿这条链读取原修订的生成和记忆事实，并返回事实所属修订 ID。生成记录和记忆送达仍归实际发生时的修订。跨项目剪贴板数据在粘贴前提示限制。系统剪贴板只保存原项目、修订身份与几何；固定版本复制时校验并固化原资产字节。
