# M0 阶段验收记录

M0 的 PM-01～PM-09 及工程整改批次 M0-Fix-01～03 均已通过网页端最终复审（accepted），**I0 本地闭环与 I1 Agent 和图像闭环均已达成**。

- 当前环境要求、命令、操作入口与旧 Web 隔离说明见 [桌面运行手册](runbook.md)。
- 任务范围、依赖与 V1/V2 路线见 [Program Map](program-map.md)。
- PM-08 与 PM-09 专题验证记录分别见 [PM-08 图像服务验证](pm-08-image-validation.md) 与 [PM-09 Agent Lab 运行与验证](pm-09-agent-lab-validation.md)。

## M0 工程整改批次集成验收

2026-12-02，负责人确认 M0 工程整改批次的集成验收通过，Fix-01～03 全部收尾。集成基线 `eb87443` 的 Windows Quality CI 覆盖本地保存、关闭退出与资产路径、会话压缩与项目记忆预算，以及图像任务观察结束与原任务恢复。原 M0 验收与 I0、I1 里程碑仍有效。后续事项按 [Program Map 的 V1 任务](program-map.md#v1可用于真实工业设计项目的工作台)实施。[集成验证 CI](https://github.com/Whatnamed/Morpho/actions/runs/46892842433/attempts/1)

## M0-Fix-01 验证

2026-12-02 通过网页端最终复审（accepted），F01～F05 全部通过。纯文档收尾复用该实现已有的质量门禁和 Electron 验收结果。[最终验收实现 `8f36191`](https://github.com/Whatnamed/Morpho/commit/8f3619179f0b50426f144be711de0604d883c71b)

关闭项目和窗口时，工作台先等待聊天草稿与画布视口保存结果。项目关闭只检查所选项目，退出会汇总各项目保留的未保存工作。目录读取失败会在主页显示，已打开项目仍可关闭。若后台图像需要抢救，退出提示给出项目名称、路径以及从主页重新打开的处理入口。

| 验收 | 验证入口与证据 |
| --- | --- |
| F01 | `local-reliability.spec.ts` 在 Electron 中覆盖工作台及主页关闭、活动与后台项目草稿、有效聊天草稿保存、实际宿主断连、窗口关闭取消及显式放弃。 |
| F02 | `runtime.test.ts` 以真实 SQLite trigger 拒绝普通命令保存，验证退出预检拒绝、抢救内容、重试及明确放弃。Electron 以离线图像回执和真实写入失败验证后台抢救对退出的阻塞与项目定位。 |
| F03 | Electron 验证坏目录冷启动、模型设置及原始数据库抢救、创建和初始化拒绝、已打开项目正常关闭，以及退出时清理实际后台项目的临时冻结文件。故障索引逐字核对。 |
| F04 | `assets/service.test.ts` 在 Windows 大小写路径下重导缺失的同名资产，核对新 ID、历史修订、已存在文件和持久登记。 |
| F05 | 本地 lint、typecheck、Vitest 117 项、开发态 Electron、生产构建、定点 built E2E 及 `git diff --check` 均通过。最终验收实现的 Windows CI 全部成功，覆盖打包与完整 built/packaged E2E。[Windows Quality CI 46880777614](https://github.com/Whatnamed/Morpho/actions/runs/46880777614) |

本轮真实付费请求为零。

## M0-Fix-02 验证

2026-12-02 通过网页端最终复审（accepted），F01～F05 全部通过。纯文档收尾复用最终实现的质量门禁与 Electron 验收结果。测试使用隔离项目、SQLite、合成凭证和本地 Responses／图像回环，真实付费请求为零。[最终验收实现 `305450b`](https://github.com/Whatnamed/Morpho/commit/305450ba1824703a44295ee5ccaeded26c5cd930)

| 验收 | 验证入口与证据 |
| --- | --- |
| F01 | `runtime.test.ts` 在基线复现待批、取消和落图三种旧提案都阻塞压缩。修复后验证手动与自动 checkpoint 推进、最近工具调用和结果成对送达、原历史与提案状态保留、重开用摘要续聊。待批引用跨两次压缩保留，旧计划仍可按原授权执行，生成结果可手动评阅。回环只收到显式批准对应的图像 POST。 |
| F02 | `pm07.test.ts` 使用 12,000 context / 1,024 输出预留和约 40,000 字符，验证中文、ASCII、混合字符实际出站，预算最多 10,976。短历史连续对话无辅助摘要；紧预算下正文省略，完整用户输入和冻结材料仍送达。`inspect` 无网络、Run 或送达写入。 |
| F03 | 同一回环下一次请求捕获 `memory_read` 后段原文、版本和范围，动态尾部为工具结果缩小前缀。覆盖短文无参数、长文默认分页、Unicode 边界、旧版重读、历史折叠保留范围及原文不变。 |
| F04 | Runtime、Context／Memory、ImageService、Lab 回归通过，覆盖摘要失败后 checkpoint 不动、历史视觉与引用、真实用户来源与 OCC、付费批准与恢复、实际送达、trace 脱敏和 `inspect`。 |
| F05 | 本地 lint、typecheck、Vitest 126 项、开发态 Electron 1 项、生产构建及 `git diff --check` 通过。最终验收 SHA 的 Windows Quality CI 第 2 次运行全部成功，含构建、打包及 built/packaged Electron。[Windows Quality CI 46886395953 第 2 次运行](https://github.com/Whatnamed/Morpho/actions/runs/46886395953/attempts/2) |

首轮 CI 的 packaged Electron 中，PM-05 模型保存用例在等待 `编辑 offline-responses` 按钮时超时，确切原因未确定。同一 SHA 第 2 次运行全部通过。[首轮 CI](https://github.com/Whatnamed/Morpho/actions/runs/46886395953/attempts/1)

## M0-Fix-03 验证

2026-12-02 通过网页端最终复审（accepted），F01～F04 全部通过。纯文档收尾复用最终验收实现的质量门禁和 Electron 结果。验证使用隔离项目、合成凭证与回环服务，真实付费文本与图像请求均为零。[最终验收实现 `eb87443`](https://github.com/Whatnamed/Morpho/commit/eb87443ce9413b08ed0f70e6b766216a180a6fad)

| 验收 | 验证入口与证据 |
| --- | --- |
| F01 | 基线用例在第 120 次 `running` 后仍读到空说明。修复后 `images/service.test.ts` 核对 `list`、项目及操作事件、原账本身份和恰好 120 次同 ID 的 GET。真实 Electron 的画布占位卡和 AI 会话任务卡均显示已提交、查询结束及最后远端状态。两处均未出现重新生成按钮。 |
| F02 | 夹具将同一 task ID 切为 `succeeded`，点击 `继续查询原任务` 后各发一次原 ID 的 GET。Service 并发及重复恢复保持原 attempt、对象、资产和修订，仅下载并登记一次，清除旧说明，新增 POST 为零。 |
| F03 | ImageService 与 Runtime 回归覆盖正常生成、查询异常、服务商确认失败、关闭重开、迟到结果及保存失败。Agent Lab 的 6 个 scripted 场景通过，含 `payment-recovery`、`slot-retry`、`save-failure`。Electron 使用真实 SQLite trigger 验证生成成功待保存、重试恢复与重开后的结果。 |
| F04 | 本地通过 lint、typecheck、Vitest 127 项、开发态 Electron 1 项、生产构建及 `git diff --check`。首次并行 Vitest 有一个既有 Runtime 用例超时，按 CI 串行方式复跑后全部通过。最终验收 SHA 的 Windows Quality CI 首次运行全部成功，构建态与打包态 Electron 各通过 14 项。[Windows Quality CI 46892842433](https://github.com/Whatnamed/Morpho/actions/runs/46892842433/attempts/1) |

## PM-01 验证证据

本地平台：Windows 11 x64，10.0.26300；开发 Node 22.23.5 / npm 10.9.9。实际 Electron utilityProcess：Electron 45.5.0 / Node 24.22.3 / SQLite 3.54.1 / Pi Core 与 pi-ai 1.6.1。以下结果对应已通过网页端复审（accepted）的固定验收基线 [`a1f7bf520bb459821ef0f2f398e5927c693416bf`](https://github.com/Whatnamed/Morpho/commit/a1f7bf520bb459821ef0f2f398e5927c693416bf)，[Windows Quality CI 46534532679](https://github.com/Whatnamed/Morpho/actions/runs/46534532679) 已成功。

| 验收 | 实际证据 |
| --- | --- |
| V01 | 负责人确认已隔离并保留；配置读取与线上页面可用性验证的限制见[旧 Web 保留与隔离](runbook.md#旧-web-保留与隔离v01) |
| V02 | `npm ci`；根 package/lock 与桌面入口一致；旧 Next/tldraw/Supabase 依赖及 Web 专用脚本退役 |
| V03 | `npm run lint`、`npm run typecheck`、`npm test`；Vitest 10 项覆盖边界校验、请求 ID、超时、握手、断连、旧连接隔离和退出 |
| V04 | `npm run test:e2e:dev`：1 项，实际 npm dev 窗口、沙盒桥、utilityProcess、请求、订阅、断连重连及退出 |
| V05 | `npm run build`、`npm run package`、`npm run test:e2e:package`：2 项；真实 exe、asar 内后端入口和 Pi 解析路径 |
| V06 | built/packaged E2E：安全偏好、Renderer 无 Node/raw IPC；真实 IPC 非法负载、非可信窗口来源被拒；外部导航/新窗口阻断，生产 inline script 被 CSP 拒绝 |
| V07 | 24 个真实并发请求、状态事件与取消订阅；Vitest 额外验证逆序返回按 ID 匹配 |
| V08 | 实际杀死后端、缺失入口启动失败、请求发送时真实终止宿主；请求失败、UI 断开、重连恢复且仅一个后端 |
| V09 | Windows 第二实例恢复已最小化窗口且自身退出；正常关闭后 Main 与后端 PID 均退出 |
| V10 | 实际 Renderer fetch 命中已注册的协议；未授权 ID 为 403，直接路径及 query path 为 400 |
| V11 | dev/packaged 真正 utilityProcess 导入两包，createModels 与 Agent 离线构造；版本与 asar 路径断言，无模型调用 |
| V12 | 同一宿主临时文件 DB：WAL/FULL/外键读回、提交回读、非法外键拒绝、FTS5 MATCH=1、backup 重开回读=1 |
| V13 | 当前入口/历史链接及 Windows CI 已同步；`git diff --check`；验收基线的 Windows CI 46534532679 成功 |

Playwright 截图输出到忽略的 `test-results/`，每次执行覆盖前次结果；CI 上传该目录并保留 7 天，本地临时结果在 accepted 收尾后清理。有效复现依据是固定验收提交的锁文件、上述命令与 `tests/desktop.spec.ts`，不提交完整日志或二进制。

## PM-02 项目操作与验证

状态：已通过网页端最终复审（accepted），固定验收基线 [`8791b0f6b3b5f699d86681058059e8ce992782f6`](https://github.com/Whatnamed/Morpho/commit/8791b0f6b3b5f699d86681058059e8ce992782f6)，[Windows Quality CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668) 成功（复审基线 `29c42a8` / [Windows CI 46540203494](https://github.com/Whatnamed/Morpho/actions/runs/46540203494) 的有效验证保留）。实际接口见[当前项目服务](../architecture/project-services.md)。

本地验证平台：Windows 11 x64 / 开发 Node 22.23.5；生产及打包 utilityProcess 为 Electron 45.5.0 / Node 24.22.3 / SQLite 3.54.1。

| 验收 | 实际验证路径 |
| --- | --- |
| V01 | 真临时文件 DB：创建、写入、关闭、重开、服务重启及索引恢复；built/packaged 整个应用退出后重开回读 |
| V02 | 同名拒绝；素材及非 Morpho 内部数据保留；目录搬迁、同 ID 副本拒开、缺失保留、身份重新定位、入口补回；真实目录替换时索引身份核对；Windows 合法别名复用，DB/sidecar/入口 symlink 与内部 junction 越界拒绝 |
| V03 | 生产连接读回并强制 WAL/FULL/外键；真实 WAL checkpoint；生产与 asar 后端运行项目链路 |
| V04 | 新库/当前版本重开；fixture 顺序 1→2→3、不可逆前 Backup API 副本重开回读、失败迁移不推进；较新版本/损坏库逐字节保留 |
| V05 | 身份、不可变历史、唯一且归属正确的 head；真实外键拒绝错误 head；固定来源/摆放、独立复制共享资产但不共享正文编辑 |
| V06 | 同一对象正文与布局独立成功；移出不删对象、资产或文件 |
| V07 | 同服务两个旧基线写入一成一冲突；返回 baseline/current；无关对象与内容/布局不产生假冲突 |
| V08 | 中途 OCC、实际 SQLite 写失败、COMMIT 时延迟外键失败均整笔回滚，无孤立修订、错误版本、事件或 undoToken |
| V09 | 单项/批量及连续 Undo/Redo；版本递增、历史和共享文件保留；指定 token 撤销对象后再恢复摆放拒绝，连同同组其他写入回滚，版本与栈不变；合法组合恢复仍可用；重启无旧撤销项 |
| V10 | 事件回调通过另一真实连接读到已提交版本；失败/回滚零成功事件；unsubscribe、关闭清理 |
| V11 | 实际 SQLite trigger 写失败；已提交内容不变；真实窗口两份不同未保存内容及当前草稿进入单独抢救文件，无关布局成功不清除失败；明确放弃和实际重试只清除对应项；损坏库原始出口 |
| V12 | built/packaged 窗口经正式 IPC 创建、写入、关闭、重开、宿主重连及应用重启；沙盒/路径授权、已关闭拒绝、未知请求不重放；正常退出后 PID 消失、DB 可重开 |
| V13 | lint、typecheck、34 项 Vitest、dev 1 项 E2E、built 4 项 E2E、build、package、packaged 4 项 E2E、diff --check；保留 PM-01 Pi/SQLite/security 探针 |

Vitest 的项目集成测试位于 `src/backend/projects/service.test.ts`（24 项，全部使用隔离目录和真实 `node:sqlite`，Windows 用例建立真实 file symlink/junction，不用路径 mock）。Electron `tests/desktop.spec.ts` 在 Main 测试侧控制原生对话框选择，全部业务写入仍走发布 IPC。未验证 macOS、断电耐久或真实大规模设计资料。

## PM-03 资产与资料验证

状态：已通过网页端最终复审（accepted），固定验收基线 [`46761bd6e00922bbb00f8ff53fd6e6245b6f142e`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e)，[Windows Quality CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313) 成功。后端与跨模块接口见[资产服务](../architecture/asset-services.md)。

实际环境：Windows 11 x64 10.0.26300；Electron 45.5.0 / utilityProcess Node 24.22.3。使用 sharp 0.35.6、pdfjs-dist 6.5.438、@napi-rs/canvas 1.2.1。PDF worker 独立构建为 `out/main/chunks/reader-worker.js`，原生依赖由 electron-builder 随 asar/unpacked 依赖打包；没有 Electron nativeImage fallback。

| 验收 | 实际证据 |
| --- | --- |
| V01 | materials E2E：已有目录文件、稳定 ID、外部改写 changed、删除 missing；扫描不建 objects/instances。扫描失败明确报错；UI 打开/回焦及显式刷新使用同一 scan |
| V02 | built/packaged：系统对话框选择实际 JPEG/PDF/Markdown，外部原字节保留；sources 重名加编号；元数据和真实 DB/文件一致 |
| V03 | built/packaged：sources 被实际普通文件阻断导致发布失败；真实 SQLite trigger 拒绝登记；单测用延迟外键在 COMMIT 失败，assets/metadata 均零残留，保留已发布未引用文件；原 PM-02 OCC 回归有效 |
| V04 | 原 Windows 路径 E2E、项目测试和新增 materialPath 测试：绝对路径/穿越/内部数据/大小写别名与 junction 逃逸；实际 IPC 未授权 import 被拒；项目关闭后协议拒绝 |
| V05 | built/packaged：真实 Markdown 冻结后改源，冻结仍旧段落、普通阅读新段落；release 不影响源和永久快照；关闭清理已知临时冻结 |
| V06 | built/packaged：冻结提升 snapshot，相同字节复用 ID；单测 generated 产物固化直接复用，无二次快照；旧字节未保存/固定文件改写时不伪称可恢复 |
| V07 | Renderer 的实际 Image.decode：original/thumb、普通 PDF 页及资产 PDF 页；未知项目、恶意 query、变化资产、关闭项目被拒；无 Node/raw IPC 权限 |
| V08 | 6000×4000、约 15.2 MB 随机像素 JPEG，EXIF orientation=6；有效尺寸 4000×6000，缩略图 341×512；缓存复用不改 mtime、清除后重建；Windows 外部修改能成功并使固定资产拒读 |
| V09 | 实际有效三页 PDF，前两页不同文本；指定第 2 页返回正确原文、真实页码及 truncated；真实 PDF worker 执行，无 mock 文本 |
| V10 | 第 3 页嵌入真实 JPEG 扫描图，无文字层；真实输出 600×450，Renderer 解码并核验红色中心像素；built 和 Windows exe/asar 均执行 |
| V11 | Markdown 两个标题和不同段落，按段落范围返回；冻结/当前版本差异正确，无伪造页码 |
| V12 | 24MP 大图实际导入期间填写 Renderer 输入并请求真实后端 runtime 均成功；复制和哈希分块、sharp 异步、PDF worker；事务不等待 I/O；单测在准备中关闭，迟到登记拒绝；既有断连/重连 E2E 验证不重放 |
| V13 | 从 accepted `8791b0f` 原 DDL 导出的真实 Schema 1 fixture，含项目/对象/修订/资产引用/固定布局；1→2 后身份引用保留且 foreign_key_check 为空；PM-02 24 项测试仍通过 |
| V14 | npm ci、lint、typecheck、45 项 Vitest、dev 1 项、build、built 6 项、package、packaged 6 项及 diff --check；沿用 Windows Quality 工作流 |

`tests/material-fixtures.ts` 生成真实编码文件（24MP JPEG、3 页 PDF、分段 Markdown），不提交高清二进制；`tests/materials.spec.ts` 在发布 IPC 和真实工作台 session 验证。未验证 macOS/APFS、断电耐久或设计语义质量；扫描页提供真实像素，没有 OCR。

### PM-03 网页端复审定点修复

复审起点 [`7e09ddf`](https://github.com/Whatnamed/Morpho/commit/7e09ddfdb9827bd18514b0e7b00667a792aab4ea) / [Windows CI 46567406777](https://github.com/Whatnamed/Morpho/actions/runs/46567406777) 的主体证据保留；以下四项修复随最终验收基线 `46761bd` / [Windows Quality CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313) 通过复审：

- 发布时将公开文件索引与 assetId 绑定纳入同一 Workspace 短事务，不再补扫全项目；真实索引 trigger 或 COMMIT 失败时资产/metadata/索引一起回滚，没有成功事件，已发布未引用文件留存并明确报告；snapshot 不登记普通文件。
- 复用实际 DB/sidecar 与内部目录 realpath 检查，合法 `.morpho→store`、`project.sqlite→database.sqlite` 布局仍可打开；真实文件 ID（包括旧索引）不能读取保护数据；临时冻结读取、释放和关闭清理重新检查项目边界。
- file 身份识别有效资产绑定；未改变的 Morpho 产物 freeze/persist 直接复用，普通文件外部变化后仍读当前内容，固定资产拒读错误版本；复制时比对 stableCopy 已计算的 SHA-256。
- 真实导入 UI 逐项保留成功/失败结果和文件名，刷新不清掉失败；发布后 DB 失败进入原有持续保存告警与抢救出口；`report.json.saveFailures` 包含未登记的已发布路径；未知结果不自动重试。

## PM-04 工作台与主画布验证

状态：已通过网页端最终复审（accepted），**I0 本地使用里程碑已达成**；固定验收基线 [`3604bc2a3bfaf0a575818d2c5be168caadfe99f6`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6)，[Windows Quality CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315) 成功。

| 验收 | 实际验证路径 |
| --- | --- |
| V01 | built/packaged `workbench.spec.ts`：主页新建 StudioA、原地初始化普通素材目录 StudioB、项目切换、关闭并经目录索引 `expectedId` 重开 |
| V02 | 图片/PDF/MD/主题卡/链接均落真实 SQLite 并投影为 React Flow 节点，`data-id === instanceId`；普通文件绑定 `revision_files` 零强制复制；固定修订摆放按 `fixedRevisionId` 展示且不回退普通文件；删盘后刷新准确标出缺失 |
| V03 | 真实 PNG/3 页 PDF/MD 导入及损坏文件部分失败保留各自结果；SQLite trigger 阻断放置时已发布文件留在资源中，可不重复复制重新放上画布，原外部文件不变 |
| V04 | 非默认缩放平移视口下经真实 CDP `Input.dispatchDragEvent` 拖入 3 张外部 JPEG，进入 `sources/` 并紧凑无重叠落地；Renderer 字符串路径/伪造 `File` 与 `file://` 外部链接均被拒；PM-03 路径与协议回归保留 |
| V05 | 真实桌面剪贴板写入 PNG / HTTP(S) URL / 多行文本并按 `Ctrl+V` 分别创建图片/链接/主题卡；焦点在「问 AI」输入框内 `Ctrl+V` 仅粘贴文本不建画布节点 |
| V06 | 单选与 5 项全选真实鼠标拖动（拖动中 0 次 DB 提交，松手 1 次原子提交）、图片四角等比缩放（原图字节与 `objects.row_version` 不变）、抓手平移与缩放 |
| V07 | `T` 工具画布点击新建主题卡、双击编辑追加不可变修订；`Delete` 仅移出摆放、对象与资产保留，资源「内容」页「重新放上画布」复用原 `objectId` |
| V08 | 多选移动一步 `Ctrl+Z`/`Ctrl+Shift+Z` 撤销重做；平移视口不入撤销栈；输入框内 `Ctrl+A`/编辑不误操作背景画布；跨调用方领域命令触发实时画布更新 |
| V09 | 项目 A/B 分别设置不同视口并保存至 `view_settings`，关闭项目及整应用重启后恢复各自内容、工具偏好与视口且不串用，不改变对象版本或撤销栈 |
| V10 | 单击画布不注入上下文；点「问 AI」显式带入含固定修订版本信息的引用；切选不替换、草稿保留、单项可移除；无模型配置下本地工作台正常，发送禁用且无假回复 |
| V11 | `desktop.spec.ts` 在真实工作台复跑 SQLite trigger 写失败、双未保存命令、无关布局不清除失败、草稿与未提交命令抢救导出、逐项放弃/重试及断连重连不重放 |
| V12 | 真实 6000×4000（EXIF 方向 6，有效 4000×6000，约 15.2 MB）JPEG 与其余 4 张图同画布加载，全部画布 `<img>` 仅请求 `thumb`/`file-thumb`（解码 341×512，初始竖图几何 213×320），零 `original` 常驻、零 Base64 入库 |
| V13 | `service.test.ts` + `assets/service.test.ts` 验证 Schema 1→2→3 与真实 PM-03 Schema 2→3（`tests/fixtures/pm03-schema2.sql`）升级，`foreign_key_check` 为空，PM-01/02/03 全部回归通过 |
| V14 | `npm ci`、`lint`、`typecheck`、55 项 Vitest、`test:e2e:dev`（1 项）、`build`、`test:e2e`（built 9 项）、`package`、`test:e2e:package`（packaged 9 项）、`git diff --check` 及 Windows CI |

说明：V04 自动化通过真实 Chromium CDP `Input.dispatchDragEvent` 触发浏览器可信 `drop`（`isTrusted=true`）并走 Preload `webUtils.getPathForFile` 与 Main `importDroppedFiles` 完整链路；原生 Windows Explorer 跨进程拖拽无法由无头 CI 直接驱动，但运行代码路径与本机桌面窗口拖入一致。

### PM-04 网页端复审定点修复

基于初审提交 [`8d9da45`](https://github.com/Whatnamed/Morpho/commit/8d9da458853d8c2f0039dfbecfda27e7970d2aab) / [Windows CI 46581814002](https://github.com/Whatnamed/Morpho/actions/runs/46581814002) 完成四项定点修复，并随最终验收基线 `3604bc2` / [Windows Quality CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315) 通过复审：

- **固定历史主题卡只读**：`TopicNode`、`CanvasView` 选中浮条与 `workbench` 编辑入口统一校验 `fixedRevisionId === null`，固定摆放仅保留选择、移动、缩放、移出与显式问 AI，不再修改原对象 head。
- **项目关闭与按项目保留现场**：`closeProject` 严格按后端真实关闭结果更新 `opened`，checkpoint 忙碌等关闭失败时保留已打开工作台、编辑草稿与抢救出口；未保存编辑关闭先显式确认且不假报保存；按 `projectId` 进程内保留主题卡草稿、问 AI 草稿、显式引用与工具状态，切项目/回主页及断连重连不串用或误丢待抢救草稿。
- **主题卡提交期间锁定与 OCC 基线**：提交时同步置 `saving` 禁用输入与重复提交，保持开始编辑时的真实 `expectedRowVersion`，成功才结束编辑，失败或 OCC 冲突保留草稿并恢复可操作态。
- **三项底层整合修复**：纯 `asset` 登记/快照固化不再清空画布 `redo`；`AssetService.scan` 按发布代次保护并发新发布文件不被旧扫描标 `missing`，Renderer 扫描加序号防乱序覆盖；缩略图/PDF 页图缓存命中与落盘校验 `.morpho/cache` realpath 及普通文件身份，拒绝内部 symlink/junction 指向受保护文件。

## PM-05 模型接入验证

状态：已通过网页端最终复审（accepted），覆盖离线验收（V01～V07、V09）与 V08 真实端点实测。离线实现基线为 [`39cb286c817ad7f4ba3441a3ae4a23c897c8a218`](https://github.com/Whatnamed/Morpho/commit/39cb286c817ad7f4ba3441a3ae4a23c897c8a218) / [Windows Quality CI 46597512029](https://github.com/Whatnamed/Morpho/actions/runs/46597512029)；V08 实测与内置诊断图样尺寸定点修复的最终复审基线为 [`fea38f7ccef4a80848bee631db05eaa8cf94d25a`](https://github.com/Whatnamed/Morpho/commit/fea38f7ccef4a80848bee631db05eaa8cf94d25a) / [Windows Quality CI 46636556098](https://github.com/Whatnamed/Morpho/actions/runs/46636556098)。配置、凭证和出站传输边界见[当前模型接入服务](../architecture/model-access.md)，真实服务商诊断操作流程见[运行手册](runbook.md#当前桌面操作入口)。

### 本地离线复现

Windows 本地通过 `npm ci`、lint、typecheck、63 项 Vitest、dev E2E、生产构建和 Windows 打包。built 与 packaged 完整回归各通过 10 项。目录预设修复后，重新构建和打包，并复跑 dev 与两种 PM-05 宿主用例。

| 验收 | 复现方式与观测 |
| --- | --- |
| V01–V03 | built/packaged 的 `tests/model-access.spec.ts` 通过实际界面操作设置，录入测试专用凭证，重启后用 Windows 安全存储解密并完成实际流。检查请求路径、模型、鉴权、增量、结束状态、取消和日志/磁盘/DTO 中的敏感信息边界。Vitest 补充错误、超时、断开和坏文件。 |
| V04–V05 | `src/backend/models/model-access.test.ts` 从实际请求解码用户图、原生工具结果图和兼容投影，校验像素与顺序。另检验不支持视觉时零出站、工具语义、档位、reasoning 和完整/部分/缺失用量。 |
| V06 | Vitest 记录本机 HTTP CONNECT、SOCKS5、直连、失败、TLS、取消和模型/列表/图片/搜索请求。built/packaged 测试经实际 Electron Session 解析系统代理模式，利用隔离 Session 设置代理和绕过规则。Windows 账户实际系统代理、企业 PAC 与代理认证需按实机环境验证。 |
| V07 | 新增用例覆盖在真实工作台打开设置、保存配置、回到草稿和显式引用，以及在损坏配置下重开工作台。原 I0 项目、资料、画布和撤销回归仍随内置测试执行。 |
| V09 | 使用运行手册开头的工程命令。built 与 packaged 可用 `-- --grep 'PM-05 settings'` 分别复现 PM-05 宿主用例。 |

### V08 实机验证证据（2026-12-01，accepted）

- **环境与入口**：Windows 11 x64（10.0.26300），打包应用 `dist/win-unpacked/Morpho.exe`（Electron 45.5.0 / Node 24.22.3 / pi-ai 1.6.1）及同源真实 `ModelAdapter` / `OutboundNetwork` / `Credentials`。
- **安全凭证与持久化**：在 AiJWS（`https://api.aijws.com/v1`，`openai-responses`）通过独立「Morpho 安全凭证」窗口（无 `window.morpho` 桥接，`<input type="password">`）加密保存原有 API Key；全盘核查 `~/.morpho` 无明文 Key；关闭并重启打包应用后保持 `凭证 · 已加密保存`。
- **模型列表核对（免费 GET `/v1/models`）**：经打包应用「获取模型列表」返回 8 个 ID（`codex-auto-review`、`gpt-5.6-luna`、`gpt-5.6-sol`、`gpt-6-astra`、`gpt-6-sol`、`gpt-6.1-sol`、`gpt-6.2-astra`、`gpt-6.2-sol`），精确匹配 `gpt-6-sol`。
- **Windows 系统代理与实际出站路径**：本机系统代理启用 `127.0.0.1:7988`（`ProxyOverride` 含 `*zhihu.com;...;localhost;127.*;...;<local>`，无 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量）。Morpho「跟随系统」模式下，实机 Electron `session.fromPartition('morpho-model-network').resolveProxy` 将 `https://api.aijws.com/v1/models`、`https://api.aijws.com/v1/responses`、`https://grsai.dakka.com.cn`、`https://grsaiapi.com` 均解析为 `PROXY 127.0.0.1:7988`，将 `http://127.0.0.1:8080/v1/models`、`http://localhost:8080/v1/models` 及 `ProxyOverride` 命中的 `https://www.zhihu.com/` 解析为 `DIRECT`。真实诊断请求在途期间均观测到打包应用后端子进程与 `127.0.0.1:7988` 建立活动 TCP 连接（`Established`）。
- **AiJWS 实测推理记录（共 6 / 6 次授权请求，`https://api.aijws.com/v1/responses`，Model ID `gpt-6-sol`，`thinking=low`，代理 `PROXY 127.0.0.1:7988`）**：

| # | 路径与样本 | 结果与流式观测 | 服务商 Usage（输入/输出/合计/缓存读/写/思考） | 关键结论 |
| --- | --- | --- | --- | --- |
| 1 | 打包 UI · 文本 | `stop`，14 个文本增量，输出「已收到你的文本诊断请求。我会按要求进行分析。」 | `25 / 18 / 43 / 0 / 0 / 0` | 文本流式、真实 usage 与系统代理出站通过 |
| 2 | 打包 UI · 用户图片（修复前内置 `32×32` 蓝图） | `stop`，20 个文本增量，输出偏离蓝色（「浅灰色为主…紫色边框」） | `18 / 25 / 43 / 0 / 0 / 0` | `32×32` 诊断蓝图识别偏离，指向内置诊断图片尺寸过小这一实测支持的可能原因 |
| 3 | 打包 UI · 工具结果图片（原生，修复前 `32×32` 蓝图） | `stop`，9 个文本增量，输出「图片以蓝色为主色调。」 | `79 / 13 / 92 / 0 / 0 / 0` | 原生 `function_call_output` 图片被接受 |
| 4 | Electron 真实 `ModelAdapter` · 用户图片（`256×256` 红底白字 `739`） | `stop`，21 个文本增量，准确回答「主色是红色；中央数字是 739；739 加 11 等于 750。」 | `129 / 25 / 154 / 0 / 0 / 0`（`attribution` 图像 78 token） | 证实用户图片送达正常，放大样本尺寸后识别准确，进一步支持原 `32×32` 样本尺寸过小的判断 |
| 5 | Electron 真实 `ModelAdapter` · 原生工具结果图片（`256×256` 绿底白字 `482`） | `stop`，134 个文本增量，准确识别绿色、`482` 及质因数分解 `2×241` | `225 / 139 / 364 / 0 / 0 / 0`（`function_call_output` 图像 78 token） | 确证 `gpt-6-sol` 原生支持工具结果带图，档案保留 `supportsToolResultImages=true`，无需降级兼容投影 |
| 6 | 重打包 UI · 用户图片（修复后内置 `256×256` 蓝图 + 约束排列题） | `stop`，89 个文本增量，准确识别「图片的主色是浅蓝色」并答对唯一顺序「丁、甲、乙、丙」 | `157 / 98 / 255 / 0 / 0 / 0` | 定点修复后，打包 UI 内置蓝图样本一次准确通过 |

- **Reasoning 实测限制**：请求体与服务端 `response.created`/`response.completed` 确认 `ModelAdapter` 已按 `low` 档位发送 `reasoning: { effort: 'low', summary: 'auto' }` 与 `include: ['reasoning.encrypted_content']`，服务端回显 `reasoning: { effort: 'low', summary: 'detailed', context: 'all_turns', mode: 'standard' }`。在 `gpt-6-sol` `low` 档位下 6 次实测均返回 `reasoning_tokens: 0`、无 `reasoning` 输出项，`ModelAdapter` 如实报告 `思考 0` 不伪造摘要；`reasoning` 流式增量与摘要解析已在离线单测/E2E 验证。达到 6 次授权上限后未继续测 `medium`/`high` 档位。
- **定点修复与回归**：将 `src/backend/models/service.ts` 内置诊断蓝色 PNG 从 `32×32` 调整为 `256×256`（约 1.4 KB），以规避 `32×32` 过小图样在真实视觉端点上识别不稳定的现象（诊断图片尺寸过小为实测支持的可能原因，不宣称已严格证明具体 patch 机制）；同步更新 `src/backend/models/model-access.test.ts` 像素尺寸断言。最终复审基线 `fea38f7` 已通过本地回归及 [Windows Quality CI 46636556098](https://github.com/Whatnamed/Morpho/actions/runs/46636556098)。
- **GrsAI 非付费配置核对**：在同一「模型设置」界面核对现有非密钥配置（来源本机 `.env.local` 与历史 `grsImageModels.ts`）：`https://grsai.dakka.com.cn`（历史备用域名记录 `https://grsaiapi.com`），默认图像模型 `gpt-image-2`（`edits=true`、`比例=1:1, 4:3, 3:4, 16:9, 9:16`、`分辨率=1K`，默认 `1:1 / 1K`，`maxReferences / mask / outpaint` 保持未知）。PM-05 核对时未录入 GrsAI Key、未提交付费生图请求。当前实测档案见 [PM-08 验证记录](pm-08-image-validation.md)。

## PM-06 Runtime 与 Session 验证

PM-06 已通过网页端最终复审（accepted）及 V01–V13 离线验收。固定验收实现为 [`bb326f9926220afe49b73c0edd92822151b33a69`](https://github.com/Whatnamed/Morpho/commit/bb326f9926220afe49b73c0edd92822151b33a69)，对应的 [Windows Quality CI 46622234089](https://github.com/Whatnamed/Morpho/actions/runs/46622234089) 已核实成功。

最终复审核实了带图历史切换到纯文本模型、输出上限终止、草稿校验失败时停止，以及同时抢救主题卡编辑与未落盘 AI 草稿四项定点修复。CI 串行运行各 Vitest 文件，避免并发建库、迁移和 PDF worker 争用资源。会话并发测试在同一内核内并行发送。

| 验收 | 可复现证据 |
| --- | --- |
| V01、V08、V09 | `src/backend/agent/runtime.test.ts` 在真实 SQLite 中迁移 Schema 3、恢复未配对 call、保持关库失败现场、注入写失败，检查抢救导出和本地重试。 |
| V02、V05、V06、V12 | 真实 Pi、pi-ai、本地 Responses SSE 与代理，覆盖无终止及有效 `incomplete`、原生 Steer、Stop、usage、混合工具批次、模型切换与预算。PM-05 的 TLS、HTTP/SOCKS5/直连和诊断测试继续运行。 |
| V03、V04、V10 | 同核并发会话、旧对象版本冲突、独立布局版本、原来源保留、固定修订、可变文件冻结、PDF 文本/页图、Markdown 段落、图像和历史回放。切换到纯文本模型后验证正常续聊和本轮显式带图拦截。 |
| V07 | 辅助模型手动和自动摘要、失败保留旧检查点、重开后的实际请求和完整原始轨迹。 |
| V03、V05、V09、V11 | `tests/model-access.spec.ts` 的 PM-06 场景在 built / packaged 工作台内通过本地 fixture 创建、编辑和移动主题卡，验证画布、SQLite、撤销重做、流式输出、草稿校验失败时停止、截断终态、后台会话及重开。`tests/workbench.spec.ts` 验证同次导出包含主题卡编辑和带显式引用的未落盘 AI 草稿。 |
| V13 | Windows Quality CI 通过 `npm ci`、lint、typecheck、78 项 Vitest、dev E2E 1 项、生产构建、built E2E 11 项、Windows 打包及 packaged E2E 11 项。提交前执行 `git diff --check`。 |

上表使用合成凭证与回环服务。

## PM-07 Context、连续记忆与 Skill 验证

状态：已通过网页端最终复审（accepted）及 V01–V13 验收。固定验收实现为 [`27325d981ba5929db570ff245f1c041414bdacdf`](https://github.com/Whatnamed/Morpho/commit/27325d981ba5929db570ff245f1c041414bdacdf)，对应的 [Windows Quality CI 46655938188](https://github.com/Whatnamed/Morpho/actions/runs/46655938188) 已核实成功（初审基线 [`b632d93bad5564d53251e96acedaf09f58a5c8ac`](https://github.com/Whatnamed/Morpho/commit/b632d93bad5564d53251e96acedaf09f58a5c8ac) / [CI 46650571992](https://github.com/Whatnamed/Morpho/actions/runs/46650571992)）。最终复审核实了保存失败后的真实恢复、自主读取可变 PDF 页图的历史保真、Skill 来源根目录边界授权、基于真实请求发送的送达状态以及请求级图像总字节预算五项定点修复。本次验证使用隔离 fixture、合成凭证、scripted stream 与本地 Responses 回环服务，未调用真实付费接口。服务边界见[当前 Runtime 服务](../architecture/runtime-services.md)。

| 验收 | 可复现证据 |
| --- | --- |
| V01 | `src/backend/agent/pm07.test.ts` 构造真实 Schema 4 项目（含会话、检查点、草稿、资产、画布与视图）迁至 Schema 5，`foreign_key_check` 为空，旧 `model-config.json` 未改，Memory 初始唯一为空；现有 Schema 1/2/3 迁移回归全通过。 |
| V02–V03 | 本地 Responses 回环实测三段式 wire payload：前缀逐字节稳定、动态尾部不跨步累积、不串他会话；并发改画布/记忆后下一步并存冻结旧版本与最新差异；全局/项目指令保存重开有效且项目优先；E2E 验证单击画布不自动注入。 |
| V04 | `list_workspace` 发现超最近 20 项对象；真实读取 PDF 指定页/扫描页像素、Markdown 段落、普通与固定历史；未接入 `.docx` 与链接未联网均如实说明；主动读取修订可绑定 `create_topic` 来源。 |
| V05 | 1000×600 双色图实测 `overview`（512px）、`detail`（1000px）、`region` 裁切（解码绿区 RGB）、可选图片用途标签及原生/兼容双 tool-image 路径；改写普通源文件后重放如实标注不可重放；运行中切无视觉模型拦截。 |
| V06 | 紧预算下分级折叠较早像素与陈旧大块工具正文，保留原始 `session_entries`、call/result 配对且不自动写 Memory；显式输入/Skill 超限保留草稿并明示数量与预算。 |
| V07–V08 | Tier 1 `memory_update` 校验真实非 `queued` 用户来源（含已取用 `steer`），拒绝助手/工具/未取用补充/跨会话/伪造来源及未知 Tier 1 工具；手工/多会话 OCC 拒绝旧版；独立前向撤销不改画布栈或旧产物；并发推进 Memory 时新建主题卡准确绑定模型实际所见版本。 |
| V09–V10 | 四类 Skill 来源（内置 `resources/skills`、用户、挂载外部目录、项目 `.morpho/skills`）、YAML 1.2 安全解析拒绝自定义标签、默认停用与项目覆写、同名冲突排除及刷新；自主 `skill_read` 与显式选用进入真实 wire payload；拒绝 `..`/绝对路径/盘符/UNC/符号链接及 Windows junction 逃逸；改写文件不篡改旧历史。 |
| V11 | `tests/pm07-context-memory-skills.spec.ts` 在 built 与 packaged Windows exe 验证完整工作台闭环、内置资源打包可读及 IPC 路径边界（未授权 `mount` / 直接 `exportMarkdown` 被拒）。 |
| V12 | 真实 SQLite trigger 注入 `memory_revisions` 与 `project_settings` 写失败，验证 fatal-stop 阻断同批 `create_topic`、导出 `memory.json`/`sessions.json`/`uncommitted.json`（含 `draft`/`chatDraft`/`memoryDraft`），并通过生产 `discardFailure` / `save` / `setProjectInstructions` 逐项解除对应故障后继续运行及正常关闭；PM-06 回归全保留。 |
| V13 | 本地及 [Windows Quality CI 46655938188](https://github.com/Whatnamed/Morpho/actions/runs/46655938188) 通过 `npm ci`、`lint`、`typecheck`、91 项 Vitest（含网页端复审 5 项定点修复回归）、dev E2E 1 项、`build`、built E2E 12 项、`package`、packaged E2E 12 项及 `git diff --check`。 |

## PM-08 快速生成与恢复

PM-08 已通过网页端最终复审（accepted）及 V01–V12 验收。最终实现为 [`f64d29c`](https://github.com/Whatnamed/Morpho/commit/f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0)，对应 [Windows Quality CI 46828848678](https://github.com/Whatnamed/Morpho/actions/runs/46828848678)。V11 沿用 4 次真实 GrsAI 实测。

定点修复、三种 Electron 宿主验收、实测能力范围、回执和样图见 [PM-08 验证记录](pm-08-image-validation.md)。

## PM-09 Agent Lab 与调试记录

PM-09 已通过「开发-2」网页端最终复审（accepted），V01～V09 全部通过，I1 已达成。V08 使用 AiJWS `gpt-6-sol` 的 `low` 档位发送 3 次真实文本请求，完成 Skill 读取、主题卡创建和回复，共 8,424 tokens，图像请求为 0。[最终验收实现 `0ca4422`](https://github.com/Whatnamed/Morpho/commit/0ca4422ca416174d5530b51efd25caa2a65389b3) · [Windows Quality CI 46843454698](https://github.com/Whatnamed/Morpho/actions/runs/46843454698) · [V08 证据提交 `7c5b43a`](https://github.com/Whatnamed/Morpho/commit/7c5b43a370223c45b9728bd1df1a47f75bf4adcb)

复现命令、记录限制与逐项证据见 [PM-09 运行与验收](pm-09-agent-lab-validation.md)。
