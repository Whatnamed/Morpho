# 资产与真实资料服务

PM-03 已通过网页端最终复审（accepted，[`46761bd`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e) / [CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313)）；PM-04 画布接入、外部拖放/剪贴板与扫描/缓存一致性加固也已 accepted，固定基线 [`3604bc2a3bfaf0a575818d2c5be168caadfe99f6`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) / [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315)。项目与领域命令见 [项目服务](project-services.md)，验收证据见 [M0 阶段验收记录](../operations/m0-validation.md#pm-04-工作台与主画布验证)。

## 所有权和存储

- `AssetService(ProjectService)` 位于 `src/backend/assets/service.ts`，业务无 Electron 依赖，PDF 使用 Node worker_threads；Main 只负责系统选择和流式协议响应。
- 生产 Schema 2 通过顺序迁移从 accepted PM-02 Schema 1 增加 `project_files` 和 `asset_metadata`。这是加表迁移，不改原对象、修订、引用或布局；沿用 PM-02 不可逆迁移的一致备份机制，本次可逆加表不产生无意义备份。
- ProjectFile：稳定 `id`、POSIX `path`、`name/type/bytes/mtime/status/assetId`。目录扫描不创建内容对象、修订或摆放。按路径保留身份、缺失记录和已有绑定；资源查询用 `scan`，失败返回错误，不以空目录冒充成功。
- Asset 沿用原合同 `{id,path,ownership,mime,bytes,sha256}`；尺寸、PDF 页数及登记时的文件状态在 `asset_metadata`，不可变资产、元数据与本次公开文件索引/assetId 绑定在同一领域事务提交；snapshot 不登记普通 ProjectFile。
- 普通目录扫描与每次按 ID 读取均排除实际数据库/sidecar、入口及内部存储（包括 `.morpho` 或数据库合法项目内重定向后的实际路径别名）；旧索引中的受保护 ID 也拒读。冻结引用保存项目相对临时路径，读取、释放及关闭清理重新执行项目边界检查，越界不读取/删除。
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

## 阅读与稳定输入（PM-06 / PM-07）

- 普通文件直接按当前磁盘读取，不建立永久快照。有效 ProjectFile.assetId 绑定经真实路径及资产状态核验后可复用；未变化的 Morpho 产物经 file/asset 两种身份 freeze/persist 均直接返回该资产。外部改写后普通文件读取当前字节，固定资产拒绝错误版本。
- 显式 freeze 从稳定句柄复制到 `.morpho/tmp`；冻结后原文件修改不改变本次内容。调用者在完成/取消后 release；正常关闭项目或退出清理已知冻结。崩溃遗留文件不自动清扫，重连也不复用旧冻结身份。
- persist 将选定稳定输入发布为 `.morpho/snapshots/<assetId>/<原名>`；同内容且仍有效的 snapshot 复用。已丢失的旧字节报错，不伪造恢复。
- 针对固定资产进行复制时，stableCopy 计算的实际 SHA-256 必须匹配预期资产版本，freeze 和 persist 都验证，不另行重复哈希。
- 固定资产读取使用大小、mtime/ctime 检测；状态异常或旧 Schema 无状态时针对性流式核验 SHA-256，匹配后进程内复用核验状态；不在每次普通读取全量哈希。
- 图片 metadata 给出有效方向下宽高；实际像素通过受限协议/后端 resolve 读取。read 不把文字描述当图像，不做模型编码。
- PDF 原页文本与栅格化用 pdfjs-dist 6.5.438；`parts.position` 为真实页码，`noText:true` 明确无文字层。按范围返回原文，总文本预算 64,000 字符，返回 truncated；超出页数报错。PDF 解析、加密错误保留实际原因。扫描页用 @napi-rs/canvas 1.2.1 实际栅格化，1.5 倍页面尺寸，缓存可重建，无 OCR。
- Markdown 严格 UTF-8 校验，以空行分段，标题保留为原文段落；position 是实际段落编号，没有 PDF 页码。范围/截断规则同上。
- sharp 0.35.6 按需生成最长边 512 的方向校正 PNG 缩略图，支持 JPEG/PNG/WebP/TIFF/GIF/AVIF。关闭文件句柄缓存，使 Windows 外部编辑可用；没有第二套图像 fallback。

## 协议和执行边界

- 既定 `morpho-asset://original/<projectId>/<assetId>`、`thumb/<projectId>/<assetId>` 按 DB 与当前打开状态授权。
- 普通可变文件使用 `file-original/file-thumb/file-page/<projectId>/<fileId>`；临时冻结使用 `frozen-original/frozen-thumb/frozen-page/<projectId>/<frozenId>`，page 末尾附真实页号。它们都只接受已登记 ID，无任意路径参数。PDF 资产使用 `page/<projectId>/<assetId>/<页号>`，后端也可直接 resolve asset/page。
- 协议只挂载工作台 session，Main 核对当前可信工作台仍有效，再交后端解析；关闭、断连后新请求拒绝。原件由 net.fetch 流式输出，不经 Base64 IPC。响应 no-store，避免浏览器缓存掩盖固定版本已变化。
- 缩略图和页图缓存绑定资产哈希或普通文件路径与真实状态；命中与写入均通过 `cacheDirectory/cachePath` 核对 `.morpho/cache` realpath 与普通文件身份，拒绝经符号链接或目录 junction 指向数据库、sidecar、入口、临时冻结或非缓存目录。临时生成后原子发布，检查生成期间源未变化；并发生成不会暴露半个缓存文件，删除缓存可重建。
- `scan` 记录开始时的发布代次，目录遍历结束后不将遍历期间新发布的文件误标 `missing` 或覆写其较新索引状态；Renderer 并发刷新以序号保护防止旧扫描覆盖新结果。
- 资料请求不进入 ProjectService 的串行链，PDF 专用 worker 不占 SQLite 事务；Main 资料请求上限 300 秒，PDF worker 240 秒。超时不自动重放写入，调用者应查询实际状态。普通小请求维持原有 5 秒超时。
- 当前真实 UI 仅为临时资料操作入口：打开/回焦扫描、显式刷新、导入、按范围读取、原图/缩略图/PDF 页、冻结和固化。完整资源面板、画布、正式阅读器、Agent、ImageService 仍归后续任务。

## PM-12 文件发现、操作与项目回收站

- **目录树、监听与并发补扫保护**：`scan` 发现真实项目文件树（含空目录）并排除 `.morpho`、项目入口、内部路径别名及嵌套已知项目；子目录权限/临时不可读时保留既有记录并返回警告。每个打开项目最多注册 1 个递归 `fs.watch` 作为 dirty 提示，经节流合并补扫且仅在实际变化时通知 `AssetEvent`；`fs.watch` 不可用时诚实标 `watchActive=false` 并保留回焦/手动刷新。后端按打开项目实例维护 `scanSeq`/`latestCommittedScanSeq` 与路径级 `mutationSeq`，保证慢速旧扫描、关闭后迟到扫描绝不覆写较新扫描、发布、改名、移动或回收状态。
- **真实文件操作、采用新版与重新关联**：`createFolder`、`renameEntry`（支持 Windows 大小写改名）、`moveEntries` 均核对受控 `fileId`/项目相对目录、冲突不覆盖、保留 `fileId` 与字节核验一致的稳定 `assetId`（通过 Schema 9 `asset_state.current_path` 解析，保持 `assets` 表不可变），DB 失败时在原位未被占用前提下安全移回。`fileBindings` 与 `adoptVersion` 按选定绑定对象追加不可变修订（`purpose='adopted_version'`，不冒充原生成事实或 `editText` 链），外部覆盖且无快照时诚实标明旧版不可读。`relinkFile` / 宿主专属 `relinkExternal` 核对类型兼容性；仅相同 `sha256` 字节恢复原固定资产可读位置，不同字节按新可变源修订处理，不重复造同路径 `fileId`。
- **项目回收站与引用保护**：`src/backend/assets/trash.ts` 负责对象软删、项目内文件/目录移入 `.morpho/trash/<trashId>/`、冲突不覆盖还原与显式永久清理（`trashEntries` / `listTrash` / `restoreTrash` / `purgeTrash`）。删除/清理边界统一核对活动对象、固定/隐藏摆放、HTML 交付附件、进程内撤销/重做栈、运行中/待确认 Agent Run、未决 ImageOperation 与抢救数据；被保护条目在清空时保留并说明原因。永久删除仅按安全逐层遍历清除 `.morpho/trash/<trashId>` 内字节，保留最小 `assets`/`objects`/`revisions`/`project_files` 存根避免级联擦除。受限协议新增 `morpho-asset://trash-thumb/<projectId>/<trashId>` 仅提供回收站只读缩略图，普通 `file-*` 与 `asset` 协议均拒绝回收站及已清理条目。
- **宿主窄 IPC**：`fileShellAction`（安全扩展名打开文件/显示所在目录/复制路径）与 `relinkExternalFile`（系统文件选择器导入并关联）由 Main 执行；Renderer 无法直接调用 `import`/`resolve`/`relinkExternal`/`resolveEntry`/`resolveTrashThumb`。

发布登记失败会记录到 ProjectService 现有进程内 saveError/failures，独立成功操作不清除；rescue 的 report.json.saveFailures 保留全部失败说明和未引用已发布路径，文件仍在原项目。真实 UI 逐项保留本次打开期间各批导入成败，刷新不清除；保存失败复用已有持续告警及抢救导出入口。超时/断连显示结果未确认，不自动重放导入。
