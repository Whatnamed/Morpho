# PM-16 设置与联网验证

基线 `1161e32e2292fa4a2139f2d2d8f1d37f7ef13a2e`（PM-15 accepted）。PM-16 已通过网页端最终复审（2026-12-05，accepted），接受候选 [`a8eea1d`](https://github.com/Whatnamed/Morpho/commit/a8eea1dfbca87c3ae91eba86134e5dda71391131)。收尾仅更新文档，复用最终受测实现 `2b2272d1de680c74172cef332f4a81b5f7661bb4` 的完整 Windows Quality 验证。正式视觉与 PM-10 的 Windows 默认应用选择、资源管理器双击仍由负责人验收。

## 实施与验证范围

| 条件 | 入口与证据 |
| --- | --- |
| P16-01 设置与工作现场 | Electron 主页、项目快捷键和缺模型引导共用独立窗。设置窗的 preload、IPC 和 session 单独校验。复用 PM-10、PM-13、PM-15 的工作台、阅读器、会话草稿以及 PM-06 后台运行断言。 |
| P16-02 模型与 AI 偏好 | PM-05 Electron 测试保留 Responses 列表、预设、手填 GrsAI、真实密文重开、诊断输出、取消和默认角色清除。PM-07 测试全局与项目指令实际送达，旧版本 JSON 使用兼容默认值。 |
| P16-03 图像恢复提醒 | ImageService 回环测试提交并关闭原项目，核对警告、继续变更、账本保留和原身份恢复。登记路径不可用时提示无法核对；其他服务商的账本不计入当前连接。 |
| P16-04 操作与快捷键 | Electron 测试覆盖偏好即时生效、重开、滚轮模式、Ctrl+滚轮、右键菜单与平移、快捷键冲突和实际触发。PM-15 继续验证编辑焦点、阅读器和会话查找、IME、发送和换行。 |
| P16-05 联网与正文 | Electron 使用回环 Tavily 与 Responses，经 HTTP CONNECT 代理交付真实搜索摘要和抽取正文，验证来源、截断、取消、未启用或缺凭证时的工具集合，以及凭证脱敏。系统、直连、SOCKS5、代理拒绝和模型/图像传输沿用既有测试。 |
| P16-06 目录与诊断 | 验证设置中保存的默认父目录用于下一次新建。沿用 PM-10 的示例与文件关联入口、PM-09 的调试写入和固定目录检查。 |

真实 Provider 请求计数为 **0**，涵盖 Responses、GrsAI、Tavily、搜索、链接抽取和连接诊断。实际联网集成通过合成凭证及回环服务验证，公开 Tavily 服务的账号、配额和具体网站可抽取程度由实际服务决定。

## Windows Quality

受测实现为 `1359e12932b4de60d9822c616bcd0b22aa1c715f`。[Windows Quality 47475928894，尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47475928894/attempts/1) 完整通过。

- `npm ci`、lint、类型检查和 Vitest 通过，共 17 个测试文件、172 项用例。
- Electron dev 1/1，生产构建及 built Electron 29/29，Windows 打包及 packaged Electron 29/29。
- 测试产物已上传。[desktop-test-results](https://github.com/Whatnamed/Morpho/actions/runs/47475928894/artifacts/15913464304)

[首轮 Windows Quality 47470373351](https://github.com/Whatnamed/Morpho/actions/runs/47470373351/attempts/1) 在 built 阶段发现阅读器焦点拦截全局快捷键，图像回归也在等待设置窗事件时超时。修复后，本地复跑相关 built 测试 3/3，并通过打包版定向测试 5/5。

## 网页端复审修复：分区工具的 Space 临时平移

本地 built Electron 复现了分区工具接管 Space + 左键拖动，并在鼠标释放后退出分区模式。修复让分区绘制在 React Flow 的临时平移键按下时让出指针。原回归场景通过，确认拖动只改变视口位置，分区工具保持启用且没有新增分区。释放 Space 后，同一拖动手势可创建分区，视口位置保持不变。沿用同一 Electron 场景验证滚轮、Ctrl+滚轮、右键平移和框选。

最终受测实现 `2b2272d1de680c74172cef332f4a81b5f7661bb4` 完整通过 Windows Quality。依赖安装、lint、类型检查、Vitest 172/172、Electron dev 1/1、生产构建、built Electron 29/29、Windows 打包及 packaged Electron 29/29 均通过。[Windows Quality 47493950770，尝试 2](https://github.com/Whatnamed/Morpho/actions/runs/47493950770/attempts/2) · [测试产物](https://github.com/Whatnamed/Morpho/actions/runs/47493950770/artifacts/15922027697)

首次运行中，分区回归在 built 和 packaged 阶段均通过。packaged 套件的 PM-10 场景等待「关闭右侧标签页」菜单项超时，随后对同一 SHA 重跑完整流水线。[Windows Quality 47493950770，尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47493950770/attempts/1)

本轮真实付费 Provider 请求为 **0**。
