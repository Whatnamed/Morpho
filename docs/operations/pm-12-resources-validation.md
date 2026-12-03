# PM-12 资源、文件变更与回收站验证

候选分支 `codex/pm-12-resources`，共同基线 `642ece8358a2a4805b2f55481be34766e195d99f`。状态为待网页复审。验收以候选 SHA 的 [Windows Quality](https://github.com/Whatnamed/Morpho/actions/workflows/quality.yml?query=branch%3Acodex%2Fpm-12-resources) 为准。

| 验收组 | 自动化证据 |
| --- | --- |
| P12-01 迁移与数据模型 | `src/backend/projects/service.test.ts` 使用填有文件、资产、固定摆放、隐藏分区、封面、图像回执、会话及记忆的 Schema 8 SQLite 文件，迁移后比对原表行并运行 `quick_check` 与 `foreign_key_check`。资源服务测试通过关闭重开验证回收记录和文件身份。 |
| P12-02 扫描与收敛 | `src/backend/assets/resource-files.test.ts` 使用 48 文件及空目录，控制旧 walk 晚于新扫描、改名及关闭重开。资产旧用例控制发布插入旧 walk 的完成窗口。另有真实递归 watcher 与外部增删改。 |
| P12-03 文件操作与版本 | 实际 Windows 文件/文件夹改名、Unicode 名称、碰撞保护、SQLite 提交失败安全移回。材料采用仅追加指定对象修订，旧字节按已有快照校验。测试同字节及不同字节重新关联、唯一当前文件身份及旧 Asset 路径。 |
| P12-04 回收站与引用 | 测试真实移入、重开、还原冲突与替代路径、永久清理、部分清空、回移冲突后重开恢复，以及隐藏摆放、分区和叠卡的身份与版本。验证活动对象、撤销重做、运行任务、图像计划、子项目及目录别名保护。 |
| P12-05 资源与画布 | `tests/resources.spec.ts` 走真实 Electron 渲染及主进程，覆盖默认内容页、内容筛选/排序/网格、文件树、外部新增、重命名、读取、独立文件问 AI、拖放移动及摆放、文件和内容回收还原与永久清理。PM-11 用例继续覆盖隐藏原位恢复、焦点、位置返回及 HTML 隔离预览。 |
| P12-06 Agent / 下游 | 文件无需摆放即可带入冻结输入，测试外部改写后读取仍是本轮固定字节。验证默认发现的条数、分页和隐藏/回收状态，并验证显式历史修订。既有 Agent、图像账本、项目恢复保护和事务回归继续执行。 |

本机验证使用隔离项目和回环 fixture。真实 Electron 测试由本分支 Windows CI 执行。CI 保留已有的 npm ci、lint、typecheck、Vitest、dev、built、packaged 全门禁。真实 Provider 付费调用为 0。

文件移动中断由项目内持久记录核对实际字节。回收站暂以类型与删除时间呈现记录。旧对象没有可核实来源或修订时间时显示未知或按稳定名称回退。运行中的 Agent 或有待恢复图像结果时，受影响的清理提示用户完成、停止或恢复任务。PM-10 的 Windows 默认文件关联和资源管理器双击仍保留原人工验收安排。
