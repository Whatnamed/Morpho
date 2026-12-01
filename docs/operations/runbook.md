# 桌面运行手册

## 环境与命令

Windows x64 为当前验证平台。开发/CI 使用 Node 24（最低 22.19.0）及 npm；实际宿主 Node 由 Electron 提供。锁定版本：Electron 45.5.0 / electron-vite 6.0.0 / electron-builder 26.18.0 / React 19.2.7 / TypeScript 6.0.3 / Zod 4.6.7 / Pi Core 与 pi-ai 1.6.1。

```powershell
npm.cmd ci
npm.cmd run dev
```

`npm ci` 的根 postinstall 调用 Electron 自带安装器，确保首次 dev 前已有匹配二进制（需要下载或本机缓存）。应用启动后不需要 `.env.local`、Supabase 登录、Provider 或在线服务。保留开发机原有私密文件，不将其打包。正式视觉尚未定稿；启动界面仅显示真实宿主状态与版本，断连时不展示过期运行信息。

| 命令 | 实际行为与前置 |
| --- | --- |
| `lint` / `typecheck` / `test` | ESLint、Main/后端、Preload、Renderer、测试各自 TS 环境、Vitest 合同与进程管理测试 |
| `dev` | electron-vite 编译并打开真实 Electron；Vite 只供 Renderer 开发资源与 HMR |
| `test:e2e:dev` | 实际调用 `npm run dev`，通过临时调试端口连接实际窗口，退出并清理隔离 profile |
| `build` | 生产 Main、utilityProcess 子入口、单文件沙盒 CJS Preload、Renderer；输出 `out/` |
| `test:e2e` | 先 `build`；Playwright Electron 启动生产构建并做真实跨进程验收 |
| `package` | 构建并生成 `dist/win-unpacked/Morpho.exe` 与 `resources/app.asar` |
| `test:e2e:package` | 先 `package`；直接启动真实 Windows 可执行文件，验证 asar 内模块路径与完整宿主链 |

本批产物为本机测试用 unpacked 应用，未签名、未制作安装包、未安装到系统。不承诺 macOS/Linux 分发；Agent Lab 在 PM-09 引入，目前无 `agent:lab` 命令。

## 宿主诊断与边界

- `window.morpho` 提供 `getState/getRuntime/reconnect/onState` 和 PM-02 的 `project/chooseDirectory/onProjectChange`；不暴露原始 Electron、通用文件、SQL、Shell 或测试控制能力。订阅返回 unsubscribe，目录须经系统选择或真实项目索引授权。
- 状态来自真实后端握手，包含连接中、已连接、断开、错误、关闭中；请求有 ID、5 秒超时，启动握手上限 15 秒。后端断开时拒绝在途请求；重连清理旧宿主且不重放请求。
- 正常关闭停止接收新请求，通知后端关闭后退出；未响应时等待 2 秒再终止，并有额外 2 秒退出上限。异常会在 Main 日志中明确报告。
- 默认单窗口、单后端；重复启动恢复/聚焦已有窗口。`morpho-asset://thumb|original/<projectId>/<assetId>` 在实际工作台 session 注册，目前没有项目授权，合法 ID 请求一律 403，非法结构 400。项目目录授权已由 PM-02 接入，真实资产读取授权由 PM-03 实施。
- `--compatibility-probe` 是显式离线诊断参数：在真实 utilityProcess 中导入 Pi、创建临时 SQLite 文件库、验证后删除；报告位于 `getRuntime().probe`，日常启动没有该字段。例：`npm.cmd run dev -- -- --compatibility-probe`，或 `.\dist\win-unpacked\Morpho.exe --compatibility-probe`。零 Provider 请求。
- 测试只使用隔离 profile、临时数据库；故障控制、临时 test preload 和 Main 调试注入均留在测试侧，不进入发布 IPC。

## 旧 Web 保留与隔离（V01）

2026-12-01 负责人明确确认：Vercel `jiajie-s-projects/morpho` 早已断开 Git 自动部署，涵盖 Production 与 Preview；保留现有线上 Web 部署、域名、环境及 Supabase，不删除项目或数据。负责人指示无可读连接时不再阻塞本次切换。

