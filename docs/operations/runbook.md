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

- `window.morpho` 只有 `getState/getRuntime/reconnect/onState`；不暴露原始 Electron、文件、SQL、Shell 或测试控制能力。订阅返回 unsubscribe。
- 状态来自真实后端握手，包含连接中、已连接、断开、错误、关闭中；请求有 ID、5 秒超时，启动握手上限 15 秒。后端断开时拒绝在途请求；重连清理旧宿主且不重放请求。
- 正常关闭停止接收新请求，通知后端关闭后退出；未响应时等待 2 秒再终止，并有额外 2 秒退出上限。异常会在 Main 日志中明确报告。
- 默认单窗口、单后端；重复启动恢复/聚焦已有窗口。`morpho-asset://thumb|original/<projectId>/<assetId>` 在实际工作台 session 注册，目前没有项目授权，合法 ID 请求一律 403，非法结构 400。项目与真实资产授权由 PM-02/03 接入。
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

Playwright 截图输出到忽略的 `test-results/`，每次执行覆盖前次结果；CI 上传该目录并保留 7 天，本地临时结果在 accepted 收尾后清理。有效复现依据是固定验收提交的锁文件、上述命令与 `tests/desktop.spec.ts`，不提交完整日志或二进制。built E2E 2 项与 packaged 同样覆盖生产边界。未实施 PM-02/05、正式视觉、真实 Provider、项目数据迁移或旧 Web 维护。
