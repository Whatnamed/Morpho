# PM-28 独立窗口与工作台迁移验证

2026-12-12 · **accepted**，网页端最终复审通过，接受候选 [`1221950`](https://github.com/Whatnamed/Morpho/commit/1221950da354725a3b053df5fc08edc7b327e6dc)。分支 `codex/pm-28-multi-window`，基线 `e16ea393542822db43296add661610de2bacb7ed`，Schema 16 保持不变。

## 归属与迁移

- [Main 窗口管理](../../src/main/workbenches.ts)按后端返回的项目 ID 分配唯一工作台，应用共用一个 utilityProcess。系统入口、主页、目录与复制恢复走同一归属规则。工作台的 `list.opened` 只返回本窗标签。重连时保留本地草稿与原窗口的对应关系，由显式打开恢复，不自动重放命令。
- 移动先让源窗保存工作现场。目标窗隐藏加载，安装事件订阅并报告就绪。Main 复核项目和源窗归属，切换写入权限，通知源窗卸载、目标窗激活。目标工作台重读视图、会话、任务，另接收画布多选、容器与叠卡展开状态。活动矩阵通过既有 MatrixLocation 交接图片和单元格选区。项目连接、撤销栈、Agent 和图像观察继续运行。
- 有未保存编辑、失败命令或无法安全交接的编辑器、演示时，保留原工作台并提示处理。HTML 预览在迁移提交时关闭。未引入窗口布局持久化、跨窗停靠或通用同步服务。
- 关闭窗口先收集本窗保存结果，再检查相关后端连接。退出检查所有工作台和后台恢复项目。普通未提交内容可以明确放弃，后端抢救与 checkpoint 阻塞仍须处理。设置只有一个实例，来源窗口关闭后仍可使用。

## 验证记录

初次复审前受测提交 [`0ab9c94fc4bc7c05b2310536e3cbc821535ef066`](https://github.com/Whatnamed/Morpho/commit/0ab9c94fc4bc7c05b2310536e3cbc821535ef066) 包含 [窗口与生命周期实现](https://github.com/Whatnamed/Morpho/commit/be16e10673e4be43b9986672b81e8e00043e3540)、[Electron 组合用例](../../tests/multi-window.spec.ts) 和[关闭项目后 Skill 请求的合同修复](https://github.com/Whatnamed/Morpho/commit/30e1756b37c335f416d676bea63d2da031d0df07)。

| 范围 | 实测 |
| --- | --- |
| 打开与身份 | 主页新窗打开、最小化还原、普通重复打开、第二实例传入真实 `.morpho`，并行打开同一目录后只出现一个所属窗口。 |
| 现场与失败 | 未保存主题阻止移动和异窗备份，异窗移除被拦截。模拟新窗口提前销毁后源窗保留输入。非活动标签移动接续矩阵缩放、画布选区、资料面板、同一 Session、聊天草稿和贴靠模式。迁移后撤销、重做原修改，再次迁移保留演进选区与视口。 |
| 拖出与运行任务 | Playwright 鼠标按下、移动出窗、Esc 取消及释放，核对主画布平移与后端 PID。图像生成中迁移后回执在目标窗到达。关闭另一带任务窗口先取消再确认，保留窗继续生成。重开以原 taskId 取得对应 attemptId 的结果。每次完整用例主动发起 3 次回环生成，实收 3 个 POST。 |
| 关闭和退出 | 全局退出列出两个窗口的编辑，取消保留草稿。真实 SQLite 读事务阻塞退出，解除后可确认正常退出。后台图像抢救、坏目录索引、未保存命令与断连由 [恢复回归](../../tests/local-reliability.spec.ts) 覆盖。 |
| 权限与设置 | 核对目录选择器 parent、全局设置单例与发起方关闭、偏好双窗生效和 Skills 定向导航。设置窗不能移动项目，迁移后原窗的撤销写入和关闭均被拒绝。 |

本地 Windows 通过 `npm run lint`、`npm run typecheck`、`npm run build`、`src/main/security.test.ts` 4/4 及 built PM-28 组合用例 2/2。开发期间定向执行了 PM-10、PM-16、PM-22 和 M0 恢复回归。修正了目录异步刷新与激活间的竞争，图像抢救用例等实际工作台就绪后再发恢复命令。

首次 [Windows Quality 48935047321](https://github.com/Whatnamed/Morpho/actions/runs/48935047321) 对应 `48f5d77`。Vitest 223/223、dev 1/1，built 37/39，PM-28 两条均通过，后续打包步骤未执行。

- PM-25 矩阵用例在 110 秒超时，远端产物没有给出失败步骤。本地同一构建用例 16 秒通过，未复现超时，没有延长时限。
- PM-17 在 Windows 移动挂载目录时报告 EPERM。针对该测试夹具的改名操作，仅对 Windows EPERM 在两秒内重试，保留后续文件、监听和范围断言。另在本地复现了设置面板首次读取与直接修改配置的竞争，以及项目关闭后读取 Skill 详情被 IPC 拒绝。用例先核对初始状态再修改磁盘配置。Main 保持归属检查，项目不在本窗时返回原有 `closed` 结果。修复后本地 built PM-17 通过。

[Windows Quality 48936619291](https://github.com/Whatnamed/Morpho/actions/runs/48936619291) 对应 `30e1756`。Vitest 223/223、dev 1/1、built 38/39，PM-17 和 PM-25 通过。PM-28 图像用例准备凭证时后端请求超时，尚未进入图像任务。该版本本地 Windows 打包完成，PM-17、PM-25 与 PM-28 两条 packaged 用例全部通过。

`0ab9c94` 仅调整上述图像用例准备步骤。等主页初始示例和模型设置加载完成，从真实按钮录入回环服务凭证，核对仅当次使用状态，再测试迁移。未调整产品超时或任务断言。本地该用例 built 与 packaged 均通过。

初次复审前受测提交 `0ab9c94` 的 [Windows Quality 48937826138](https://github.com/Whatnamed/Morpho/actions/runs/48937826138) **完整通过**。依赖安装、lint、typecheck、Vitest 223/223（24 个文件）、Electron dev 1/1、build、built 39/39、package 与 packaged 39/39 全部成功。两条 PM-28 组合用例在 built 和 packaged 均通过。

## 网页复审后的两项修正

复审基线 `8d1ec07`，本轮受测提交 [`fa338f20c6e661b17d3cdc4218fc0a441b62437a`](https://github.com/Whatnamed/Morpho/commit/fa338f20c6e661b17d3cdc4218fc0a441b62437a)。沿用上次完整验证，本地只跑相关用例与 CI 失败项。

- 旧版移动矩阵后图片失选。修正后选中一整行，移窗后图片、所在单元格和空格仍选中，关闭项目再打开则无选区。原画布、演进恢复断言通过。
- 旧版在异窗保存对话框打开期间新增主题卡编辑，确认后仍完成备份。修正后选择目标文件或校验复制目录后才向 owner 请求 flush，未保存编辑阻止 ZIP 写入及复制。正常备份、恢复和复制通过。
- 本地 lint、typecheck、build、package 通过。built 定向 3/3，packaged 的 PM-28 三条及 PM-22 均通过。
- [Windows Quality 48940016690](https://github.com/Whatnamed/Morpho/actions/runs/48940016690) **未完整通过**。lint、typecheck、Vitest 223/223、dev 1/1、build 通过。built 38/40，PM-28 三条、PM-22 和 PM-25 通过，后续 package、packaged 跳过。
- 远端 `desktop.spec.ts:59` 创建测试触发器时数据库被锁。本地 built 首次复测同样遇锁，单独运行通过。packaged 首次存储用例和 worker 退出超时，单独开启 trace 复测通过。远端 `workbench.spec.ts:206` 图片缩放后只收到一次变更，预期两次，本地 built 和 packaged 均通过。未确定两项失败的根因，未改动这些用例或重跑完整 CI。

网页端明确接受基线完整 CI、最终 SHA 的定向回归及本机与远端联合证据。既有存储和 PM-04 用例的两项远端失败根因尚未确定，不构成本次验收阻塞；最终远端 Windows Quality 保留为部分通过。

## 验证边界

真实付费 Provider 请求 0 次。迁移中的实时回执使用本机回环图像服务，Agent 复用原运行与活动状态机制。未进行物理双屏及跨 DPI 落位、macOS、正式视觉和资源管理器默认关联人工验收。
