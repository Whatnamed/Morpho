# PM-30 低频应用偏好与诊断管理验收

2026-12-12 · accepted。网页端最终复审接受 `9b43c71ce703134170dd91b0b8445a7f2f09433b` 及下述联合验证证据。计划基线为 `3ffab43b36861550a85b84d6938646d5d59bf49d`。

## 行为与边界

- `preferences.json` 继续使用版本 1。旧文件自动补齐默认值，应用偏好默认浅色、简体中文、启动主页、最近打开与网格。个人资料从主页和「通用」进入同一个编辑器，头像经调用窗口的文件对话框选择，限制输入 12 MiB 和 2400 万像素，保存最长边不超过 128 像素的 WebP。资料与 Agent 全局自定义指令独立。
- Electron `nativeTheme` 驱动主题，工作台和设置使用已有偏好通知同步。English 和简体中文使用随应用打包的固定文案及 `Intl`，项目名称、用户正文、模型回复和原始服务日志保留原文。图片检查画面和 PDF 页内容保留原有渲染处理。[Electron nativeTheme](https://www.electronjs.org/docs/latest/api/native-theme)
- 应用正常退出时核对真实窗口标签、项目 owner 与退出 checkpoint，后端正常停止后再落盘。恢复有效项目到首窗，顺序为主要窗口的标签、再按创建顺序接续其他窗口标签。活动项目或主页取自退出前最近聚焦的工作台。显式 `.morpho` 入口优先，未列入恢复清单的后台图像任务仍走原有恢复链路。
- 可清理范围为 `persist:morpho-workbench` 的 HTTP 缓存，使用同一 Electron Session 的 `getCacheSize` / `clearCache`，清理后重读。项目源文件、库与项目衍生缓存、应用配置、凭证、Skills 和调试记录均保留。运行时版本来自 `app.getVersion()` 和 Electron，调试目录复用现有入口。[Electron Session](https://www.electronjs.org/docs/latest/api/session#sesclearcache)

## 验证

- `tests/pm30-app-preferences.spec.ts` 在真实 Windows Electron 测试头像选择、取消、恢复默认、跨窗同步、主题及中英文实际渲染，覆盖窄设置窗、键盘焦点、缓存和错误反馈。使用同一隔离 profile 真实退出与重启验证应用偏好、项目顺序、主页活动状态、失效路径及显式入口。
- 单元验证覆盖版本 1 兼容、字段更新、并行资料保护、坏配置保留、头像类型及输入大小限制。
- PM-29 回归暴露了标签切换等待 flush 时的竞态。现在以较新的标签选择为准，项目打开成功后保留真实标签及草稿。早期 Windows CI 的开发冒烟因图像序号文本多出空格失败，序号改为按语言整体格式化后，同一开发冒烟本机通过。
- 线上付费调用 0。跟随系统用宿主模式和受控媒体变化验证，物理 Windows 设置切换、双屏、macOS、资源管理器文件关联及正式视觉验收另有人工边界。

| 代码提交 | 证据 |
| --- | --- |
| `e3e88ed` | 本机 PM-16 设置与 PM-28 原图像任务恢复回归通过。PM-28 用例沿用原任务 ID，验证恢复无新增 POST。 |
| `fcf6feb` | PM-30 两条组合用例及 PM-29 跨窗草稿用例，本机 built 和 packaged 各 3/3。 |
| `aebfd5f5850b58993a49ab82afddf074ae6bd81b` | 本机 lint、typecheck、build、Windows package、Electron dev 1/1。PM-30 与 PM-13 阅读器定向 built 3/3，实际打包版 PM-30 2/2。 |
| `999b7b3854cf9717d50bf7cc97fe82fa4e22e9fb` | 本机构建及打包通过。PM-30 两条组合用例与 PM-28 多窗退出定向 built 和 packaged 各 3/3。 |

本机首次并行 Vitest 与 Electron 验证重叠，出现超时及临时文件清理错误。同一套偏好、后端及单元测试代码在前一候选的 Windows Quality 串行通过 228/228。该轮 CI 的开发冒烟停在图像胶片条的中文序号，后续步骤未执行。[Windows Quality 48960058367](https://github.com/Whatnamed/Morpho/actions/runs/48960058367)

`aebfd5f` 的 Windows Quality 通过 lint、typecheck、Vitest 228/228、Electron dev 及 build。built 43/44，PM-30 两条通过。唯一失败是 PM-28 多窗退出提示中的项目顺序。最终代码保留原退出提示顺序，最近聚焦的窗口只影响恢复清单顺序。[Windows Quality 48960577914](https://github.com/Whatnamed/Morpho/actions/runs/48960577914)

最终受测代码为 `999b7b3854cf9717d50bf7cc97fe82fa4e22e9fb`。远端 lint、typecheck、build、Windows package 全部通过，Vitest 228/228、Electron dev 1/1、built 44/44、packaged 44/44。[Windows Quality 48961829742](https://github.com/Whatnamed/Morpho/actions/runs/48961829742)

最终候选仅在上述代码基础上补齐记忆正文背景和标签栏活动文字两处深色 CSS。该候选本机 `npm run build` 通过。构建后的 Electron 通过 `nativeTheme` 切换明暗主题，计算样式确认浅色值维持原样，深色下记忆阅读正文、冲突正文及标签栏活动文字的对比度分别为 12.22:1、8.26:1、6.58:1。该 CSS 提交沿用上述 Windows Quality 证据。

## 部署隔离

合入前核对 GitHub 的 Production 和 Preview 最新部署仍为历史记录 `8170341193`、`8170329449`，均指向旧 Web 提交 `e1d989f`。当前提交树仅有 Windows Quality 工作流，PM-30 未改动部署配置。Vercel 的 Git 断连状态沿用[运行手册](runbook.md#旧-web-保留与隔离v01)中的负责人确认。
