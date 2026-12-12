# PM-30 低频应用偏好与诊断管理验证

2026-12-12 · validating，待网页端复审。计划基线为 `3ffab43b36861550a85b84d6938646d5d59bf49d`。

## 行为与边界

- `preferences.json` 继续使用版本 1。旧文件自动补齐默认值，应用偏好默认浅色、简体中文、启动主页、最近打开与网格。个人资料从主页和「通用」进入同一个编辑器，头像经调用窗口的文件对话框选择，限制输入 12 MiB 和 2400 万像素，保存最长边不超过 128 像素的 WebP。资料与 Agent 全局自定义指令独立。
- Electron `nativeTheme` 驱动主题，工作台和设置使用已有偏好通知同步。English 和简体中文使用随应用打包的固定文案及 `Intl`，项目名称、用户正文、模型回复和原始服务日志保留原文。图片检查画面和 PDF 页内容保留原有渲染处理。[Electron nativeTheme](https://www.electronjs.org/docs/latest/api/native-theme)
- 应用正常退出时核对真实窗口标签、项目 owner 与退出 checkpoint，后端正常停止后再落盘。恢复有效项目到首窗，顺序为主要窗口的标签、再按创建顺序接续其他窗口标签。活动项目或主页取自退出前最近聚焦的工作台。显式 `.morpho` 入口优先，未列入恢复清单的后台图像任务仍走原有恢复链路。
- 可清理范围为 `persist:morpho-workbench` 的 HTTP 缓存，使用同一 Electron Session 的 `getCacheSize` / `clearCache`，清理后重读。项目源文件、库与项目衍生缓存、应用配置、凭证、Skills 和调试记录均保留。运行时版本来自 `app.getVersion()` 和 Electron，调试目录复用现有入口。[Electron Session](https://www.electronjs.org/docs/latest/api/session#sesclearcache)

## 验证

- `tests/pm30-app-preferences.spec.ts` 在真实 Windows Electron 测试头像选择、取消、恢复默认、跨窗同步、主题及中英文实际渲染，覆盖窄设置窗、键盘焦点、缓存和错误反馈。使用同一隔离 profile 真实退出与重启验证应用偏好、项目顺序、主页活动状态、失效路径及显式入口。
- 单元验证覆盖版本 1 兼容、字段更新、并行资料保护、坏配置保留、头像类型及输入大小限制。
- 线上付费调用 0。跟随系统用宿主模式和受控媒体变化验证，物理 Windows 设置切换、双屏、macOS、资源管理器文件关联及正式视觉验收另有人工边界。
