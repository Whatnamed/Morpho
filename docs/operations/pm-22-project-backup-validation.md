# PM-22 项目备份、恢复与独立复制

分支 `codex/pm-22-project-backup`，基线 `7a0dd93c266c5d273c192a0612551bc6a8bc3018`。2026-12-11 · **accepted**。网页端最终复审接受候选 [`54515be`](https://github.com/Whatnamed/Morpho/commit/54515bed193ada5e1881c421643f5787fc18a3c5)，以最终受测实现 [`205af6c`](https://github.com/Whatnamed/Morpho/commit/205af6cb9894b7b9b95fb2adb650975633a930b3) 的同 SHA 本地完整 Windows 验证与远端实际通过项作为联合验收依据，不将远端 CI 记为全绿。

| 验收 | 自动验证 |
| --- | --- |
| P22-01 一致快照与文件清单 | `projects/backup.test.ts` 使用真实 SQLite WAL、原始资料、空目录、历史 JPEG 与当前 PNG、PDF 摘录、HTML 附件、项目 Skill 和未清空回收站。复核 ZIP 每项 SHA-256、CRC 和实际字节，排除嵌套项目、缓存与临时目录。采集中修改真实文件导致失败。 |
| P22-02 恢复与复制 | 同一源项目通过 ZIP 与直接复制各开启一个新项目，核对身份、固定修订和实际像素、PDF 来源、记忆、Skill 与回收站。写入副本文件、恢复副本回收站、新建会话与源项目隔离。 |
| P22-03 聊天选项 | 含聊天副本读取实际消息。不含聊天 ZIP 从关闭项目采集，核对原登记不变、SQLite 检查，确认消息、草稿和摘要测试字串及废弃编辑草稿资产已移除。 |
| P22-04 付费静态化 | `images/service.test.ts` 使用真实回环 Provider。已提交、远端成功待登记、未提交槽、提交意图、失败和待确认方案在复制/恢复后保持静态。后台发现、重开、连接恢复检查和旧操作直接请求产生 **0 POST / 0 GET / 0 下载**。新副本显式生成增加一条新 POST。原项目仍按原 taskId 查询并收取结果。原结果及探索批次保留。 |
| P22-05 失败边界 | 校验错误身份/Schema、缺清单、hash 不符、截断、超限声明、压缩链接、穿越及保留名。拒绝硬链接数据库别名、缺失固定资产、写入期间的外部改写和同名目标。失败不发布目录或留本次暂存。 |
| P22-06 抢救 | 核对草稿、可读已提交文件及未登记图像的真实字节和回执。`tests/desktop.spec.ts` 通过真实 Host/IPC 将已打开项目的内部 junction 改指外部，确认普通读取仍被拒绝，抢救仍导出未落盘草稿、Host 记录的失败命令和安全普通文件。报告列出不可取得的工作区、SQLite、文件登记与图像回执，原保存失败标记和原始文件保留。 |
| P22-07 Electron 用户入口 | `tests/project-backup.spec.ts` 使用真实 Renderer → Main → utilityProcess → SQLite，替换操作系统选择器回执。覆盖设置备份/复制、同名冲突、主页关闭项目备份、导入项目备份、菜单与取消、打开新标签和清单回读。 |

## Windows 验证

### 主体复审前的候选

`c4ec6de4cd5ba8624f1fd8ca85e5c4585f3462ca` 的 Windows Quality 五次尝试均保留原验证门禁。

| 尝试 | 结果 |
| --- | --- |
| [1](https://github.com/Whatnamed/Morpho/actions/runs/48702154906/attempts/1) | 构建态 PM-15 等待会话锚点读取超时，未进入打包。 |
| [2](https://github.com/Whatnamed/Morpho/actions/runs/48702154906/attempts/2) | `npm ci`、lint、typecheck、Vitest 208/208、开发态 Electron 1/1 和生产构建通过。构建态 32/33，PM-22 通过，PM-04 等待工作台重开后的节点超时，未进入打包。 |
| [3](https://github.com/Whatnamed/Morpho/actions/runs/48702154906/attempts/3) | Vitest 207/208，P22-01/02/03 的 SQLite、资产、回收站与聊天往返用例达到 5 秒超时，后续步骤未运行。 |
| [4](https://github.com/Whatnamed/Morpho/actions/runs/48702154906/attempts/4) | Vitest 208/208、构建态 33/33、Windows 打包通过。打包态 32/33，PM-10 右键标签后等待「关闭右侧标签页」超时。 |
| [5](https://github.com/Whatnamed/Morpho/actions/runs/48702154906/attempts/5) | Vitest 208/208，构建态 32/33，PM-06 创建项目后等待「问 AI」按钮超时，未进入打包。 |

本地 Windows 以 `c56dcb4b04d167b9768d0187efaf81964a0ef779` 生产构建和打包，构建态 33/33、打包态 33/33，均包含 PM-22 往返和内部路径别名抢救回归。测试进程使用工作区临时目录，保留 Windows 系统目录的回收站保护。其后 `c4ec6de` 仅将 Schema 13 测试夹具写入合并为一个 SQLite 事务。P19-01 与 P22-04 本地定向通过，各自沿用原超时。

## 网页复审定点修复与最终验证

正常抢救沿用项目文件读取保护。数据库或内部目录不可安全读取时，仍通过 Host/IPC 导出可得的草稿、失败命令和安全普通文件，并报告缺失；不写回原文件或任务，不清除原保存失败标记。受测代码 `205af6cb9894b7b9b95fb2adb650975633a930b3` 同时排除项目打开时已解析到的数据库及其伴生文件。实际 Electron 回归覆盖内部路径异常、部分抢救以及数据库和伴生文件不进入普通导出。

- 中间修复提交 [`40ac5bd`](https://github.com/Whatnamed/Morpho/commit/40ac5bdaa4abf77d562ed9aa9508a08a3de347a8) 的 [Windows Quality 48710431075（尝试 1）](https://github.com/Whatnamed/Morpho/actions/runs/48710431075/attempts/1)：Vitest 208/208、dev 1/1、built 33/33、Windows 打包均通过；packaged 32/33，既有 PM-10 用例等待「关闭右侧标签页」菜单项 30 秒超时，和主体候选尝试 4 同一等待点。
- 最终受测提交 [`205af6c`](https://github.com/Whatnamed/Morpho/commit/205af6cb9894b7b9b95fb2adb650975633a930b3) 的 [Windows Quality 48716668425（尝试 1）](https://github.com/Whatnamed/Morpho/actions/runs/48716668425/attempts/1)：`npm ci`、lint、typecheck、Vitest **208/208**（21 个文件）、dev **1/1**、生产构建通过。built **32/33**，P22-06/07 均通过；唯一失败在既有 PM-04 用例创建首个 `ReviewA` 后等待工作台出现（`tests/workbench.spec.ts:498`，10 秒），在调用抢救之前发生。远端未进入打包和 packaged，**完整远端门禁未全绿**。[远端测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48716668425/artifacts/16488143374)。
- 相同 `205af6c` 的本地 Windows 完整 built **33/33**、Windows 打包成功、完整 packaged **33/33**；包含远端未通过的 PM-04、此前超时的 PM-10、实际 Host/IPC 部分抢救和 P22-07 往返。定向 built **2/2**（P22-06/07）；未修改测试门禁或放宽超时，不再重复触发此 SHA 的远端全量。

真实外部 Provider 请求 **0**，费用 **0**。回环结果仅用于端到端行为验证。正式视觉、系统文件选择器人工交互、实际超大型项目耗时和 macOS 留待人工验证。

不含对话时的会话存根中性标题，以及外部改写后固定历史图片的备份与还原回归，见[阶段复审整改验收](v1-stage-review-validation.md)。
