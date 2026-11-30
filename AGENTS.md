# Morpho 项目约定

默认简体中文；代码、文件名与技术标识保持英文。按任务选择文档，不要求全文加载。

| 工作 | 依据 |
| --- | --- |
| 新版桌面产品与 UX | [产品规格](docs/product/README.md) 中对应模块；正式视觉由负责人定案 |
| 新版架构、实现准备 | [技术架构](docs/architecture/README.md) 中对应领域 |
| 开发路线、任务拆分与依赖 | [Program Map](docs/operations/program-map.md)：总体规划已确认，具体实施按任务授权开展 |
| 新版 UI | [设计入口](docs/design/README.md)；视觉未定时允许真实工程内基础临时 UI |
| 维护现行 Web | [固定 Web 基线](docs/archive/README.md)及当前源码、[Web 运行手册](docs/operations/runbook.md) |
| 研究、历史决策理由 | [研究索引](docs/research/README.md)、[Morpho-Notes](https://github.com/Whatnamed/Morpho-Notes) |

## 实施边界

- 新版目标规格与总体开发规划已确认，全部开发任务仍待实施；具体实施按任务授权开展，范围以 Program Map 及当前任务为依据。区分当前真实代码、目标架构、待验证事项及候选功能，不依据旧 Web 文档覆盖新版规则。
- 画布布局与对象事实分离；普通复制独立编辑；共享领域命令负责真实写入、并发保护与必要撤销。用户负责关键设计与产品取舍，外部付费执行需要实际授权。现行 Web 的认证、额度与执行权限仍由服务端校验，密钥不暴露给客户端。
- 完整履行当前任务，不为假想需求增加抽象、兼容层、审计或测试平台；保留必要的保存、权限、事务、恢复和安全保护。修改领域行为、身份、持久化、授权或接口时验证受影响路径。现行 Web 日常命令为 `npm run lint`、`npm run typecheck`、`npm test`，浏览器行为使用 `npm run test:e2e:build`；新版命令在实际工程中确定。

## 文档与 Git

- 产品行为归 `docs/product/`，实现边界归 `docs/architecture/`，视觉规则归 `docs/design/`，运行与开发进度归 `docs/operations/`；源码与有效测试证明实际实现。稳定主题名、小写英文与连字符；单份正式规格通常不超过约 300 行，按职责拆分，不削减必要行为或重复维护规则账本。临时计划放在忽略的 `temp/prompts/`。Notes 保留讨论理由，不作为第二套正式规格。
- 使用独立任务 branch，保护已有修改。普通串行工作使用主工作树 `D:\Morpho`；明确并行或保留现场时在 `D:\Morpho-Worktrees\<task-or-branch>` 建额外 worktree。按本次授权提交、推送、验收和合并。
