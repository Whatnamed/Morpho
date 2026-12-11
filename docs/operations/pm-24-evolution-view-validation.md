# PM-24 独立演进视图与记忆关联

实施提交 `62313c96b04e15efb585a84f5f7b15d35158b465`，基线为 `main` 的 `126a456f7716e9abe1c582a8331d9b886dfee82b`。初版受测候选为 `cd5ca195eec33464f367d6146ec6645781972302`。2026-12-11 网页端最终复审通过，状态为 **accepted**。获准收尾的分支 HEAD 为 `031f54bde74b619ba928e233e353ad624b7465b3`，最终受测实现为 `fe0a64adccdf18054778aee5c0038d4618ff6bef`。

## P24-01 · 图谱真实性与规模

SQLite fixture 验证多个独立起点、同对象旧修订作为分叉输入、多父关系、共享材质辅助来源、探索候选按真实放置时间收拢、隐藏和回收站必要来源、未知时间、异常环与确定性布局。聚合边保留成员间的原始修订对与用途。布局复用 React Flow，按真实边分层及按组件分隔，未引入布局依赖。

本机一次定向实测中，9 个修订与 13 条存储关系的 IPC 服务投影耗时 8.7 ms，布局 1.3 ms。扩展后的同一真实 SQLite Workspace 含 81 个修订、109 条存储关系，明细显示 79 个节点和 103 条关系，投影 8.1 ms，布局 3.8 ms。测试检查节点位置不重叠。这些耗时覆盖工程 fixture 的查询、合同与纯布局，实际复杂项目的渲染密度留待人工验证。

## P24-02 · 独立视图

实际 Electron 用例覆盖一级切换、自动缩放到明细、适应画面、锁定明细、跨视图返回、选区持久化及重开，并验证 900×600 窗口的工具栏仍可见。用同一 SQLite 摆放核对回到画布后原几何和当前修订一致。演进状态以独立 `view_settings` key 保存。

## P24-03 · 记忆、时间与本地回退

MemoryService fixture 核对 26 个版本、早于最近 20 条的正文、删除及撤销，并断言图上保留 `full`、`partial`、`omitted`、`empty` 的实际记录。Electron 查看旧记忆和时间淡影。回环文本模型核对浏览零自动调用、确认单次发送、相同输入缓存命中、无效 ID 保留本地标签及请求无图片与记忆正文。

## P24-04 · 历史媒体与 Agent

用 64×38 红色旧 JPEG 和 29×48 蓝色新 head 验证。Electron 使用共享预览、双图比较、旧文档阅读，实际 Agent 回环收到旧像素并创建指向旧修订的主题卡。后台用真实文件核对无摆放旧 JPEG 的独立保存、局部提取、快速生图、编辑生图及冻结问 AI 引用，并检查新版本未被回退、错误资产与丢失字节被拒绝。

## P24-05 · 工作台交互

Electron 操作旧图预览退出、定位当前摆放、Alt+← 恢复演进、打开原探索批次并返回、显式固定旧版本到主画布。查询实际 `promotedAt` 和摆放记录，确认浏览过程没有隐式留置候选。

## P24-06 · 重开与备份

Electron 关闭重开恢复明细与旧修订选区。PM-22 ZIP（含聊天）与独立复制（不含聊天）的往返 fixture 校验独立项目 ID、原修订边、固定 JPEG、演进状态、记忆版本及会话来源有无。PM-22 既有图像回归继续校验往返后任务为只读历史。

## 初版 Windows 质量门禁

- 同一 SHA 的两次 Windows Quality 均通过 `npm ci`、lint 和 typecheck，每次 Vitest 通过 209/210。首轮在 PM-15 Schema 11 会话事实迁移用例超时，同 SHA 复跑通过该用例，PM-18 Schema 12 图像计划迁移用例触及 5 秒上限。两次都停在 Vitest，后续 Electron 步骤跳过。保留原工作流和测试门限。[首轮](https://github.com/Whatnamed/Morpho/actions/runs/48730184776/attempts/1) · [同 SHA 复跑](https://github.com/Whatnamed/Morpho/actions/runs/48730184776/attempts/2)
- 本机 Windows 在同一 SHA 上通过 lint、typecheck、`git diff --check`、PM-15 迁移定向复核和 `npm test -- --maxWorkers=4`（210/210）。真实 dev Electron 1/1，生产构建和打包通过，built、packaged Electron 各 34/34，均包含 PM-24 与 PM-04 的实际宿主用例。后续仅提交此验证记录。

## 外部请求与人工验收

真实 Provider 请求 0，费用 0。文本和图像使用回环服务验证，产品保留正常模型授权。正式视觉、真实工业设计项目长期使用及更大规模布局体验、macOS 留待人工验收。

## 网页端主体复审后的定点修复

- 路径连续性。宏观与默认明细均验证 A → B0 → B1 → B2 → B3，其中 B1 同时派生另一对象。图上保留必要的中间修订及原始边，B3 仍直接来自 B2，分叉仍直接来自 B1。没有可见历史锚点的连续修订保持折叠。
- 媒体身份。沿用 PM-18/21 的同修订 JPEG 普通与固定摆放回归。在 Electron 外部改写普通 JPEG 后，从单个演进节点分别选择 36×52 普通文件与 64×38 固定资产，核对预览像素尺寸、详情标识、图像编辑器源、实际高亮的摆放、返回演进后的版本选择，以及同一条真实回环 AI 请求中的两份图像观察。固定版本旋转后另存为 38×64 独立图片，新增「编辑来源」边，原对象的普通和固定摆放仍指向原修订。真实 Provider 请求 0，费用 0。
- 首轮 Windows Quality 在 `2a11225` 上通过依赖安装、lint、typecheck、Vitest、dev Electron 和构建。built 通过 32/34，PM-24 的当前文档卡片被工具栏遮住点击位置，另有 PM-12 资料入口等待超时。随后固定 fixture 的组件顺序，在进入文档分量前及展开修订后使用实际「适应画面」操作，保留原点击、阅读与回退断言。[首轮运行](https://github.com/Whatnamed/Morpho/actions/runs/48735563038)
- `4d1bcc6` 的 Windows Quality 通过前述阶段，built 通过 31/34。PM-24 的失败快照显示按返回快捷键后仍在主画布，返回记录仍有效。测试改为向画布发送相同的 Alt+←，并在凭证设置结束后显式切回工作台窗口。PM-20 的 AI 输入框焦点和 PM-04 的项目创建用例各有一次失败，两个用例在本机同 SHA 的 built 全套运行中通过。工作流与其余用例继续使用原有设置。[第二轮运行](https://github.com/Whatnamed/Morpho/actions/runs/48737514145)
- 最终有效证据：[Windows Quality 48739321824](https://github.com/Whatnamed/Morpho/actions/runs/48739321824) 对应受测实现 `fe0a64adccdf18054778aee5c0038d4618ff6bef`。依赖安装、lint、typecheck、Vitest、dev Electron、构建、built Electron、打包和 packaged Electron 均通过；[测试产物 16499655107](https://github.com/Whatnamed/Morpho/actions/runs/48739321824/artifacts/16499655107) 已归档。本机 Windows 同一 SHA 使用 `CI=true` 通过 `npm ci`、lint、typecheck、Vitest 212/212、dev Electron 1/1、构建、built 34/34、打包与 packaged 34/34。受测实现之后仅更新文档，正式收尾复用该运行，不重复验证。

固定历史摆放固化与独立普通摆放的后续回归，以及跨视图样品盘导航，见[阶段复审整改验收](v1-stage-review-validation.md)。
