# 桌面运行手册

## 环境与命令

Windows x64 为当前验证平台。开发/CI 使用 Node 24（最低 22.19.0）及 npm；实际宿主 Node 由 Electron 提供。锁定版本：Electron 45.5.0 / electron-vite 6.0.0 / electron-builder 26.18.0 / React 19.2.7 / `@xyflow/react` 13.0.3 / TypeScript 6.0.3 / Zod 4.6.7 / Pi Core 与 pi-ai 1.6.1。

```powershell
npm.cmd ci
npm.cmd run dev
```

`npm ci` 的根 postinstall 调用 Electron 自带安装器，确保首次 dev 前已有匹配二进制（需要下载或本机缓存）。应用启动后不需要 `.env.local`、Supabase 登录、Provider 或在线服务。保留开发机原有私密文件，不将其打包。正式视觉尚未定稿；启动界面仅显示真实宿主状态与版本，断连时不展示过期运行信息。

| 命令 | 实际行为与前置 |
| --- | --- |
| `lint` / `typecheck` / `test` | ESLint、Main/后端、Preload、Renderer、测试各自 TS 环境、Vitest 合同与进程管理测试 |
| `dev` | electron-vite 编译并打开真实 Electron；Vite 只供 Renderer 开发资源与 HMR |
| `agent:lab` | 在 Node 下独立执行 `inspect`、`scripted` 或 `live`；见 [PM-09 命令与验证](pm-09-agent-lab-validation.md) |
| `test:e2e:dev` | 实际调用 `npm run dev`，通过临时调试端口连接实际窗口，退出并清理隔离 profile |
| `build` | 生产 Main、utilityProcess 子入口、单文件沙盒 CJS Preload、Renderer；输出 `out/` |
| `test:e2e` | 先 `build`；Playwright Electron 启动生产构建并做真实跨进程验收 |
| `package` | 构建并生成 `dist/win-unpacked/Morpho.exe` 与 `resources/app.asar` |
| `test:e2e:package` | 先 `package`；直接启动真实 Windows 可执行文件，验证 asar 内模块路径与完整宿主链 |

本批产物为本机测试用 unpacked 应用，未签名、未制作安装包、未安装到系统。不承诺 macOS/Linux 分发。

主工作台的「演进」可离线查看派生、时间和历史记忆。只有明确确认「润色脉络标题」才调用文本模型，宿主最多等待 55 秒，模型调用限 45 秒，可从显示菜单取消。历史图像的编辑和生图沿用正常的模型配置和付费入口。参见 [PM-24 验证](pm-24-evolution-view-validation.md)。

「矩阵」支持视角、CMF 和轮次横评。拖入待归位图片或跨格移动会更新路线和当前维度。整列选择与框选可以发起批量补图，单格和批量都先显示各格参考及总张数。已保存结果落入主画布，在「补图结果」可以继续查询或重试对应槽位。分类和比较可离线使用。参见 [PM-25 验证](pm-25-matrix-validation.md)。

顶栏「演示」从当前工作视图进入主画布编排。点击对象或分区选入，编排自动保存。播放时用方向键、空格或底栏跳页。「自由查看」可预览图片、阅读 PDF 和打开只读的 HTML 安全预览。关闭预览保留自由查看现场，退出演示恢复进入前的工作位置。只有点击「AI 建议顺序」才发起文本请求，建议可修改、采用或丢弃。

主画布「分区」展开可绘制交付区。选区、矩阵及跨区拖入使用独立固定版本。画布提示来源更新时，可在独立副本的详情检查并采用新版。固定历史摆放只读。「导出此区」按实际成员输出，项目分享可勾选交付区。快速生图及会话确认卡可选择成品交付区。参见 [PM-26 验证](pm-26-presentation-delivery-validation.md)。

项目升级后需使用支持相应 [SQLite Schema](../architecture/project-storage.md) 的版本打开。GR-05 使用 Schema 18，升级保留旧 UUID 路径和任务，旧版应用不能写入新库。

### 验证约定

