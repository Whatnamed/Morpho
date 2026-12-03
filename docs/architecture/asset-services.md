# 资产与真实资料服务

PM-03 已通过网页端最终复审（accepted，[`46761bd`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e) / [CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313)）；PM-04 画布接入、外部拖放/剪贴板与扫描/缓存一致性加固也已 accepted，固定基线 [`3604bc2a3bfaf0a575818d2c5be168caadfe99f6`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) / [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315)。项目与领域命令见 [项目服务](project-services.md)，验收证据见 [M0 阶段验收记录](../operations/m0-validation.md#pm-04-工作台与主画布验证)。

## 所有权和存储

- `AssetService(ProjectService)` 位于 `src/backend/assets/service.ts`（文件操作、版本采用与回收站实现于 `src/backend/assets/lifecycle.ts`），业务无 Electron 依赖，PDF 使用 Node worker_threads；Main 只负责系统选择、受控文件/目录宿主动作与流式协议响应。
- 生产 Schema 2 通过顺序迁移从 accepted PM-02 Schema 1 增加 `project_files` 和 `asset_metadata`。PM-12 通过 8→9 加表迁移增加 `asset_state`（不可变资产的当前有效路径 `current_path` 与永久清理存根 `purged_at`）、`project_file_meta`（`ctime`、`adopted_asset_id`、`trashed_at`、`purged_at`，不改变 `project_files` 原有 8 列结构）与 `trash_items`（项目回收站持久清单与恢复快照）；不改原对象、修订、引用或不可变资产触发器。
- ProjectFile：稳定 `id`、POSIX `path`、`name/type/bytes/mtime/status/assetId`。目录扫描同时返回真实项目相对目录清单 `directories`（含空目录）与 `warnings`，不创建内容对象、修订或摆放。按路径保留身份、缺失记录和已有绑定；资源查询用 `scan`，失败返回错误，不以空目录冒充成功。
- 普通目录扫描与每次按 ID 读取均排除实际数据库/sidecar、入口、`.morpho` 内部目录（含 `.morpho/trash`）、Windows 保留名以及项目路径内其他已知项目根目录（含任何子目录内含 `.morpho/` 的嵌套项目）；旧索引中的受保护、已回收或已永久清理 ID 也拒读。某子目录暂时不可读时记录 `warnings` 并跳过该子树，不将其下未确认文件批量改标 `missing`。
- 普通目录扫描排除入口和内部文件；路径输入和 realpath 都核对项目边界。越界 symlink/junction 拒绝；不跟随目录链接递归，以免目录循环。合法根目录大小写别名仍由 ProjectService 处理。
- 打开项目后由后端按项目启动单实例递归 `fs.watch`（`watcher.unref()`），忽略 `.morpho` 内部事件，仅作为防抖 dirty 提示触发有界重扫，不直接将 rename 事件解释为删除或改名；关闭项目、断连或 shutdown 释放 watcher。watch 不可用时通过 `watch-status` 告知 UI 保留回焦与手动刷新。

## 正式调用入口

`src/shared/assets.ts` 定义 Zod 合同与 TS 类型。`request(AssetRequest)` 返回 `{ok:true,value}` 或 `{ok:false,error:string,saveFailed?,publishedPath?}`；错误内容保留实际解析、缺失、变化、关闭及 I/O 原因。

`Source={kind:'file'|'asset'|'frozen',id:UUID}`；ID 始终在当前 projectId 下解析，不接受 Renderer 自由路径。

| 请求 | 输入与返回 |
| --- | --- |
| scan | projectId；返回 files、directories、warnings、watching/watchError，补扫当前磁盘状态 |
| import | projectId、Main 选择授权的 path；返回 asset、metadata 和普通文件 file；Renderer 直接请求 import 被拒绝 |
| read | projectId、source、start、count；范围从 1 开始，count 1–20，返回 metadata、parts、total/start/end/truncated |
| freeze | projectId、source；返回本次稳定 source；Morpho 不变产物直接复用资产 |
| release | projectId、source；释放临时冻结，原件和永久资产不受影响 |
| persist | projectId、source、reason；返回不可变 asset；reason 为 paid-input / derived-source / history / attachment / adopt-version |
| resolve | projectId、source、variant(original/thumb/page)、page；仅可信 Main 或后端调用，返回实际受控 path，Renderer 直接调用被拒绝 |
| resolveHostPath | projectId、kind(`file`/`directory`)、fileId/dirPath；仅可信 Main 调用，核对项目边界后返回真实绝对路径供打开/显示目录/复制路径 |
| createFolder | projectId、parentDir、name；校验段名/保留名/冲突并建空目录 |
| renameEntry / moveEntries | projectId、受控 fileId/dirPath 与目标目录/新名；含 Windows 仅大小写改名，同步更新 `project_files` 与同字节资产 `asset_state.current_path`，DB 提交失败尝试安全移回且绝不覆盖新文件 |
| inspectAdopt / adoptVersion | projectId、fileId 与目标对象 OCC 列表；预览可读性与旧版可用性，确认后为所选对象追加不可变修订并保持固定历史/其他独立副本不变 |
| relinkFile | projectId、fileId、项目内 targetFileId 或可信 Main 选择的 externalPath（外部经发布管线导入）；同 SHA-256 恢复原不可变 Asset 可读路径，不同字节按新可变源/新版本处理，避免重复活动 fileId |
| listTrash / trashFiles / trashObjects / restoreTrash / purgeTrash | 项目回收站查询、文件移入 `.morpho/trash/<trashId>/`、内容对象软删、带冲突检测与目标路径选择的还原，以及重新校验引用保护后的显式永久删除/部分清空 |

Renderer 通过 `window.morpho.asset`、`window.morpho.onAssetChange`、`window.morpho.fileAction`、`window.morpho.relinkExternalFile`、`window.morpho.importFiles(projectId)` 访问资料与文件能力；`import`、`resolve`、`resolveHostPath` 及带 `externalPath` 的 `relinkFile` 仅限可信 Main 调用，Renderer 直接传任意外部路径被拒绝。`fileAction` 仅支持已登记 fileId 或受控相对目录的打开原文件（按安全扩展名白名单，拒绝直接外部执行 HTML/可执行文件）、在资源管理器中显示所在目录与复制路径。PM-04 接入外部拖放与智能粘贴：Preload 仅对浏览器可信 `drop` 事件中的真实 OS `File` 通过 `webUtils.getPathForFile` 提取路径并交给 Main `importDroppedFiles`（拒绝 Renderer 字符串路径或伪造 `File`，仅允许支持的资料扩展名）；`pasteClipboard(projectId)` 由 Main 仅在用户显式 `Ctrl+V` 时读取系统剪贴板（图片字节在 Main 落盘临时文件后复用同一发布服务，零 Base64 IPC，不监控剪贴板）。普通未导入的 `ProjectFile` 上画布时通过 `revision_files` 绑定原文件，不强制永久复制。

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
- `scan` 在每个打开项目实例（`WeakMap<OpenProject, ProjectScanState>`）上维护 `scanEpoch`、`committedScanEpoch` 与每路径 `mutationSeq`：目录遍历完成后若当前打开实例已关闭、或已有更新的扫描已提交（`epoch < committedScanEpoch`），DB 提交层直接放弃过时写入并返回已提交事实；单条路径在遍历期间被发布/改名/移动/采用/重关联/回收/还原改写时也不被旧 walk 覆写或误标 `missing`。
- 项目回收站使用 `.morpho/trash/<trashId>/` 隔离存放被移入回收站的项目内文件与目录，移入前与永久清理前均执行实际引用保护检查：核对活动内容对象、活动/隐藏/固定摆放、HTML 交付物入口与附件、当前可执行 Undo/Redo 栈引用、运行中 Agent Run 与冻结输入，以及 pending/approved `ImageOperation`、未决 attempt 和 `imageRescue` 抢救记录。永久删除与清空逐项校验保护，被保护项保留并说明原因与下一步；物理删除校验目标位于 `.morpho/trash` 内且非符号链接，不使用任意 `rm -rf`，失败时在 `trash_items` 持久化 `purge_failed` 与真实错误供重启核对；清理完成后写入 `asset_state.purged_at` / `project_file_meta.purged_at` / `object_meta.purged_at` 存根，不级联删除会话、记忆或生成账本。
- 资料请求不进入 ProjectService 的串行链，PDF 专用 worker 不占 SQLite 事务；Main 资料请求上限 300 秒，PDF worker 240 秒。超时不自动重放写入，调用者应查询实际状态。普通小请求维持原有 5 秒超时。
- 当前工作台资源面板已接入内容/文件/隐藏/回收站入口与基础文件/版本/回收操作（临时 UI）；完整阅读器与 Office 解析归 PM-13，全项目 FTS5 检索归 PM-14，导出/备份归 PM-21/22。

发布登记失败会记录到 ProjectService 现有进程内 saveError/failures，独立成功操作不清除；rescue 的 report.json.saveFailures 保留全部失败说明和未引用已发布路径，文件仍在原项目。真实 UI 逐项保留本次打开期间各批导入成败，刷新不清除；保存失败复用已有持续告警及抢救导出入口。超时/断连显示结果未确认，不自动重放导入。
