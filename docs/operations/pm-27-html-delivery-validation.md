# PM-27 HTML 交付验证

状态为 **accepted**。网页端最终复审接受 [`4abea86`](https://github.com/Whatnamed/Morpho/commit/4abea869abd7dde9f34c140ef4b5801517872886)（仅补录验收记录，实际业务代码及测试证据对应受测实现 [`1d5a6f0`](https://github.com/Whatnamed/Morpho/commit/1d5a6f059d0c6941570b0729ef53b5782dfdf19f)）。实施基线为 `c61d4e060cf27d43fb2d4d46d90658b3a8814331`，主体业务实现为 `e531a3aa89c2f961ccdc09c7fc775eb626c71f78`。继续使用 Schema 16。

## 实施

- 区级问 AI 带入框架、素材和交付区身份。Agent 按需启用 HTML 工具，读取选定修订与有界 HTML 正文，用实际素材及其摘要生成版本包。当前稿在原对象上追加修订，旧稿和附件可继续使用。固定历史摆放可先建立独立副本。
- 生成包落在 `deliverables/html/<稿名>--<UUID>/`，入口为 `index.html`。静态页面由模型排版，宿主生成按钮与键盘翻页。支持相对图片、CSS、WOFF、WOFF2、TTF 和适用的 data URI。每稿最多 100 页、99 个附件、64 MiB，HTML 最多 160,000 UTF-16 字符。外部或缺失依赖会阻止生成稿发布及完整导出。
- 同一版本及附件选择用于隔离预览、浏览器打开、对象／交付区／项目分享导出。备份和独立副本经现有 Workspace 修订与资产关系取得新旧版本和附件。

## 文字轻改

可编辑当前生成稿页内带唯一 `data-morpho-text` 的单一纯文本节点，支持显式闭合的 `h1`–`h6`、`p`、`li`、`span`、`figcaption`、`blockquote`、`td`、`th`。编辑器最多显示 100 个可定位块，每块可输入 4,000 字符。中文和 HTML 特殊字符以原文字保存。标签、CSS、翻页脚本和未修改块保持原字节。保存使用 OCC，同对象写入可撤销修订。导入稿、固定历史稿、重复标记、富文本及动态或结构变化由「问 AI 修改」处理。

## 验证

- 领域用例覆盖同对象新修订、旧稿及字体之外的附件保真、冲突与取消、保存失败、撤销／重做、资料变更、三种导出范围、含／不含对话的 ZIP 恢复及独立复制。
- Electron 组合用例通过真实工作台、Backend 和回环 Responses 运行制作与重修，检查回执、封面、预览、轻改、实际 PNG/CSS/TTF、旧稿浏览器入口和导出。在断网 Electron 窗口分别打开新稿目录和解压后的旧稿 ZIP，检查实际字体加载和翻页。PM-11 原有隔离用例继续执行。
- 本地定向验证已确认按需工具声明和预算边界。最终受测实现 [`1d5a6f059d0c6941570b0729ef53b5782dfdf19f`](https://github.com/Whatnamed/Morpho/commit/1d5a6f059d0c6941570b0729ef53b5782dfdf19f) 的 [Windows Quality 48888896034](https://github.com/Whatnamed/Morpho/actions/runs/48888896034) 一次完整通过：`npm ci`、`lint`、`typecheck`、Vitest **222/222**（24 个文件）、Electron dev **1/1**、build、built E2E **37/37**、package 及 packaged E2E **37/37**。[测试产物](https://github.com/Whatnamed/Morpho/actions/runs/48888896034/artifacts/16579720032)
- 真实付费 Provider 调用 0 次，费用 0。组合用例每次使用 8 次回环 Responses 请求。正式视觉、真实模型成稿质量和 macOS 留待后续验收。
