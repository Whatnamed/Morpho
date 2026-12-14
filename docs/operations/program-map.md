# Morpho 桌面端 Program Map

> 2026-12-14 · 总体工程规划已确认。M0（PM-01～PM-09、M0-Fix-01～03）、V1 工程主干（PM-10～PM-22）、V2 工程功能（PM-24～PM-30）、[阶段复审整改](v1-stage-review-validation.md)及[全局审查整改 Map](morpho-global-review-remediation-map-2026-12-12.md) 的 GR-01～07（含 GR-07a/b）均已通过网页端最终复审（accepted）。**I0 本地闭环与 I1 Agent 和图像闭环已达成**；I2 与 I3 的工程功能已交付，但整体产品/设计里程碑尚未达成——正式视觉定案、PM-23 专业设计质量/真实项目验收及真网模型/平台人工验收仍待完成。GR-08 正在提交收口复审。
> 原始规划基线：Morpho [`e62c562`](https://github.com/Whatnamed/Morpho/commit/e62c562abae517df3d5dd93410e1a16c431447de)，Notes [`7b84785`](https://github.com/Whatnamed/Morpho-Notes/commit/7b847851fe7d6800e4d171d2187d74d11e9d6aa3)。

## 使用与维护

阶段复审后的 GR-01～08 见[全局审查整改 Map](morpho-global-review-remediation-map-2026-12-12.md)。

产品行为以 [产品规格](../product/README.md) 为准，实现边界以 [技术架构](../architecture/README.md) 为准；分期沿用 [初步路线](https://github.com/Whatnamed/Morpho-Notes/blob/7b847851fe7d6800e4d171d2187d74d11e9d6aa3/drafts/2026-11-30-desktop-development-roadmap.md)。本文负责工作分配、依赖和进度，不复制全部交互规则，不替代任务开展时的 Implementation Plan。

- 编号稳定，不表示严格执行顺序。任务开始时在标题后补状态、责任人和 Plan/PR 链接；完成时保留一条验证证据链接。未标状态的仍为待实施；拆分使用原编号后缀，调整分期时说明依赖原因，不让已确认需求消失。
- 每项范围包含对应规格的正常、空、失败、冲突及恢复行为，也包含 UI、领域命令、持久化、Agent 工具的实际调用方；不把「后端完成」当整项功能完成。尚未建设的入口由后续指定任务接入。
- 「主要依赖」是可开工的前置能力；分号后的接入项可并行准备，但相关完成标准须联合验证。基础已做而必需调用方未接通时标「待集成」，由新增入口的任务负责接入，共享服务负责人配合；未来版本入口不阻塞当前版本已完整的范围。
- 只为即将开展的任务细化 API、Schema、文件清单及测试。简单任务直接执行 Prompt，复杂任务再写 Plan；临时 Plan 放 `temp/prompts/`，长期结果留 PR、有效测试和运行手册，不另建规则账本。
- M0/V1/V2 是优先级，不设日期或额外阶段审批。集成节点是可运行使用链的描述，由当批任务共同完成，不另起一轮全量验收。

## 总体路线与集成节点

采用**同仓库重建桌面主干、按消费者萃取成熟能力、逐条使用链集成**。Electron/electron-vite/electron-builder、React Flow、Konva、Pi、SQLite 的方向不重选。Windows 优先；真实工程内使用基础临时 UI，正式视觉由负责人管理，功能 Agent 按交付的视觉规范接入自身模块，不承担视觉定案。

| 节点 | 任务归属与可用链路 | 工程推进方式 |
| --- | --- | --- |
| I0 · 本地闭环（已达成） | M0：PM-01～04 均已 accepted。创建项目 → 导入图片/PDF → 画布编辑 → 关闭重开，真实文件与内容均保留 | 已在开发态及 Windows 打包产物验收，PM-04 基线 [`3604bc2`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) / [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315) |
| I1 · Agent 与图像闭环（已达成） | M0：PM-05～09 均已 accepted。读取真实资料 → 主题卡 → 连续记忆 → 授权生图 → 保存与重开；Lab 调同一内核 | [PM-08 图像生成与恢复验收](pm-08-image-validation.md) · [PM-09 同核 Lab 与真实 Responses 验收](pm-09-agent-lab-validation.md) |
| I2 · 日常设计工作台（V1 · 工程主干已交付，整体验收待定） | PM-10～22 及 GR-01～07 已 accepted；PM-23 后置。多项目/多会话 → 阅读摘录 → 发散筛选 → 局部迭代/同步比较 → 成品图、文案、素材输出 → 备份恢复的工程链已可运行 | 正式视觉定案与 PM-23 真实项目设计质量尚未验收，不据此宣称 I2 完整产品目标已达成 |
| I3 · 完整已确认产品（V2 · 工程功能已交付，整体验收待定） | PM-24～30 及 GR-01～07 已 accepted。演进追溯、矩阵补图、演示与完整交付、HTML 轻改、多窗口及低频管理工程能力已就绪 | 依赖 I2 正式视觉与 PM-23 专业质量验收，及真网 Provider/自由扩图与平台人工验收 |

```mermaid
flowchart LR
  A[PM-01 桌面宿主] --> B[PM-02 项目与命令]
  B --> C[PM-03/04 素材与画布 · I0]
  A --> D[PM-05 模型与凭证]
  C --> E[PM-06/07 Runtime 与 Context]
  D --> E
  C --> F[PM-08 ImageService]
  D --> F
  E --> G[PM-09 Lab · I1]
  F --> G
  G --> H[PM-10～23 日常设计链 · I2]
  H --> I[PM-24～30 完整产品 · I3]
```

图表示主干，细粒度依赖见任务；V1 中只依赖 I0 的工作可提前开展，不必等整个 M0 完成。

## 现有工程处置

PM-01 已将根工程从旧 Next.js/tldraw/Supabase Web 工程切换为 `main/preload/renderer/backend/shared` 单一 Electron 桌面运行线，旧入口、构建配置、226 个旧源码测试及 Ubuntu Web CI 均已退役；旧源码与 Web 规范通过[固定 Git 基线](../archive/README.md)（`e1d989f` / `6edb1dd`）保留，不长期留存 `legacy/` 兼容层。负责人已确认旧 Web 在线部署保留并断开 Production/Preview Git 自动部署，详见[运行手册](runbook.md#旧-web-保留与隔离v01)。

V1/V2 实施过程中已按真实消费者从历史基线选择性萃取所需纯逻辑（不整体平移旧状态或 UI），设计方法内容在 PM-17 转为内置 Skill 种子后由 PM-23 按真实项目深化：
- 文本分段/PPTX 顺序与解析防护（`documentParsing.ts`）→ PM-13/14 已落地
- 纯几何/尺寸与快捷键焦点规则（`canvasPlacement.ts`、`workspaceShortcuts.ts`）→ PM-11/18/20 已落地
- ZIP 预算与路径拒绝规则（`boundedZip.ts`）→ PM-21/22 已落地（旧 JSON 备份导入器不迁入）
- 设计方法内容（`designMethodPack.ts`）→ PM-17 已建内置种子，PM-23 深化调优

## M0：真实桌面工程原型

M0 全部任务（PM-01～PM-09）及工程整改批次（M0-Fix-01～03）均已通过网页端最终复审（accepted），**I0 与 I1 均已达成**。详细逐项验收证据见 [M0 阶段验收记录](m0-validation.md) 及 PM-08/09 专题验收文档。

### PM-01｜桌面工程、进程与系统边界 — accepted
- **范围与依赖**：根工程切换为 Electron + utilityProcess + 沙盒 CJS Preload、窄 IPC、单实例、资产协议框架、退出/断连反馈与 Windows CI；无前置功能依赖。
- **验收证据**：基线 [`a1f7bf5`](https://github.com/Whatnamed/Morpho/commit/a1f7bf520bb459821ef0f2f398e5927c693416bf) · [CI 46534532679](https://github.com/Whatnamed/Morpho/actions/runs/46534532679) · [PM-01 验证证据](m0-validation.md#pm-01-验证证据)

### PM-02｜项目存储与共享领域命令 — accepted
- **范围与依赖**：普通目录与 `.morpho` 身份、目录索引、每项目单写 SQLite（WAL/FULL/外键）、不可变修订与实体 OCC、短事务、提交通知、有界撤销、顺序迁移与抢救导出；依赖 PM-01。
- **验收证据**：基线 [`8791b0f`](https://github.com/Whatnamed/Morpho/commit/8791b0f6b3b5f699d86681058059e8ce992782f6) · [CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668) · [项目服务](../architecture/project-services.md) · [V01–V13 验证](m0-validation.md#pm-02-项目操作与验证)

### PM-03｜资产管线与真实资料读取底座 — accepted
- **范围与依赖**：目录扫描、导入 `sources/`、先文件后 DB、按需缩略图/原图协议、临时冻结与永久快照、PDF 原页文本/扫描页栅格化与 Markdown 段落读取；依赖 PM-01/02。
- **验收证据**：基线 [`46761bd`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e) · [CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313) · [资产服务](../architecture/asset-services.md) · [验收与修复](m0-validation.md#pm-03-资产与资料验证)

### PM-04｜基础工作台与主画布闭环 — accepted（I0 达成）
- **范围与依赖**：最小首页与 React Flow 主画布、图片/文档/主题卡/链接、导入/拖放/粘贴、选择/移动/等比缩放、双击编辑、移出摆放、共享撤销、视口恢复与基础显式问 AI；依赖 PM-02/03，形成 I0。
- **验收证据**：基线 [`3604bc2`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) · [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315) · [工作台验证](m0-validation.md#pm-04-工作台与主画布验证)

### PM-05｜模型接入、凭证与基础配置 — accepted
- **范围与依赖**：全局配置、BYOK/safeStorage、ModelProfile、默认角色、pi-ai Responses 接入、系统/手动代理及 V08 实测（AiJWS `gpt-6-sol` 6 次授权请求与实机 Windows 代理）；依赖 PM-01。
- **验收证据**：离线 [`39cb286`](https://github.com/Whatnamed/Morpho/commit/39cb286c817ad7f4ba3441a3ae4a23c897c8a218) / [CI 46597512029](https://github.com/Whatnamed/Morpho/actions/runs/46597512029)；V08 终审 [`fea38f7`](https://github.com/Whatnamed/Morpho/commit/fea38f7ccef4a80848bee631db05eaa8cf94d25a) / [CI 46636556098](https://github.com/Whatnamed/Morpho/actions/runs/46636556098) · [模型接入服务](../architecture/model-access.md) · [V08 实测](m0-validation.md#pm-05-模型接入验证)

### PM-06｜Pi Runtime、Session 与执行控制 — accepted
- **范围与依赖**：纯 Node Runtime、工具双通道与 Tier 0/1/2、独立多 Session 与串行控制、stream/steer/stop、消息持久化、Compaction、轻量中断恢复与画布写工具；依赖 PM-02/03/05。
- **验收证据**：基线 [`bb326f9`](https://github.com/Whatnamed/Morpho/commit/bb326f9926220afe49b73c0edd92822151b33a69) · [CI 46622234089](https://github.com/Whatnamed/Morpho/actions/runs/46622234089) · [Runtime 服务](../architecture/runtime-services.md) · [PM-06 验证](m0-validation.md#pm-06-runtime-与-session-验证)

### PM-07｜有效 Context、连续记忆与 Skill 读取 — accepted
- **范围与依赖**：三段式 Context 装配、每步最新项目事实与冻结输入并存、按需资料与像素读取及预算反馈、连续记忆与独立撤销、四类来源 Skill 作用域与按需读取；依赖 PM-03/06。
- **验收证据**：基线 [`27325d9`](https://github.com/Whatnamed/Morpho/commit/27325d981ba5929db570ff245f1c041414bdacdf) · [CI 46655938188](https://github.com/Whatnamed/Morpho/actions/runs/46655938188) · [Runtime 服务](../architecture/runtime-services.md) · [PM-07 验证](m0-validation.md#pm-07-context连续记忆与-skill-验证)

### PM-08｜统一 ImageService 与早期接口实测 — accepted
- **范围与依赖**：冻结计划/用途/授权、Operation/Slot/Attempt、独立后台生图与逐槽物化、原任务查询恢复、画布快速生成与 Agent 确认，及 GrsAI 国内节点 4 次真实实测（L1–L4）；依赖 PM-02/03/05/04/06/07。
- **验收证据**：基线 [`f64d29c`](https://github.com/Whatnamed/Morpho/commit/f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0) · [CI 46828848678](https://github.com/Whatnamed/Morpho/actions/runs/46828848678) · [PM-08 图像验证与样图](pm-08-image-validation.md)

### PM-09｜同核 Agent Lab 与调试入口 — accepted（I1 达成）
- **范围与依赖**：直调桌面后端内核的 `inspect/scripted/live` CLI、隔离 fixture 与回环 Provider、默认关闭的脱敏调试记录，及 AiJWS 3 次真实 Responses 请求实测（8,424 tokens）；依赖 PM-06～08，形成 I1。
- **验收证据**：实现 [`0ca4422`](https://github.com/Whatnamed/Morpho/commit/0ca4422ca416174d5530b51efd25caa2a65389b3) · [V08 证据 `7c5b43a`](https://github.com/Whatnamed/Morpho/commit/7c5b43a370223c45b9728bd1df1a47f75bf4adcb) · [CI 46843454698](https://github.com/Whatnamed/Morpho/actions/runs/46843454698) · [PM-09 验证记录](pm-09-agent-lab-validation.md)

### M0-Fix-01｜本地保存、退出与资产路径定点整改 — accepted
- **范围与证据**：覆盖关闭与退出未保存汇总、坏目录故障与后台图像抢救定位及 Windows 大小写同名重导。[实现 `8f36191`](https://github.com/Whatnamed/Morpho/commit/8f3619179f0b50426f144be711de0604d883c71b) · [CI 46880777614](https://github.com/Whatnamed/Morpho/actions/runs/46880777614) · [F01～F05 验证](m0-validation.md#m0-fix-01-验证)

### M0-Fix-02｜会话压缩与项目记忆预算定点整改 — accepted
- **范围与证据**：解除历史图像提案对会话压缩的阻塞，按最终模型输入估算裁剪长记忆，为 `memory_read` 增加版本与范围补读。[实现 `305450b`](https://github.com/Whatnamed/Morpho/commit/305450ba1824703a44295ee5ccaeded26c5cd930) · [CI 46886395953 #2](https://github.com/Whatnamed/Morpho/actions/runs/46886395953/attempts/2) · [F01～F05 验证](m0-validation.md#m0-fix-02-验证)

### M0-Fix-03｜图像任务观察结束与原任务恢复 — accepted
- **范围与证据**：轮询到上限时保留已提交回执与远端最后状态，画布与会话提供「继续查询原任务」入口。[实现 `eb87443`](https://github.com/Whatnamed/Morpho/commit/eb87443ce9413b08ed0f70e6b766216a180a6fad) · [CI 46892842433](https://github.com/Whatnamed/Morpho/actions/runs/46892842433/attempts/1) · [F01～F04 验证](m0-validation.md#m0-fix-03-验证) · [批次集成验收](m0-validation.md#m0-工程整改批次集成验收)

## V1：可用于真实工业设计项目的工作台

### PM-10｜首页、多项目标签与项目管理 — accepted
- **目标/范围**：固定主页、标签排序/切换/批量关闭/后台提示、项目搜索排序/网格列表/置顶归档、名称封面、路径重定位、新建默认父目录、原地初始化、`.morpho` 文件关联；概况/项目指令设置、新模型示例项目。
- **验收证据**：原地初始化在建库前检查布局占位。[PM-10 验证记录](pm-10-desktop-projects-validation.md) 保留 Schema 7、主页、标签、项目管理、系统入口和三项定点修复证据。[原验收 CI 46933553735](https://github.com/Whatnamed/Morpho/actions/runs/46933553735) · [最终实现 `f0813f1`](https://github.com/Whatnamed/Morpho/commit/f0813f1b91a2813833b1510c59e50cb43589f9ab) · [最终 Windows CI 46934903678](https://github.com/Whatnamed/Morpho/actions/runs/46934903678)
- **待人工验收**：Windows 当前账户的候选程序注册、`.morpho` 默认应用选择及资源管理器冷启动和运行中双击。[人工验收步骤](pm-10-desktop-projects-validation.md#windows-文件关联人工验收)
- **主要依赖**：PM-02/04；关闭运行任务接 PM-06/08；复制/备份按钮由 PM-22 提供同一命令。
- **完成标准**：多项目切换保留现场和后台任务、重复打开聚焦已有项目；目录缺失可重关联，重命名不移动磁盘；删除确认实际目录并进入系统回收站；首次示例为独立可编辑副本，重建不覆盖用户项目。

### PM-11｜主画布组织、对象详情与公共交互 — accepted
- **验收证据**：[Implementation Plan](https://github.com/Whatnamed/Morpho-Notes/blob/298b0f7edc2b6d12f192cfa9578bc5f52052c1c0/drafts/2026-12-03-pm-11-implementation-plan.md) · [主体实施及定点修复验收记录](pm-11-workspace-canvas-validation.md) · [最终实现 `37bd428`](https://github.com/Whatnamed/Morpho/commit/37bd4288ae4ec8d39fb35093c331076108a45a05) · [最终 Windows CI 47075226764 第 2 次通过](https://github.com/Whatnamed/Morpho/actions/runs/47075226764/attempts/2)
- **目标/范围**：补齐五类节点（含已有交付文件的卡片/隔离预览）、独立复制、分区/叠卡、隐藏/移出、锁定/层级、吸附/整理、多选菜单；对象详情、可选路线/视角/CMF/轮次属性、真实来源/记忆关联与临时关系线；焦点/Esc/返回历史。
- **实施时处理**：批量动作上限、工作台焦点与重复的画布查询。
- **主要依赖**：PM-04/07；交付区由 PM-26 接入同一分区能力，预览与同步看图接 PM-20。
- **完成标准**：复制独立编辑但共享不变资产，分区含隐藏成员且 Alt 只移框，叠卡不表达采纳；详情与菜单按对象适用，输入/浮层不误操作背景；HTML 预览使用隔离 session、无工作台 Preload、仅访问本交付附件。

### PM-12｜资源、文件变更、隐藏与回收站 — accepted
- **实施与验证**：[资源验证](pm-12-resources-validation.md)。
- **目标/范围**：内容/真实文件两页、筛选排序拖放、基础文件操作、外部新增/修改/缺失的补扫和采用新版/重新关联；隐藏原位恢复，文件/非文件回收站、恢复和显式永久清理。
- **实施时处理**：旧扫描结果覆盖较新文件状态的问题。
- **主要依赖**：PM-03/11；引用保护接 PM-08，随后对 PM-19/21/22/26 的实际引用扩展。
- **完成标准**：目录发现不自动上画布；已有内容再次普通放置独立编辑；移出不删内容，隐藏不进默认 AI 语境；清理保护活动引用、任务、撤销及导出，不删除项目外文件；外部覆盖后不虚构旧字节。

### PM-13｜完整阅读器、Office 与摘录 — accepted
- **实施与验证**：[完整阅读器验证](pm-13-document-reader-validation.md)。最终复审接受 [`d51e349`](https://github.com/Whatnamed/Morpho/commit/d51e34952d9d48492392892706f889943aa85961)，其实现 [`24b2c08`](https://github.com/Whatnamed/Morpho/commit/24b2c086cbbc1088318c4d317d064d5c0e861d6c) 的 [Windows Quality 47341891679](https://github.com/Whatnamed/Morpho/actions/runs/47341891679) 完整通过。Windows 默认应用选择及 Explorer 双击仍由 PM-10 人工验收。
- **目标/范围**：PDF 原版页面/目录缩略图/页内搜索/阅读位置、文本视图、分屏/全屏；DOCX/PPTX 按实际段落/章节读取；文字与区域截图摘录、来源反跳、当前/范围/全文问 AI。
- **主要依赖**：PM-03/07/11；复用同一 Documents 读取服务，搜索定位由 PM-14 接入。
- **完成标准**：扫描页可视觉读取、高清截图来源正确；长文按真实覆盖反馈，Office 不伪造页码；摘录落画布但不抢视口，回原文与画布定位分开；缺失/解析失败可外部打开或重新关联。

### PM-14｜项目检索与统一定位 — accepted
- **目标/范围**：`Intl.Segmenter + FTS5` 增量可重建索引、有限子串补充、Ctrl+K 六类结果/分类去重/命令入口；索引对象、分区、文件正文、记忆以及已出现的探索/交付内容。
- **主要依赖**：PM-02/03/07/11；PM-13 提供页/段定位，PM-19/26/27 各自产出接入索引与导航。
- **完成标准**：真实中文设计短词及混合词可找到正确内容/范围；未索引文件仍可见可读；默认不混其他会话流水；隐藏/移出结果可找回，跨区定位可返回且不写项目事实。
- **实施与验证**：[PM-14 实施验证](pm-14-project-search-validation.md)。网页端最终复审接受 [`d53ab88`](https://github.com/Whatnamed/Morpho/commit/d53ab88455b282298f39574793227eb9c3f37ab2)，其实现 [`c56a9fa`](https://github.com/Whatnamed/Morpho/commit/c56a9fa564c945d049ed4dd1b295643c24b20896) 的 [Windows Quality 47364555556](https://github.com/Whatnamed/Morpho/actions/runs/47364555556) 完整通过，覆盖搜索、实际版本、定位及摘录。正式视觉及 PM-10 Windows 默认应用选择、资源管理器双击仍由负责人验收。

### PM-15｜完整 AI 会话工作体验 — accepted
- **目标/范围**：自由浮窗/吸附/半屏/全屏、会话命名搜索删除、独立草稿/滚动/输入附件、多图用途、模型与思考切换、上下文指示、过程/来源/Skill 反馈、会话内查找、付费确认与逐槽结果、IME 与补充/停止。
- **主要依赖**：PM-06～08、PM-11、PM-13/14；PM-17/18/19 的显式带入入口随各任务接入。
- **完成标准**：布局/会话切换不丢草稿、输入和运行；阅读历史不抢滚动，后台完成不抢视口；会话删除保留产物及必要来源存根；无模型或冲突时保留现场；直接生成不重复确认。
- **实施与验证**：[PM-15 会话工作体验验证](pm-15-ai-conversation-validation.md)。网页端最终复审接受 [`0a196f7`](https://github.com/Whatnamed/Morpho/commit/0a196f7313633f8a92ee7b880dfeac4bca3e4d60)，其最终受测实现 [`7a0a49c`](https://github.com/Whatnamed/Morpho/commit/7a0a49c656f60185272ad4ac46c7a4c0f5a4c302) 的 [Windows Quality 47444162281](https://github.com/Whatnamed/Morpho/actions/runs/47444162281/attempts/1) 完整通过（Vitest 171/171、Electron dev 1/1、built 27/27、packaged 27/27），覆盖附件采用版来源与超默认轮次历史位置锚点恢复。正式视觉及 PM-10 Windows 默认应用选择、资源管理器双击仍由负责人验收。

### PM-16｜常用设置、联网与模型管理 — accepted
- **目标/范围**：独立全局设置窗、服务商/模型列表与手填 ID、测试连接、能力档案、默认角色/辅助模型/自定义指令；设备导航/发送偏好、高频快捷键与冲突、网络代理、启用的搜索服务与链接原文读取工具、默认项目目录、调试开关/日志入口。
- **付费操作**：影响原连接的修改前读现有图像账本，提示未取回结果及无法核对的项目。
- **主要依赖**：PM-05/07/10；PM-11/13/15/18 等消费者接同一配置，低频偏好由 PM-30 补齐。
- **完成标准**：配置可重开恢复，删除默认模型要求重新选择、不静默替换；会话覆盖不改全局；模型/图像/搜索及链接读取均遵循代理；未配置的联网工具不提供给 Agent，网页内容不扩大权限；设置窗关闭回原现场。
- **实施与验证**：[PM-16 设置与联网](pm-16-settings-and-network-validation.md)。网页端最终复审接受 [`a8eea1d`](https://github.com/Whatnamed/Morpho/commit/a8eea1dfbca87c3ae91eba86134e5dda71391131)，最终受测实现 [`2b2272d`](https://github.com/Whatnamed/Morpho/commit/2b2272d1de680c74172cef332f4a81b5f7661bb4) 的 [Windows Quality 47493950770](https://github.com/Whatnamed/Morpho/actions/runs/47493950770/attempts/2) 完整通过（Vitest 172/172、Electron dev 1/1、built 29/29、packaged 29/29）。正式视觉及 PM-10 Windows 默认应用选择、资源管理器双击仍由负责人验收。

### PM-17｜基础 Skill 管理与方法种子 — accepted
- **目标/范围**：内置/我的/外部目录/项目来源、挂载/解除、搜索预览/参考文件、新建/复制/删除、启停、全局继承与项目覆写、热重载/刷新及聊天显式选用；旧有效方法按需转内置种子。
- **主要依赖**：PM-07/10；管理与会话共用有效集合，完整就地编辑留 PM-29。
- **完成标准**：项目 Skills 显式启用、无跨 Agent 目录偷扫，同用途副本不重复生效；卸载挂载不删外部文件；只注入名称描述并按需读正文，实际 Skill 读取可观察；种子不恢复固定阶段流程。
- **实施与验证**：[PM-17 Skill 管理](pm-17-skill-management-validation.md)。网页端最终复审接受 [`802daf3`](https://github.com/Whatnamed/Morpho/commit/802daf3d32263a253f5313d02c98c15dc961a3d1)，最终受测实现 [`2a42b24`](https://github.com/Whatnamed/Morpho/commit/2a42b242b1c6a13b493dc6ddfad169ff88762de4) 的 [Windows Quality 47518952127](https://github.com/Whatnamed/Morpho/actions/runs/47518952127/attempts/1) 完整通过（Vitest 179/179、Electron dev 1/1、built 30/30、packaged 30/30）。系统文件关联使用测试替身；实际编辑器体验、正式视觉及方法的真实项目效果仍按验收记录保留。

### PM-18｜完整图像编辑器与快速生图 — accepted
- **目标/范围**：Konva 原图像素坐标、画笔/橡皮/框选/套索及组合选区、批注、非破坏裁剪/90°旋转/镜像/局部提取、显式扩图；直接生成/优化指令/问 AI、参数参考图、A/B、胶片条及可选保留未选区域；补齐快速生图浮层。
- **主要依赖**：PM-03/07/08/11；多变体未放置项接 PM-19，导航偏好接 PM-16。
- **完成标准**：原分辨率 Mask/引导图与方向变换一致；本地调整零生图调用，AI 新图不覆原图；编辑器独立撤销，退出不停止后台；单图自动落地、多图未选项可找回；所用接口实测未满足时明确限制，不丢弃选区。
- **实施与验证**：[PM-18 图像编辑器与快速生图](pm-18-image-editor-validation.md)。网页端最终复审接受 [`4cd292e`](https://github.com/Whatnamed/Morpho/commit/4cd292e57997a4b34548ecdc96ba39a554eff3a5)，最终受测实现 [`bf898ec`](https://github.com/Whatnamed/Morpho/commit/bf898ece670bf8ea1b6e4a9bfa45d9cd5a1f56ba) 的 [Windows Quality 47529239549（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/47529239549/attempts/2) 完整通过（Vitest 186/186、Electron dev 1/1、built 30/30、packaged 30/30）。真实付费调用为 0；正式视觉、真实出图体验与 macOS 仍未验收。

### PM-19｜探索候选完整生命周期 — accepted
- **目标/范围**：文字/图文/图像批次、暂定张数分流、原位/浮窗、同源锚点、调序/选择/放置、方向预览、后台结果与历史搜索重命名；直接编辑/问 AI/对比及清理未放置项。
- **主要依赖**：PM-07/08/11/12；编辑接 PM-18，预览与对比接 PM-20，索引接 PM-14。
- **完成标准**：未选择自然离开全留、明确放置才筛选、收起不删；首次放置保持候选身份，重开/切会话/删源仍能找回；逐项失败独立重试，清理不影响已放置或被引用内容；真实使用后评估数量分流，不擅自改已定行为。
- **实施与验证**：[PM-19 探索验证](pm-19-exploration-validation.md)。网页端最终复审接受 [`51c1834`](https://github.com/Whatnamed/Morpho/commit/51c183408f4ed9f809e0d3688e16601fcd514218)，最终受测实现 [`695d494`](https://github.com/Whatnamed/Morpho/commit/695d4949bb1ec6ace6ec46dc87a71e6950a7a018) 的 [Windows Quality 48546987513（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/48546987513/attempts/2) 完整通过（Vitest 191/191、Electron dev 1/1、built 30/30、packaged 30/30）。真实付费调用为 0；正式视觉、真实任务质量、默认张数体验和 macOS 仍未验收。

### PM-20｜共享预览与同步看图 — accepted
- **目标/范围**：主画布/资源/探索共用单图预览、2–4 图全屏同步缩放平移、Alt 单图偏移、重置/移出比较、星标/视觉基准与候选放置；向 V2 提供相同入口。
- **主要依赖**：PM-03/04；PM-11/19 作为调用方增量接入。
- **完成标准**：不同分辨率按相对区域同步，超过四张明确收窄选择；移出比较不删素材/不改分类；Esc 恢复进入前视图、视口和选区，预览不进入编辑或建立持久对比组。
- **实施与验证**：[PM-20 共享预览与同步看图验证](pm-20-shared-preview-validation.md)。网页端最终复审接受 [`9ad9349`](https://github.com/Whatnamed/Morpho/commit/9ad93499728eccfbdf26ae24211b6560e6a60829)，最终受测实现 [`65353a9`](https://github.com/Whatnamed/Morpho/commit/65353a967403cc174df90225d0a1f293ac6172a5) 的 [Windows Quality 48582107913](https://github.com/Whatnamed/Morpho/actions/runs/48582107913) 一次完整通过（Vitest 197/197、Electron dev 1/1、built 31/31、packaged 31/31）。真实付费调用为 0；正式视觉、大规模素材库下的看图手感与多代比对体验以及 macOS 仍留待人工验收。

### PM-21｜V1 基本成果输出 — accepted
- **目标/范围**：主题卡文案、基本成品图/展板生图、原分辨率图片与文本导出，对象/多选/项目范围的普通目录或 ZIP 打包；成品图归 `deliverables/`，复用 ImageService，完整交付区由 PM-26 添加。
- **主要依赖**：PM-07/08/11/12；统一导出服务供 PM-22/26/27 使用。
- **完成标准**：指定内容/版本/有效编辑像素准确，主题卡/记忆可 Markdown 导出；分享包按范围选成品、原图、资料及可选记忆/对话整理，无 DB/凭证；缺失明确列出，不把图片称作可编辑分层文件。
- **实施与验证**：[PM-21 基本成果输出验证](pm-21-basic-delivery-validation.md)。网页端最终复审接受 [`4f8b36b`](https://github.com/Whatnamed/Morpho/commit/4f8b36b20feff4a8e7c74a7c01fad7008a183ce6)，最终受测实现 [`09e0054`](https://github.com/Whatnamed/Morpho/commit/09e0054f3e7c120304ac207b34f2f8c66b378a07) 的 [Windows Quality 48609754970（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/48609754970/attempts/2) 完整通过（Vitest 202/202、Electron dev 1/1、built 32/32、packaged 32/32）。真实付费调用为 0；正式视觉、真实工业设计产物主观质量及 macOS 仍留待人工验收。

### PM-22｜项目备份、恢复与独立复制 — accepted
- **目标/范围**：一致 SQLite 快照、引用与普通材料/项目 Skills 收集、可选完整聊天、流式 ZIP/校验、导入临时验证与发布新目录；项目复制复用同一一致性/身份处理，完善保存失败抢救导出。
- **主要依赖**：PM-02/03/08/12/21；接入 PM-10 首页及项目设置，V2 新记录/附件随所属任务扩展往返测试。
- **完成标准**：含/不含聊天均可恢复独立可编辑项目且来源完整；路径/压缩预算/保留名/校验和/数据库检查有效；不完整包不报成功；复制/恢复换 projectId 并中和未决任务，绝不自动续跑/轮询/重扣；不实现旧 Web 导入。

- **实施与验证**：[PM-22 项目备份、恢复与独立复制验证](pm-22-project-backup-validation.md)。网页端最终复审接受 [`54515be`](https://github.com/Whatnamed/Morpho/commit/54515bed193ada5e1881c421643f5787fc18a3c5) 的联合证据：最终受测实现 [`205af6c`](https://github.com/Whatnamed/Morpho/commit/205af6cb9894b7b9b95fb2adb650975633a930b3) 本地 Windows built 33/33、packaged 33/33、定向 2/2；同 SHA 的 [远端 Windows Quality 48716668425（尝试 1）](https://github.com/Whatnamed/Morpho/actions/runs/48716668425/attempts/1) 安装依赖、lint、typecheck、Vitest 208/208、Electron dev 1/1、生产构建通过，built 32/33（既有 PM-04 等待工作台超时），未运行打包与 packaged，远端未全绿。正式视觉、系统文件选择器人工交互、实际超大型项目耗时和 macOS 仍留待人工验证。

### PM-23｜专业设计能力与真实项目调试
- **目标/范围**：以 PM-09 可用为起点，调 System Prompt、Skills、资料读取策略、Context 预算与设计方法；研究综合、方向差异、结构/人机/CMF 判断、局部迭代、比较和表达，跟随 V1 功能逐条实际使用。
- **主要依赖**：PM-09；PM-17/18/19/20/21 就绪后扩展对应任务，不等待全 UI 或 V2。
- **完成标准**：负责人选定的真实项目可完成 I2；保留简短任务输入、代表产出、所用版本与实际问题；按既定分工由非 GPT 模型主导专业内容调优、工程 Agent 修送达/工具缺口、负责人判断设计质量。有效案例留作回归，不设万能评分或大型 Eval 平台。

## V2：补齐正式产品

### PM-24｜独立演进视图与记忆关联 — accepted
- **目标/范围**：真实 revision_inputs 的离线自动布局、宏观/明细/语义缩放、可选轻量标题润色、聚焦路径、历史记忆、时间浏览、探索入口及历史版本操作。
- **主要依赖**：PM-07/11/19/20；复用已有来源，不为视图补造因果。
- **完成标准**：多起点/隐藏/移出/缺失仍诚实呈现；历史像素与当时记忆可查看，旧图可继续派生；时间轴不回滚事实，演进布局不改主画布；真实项目验证聚类、布局及性能。
- **验收记录**：[PM-24 演进视图验收](pm-24-evolution-view-validation.md)。最终受测实现 `fe0a64a` 的 [Windows Quality 48739321824](https://github.com/Whatnamed/Morpho/actions/runs/48739321824) 全部通过。

### PM-25｜完整矩阵与单格/批量补图 — accepted
- **目标/范围**：路线 × 视角/CMF/轮次、行列编辑/排序/互换、逐维度待归位、同格多图/主显、星标/视觉基准/固定路线、隐藏/探索筛选；单格/批量补图及独立视口。
- **主要依赖**：PM-08/11/18/19/20；不依赖 PM-24 完成，可并行。
- **完成标准**：分类/主显不改画布布局和叠卡；补图用所属路线真实参考，明确目标与总数量，只补选中空位；结果入格并落主画布，部分失败独立重试；无参考不偷借其他路线，移出矩阵不删内容。
- **实施记录**：[PM-25 矩阵验证](pm-25-matrix-validation.md) · [Windows Quality 48805163991](https://github.com/Whatnamed/Morpho/actions/runs/48805163991)。

### PM-26｜画布演示与完整交付区 — accepted
- **目标/范围**：每项目一套演示步骤/提词、AI 建议顺序、镜头巡游/自由查看/恢复；多个交付区、固定版本副本、主动采用新版、问 AI 与导出此区，图片/文案/既有交付物制作留在画布。
- **主要依赖**：PM-11/21/22；AI 演示建议消费 PM-24 的真实脉络，矩阵加入入口随 PM-25 接入。
- **完成标准**：编排不移动内容，丢失步骤不替换引用；退出恢复现场；交付拖入保留原件、拖出/解散不删源，内容不随上游自动变；固定版本及演示记录可备份恢复。
- **实施记录**：[PM-26 演示与交付区验证](pm-26-presentation-delivery-validation.md)。网页端最终复审接受 [`b09eaa8`](https://github.com/Whatnamed/Morpho/commit/b09eaa8fcf0a0472fc70aa25bd9bc2d8fccf4077)（不可变资产复用修正），保留基线 [`4e0d7eb`](https://github.com/Whatnamed/Morpho/commit/4e0d7ebb8f3815be5e90eb4855e91c79df5f0312) 的 [Windows Quality 48838740987](https://github.com/Whatnamed/Morpho/actions/runs/48838740987) 全绿证据；`b09eaa8` 的 [Windows Quality 48845720595](https://github.com/Whatnamed/Morpho/actions/runs/48845720595) 部分通过（Vitest 220/220、dev 1/1、built 36/36、packaged 35/36，仅既有 PM-20 `Ctrl+L` 焦点波动，同 SHA 本机 packaged 定向复测 1/1 通过）。真实付费调用 0 次；正式视觉、演示体感及 macOS 留待人工验收。

### PM-27｜HTML 交付制作、修改与完整打包 — accepted
- **目标/范围**：与 AI 确认框架/文案后生成独立翻页 HTML、封面与附件登记、已有交付物新修订；复用 PM-11 隔离预览，导出实际图片/字体等依赖；实测文字轻改的支持范围。
- **主要依赖**：PM-07/11/21/22/26；全部调用现有读取、命令与导出边界。
- **完成标准**：HTML 离开 Morpho 可独立使用，不依赖内部协议/绝对路径；生成内容不能读取其他项目或调用工具/网络；修改保留旧版本且不重复造卡；附件与源关系随备份恢复，不扩展通用排版编辑器/PPT。
- **实施记录**：[PM-27 HTML 交付验证](pm-27-html-delivery-validation.md)。网页端最终复审接受 [`4abea86`](https://github.com/Whatnamed/Morpho/commit/4abea869abd7dde9f34c140ef4b5801517872886)，最终受测实现 [`1d5a6f0`](https://github.com/Whatnamed/Morpho/commit/1d5a6f059d0c6941570b0729ef53b5782dfdf19f) 的 [Windows Quality 48888896034](https://github.com/Whatnamed/Morpho/actions/runs/48888896034) 一次完整通过（Vitest 222/222、Electron dev 1/1、built 37/37、packaged 37/37）。真实付费调用 0 次；正式视觉、真实模型成稿质量及 macOS 留待人工验收。

### PM-28｜独立窗口与工作台迁移 — accepted
- **目标/范围**：标签拖出/移到新窗口、主页新窗口入口、窗口间聚焦与归属迁移、关闭运行任务提示；共用后端项目注册表及全局配置。
- **主要依赖**：PM-01/10/15；使用 PM-08 的任务恢复行为。
- **完成标准**：移动现有工作台不克隆 DB/Session/任务；同目录/同 projectId 不双写，窗口关闭不遗失已提交图像；多窗口输入焦点、设置窗与重复系统打开行为正确。
- **实施记录**：[PM-28 独立窗口与工作台迁移验证](pm-28-multi-window-validation.md)。网页端最终复审接受 [`1221950`](https://github.com/Whatnamed/Morpho/commit/1221950da354725a3b053df5fc08edc7b327e6dc)，确认矩阵选区迁移与跨窗备份保存检查修正。基线 [`0ab9c94`](https://github.com/Whatnamed/Morpho/commit/0ab9c94fc4bc7c05b2310536e3cbc821535ef066) 的 [Windows Quality 48937826138](https://github.com/Whatnamed/Morpho/actions/runs/48937826138) 全绿；最终受测 [`fa338f2`](https://github.com/Whatnamed/Morpho/commit/fa338f20c6e661b17d3cdc4218fc0a441b62437a) 的 [Windows Quality 48940016690](https://github.com/Whatnamed/Morpho/actions/runs/48940016690) 部分通过（Vitest 223/223、dev 1/1、built 38/40，PM-28 3/3，远端 package / packaged 未执行）。同 SHA 本机 packaged PM-28、PM-22 共 4/4，两项远端失败的本机定向复测均有通过记录。物理双屏、跨 DPI、macOS 和正式视觉留待人工验收。

### PM-29｜Skill 就地编辑与管理补全 — accepted
- **目标/范围**：轻量文本编辑/保存/取消/Ctrl+S/未保存离开提示、内置复制后的编辑、参考文件查看及外部打开，完善管理页在真实使用中的缺口。
- **主要依赖**：PM-17；继续使用有效集合与文件监听，不新增 Skill 存储体系。
- **完成标准**：内置只读、用户内容可编辑，失败不假报保存；热重载与手动刷新一致，同用途副本身份与启停明确；修改不扩大工具或付费权限。
- **实施记录**：[PM-29 Skill 就地编辑与管理补全验证](pm-29-skill-editing-validation.md)。网页端最终复审接受 [`8ea15a3`](https://github.com/Whatnamed/Morpho/commit/8ea15a310c8530dd1a46fdb802b788da1fc9e480)，确认新建提交时的草稿保护。复审前 [`2b65fe3`](https://github.com/Whatnamed/Morpho/commit/2b65fe382269f6ebb5556252a11498553a2ca8a4) 的 [Windows Quality 48952478813](https://github.com/Whatnamed/Morpho/actions/runs/48952478813) 全绿。最终受测 [`dd2393e`](https://github.com/Whatnamed/Morpho/commit/dd2393e4e6e0d08b8268adbac1d12c3ea71ad952) 的 [Windows Quality 48954446140](https://github.com/Whatnamed/Morpho/actions/runs/48954446140) 部分通过（built 41/42，PM-29 均过；旧 PM-05 预置界面超时，远端 package / packaged 未执行），本机同 SHA 定向 built / packaged 各 1/1。联合证据已获验收，保留原定人工边界。

### PM-30｜低频应用偏好与诊断管理 — accepted
- **目标/范围**：主页/设置共用本地个人资料编辑、浅/深/跟随系统及界面语言设置、启动恢复/主页偏好、缓存体积与清理、版本信息；各模块接入同一偏好服务。
- **主要依赖**：PM-10/16；颜色/字体等正式视觉取值由负责人提供，不在此定案。
- **完成标准**：个人资料不等于指令、不需账号；启动恢复尊重偏好；缓存清理不碰源文件/SQLite，诊断不泄露凭证；设置窗与各工作台一致，窄窗与键盘操作按正式交互可用。
- **实施记录**：网页端最终复审接受 [`9b43c71`](https://github.com/Whatnamed/Morpho/commit/9b43c71ce703134170dd91b0b8445a7f2f09433b)。联合证据包括 `999b7b3` 的 [Windows Quality 48961829742](https://github.com/Whatnamed/Morpho/actions/runs/48961829742) 全绿，以及最终两处 CSS 修正的本机构建和 Electron 计算样式验证。人工验收边界见 [PM-30 验收记录](pm-30-app-preferences-validation.md)。

## 并行安排与接口所有权

| 时机 | 合适分工 | 必须先共享的事实 |
| --- | --- | --- |
| PM-01 后 | 存储 Agent 做 PM-02；宿主/接入 Agent 做 PM-05 | 进程入口、凭证引用、IPC 校验/错误/订阅形式；根配置由 PM-01 负责人维护 |
| PM-02 最小命令可调用后 | 资料 Agent PM-03，画布 Agent PM-04，Runtime Agent 准备 PM-06；不等所有资料类型完成 | object/revision/asset/instance 身份、rowVersion、提交通知、文件发布与输入冻结接口；完成时仍接真实服务 |
| I0 附近 | Runtime/Context PM-06/07、图像 PM-08、Lab PM-09 增量并行 | Run 与 ImageOperation 分离、冻结输入、授权及结果事件；只有 ImageService 提交付费图像 |
| I1 后 | 应用 PM-10/16/17；工作台 PM-11/12/14/20；文档 PM-13；图像 PM-18/19；导出 PM-21/22；专业调试 PM-23 | 公共焦点/导航、显式带入、预览、有效配置与共享命令；按实际 Agent 数顺序领取，不要求同时开满所有线 |
| V2 | PM-24 与 PM-25、PM-28、PM-29/30 可并行；PM-26/27 按依赖推进 | 真实修订/属性查询、历史输入、固定交付引用、附件导出；三视图不争夺同一布局状态 |

每批指定一名工程集成负责人，维护实际组合入口并随模块接入 I0～I3，不等各 Agent 全部完成再合起来。公共合同/迁移/根 lockfile 一次由一名责任人修改；变更同步实际调用方，短时 mock 只用于开发和测试，不能作为任务完成证据。各模块拥有自己的增量 Schema，跨模块事务归实际领域命令，不让 UI/工具各写一套 SQL。普通串行用主工作树任务分支；明确并行才建独立 worktree，按逻辑单元提交与合入。

## 技术验证的落点

以下沿用架构已有实测项，均在实际功能任务内完成；先以无付费 fixture 验证机制，真实模型/图像调用按当次明确授权执行，已有有效证据不重复跑。

| 不确定性 | 最早负责人及验证内容 | 后续使用节点 |
| --- | --- | --- |
| Electron/SQLite/Pi 宿主兼容 | PM-01/02：目标版本、打包后 utilityProcess、WAL/FULL/FTS5/backup、沙盒 Preload、资源路径和重连；确有阻塞才局部替换库，不做双驱动 | I0 前解决；后续打包 smoke 复用 |
| 高清图、PDF 与文件系统 | PM-03/04：按真实文件选择缩略图实现、扫描页栅格化、原图坐标/字节读取、NTFS 发布、权限/磁盘满；PM-12 外部批量变更/补扫 | PM-13/18/22 按新增路径补测；实际慢点才使用 worker_threads |
| Pi/Provider/代理/缓存 | PM-05～09：实际端点的多模态 tool result、reasoning、usage、流式 stop/steer、三段 Context、代理；确实使用 Anthropic 时测显式缓存 | I1 用真实请求与 Lab 对照；不做潜在服务商普查 |
| 改图/扩图效果与像素几何 | PM-08 先测实际接口透传、视觉标注残留/多点定位、留白扩图、反遮罩羽化；PM-18 测旋转/裁剪/Mask/导出一致性 | 结果决定能力档案和提示；不等完整编辑器才发现接口无法送达 |
| 付费恢复与数据完整性 | PM-08：断网、重启、迟到、文件已发布但 DB 未提交；PM-22：含/不含聊天备份、复制、并发文件变更与任务中和 | I1/I2，PM-26/27 新附件与固定版本加入既有往返用例 |
| 真实项目规模与交互 | PM-04 先看画布大图；PM-14 看中文召回；PM-23 看长 PDF/多长会话/启动/备份；PM-24/25 看布局/语义缩放/矩阵密度 | 用负责人实际项目记录具体慢点并修，不先设虚构数量指标或通用性能平台 |
| HTML 与专业效果 | PM-27 测独立打开、沙盒及文字轻改；PM-23 随新能力继续验证实际设计价值 | 负责人判断专业质量；自动测试只证明机制，不替代设计判断 |

架构列出的 macOS/APFS 等验证在正式支持该平台时由对应任务补做；Windows 结果不冒充跨平台证据。公开分发的签名、许可证、更新和渠道随真实发布需求安排，不作为 M0/V1 前置工程。

## 覆盖核对与首批实施

| 正式产品模块 | 承担任务（包含后续入口接入） |
| --- | --- |
| 定位、整体 IA 与公共边界 | PM-01/04/06～08/11/23；模块默认继承 [overview](../product/overview.md) |
| 桌面/主页/项目设置 | PM-02/10/16/17/22/28/30 |
| 全局设置与 Skills | PM-05/07/09/16/17/29/30 |
| 工作台与主画布/对象详情 | PM-04/11/12/15/20/26 |
| 资源、搜索与阅读器 | PM-03/12/13/14 |
| AI、独立 Session、连续记忆 | PM-06/07/09/15/23；历史关联 PM-24 |
| 快速生成与完整编辑器 | PM-08/18/19；共享预览 PM-20 |
| 探索与候选生命周期 | PM-08/19/20；检索 PM-14 |
| 演进、矩阵与同步看图 | PM-11 提供实际属性/来源，PM-20/24/25 完成视图 |
| 演示、交付、导出和备份 | PM-21/22/26/27；基础交付物节点/安全预览 PM-11 |

**当前进度** · M0 已 accepted，**I0 与 I1 均已达成**。V1 的 PM-10～PM-22、V2 的 PM-24～PM-30、[阶段复审整改](v1-stage-review-validation.md)及[全局审查整改 Map](morpho-global-review-remediation-map-2026-12-12.md) 的 GR-01～07（含 GR-07a/b）均已 accepted；GR-08 正在提交收口复审。其中阶段复审、PM-22、PM-26、PM-28、PM-29 及 GR-03/04/06/07a/07b 均以远端部分通过与同 SHA 本机补验的联合证据验收，不记为远端全绿；GR-04 新三协议与 fal Queue、GR-05 自由扩图均为离线/回环验证。I2 与 I3 仅代表工程功能已交付，**正式视觉定案与 PM-23 专业设计质量/真实项目验收仍未完成**。

**后续实施输入：**旧 Web 已由负责人确认保留并隔离 Git 自动部署，合入 main 前仍确认隔离成立。负责人持续授权后续开发中合理必要的真实文本、图片及联网测试，按需使用隔离测试项目和已配置连接并记录用量。桌面产品继续使用原付费确认。PM-23 专业设计调优由负责人安排后置，可独立推进。跨项目复制程度、暂定生图分流体验、HTML 文字轻改范围在对应任务实测后决定。MCP、灵感库、独立知识库/调研空间、智能分割和额外交付格式仍属候选。
