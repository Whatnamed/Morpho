# Morpho

Morpho 面向产品与工业设计前期、概念设计和视觉迭代，以 Design Agent、工作画布及本地资料支持研究、方案比较和交付。

当前根工程为 **Electron 桌面工程**。目前可在同一桌面工作台管理本地项目、多标签页与独立窗口，组织主画布（分区、叠卡、交付区与画布演示）、资源、阅读摘录、全文检索、演进脉络、对照矩阵、图像编辑与探索样品盘，或在独立会话中与 AI 协作。全局设置提供四类对话模型协议、图像服务商、操作与快捷键、网络搜索与诊断；正式视觉与 PM-23 专业设计质量尚未定案验收。M0 的 I0 本地闭环与 I1 Agent 和图像闭环已达成，V1/V2 工程主干（PM-10～22、PM-24～30）及全局审查整改（GR-01～07）已合入。阶段状态与验收边界以 [Program Map](docs/operations/program-map.md) 和 [全局审查整改 Map](docs/operations/morpho-global-review-remediation-map-2026-12-12.md) 为准，详细验收及实测证据见 [运行与开发管理](docs/operations/README.md)。

## 开发与验证

Windows x64 优先，使用 Node.js 24 和 npm（最低 Node 22.19.0）。无需旧 Web 登录、Supabase、Provider 密钥或在线服务即可启动。

```powershell
npm.cmd ci
npm.cmd run dev
```

`dev` 打开真实 Electron 窗口。可从主页新建项目、通过「导入 → 本地文件夹」打开已有项目或原地初始化。主页和项目设置可备份、复制项目，主页「导入 → 项目备份」用于恢复 ZIP；工作台可用「搜索」（默认 `Ctrl+K`）查找项目资料，打开原文并摘录，用「问 AI」（默认 `Ctrl+L`）进入会话。配置图像模型后，可从画布直接生图或在会话中确认 Agent 的生图计划。没有模型仍可使用本地工作台。见 [当前桌面操作入口](docs/operations/runbook.md#当前桌面操作入口)。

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

使用 `npm.cmd run agent:lab -- inspect` 检查实际 Context，或用 `npm.cmd run agent:lab -- scripted` 跑完六个离线场景。`live` 模式支持 `--protocol` 选择 Responses、Chat Completions、Anthropic Messages 或 Gemini，详见 [运行手册](docs/operations/runbook.md#当前桌面操作入口)、[PM-09 验证](docs/operations/pm-09-agent-lab-validation.md) 与 [GR-04 协议验证](docs/operations/gr-04-model-protocols-validation.md)。

## 文档入口

| 任务 | 入口 |
| --- | --- |
| 产品定义、功能、交互与状态 | [产品规格](docs/product/README.md) |
| 技术栈、进程、数据、Runtime、ImageService | [技术架构](docs/architecture/README.md) |
| 正式视觉（尚未定稿） | [设计](docs/design/README.md) |
| 当前运行、验证与开发进度 | [运行与开发管理](docs/operations/README.md) |
| 研究与旧 Web | [研究资料](docs/research/README.md) · [历史基线](docs/archive/README.md) |

旧 Web 在线部署按负责人确认保留，Git 自动部署已断开（Production 与 Preview）；未改动线上配置或数据。旧工程通过固定 Git 基线查阅，不在当前运行线保留第二套 Web 工程。讨论与研究背景见 [Morpho-Notes](https://github.com/Whatnamed/Morpho-Notes)。
