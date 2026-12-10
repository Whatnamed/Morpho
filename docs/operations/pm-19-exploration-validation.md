# PM-19 探索候选验证

2026-12-10 · **accepted**。网页端最终复审接受 [`51c1834`](https://github.com/Whatnamed/Morpho/commit/51c183408f4ed9f809e0d3688e16601fcd514218)。最终有效 CI 为受测实现 [`695d494`](https://github.com/Whatnamed/Morpho/commit/695d4949bb1ec6ace6ec46dc87a71e6950a7a018) 的 [Windows Quality 48546987513（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/48546987513/attempts/2)。基线为 PM-18 accepted 的 `78450133914981373189117c10a9f58733937b5a`。真实付费 Provider 请求为 **0**。模型和出图验证使用脚本化 Runtime、合成凭证及回环服务。

| 验收组 | 实现与验证入口 |
| --- | --- |
| P19-01 迁移与身份 | `images/service.test.ts` 从真实 Schema 13 DDL 构造普通单图、普通三张、编辑多张、已有与移出实例及待查 attempt。断言旧计划与真实来源、重开、候选首放与独立副本、撤销重做、外键及零 POST。旧项目可证明曾摆放时记录历史事实，旧实例无精确首放时间。 |
| P19-02 Agent 与目的地 | `agent/runtime.test.ts` 在同一脚本化 Run 保存主画布主题卡及文字/图文候选，验证实际工具回执、来源与附图、无效来源和零付费调用。`tests/image-desktop.ts` 验证会话入口及真实方向预览授权。 |
| P19-03 图像分流与恢复 | `images/service.test.ts` 验证最终授权张数、部分结果、留盘后继续保存、恢复去重、晚到 attempt、候选事务回滚、明确画布目的地与 POST 数。Electron 验证 PM-18 胶片条所选结果和剩余候选在同一批次内。 |
| P19-04 原位、浮窗与锚点 | Electron 用真实非 100% 画布验证自然全留和后续保存、已有选择时点空白、浮窗移动、明确放置、盘内调序、Esc 收起，以及历史候选拖放的世界坐标。 |
| P19-05 历史与直接操作 | Electron 验证消息回执、历史名称搜索与重命名、PM-14 命中候选、问 AI 草稿。单图使用工作台原有预览，未摆放的图像直接交给 PM-18 编辑器。 |
| P19-06 清理与发现 | `agent/runtime.test.ts` 验证候选的清理预览、回收站、恢复、搜索与默认发现，以及移动、隐藏、其他内容和会话草稿的保护。 |
| P19-07 宿主 | Windows Quality 完整通过；Electron 开发态、生产构建和 Windows 打包版均运行了 PM-19 主流程，生产构建和打包版回归各 30/30。 |

## 初次候选 Windows Quality

初次候选受测实现为 [`c657dea5aa237df311991dc2778a4604940b0de7`](https://github.com/Whatnamed/Morpho/commit/c657dea5aa237df311991dc2778a4604940b0de7)。[Windows Quality 48514259779（尝试 4）](https://github.com/Whatnamed/Morpho/actions/runs/48514259779/attempts/4) 完整通过：`npm ci`、lint、typecheck、Vitest **191/191**（18 个文件）、Electron dev **1/1**、build 和 package 成功，built E2E **30/30**、packaged E2E **30/30**。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48514259779/artifacts/16393636620)。

[尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/48514259779/attempts/1) 的 built 套件、[尝试 2](https://github.com/Whatnamed/Morpho/actions/runs/48514259779/attempts/2) 和 [尝试 3](https://github.com/Whatnamed/Morpho/actions/runs/48514259779/attempts/3) 的 packaged 套件在既有用例上出现超时；尝试 4 复验同一 SHA 未改超时设置，以上套件完整通过。

## 网页复审定点修复

- 工作台的初次投影建立历史基线。项目重开后，未收起的历史批次不自动进入原位态，点击画布空白不会自动放置历史候选；仍可经探索历史、原消息及就绪提示找回。当前会话真正新增批次仍可正常原位展开。
- 自然离开只作用于产生该动作的原位批次。切盘或切到浮窗时取消旧定时器，迟到的离开回调也不得收起或放置后来打开的批次。已有的后台结果提示与明确全留后的晚到槽位放置逻辑保持不变。
- 补充实际 Electron 回归：重开含未收起批次的项目，验证空白点击不放置、就绪提示打开浮窗、新批次继续原位展开，以及旧节点点击的延迟离开不改变切换后的样品盘。

网页端最终复审采用的有效 Windows CI 对应实现为 [`695d4949bb1ec6ace6ec46dc87a71e6950a7a018`](https://github.com/Whatnamed/Morpho/commit/695d4949bb1ec6ace6ec46dc87a71e6950a7a018)。[Windows Quality 48546987513（尝试 2）](https://github.com/Whatnamed/Morpho/actions/runs/48546987513/attempts/2) 完整通过：`npm ci`、lint、typecheck、Vitest **191/191**（18 个文件）、Electron dev **1/1**、build 和 package 成功、built E2E **30/30**、packaged E2E **30/30**。[最终测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48546987513/artifacts/16408049042)。

[尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/48546987513/attempts/1) 在未修改的 PM-03 Schema 2 和 P19-01 Schema 13 迁移测试触发 5 秒超时（189/191）；本地定向复验 2/2，远端同 SHA 完整复验通过，未调整超时。修复轮真实付费 Provider 请求 **0**。

正式视觉、真实任务质量、默认张数体验和 macOS 留待人工验证。2–4 张图像的同步看图由 PM-20 接入。
