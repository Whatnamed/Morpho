# 历史基线

## v3.2 Web 完整基线

新版桌面规格整理前的完整 Web 规范基线为 [`6edb1dd`](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd)。旧版产品、架构、设计参考及历史资料不再与新版正式规范混放。当前根工程已切为桌面单一运行线；切换前的实际 Web 源码及运行说明在 [`e1d989f`](https://github.com/Whatnamed/Morpho/tree/e1d989fad51464ec1d0b9c9fe08fea47d9ff3159)。

旧 Web 按负责人确认保留在线部署与域名，Production/Preview Git 自动部署已断开；确认来源、历史生产部署记录与远端配置读取限制见[运行手册](../operations/runbook.md#旧-web-保留与隔离v01)。规范基线、切换前源码和实际线上部署状态是不同概念。旧[运行手册](https://github.com/Whatnamed/Morpho/blob/e1d989fad51464ec1d0b9c9fe08fea47d9ff3159/docs/operations/runbook.md)与[案例说明](https://github.com/Whatnamed/Morpho/blob/e1d989fad51464ec1d0b9c9fe08fea47d9ff3159/docs/operations/case-study-seed.md)仅供历史查阅，不在桌面工程继续执行旧 Web 命令。

| 资料 | 固定版本 |
| --- | --- |
| v3.2 产品规范及规则继承账本 | [product/](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/product) |
| 现行 Web 架构与决策 | [架构地图](https://github.com/Whatnamed/Morpho/blob/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/architecture/architecture.md) · [技术决策](https://github.com/Whatnamed/Morpho/blob/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/architecture/decisions.md) |
| Web 视觉设计、原型和参考组件 | [design/](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/design) |
| 原始运行与案例手册 | [operations/](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/operations) |
| 工程研究、评估、整改审计 | [research/](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/research) |
| 更早 v1/v2 产品定义 | [archive/](https://github.com/Whatnamed/Morpho/tree/6edb1ddc0d98d533802cb91ebb65d19110267ddd/docs/archive) |

本地可用 `git show 6edb1dd:路径` 查阅原始文件，不需要维护另一套实时历史副本。

## 2026-11-19 整改前基线及历史验收

2026-11-19 工程整改前的 Web 基线为 `d55062e7fcdc5dfe0f12b08e43523bee7223dac6`。可在本地用 `git show d55062e:路径` 查阅当时的文档、脚本和原始证据。

| 主题 | 当时的记录 |
| --- | --- |
| M3–M9、Runtime B 迁移至 A+、历次 ADR | [架构目录](https://github.com/Whatnamed/Morpho/tree/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/docs/architecture) |
| P0–P7 整改与验收 | [Program Map](https://github.com/Whatnamed/Morpho/blob/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/docs/operations/remediation-program-map.md) · [P7 最终处置](https://github.com/Whatnamed/Morpho/blob/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/docs/operations/p7-aggregate-disposition.md) |
| 性能采样、冻结实验与结果 | [运行手册](https://github.com/Whatnamed/Morpho/blob/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/docs/operations/runbook.md) · [证据](https://github.com/Whatnamed/Morpho/tree/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/docs/operations) · [执行脚本](https://github.com/Whatnamed/Morpho/tree/d55062e7fcdc5dfe0f12b08e43523bee7223dac6/scripts) |
| 本次工程审查 | [Codex 报告及附录](https://github.com/Whatnamed/Morpho/tree/c4770f3d73e8654e322b814ecf15783f1428dcf6/temp/reviews/next-generation-readiness/codex) · [Gemini 报告及附录](https://github.com/Whatnamed/Morpho/tree/ebc3f19ccd6d7fea243ef315698fdbc93888a915/temp/reviews/next-generation-readiness/gemini) |

P7 整体停在 `deferred / incomplete baseline`。部分子阶段已验收，L4 人工验收未执行。历史记录保留各自的执行版本和结果。