按改动选用本地 lint、typecheck、Vitest、生产构建、Electron 定向测试和 GitHub Actions Windows Quality。完整验证可由具备实际宿主的本地或远端环境承担，已有有效证据可以复用。优先把会占用桌面的用例放到远端，验证记录保留各项证据对应的提交和环境；现有 CI 门禁与测试框架不变。

## 宿主诊断与边界

- `window.morpho` 提供 `getState/getRuntime/reconnect/onState`、`project/chooseDirectory/onProjectChange`、`desktopProject/droppedProject/takeProjectEntries/onProjectEntry/onWorkbench/onFlush`、`asset/importFiles`、`importDroppedFiles/pasteClipboard/openExternal`、`model/credential/onDiagnostic`、`preferences/memory/exportMemoryMarkdown/onMemoryChange`、`skills/mountSkillDirectory/manageSkill/openSkill/onSkillChange`、`session/onSession`、`search` 及 `image/onImage`。各工作台通过 `settingsWindow` 打开或定位独立设置窗，设置窗使用[单独的 preload](../architecture/desktop.md)。订阅返回 unsubscribe，目录和导出路径来源为系统对话框、受信拖放、宿主默认父目录或已登记项目，外部链接仅允许 `http(s):`。
- 状态来自真实后端握手，包含连接中、已连接、断开、错误、关闭中。普通请求 5 秒超时，Skill 详情与文件管理请求 30 秒，资料请求和 `htmlText` 读取 300 秒，PDF worker 60 秒，文本/Office worker 15 秒。启动握手上限 15 秒，模型诊断推理上限 45 秒，获取模型列表上限 25 秒。交付稿文字保存会等待后端返回新修订或错误。后端断开时拒绝在途请求，重连清理旧宿主且不重放请求。结果未确认时重新打开交付稿核对文字。
- 正常关闭停止接收新请求，通知后端关闭后退出；未响应时等待 2 秒再终止，并有额外 2 秒退出上限。关闭项目和窗口时先等待聊天草稿与画布视口保存结果，若存在未保存工作或待抢救后台图像，提示对应项目与处理入口。异常会在 Main 日志中明确报告。
- 默认启动一个工作台。所有窗口共用一个后端。重复启动交付有效的 `.morpho` 入口，已打开项目会还原并聚焦所属窗口与标签。`morpho-asset://thumb|original/<projectId>/<assetId>` 依打开项目、真实资产记录与有效源文件授权。`morpho-asset://cover/<projectId>/<revision>` 支持已关闭项目的指定封面，校验真实列表和库身份。非法路径参数返回 400。[资产服务](../architecture/asset-services.md)
- `--compatibility-probe` 是显式离线诊断参数：在真实 utilityProcess 中导入 Pi、创建临时 SQLite 文件库、验证后删除；报告位于 `getRuntime().probe`，日常启动没有该字段。例：`npm.cmd run dev -- -- --compatibility-probe`，或 `.\dist\win-unpacked\Morpho.exe --compatibility-probe`。零 Provider 请求。
- 测试只使用隔离 profile、临时数据库；故障控制、临时 test preload 和 Main 调试注入均留在测试侧，不进入发布 IPC。

## 当前桌面操作入口

Agent Lab 的外部 `live` 模式沿用 [PM-09](pm-09-agent-lab-validation.md) 的明确授权、独立凭证和总请求额度。可加 `--protocol openai-responses|openai-completions|anthropic-messages|google-generative-ai`，默认 Responses。`--loopback` 仍使用固定的 Responses 夹具。辅助压缩计入请求总数，live 模式禁止提交图像。

下列组合键是默认值。设置、项目搜索、问 AI、返回工作位置可在「设置 → 操作与快捷键」中改绑；阅读器和会话各自的 `Ctrl+F` 查找不在这组改绑项内。

