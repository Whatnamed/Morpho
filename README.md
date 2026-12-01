# Morpho

Morpho 面向产品与工业设计前期、概念设计和视觉迭代，以 Design Agent、工作画布及本地资料支持研究、方案比较和交付。

当前根工程为 **Electron 桌面工程**。PM-01 已通过网页端复审（accepted）：真实 Main / 沙盒 Preload / React Renderer / utilityProcess 后端及 Windows 打包、窄 IPC、状态与重连。PM-02 项目存储与共享领域命令也已 accepted；PM-03 资产与真实资料服务已通过网页端最终复审（accepted），见[接口说明](docs/architecture/asset-services.md)；画布、模型接入等按 [Program Map](docs/operations/program-map.md) 后续任务实施；正式视觉另定。

## 开发与验证

Windows x64 优先；使用 Node.js 24 和 npm（最低 Node 22.19.0）。无需旧 Web 登录、Supabase、Provider 密钥或在线服务即可启动。

```powershell
npm.cmd ci
npm.cmd run dev
```

`dev` 打开真实 Electron 窗口。当前界面显示真实后端连接及运行版本，可在断连后重新连接。PM-02 项目目录、SQLite 与共享领域命令已通过网页端最终复审（accepted）；临时项目入口可新建、打开、原地初始化、编辑主题卡、撤销及关闭重开，见[运行手册](docs/operations/runbook.md#pm-02-项目操作与验证)。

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

## 文档入口

| 任务 | 入口 |
| --- | --- |
| 产品定义、功能、交互与状态 | [产品规格](docs/product/README.md) |
| 技术栈、进程、数据、Runtime、ImageService | [技术架构](docs/architecture/README.md) |
| 正式视觉（尚未定稿） | [设计](docs/design/README.md) |
| 当前运行、验证与开发进度 | [运行与开发管理](docs/operations/README.md) |
| 研究与旧 Web | [研究资料](docs/research/README.md) · [历史基线](docs/archive/README.md) |

旧 Web 在线部署按负责人确认保留，Git 自动部署已断开（Production 与 Preview）；未改动线上配置或数据。旧工程通过固定 Git 基线查阅，不在当前运行线保留第二套 Web 工程。讨论与研究背景见 [Morpho-Notes](https://github.com/Whatnamed/Morpho-Notes)。
