# PM-11 主画布、对象详情与公共交互验收

项目保存使用真实 SQLite 和文件系统。桌面验收使用隔离的 Windows Electron profile、本地资料及回环模型和图像服务。真实 Provider 付费调用为 0。

| 验收 | 可重跑证据 |
| --- | --- |
| P11-01 数据、复制、OCC | `src/backend/projects/service.test.ts` 以填充的 Schema 7 数据库验证 7→8 保真，检查固定修订、独立副本和对象/摆放 OCC。过期容器版本使批次整体回滚。`tests/workspace-canvas.spec.ts` 使用系统剪贴板，修改副本名称并撤销，原对象保留原名称。 |
| P11-02 组织与可见性 | `tests/workspace-canvas.spec.ts` 验证绘制分区、包入叠卡、普通移动和 Alt 只移动边框、分区解散、隐藏和原位恢复，以及叠卡翻页、展开、主显设置。项目服务用例验证叠卡内移动、拖出后解散及撤销，锁定布局拒写。 |
| P11-03 批量与手感 | 项目服务用例在一个批次提交 51 个独立摆放及归属，完整撤销/重做并拒绝 2,049 项动作。Electron 验证三张真实图片批量导入及选择。`placement.test.ts` 验证图片比例和网格，PM-04 回归覆盖真实节点拖动、缩放和视口重开。 |
| P11-04 详情与关联 | Electron 验证独立名称、真实上游定位入口和关系线随详情页签开合。PM-07 和图像用例保留实际历史记忆、事实来源和冻结生成记录；详情按需查询指定修订和历史记忆。 |
| P11-05 公共交互 | Electron 验证资料面板 Delete 隔离、两个项目间的选择和快捷键隔离、资源定位与返回。PM-04/PM-10 和本地可靠性用例覆盖编辑焦点、关闭、目录及草稿。提交后的画布重读统一由匹配项目的 COMMIT 事件触发，文件刷新和重连按各自入口读取。 |
| P11-06 Agent 与图像回归 | `src/backend/agent/pm07.test.ts` 验证实际 Agent facts 及工具分页排除仅有隐藏摆放的内容，保留显式读源。图像服务与宿主用例沿用离线原任务恢复、结果落地及撤销证据。 |
| P11-07 HTML 预览 | `tests/workspace-canvas.spec.ts` 在真实 Electron 注册入口、CSS、JS、图片，验证翻页、缩略图、Esc、第二份预览隔离及关闭项目。检查工作台 bridge 不可见、回环收到零请求，未登记路径、文件 URL、导航和弹窗遭拒绝，原文件字节保留。 |

## 复跑入口

本地 Windows 通过 lint、typecheck 和 14 个文件的 138 项 Vitest（`npm test -- --maxWorkers=2`）。build、unpacked package、构建态 PM-11 两项和打包态 PM-11 两项均通过。项目管理三项和本地可靠性两项在回归修复后通过构建态复跑。回归覆盖打开设置后输入项目概况再按概况搜索，以及图像恢复后关闭仍保留损坏的目录文件。

- `npm run lint`、`npm run typecheck`、`npm test`
- `npm run build` 后执行 `npm run test:e2e -- tests/workspace-canvas.spec.ts`
- `npm run package` 后执行 `npm run test:e2e:package -- tests/workspace-canvas.spec.ts`
- Windows Quality CI 从干净安装执行完整开发态、构建态和打包态套件。[主体实施 CI 47065666430](https://github.com/Whatnamed/Morpho/actions/runs/47065666430)

## 网页端复审定点修复

主体实现的 [Windows CI](https://github.com/Whatnamed/Morpho/actions/runs/47065666430) 已通过。定点复跑保留该批次的迁移、Agent 与宿主隔离证据。

| 修复 | 回归证据 |
| --- | --- |
| 新增摆放按中心归属分区 | 项目服务用例覆盖重叠分区的优先级、已有归属、版本推进、过期容器写拒绝及单步撤销/重做。Electron 验证从资料登记的 HTML 摆放自动归入分区。 |
| 手工编辑后查看原始历史 | 图像服务用真实 SQLite 与回环服务落地生成记录，连续改名后仍读到原 Prompt、原记忆版本及原图像来源。新修订只记录修改前修订，生成及记忆送达行数保持原先实际数量。Electron 验证改名后可打开修改前修订并定位其真实上游。 |
| `Ctrl+Shift+G` 与 `Ctrl+L` | Electron 验证图片组键盘收成、选中叠卡键盘解散、普通分区免受影响、AI 输入首次打开聚焦和已打开时重复聚焦。 |

本地定点验证通过 lint、typecheck、项目与图像服务共 51 项 Vitest，以及构建态 `tests/workspace-canvas.spec.ts` 两项 Electron 用例。图像测试只使用回环 fixture，真实 Provider 调用为 0。

存储验收的抢救断言同步检查 `editText`，验证两笔真实 SQLite 写入失败各自保留原正文，并覆盖重试、放弃、关闭和重启。两项 PM-11 用例在首轮 Windows 运行中通过，存储用例在旧断言失败后的清理阶段超时，更新断言后已通过本地构建态复跑。[首轮 CI](https://github.com/Whatnamed/Morpho/actions/runs/47073657184)

## 最终验收

2026-12-03 网页端最终复审通过，接受实现提交 [`37bd4288ae4ec8d39fb35093c331076108a45a05`](https://github.com/Whatnamed/Morpho/commit/37bd4288ae4ec8d39fb35093c331076108a45a05)。

- Windows Quality CI 47075226764 第 1 次运行在构建态 PM-10 用例重命名示例项目目录时遇到 `EPERM`，该次运行失败。[第 1 次运行](https://github.com/Whatnamed/Morpho/actions/runs/47075226764/attempts/1)
- 同一 SHA 的第 2 次运行通过。干净安装、lint、typecheck、140 项 Vitest、1 项开发态 Electron 及构建态和打包态 Electron 各 19 项全数通过，构建、打包和产物上传成功。[第 2 次运行](https://github.com/Whatnamed/Morpho/actions/runs/47075226764/attempts/2)

收尾仅更新验收文档，沿用上述验证结果。

## 当前范围

画布采用真实工程内的临时 UI。交付卡可导入单份 HTML，也可从项目文件中登记 HTML 及同目录、子目录中明确选定的附件。单次预览资料上限为 64 MiB。跨项目画布剪贴板会提示本次仅支持同项目复制。正式视觉及后续模块接入按 Program Map 独立推进。PM-10 的 Windows 默认应用注册仍由负责人在当前账户人工验收。[Program Map](program-map.md#pm-11主画布组织对象详情与公共交互--accepted)
