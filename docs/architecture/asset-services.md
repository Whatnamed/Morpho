# 资产与真实资料服务

PM-03 已通过网页端最终复审（accepted，[`46761bd`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e) / [CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313)）；PM-04 画布接入、外部拖放/剪贴板与扫描/缓存一致性加固也已 accepted，固定基线 [`3604bc2a3bfaf0a575818d2c5be168caadfe99f6`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) / [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315)。项目与领域命令见 [项目服务](project-services.md)，验收证据见 [M0 阶段验收记录](../operations/m0-validation.md#pm-04-工作台与主画布验证)。

## 所有权和存储

- `AssetService(ProjectService)` 位于 `src/backend/assets/service.ts`，业务无 Electron 依赖，PDF 使用 Node worker_threads；Main 只负责系统选择和流式协议响应。
- PM-03 的 Schema 2 迁移在 PM-02 Schema 1 基础上增加 `project_files` 和 `asset_metadata`。这是加表迁移，不改原对象、修订、引用或布局；沿用 PM-02 不可逆迁移的一致备份机制，该次加表不另行备份。当前 Schema 见[项目服务](project-services.md)。
- ProjectFile：稳定 `id`、POSIX `path`、`name/type/bytes/mtime/status/assetId`。`scan` 核对磁盘并发布 `available/changed/missing` 事实，`listFiles` 读取最近提交的索引和目录树。扫描保留缺失记录和绑定，权限异常保留上一次索引并返回实际原因。
- Asset 沿用原合同 `{id,path,ownership,mime,bytes,sha256}`；尺寸、PDF 页数及登记时的文件状态在 `asset_metadata`，不可变资产、元数据与本次公开文件索引/assetId 绑定在同一领域事务提交；snapshot 不登记普通 ProjectFile。
- 普通目录扫描与每次按 ID 读取均排除实际数据库/sidecar、入口及内部存储（包括 `.morpho` 或数据库合法项目内重定向后的实际路径别名）；旧索引中的受保护 ID 也拒读。冻结引用保存项目相对临时路径，读取、释放及关闭清理重新执行项目边界检查，越界不读取/删除。
- PM-22 采集沿用资源读取保护与稳定文件复制。采集期间同项目资产发布进入现有文件队列，移动和清理受读取保护。发布 ZIP 使用独占暂存的字节，压缩时源项目资料可继续操作。
- 普通目录扫描排除入口和内部文件；路径输入和 realpath 都核对项目边界。越界 symlink/junction 拒绝；不跟随目录链接递归，以免目录循环。合法根目录大小写别名仍由 ProjectService 处理。

## 正式调用入口

`src/shared/assets.ts` 定义 Zod 合同与 TS 类型。`request(AssetRequest)` 返回 `{ok:true,value}` 或 `{ok:false,error:string,saveFailed?,publishedPath?}`；错误内容保留实际解析、缺失、变化、关闭及 I/O 原因。

`Source={kind:'file'|'asset'|'frozen',id:UUID}`；ID 始终在当前 projectId 下解析，不接受 Renderer 自由路径。

| 请求 | 输入与返回 |
| --- | --- |
| scan | projectId；返回 files，补扫当前磁盘状态 |
| import | projectId、Main 选择授权的 path；返回 asset、metadata 和普通文件 file；Renderer 直接请求 import 被拒绝 |
| read | projectId、source、start、count；范围从 1 开始，count 1–20，返回 metadata、parts、total/start/end/truncated |
| freeze | projectId、source；返回本次稳定 source；Morpho 不变产物直接复用资产 |
| release | projectId、source；释放临时冻结，原件和永久资产不受影响 |
| persist | projectId、source、reason；返回不可变 asset；reason 为 paid-input / derived-source / history / attachment / adopt-version |
| resolve | projectId、source、variant(original/thumb/page)、page；仅可信 Main 或后端调用，返回实际受控 path，Renderer 直接调用被拒绝 |

Renderer 通过 `window.morpho.asset` 调用查询/冻结/固化；`window.morpho.importFiles(projectId)` 由可信 Main 打开多选系统对话框，交同一发布服务。PM-04 接入外部拖放与智能粘贴：Preload 仅对浏览器可信 `drop` 事件中的真实 OS `File` 通过 `webUtils.getPathForFile` 提取路径并交给 Main `importDroppedFiles`（拒绝 Renderer 字符串路径或伪造 `File`，仅允许支持的资料扩展名）；`pasteClipboard(projectId)` 由 Main 仅在用户显式 `Ctrl+V` 时读取系统剪贴板（图片字节在 Main 落盘临时文件后复用同一发布服务，零 Base64 IPC，不监控剪贴板）。普通未导入的 `ProjectFile` 上画布时通过 `revision_files` 绑定原文件，不强制永久复制。

## 文件发布（PM-04 / PM-08）

`publish(projectId, source, name, folder)` 是后端共用入口，folder 为 `sources/generated/deliverables/.morpho/snapshots`，source 必须由调用方在可信宿主或后端取得权限。

1. 从实际文件句柄分块读取到同卷 `.morpho/tmp/<uuid>`，复制时计算 SHA-256；前后核对大小、mtime、ctime 和文件身份。
2. 完成实际格式/尺寸校验，flush/close。
3. 为重名候选加编号，同时避开已登记的资产路径和磁盘目标。Windows 按不区分大小写比较资产路径。用 NTFS hard link 原子发布完整文件，再移除本次临时链接。旧文件即使缺失，原路径仍归历史资产。
4. 回查项目仍是同一打开实例；通过 Workspace 的 batch asset action 短事务提交资产、元数据及公开文件索引/assetId 绑定，保留已有文件身份；COMMIT 后通知并返回同一提交结果。内部 snapshot 不创建 ProjectFile。
5. 发布不触发全项目扫描；独立补扫失败不改变已提交发布结果。DB 失败整笔回滚，返回 saveFailed 与实际 publishedPath，明确文件已发布但未登记；保留未引用文件，不做后台 GC。

准备凭据只在后端内存传给共享领域命令，避免同一已准备文件重复全量哈希；Renderer 没有跳过核验的合同。其他既有 asset action 仍验证真实路径、大小和哈希，改为固定大小分块读取以免整文件驻留。

导入不强制创建对象或摆放。PM-04 可用既有 create/edit 命令，在修订 assets 中引用返回的 assetId；固定来源使用 revision_inputs，布局仍使用独立 place 命令。PM-08 的 generated/deliverables 产物 ownership=morpho_output，直接复用其资产，不再复制 snapshot。

PM-27 在资源串行边界中准备 `deliverables/html/<标题>--<UUID>/`。后端将入口、实际选用的图片、CSS 和字体先写入暂存目录，按相对依赖和 SHA-256 核对后发布版本包，再通过同一 Workspace 事务登记 `morpho_output` 资产、修订和摆放。附件复制是独立包的文件，已有素材资产继续由其原对象持有。包目录由已登记入口识别，普通资料扫描跳过其子文件。

## 阅读与稳定输入（PM-06 / PM-07 / PM-13）

- 普通文件直接按当前磁盘读取，不建立永久快照。有效 ProjectFile.assetId 绑定经真实路径及资产状态核验后可复用；未变化的 Morpho 产物经 file/asset 两种身份 freeze/persist 均直接返回该资产。外部改写后普通文件读取当前字节，固定资产拒绝错误版本。
- 显式 freeze 从稳定句柄复制到 `.morpho/tmp`；冻结后原文件修改不改变本次内容。调用者在完成/取消后 release；正常关闭项目或退出清理已知冻结。崩溃遗留文件不自动清扫，重连也不复用旧冻结身份。
- persist 将选定稳定输入发布为 `.morpho/snapshots/<assetId>/<原名>`；同内容且仍有效的 snapshot 复用。已丢失的旧字节报错，不伪造恢复。
- 针对固定资产进行复制时，stableCopy 计算的实际 SHA-256 必须匹配预期资产版本，freeze 和 persist 都验证，不另行重复哈希。
- 固定资产读取使用大小、mtime/ctime 检测；状态异常或旧 Schema 无状态时针对性流式核验 SHA-256，匹配后进程内复用核验状态；不在每次普通读取全量哈希。
- 图片 metadata 给出有效方向下宽高；实际像素通过受限协议/后端 resolve 读取。read 不把文字描述当图像，不做模型编码。
- `document` 返回实际字节 SHA-256、格式、单元总量及可定位的目录项。`read` 按 PDF 页、Markdown/DOCX 段或 PPTX 幻灯片读取，单次 1–20 单元、最多 64,000 字符。`next.unit/offset` 指向下一处未读正文，偏移采用 UTF-16。空白页/幻灯片以 `noText` 标识。普通文件打开阅读时临时冻结，关闭后释放。阅读与搜索共用打开时的版本，原文件变更可显式刷新。
- PDF 原页与文字坐标用 pdfjs-dist 6.5.438。页面和缩略图按需生成，页图默认 1.5 倍。区域坐标按 PDF 内在旋转后的页面从左上角归一化。@napi-rs/canvas 1.2.1 在原页空间以最高 4 像素/点重新栅格化，长边上限 4096、像素预算约 8 MP，返回有效宽高。
- Markdown 严格 UTF-8 校验，正文统一换行并以空行分段，标题保留在原文，阅读器按文本显示，不执行内嵌内容。DOCX 按 XML 文档顺序读段落、标题及表格文字，PPTX 以 presentation 关系顺序读幻灯片。OOXML worker 使用 yauzl 3.4.0 与 saxes 6.0.0。校验内容类型、部件关系、路径、重复项与 CRC，限制 ZIP 大小、条目数和实际解压量。DTD 和外部部件不可进入正文读取链。
- sharp 0.35.6 按需生成最长边 512 的方向校正 PNG 缩略图，支持 JPEG/PNG/WebP/TIFF/GIF/AVIF。关闭文件句柄缓存，使 Windows 外部编辑可用；没有第二套图像 fallback。

## 协议和执行边界

- 既定 `morpho-asset://original/<projectId>/<assetId>`、`thumb/<projectId>/<assetId>` 按 DB 与当前打开状态授权。
- 普通可变文件使用 `file-original/file-thumb/file-page/<projectId>/<fileId>`；临时冻结使用 `frozen-original/frozen-thumb/frozen-page/<projectId>/<frozenId>`，page 末尾附真实页号。它们都只接受已登记 ID，无任意路径参数。PDF 资产使用 `page/<projectId>/<assetId>/<页号>`，后端也可直接 resolve asset/page。
- 协议只挂载工作台 session，Main 核对当前可信工作台仍有效，再交后端解析。关闭、断连后新请求拒绝。原件由 net.fetch 流式输出，不经 Base64 IPC。响应使用 no-store，可变文件的媒体地址增加数字刷新标记，避免 Chromium 重用已解码的旧图。标记不参与路径或权限判定。
- 缩略图和页图缓存绑定资产哈希或普通文件路径与真实状态；命中与写入均通过 `cacheDirectory/cachePath` 核对 `.morpho/cache` realpath 与普通文件身份，拒绝经符号链接或目录 junction 指向数据库、sidecar、入口、临时冻结或非缓存目录。临时生成后原子发布，检查生成期间源未变化；并发生成不会暴露半个缓存文件，删除缓存可重建。
- 每个实际打开的连接维护扫描序号和文件写入代次。旧扫描迟到时读取已提交状态，期间发生文件写入时有界重扫。`fs.watch` 合并递归事件后核对磁盘，打开、回焦和手动刷新为同一入口。
- 资料请求不进入 ProjectService 的串行链，文档 worker 不占 SQLite 事务。Main 资料请求上限 300 秒，PDF worker 60 秒，文本/Office worker 15 秒。超时不自动重放写入，调用者应查询实际状态。普通小请求维持原有 5 秒超时。
- Main 复制真实选择文字或 PNG，仅接受受信项目/Source、版本及选区。固定文档在外部应用打开经过哈希验证的临时副本。
- PM-12 资源面板接入目录、文件操作、采用新版、重新关联、隐藏和项目回收站。已有按范围读取、冻结、固化及 HTML 隔离预览继续可用。文件可以按真实读取类型显式带入 Agent，无需先创建对象。

## 文件生命周期（PM-12）

`dismissMissing` 仅在二次检查实际路径仍缺失、文件身份未变且无保护依赖后登记到既有排除表。它不删除字节、修订、已采用资产或回收记录，不伪造恢复能力；扫描发现同路径文件重新出现时按现有规则重新纳入。

- Schema 9 保持 PM-03/04 的旧记录和外键。`file_observations` 补充 ctime，`asset_locations` 记录重新校验的固定字节位置，`file_aliases` 将重新关联前的普通文件引用解析到唯一当前行。原修订与原 Asset 登记不改写。
- 文件移动以同卷真实操作和 SQLite 短事务完成。`resource_move` 持久记录源、目的地与磁盘身份，提交失败按实际情况安全回移。无法回移时，记录保留并在项目重开或再次操作时重查。
- `active_project_files` 排除回收站、被替代及已发现的受保护文件。画布、矩阵、演进、资源、阅读器及 Agent 按 `materialSource` 区分普通文件和固定资产。只有实际使用文件时才受对应文件缺失状态限制。采用版与固定版验证所选资产，缺失或校验失败时报告不可用。缩略图使用实际页号，普通文件刷新参数 `v` 不参与分页。采用入口核验当前文件 SHA-256 和选定对象行版本，追加含前序来源与新快照的修订。其余需要采用的绑定各自保留现状，最后一个处理完成后确认文件观察状态。历史查看沿同一对象的修订来源查找，只返回可从固定资产或匹配快照读取的版本。采用新版后的生成详情从新版本自身查证，既有生成回执仍随原修订读取。
- Main 仅接受项目和资源标识后解析已验证的路径。打开原文件使用类型白名单，复制路径由 Main 写系统剪贴板，外部重新关联通过系统选择器。回收站没有普通资料协议入口，HTML 附件仍按已登记交付修订授权。

发布登记失败会记录到 ProjectService 现有进程内 saveError/failures，独立成功操作不清除；rescue 的 report.json.saveFailures 保留全部失败说明和未引用已发布路径，文件仍在原项目。真实 UI 逐项保留本次打开期间各批导入成败，刷新不清除；保存失败复用已有持续告警及抢救导出入口。超时/断连显示结果未确认，不自动重放导入。
