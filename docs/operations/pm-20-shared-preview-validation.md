# PM-20 共享预览与同步看图验证

2026-12-10 · **accepted**。网页端最终复审接受 [`9ad9349`](https://github.com/Whatnamed/Morpho/commit/9ad93499728eccfbdf26ae24211b6560e6a60829)。最终有效 CI 为受测实现 [`65353a9`](https://github.com/Whatnamed/Morpho/commit/65353a967403cc174df90225d0a1f293ac6172a5) 的 [Windows Quality 48582107913](https://github.com/Whatnamed/Morpho/actions/runs/48582107913)。基线为 PM-19 accepted 的 `c0ca8796fd852cf602c35d5da764f7aa99047d67`。真实付费 Provider 请求为 **0**。探索集成与模型路径全部使用隔离回环 fixture。

| 验收组 | 实现与验证入口 |
| --- | --- |
| P20-01 媒体身份与单图 | `tests/shared-preview.spec.ts`、`tests/resources.spec.ts`、`tests/materials.spec.ts`、`tests/model-access.spec.ts` 与 `tests/image-desktop.ts` 验证普通当前文件（外部更新后 500→620）、固定历史修订（1600×900）、PM-18 实际编辑修订（900×1600 / 44×72）与图像任务结果明确传入的生成 attempt `assetId`（96×64，不静默切向后期编辑 head）均在唯一共享 `ImageViewer` 中显示真实像素；资源内容/文件、探索、主画布、图像任务与会话附件/来源统一汇入同一查看器；缺失文件显示真实原因并可 `Esc` 退出；普通文件按需临时冻结并在退出/移出后清理 `.morpho/tmp/`，不新增对象/资产，零模型请求；主画布 `Space` 单按与 `Space+拖拽` 平移实际区分，双击仍进 PM-18 编辑器。 |
| P20-02 坐标 | `src/renderer/src/image-viewer-coords.test.ts`（5 项纯函数测试）验证 1600×900 vs 800×450 相同画幅不同分辨率及不同画幅/pane 尺寸的归一化中心同步、指针缩放锚点稳定、resize、有限边界、Alt 单图偏移与恢复同步，以及「适应画面」与「重置对齐」职责独立。`tests/shared-preview.spec.ts` 在真实 Electron 中操作 4 张不同尺寸/比例图（1600×900、800×450、600×900、620×620），断言真实渲染宽高比、相对缩放比例、滚轮缩放中心一致、拖拽同步平移、Alt 偏移及独立重置（含比较移出退至单图后仍可独立清除临时偏移）。 |
| P20-03 选择和回退 | `tests/shared-preview.spec.ts` 与 `tests/image-desktop.ts` 验证主画布（含 Windows `Shift+单击` 多选）、资源内容/文件与探索各自多选进入比较；混选（图片+文档/文件夹）禁用比较且不静默过滤，>4 张纯图片提示缩小选择而不截前四项；4→3→2→1 移出重排零领域写入；查看期间隔离 `Delete`、`Ctrl+Z`、`Ctrl+K`、`Ctrl+L`、`Ctrl+,` 不改背景工作现场，`Esc` 关闭后立即恢复原视口、选区、焦点、资源筛选/复选框、探索盘现场与上述快捷键；PM-18 编辑器、阅读器与 HTML 隔离预览无回归。 |
| P20-04 标记 | `src/backend/projects/service.test.ts` 与 `tests/shared-preview.spec.ts` 验证 `DesignAttributes.starred` 与 `benchmark` 独立通过 `WorkspaceAction.attributes` 与 OCC 写入 SQLite 并投影至 `WorkspaceContentSummary`；普通与固定摆放共享同一对象标记且不改变固定修订像素；主画布浮条 `基准`、右键/详情与资源/探索徽标同步，支持 `Ctrl+Z` / `Ctrl+Shift+Z` 撤销重做及关闭重开持久恢复；未导入普通文件与只读历史不显示可写标记也不创建对象。 |
| P20-05 探索集成 | `tests/image-desktop.ts` 验证探索原位盘单图预览与 3 图对比保持 `data-mode="inline"` 且不触发自然全留，查看器内星标/基准、移出比较与 `Esc` 均不自动放置候选；查看器内明确「放上画布」仅放置所选真实候选、保留原 `objectId` 并更新为「已在画布 · 定位」、收起批次且不增加 POST，退出后不强行重开已收起盘；PM-19 延迟离开、历史重开及晚到槽位回归保持通过。 |
| P20-06 Windows 宿主 | 本地与远端 Windows Quality 完整通过；`npm ci`、`lint`、`typecheck`、Vitest **197/197**（19 个文件）、Electron dev **1/1**、`build`、built E2E **31/31**、`package`、packaged E2E **31/31** 与 `git diff --check` 全绿。 |

## 候选 Windows Quality 验证

- 初次推送 [`204d0d2`](https://github.com/Whatnamed/Morpho/commit/204d0d2b1e371d6da818dd4697670e2964d79321) 的 [CI 48564810736](https://github.com/Whatnamed/Morpho/actions/runs/48564810736) 暴露出 `ImageViewer` 关闭时用 `requestAnimationFrame` 恢复焦点会与紧随其后的 `Ctrl+L` 产生竞态（`tests/model-access.spec.ts:320`）。
- 修复提交 [`1aee7c290327e9cdd968bc1cdb7273607786624a`](https://github.com/Whatnamed/Morpho/commit/1aee7c290327e9cdd968bc1cdb7273607786624a) 将关闭焦点恢复改为在 `underlay` 解除 `inert` 后的 `useLayoutEffect` 中同步执行，彻底消除该竞态。
- 主体复审前候选 [`1aee7c290327e9cdd968bc1cdb7273607786624a`](https://github.com/Whatnamed/Morpho/commit/1aee7c290327e9cdd968bc1cdb7273607786624a) 的 [Windows Quality 48567543665（尝试 3）](https://github.com/Whatnamed/Morpho/actions/runs/48567543665/attempts/3) 已通过全量验证。
- 主体复审通过后的三处定点修复提交 [`65353a967403cc174df90225d0a1f293ac6172a5`](https://github.com/Whatnamed/Morpho/commit/65353a967403cc174df90225d0a1f293ac6172a5) 完成：① `workbench.tsx` 搜索/问 AI 快捷键 Effect 补齐 `viewer` 依赖、`main.tsx` 全局设置快捷键检查活动模态（隔离 `Ctrl+K`、`Ctrl+L`、`Ctrl+,` 并在 `Esc` 后立即恢复）；② `image-viewer.tsx` 比较退至单图后若仍含 Alt 偏移保留「重置对齐」入口并与「适应画面」独立；③ `workbench.tsx` `locateResultObject` 预览优先尊重明确传入的生成 attempt `assetId` 不静默切到后期编辑 head；并补充 `tests/shared-preview.spec.ts` 与 `tests/image-desktop.ts` 定向回归。
- 网页端最终复审采用的有效 Windows CI 对应受测实现 [`65353a967403cc174df90225d0a1f293ac6172a5`](https://github.com/Whatnamed/Morpho/commit/65353a967403cc174df90225d0a1f293ac6172a5)，[Windows Quality 48582107913](https://github.com/Whatnamed/Morpho/actions/runs/48582107913) 一次完整通过：`npm ci`、lint、typecheck、Vitest **197/197**（19 个文件）、Electron dev **1/1**、build 和 package 成功、built E2E **31/31**、packaged E2E **31/31**。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48582107913/artifacts/16421574347)。本地亦完成定向验证（lint、typecheck、Vitest **197/197**、built 定向 E2E **10/10**、dev **1/1**），真实付费 Provider 请求 **0**。

## 真实限制与人工验收保留项

- 正式视觉风格与细节动效尚未定稿，当前采用工程内基础临时 UI。
- 真实大规模工业设计素材库下的多图看图手感、主观缩放阻尼与多代比对体验留待负责人人工验收。
- macOS 宿主兼容与触控板手势未在本轮 Windows 验证范围内。