当前环境没有可读取该项目配置的 CLI/连接，因此**未二次远端拉取项目配置**。此前只读核对：GitHub deployment `8170341193`（Production）记录 commit `e1d989fad51464ec1d0b9c9fe08fea47d9ff3159`，对应 [Vercel 部署记录](https://vercel.com/jiajie-s-projects/morpho/2nBaUWs91KbCNcHivSzNECxZwnko)；GitHub Preview deployment 为 `8170329449`。记录的部署地址返回 Vercel SSO 302，不能据此声称已验证线上应用页面或当前域名映射。

此次未修改 Vercel、域名、Supabase、环境变量或线上数据；仓库 CI 只有质量与宿主测试，没有部署 hook。生产配置隔离结论来自负责人的确认，不将历史自动部署记录当作当前仍连接的证据。合入 main 前仍按任务边界确认隔离成立。

## PM-01 验证证据

本地平台：Windows 11 x64，10.0.26300；开发 Node 22.23.5 / npm 10.9.9。实际 Electron utilityProcess：Electron 45.5.0 / Node 24.22.3 / SQLite 3.54.1 / Pi Core 与 pi-ai 1.6.1。以下结果对应已通过网页端复审（accepted）的固定验收基线 [`a1f7bf520bb459821ef0f2f398e5927c693416bf`](https://github.com/Whatnamed/Morpho/commit/a1f7bf520bb459821ef0f2f398e5927c693416bf)，[Windows Quality CI 46534532679](https://github.com/Whatnamed/Morpho/actions/runs/46534532679) 已成功。收尾仅同步文档，复用上述验证证据，不重新执行整套本地测试。

| 验收 | 实际证据 |
| --- | --- |
| V01 | 负责人确认已隔离并保留；配置读取与线上页面可用性验证的限制如上 |
| V02 | `npm ci`；根 package/lock 与桌面入口一致；旧 Next/tldraw/Supabase 依赖及 Web 专用脚本退役 |
| V03 | `npm run lint`、`npm run typecheck`、`npm test`；Vitest 10 项覆盖边界校验、请求 ID、超时、握手、断连、旧连接隔离和退出 |
| V04 | `npm run test:e2e:dev`：1 项，实际 npm dev 窗口、沙盒桥、utilityProcess、请求、订阅、断连重连及退出 |
| V05 | `npm run build`、`npm run package`、`npm run test:e2e:package`：2 项；真实 exe、asar 内后端入口和 Pi 解析路径 |
| V06 | built/packaged E2E：安全偏好、Renderer 无 Node/raw IPC；真实 IPC 非法负载、非可信窗口来源被拒；外部导航/新窗口阻断，生产 inline script 被 CSP 拒绝 |
| V07 | 24 个真实并发请求、状态事件与取消订阅；Vitest 额外验证逆序返回按 ID 匹配 |
| V08 | 实际杀死后端、缺失入口启动失败、请求发送时真实终止宿主；请求失败、UI 断开、重连恢复且仅一个后端 |
| V09 | Windows 第二实例恢复已最小化窗口且自身退出；正常关闭后 Main 与后端 PID 均退出 |
| V10 | 实际 Renderer fetch 命中已注册的协议；未授权 ID 为 403，直接路径及 query path 为 400 |
| V11 | dev/packaged 真正 utilityProcess 导入两包，createModels 与 Agent 离线构造；版本与 asar 路径断言，无模型调用 |
| V12 | 同一宿主临时文件 DB：WAL/FULL/外键读回、提交回读、非法外键拒绝、FTS5 MATCH=1、backup 重开回读=1 |
| V13 | 当前入口/历史链接及 Windows CI 已同步；`git diff --check`；验收基线的 Windows CI 46534532679 成功 |

Playwright 截图输出到忽略的 `test-results/`，每次执行覆盖前次结果；CI 上传该目录并保留 7 天，本地临时结果在 accepted 收尾后清理。有效复现依据是固定验收提交的锁文件、上述命令与 `tests/desktop.spec.ts`，不提交完整日志或二进制。该 PM-01 验收基线尚未实施项目业务、正式视觉、真实 Provider 或旧 Web 维护。

## PM-02 项目操作与验证

状态：已通过网页端最终复审（accepted），固定验收基线 [`8791b0f6b3b5f699d86681058059e8ce992782f6`](https://github.com/Whatnamed/Morpho/commit/8791b0f6b3b5f699d86681058059e8ce992782f6)，[Windows Quality CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668) 成功。实施基于 main `6bbc0d05c51241432d2fbed5e1e9f54517fdb465`；本次收尾仅更新文档并 fast-forward 合入 main，不修改验收实现、不启动后续任务。实际接口见[当前项目服务](../architecture/project-services.md)。

当前真实入口：填写项目名 →「选择父目录并新建」；有效项目用「打开项目目录」；普通素材目录需明确点击「选择素材目录并原地初始化」。目录索引显示 available/missing/unavailable，从索引打开核对预期 projectId，原路径被其他项目替换时明确拒绝；直接选择目录仍可打开该目录的实际项目。缺失记录可重新定位并核对身份。可切换已打开项目、关闭、从索引重开。

进入项目后，输入标题和正文创建主题卡及摆放；可修改正文、独立复制、右移摆放、移出、撤销/重做。数据通过同一受限 IPC 提交到 utilityProcess 的正式项目服务。临时界面没有 React Flow、文件扫描或正式首页。

真实保存失败逐项保留未保存命令并持续告警，无关操作成功不清除。可明确「重试保存」或「放弃此未保存操作」；仅对应操作成功重试或明确放弃后移除。抢救导出包含已提交 Workspace JSON、一致 DB、单独标记为 uncommitted 的未保存命令/当前草稿及缺失说明，资产留在原项目，不冒充完整备份。打不开的库可通过所选目录的「导出所选目录原始数据库」保留原始文件；越界的内部链接会被拒绝。断连后重新连接只查询状态，不自动重放写入。

本地验证平台：Windows 11 x64 / 开发 Node 22.23.5；生产及打包 utilityProcess 为 Electron 45.5.0 / Node 24.22.3 / SQLite 3.54.1。固定验收源码与 [Windows Quality CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668) 覆盖下表全部检查；纯文档收尾复用这些有效证据，不重新执行整套本地测试。

| 验收 | 实际验证路径 |
| --- | --- |
| V01 | 真临时文件 DB：创建、写入、关闭、重开、服务重启及索引恢复；built/packaged 整个应用退出后重开回读 |
| V02 | 同名拒绝；素材及非 Morpho 内部数据保留；目录搬迁、同 ID 副本拒开、缺失保留、身份重新定位、入口补回；真实目录替换时索引身份核对；Windows 合法别名复用，DB/sidecar/入口 symlink 与内部 junction 越界拒绝 |
| V03 | 生产连接读回并强制 WAL/FULL/外键；真实 WAL checkpoint；生产与 asar 后端运行项目链路 |
| V04 | 新库/当前版本重开；fixture 顺序 1→2→3、不可逆前 Backup API 副本重开回读、失败迁移不推进；较新版本/损坏库逐字节保留 |
| V05 | 身份、不可变历史、唯一且归属正确的 head；真实外键拒绝错误 head；固定来源/摆放、独立复制共享资产但不共享正文编辑 |
| V06 | 同一对象正文与布局独立成功；移出不删对象、资产或文件 |
| V07 | 同服务两个旧基线写入一成一冲突；返回 baseline/current；无关对象与内容/布局不产生假冲突 |
| V08 | 中途 OCC、实际 SQLite 写失败、COMMIT 时延迟外键失败均整笔回滚，无孤立修订、错误版本、事件或 undoToken |
| V09 | 单项/批量及连续 Undo/Redo；版本递增、历史和共享文件保留；指定 token 撤销对象后再恢复摆放拒绝，连同同组其他写入回滚，版本与栈不变；合法组合恢复仍可用；重启无旧撤销项 |
| V10 | 事件回调通过另一真实连接读到已提交版本；失败/回滚零成功事件；unsubscribe、关闭清理 |
| V11 | 实际 SQLite trigger 写失败；已提交内容不变；真实窗口两份不同未保存内容及当前草稿进入单独抢救文件，无关布局成功不清除失败；明确放弃和实际重试只清除对应项；损坏库原始出口 |
| V12 | built/packaged 窗口经正式 IPC 创建、写入、关闭、重开、宿主重连及应用重启；沙盒/路径授权、已关闭拒绝、未知请求不重放；正常退出后 PID 消失、DB 可重开 |
| V13 | lint、typecheck、34 项 Vitest、dev 1 项 E2E、built 4 项 E2E、build、package、packaged 4 项 E2E、diff --check；保留 PM-01 Pi/SQLite/security 探针 |

Vitest 的项目集成测试位于 `src/backend/projects/service.test.ts`，24 项，全部使用隔离目录和真实 node:sqlite，Windows 用例建立真实 file symlink/junction，不用路径 mock。另有 PM-01 原 10 项合同/宿主单测。Electron `tests/desktop.spec.ts` 的项目用例在 Main 测试侧控制原生对话框选择，全部业务写入仍走发布 IPC；新增身份替换/内部路径用例，实际读取抢救产物核对未提交数据。故障 trigger 只存在于临时 fixture，不进入生产接口。复审基线 `29c42a8` / [Windows CI 46540203494](https://github.com/Whatnamed/Morpho/actions/runs/46540203494) 的有效验证保留；四项修复已随最终验收基线 [`8791b0f6b3b5f699d86681058059e8ce992782f6`](https://github.com/Whatnamed/Morpho/commit/8791b0f6b3b5f699d86681058059e8ce992782f6) 通过网页端复审，最终证据为 [Windows Quality CI 46544075668](https://github.com/Whatnamed/Morpho/actions/runs/46544075668)。

未验证 macOS、断电耐久或真实大规模设计资料；未实施 PM-03 的完整文件管线、PM-04 画布、Provider、备份恢复产品或系统文件关联。
