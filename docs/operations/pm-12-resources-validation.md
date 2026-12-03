# PM-12 资源、文件变更、隐藏与回收站验收

基于共同基线 [`642ece8358a2a4805b2f55481be34766e195d99f`](https://github.com/Whatnamed/Morpho/commit/642ece8358a2a4805b2f55481be34766e195d99f)（PM-11 accepted）在独立分支 `gemini/pm-12-resources` 实施。项目保存使用真实 SQLite 与 NTFS 文件系统，桌面验收使用隔离 Windows Electron profile、本地资料及回环模型/图像服务。真实 Provider 付费调用为 0。

## 验收组与可重跑证据

| 验收组 | 可重跑证据 |
| --- | --- |
| P12-01 迁移与数据模型 | `src/backend/assets/pm12.test.ts`（P12-01）使用填充的 Schema 8 数据库（含活动/隐藏/固定摆放、分区/叠卡、文件绑定、图像回执、会话、记忆与封面）验证 8→9 增量迁移保真与 `PRAGMA integrity_check` / `foreign_key_check`；验证项目回收站条目及还原快照跨关闭重开持久化。 |
| P12-02 扫描与收敛 | `src/backend/assets/pm12.test.ts`（P12-02）验证空目录树、外部新增不自动上画布、修改/缺失/再出现及 30 文件批量变更收敛；使用受控异步乱序钩子证明较早启动的扫描晚完成时在 DB 提交层被拒绝，不覆盖较新扫描、发布及改名结果；验证关闭重开隔离、`fs.watch` dirty 提示、保留名/嵌套项目（含 `.morpho/` 子目录）与目录 symlink 排除、不可读子目录不批量误标 `missing`。 |
| P12-03 文件操作与版本 | `src/backend/assets/pm12.test.ts`（P12-03）验证新建文件夹、文件/目录改名（含 Windows 仅大小写改名）、移动、重名冲突拒覆盖与 DB 失败安全移回；验证外部修改后 `inspectAdopt` / `adoptVersion` 追加不可变修订（OCC、区分多绑定对象、固定历史与独立副本不受静默改写、无快照时诚实标明旧版不可用）；验证 `relinkFile` 项目内与外部导入路径区分同字节（恢复原 Asset 位置）与不同字节（新可变源/新版本）且不产生重复活动 `fileId`、保留 HTML 隔离边界。 |
| P12-04 回收站与引用保护 | `src/backend/assets/pm12.test.ts`（P12-04）验证项目内文件/目录移入 `.morpho/trash/<trashId>/`、排除普通扫描与普通 ID 读取、还原冲突提示与新路径恢复、关闭重开后持久化；验证内容对象软删维护叠卡/分区关系并在容器移除后诚实提示；验证活动对象/固定摆放/HTML 附件、可执行 Undo/Redo、冻结输入/运行中 Agent、pending/approved `ImageOperation` 及 `imageRescue` 的引用保护与部分清空；验证物理删除失败持久化 `purge_failed` 及重启核对，确认项目外文件、内部 DB/别名与其他项目不可删除。 |
| P12-05 资源与画布 UI | `tests/pm12-resources.spec.ts` 在真实 built 与 packaged Windows Electron 宿主中端到端验证：默认「内容」页筛选（搜索/类型/来源/画布状态/清除筛选）、排序、网格/列表、独立详情与改名（`editText`）、独立复制、定位返回；「文件」页真实目录树与空文件夹、新建文件夹/改名/移动、直接文件问 AI（不自动上画布）、整文件夹批量放画布（跳过 HTML、≥3 图收叠入口）与 HTML5 拖放；资源面板焦点隔离（`Delete` 不误删画布）；「隐藏」页筛选与批量/单项原位恢复；外部改写「采用新版」、缺失「重新关联」；文件与非文件移入项目回收站、冲突恢复、重启持久化、永久删除与清空；保留阅读器与 HTML 隔离预览回归。 |
| P12-06 Agent 与下游回归 | `src/backend/assets/pm12.test.ts`（P12-06）以真实 `AgentRuntime` 与回环模型验证 `projectFacts` / `list_workspace` 真实计数与分页排除回收站与已永久清理项、仅隐藏过滤默认发现、回收文件拒普通读取而显式历史冻结/固定读取仍保持原语义；全套既有 PM-01～PM-11 Vitest（140 项）与 Electron E2E（19 项）回归验证无退化。 |

## Schema 9 与关键安全边界

- **Schema 9 增量加表**：在 `src/backend/storage/database.ts` 新增 `asset_state`（不可变资产有效路径与 `purged_at` 存根）、`project_file_meta`（`ctime` / `adopted_asset_id` / `trashed_at` / `purged_at`，不改 `project_files` 原有 8 列结构）、`trash_items`（回收站持久条目与还原快照）及 `object_meta`（真实来源 `origin`、创建/更新时间与 `purged_at` 存根）。原有不可变 `assets` / `revisions` 触发器保持不变。
- **扫描一致性**：`AssetService` 按打开项目实例维护 `scanEpoch` / `committedScanEpoch` 与每路径 `mutationSeq`，在 DB 提交层拒绝过时扫描结果并避免泄漏过时目录/指纹缓存。
- **宿主 IPC 边界**：新增 `fileAction`、`relinkExternalFile`、`onAssetChange` 三个窄接口并纳入 `tests/desktop.spec.ts` 严格白名单；`resolveHostPath` 与外部 `relinkFile` 仅限可信 Main 调用，打开原文件遵循安全扩展名白名单（拒绝直接外部执行 HTML 或脚本），物理清理仅允许在 `.morpho/trash/` 内对非符号链接目标递归执行。

## 本地与 Windows Quality CI 验证

- **本地 Windows 验证**（工作树 `D:\Morpho-Worktrees\pm-12-gemini`，因双实现并行隔离要求，真实 Electron 桌面全量测试交由本分支 Windows CI 执行）：
  - `npm run lint`：通过
  - `npm run typecheck`：通过
  - `npm test -- --maxWorkers=2`：15/15 测试文件、145/145 用例通过（含 `src/backend/assets/pm12.test.ts` 5 项）
  - `npm run build`：通过
- **Windows Quality CI 完整宿主验收**：
  - 最终实现提交 [`3f93afd7d55cbf3da813cb3b520c1adaecc7ba8f`](https://github.com/Whatnamed/Morpho/commit/3f93afd7d55cbf3da813cb3b520c1adaecc7ba8f) 的 [Windows Quality CI Run 47117130553](https://github.com/Whatnamed/Morpho/actions/runs/47117130553) 首次运行即全部通过（总耗时 8m20s）：
    - `npm ci`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm run package`、`upload-artifact`：全部通过
    - `npm test`：15/15 测试文件、145/145 用例通过（`pm12.test.ts` 5 项 6.04s）
    - `npm run test:e2e:dev`：1/1 通过（15.2s）
    - `npm run test:e2e`（built）：20/20 通过（2.4m；`tests/pm12-resources.spec.ts` 7.5s）
    - `npm run test:e2e:package`（packaged）：20/20 通过（2.1m；`tests/pm12-resources.spec.ts` 5.9s）
  - 迭代排障与返工记录：
    - 补齐 `tests/desktop.spec.ts` 中严格 `window.morpho` 白名单（`fileAction`/`relinkExternalFile`/`onAssetChange`）。
    - 修正 `workbench.tsx` 中 `ProjectFile.type` 扩展名判断（`png`/`jpg` 等而非字面 `'image'`）。
    - 为 `AssetService.startWatch` 调用 `watcher.unref()` 并在 `host.ts` 关闭项目前先 `stopWatch`，消除关闭竞态。
    - 修正标签右键菜单在短时 `busy` 态被静默吞掉的竞态（`main.tsx` + `project-dialog.tsx` `disabled={busy}`）。
    - 定位并根治 `CanvasView.tsx` 编辑后两阶段渲染导致的焦点竞态：原先在 `Run 47112765583 #2`（`6a0d0e3`）通过后，于文档提交 `Run 47115074040` 再次复现 `workbench.spec.ts:553`，确认因 `TopicNode` 编辑器卸载在 `nodes` 更新后的下一轮提交；改为在 `useLayoutEffect` 跟踪 `nodes.some(n => n.data.editing)` 后，`3f93afd` 在 `Run 47117130553` 一次全绿。
    - 另记录 `Run 47112765583 #1` 曾于未改动用例 `src/backend/projects/service.test.ts:555` 偶发 5000ms I/O 超时，同 SHA 第 2 次通过。
  - 收尾仅更新验收文档（`program-map.md` 与本文），无代码变更，沿用最终实现提交 `3f93afd` 的完整验证结果。

## 当前范围与已知限制

- 本次沿用真实工程内临时 UI，不定义正式视觉规范。
- 明确不在 PM-12 范围：完整阅读器/Office 解析与摘录（PM-13）、全项目 `Intl.Segmenter + FTS5` 检索与 `Ctrl+K`（PM-14）、完整图像编辑器与同步看图（PM-18/20）、探索批次（PM-19）、正式导出与 ZIP 备份恢复（PM-21/22）；相关未实现动作未伪造可用按钮。
- 回收站文件采用受控文本元数据与路径状态展示，未对 `.morpho/trash/` 开放普通 `morpho-asset://` 协议访问以守住隔离边界。
- PM-10 的 Windows 当前账户 `.morpho` 文件关联与资源管理器双击仍保留为负责人人工验收项，见 [PM-10 验收记录](pm-10-desktop-projects-validation.md#windows-文件关联人工验收)。
