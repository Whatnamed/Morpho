# PM-15 会话工作体验验证

**状态：已通过网页端最终复审（accepted）。**

实施基线 `68b89d131ad086462cd727d134165cc62fc6937a`（PM-14 accepted）。网页端复审接受任务分支 `codex/pm-15-ai-conversation` 候选 [`0a196f7`](https://github.com/Whatnamed/Morpho/commit/0a196f7313633f8a92ee7b880dfeac4bca3e4d60)，其与最终受测实现 [`7a0a49c`](https://github.com/Whatnamed/Morpho/commit/7a0a49c656f60185272ad4ac46c7a4c0f5a4c302) 之间只有文档变更。正式收尾仅修改文档，复用最终实现的完整 Windows Quality。真实 Provider 付费调用为 0。回环 Responses、模拟 GrsAI、测试凭证和临时项目用于验证。

主体实现 `d4056ce0f056fb28d889aaae9c5bc67c1d864ee3` 的 Windows Quality 第 1 次完整通过。`npm ci`、lint、typecheck、Vitest（17 文件、171 项）、Electron dev（1 项）、生产构建、Electron built（25 项）、Windows 打包、Electron packaged（25 项）及证据上传均成功。PM-15 会话主链在 built 和 packaged 各执行一次。[Windows Quality 47440190335](https://github.com/Whatnamed/Morpho/actions/runs/47440190335/attempts/1) · [桌面验证证据](https://github.com/Whatnamed/Morpho/actions/runs/47440190335/artifacts/15898391157)

## 网页端主体复审后的定点回归

- **附件来源（P15-04）**。文档与图片采用 V2 后，将磁盘原件改为 V3，再移除原件。资源选择、内容拖入、缩略图、预览和 Agent 读取均使用实际采用版资产。文档草稿与冻结记录仍携带真实 `fileId`、`revisionId`、版本哈希和范围。缺失的原文件入口不可选，对应 V2 内容仍可带入。回环请求验证了实际送达的文档正文和图片像素。
- **历史锚点（P15-02、P15-03）**。用 30 个持久化 Run 验证默认展示 24 个。加载更早轮次后，切换会话恢复到原消息及其视口偏移。重开项目时，从实际 `seq` 加载并恢复到较早的工具结果及其视口偏移。

两项定点回归见 `tests/model-access.spec.ts`。

本机首次并行 Vitest 出现既有后端用例超时及轮询超时。用 `npm run test -- --maxWorkers=1` 串行复跑，17 文件、171 项全部通过。

最终实现 `7a0a49c656f60185272ad4ac46c7a4c0f5a4c302` 的 Windows Quality 第 1 次完整通过。`npm ci`、lint、typecheck、Vitest（17 文件、171 项）、Electron dev（1 项）、生产构建、Electron built（27 项）、Windows 打包、Electron packaged（27 项）及证据上传均成功。两条新增回归在 built 和 packaged 均通过。[Windows Quality 47444162281](https://github.com/Whatnamed/Morpho/actions/runs/47444162281/attempts/1) · [桌面验证证据](https://github.com/Whatnamed/Morpho/actions/runs/47444162281/artifacts/15898129785)

## 主体验收证据

| 验收组 | 实现与验证入口 |
| --- | --- |
| P15-01 | Schema 11 实库增量迁移，保留对象、摘录、索引、记忆及图像账本。会话删除事务验证来源、历史清理、当前选择及送达隔离。见 `src/backend/agent/runtime.test.ts` 的 PM-15 用例。 |
| P15-02 | 生产与打包宿主执行浮窗拖动、八处边角调整、吸附及布局切换、窗口尺寸限制、独立会话恢复、回工作位置和 Alt+←。见 `tests/model-access.spec.ts`。工作台和关闭/抢救回归见 `tests/workbench.spec.ts` 与 `tests/local-reliability.spec.ts`。 |
| P15-03 | `tests/model-access.spec.ts` 验证流式跟随和上翻阅读、会话查找、真实来源、原文件变动后的已存摘录、系统剪贴板、画布主题与记忆写入。`tests/pm07-context-memory-skills.spec.ts` 和 Runtime 测试覆盖 Skill 读取、Context 送达和压缩保留原记录。 |
| P15-04 | Electron 覆盖画布选区、项目资源、本地文件和系统文件拖放。测试向文件选择器提供临时路径，后续导入走真实宿主和文件系统并检查画布无新增摆放。回环端检查 IME 防误提交、两种发送偏好和实际资料内容。PM-07 用例验证视觉能力与历史像素、有效 Skill 和模型请求。 |
| P15-05 | Runtime 回环测试验证 step 边界消费补充、匹配会话停止和部分输出。`tests/model-access.spec.ts` 在模型工具运行中提交真实并发写入，确认对比显示最新内容及拟议内容，独立另存后两个对象均存在。PM-07 同时验证各会话运行及请求隔离。 |
| P15-06 | `tests/image-desktop.ts` 在实际宿主检查明确授权、原 attempt 查询恢复、待确认和未决阻止删除、删除后成果仍可访问。`src/backend/images/service.test.ts` 与 Agent Lab 保留冻结参考、部分失败与单槽重试、原任务跨重启恢复及失败保存证据。 |
| P15-07 | Windows Quality 执行 lint、typecheck、Vitest、Electron dev、built、Windows package 与 packaged。 |

本机 `npm run package` 生成 `dist/win-unpacked/Morpho.exe`，`npm run test:e2e:package` 通过 25 项。`npm run agent:lab -- scripted --scenario all --output temp/pm15-lab` 的 `payment-recovery`、`no-vision`、`occ`、`pdf`、`save-failure` 和 `slot-retry` 通过。

较早的 Windows Quality 发现窄窗中生图结果浮层遮挡关闭项目按钮。浮层改为从整条工具栏下方展开，保留真实点击关闭的验收。资料拖放和 PDF 回归先验证资料带入、草稿保留，再收起会话浮窗操作画布。两项均已在本机生产构建版和 Windows 解包版验证。[关闭项目回归](https://github.com/Whatnamed/Morpho/actions/runs/47393190347) · [画布交互回归](https://github.com/Whatnamed/Morpho/actions/runs/47436265489)

PM-03 故障注入连接在刷新资料后反复遇到 SQLite 写锁，现按仓库既有用法在该测试连接设置 2 秒忙等待，继续核对真实保存失败、文件字节及抢救导出。较早运行同 SHA 重跑遇到 PM-08 V10 的 5 秒单测超时，图像单测仍使用既有预算。[两次运行记录](https://github.com/Whatnamed/Morpho/actions/runs/47438217707)

正式视觉由负责人定案。PM-10 的 Windows 默认应用选择和 Explorer 双击仍属人工验收。
