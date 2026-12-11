# PM-21 基本成果输出验证

2026-12-11 · **accepted**。基线为 PM-20 accepted 的 `62ae550c33fd60666c174b8313360e1fdc2e431b`。网页端最终复审已接受 [`4f8b36b`](https://github.com/Whatnamed/Morpho/commit/4f8b36b20feff4a8e7c74a7c01fad7008a183ce6)（最终受测修复实现 [`09e0054`](https://github.com/Whatnamed/Morpho/commit/09e0054f3e7c120304ac207b34f2f8c66b378a07)，[Windows Quality 48609754970 #2](https://github.com/Whatnamed/Morpho/actions/runs/48609754970/attempts/2) 完整通过）。

| 验收组 | 实现与证据 |
| --- | --- |
| P21-01 成品生成 | 快速生图与 Agent 提案共用原 ImageService。冻结成品用途，逐槽按真实格式落 `deliverables/` 并在主画布放置。Agent 回环验证确认前零 POST、实际参考字节、调整参数后保留用途与来源。图像测试验证三张成品、普通 `generated/` 和候选分流。Electron 图像链验证发布后登记失败可从同一 task 与暂存资产恢复，POST 次数不增加，回执导出真实 PNG。 |
| P21-02 实际版本导出 | PM-18 JPEG 回归扩展到实际保存文件。原 JPEG 的 EXIF 方向、外部更新后的普通文件字节和裁剪旋转后的 22 × 13 PNG 分别核对，资产数量保持一致。对象/摆放身份变化显示冲突。资源普通文件直接按 fileId 导出，无需生成对象。 |
| P21-03 文件和 ZIP | 后端测试用 yauzl 解包核对 Markdown、重名消歧、实际 HTML 与嵌套样式表。覆盖未登记本地引用、越界、Windows 保留名、大小写冲突、不覆盖、项目内目标拒绝、保护进行中读取、固定 Asset 哈希不匹配与失败临时目录清理。Electron 通过系统对话框替身覆盖取消、实际写入及资源选区保留。 |
| P21-04 项目分享 | 项目设置和主页共用范围面板，关闭的项目按登记身份以只读 SQLite 获取事实。验证可见/全部生成图范围、可选资料、默认与勾选的对话/记忆范围、缺失报告，以及导出后项目连接和 Workspace 事实。聊天只输出用户与助手可见内容及有用的来源、结果说明。 |
| P21-05 Electron 使用链 | `tests/basic-delivery.spec.ts` 验证画布主题卡、资源真实 JPEG 与 Markdown、目录/ZIP 及打开/关闭项目的分享。 `tests/image-desktop.ts` 验证 Agent 成品及原任务恢复。Windows Quality 覆盖现有 HTML 隔离预览、资源删除保护、图像编辑、探索与共享预览回归。 |
| P21-06 Windows 质量 | 本地 lint、typecheck、Vitest 全量和恢复用例、定向 built Electron 3/3、构建与 diff 检查通过。最终 Windows Quality 完整通过。 |

## 网页端复审修复

画布批量导出先按修订及媒体来源解析选择，分别核验普通文件与固定资产。同一修订的不同字节各自导出并消歧同名文件，同一修订的相同字节合并，不同修订各自保留。固定资产缺失时保留可用普通文件，并在部分成功结果及导出说明中报告缺失。

扩展后的 PM-18 JPEG 回归在 `7e5cc52` 复现完整成功却只写出一张 JPEG。修复后核对了两个同名 JPEG 的文件数与字节、固定资产缺失时的部分成功，以及相同字节跨修订仍输出两份。提交 `09e0054` 的本地 lint、typecheck 和两个定向测试文件共 **32/32** 通过；其后 [Windows Quality 48609754970 #2](https://github.com/Whatnamed/Morpho/actions/runs/48609754970/attempts/2) 完整通过 `npm ci`、lint、typecheck、Vitest **202/202**（20 个文件）、Electron dev **1/1**、build、built E2E **32/32**、package 及 packaged E2E **32/32**（首次尝试遇到既有 `project-search` 项目创建 `aria-label` 10s 间歇性超时，同一 SHA 复验通过）。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48609754970/artifacts/16473589595)

## 主体实现的 Windows Quality

主体实现的受测 SHA 为 `db3fa05f22cb665c0c3b2160822d5d256e069f82`。Windows Quality 第 4 次尝试完整通过 `npm ci`、lint、typecheck、Vitest **202/202**（20 个文件）、Electron dev **1/1**、build、built E2E **32/32**、package 及 packaged E2E **32/32**。[Windows Quality 48597913823](https://github.com/Whatnamed/Morpho/actions/runs/48597913823/attempts/4) · [测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48597913823/artifacts/16433598426)

ZIP 写入固定为 `yazl@3.3.1`，由原有 yauzl 读回并核对条目和字节。生产态和打包态用例均从实际 Electron 宿主完成 ZIP 输出。[yazl 3.3.1](https://app.unpkg.com/yazl%403.3.1/files/README.md)

### 前序复验

首轮 [Windows Quality 48594049849](https://github.com/Whatnamed/Morpho/actions/runs/48594049849) 在 Vitest 暴露 Windows 路径别名造成的误拒。导出现在统一解析项目根目录和源文件后核验归属，复制前后继续检查源文件身份和字节。修复后本地通过 lint、typecheck 和两个相关测试文件共 32 项。

[Windows Quality 48595422742](https://github.com/Whatnamed/Morpho/actions/runs/48595422742) 验证路径修正后 Vitest 和 Electron dev 通过。built E2E 的取消用例轮询读取正在卸载的弹窗时超时，其余 31 项通过。取消用例改为先证实实际宿主调用了系统对话框，再断言弹窗关闭和磁盘无临时输出。

最终 SHA 的前 3 次尝试分别遇到既有 PM-15 打包态项目创建、PM-15 生产态工作台打开、PM-20 生产态问 AI 焦点恢复的间歇性超时。保持原门禁及超时设置，以同一 SHA 复验。[尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/48597913823/attempts/1) · [尝试 2](https://github.com/Whatnamed/Morpho/actions/runs/48597913823/attempts/2) · [尝试 3](https://github.com/Whatnamed/Morpho/actions/runs/48597913823/attempts/3)

## 测试开销与人工验收

- 真实付费 Provider 请求 **0**，产生用量与费用 **0**。成品沿用已验收的提交、查询、下载和参考图接口，本轮新增的是本地计划用途、放置、发布与导出，使用回环 Provider 可直接验证。
- HTML 以现有登记为准，核对静态 HTML/CSS 引用并提示外部依赖。由脚本在运行时计算的依赖仍取决于原稿，导出过程不执行 HTML。
- 正式视觉、真实工业设计产物的主观质量与 macOS 仍待人工验收。PM-22 项目备份与恢复、PM-23 专业设计调优、PM-26 完整交付区分别在对应任务处理。
