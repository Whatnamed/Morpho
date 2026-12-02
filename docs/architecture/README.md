# 桌面端技术架构入口

本目录定义已确认的桌面目标架构；PM-01～PM-04（桌面宿主、项目存储与命令、资产与真实资料、基础工作台与主画布）均已通过网页端最终复审（accepted），I0 本地使用里程碑已达成，其他领域功能仍按 [Program Map](../operations/program-map.md) 实施。当前运行与验证见 [运行手册](../operations/runbook.md)，旧 Web 代码及规范见 [历史基线](../archive/README.md)。产品行为以 [产品规格](../product/README.md) 为准，本文档组负责实现边界；详细 SQL Schema、API 参数按实际任务确定。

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

| 文档 | 职责 |
| --- | --- |
| [桌面工程](desktop.md) | 技术栈、进程边界、IPC、系统访问、工程组织和构建 |
| [Workspace 数据](workspace-data.md) | 领域对象、修订、关系、多视图、记忆、会话、领域命令及撤销 |
| [项目存储](project-storage.md) | SQLite、项目目录、资产、检索、文件完整性、备份与恢复 |
| [当前项目服务](project-services.md) | PM-02 的真实 Schema、领域命令、IPC 与 PM-03/04 接口 |
| [资产与真实资料](asset-services.md) | PM-03 文件索引、发布、冻结、范围读取与受限协议 |
| [Agent Runtime](agent-runtime.md) | Pi、模型、工具、Context、Skills、Session、压缩与 Agent Lab |
| [当前 Runtime 服务](runtime-services.md) | PM-06 / PM-07 已验收的真实会话、执行、三段式 Context、连续记忆、Skill、压缩与恢复边界 |
| [当前模型接入服务](model-access.md) | PM-05 的全局配置、凭证、Responses adapter 与出站代理 |
| [ImageService](image-service.md) | PM-08 已验收的视觉计划、GrsAI 异步执行、付费授权与恢复 |

状态归属由相应领域服务维护，Renderer 不拥有第二份持久化事实。共享领域命令实现原子提交与必要并发保护，图像付费执行单独维护精确的持久化任务账本；不把普通本地操作升级为通用恢复平台。验证范围见各技术章节。历史决策及研究证据保留在 [Morpho-Notes 的固定收口基线](https://github.com/Whatnamed/Morpho-Notes/tree/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2)。
