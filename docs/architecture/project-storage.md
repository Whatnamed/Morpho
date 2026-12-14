# 本地项目存储与文件管理

当前宿主使用每项目独立的 SQLite，版本和迁移以 [database.ts](../../src/backend/storage/database.ts) 为准。已实施的项目管理、资源与版本、文档阅读和项目检索分别见 [PM-10](../operations/pm-10-desktop-projects-validation.md)、[PM-12](../operations/pm-12-resources-validation.md)、[PM-13](../operations/pm-13-document-reader-validation.md) 与 [PM-14](../operations/pm-14-project-search-validation.md) 的验收记录；基础存储和资产接口见[当前项目服务](project-services.md)及[资产服务](asset-services.md)。项目复制、可编辑备份及恢复见 [PM-22](../operations/pm-22-project-backup-validation.md)。

> 以下描述已确认的桌面端架构，现有实现与后续能力按上方边界区分。产品行为见 [产品规格](../product/README.md)。研究依据：[技术收口稿](https://github.com/Whatnamed/Morpho-Notes/blob/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2/drafts/2026-11-26-local-data-workspace-architecture.md)；探针结论仅适用于原验证环境。

## 本地存储底座、开放目录与文件所有权

### 存储引擎与运行边界

- **每项目独立 SQLite**：每个项目在 `.morpho/project.sqlite` 维护全部结构化事实，不建跨项目全局大库，也不维持全量 Workspace JSON 自动保存或 DB/Markdown 双向同步。项目目录天然自包含，关闭项目后可整体搬迁或打包。
- **驱动与访问层**：优先采用 Electron 内置 `node:sqlite`（`DatabaseSync` + `backup`）[E-NODE]，在存储模块内部使用参数化 SQL、类型化查询函数与递增编号顺序迁移，不引入 ORM 或双驱动兼容层。原研究使用 `Node v22.23.5` 实测内置 SQLite `3.54.1` 已通过 WAL / `FULL` / 外键 / OCC / 在线备份 / `FTS5` 等原语探针 [C-EV]；目标 Electron `utilityProcess` 与打包产物中的 `node:sqlite` 已通过 Windows 宿主验证；不外推至其他平台。
- **连接与事务约定**：
  - 每个打开的项目由 `utilityProcess` 内的本地后端持有**唯一写连接**；UI、Pi Agent 工具、`ImageService` 与文件扫描均经同一项目服务提交。
  - 启用 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = FULL`、`PRAGMA foreign_keys = ON`（兼顾并发读与已确认保存/付费意图落盘耐久，不承诺克服硬件故障）[E-WAL][E-PRAGMA][E-FK]；事务必须短小，绝不在事务内等待模型流、网络下载、PDF 解析或用户确认。
  - 项目正常关闭或应用退出时执行 `PRAGMA wal_checkpoint(TRUNCATE)`，使 `.morpho/project.sqlite` 收敛为干净单文件形态。活跃项目应位于普通本地磁盘，不将 OneDrive / iCloud / Dropbox 或网络共享盘作为运行期数据库同步通道。
- **单实例防重开**：应用内复用 Electron 单实例机制与后端已打开项目映射表，重复打开同一项目目录时直接聚焦已有项目；Agent Lab 使用隔离 fixture。
- **应用级数据**：`~/.morpho/` 保存全局配置、个人资料、项目目录索引（路径、最近打开、置顶、归档等）、启动恢复偏好、用户 Skills、外部目录挂载配置与调试记录；Electron `userData` 用于宿主内部状态及可重建应用缓存。凭证经 Main 的系统安全存储加密保存，仅保留必要引用，项目目录与导出不含全局凭证。移出列表不删除项目文件；目录缺失可重新定位并核对 `projectId`，保留原列表记录。
- **上次启动现场**：应用偏好只记实际拥有的项目 ID、顺序和主要窗口活动项。每次恢复仍需用目录索引和项目库验证身份。视口、会话、草稿及图像任务各自沿用项目存储，应用 HTTP 缓存清理不会触及项目衍生缓存。
- **列表与项目属性**：`projects.json` 持有路径、最近打开时间、置顶、归档及展示快照。SQLite 持有名称、概况、实际更新时间及封面内容。手动封面以小尺寸 PNG 内嵌于项目库，随项目搬迁。自动封面使用真实画布投影。旧库缺乏提交时间时沿用项目设置的已有日期或显示更新时间未知。

### 开放式项目目录与文件所有权划分

同时原生支持 **「新建空项目」** 与 **「用已有本地文件夹建项目」**（[桌面与项目](../product/desktop-and-projects.md)、[资源与阅读器](../product/resources-and-reader.md)），严格明确三类文件的所有权，既保证设计师直接可用，又避免无意义的重复存储：

```text
<项目根目录>/                          # 用户选择或新建的本地目录（新建默认建议避开云盘重定向目录）
├── <项目名>.morpho                   # 轻量项目入口文件，指向同目录项目；可重建
├── sources/                           # 外部导入/粘贴素材默认存放处
├── <用户既有目录或普通材料>/            # 【用户所有 · 可自由编辑】打开已有目录时原样保留结构；
│   ├── Brief.pdf                      #   从外部拖入/粘贴到画布的新文件默认落入 sources/
│   └── 参考图/竞品-A.jpg
├── generated/                         # 【Morpho 产出 · 直接可读可拖用 · 只追加不覆盖】
│   └── 磁吸铝壳-a1b2c3d4e5f6.png        # 生成、编辑或扩图的实际成品
├── deliverables/                      # 【Morpho 交付产物 · 直接可读可打开】
│   └── html/<稿名>--<UUID>/             # 每个 HTML 版本包的 index.html 和相对附件
└── .morpho/                           # 【Morpho 独占内部目录；不覆盖非 Morpho 同名目录】
    ├── project.sqlite                 # 项目结构化真相（含 projectId 与 schemaVersion）
    ├── project.sqlite-wal / -shm      # SQLite 自行管理，不手工删改
    ├── skills/                        # 项目专属 Skills；是否启用由项目配置决定
    ├── snapshots/                     # 【按需固化快照】仅在确有版本稳定需求时为可变用户文件固化不可变副本
    │   └── <assetId>/<原文件名>
    ├── internal/                      # 【内部二进制】局部编辑 Mask PNG、多文件交付内部附件等
    ├── cache/                         # 【可重建衍生缓存】缩略图、PDF 页栅格/文本提取缓存（导出包排除）
    ├── tmp/                           # 【临时工作区】同卷原子落盘与单次 Run 显式发送的可变输入临时副本（任务结束清理）
    └── trash/                         # 【项目回收站】仅放显式移入的项目内文件（永不删项目外文件）
```

入口文件只用于系统文件关联和打开项目，不承载项目正文或凭证；目录或入口文件打开均以 `.morpho/project.sqlite` 校验项目身份，缺失入口可补回，不覆盖非 Morpho 同名数据。已有 `.morpho/project.sqlite` 损坏或完整性校验失败时，禁止自动初始化空库覆盖原文件；拒绝写入，保留原库并进入只读诊断及可用数据的抢救导出路径。资源文件树不将入口文件及 `.morpho/` 内部数据当普通素材。新建不覆盖同名目录；原地初始化保留既有文件。项目设置的默认父目录属于全局配置，项目名称修改不隐式移动磁盘目录。

原地初始化可复用真实的 `sources/`、`generated/` 与 `deliverables/` 目录，在建库前拒绝同名文件、链接和已占用的入口。项目改名保留可用入口。移出列表与系统回收前会检查原任务付费回执和抢救数据，归档照常保留恢复登记。

> 所有项目内引用一律使用**项目相对 POSIX 路径**，关闭后移动或重命名项目根目录不破坏内部引用。正文型卡片、Memory 与 Session 的权威记录在 SQLite，按需导出 Markdown/JSON，不在目录常驻强制 `PROJECT.md` / `MEMORY.md` 双向镜像。

### 可变源文件与按需固化策略（平衡易用性、稳定性与零冗余存储）

针对「用户想直接改草图 / 直接拿 `generated/` 图片用」与「历史生成输入和交付快照绝不能被外部改写静默污染」之间的核心张力，制定清晰的生命周期边界：

1. **发现（零复制）**：打开已有目录或用户在系统文件夹新增文件时，扫描器仅在 `project_files` 登记相对路径、大小、修改时间与状态；**不自动铺满画布，不复制整个用户目录**。`fs.watch` 仅作为「目录需复查」的节流提示，配合打开项目、窗口回焦补扫，不把单次 `rename` 事件当作可靠删除指令 [E-FS]。
2. **普通浏览、检索与自主查阅（零永久快照）**：用户在画布查看普通素材，或 Agent 在无显式输入冻结的情况下自主检索/阅读项目内 PDF/图片时，**直接读取项目内原文件**（解析文本与缩略图落入可重建的 `.morpho/cache/`），**不为普通阅读强制复制一份永久快照**。
3. **运行期稳定输入（显式发送即锁定当次任务输入，不强制永久固化）**：用户显式「问 AI」发送项目内可变资料时，**无论本轮是否涉及付费操作**，都必须在发送瞬间保证该输入版本在本次 Run 期间稳定不变——若该内容已有未变更的不可变 `Asset` 则直接复用；否则从文件句柄读取一份仅归本次 Run 所有的临时稳定副本（置于 `.morpho/tmp/`，同时核对读取前后文件状态，避免读到外部半写状态），供本轮所有模型请求与工具步骤读取，任务完成后常规清理，不将其一律沉淀为永久历史快照。
4. **长期历史快照（仅在确需持久版本稳定时固化至 `.morpho/snapshots/`）**：仅当可变用户文件进入以下任一长期稳定边界时，才将其原子固化为 `.morpho/snapshots/<assetId>/<原文件名>`（若本次 Run 已建立临时稳定副本可直接复用并提升发布；同内容未变化时复用已有 `assetId`，绝不重复堆积）：
   - 作为**冻结输入**进入付费生图/局部编辑计划（`ImageOperation`）或产生持久派生血缘的产物来源；
   - 被绑定为**固定修订引用**（如交付快照、需长期保存的历史版本）或需要长期引用原件的 Session 图片/附件记录；
   - 用户在外部改写已参与历史演进的源文件并明确采用新版本，需要保留旧版追溯时。
5. **Morpho 产出不二次复制**：AI 生成图直接以唯一可读文件名落盘在 `generated/`（交付产物在 `deliverables/`），由 SQLite 直接登记为不可变 `Asset`（`ownership = morpho_output`），**不再往 `.morpho/snapshots/` 复制第二份**。设计师可在 Explorer / Finder 中直接拖走使用；若被外部工具意外原地覆写或删除，打开/核验时通过文件状态或校验和诚实标出 `changed / missing`，绝不把被外部篡改的新字节冒充原版本。
6. **外部拖入与跨项目引用**：从项目外拖入或剪贴板粘贴到画布的文件，默认拷入 `sources/`（可读原名，冲突加编号）并登记，不依赖脆弱的外部绝对路径；不默认开放跨项目外链模式。

### 受限资产读取协议与缩略图按需加载

Electron Main Process 注册特权自定义协议 **`morpho-asset://`**：

- **严格按 ID 授权**：仅接受 `(projectId, assetId)`（如 `morpho-asset://thumb/<projectId>/<assetId>` 与 `morpho-asset://original/<projectId>/<assetId>`），由后端查当前已打开项目的 DB 解析为项目相对路径，**严禁暴露任意 `?path=` 本地文件读取**，并在解析层拒绝 `..`、越界与 symlink / junction 逃出项目根目录。
- **流式直出与按需缩略图**：画布与面板默认请求缩略图，未命中 `.morpho/cache/thumbs/` 时在后台任务按需生成并落盘缓存；进入 Image Editor、高清放大或交付预览时再通过 Electron `net.fetch(pathToFileURL(...))` 流式读取原件，零 Base64 IPC 拷贝。PM-03 采用 sharp 单一实现，PDF 栅格化采用 pdfjs-dist 与 @napi-rs/canvas，当前宿主证据见运行手册。

## Agent 资料读取与本地检索

- **分层按需读取**：Context 动态尾部从当前项目概况、同一份有效记忆文档和本轮冻结输入组织内容；其余通过有界查询发现。PDF 按真实页码读取，Markdown/Office 以实际段落或章节定位，扫描页按需栅格化；图片提供真实像素，不把摘录/缩略图冒充全文。
- **中文友好本地全文检索（无向量库）**：
  - PM-14 在项目 SQLite 内维护可重建的 `search_documents`、`search_fragments` 和两张 FTS5 虚表，覆盖项目文件、有效 Workspace 正文及固定摆放修订、分区、当前记忆、已有图像生成成果、探索批次及候选、交付物。探索命中携带批次身份以定位样品盘。命令结果由 UI 处理，不索引 Session 聊天全文。
  - `Intl.Segmenter("zh-CN", { granularity: "word" })` 配合 `unicode61` 与汉字短词项；原文子串由 `trigram` 和有界、转义的 `LIKE` 补充。查询参数化，原文与命中位置按 UTF-16 保留。
  - 文件名在资料扫描提交后即可找到，不依赖正文解析。正文复用 PM-13 worker；以文件观测或固定资产身份判断是否需要重新提取，写入前复核来源，普通检索不产生永久快照。索引失败不影响普通项目操作；可从项目搜索重新索引。

## 数据完整性、项目管理与备份

### 文件与 DB 提交顺序、校验和收敛及删除/回收站

Schema 13 增加编辑计划保留材料与 AI 草稿冻结材料的外键表，继续读取 Schema 12 的既有图像计划。裁剪、镜像、旋转与回贴采用独立不可变有效像素资产，原图以 `revision_assets` 保留真实引用。编辑器原图预览使用受项目保护的临时正向 PNG，离开编辑器或关闭项目时释放。本地编辑仍由同一 Workspace 事务提交资产与内容变更，固定摆放更换所绑定的独立内容时保留同一摆放身份。

Schema 15 为继承的图像操作增加持久化只读历史标记。原项目迁移时既有操作保持可按原规则恢复。

Schema 18 对 `image_attempts` 作可逆增列。可空的 `stem` 是 POST 前固定的相对目录与文件主名，按大小写不敏感的唯一索引预留。历史行仍用原 UUID。原下载由 `digest/format` 证明，扩图由 `finalDigest/finalFormat` 另记最终字节。实际尺寸和当前路径以登记后的资产元数据及资源位置为准，不随历史主名回退。

扩图原始结果暂存于 `.morpho/tmp/<assetId>-0`，最终暂存沿用 `.morpho/tmp/<assetId>`。登记成功后释放暂存。扫描、资源移动和备份使用[同一发布路径](../../src/backend/images/publication.ts)识别未登记文件。原始或最终暂存仍在时，应回原项目恢复或抢救导出，不能将其打包成普通资料。继承任务沿用 Schema 15 的只读历史规则。

Schema 17 为 `revision_inputs` 增加可空的 `media` JSON 列，保留同一条来源边上各次选用的资产、范围或方向附图次序。写入时检查资产也在同一修订的 `revision_assets` 中，沿用资产外键、回收保护与一致性备份。旧行保持空值，不推算历史媒体或改写旧边。该增列迁移按现有可逆迁移规则执行。

Schema 16 将交付区标记加入 `canvas_groups`，迁移后的既有分区默认为普通分区。交付来源表随数据库快照保留，固定素材继续通过 `revision_assets` 和摘录引用进入文件清单。演示编排随 `view_settings` 一同保留。

Schema 14 从已授权图像计划、槽位、已保存结果和实例历史迁移探索批次。迁移沿用原结果、对象、修订、资产和会话身份，由正常项目迁移备份流程保护。探索清理使用项目回收站，并检查既有摆放、消费引用和图像任务。

- **先写文件再提引用（绝对顺序）**：新增资产或固化快照时，先写入项目同卷 `.morpho/tmp/` 临时文件、完成格式/尺寸检查并 flush/close → 原子发布到唯一最终路径（`generated/`、`deliverables/`、`sources/`、`.morpho/snapshots/` 或 `.morpho/internal/`，绝不覆盖已有版本）→ 最后在短 SQLite 事务中完成 OCC 并提交 `Asset`、`Revision` 及引用关系。该顺序确保异常中断最多留下无害的未引用文件，绝不产生指向半成品或空路径的悬空 DB 引用（已在探针 #5 验证 [C-EV]）。
- **校验和（`sha256`）收敛范围**：不扫描全项目做周期性哈希，也不做每次读取校验。仅在三类真实边界计算/核验：
  1. 写入或固化不可变 `Asset` 时计算一次（同时用于同内容快照去重）；
  2. 导出/导入可编辑备份包时校验字节完整；
  3. 发现资产文件 `mtime` / `size` 异常变化或读取失败时，针对该文件做定向核验。
- **删除、回收站与引用保护收敛**：
  - **画布 `Delete`**：仅移出画布实例（保留可恢复状态与 `Ctrl+Z`），不删对象与原文件。
  - **移入项目回收站**：对象软删除并保留修订与文件；对用户显式移入回收站的项目内普通文件移至 `.morpho/trash/`（DB 提交失败尝试移回），**绝不删除项目外原始文件**。
  - **显式永久清空**：仅在用户明确触发时执行，先检查是否被**活动对象、进行中 `ImageOperation`、当前撤销栈或正在进行的导出**引用；被保护项拒绝静默删除。永久删除历史文件后保留最小资产/来源存根（tombstone），使旧记录诚实显示缺失而非级联擦除证据。普通回收和永久清理保护仍有任务 ID 或待物化结果的图像任务及抢救数据。没有任务 ID 或可恢复结果的旧未知提交不单独阻止无关资源清理。待确认计划、已批准未决槽位实际引用的对象、冻结资产、编辑素材和探索方向仍受保护。探索候选清理按具体引用检查。不建后台自动 GC 守护进程；失败遗留的无主临时文件只在明确的维护清理动作中、确认无并发写入后清理。

### 项目管理、交付导出与可编辑备份

- **项目目录与复制识别**：关闭后可整体移动目录，重新定位时核对项目身份并保留列表记录。同一 `projectId` 的两个目录不可同时作为同一活动项目运行；通过「复制项目」创建独立项目并分配新 `projectId`，中和原有活动 Run 与未决外部付费任务。项目内 ID 可保留在新的项目命名空间。创建先完成项目再更新列表；归档/移出列表不动磁盘；删除项目在确认实际路径、处理活动任务后交系统回收站。
- **导出与备份**（[演示与交付规格](../product/presentation-and-delivery.md)）：对象级和交付区级使用选定版本、原分辨率有效图像、文本及实际文件；HTML 导出包含所用依赖并可独立打开。项目级只有两种常规模式：
  - **项目备份（ZIP）**：暂停永久删除，SQLite Backup API 生成一致 DB 快照，不直接复制正在运行的 SQLite 文件；按快照收集引用资产、普通材料及项目专属 Skills，排除缓存、临时文件、全局配置/凭证，不复制外部挂载的全局 Skill 目录。可不包含完整聊天：在备份副本中移除会话正文与不再需要的记录，同时保留对象、记忆、必要来源存根与引用完整性，不修改原项目。复用流式压缩、校验 manifest、`quick_check` / `foreign_key_check` 后发布；文件缺失、复制失败或影响完整性的并发变更必须明确报告，不假称完整成功。不可逆 Schema 升级前复用一致备份机制。
  - **打包导出**（PM-21）：文件夹或 ZIP，按用户选定范围收集成品、文案、高清图、原始资料，以及可选的记忆与对话整理（后两项默认不选）。清单由已登记对象、实际修订、摆放或文件身份解析。分享包只含普通文件。
- **保存失败抢救导出**只在实际保存失败时提供：已提交内容及可取出的未落盘数据/生成图，附缺失清单。
- **新版备份恢复与 Schema 升级**：先在临时目录做路径穿越、压缩预算、Windows 保留名、校验和及数据库完整性检查；通过后发布新目录、新 `projectId`，中和未决任务，不覆盖当前项目。仅支持新版自身备份；旧 Web v1–v18 无迁移或导入适配器。按顺序执行新版 Schema 迁移，较新 Schema 由旧应用只读拒写。

#### PM-22 备份格式与发布

`morpho-project-backup` v1 使用 `.morpho/backup.json` 和 `.morpho/project.sqlite`。清单记录原项目身份、名称、Schema、对话选项、时间、目录及文件大小和 SHA-256，以及已记录的资料缺失。备份用 SQLite Backup API 切出副本，从快照读取实际登记关系，按文件句柄稳定复制。项目磁盘的可变资料带当前字节，固定资产按原 SHA 核对，可复用现存同哈希快照。回收站文件装入独立目录并重新绑定文件身份。压缩前释放源项目读取保护。

ZIP64 上限为压缩输入和解压内容各 128 GiB、单文件 32 GiB、100,000 个条目和 32 MiB 清单。项目相对路径最多 1,024 字符、32 层，单段最多 255 字符。恢复逐条流式核对清单、实际字节、SHA-256、CRC、路径和条目类型，随后复核数据库结构、版本、身份、引用与完整性。副本在同卷暂存分配新 projectId，重建项目入口，完整目录发布后登记并打开。若登记失败，保留可重新导入的完整目录并反馈其位置。

#### PM-21 客户端与文件边界

- Renderer 提交对象/修订/摆放、登记文件或项目范围，Main 从系统对话框取得目标。后端复核项目身份及导出位置，按 Workspace 的实际文件或固定资产解析。原始文件及有效编辑像素直接流式复制，固定资产核对 SHA-256。HTML 核对所选修订的类型、相对路径及静态本地依赖。生成稿的外部或缺失依赖使该组导出失败，已登记导入稿的外部依赖在结果中说明。
- 打开的项目由 AssetService 保护读取期间的资料移动和回收操作。关闭项目从登记目录校验身份后用只读 SQLite 事务取得清单和字节；结束后释放连接。待输出的文件仅临时写入外部目标所在卷，项目关闭后可从已捕获字节完成 ZIP。流结束并同步后发布到新位置。分享包缺少部分项时附说明，依赖不齐的 HTML 作为整体失败。

## 实施验证

Windows 现有实现与尚未覆盖的边界分开看：

1. **目标 Electron `utilityProcess` 与打包产物中的 `node:sqlite`**：PM-01 已在 Windows Electron 45.5.0 / Node 24.22.3 / SQLite 3.54.1 的开发与 asar 打包宿主通过临时文件 DB 的 WAL/FULL/外键/事务/FTS5/backup 探针，见[M0 阶段验收记录](../operations/m0-validation.md#pm-01-验证证据)。PM-02 项目级并发、撤销、保存失败及抢救已通过真实 SQLite 与 Windows 宿主验收，见[PM-02 验证](../operations/m0-validation.md#pm-02-项目操作与验证)；macOS 尚未验证；当前无需替换驱动。
2. **缩略图和 PDF 栅格化**：Windows 已用 `sharp` 生成缩略图，PDF 按需栅格化使用 `pdfjs-dist` 和 `@napi-rs/canvas`，见[资产服务](asset-services.md)和 [PM-13 验收](../operations/pm-13-document-reader-validation.md)。未做其他平台、大批高清图的性能对比。
3. **文件系统与持久性**：Windows 已覆盖项目资料扫描、版本一致性及保存失败抢救；跨平台批量导入、外部连续改名与 APFS 行为不由当前 Windows 验收保证。
4. **真实规模项目性能与中文检索效果**：基于包含大量高清图片、长 PDF 与多条长会话的真实工业设计项目，实测启动扫描、`Intl.Segmenter` + `FTS5` 召回质量、在线流式备份耗时及 React Flow / 演进图渲染表现。
5. **端到端恢复**：图像断线、重开续查及保存恢复看 [PM-08 验收](../operations/pm-08-image-validation.md)与 [PM-16 回归](../operations/pm-16-settings-and-network-validation.md)；项目复制与新版整包备份恢复见 [PM-22 验收](../operations/pm-22-project-backup-validation.md)。

## 引用依据

[C-EV]: https://github.com/Whatnamed/Morpho-Notes/blob/e5ed0a284d566c021402fdc9e2e683923267599c/drafts/2026-11-26-local-data-workspace-evidence-gpt-6-codex.md
[G-ARCH]: https://github.com/Whatnamed/Morpho-Notes/blob/ba5e19f29a0f85bb47d56b8947566484992e044e/drafts/2026-11-26-local-data-workspace-architecture-gemini-4-neon.md
[E-NODE]: https://github.com/nodejs/node/blob/v24.22.0/doc/api/sqlite.md
[E-ELECTRON]: https://releases.electronjs.org/pr/47706
[E-WAL]: https://sqlite.org/wal.html
[E-FK]: https://sqlite.org/foreignkeys.html
[E-PRAGMA]: https://sqlite.org/pragma.html#pragma_synchronous
[E-FS]: https://nodejs.org/api/fs.html#caveats
