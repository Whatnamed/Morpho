# PM-25 完整矩阵与单格 / 批量补图

2026-12-11，两处定点修正通过网页端源码复审，最终 Windows Quality 通过，状态为 **accepted**。制定和实际执行基线为 `65995f7183e0ff99230f8479a06b48083ad00f4f`，主体实现为 `49006fb065cf49ea60da9efc552649ea74f51e34`，网页复审基线为 `2b3a9e8436a87b95adc818595e94f94e02504744`。任务分支为 `codex/pm-25-matrix`，最终候选及受测提交为 `21059e462e068e1b42c0d636d7485e9cbab7f50e`。

## 实施与验证范围

| 范围 | 实际证据 |
| --- | --- |
| P25-01 矩阵领域 | 利用 Schema 15 的 `view_settings` 保存行列 ID、顺序、主显、固定路线和参与状态。领域测试核对当前对象、独立复制、固定摆放、探索候选和回收恢复；覆盖列排序、名称冲突、多图归位的 OCC 回滚和撤销。 |
| P25-02 工作台 | Windows built Electron 覆盖一级切换、非活动画布隔离、待归位多图拖动、主显、隐藏与移出筛选、互换行列、固定路线随展示轴变化、逐维度缩放与关闭重开。 |
| P25-03 共用操作 | 同一 Electron 用例打开共享双图查看器，检查实际像素尺寸与 Esc 选区恢复，验证详情、图像编辑、画布定位、Alt+← 返回及从资源隐藏页重新加入。问 AI、导出与候选放置沿用工作台现有对象版本接口。 |
| P25-04 单格和生成分类 | Electron 单格补图使用带 SHA-256 证明的普通项目文件，实际请求带入该路线视觉基准的字节，单槽结果保存入格。服务测试覆盖陈旧修订与摘要不符的参考拒绝、结果主画布摆放，以及快速生图、编辑和 Agent 确认写入共享分类。 |
| P25-05 批量与恢复 | 服务回环同时接收两条路线的不同参考，隐藏摆放仍占用其格。一路成功一路失败，重开后仅重试失败槽。验证迟到结果遵循改名或删除后的目标、已接收操作 ID 幂等、成功槽保持原结果。Electron 验证整列选择只列出真正的空格。 |
| 项目持久化 | 服务用例实际制作含聊天 ZIP 并恢复，另建不含聊天的独立副本，检查分类、矩阵展示配置和图像计划历史。原矩阵任务在副本中只读，恢复及打开没有增加 POST。 |

归位只改路线和当前维度，其他分类由对象保留。批量补图每格有独立的原生 ImageOperation。目标删除后，迟到结果保留主画布摆放与仍有效的分类，补图回执解释目标变更。

## 本地检查

- lint、typecheck、`git diff --check`、生产构建及 Windows built Electron 的 `tests/matrix-view.spec.ts` 通过。
- Vitest 三 worker 全量前序运行通过 214/216，两项 F01 会话压缩触及原有 5 秒门限。随后同一工作树的定向串行运行通过 F01、PM-08 Agent 确认、PM-18 图像编辑和矩阵领域用例。矩阵 ImageService 与备份用例在收尾修正测试输入后单独通过。测试门限保持原值。
- 真实 Provider 请求 0，验证使用已配置凭证流程的隔离回环服务。正式视觉、真实工业设计项目的矩阵密度与生成质量、macOS 待人工验证。

## Windows Quality 与定向复核

- `b0b44fcad00d14aed837674714bff9927c5904b0` 的 Windows Quality 通过依赖安装、lint、typecheck、Vitest 216/216、Electron dev 1/1 和生产构建。built 为 33/35，PM-25 通过。演进编辑器返回文案回归及探索 3 图对比只出现 2 张导致失败，远端跳过打包和 packaged。 [Windows Quality 48799863025](https://github.com/Whatnamed/Morpho/actions/runs/48799863025)
- 本机恢复演进既有返回文案后成功生成 Windows 打包产物，PM-24 和 PM-25 定向用例在 built 和 packaged 均通过。共享图像宿主用例在 built 定向复测通过，packaged 首次复测未及时出现原位盘。测试改用提交当时的实际画布工作点并逐张检查选中状态，保留三图比较和退回后的断言，packaged 定向复测通过。

## 网页复审修正

- Agent 生图采用明确提交的 `classification`。回环测试验证指定路线写入结果，单张材质参考可保留明确的视角与轮次，路线留待归位。快速生图和编辑的主体路线继承由现有 ImageService 用例覆盖。
- 矩阵直接调用 Workspace 撤销及重做。Windows built Electron 验证两图整批归位、撤销时返回待归位及重做后回到目标格，确认其他维度属性和输入框原生撤销均有效。
- 本机 lint、typecheck、生产构建、8 项定向 Vitest 及 1 项矩阵 built Electron 通过。本轮真实 Provider 请求 0 次。

## 最终验收证据

- [Windows Quality 48805163991](https://github.com/Whatnamed/Morpho/actions/runs/48805163991) 对应最终受测 SHA：依赖安装、lint、typecheck、Vitest 217/217、Electron dev 1/1、生产构建、built 35/35、打包及 packaged 35/35 均通过。[远端测试产物 16535820091](https://github.com/Whatnamed/Morpho/actions/runs/48805163991/artifacts/16535820091) 与本机最终 built 测试结果留存于 `temp/pm25-final-evidence/`。
- 最终代码之后仅更新验收与进度文档，复用上述检查，不重复执行门禁。原定人工验收范围不变。
