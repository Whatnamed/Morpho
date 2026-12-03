# PM-12 资源、文件变更、隐藏与回收站验收

项目保存与文件操作均基于真实 SQLite（Schema 9）与本地文件系统。桌面端验收使用隔离的 Windows Electron profile、本地隔离测试目录与回环模型/图像服务。真实 Provider 付费调用为 0。

| 验收组 | 实际验证证据 |
| --- | --- |
| P12-01 迁移与数据模型 | `src/backend/assets/pm12.test.ts` 构造真实含数据 Schema 8 数据库（含对象、修订、资产、文件索引、隐藏与固定摆放、分组、会话、记忆与图像账本），打开迁移至 Schema 9 并通过 `PRAGMA quick_check` 与 `PRAGMA foreign_key_check`，全部 ID、修订、引用、隐藏/分组及账本保真。回收站对象跨关闭/重开持久化并原样还原。`service.test.ts`、`runtime.test.ts`、`pm07.test.ts`、`images/service.test.ts`、`projects/service.test.ts` 保留 Schema 1–6→9 全链路迁移验证。 |
| P12-02 扫描与收敛 | `src/backend/assets/pm12.test.ts` 验证外部新增文件不自动建对象或铺画布、发现空目录、排除 `.morpho`/入口/内部路径别名及嵌套已知项目；受控异步顺序验证慢速旧扫描晚于新扫描结束时不覆写 DB 且不向 UI 返回旧观测，关闭重开后旧扫描不迟到写库；真实 `fs.watch` 合并批量外部变化并收敛通知；`src/backend/assets/service.test.ts` 保留并发发布、内部路径重定向及 Windows junction 拒绝回归。 |
| P12-03 文件操作与版本 | `src/backend/assets/pm12.test.ts` 与 `tests/pm12-resources.spec.ts` 验证新建文件夹、冲突不覆盖、Windows 大小写改名、文件/目录移动后 `fileId` 与字节核验一致的稳定 `assetId` 连续（通过 `asset_state.current_path` 解析，保持 `assets` 表不可变）；真实 DB 写入失败触发安全移回原位并保留 `saveFailed` 反馈；外部修改后 `fileBindings` 诚实标明无旧版快照，`adoptVersion` 仅对选定对象追加 `adopted_version` 修订（不冒充 `previous_revision` / 原生成事实，未采用对象保持旧版且文件状态不误标全部采用）；`relinkFile` 校验类型不匹配，区分同字节恢复固定资产与异字节新可变源，不重复生成同路径 `fileId`。 |
| P12-04 回收站与引用 | `src/backend/assets/pm12.test.ts` 与 `tests/pm12-resources.spec.ts` 验证项目内文件/目录移入 `.morpho/trash/<trashId>/`、不触碰项目外原文件、拒绝 `.morpho` 与外部 junction、普通扫描与 `file-original` 协议拒绝回收站条目、`trash-thumb` 仅提供受限只读缩略图、还原路径冲突不覆盖并给出建议路径；对象软删维护容器与摆放并保留共享文件，关闭重开可还原；引用保护拦截活动对象、固定/隐藏摆放、撤销/重做栈、运行中 Agent 与未决图像任务；清空回收站时仅清理无保护项并保留受保护项及具体原因，永久清理后保留最小 `project_files`/`assets`/`objects`/`revisions` 存根且外键完整。 |
| P12-05 资源与画布 | `tests/pm12-resources.spec.ts` 在真实构建态/打包态 Windows Electron 验收：资源面板默认「内容」页与底部「回收站 / 打开项目目录」入口；局部搜索、类型/来源/画布状态筛选与清除筛选、名称/时间排序、网格/列表切换、内联改名（`editText`）、独立详情不串画布焦点；「文件」真实目录树（含空目录）、新建目录、重命名、移动、整文件夹放上画布（跳过空目录与不支持格式）、外部更新采用新版、缺失重新关联、未上画布文件直接「问 AI」（不建摆放）；「隐藏」多选批量原位恢复；真实文件与内容对象回收站还原、冲突改名还原与显式确认永久删除/清空全流程。 |
| P12-06 Agent/下游 | `src/backend/assets/pm12.test.ts` 验证 `projectFacts` 与 `list_workspace`（含 `includeHidden`）正确排除回收站/已清理对象、摆放及文件并保持真实计数与分页一致；普通 `read_object`/`read_material` 拒绝回收站项；未上画布文件显式带入 AI 时经 `freezeInputs` 冻结为独立快照且不创建画布摆放，外部后续修改不影响已冻结历史读取。既有 PM-07/08/10/11 套件零回归，零真实付费调用。 |

