# PM-17 基础 Skill 管理与方法种子验证

基线 `6f3fd80b61a74a00ee9c02a61246a4c0a332a201`。状态：**accepted**。网页端最终复审接受 `codex/pm-17-skill-management` 的 [`802daf3d32263a253f5313d02c98c15dc961a3d1`](https://github.com/Whatnamed/Morpho/commit/802daf3d32263a253f5313d02c98c15dc961a3d1)。最终受测实现为 `2a42b242b1c6a13b493dc6ddfad169ff88762de4`，其后至 accepted 候选仅补充本验收记录。

| 验收组 | 验证证据 |
| --- | --- |
| P17-01 管理与预览 | 真实 Electron 从设置快捷入口进入主页，验证分组、名称搜索和无结果、停用包 Markdown 正文、嵌套参考文件、失效来源与项目专属隔离。核对 Main 实际收到的参考文件目标和系统错误传播。操作菜单保留手动刷新，切换主页模块后保留搜索及选中项。 |
| P17-02 文件生命周期 | Vitest 与 Electron 覆盖默认停用的新建、重开、完整复制、永久删除确认与取消、单包和父目录挂载、重复选择与解除后原件保留。非法名称、文件占位、超限与链接导致操作失败，并核对原件及目录状态。 |
| P17-03 作用域与冲突 | 两个项目、全局继承和独立覆写、项目专属启用、同名副本冲突与解除、真实偏好与 SQLite 重开恢复。校验未知 ID、项目关闭与跨项目请求，删除后确认开放项目配置清理、关闭项目旧 ID 不会作用于新包。 |
| P17-04 路径与 IPC | Vitest 覆盖根、包和嵌套参考文件 junction、硬链接、相对路径逃逸、内置与外部来源的删除限制。Electron 校验固定 preload 能力、原生挂载授权、宿主路径不返回 Renderer、设置窗能力隔离及 HTML 文本预览。停用项管理读取与 Agent 门禁分开验证。 |
| P17-05 热重载与会话 | Windows 测试覆盖原子替换、修改描述/正文、包与根消失及重建、共享来源解绑、项目关闭和 junction 目标无通知。真实 Electron 中两个项目接收全局变化，项目覆写独立。清除来源后保留已选标签和草稿，拒绝发送，回环服务未收到请求。脚本会话核对 step 前缀更新、新正文读取、停用后的读取拒绝、已冻结历史及实际读用标记。 |
| P17-06 现有集成与打包 | dev、built 与 packaged 的真实 utilityProcess 验证五个内置 ID 和正文。PM-07 回环继续验证显式正文与参考内容送达，现有套件覆盖 PM-09 Lab、项目与设置窗、PM-15 会话恢复和 PM-16 配置。 |

真实付费 Provider 请求为 **0**。验证使用脚本模型或带合成凭证的本机回环设施，未调用线上模型、图像或 Tavily。

## Windows Quality

首轮候选 `8e40797129f9f11b3a47f4090c9a30014f25ec57` 完整通过。`npm ci`、lint、typecheck、Vitest 18 个文件 178/178、Electron dev 1/1、生产构建、built Electron 30/30、Windows 打包及 packaged Electron 30/30 均成功。[Windows Quality 47516852521，尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47516852521/attempts/1) · [测试产物](https://github.com/Whatnamed/Morpho/actions/runs/47516852521/artifacts/15931214107)

本机通过 `git diff --check`、lint、typecheck、限制为两个 worker 的全量 Vitest（178/178）、Electron dev（1/1）、生产构建和 Windows 打包。PM-17 built 定向用例通过；本机 packaged 定向通过 2/2，覆盖真实 utilityProcess 与 PM-17。全量 built 首次通过 28/30。既有 PM-15 会话发送用例同 SHA 定向复验通过。PM-04 用例在合跑时超时，在原始基线与受测 SHA 单独执行均通过；同一受测 SHA 在 CI 的 built 和 packaged 全量套件均通过。

## 网页端复审补充修复

手动刷新扫描成功后发送原有 `SkillChangeEvent`。主页发出全局通知，项目设置发出对应项目通知。订阅方仍通过 `list` 查询目录，`list` 保持无通知。窗口重新聚焦时，前台工作台通过 `useSkillCatalog` 刷新当前项目。

定向 Vitest 6/6，覆盖全局与项目通知、失败请求及只读查询。built Electron 1/1。测试直接写入 Skill 监听范围外的偏好文件，确认手动刷新可更新其他工作台、项目刷新隔离其他项目、聚焦刷新可更新已打开的管理界面，以及已选标签、草稿和发送前拦截。真实付费 Provider 请求为 **0**。

受测修复 `2a42b242b1c6a13b493dc6ddfad169ff88762de4` 的 Windows Quality 首次运行完整通过。Vitest 18 个文件 179/179，Electron dev 1/1，built 与 packaged Electron 各 30/30。依赖安装、lint、typecheck、生产构建及 Windows 打包通过。后续提交仅补充本记录。[Windows Quality 47518952127，尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47518952127/attempts/1) · [测试产物](https://github.com/Whatnamed/Morpho/actions/runs/47518952127/artifacts/15931934137)

## 实际边界

- Windows 之外保留手动刷新与按需真实扫描。文本预览单文件上限 256 KiB，Markdown 支持常用标题、段落、列表和代码，HTML 等文件按纯文本显示。完整复制上限为 2,000 个文件和目录、合计 64 MiB。
- 系统文件关联使用测试替身核对实际目标和错误。具体编辑器的启动与外部编辑体验由系统文件关联决定。正式视觉和方法的真实项目效果留待负责人复审及 PM-23。
