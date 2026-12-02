# PM-10 首页、多项目标签与项目管理实施验证

2026-12-03，任务分支 `codex/pm-10-desktop-projects` 提交网页端复审。界面沿用桌面工程的基础临时样式。[任务分支](https://github.com/Whatnamed/Morpho/tree/codex/pm-10-desktop-projects) · [Windows Quality CI](https://github.com/Whatnamed/Morpho/actions/workflows/quality.yml?query=branch%3Acodex%2Fpm-10-desktop-projects)

| 验收 | 代码中的可重跑证据 |
| --- | --- |
| P10-01 兼容与属性 | `src/backend/projects/service.test.ts` 使用真实 Schema 6 和旧索引，覆盖旧概况与实际时间回读、升级、项目指令 OCC、改名保留目录/身份、重定位与置顶归档。 |
| P10-02 主页与封面 | `tests/desktop-projects.spec.ts` 验证名称/概况/路径搜索、排序、网格列表、归档及置顶。真实 Electron 读取关闭项目的手动和自动封面，重启后可恢复自动预览。`tests/local-reliability.spec.ts` 验证坏索引、打开及原库抢救。 |
| P10-03 新建与初始化 | 核对默认位置、跨启动记住所选父目录、同名保护、真实系统文件夹拖入、确认前取消、原有资料保留且只进入扫描。项目服务测试覆盖文件与链接占位、坏库、真实旧素材。 |
| P10-04 标签与后台 | `tests/workbench.spec.ts` 与 `tests/local-reliability.spec.ts` 检查视口、编辑、会话及记忆草稿跨项目保留、关闭失败与抢救。`tests/desktop-projects.spec.ts` 验证标签排序、关闭右侧/其他及回主页。`tests/model-access.spec.ts` 的回环 Agent 与 `tests/image-desktop.ts` 的图像夹具验证运行、就绪、待处理及继续查询原任务。 |
| P10-05 关闭、移出与删除 | 实际 Windows 回收站只回收隔离临时项目。Electron 验证确认路径、取消、Shell 失败后重试和目录实际移出。项目服务验证已关闭项目的可恢复付费回执阻止操作，已结束历史和无恢复句柄的旧尝试不阻止移出。 |
| P10-06 系统入口 | `tests/desktop-projects.spec.ts` 运行真实 Windows 进程，覆盖含中文和空格的冷启动、`second-instance`、重复聚焦及无效入口。项目服务验证丢失入口补回、原数据保留。 |
| P10-07 无模型与示例 | 隔离 profile 的首次示例包含真实图卡和可编辑主题卡。Electron 验证编辑、重启、删除列表记录后不自动重建、创建失败后继续本地工作及生成独立的新例。 |

本地通过 lint、typecheck、131 项 Vitest 及开发态 Electron。生产构建态回归与定点复跑通过，Windows unpacked 包通过全部 3 项 PM-10 宿主用例。验收使用隔离目录、真实 SQLite、本地合成资料与回环服务。实际 Provider 付费调用为 0。[复跑命令](runbook.md)

首轮 CI 的两个确认路径断言使用了 Runner 的 8.3 短路径，而程序显示真实长路径。夹具改为按磁盘解析临时目录，继续精确验证所显示的路径。[首轮运行](https://github.com/Whatnamed/Morpho/actions/runs/46933008395)

## 网页端复审定点修复

保留上表的验收证据。复审前提交 `a41c114` 的 Windows Quality CI 已通过。[原验收 CI](https://github.com/Whatnamed/Morpho/actions/runs/46933553735)

| 修复 | 回归证据 |
| --- | --- |
| 新付费提交需要可恢复的项目登记 | `src/backend/images/service.test.ts` 使用真实 SQLite 和回环图像服务，验证坏索引、登记缺失和登记路径不匹配时，direct、approve、continue、regenerate 均不新增 attempt 或提交请求。坏索引下仍可查询并保存原任务，恢复登记后可继续原来未提交的槽位。 |
| 父目录回收保护 | `src/backend/projects/service.test.ts` 验证已登记的子项目和从坏索引直接打开的子项目均阻止回收，反馈列出受影响项目。Windows 大小写别名仍受保护，同名前缀的同级目录不计入，父项目仍可仅移出列表。 |
| 失效记录移出 | `src/backend/projects/service.test.ts` 验证原路径为空目录或被其他项目占用时可移出记录，两类路径仍拒绝实际删除，原库及替换项目保留。现有回执回归同时验证：原库移走、原路径换成空目录时，已知未决回执继续阻止移出。真实 Electron 在首页验证空目录占位时的拒绝回收及仅移出列表。 |

本地通过 lint、typecheck、69 项项目／图像／Agent 服务测试、生产构建及 5 项 built Electron 回归。验证使用隔离项目和回环夹具，真实 Provider 付费调用为 0。[任务分支 Windows Quality CI](https://github.com/Whatnamed/Morpho/actions/workflows/quality.yml?query=branch%3Acodex%2Fpm-10-desktop-projects)

## Windows 文件关联人工验收

打包版设置的「项目和文件 → 注册 .morpho 文件关联」会注册当前用户候选程序并打开 Windows 默认应用。保持打包可执行文件在固定位置。在 Windows 默认应用中为 `.morpho` 选择 Morpho，关闭应用后双击一个真实入口。应用运行时双击另一入口，再双击第一个，核对聚焦与标签行为。自动化运行了冷/热 Windows argv 与项目打开链。当前账户的候选注册、默认应用选择及资源管理器双击仍待人工验收。[Microsoft 默认应用入口](https://learn.microsoft.com/en-us/windows/apps/develop/launch/launch-default-apps-settings)
