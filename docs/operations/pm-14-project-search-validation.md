# PM-14 项目检索与统一定位验证

**状态：已通过网页端最终复审（accepted）。**

任务分支 `codex/pm-14-project-search`；基线 `0a9915b37344b59acf2d85aa6f7b9fbd9f48e061`（PM-13 accepted）。网页端复审接受候选 [`d53ab88`](https://github.com/Whatnamed/Morpho/commit/d53ab88455b282298f39574793227eb9c3f37ab2)，其与受测实现 `c56a9fa` 之间只有验收记录变更。正式收尾仅修改文档，复用最终实现的完整 Windows Quality。真实 Provider 付费请求 0 次。

主体受测提交 [`8b3d305`](https://github.com/Whatnamed/Morpho/commit/8b3d305c54e62f10cf61f978e6f6e11f0efc3249) 的 [Windows Quality 47357041745](https://github.com/Whatnamed/Morpho/actions/runs/47357041745) 完整通过。Vitest 17 文件 / 167 用例，Electron dev 1 项、built 23 项、packaged 23 项。

| 验收 | 验证入口 |
| --- | --- |
| P14-01 索引与迁移 | `search/service.test.ts` 验证实际 FTS5 字面量、中文短词、中英混合词、特殊字符、不同对象与重复摆放、长段 UTF-16 定位和缓存重建。`document-reader.test.ts` 从已有对象、文件、资产、摘录、回收、记忆、会话与图像记录的 Schema 9/10 迁移，比较原事实及 SQLite 完整性。 |
| P14-02 增量与版本 | `search/service.test.ts` 验证文件名早于正文、改写/重命名/移动/缺失及重关联、采用版、回收恢复、已提交文字和记忆修改、撤销、坏 Office、扫描 PDF；定点暂停提取验证迟到结果不覆盖新版本、关闭排空及重开不重复提取。 |
| P14-03 搜索 UI | `tests/project-search.spec.ts` 从实际 Electron 主窗口验证按钮和 Ctrl+K、焦点、中文输入法组合、键盘选择、默认排序去重、分类、现有命令、无模型与项目隔离。 |
| P14-04 真实定位 | 同一 Electron 用例核对真实 PDF 第 2 页、Markdown 长段后部、DOCX 表格段、PPTX 实际关系顺序、文字高亮、分区、显式隐藏恢复、资源文件找回及记忆命中；返回能恢复真实阅读位置和窗口状态，不覆盖已有 AI 草稿。版本、变更及固定身份也见 P14-02/05 和 PM-13 回归。 |
| P14-05 Agent | `pm07.test.ts` 使用 Responses 回环服务发现部分索引文件名、过滤已隐藏/回收对象与其他 Session，按命中的文件 ID、版本、单元及 offset 调用 `read_material`；版本变化拒绝原范围，普通检索未创建资产。 |
| P14-06 Windows 宿主 | 主体及定点修复均通过各自实现 SHA 的完整 Windows Quality。built 与 packaged 均实际执行 PM-14 搜索与定位；修复后的回归也在两种运行方式通过。主体的 Agent Lab 本地 scripted 场景通过。 |

## 最终复审定点修复

最终实现 [`c56a9fa`](https://github.com/Whatnamed/Morpho/commit/c56a9fa564c945d049ed4dd1b295643c24b20896) 的 [Windows Quality 47364555556](https://github.com/Whatnamed/Morpho/actions/runs/47364555556) 第二次完整通过：lint、typecheck、Vitest 17 文件 / 168 用例、Electron dev 1 项、build、built 24 项、打包、packaged 24 项及产物上传。第一次仅既有 PM-08 V10 图像编辑测试触及 5 秒超时，其余 167 项单测通过；本机单独通过，同一 SHA 第二次重新运行通过，未改动该测试。此处为验证记录补录，不改变受测实现或测试。

- `search/service.test.ts` 用同一对象、同一修订的隐藏普通摆放与可见固定摆放复现错绑；改写原文件后，正文命中分别带回实际摆放、可见状态、来源和版本，并按版本实际回读两份不同的字节。默认 Agent 发现仅排除隐藏摆放的内容命中，仍可通过项目资源找到独立原文件。同类重复摆放不增加正文提取与结果。
- `tests/project-search.spec.ts` 从真实 Electron 搜索命中进入阅读器并摘录，验证采用版和固定历史保留真实的原文件与修订身份，独立固定文档不填造 `fileId`，普通文件仍保留文件身份。索引架构、解析器、搜索 UI 和统一返回机制不变。

## 早期验证与修正

- [47353418990](https://github.com/Whatnamed/Morpho/actions/runs/47353418990)：新增工具合同改变固定上下文开销，三个紧预算 fixture 超限。按新工具声明校准 fixture，保留原预算行为断言。
- [47353902286](https://github.com/Whatnamed/Morpho/actions/runs/47353902286) 第一次仅既有 PM-08 V10 图像编辑单测触及 5 秒超时；本机定点与同 SHA 重跑通过。第二次达到 Electron dev，发现桌面桥精确合同尚缺 `search`，补齐固定白名单断言，未放宽桥接。
- [47355975462](https://github.com/Whatnamed/Morpho/actions/runs/47355975462) 的 built 门禁发现 PM-11 导航同时出现两个返回入口。合并为项目共享返回按钮；剪贴板回归在复制前显式等待保存提交，不改变复制语义。

## 索引限额和未纳入范围

- 单项目顺序提取，一次读取使用既有格式预算；每份正文索引最多 400 万 UTF-16 代码单元及 25,000 个实际单元，每次最多写 64 个片段。正文超预算、无文字或提取失败不影响名称搜索。文件名扫描尚未提交时，首次查询可能尚无该文件。
- UI 单次最多 40 条，Agent 最多 20 条；相关度、标题/字面词优先并稳定去重。短原文补充有界，不承诺任意字符或大库中的穷尽结果。扫描页未做 OCR，Office 仍为真实文本视图，HTML 交付物复用既有隔离预览。
- 不检索其他项目或 Session 流水，不新增外网搜索、探索批次、嵌入检索或永久搜索快照。正式视觉及 PM-10 的 Windows 默认应用选择、资源管理器双击仍由负责人验收。
