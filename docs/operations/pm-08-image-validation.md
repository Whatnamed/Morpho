# PM-08 图像服务验证

2026-12-02。PM-08 已通过网页端最终复审（accepted），V01–V12 全部通过。最终验收实现为 [`f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0`](https://github.com/Whatnamed/Morpho/commit/f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0)，对应 [Windows Quality CI 46828848678](https://github.com/Whatnamed/Morpho/actions/runs/46828848678) 已核实成功。测试使用独立项目目录，V11 沿用初审基线的 L1–L4 真实实测。

## 真实生成与恢复

共 4 次单图 POST，4 张 PNG 已解码、保存并登记到原项目。查询返回的 `usage.credits` 合计 **3600**，按公开价折合 **¥0.18**。人民币金额为挂牌折算；未读取充值或人民币账单。授权上限为 6 次、7200 credits、¥0.36。真实文本推理调用为零。[模型价格](https://grsai.com/zh/models)

| 用例 | 模型 / 送达 | 实际结果 | credits |
| --- | --- | --- | ---: |
| L1 | GPT Image 2.6，文字生成，`aspectRatio=1024x1024` | 提交进程保存 task ID 后退出。新进程打开同一 SQLite，仅查询原 ID，下载并保存 1254×1254 的水壶渲染 | 600 |
| L2 | GPT Image 2.6，1254×1254 单张编号引导图，要求只改壶盖提钮 | 输出 1254×1254，提钮变橙，红框与编号均未见残留。未选区域仍有轻微重绘 | 600 |
| L3 | Nano Banana 2.1，`4:3 / 1K`，640×480 双点引导图在前，干净原图在后 | 输出 1200×896，提钮和水位窗分别变橙、变绿，未见编号残留。盖面明暗与原图有差异 | 1200 |
| L4 | Nano Banana 2.1，`16:9 / 1K`，把 640×480 原图置于 896×504 留白底图内 | 输出 1376×768，两侧补成连续米色背景，保留了壶身与底部阴影。画幅接近所选比例，输出像素格已改变 | 1200 |

![每行对应一个真实任务。左为原图，中为送达引导或留白底图，右为保存结果。](evidence/pm-08/comparison.webp)

四个任务均使用同一个 ImageService 和异步协议。请求包含 `replyType=async`。GPT Image 使用 `outputFormat=png` 和像素尺寸，Nano Banana 使用比例和 `imageSize`。原生 Mask / Outpaint 在所选异步路由没有对应请求字段，本期使用视觉引导和留白底图。模型设置可显式套用该节点的实测档案；参考图真实上限仍为未知。GPT 与 Banana 分别验证过 1 张、2 张参考，其他分辨率的效果留作未测。[GPT Image](https://qmy27nhsd9.apifox.cn/452409160e0.md) · [Nano Banana](https://qmy27nhsd9.apifox.cn/452392911e0.md) · [查询协议](https://qmy27nhsd9.apifox.cn/452409577e0.md)

L2 的原图和结果尺寸相同。48 组匹配点中有 30 组符合近似相似变换，估计尺度 1.002，平移约 −1.3 像素。对照壶盖、提钮与底缘后，用同一原图坐标在本地试了 0、2、8 像素羽化。三个版本都保留了橙色提钮，8 像素过渡较软；此样本的差别很小。L3、L4 尺寸不同，像素回贴会被拒绝。PM-18 可采用引导图作为编辑输入，保留未选区域应维持默认关闭并检查实际坐标对应关系。

![L2 提钮局部。从左至右为原图、服务商结果及羽化 0、2、8 像素的本地合成。](evidence/pm-08/detail.webp)

[脱敏任务清单](evidence/pm-08/receipts.json) 记录每次的 operation、slot、attempt、task ID、实收积分、尺寸、结果路径和 SHA-256。全尺寸 PNG 保存在本机 `temp/pm08-live/evidence/V11/generated/`。输入由仓库自绘的水壶夹具生成。[合成设计图](../../tests/fixtures/pm08-kettle.svg)

## 离线与宿主验收

| 项 | 可复查证据 |
| --- | --- |
| V01 | 图像服务测试将 v5 SQLite 项目重新打开至 v6，核对表与严格 IPC。旧资产、画布、会话与 Memory 由既有迁移回归覆盖。 |
| V02 | 两类模型通过真实 HTTP 回环、项目代理、异步 ID、无凭证图片 GET；对照实际参数、参考字节及生成 POST 次数。 |
| V03 | 直接请求重放与并发确认只消耗原授权。Pi 提案从可变文件冻结，重开后以实际修改的模型、比例、分辨率提交。 |
| V04 | SQLite 触发器阻断提交意图时为零 POST；丢响应保留 unknown；task ID 写入失败时保留回执并阻断新付费。 |
| V05 | 生成 1–2 张有摆放，3 张保留候选，可手动放置同一对象。并发对同一源图生成时，结果分别占用源图附近空位，绕开已有对象。Pi 按实际引用的实例锚定落点，即使同一源图有多个实例。失败单槽重试和旧 attempt 迟到均核对对象数、实例数与请求数。 |
| V06 | 文件已发布而对象事务失败时，优先复用核验过的本地文件。digest 已持久但暂存字节缺失或损坏、旧下载地址返回 410 时，仅查询同一 task ID，复核 SHA-256 并以预分配 ID 物化一次，恢复阶段新增 POST 为零。原任务过期或下载摘要不匹配会报告在原 attempt。抢救可导出尚未登记的字节。 |
| V07 | 回环在途任务切换凭证后停止查询，恢复原身份后在原项目保存。后台启动扫描不创建前台标签；无 ID 的 intent 和未提交槽位不会自动发送。 |
| V08 | Scripted Pi 保留真实工具结果，同批后续写入被拦。仅原任务需要评阅且会话仍允许时续接，复用 read_image；停止、新任务及单纯出图均核对模型调用次数。 |
| V09 | 来源修订、用途、实际送达的 Memory、相同字节的独立对象身份随结果保存。撤销、重做和显式放置只操作本地状态。 |
| V10 | Sharp 对原图坐标、选区极性、双参考次序、扩图偏移、反遮罩羽化及尺寸拒绝做像素断言。设置 `MORPHO_EDIT_PROBE_DIR` 可从该测试导出样本。 |
| V11 | 上方 L1–L4 的真实服务商结果与本地合成。 |
| V12 | Electron dev、built 和 packaged 从文字入口、选图入口和会话确认卡调用真实后端，验证平移视口后的无源落点、源图旁落点、视口保持、保存失败提示、重试、重开和实际图像。CI 使用回环服务和合成凭证。 |

离线入口为 `npm test` 中的 [ImageService](../../src/backend/images/service.test.ts)、[编辑编译](../../src/backend/images/edit.test.ts) 和 [Pi Runtime](../../src/backend/agent/runtime.test.ts)。Electron 流程见 [桌面闭环](../../tests/image-desktop.ts)，运行命令见[运行手册](runbook.md)。

## 最终复审与质量门禁

- [落点修复](https://github.com/Whatnamed/Morpho/commit/e9c8622899e1cd2939bca22c8253fbe0597d3841)覆盖 V05 / V12。Workspace 提交前按最新几何找空位，并发生成避让已摆放结果。有源时从实际源实例找位置，无源时使用发起时的画布工作位置。
- [下载恢复修复](https://github.com/Whatnamed/Morpho/commit/f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0)覆盖 V06。核验本地字节后决定是否查询原 task ID，保持原摘要、Provider 身份与稳定资产身份。回归断言恢复阶段新增 POST 为零且只物化一份结果。
- 本地 Windows 通过 lint、typecheck、109 项 Vitest、开发态 Electron E2E 1 项、构建、构建态 Electron E2E 12 项、Windows 打包、打包态 Electron E2E 12 项及 `git diff --check`。远端 Windows Quality CI 对同一实现通过 `npm ci` 和对应质量与宿主门禁。

L1–L4 记录于[网页端初审基线](https://github.com/Whatnamed/Morpho/commit/8af1c3f4de218e60cf3f0bba4c8bdec89f6bb546)。两项定点修复使用离线夹具和 Windows Electron 宿主验证，新增真实付费调用为零。纯文档收尾复用上述证据。完整图像编辑器归 PM-18，完整样品盘归 PM-19，Agent Lab 和 I1 收口归 PM-09。
