# PM-29 Skill 就地编辑与管理补全验证

2026-12-12 · **accepted**，网页端最终复审接受候选 [`8ea15a3`](https://github.com/Whatnamed/Morpho/commit/8ea15a310c8530dd1a46fdb802b788da1fc9e480)，确认新建表单提交时的未保存保护。实施分支 `codex/pm-29-skill-editing`，基线 `d6d28849897d633b8358e7064c2f7eae14055f5f`。不改变项目 Schema。

## 实施范围

- [SkillsPanel](../../src/renderer/src/skills-panel.tsx) 继续作为主页与项目设置的入口。新建后编辑 `SKILL.md`，内置复制到「我的 Skills」后编辑，副本默认停用。自管包可安全读取的文本支持编辑、保存、取消和 `Ctrl+S`；内置保持只读，外部挂载保留原有外部打开方式。
- [SkillService](../../src/backend/skills/service.ts) 沿用相对路径与作用域校验。对已读文件检查身份与内容版本，同目录临时文件写入同步后、原子替换前再检查。拒绝过期版本和非安全文本，保留未保存的草稿；进程外编辑器不共享事务，最后一次检查与替换之间不能承诺操作系统级比较并交换。安全可读但格式无效的 `SKILL.md` 可修复；无效项依然不能参与 Agent 执行。
- 自管文件提交通过现有 Skill 变更事件和监听传播，项目变更限其相应作用域。来源身份、默认启停、项目覆写、同名冲突和历史输入语义不变，不增加 Agent 权限或数据库。
- [工作台](../../src/renderer/src/workbench.tsx) 与 [窗口 Renderer](../../src/renderer/src/main.tsx) 在既有保存状态收集中处理编辑。切换管理页内选项、离开主页 Skills 或关闭项目设置会确认放弃；切换工作台保留草稿，迁移阻止带着未保存编辑移动，关闭与全局退出列出风险并可取消。监听刷新从不以磁盘正文覆盖编辑中的草稿。

## 验证范围

- [领域测试](../../src/backend/skills/service.test.ts)：自管文本保存、同路径内容修改及同字节替换拒绝、UTF-8 与文件大小约束、作用域和事件、有效集合即时更新、修复无效正文。沿用 PM-17 既有测试。
- [Electron 定向回归](../../tests/pm29-skill-editing.spec.ts)：从主页和项目设置入口验证新建/复制、保存/取消、文件变化与草稿、切换保护；双窗验证 Agent 可选项更新、标签迁移及关闭、独立窗口关闭与全局退出。
- 本机 lint、typecheck、build 通过。初次高并发 Vitest 220/225，五个旧用例等待失败；降低并发按文件定向复测通过 89/89（包括全部初次失败项和两条新增领域用例）。
- 首轮受测 [`cfd83f6`](https://github.com/Whatnamed/Morpho/commit/cfd83f61125c90a0bf56056234dfa451795ae5bf) 的 [Windows Quality 48951311267](https://github.com/Whatnamed/Morpho/actions/runs/48951311267) 部分通过：Vitest 225/225、dev 1/1、built 40/42，PM-17 及第一条 PM-29 通过。旧 M0-Fix-01 在 `tests/local-reliability.spec.ts:102` 的测试触发器创建时报 SQLite `database is locked`；PM-29 多窗用例中 Playwright 应答原生确认框时收到 `No dialog is showing`。远端 package 和 packaged 未执行。
- 仅调整多窗测试的确认夹具：仍点击真的「收起」和按 Esc，断言两处调用确认且取消后草稿保留；单窗用例继续用真实 Electron 确认框。业务代码不变。修正后本机定向 built 多窗用例 1/1。真实付费调用 0。

复审前受测 [`2b65fe3`](https://github.com/Whatnamed/Morpho/commit/2b65fe382269f6ebb5556252a11498553a2ca8a4) 的 [Windows Quality 48952478813](https://github.com/Whatnamed/Morpho/actions/runs/48952478813) **完整通过**：依赖安装、lint、typecheck、Vitest 225/225、Electron dev 1/1、build、built 42/42、package、packaged 42/42。两条 PM-29、PM-17 及首轮出现锁错误的旧 M0-Fix-01 均在 built 和 packaged 通过。随后仅补文档至网页复审基线 [`b8f69f7`](https://github.com/Whatnamed/Morpho/commit/b8f69f75deece09232a1a3364267fc8d34824d28)。

## 网页复审定点修正

- 新建表单打开后仍可去编辑已有 Skill。最终提交新建时现在也调用已有的离开确认，防止新编辑器覆盖草稿。回归覆盖取消后草稿、表单、磁盘均不变且未创建包；明确放弃后才创建并进入新编辑。
- 最终受测 [`dd2393e`](https://github.com/Whatnamed/Morpho/commit/dd2393e4e6e0d08b8268adbac1d12c3ea71ad952) 本机定向 lint、build、package 及该回归 built / packaged 各 1/1 通过。真实付费调用 0。
- [Windows Quality 48954446140](https://github.com/Whatnamed/Morpho/actions/runs/48954446140) 部分通过：lint、typecheck、Vitest 225/225、Electron dev 1/1、build 通过；built 41/42，PM-29 两条和 PM-17 通过。旧 PM-05 用例在 `tests/model-access.spec.ts:600` 等待「添加服务商」按钮 30 秒超时，尚未进入服务商配置；未改这条用例或相关行为。远端 package 和 packaged 未执行。网页端接受 `2b65fe3` 的完整通过证据和 `dd2393e` 的本机、远端联合验证，PM-05 等待超时不阻塞本次验收；本轮远端仍记为部分通过。收尾仅更新文档，不重复执行测试。

## 人工与后续边界

沿用 Windows 自动化中的受控系统文件关联和退出确认夹具，桌面原生对话框体验、macOS 实机和正式视觉不在本轮工程验收范围。未增加通用文件编辑器、专业 Skill 调优或 MCP。
