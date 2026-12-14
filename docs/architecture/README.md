# 桌面端技术架构入口

本目录定义桌面端架构边界与现行服务契约，分为稳定领域模型/架构原则与具体后端服务实现两层。任务进度、验收证据与后置边界统一见 [Program Map](../operations/program-map.md) 与 [全局审查整改 Map](../operations/morpho-global-review-remediation-map-2026-12-12.md)，运行与命令见 [运行手册](../operations/runbook.md)，旧 Web 资料见 [历史基线](../archive/README.md)。产品行为以 [产品规格](../product/README.md) 为准；精确 SQL DDL、IPC 列表与请求超时以源码唯一来源为准，不在文档重复手抄。

```mermaid
flowchart TB
  UI["Renderer / React + React Flow + Konva"] <--> PRE["Electron Main / Preload"]
  PRE <--> BE["utilityProcess / Node 后端"]
  BE <--> AG["Agent Harness / Pi Core"]
  BE <--> IMG["ImageService"]
  AG --> IMG
  BE <--> WS["Workspace / Projects / Session / Memory"]
  AG --> WS
  IMG --> WS
  WS --> DATA["Storage / SQLite + 本地文件"]
  BE --> DOC["Documents / Export"]
  DOC --> DATA
```

| 文档 | 职责（不变量 / 服务实现分工） |
| --- | --- |
| [桌面工程](desktop.md) | 技术栈、进程与多窗口边界、单入口沙盒 Preload、HTML 隔离预览、真实目录组织与构建 |
| [Workspace 数据](workspace-data.md) | 逻辑数据模型、对象/修订/血缘/演进/记忆/会话/探索/矩阵/交付不变量与撤销语义 |
| [项目与 Workspace 服务](project-services.md) | `ProjectService` / `WorkspaceService` 契约、连接/断连与多窗归属、OCC/历史身份/保存故障/抢救与矩阵投影刷新 |
| [项目存储](project-storage.md) | 每项目 SQLite 底座、开放目录与文件所有权、按需固化、FTS5 检索、导出与备份格式及迁移触发条件 |
| [资产与真实资料](asset-services.md) | `AssetService` / `ResourceFiles` 运行边界、扫描与发布、文档 worker、`dismissMissing` 与 `morpho-asset://` 协议 |
| [Agent Runtime](agent-runtime.md) | Pi Core 集成硬规则、三段式 Context、三档 `PolicyGate`、双通道结果、轻恢复与 Agent Lab 架构边界 |
| [Runtime 服务](runtime-services.md) | `AgentRuntime` / `AppPreferencesService` / `MemoryService` / `SkillService` 服务契约、工具分组、预算与预压缩 |
| [模型与出站服务](model-access.md) | 四类对话协议适配、凭证绑定、出站代理、Tavily 联网与原始用量边界（含离线/真网验证边界） |
| [统一 ImageService](image-service.md) | GrsAI 与 fal Queue 接入、扩图几何与语义命名、独立付费账本与恢复（含离线/真网验证边界） |

状态归属由相应领域服务维护，Renderer 不拥有第二份持久化事实。共享领域命令实现原子提交与必要并发保护，图像付费执行单独维护精确的持久化任务账本；不把普通本地操作升级为通用恢复平台。验证范围见各技术章节。历史决策及研究证据保留在 [Morpho-Notes 的固定收口基线](https://github.com/Whatnamed/Morpho-Notes/tree/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2)。
