# 阶段复审整改验收

2026-12-11 网页端最终复审通过，状态为 **accepted**。阶段审查基线为 `aefba5e7fcfd029e160785c5afea86c4295cd5a1`；最终受测提交为 [`3645e90dcfb4f81418f3a01ac81cacc77a2bcd4a`](https://github.com/Whatnamed/Morpho/commit/3645e90dcfb4f81418f3a01ac81cacc77a2bcd4a)，来自 `codex/v1-stage-review-fixes`。收尾提交仅更新文档。

## 已验收整改

- 演进视图创建固定历史摆放前，以 AssetService 的持久快照和按哈希复用机制固化原始字节。验证源文件外部改写后仍可读取原版本并完成备份、还原；无法取得原字节时不以当前文件替代。
- 从演进视图再次普通放置时，已有普通摆放（含隐藏摆放）按资源入口规则创建独立可编辑副本；保留首次候选晋升、已移出内容重放及固定历史摆放语义。
- 从演进视图经会话、探索消息或生图结果卡打开样品盘会切回主画布，可返回原演进位置；画布原位操作不变。
- 不含对话的备份与独立复制使用中性会话存根标题，保留必要 ID、来源关联、记忆与设计历史。包含对话时原会话标题不变。
- [项目存储架构](../architecture/project-storage.md)同步项目搜索已支持探索批次的现状。

## 最终联合验证

- [Windows Quality 48785994107 第 2 次](https://github.com/Whatnamed/Morpho/actions/runs/48785994107/attempts/2)对应最终受测 SHA，**部分通过，不记为全绿**。依赖安装、lint、typecheck、Vitest 214/214、Electron dev 1/1 及构建通过。built 32/34，整改相关的样品盘导航、演进和备份用例通过；PM-21 和 PM-10 两个既有用例在前置界面等待阶段超时。远端打包与 packaged 未执行。[远端测试产物 16522884722](https://github.com/Whatnamed/Morpho/actions/runs/48785994107/artifacts/16522884722)
- 本机 Windows 同一 SHA：定向单测 10/10，`npm run package` 成功，样品盘导航、演进、备份三个直接相关的 packaged 用例 3/3 通过。保留 `temp/v1-stage-review-packaged-3645e90/` 与 `temp/reviews/morpho-v1-stage-review-2026-12-11.md`。
- 网页端接受上述联合证据。首轮旧单测超时已由同 SHA 第二次 Vitest 全通过覆盖；不把定向 packaged 当作完整 packaged 验证。未重复运行门禁，也未扩大既有人工验收范围。
