# Morpho

Morpho 面向产品与工业设计前期、概念设计和视觉迭代，以 Design Agent、工作画布及本地资料支持研究、方案比较和交付。

**当前可运行代码仍为 v3.2 Web 工作台。** 新版桌面产品、技术架构及 [Program Map](docs/operations/program-map.md) 总体开发规划已确认，全部开发任务待实施，具体实施按任务授权开展；正式视觉另定。

## 文档入口

| 任务 | 入口 |
| --- | --- |
| 新版产品定义、功能、交互与状态 | [产品规格](docs/product/README.md) |
| 新版技术栈、数据、Runtime、ImageService | [技术架构](docs/architecture/README.md) |
| 新版视觉设计（尚未完成） | [设计](docs/design/README.md) |
| 当前运行、验证与维护 | [运行与维护](docs/operations/README.md) |
| 研究与历史 Web 规范 | [研究资料](docs/research/README.md) · [历史基线](docs/archive/README.md) |

## 运行现有 Web 版本

使用 Node.js 24（与现行 CI 一致）和 npm。复制 `.env.example` 为 `.env.local`，只体验本地画布时设置 `MORPHO_AUTH_REQUIRED=false`。

```sh
npm ci
npm run dev
```

打开 [localhost:3000](http://localhost:3000)。首次打开载入内置案例。AI 请求使用现行服务端 Supabase 和 Provider 配置；离线 Agent Lab 见 [Web 运行手册](docs/operations/runbook.md)。新版工程命令以实际实现为准。

讨论与研究背景见 [Morpho-Notes](https://github.com/Whatnamed/Morpho-Notes)，正式目标规格以本仓库为准。
