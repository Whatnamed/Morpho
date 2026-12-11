# PM-26 画布演示与交付区验证

状态为 **validating**，等待网页端复审。任务分支为 `codex/pm-26-presentation-delivery`，起点为 main 的 `3cbc0622d987f12c5b636176c56078b6c39a32da`。

最终受测实现提交为 `4e0d7ebb8f3815be5e90eb4855e91c79df5f0312`。自 `2f16ba7bec881223ba744c2c0a2ede19d969f6bf` 起，后续代码只调整选区工具条布局，并增加窄窗覆盖。

## 已实施

- 主画布和矩阵可选用素材。交付区通过 Workspace 管理成员和几何，以独立对象保存实际选用字节、来源修订和所选摆放。主动采用在同一对象上建立新修订。区成员可拖出，区可解散，来源和选用素材可分别回收。
- 区级问 AI 带入固定修订且明确提示无法带入项，成品确认卡和快速生图可显式填写目标交付区。区级及项目分享复用同一导出服务。已登记 HTML 附件按相对路径输出。
- 每项目保存一套演示顺序。编排和巡游复用主画布与相机。AI 建议单次显式调用，可在原编排之外编辑，采用时写入项目。自由查看使用共享预览和文档阅读器。

## 本地证据

- Windows 本地通过 `npm run lint`、`npm run typecheck` 和生产构建。全量 Vitest 以 `npm test -- --maxWorkers=1` 通过 219/219（23 个测试文件），使用仓库原有用例时限。此前定向复测以单 worker 和 15 秒用例上限通过 120/120。
- 受影响的生产构建 Electron 用例通过 4/4，覆盖 PM-26 组合路径、PM-21 项目分享以及 PM-11 画布、叠卡和已登记 HTML 的隔离预览。最终选区工具条修复在 PM-26 和 PM-20 built 用例通过复测，其中 PM-26 验证了 900 像素窗口里的多选与资料面板操作。组合路径确认区级问 AI 只带入草稿，目录导出取消保留现场，播放及共享预览退出后恢复矩阵和主画布相机，重开后保留编排。
- 最终实现的 Windows 打包通过。真实打包产物的 PM-11、PM-15、PM-20、PM-21 和 PM-26 定向 Electron 用例通过 6/6。
- PM-26 领域组合用例验证同一来源修订下的可变当前文件与固定历史具有不同真实字节。覆盖编辑与来源隔离、主动采用、撤销重做、回收恢复、ZIP 与项目副本、文档及 HTML 附件的实际导出。
- 图像回环用例覆盖独立槽位成功和失败、交付区改名后的稳定落点、区级和通用分享范围重叠时的成品去重，以及解散后保留成功成品。
- 实际 Provider 调用 0 次。采用已有文本及图像回环夹具。

## 远端验证

- 最终实现的 [Windows Quality 48838740987](https://github.com/Whatnamed/Morpho/actions/runs/48838740987) 完整通过。包含依赖安装、lint、typecheck、Vitest 219/219、Electron dev 1/1、生产构建、built 36/36、Windows 打包和 packaged 36/36。PM-26 组合用例在 built 与 packaged 均通过。

### 前一候选的验证记录

- [Windows Quality 48833314482 尝试 1](https://github.com/Whatnamed/Morpho/actions/runs/48833314482/attempts/1) 通过安装、lint 与 typecheck，Vitest 通过 217/219。既有 PM-25 矩阵参考和 V01 Schema 5 迁移用例均达到原 5 秒时限，后续步骤跳过。这两项在相同实现下以默认时限本地定向复测通过。
- [尝试 2](https://github.com/Whatnamed/Morpho/actions/runs/48833314482/attempts/2) 通过安装、lint 与 typecheck，Vitest 通过 218/219。前一次的两项通过，既有 V10 图像编辑编译用例达到原 5 秒时限，后续步骤跳过。
- [尝试 3](https://github.com/Whatnamed/Morpho/actions/runs/48833314482/attempts/3) 通过全量 Vitest 219/219、Electron dev 1/1 和生产构建。Built 通过 34/36，PM-15 停在新建项目弹窗，PM-20 的资源面板按钮被选区工具条遮挡。PM-26 内的窄窗工具条修复已提交，PM-15 与 PM-20 定向 built 复测均通过。

## 人工复审范围

项目使用中的演示节奏和交付区工作体验、正式视觉及 macOS 仍待验证。
