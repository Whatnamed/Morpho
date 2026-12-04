# PM-13 完整阅读器验证

基线 `5dcc5025c5c5031c9f2d8e9ae160e4ded5bb87a2`（PM-12 accepted）。任务分支 `codex/pm-13-document-reader`。真实 Provider 付费请求 0 次。

| 验收组 | 验证入口 |
| --- | --- |
| P13-01 文档服务 | `document-reader.test.ts` 使用真实 Markdown、PDF、DOCX、PPTX，核对段内接续、UTF-16 XML、PPTX 关系顺序及空白幻灯片、扫描页、包类型、重复路径、DTD、外部幻灯片和解压预算。 |
| P13-02 阅读器 | `tests/document-reader.spec.ts` 从真实 Electron 的资源和画布打开文档，检查书签、原页、搜索高亮、Office 导览、分屏和全屏、指定位置优先。 |
| P13-03 摘录 | 同一 Electron 测试用鼠标选 PDF 文字和旋转页矩形，验证 Windows 剪贴板文字与 PNG、原页独立裁图像素、对象登记及撤销/重做。后端用例核对固定选区、坐标和 240 × 200 裁图。 |
| P13-04 来源与迁移 | 更新和移走原件后核对固定字节、独立复制、编辑、重开、反跳和摘录关系。已有项目迁移从填充数据的 Schema 9 开始，比较资产、真实文件、回收站、修订、会话、记忆和图像账本，执行 SQLite `quick_check` 与 `foreign_key_check`。 |
| P13-05 Agent | `pm07.test.ts` 使用 Responses 回环服务读取实际请求，核对当前/指定范围和全文请求、长段补读、PPTX、送达的扫描页及旋转 PDF 区域像素、同源引用歧义、重开及纯文本续聊。Electron 验证带入现有草稿。 |
| P13-06 Windows 宿主 | 由 Quality 工作流执行 lint、typecheck、Vitest、Electron dev、built 和 unpacked package 门禁。保留资源版本、原图/页图协议和 HTML 隔离预览等既有回归。 |

## 复审边界

正式视觉待负责人定案。Office 提供文本视图，版式和嵌入对象可通过系统应用查看。扫描页保留真实像素。Windows 默认应用选择及 Explorer 双击仍属于 PM-10 手工验收。
