# PM-09 Agent Lab 运行与验证

2026-12-02 通过「开发-2」网页端最终复审（accepted），V01～V09 全部通过。M0 的 PM-01～PM-09 均已 accepted，I1 已达成。纯文档收尾复用定点修复后的验收与 CI，V08 实测及 PM-08 的图像原始证据继续保留。[验收实现 0ca4422](https://github.com/Whatnamed/Morpho/commit/0ca4422ca416174d5530b51efd25caa2a65389b3) · [Windows Quality CI 46843454698](https://github.com/Whatnamed/Morpho/actions/runs/46843454698) · [V08 证据提交 7c5b43a](https://github.com/Whatnamed/Morpho/commit/7c5b43a370223c45b9728bd1df1a47f75bf4adcb) · [PM-08 验收记录](pm-08-image-validation.md)

## CLI 命令

从仓库根目录运行。CLI 使用现有 Vite 构建独立 Node 入口及 PDF worker。

```powershell
npm.cmd run agent:lab -- --help
npm.cmd run agent:lab -- inspect --scenario pdf
npm.cmd run agent:lab -- inspect --scenario no-vision
npm.cmd run agent:lab -- inspect --scenario history-budget
npm.cmd run agent:lab -- scripted --scenario all
npm.cmd run agent:lab -- scripted --scenario payment-recovery
npm.cmd run agent:lab -- live --loopback --allow-network --max-requests 3
npm.cmd run agent:lab -- live --loopback --allow-network --max-requests 5 --compact
```

每个场景在 `temp/agent-lab/<scenario>-<随机后缀>/` 建立可保留的现场。使用 `--output <父目录>` 选择位置。目录含 `input/` 合成素材、`Studio/` 实际项目与 SQLite、`app-data/` 独立配置和 `result.json`。输出与命令行 JSON 走同一脱敏器。参数错误、场景断言或真实运行失败返回非零。场景通过与业务 Run 的挂起或预期失败分别报告。

`inspect` 使用实际 Context 投影。检查本轮输入时尚无该条消息的授权来源序号。历史预算检查只读现有历史和 checkpoint，未产生摘要请求、Run 或送达记录。脚本使用固定模型流，向独立回环图像 Provider 执行明确的模拟用户确认。live 回环使用生产 Responses adapter、真实工具、HTTP 及 Provider fixture usage。带 `--compact` 时前四次用于两轮对话，第五次请求保存摘要。把额度降到 4 可复现摘要请求在出站前被拦截。

### 外部 live

每次按实际授权选择端点、模型、档案、思考档位、代理和总请求数。先通过安全输入将凭证放入当前进程环境变量 `MORPHO_LAB_API_KEY`，Lab 不读取旧配置和本地 dotenv。下例使用直连，最多三次文本或辅助请求，输出上限 1024 tokens。图像提案保持待确认。

```powershell
npm.cmd run agent:lab -- live --allow-network --max-requests 3 --base-url https://api.aijws.com/v1 --model gpt-6-sol --profile aijws-sol --thinking low --network direct --prompt "先读取设计定义 Skill，再建立一张关于可拆卸外壳的主题卡，最后简短回复。"
```

直连或使用 `--network http --proxy HOST:PORT`、`--network socks5 --proxy HOST:PORT`。Lab 没有 Electron 系统代理解析，`system` 会明确失败。TLS、目标校验和 Responses 禁用重试沿用生产网络。额外的 `--compact` 与自动摘要都使用同一请求额度。

## 桌面调试记录

模型设置中的开关保存到 `preferences.json`，旧配置默认关闭。应用启用后在首次成功写入时创建 `~/.morpho/debug-traces/`。Lab 的 live 默认启用相同写入器，记录在该次场景的 `app-data/debug-traces/`。仅有模拟流或检查的场景没有 Responses wire 记录。

每个文件对应一次请求，含真实 SDK wire 正文、HTTP 响应状态与是否接受、实际运行投影和送达、工具调用与结果、结构化响应终态和服务商报告的 usage。用量缺失时标为未知。只有分母和读取量均有效时才附缓存读取比。图像字节被替换为省略标记，已知的资产、来源、页/区域及尺寸可在投影和工具观察中核对。wire 本身没有可靠映射时标为未知。模型连接诊断与图像 HTTP 请求不进入本期 trace。

记录可能包含项目正文。写入前去除凭证、鉴权头、签名查询、原始图片与 opaque 签名。开关以每次请求开始时为准，已开始的请求按其原设置结束记录。关闭保留旧文件。每条最多 1 MiB，最多 20 条，总计最多 20 MiB。超限内容显示截断或省略提示。只滚动管理自己的 trace 文件。目录被占用、遇链接或写入失败时停止新增并显示诊断状态，会话正常执行。

## 验收

| 验收 | 复现和证据 |
| --- | --- |
| V01 | Windows CLI 无 UI 启动。真实 SQLite、Sharp、PDF worker、内置 Skill 与独立输出均已使用。退出后重新打开隔离 DB 核对。 |
| V02 | PDF 场景对照同 fixture 的 inspect 与实际首步 Context。独立检查覆盖无视觉拒绝和历史预算用尽，模型请求为零。 |
| V03 | 六个脚本场景覆盖付费挂起与已知 ID 查询、OCC、PDF 文本/扫描页、无视觉拦截、单槽位重试及 SQLite 保存失败停机。 |
| V04 | 回环 live 完成 Skill 读取、主题卡写入、回复及辅助摘要。4 次请求额度可在出站前拦截第 5 次，待确认图像不提交。 |
| V05–V06 | Vitest 以 Responses fixture 验证 wire、用量、接受/失败/取消、跨片段凭证回显清洗、图片和签名 URL 省略。辅助摘要回归核对真实请求仍携带原始历史并写入 checkpoint，trace 与 Lab 输出清除序列化历史中的签名、密文、凭证及图像编码。验证有界保留、默认关闭、目录阻塞及工作台故障隔离。 |
| V07 | 既有 Electron PM-06 场景覆盖真实开关、偏好文件、固定目录入口，以及真实回环请求的启停与落盘。 |
| V08 | 实测与最终复审均通过。AiJWS 完成 Skill 读取、主题卡创建和回复。真实 Responses 请求 3 次，辅助摘要与图像请求均为 0。见下节。 |
| V09 | Windows Quality 工作流运行 lint、typecheck、Vitest、dev E2E、build、built E2E、Windows package 与 packaged E2E。 |

### V08 真实 Responses smoke

2026-12-02，标识 `V08-ENV-LOCAL-0ca4422`。正式 Agent Lab CLI 在隔离合成项目使用 `https://api.aijws.com/v1/responses`、`gpt-6-sol`、`low`，经本机已配置的 HTTP CONNECT 代理 `127.0.0.1:7988` 出站。凭证仅在启动进程内注入。首次本地启动因 PDF Worker 继承启动参数结束，核对该现场未创建会话、未发送请求。调整启动方式后的正式运行用满 3 次授权额度，均为对话请求，辅助摘要 0 次，图像请求 0 次。功能实现及质量门禁沿用 [0ca4422](https://github.com/Whatnamed/Morpho/commit/0ca4422ca416174d5530b51efd25caa2a65389b3) 与 [Windows Quality CI 46843454698](https://github.com/Whatnamed/Morpho/actions/runs/46843454698)。

| 请求 | 工具送达及完成状态 | Provider 输入 / 输出 / 合计 tokens |
| --- | --- | --- |
| 1 | HTTP 200 / `response.completed` / `toolUse`。调用 `skill_read`，读取内置 `builtin:design-definition/SKILL.md` 正文 320 字符。 | 2,413 / 39 / 2,452 |
| 2 | HTTP 200 / `response.completed` / `toolUse`。按调用 ID 核对 Skill 正文送达，调用 `create_topic`。 | 2,741 / 102 / 2,843 |
| 3 | HTTP 200 / `response.completed` / `stop`。按调用 ID 核对主题卡创建结果送达，回复已创建主题卡并确认位置。 | 3,097 / 32 / 3,129 |
| 合计 | Run `completed`，两个工具结果均为 `sent`。三次 Provider 均报告缓存读取、缓存写入和 reasoning tokens 为 0。 | 8,251 / 173 / 8,424 |

Workspace 差异为新增一张「可拆卸外壳 Brief」主题卡、一个修订和一个摆放，坐标 `(40, 220)`。卡片包含设计目标、已确认约束及开放问题。重新以只读方式打开 SQLite，确认该卡的实际 head 修订和零图像操作。素材、来源和 Memory 差异均为空。

本地证据保留在 `temp/agent-lab/V08-ENV-LOCAL-0ca4422/live/external-responses-dob24U/`，含 `result.json`、隔离 SQLite 和 3 条脱敏 trace。已按请求核对模型、思考档位、HTTP 接受、终态、usage 和工具输出配对。产物检查未发现实际凭证明文及其常见编码，trace 结构无鉴权头、Cookie、opaque 签名和原始图像编码。Git 仅收录以上验收摘要。
