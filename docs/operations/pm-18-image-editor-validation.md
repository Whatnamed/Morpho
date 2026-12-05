# PM-18 图像编辑器与快速生图验证

2026-12-05 · **accepted**。网页端最终复审接受 [`4cd292e`](https://github.com/Whatnamed/Morpho/commit/4cd292e57997a4b34548ecdc96ba39a554eff3a5)，最终受测实现 [`bf898ec`](https://github.com/Whatnamed/Morpho/commit/bf898ece670bf8ea1b6e4a9bfa45d9cd5a1f56ba) 的 [Windows Quality 47529239549（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/47529239549/attempts/2) 完整通过。

任务分支 `codex/pm-18-image-editor`，基线 `f3d2772251121fda487dab93e87bff968e15a26b`。项目 Schema 12 → 13。锁定 `konva@10.13.0` 与 `react-konva@19.2.7`，适配现用 React 19.2。

真实付费 Provider 请求 **0**。所有提交、辅助推理、失败与恢复测试使用回环服务或脚本化模型及合成凭证。

## 验收证据

| 组 | 可复查断言 |
| --- | --- |
| P18-01 入口与输入 | Electron 原画布的快速生图、图片双击和浮条编辑。Konva 100% 像素视口、右键平移、实际鼠标笔划与画笔大小键。背景进入 inert，关闭后画布视口保留。 |
| P18-02 像素与选区 | Electron 手势生成真实 PNG Mask，断言框选、画笔、擦除及保护像素、隐藏选区仍送达。Vitest 验证非方图 EXIF、裁剪加旋转镜像、原图和有效图 Mask、套索、反选和扩展底图尺寸。 |
| P18-03 本地版本 | Electron 保存并读取画布投影的实际有效尺寸，重开时保留原图批注。领域测试覆盖外部源变化、固定摆放独立编辑、原文件和源修订完整保留、透明局部及撤销和重做。 |
| P18-04 三个执行出口 | 回环检查实际 GrsAI 图序、比例、指令及选中的批注。直接生成无文本 POST，优化并发重放只执行一次视觉辅助推理并按张数生成，失败及取消均为零图像 POST。问 AI 只进当前草稿。冻结材料经过同一会话输入组装，非视觉模型拒绝。 |
| P18-05 结果与恢复 | 编辑单张自动上画布、多张留批次，普通生图使用原落点规则。Electron 覆盖比较滑杆和已保存结果。现有 ImageService 测试继续执行已知 ID、状态待确认、重复授权和保存失败恢复。 |
| P18-06 局部保留 | Electron 对照后明确确认、预览、采用与恢复。像素断言比对冻结原图的保护区域和实际结果的编辑区域，拒绝未确认或尺寸不同的合成。全程沿用原 attempt。 |
| P18-07 集成与宿主 | Schema 12 迁移保留旧计划，新增编辑材料和草稿资产外键。Windows 质量门禁包含单测与开发、构建、打包态 Electron。 |

[像素测试](../../src/backend/images/edit.test.ts) · [服务与恢复测试](../../src/backend/images/service.test.ts) · [Electron 闭环](../../tests/image-desktop.ts)

## 门禁

最终受测提交 [`b3b3a5c106c0af2e5c62083389ac640f5797d3c7`](https://github.com/Whatnamed/Morpho/commit/b3b3a5c106c0af2e5c62083389ac640f5797d3c7) 的 [Windows Quality 47526841053，尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47526841053/attempts/1) 完整通过：`npm ci`、lint、typecheck、Vitest 18 个文件 184/184、Electron dev 1/1、生产构建、built Electron 30/30、Windows 打包、packaged Electron 30/30。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/47526841053/artifacts/15935997520)。

初次远端 [47526130740](https://github.com/Whatnamed/Morpho/actions/runs/47526130740/attempts/1) 在开发态 Electron 中未创建测试批注。手势夹具调用过早：打开侧栏后 Konva 尚未跟上视口尺寸。测试改为确认实际 Stage 尺寸后按其 DOM 坐标点击，继续断言批注、真实像素及实际回环请求，产品代码未因该失败改变。

本机串行 Vitest 183/184，旧 PM-12 文件采用用例受 5 秒限制超时，单独复验通过。本机 Electron dev 完整主流程通过；built 全量 27/30，旧 PM-12 和 PM-15 的失败用例定向复验通过，PM-17 的设置文件改动在手动刷新前被本机自动刷新感知。最终候选的 PM-18 built 与 packaged 定向主流程各 1/1，上述既有用例在同 SHA 的远端完整套件均通过。

## 网页复审定点修复

受测提交 [`bf898ece670bf8ea1b6e4a9bfa45d9cd5a1f56ba`](https://github.com/Whatnamed/Morpho/commit/bf898ece670bf8ea1b6e4a9bfa45d9cd5a1f56ba)。

- **有效批注与生成授权：**按实际裁剪像素范围判断批注是否可带入。裁剪外批注保留在原图，界面标明不可带入；只勾选裁剪外文字批注且 Prompt 为空时，拒绝生成，回环服务收到 **0 次图像 POST**。「问 AI」同样只带入裁剪范围内的已选批注。
- **局部保留及双结果：**预览、对齐确认、羽化和采用绑定同一生成尝试；操作中禁止切换，过期预览会释放。Electron 回归实际生成两张回环结果，检查预览期间的切换限制、切换后不沿用上一张的预览与设置、只放置选中的结果，以及从资源找回未选结果。
- **原始 JPEG 历史：**首次提交编辑时复用冻结和资产发布保留原始字节。回归使用有 EXIF 方向的 JPEG，验证外部文件被改写后普通文件读到当前字节、旧固定修订仍能逐字节读到原 JPEG、编辑根仍按规范化后的像素与变换读取。

[Windows Quality 47529239549，尝试 2](https://github.com/Whatnamed/Morpho/actions/runs/47529239549/attempts/2) 全部通过：`npm ci`、lint、typecheck、Vitest **186/186**（18 个文件）、Electron dev **1/1**、built **30/30**、packaged **30/30**。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/47529239549/artifacts/15936983726)。[尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/47529239549/attempts/1) 的既有 PM-02 Schema 1 迁移测试触发 5 秒超时（185/186）；同一 SHA 重跑全绿，未改迁移代码或放宽超时。

本轮真实付费 Provider 请求 **0**；正式视觉、真实出图体验和 macOS 仍未验收。网页端最终复审已通过；本节保留最终受测提交的 CI 证据。

## 实测边界

实际 GrsAI 异步协议的引导改图、留白扩图和反遮罩样品沿用 PM-08 L1–L4。当前路由无独立原生 Mask 或 Outpaint 字段，实测模型参考数量依 PM-08 档案。PM-18 的回环测试确认送达材料、像素和流程，设计素材的真实出图效果与使用体验留待实际复审。结果尺寸变化仅适用视觉比较。正式视觉、macOS 宿主及人工图像对齐观感尚未验收。[PM-08 实测](pm-08-image-validation.md)