- **项目与工作台**支持从主页或标签栏 `+` 新建。用「导入 → 本地文件夹」或拖入目录打开项目或确认原地初始化。主页可搜索、排序、置顶、归档、重定位、改名、更换封面、移出列表和回收项目。可在本窗拖动排序，右键关闭其他或右侧标签。
- **独立窗口**从主页项目菜单选择「在新窗口打开」。已有标签可以拖出窗口或右键「移至新窗口」，Esc 取消拖动。移动会接续工作视图、选区、资料面板、会话和草稿，并保留撤销记录及运行任务。未完成的编辑按提示先保存或取消。移动最后一个项目后原窗回到主页。
- **关闭与退出**关闭一个工作台窗口只处理其项目。关闭最后一个工作台窗口会退出应用，所有工作台一起检查未保存内容及后台任务。活动会话将停止，已提交图像保留任务身份，重开后继续观察。其他窗口可以发起备份与复制，若所属窗口有未保存内容，先完成保存或抢救。移除已打开的项目要先在所属窗口关闭。详见 [PM-28 验证](pm-28-multi-window-validation.md)。
- **找回本次编辑** 后端断开后点击「重新连接」，从主页在原窗口重新打开项目。项目设置可分别保存或放弃名称、概况与指令。HTML 轻改与图像编辑重读原修订，若版本不符需先核对。全局设置留在独立窗口。关闭前检查未保存范围，备份、复制或移动受阻时返回原工作台处理。以上编辑保留在进程内，不在备份、抢救清单或应用重启恢复承诺内。
- **阅读与摘录**可从文档节点、资源内容/文件页、保留版本和摘录的「查看原文」打开。阅读器内 `Ctrl+F` 检索，`Alt+←` 返回上次跨区工作位置。PDF 可选原页文字或截图，Markdown、DOCX 和 PPTX 使用可选择的文本视图。外部打开所读版本时使用临时副本。[PM-13 实施验证](pm-13-document-reader-validation.md)
- **项目搜索**用工作台「搜索」或 `Ctrl+K`。按画布、资源、探索、记忆、交付和命令筛选，回车打开结果，`Alt+←` 返回。扫描期间可先使用已有结果；正文索引失败时仍可按文件名查找，也可在浮层重新索引，不需要配置模型。[PM-14 实施验证](pm-14-project-search-validation.md)
- **全局设置**可通过主页或 `Ctrl+,` 打开同一个独立窗，关闭后返回调用现场。「操作与快捷键」可改画布导航、框选、会话发送方式和常用快捷键。区域工具启用时，按住 `Space` 再左键拖动可临时平移；松开后仍可绘制分区。「存储与诊断」可修改默认项目父目录及调试开关。「通用」可重新创建独立示例项目。默认父目录优先使用可写的非系统固定盘，回退至用户目录的 `Morpho Projects`，手动选择存入 `preferences.json`。[PM-16 实施验证](pm-16-settings-and-network-validation.md)
- **资料、外观与启动**在「通用」设置，主页头像菜单也可直达同一资料编辑器。主题为浅色、深色或跟随系统，语言为简体中文或 English。开启「恢复上次项目标签」后，正常退出前的有效项目标签在下次启动时恢复到一个窗口，显式项目入口优先激活。主页排序和网格/列表选择自动保存。
- **应用缓存与诊断**在「存储与诊断」。缓存仅包含持久工作台 session 的 HTTP 缓存，清理后重新统计。版本取自实际 Morpho、Electron 和 Chromium。调试目录在首次成功写入记录后可打开。[PM-30 验证](pm-30-app-preferences-validation.md)
- **Windows 文件关联**可在打包版「设置 → 存储与诊断 → 项目和文件」中显式注册当前用户候选程序。确认后系统打开默认应用设置。在 Windows 中为 `.morpho` 选择 Morpho，再双击真实项目入口。自动化验证直接用解析后的 Windows argv 运行两个进程。账户的默认应用选择与资源管理器双击仍属 [PM-10 人工验收项](pm-10-desktop-projects-validation.md#windows-文件关联人工验收)。
- **保存失败与抢救**：真实保存失败逐项保留未保存命令并持续告警，可明确「重试保存」或「放弃此未保存操作」。历史项失效时先核对画布，再放弃该项并重新操作。结果未确认时，先查验实际结果再点「已核对，移除提示」。移除提示不会放弃后端的失败项。若后端随后确认写入失败，仍可逐项重试或放弃。视口写入失败可点「重试保存视口」，切换或关闭时也会尝试保存。各项分别解除，全部恢复后可继续备份和矩阵写入。抢救导出包含已提交 Workspace JSON、一致 DB、单独标记为 `uncommitted` 的未保存命令及草稿（`draft`/`chatDraft`/`memoryDraft`）与缺失说明；打不开的库可通过「导出所选目录原始数据库」保留原始文件。断连重连不自动重放写入。
- **备份、恢复与复制**：主页项目卡菜单或项目设置可创建 ZIP 和独立副本，默认包含完整对话。使用主页「导入 → 项目备份」选择 ZIP 并恢复到独立目录。若保存异常阻止采集，可从同一工作台导出可抢救数据。恢复后可继续编辑原成果或开始新任务。[PM-22 实施验证](pm-22-project-backup-validation.md)
- **基本成果输出**：主画布右键或「更多」、对象详情历史修订、资源内容和文件、生图成品回执均可导出。项目设置「导出与备份」或主页项目菜单可打包分享；选择项目与应用数据目录之外的位置。检查部分导出的缺失清单后再交接。[PM-21 实施验证](pm-21-basic-delivery-validation.md)
- **模型、代理与搜索**：「模型与服务」选择[对话协议与 Base URL](../architecture/model-access.md#对话协议与出站绑定)或[图像连接](../architecture/image-service.md#当前图像接入)，保存服务商后单独录入凭证。Anthropic 地址不带 `/v1`，Gemini 地址包含版本，模型 ID 不带 `models/`。「AI 偏好」管理默认模型和全局指令。「网络与搜索」管理公共出站代理及 Tavily 凭证和开关。每次对话诊断或 Tavily 测试都会发出一次对应请求，可能产生额度消耗。回环验证使用隔离 profile 和合成凭证。
- **AI 会话、项目记忆与 Skills**：工作台顶栏「项目设置」维护项目概况、指令与 Skill 覆写，「项目记忆」可编辑、导出及前向撤销。右下角「问 AI」或 `Ctrl+L` 打开会话窗口，布局可在自由浮窗、贴靠、半屏和全屏间切换。会话各自保存草稿、模型、滚动锚点及工作位置，面板内 `Ctrl+F` 查找消息和过程。添加内容可带入画布选区、项目资源、本地资料和有效 Skill。会话直接导入的资料登记在项目内。默认 Enter 发送，可在「设置 → 操作与快捷键」或会话输入工具栏改为 Ctrl+Enter。运行中可补充或停止，待确认及处理中的图像保留原槽位入口。[PM-15 实施验证](pm-15-ai-conversation-validation.md)
- **图像快速生成与恢复**：为 GrsAI 或 fal 设置模型、凭证、比例和分辨率后，画布「文字生图」或单选图片后「生图」直接授权，会话确认卡确认后逐张执行（1–2 张自动落空位，3 张以上留批次卡）。有任务 ID 且原连接匹配时可「继续查询原任务」。已收到结果或回执可「恢复保存」。没有任务 ID 的未知提交无法查询，重新生成前须确认可能重复扣费。旧记录保留，无关资料仍可回收。fal 的「请求远程取消」只发取消请求，继续以原任务查询结果为准。
- **图像编辑**：双击画布图片，或从浮条「编辑」、右键「编辑图像」进入。裁剪、旋转、镜像和批注可保存到本地修订，提取局部建立独立图片。「生成」按当前参数授权，可选择先优化指令；「问 AI」把所选材料加入当前草稿。编辑单张自动放在源图附近，多张通过胶片条选放或收成叠卡。关闭编辑器后可在工作台「生图结果」继续处理原批次。当前连接按支持画幅联动扩图，参考图超限需减少附加图或换模型。结果文件按关键词和唯一后缀命名，文件冲突时移开占用文件并「恢复保存」。扩图返回比例明显不符时，在对应任务卡「抢救导出」中查看原图，报告的 original 标记表示服务商原始结果。[GR-05 验证](gr-05-image-outpaint-publication-validation.md) · [PM-18 实施验证](pm-18-image-editor-validation.md)
- **探索**从「资源 → 探索」、来源旁锚点或会话回执打开样品盘。点选后用「放上画布」提交所选，主动收起或 Esc 保留候选。未选择的原位盘自然离开时全留；浮窗可拖动，画布保留原视口。清理前会显示可清理数量及跳过原因。[PM-19 实施验证](pm-19-exploration-validation.md)
- **共享预览与同步看图**：主画布单选图片按 `Space`（不拖动画布）或右键「预览 (Space)」、资源内容/文件页预览读取及探索样品盘单图预览均打开同一全屏查看器；三处多选 2–4 张纯图片点「对比」进入同步看图，按归一化图像区域同步缩放与平移，`Alt+拖拽` 临时微调单图对齐，「适应画面」与「重置对齐」各自独立，单张 `×` 仅移出当前比较；可对真实活动图片切换星标与视觉基准，探索候选可直接放上画布；`Esc` 恢复进入前工作现场且不触发探索样品盘自然全留。[PM-20 实施验证](pm-20-shared-preview-validation.md)
- **Skill 管理**从主页左栏或设置窗的「Skills」进入，对应项目的管理从工作台「项目设置」进入。可在详情预览、定位或外部打开 `SKILL.md` 和参考文件（取决于来源和类型）。自管 UTF-8 文本可「编辑」，用 `Ctrl+S` 或「保存」提交；如果磁盘版本有变化，草稿不会覆盖对方的文件。移窗前需先保存或取消编辑，关闭标签、窗口或退出会提示未保存内容。Windows 授权来源支持磁盘热重载，目录移动或监听异常后可用「更多 → 刷新 Skills」重新扫描并恢复监听。无需服务商配置。[PM-17 验证](pm-17-skill-management-validation.md) · [PM-29 验证](pm-29-skill-editing-validation.md)

项目关闭时若 SQLite 仍有读取者，工作台保留草稿和抢救导出入口。可关闭提示，待读取结束后重新关闭项目。该提示本身不阻止备份或矩阵写入。

## 旧 Web 保留与隔离（V01）

2026-12-01 负责人明确确认：Vercel `jiajie-s-projects/morpho` 早已断开 Git 自动部署，涵盖 Production 与 Preview；保留现有线上 Web 部署、域名、环境及 Supabase，不删除项目或数据。负责人指示无可读连接时不再阻塞本次切换。

GitHub 历史部署记录为 Production `8170341193`、Preview `8170329449`，均对应 commit `e1d989fad51464ec1d0b9c9fe08fea47d9ff3159`。此前访问部署地址返回 Vercel SSO 302。[历史 Vercel 部署](https://vercel.com/jiajie-s-projects/morpho/2nBaUWs91KbCNcHivSzNECxZwnko)

此次未修改 Vercel、域名、Supabase、环境变量或线上数据；仓库 CI 只有质量与宿主测试，没有部署 hook。生产配置隔离结论来自负责人的确认，不将历史自动部署记录当作当前仍连接的证据。合入 main 前仍按任务边界确认隔离成立。

2026-12-02，PM-08、PM-09 和 M0-Fix-01～03 收尾均核对 GitHub Production / Preview 最新部署仍是上述历史记录，仓库仅有 Windows Quality 工作流。此前 Vercel 只读项目查询返回 404，Git 断连状态沿用负责人确认。

## M0 验收索引

M0 全部任务及工程整改批次均已通过网页端最终复审（accepted），详细逐项记录集中于 [M0 阶段验收记录](m0-validation.md) 及专题验收文档：

| 范围 | 状态 | 最终实现基线 | Windows Quality CI | 详细记录 |
| --- | --- | --- | --- | --- |
| PM-01 桌面宿主与边界 | accepted | [`a1f7bf5`](https://github.com/Whatnamed/Morpho/commit/a1f7bf520bb459821ef0f2f398e5927c693416bf) | [CI 46534532679](https://github.com/Whatnamed/Morpho/actions/runs/46534532679) | [PM-01 验证证据](m0-validation.md#pm-01-验证证据) |
| PM-02 项目存储与领域命令 | accepted | [`8791b0f`](https://github.com/Whatnamed/Morpho/commit/8791b0f6b3b5f699d86681058059e8ce992782f6) | [CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668) | [PM-02 项目操作与验证](m0-validation.md#pm-02-项目操作与验证) |
| PM-03 资产与真实资料读取 | accepted | [`46761bd`](https://github.com/Whatnamed/Morpho/commit/46761bd6e00922bbb00f8ff53fd6e6245b6f142e) | [CI 46572718313](https://github.com/Whatnamed/Morpho/actions/runs/46572718313) | [PM-03 资产与资料验证](m0-validation.md#pm-03-资产与资料验证) |
| PM-04 基础工作台与主画布（I0） | accepted | [`3604bc2`](https://github.com/Whatnamed/Morpho/commit/3604bc2a3bfaf0a575818d2c5be168caadfe99f6) | [CI 46584870315](https://github.com/Whatnamed/Morpho/actions/runs/46584870315) | [PM-04 工作台与主画布验证](m0-validation.md#pm-04-工作台与主画布验证) |
| PM-05 模型接入、凭证与 V08 实测 | accepted | [`fea38f7`](https://github.com/Whatnamed/Morpho/commit/fea38f7ccef4a80848bee631db05eaa8cf94d25a) | [CI 46636556098](https://github.com/Whatnamed/Morpho/actions/runs/46636556098) | [PM-05 模型接入验证](m0-validation.md#pm-05-模型接入验证) |
| PM-06 Pi Runtime 与 Session | accepted | [`bb326f9`](https://github.com/Whatnamed/Morpho/commit/bb326f9926220afe49b73c0edd92822151b33a69) | [CI 46622234089](https://github.com/Whatnamed/Morpho/actions/runs/46622234089) | [PM-06 Runtime 与 Session 验证](m0-validation.md#pm-06-runtime-与-session-验证) |
| PM-07 Context、连续记忆与 Skill | accepted | [`27325d9`](https://github.com/Whatnamed/Morpho/commit/27325d981ba5929db570ff245f1c041414bdacdf) | [CI 46655938188](https://github.com/Whatnamed/Morpho/actions/runs/46655938188) | [PM-07 Context、连续记忆与 Skill 验证](m0-validation.md#pm-07-context连续记忆与-skill-验证) |
| PM-08 统一 ImageService 与 GrsAI 实测 | accepted | [`f64d29c`](https://github.com/Whatnamed/Morpho/commit/f64d29cbe7ed5bec3f632bda49743dcecd6d1eb0) | [CI 46828848678](https://github.com/Whatnamed/Morpho/actions/runs/46828848678) | [PM-08 图像服务验证](pm-08-image-validation.md) |
| PM-09 同核 Agent Lab 与 Responses 实测（I1） | accepted | [`0ca4422`](https://github.com/Whatnamed/Morpho/commit/0ca4422ca416174d5530b51efd25caa2a65389b3) | [CI 46843454698](https://github.com/Whatnamed/Morpho/actions/runs/46843454698) | [PM-09 运行与验收](pm-09-agent-lab-validation.md) |
| M0-Fix-01 本地保存、退出与资产路径 | accepted | [`8f36191`](https://github.com/Whatnamed/Morpho/commit/8f3619179f0b50426f144be711de0604d883c71b) | [CI 46880777614](https://github.com/Whatnamed/Morpho/actions/runs/46880777614) | [M0-Fix-01 验证](m0-validation.md#m0-fix-01-验证) |
| M0-Fix-02 会话压缩与项目记忆预算 | accepted | [`305450b`](https://github.com/Whatnamed/Morpho/commit/305450ba1824703a44295ee5ccaeded26c5cd930) | [CI 46886395953 #2](https://github.com/Whatnamed/Morpho/actions/runs/46886395953/attempts/2) | [M0-Fix-02 验证](m0-validation.md#m0-fix-02-验证) |
| M0-Fix-03 图像任务观察结束与恢复 | accepted | [`eb87443`](https://github.com/Whatnamed/Morpho/commit/eb87443ce9413b08ed0f70e6b766216a180a6fad) | [CI 46892842433](https://github.com/Whatnamed/Morpho/actions/runs/46892842433/attempts/1) | [M0-Fix-03 验证](m0-validation.md#m0-fix-03-验证) · [批次集成验收](m0-validation.md#m0-工程整改批次集成验收) |
