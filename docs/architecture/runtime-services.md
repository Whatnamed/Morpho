# 当前 Agent Runtime 与 Session 服务

PM-06 已通过网页端最终复审（accepted）及 V01–V13 离线验收。验收依据为[固定实现 `bb326f9`](https://github.com/Whatnamed/Morpho/commit/bb326f9926220afe49b73c0edd92822151b33a69)和 [Windows Quality CI 46622234089](https://github.com/Whatnamed/Morpho/actions/runs/46622234089)。

PM-06 在 Electron utilityProcess 内运行。纯 Node 入口是 `src/backend/agent/runtime.ts` 的 `AgentRuntime(projects, assets, models, emit, options?)`。每次受理创建一个 Pi Core 1.6.1 `Agent`，启动一次 `prompt`，由 Pi 执行顺序模型—工具循环。PM-09 可直接 import 此类并通过构造参数提供 StreamFn 和受控工具目录。桌面 IPC 只接受业务请求。

## 接口与所有权

| 入口 | 行为 |
| --- | --- |
| `request({type:'list'/'create'/'select'/'get', ...})` | 查询或选择本项目会话。首次进入工作台时建立默认会话。get 返回可显示的历史、Run 终态、检查点、保存告警与当前流式快照。 |
| `draft / settings / send` | 独立保存草稿、显式引用、可选模型 ID 与思考档位。受理时在同一短事务中插入 running Run、用户输入及冻结引用，并清空该会话草稿。send 返回 runId。 |
| `steer / stop` | 指定 projectId、sessionId 和 runId。补充先入库，在 Pi 取用时追加用户消息。未取用的补充在会话内显示。停止独立于草稿保存，保留未发送草稿，等待已开始的工具结算。 |
| `compact / retrySave / activity` | 手动压缩、重试本地会话记录、查询项目活动数。切换项目或会话继续后台执行。 |
| `window.morpho.onSession` | 文本、思考、工具进度和语义更新携带所属 Run。项目级保存告警带原 Session ID。返回面板时通过查询重建视图。 |

Schema 4 在原项目连接中增加 `sessions`、`runs`、`session_entries`、`compaction_checkpoints`。每项目至多一个选定会话，每会话至多一个 running Run。消息按复合主键 `(sessionId,seq)` 排序，以复合外键绑定同一 Session 的 Run。消息和检查点均追加写入。网络等待期间不持有 SQLite 事务。

## 每次模型请求

- Pi 系统消息携带 Core Prompt 与真实工具定义。轨迹取最新检查点和之后的消息。请求尾部加入最多 20 个活动对象、20 个摆放的实时标识和版本，以及当前输入的冻结引用。
- 后端以实际对象、修订、摆放和资产关系核验输入。主题卡、链接提供修订文本。显式文档通过 PM-03 冻结为稳定附件，按需读取 PDF 页或 Markdown 段落。图片使用稳定资产派生的 512 边长以内 PNG，扫描页可读取真实页图。持久历史保存实际有界文本以及像素的 assetId、variant、page。冻结句柄完成附件发布后即释放。
- 本轮显式图片在受理前检查模型能力，当前请求所需页图及工具图像继续走严格能力检查。有效历史经过压缩选择后，视觉模型从原冻结资产回放像素，纯文本模型收到真实历史文字、稳定资产引用与像素未重新送达的说明。摘要也标明纳入该次压缩的历史图像引用及像素送达情况。
- 第一个请求使用受理时解析的配置，其后每步重新解析会话模型、思考档位、凭证及路由。PM-05 adapter 实时转递原生事件，验证 Responses 终止后才交付最终助手消息，实际 usage 单独记录。错误仅保留安全分类。每 Run 最多 12 次对话请求和 48 次工具调用，每次对话请求限时 60 秒。
- 输入估算使用序列化 UTF-8 字节数的一半，图片另计每张 1600 tokens。预留档案输出预算（上限 4096）。实际请求超过可用输入的 72% 时尝试压缩较早完整轮次，保留最近完整轨迹与待确认边界。摘要请求选辅助档案，缺省沿用会话模型，限时 45 秒、至多 2048 输出 tokens。有效摘要和覆盖范围提交后才更新后续前缀。原历史保留。

## 工具与停止边界

`workspaceTools` 注册 read_workspace、read_object、read_material、create_topic、edit_topic、layout_canvas。工具以 Zod 校验执行参数并生成 draft-7 输入 Schema。模型通过 content 收到实际范围、对象标识与冲突，details 为工作台保存定位、撤销和范围信息。

创建与初始放置、成组布局均使用一个 Workspace batch。编辑按观察到的修订及对象版本写入，移动使用独立摆放版本，保留原引用。共享命令 COMMIT 后通知现有画布，工作台使用原有撤销栈。固定历史只读。

Pi 等待 message_end 订阅完成，随后才进入工具。写工具在提交前检查宿主归属和停止原因。Tier 2 在 beforeToolCall 进入 awaiting_approval，同批后续调用产生未执行结果。Tier 1 由宿主拒绝直到 PM-07 提供授权语义。普通参数错误和 OCC 冲突可作为工具结果继续。取消、致命保存失败和待确认经 finishTurn 结束。当模型流尚在途时 Stop 同时中断出站与 Pi。当前生产工具全部为 Tier 0。

Responses 因 `max_output_tokens` 返回 `incomplete` 时，adapter 保留 Pi 的 `length` 终止、已到达的文本及服务商报告用量。Pi 为同一回复中的工具调用生成未执行结果。`finishTurn` 以 `failed` 和输出上限原因结束 Run。

正常关闭项目在 ProjectService 串行入口外等待运行结束。重开将残留 running 改为 interrupted，给未配对调用追加「可能已提交，先核对工作台」的结果。保存故障保留内存中的记录供本地保存重试或抢救导出。抢救目录内的 sessions.json 和一致 SQLite 副本分别保留可得的未落盘数据和已提交数据。重试本地保存只补记录。

操作与验收入口见[运行手册](../operations/runbook.md#pm-06-runtime-与-session-验证)。
