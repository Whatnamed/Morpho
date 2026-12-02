# Morpho

Morpho 面向产品与工业设计前期、概念设计和视觉迭代，以 Design Agent、工作画布及本地资料支持研究、方案比较和交付。

当前根工程为 **Electron 桌面工程**。M0 的 PM-01～PM-09 及 M0-Fix-01～03 均已通过网页端最终复审（accepted），**I0 本地使用闭环与 I1 Agent 和图像闭环均已达成**，V1 尚未开始。I1 覆盖模型接入、Pi Runtime、持久会话、真实资料读取、项目记忆、授权生图及同核 Agent Lab。PM-08 保留 4 次真实 GrsAI 图像实测，PM-09 完成 3 次真实 AiJWS Responses 请求，验证 Skill 读取、主题卡创建和回复。[Program Map](docs/operations/program-map.md) · [桌面运行手册](docs/operations/runbook.md) · [M0 验收记录](docs/operations/m0-validation.md) · [图像生成与恢复验收](docs/operations/pm-08-image-validation.md) · [Agent Lab 验收](docs/operations/pm-09-agent-lab-validation.md)

## 开发与验证

Windows x64 优先，使用 Node.js 24 和 npm（最低 Node 22.19.0）。无需旧 Web 登录、Supabase、Provider 密钥或在线服务即可启动。

```powershell
npm.cmd ci
npm.cmd run dev
```

`dev` 打开真实 Electron 窗口，提供最小主页与 React Flow 项目工作台：新建/打开/原地初始化项目、导入/拖放/智能粘贴图片/PDF/Markdown/链接/主题卡、移动与等比缩放、双击编辑、移出画布、共享撤销重做、视口恢复与显式问 AI。会话可流式回复、按需读取资料与像素、维护连续项目记忆、按作用域读取或显式选用 Skills 及写入画布。配置图像模型后，可从画布直接生图或在会话中确认 Agent 的生图计划。见[运行手册](docs/operations/runbook.md#当前桌面操作入口)。

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
npm.cmd run test:e2e:dev
npm.cmd run build
npm.cmd run test:e2e
npm.cmd run package
npm.cmd run test:e2e:package
```

`package` 生成本机可运行的 `dist/win-unpacked/Morpho.exe`，不安装或覆盖已有程序。开发、打包、探针复现与验收证据见 [运行手册](docs/operations/runbook.md)。

使用 `npm.cmd run agent:lab -- inspect` 检查实际 Context，或用 `npm.cmd run agent:lab -- scripted` 跑完六个离线场景。Responses 回环、授权实测和桌面调试开关见 [运行与验证](docs/operations/pm-09-agent-lab-validation.md)。

## 文档入口

| 任务 | 入口 |
| --- | --- |
| 产品定义、功能、交互与状态 | [产品规格](docs/product/README.md) |
| 技术栈、进程、数据、Runtime、ImageService | [技术架构](docs/architecture/README.md) |
| 正式视觉（尚未定稿） | [设计](docs/design/README.md) |
| 当前运行、验证与开发进度 | [运行与开发管理](docs/operations/README.md) |
| 研究与旧 Web | [研究资料](docs/research/README.md) · [历史基线](docs/archive/README.md) |

旧 Web 在线部署按负责人确认保留，Git 自动部署已断开（Production 与 Preview）；未改动线上配置或数据。旧工程通过固定 Git 基线查阅，不在当前运行线保留第二套 Web 工程。讨论与研究背景见 [Morpho-Notes](https://github.com/Whatnamed/Morpho-Notes)。