## Schema 与实现要点

- **Schema 9**：从 Schema 8 增量迁移，新增 `project_file_meta`（保存 `ctime` 且保持 `project_files` 既有列兼容）、`asset_state`（维护已验证移动路径 `current_path` 及 `trashed_at`/`purged_at` 存根状态，保持 `assets` 表不可变）、`trash_items`（持久化文件/目录/对象回收站条目、还原状态与清理失败状态），为 `objects` 增加 `trashed_at`/`purged_at`/`created_at`/`updated_at`/`source_origin` 并更新 `discoverable_objects` 视图。
- **并发与安全边界**：按打开项目实例维护 `scanSeq`/`latestCommittedScanSeq` 与路径级 `mutationSeq`；每项目最多 1 个递归 `fs.watch` 作为 dirty 提示；永久清理使用逐层 `lstat`/realpath 边界检查删除 `.morpho/trash/<trashId>`，禁止任意 `rm -rf`；系统打开文件/目录/复制路径与外部文件重关联由 Main 窄 IPC 授权执行。

## 本地与 CI 复跑记录

- **最终实现提交**：`c4a0ced92e785690ba4227b15c2af4b717218fdc`（分支 `gemini/pm-12-resources-high`，基线 `642ece8358a2a4805b2f55481be34766e195d99f`）。
- **Windows Quality CI（全绿）**：[CI Run 47176683854](https://github.com/Whatnamed/Morpho/actions/runs/47176683854)（6m57s）—— `npm ci`、`lint`、`typecheck`、`Vitest` 15 个文件 145/145、`test:e2e:dev` 1/1、`build`、`test:e2e`（built Electron）20/20、`package`、`test:e2e:package`（packaged Electron）20/20 与产物上传全数通过。
- **本地 Windows 验证**：`lint`、`typecheck`、`npm test -- --maxWorkers=2`（15/15 文件、145/145 用例）、`build`、`package`、构建态与打包态 `tests/pm12-resources.spec.ts` / `tests/workbench.spec.ts` / `tests/materials.spec.ts` / `tests/workspace-canvas.spec.ts` / `tests/desktop-projects.spec.ts` / `tests/pm07-context-memory-skills.spec.ts` 均通过；真实付费 Provider 调用为 0。
- **CI 迭代与修复记录**：
  - [Run 47164613132](https://github.com/Whatnamed/Morpho/actions/runs/47164613132)（`12f3cf7`）：`test:e2e:dev` 中 `tests/desktop.spec.ts` 的 `window.morpho` 严格白名单未包含新增窄桥接 `fileShellAction`/`onAssetChange`/`relinkExternalFile`，已在 `5c593fb` 更新白名单。
  - [Run 47165596539](https://github.com/Whatnamed/Morpho/actions/runs/47165596539)（`5c593fb`）、[Run 47170743264](https://github.com/Whatnamed/Morpho/actions/runs/47170743264)（`2834f6c`）与 [Run 47174625302](https://github.com/Whatnamed/Morpho/actions/runs/47174625302)（`6b3b475`）：在慢速 Windows CI runner 下连续暴露既有的 `CanvasView`/`TopicNode` 焦点与键盘竞态（`Escape` 被 `busy` 吞掉；React Flow 经 Zustand 子 effect 卸载 `.m-topic-editor` 晚于父组件 effect 导致焦点停留在 `body` 使紧随保存后的 `Ctrl+Z` 丢失）。已在 `2834f6c`、`6b3b475`、`c4a0ced` 修复并通过全绿 CI；另记录 `47170743264` 打包态 `pm07-context-memory-skills.spec.ts` 与 `47174625302` 构建态 `desktop-projects.spec.ts` 各出现 1 次 Windows CI 瞬态窗口/菜单竞态超时，最终 CI 均一次全绿通过。
- 收尾提交仅更新本验收记录，沿用上述已验证实现 SHA 与全绿 CI 结果。
- 保留事项：PM-10 Windows 当前账户 `.morpho` 默认应用注册与资源管理器双击仍由负责人人工验收；本轮未实现 PM-13 完整阅读器、PM-14 FTS5 全项目搜索、PM-21/22 完整导出备份等后续模块。
