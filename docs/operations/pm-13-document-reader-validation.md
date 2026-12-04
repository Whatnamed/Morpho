# PM-13 完整阅读器验证

**状态：accepted（2026-12-04 网页端最终复审）。** 接受候选 [`d51e349`](https://github.com/Whatnamed/Morpho/commit/d51e34952d9d48492392892706f889943aa85961)；该提交仅补录验证，生产代码与受测提交 `24b2c08` 一致。

基线 `5dcc5025c5c5031c9f2d8e9ae160e4ded5bb87a2`（PM-12 accepted）。原任务分支 `codex/pm-13-document-reader`。真实 Provider 付费请求 0 次。

主体复审前的受测提交 [`74daa79`](https://github.com/Whatnamed/Morpho/commit/74daa79404c7102928cde2b35a9f342d51d04bc2) 的 [Windows Quality 47336758317（第 2 次）](https://github.com/Whatnamed/Morpho/actions/runs/47336758317/attempts/2) 全部通过。该提交与 [`3e31220`](https://github.com/Whatnamed/Morpho/commit/3e312208006e4b57954729ec7a65007176d40399) 的生产代码相同，后者也有[完整成功记录](https://github.com/Whatnamed/Morpho/actions/runs/47336401156)。第 1 次运行的唯一失败是既有 PM-08 图像编辑单测触及 5 秒超时，本地定点和同 SHA 重跑均通过，图像测试断言原样保留。

| 验收组 | 验证入口 |
| --- | --- |
| P13-01 文档服务 | `document-reader.test.ts` 使用真实 Markdown、PDF、DOCX、PPTX，核对段内接续、UTF-16 XML、PPTX 关系顺序及空白幻灯片、扫描页、包类型、重复路径、DTD、外部幻灯片和解压预算。导入 DOCX 后分别核对当前文件、采用版及保留版正文。 |
| P13-02 阅读器 | `tests/document-reader.spec.ts` 从真实 Electron 的资源和画布打开文档，检查书签、真实页缩略图、原页、搜索高亮、Office 导览、分屏和全屏、重开及指定位置优先，并核对固定版本外部打开使用临时 PDF 副本。 |
| P13-03 摘录 | 同一 Electron 测试用鼠标选 PDF 文字和旋转页矩形，验证 Windows 剪贴板文字与 PNG、原页独立裁图像素、对象登记及撤销/重做。后端用例核对固定选区、坐标和 240 × 200 裁图，并用 SQLite 触发器验证登记失败时回滚与发布文件抢救路径。 |
| P13-04 来源与迁移 | 更新和移走原件后核对固定字节、独立复制、编辑、重开、反跳和摘录关系。已有项目迁移从填充数据的 Schema 9 开始，比较资产、真实文件、回收站、修订、会话、记忆和图像账本，执行 SQLite `quick_check` 与 `foreign_key_check`。 |
| P13-05 Agent | `pm07.test.ts` 使用 Responses 回环服务读取实际请求，核对当前/指定范围和全文请求、长段补读、PPTX、送达的扫描页及旋转 PDF 区域像素、同源引用歧义、重开及纯文本续聊。Electron 验证带入现有草稿。 |
| P13-06 Windows 宿主 | lint、typecheck、构建及打包通过。Vitest 160 项通过，Electron dev 1 项，built 22 项，unpacked package 22 项。后两组均实际执行 PM-13 阅读器用例和既有资源版本、原图/页图协议、HTML 隔离回归。 |

## 复审边界

正式视觉待负责人定案。Office 提供文本视图，版式和嵌入对象可通过系统应用查看。扫描页保留真实像素。文字选区最多跨 8 个单元并包含 16,000 字符，矩形选区在同一 PDF 页内。Windows 默认应用选择及 Explorer 双击仍属于 PM-10 手工验收。

## 最终复审与实现验证

修正受测提交 [`24b2c08`](https://github.com/Whatnamed/Morpho/commit/24b2c086cbbc1088318c4d317d064d5c0e861d6c) 的 [Windows Quality 47341891679](https://github.com/Whatnamed/Morpho/actions/runs/47341891679) 完整通过。Vitest 162 项（含两项复审定点用例），Electron dev 1 项、built 22 项、packaged 22 项。最终复审接受上述验证结果；收尾仅更新文档，不修改业务代码、不重复运行完整门禁。本轮真实 Provider 付费请求 0 次。

- P13-04 固定资产文档改名后，导览按来源对象及实际资产关联找回原摘录。定点测试用两份共用同一固定资产的独立文档，分别检查改名前的摘录和当前导览结果。
- P13-05 范围引用在冻结前核对对象、修订、适用摆放和资料身份。允许普通文件、采用版、历史修订、固定摆放和原件已移除的摘录反跳。定点测试覆盖无关文件、无关资产、已移出或不匹配的摆放及错误的版本。
