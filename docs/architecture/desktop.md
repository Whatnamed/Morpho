# 桌面工程架构

> 已确认的桌面端目标架构。PM-01 工程与进程底座已通过网页端复审（accepted），功能领域按 Program Map 继续实施。产品行为见 [产品规格](../product/README.md)。研究依据：[技术收口稿](https://github.com/Whatnamed/Morpho-Notes/blob/fbb8a58ae17a3d7369769fc47f82d5f9d5d878c2/drafts/2026-11-26-desktop-engineering-architecture.md)；当前宿主实测见 [M0 阶段验收记录](../operations/m0-validation.md#pm-01-验证证据)。

## 技术路线

采用现有 Morpho Git 仓库内的桌面优先模块化单体：一个主要 Renderer 应用、Electron Main/Preload、一个本地后端 utilityProcess；不预建本地 HTTP 服务、微服务、Monorepo 编排工具或完整 Web 双端。

| 职责 | 选型与边界 |
| --- | --- |
| 桌面宿主与前端 | Electron + React + TypeScript；electron-vite 构建、electron-builder 打包；npm |
| 主工作画布 | React Flow；Workspace 为事实权威，Canvas 为呈现与交互 |
| 图像内部编辑 | Konva + react-konva，负责原图空间下的交互与标注、选区、Mask；不以 Konva 序列化代替领域数据 |
| Agent | Pi Agent Core + pi-ai + Morpho 领域 Harness；同核 Agent Lab |
| 存储 | 每项目 SQLite（优先 node:sqlite）+ 普通文件；统一领域写入口 |
| 运行期校验 | Zod v4 单源；共享 IPC 数据合同及工具参数 |
| 文档与图像处理 | pdfjs-dist 等；缩略图、PDF 栅格化具体实现由目标宿主的早期实测决定 |
| 测试 | Vitest；Playwright Electron 用于必要桌面交互测试（官方支持仍为 experimental） |

具体版本在实施时选择互相兼容的稳定版本并以 lockfile 固定；满足 [Agent Runtime](agent-runtime.md) 的 Pi Node 最低版本及 node:sqlite/FTS5/backup 实际可用性。Windows 为首要开发验证平台；macOS/Linux 的正式支持与分发不在本次提前承诺。技术方向已确认，若实际集成存在明确阻碍，可局部替换具体库，不预建多套兼容实现。

## 运行边界与依赖

```mermaid
flowchart TB
  UI["Renderer / React + React Flow + Konva"]
  PRE["Preload / 受限业务接口"]
  MAIN["Main / 窗口、系统、凭证、资产协议、进程管理"]
  HOST["utilityProcess Host / 消息适配"]
  subgraph NODE["纯 Node 后端模块"]
    AG["Agent Runtime / Context / Tools / Skills"]
    WS["Projects / Workspace / Session / Memory"]
    IMG["ImageService"]
    AS["Assets / Documents / Export"]
    DB["Storage / SQLite + 文件"]
    AG --> WS
    AG --> IMG
    AG --> AS
    IMG --> WS
    IMG --> AS
    WS --> DB
    AS --> DB
    IMG --> DB
  end
  UI <--> PRE
  PRE <--> MAIN
  MAIN <--> HOST
  HOST <--> AG
  HOST <--> WS
  HOST <--> IMG
  HOST <--> AS
  LAB["Agent Lab / Node"] --> AG
  DB --> LOCAL["用户项目目录"]
  AG --> REMOTE["模型与联网服务"]
  IMG --> REMOTE
```

- Renderer 负责界面、用户输入与交互中的临时状态。真实项目、会话与图像任务状态由后端拥有；不从 React/React Flow 状态反向构造整库保存。
- 默认启动一个工作台窗口。每窗有固定主页、自己的标签顺序和活动项，共用一个 Backend。Main 的 `Workbenches` 登记窗口，按后端解析出的真实项目 ID 串行分配、迁移和释放归属。打开项目时复用已有 owner，必要时还原并聚焦。目录索引全局共享，`list.opened` 在 Main 返回前按调用窗口过滤。
- 移动时源窗暂时停止交互，保存视图、阅读位置、聊天草稿等工作现场。隐藏的新窗注册事件并报告就绪，Main 复核归属和项目读取结果后转交项目，撤销原 HTML 预览授权。目标窗从现有后端重新查询，另接收画布选区、容器与展开叠卡。活动视图为矩阵时，同时交接当前维度的视口、图片与单元格选区，选区仅用于本次迁移。准备失败时释放源窗操作限制。迁移不执行项目关闭、会话停止、图像暂停或任务重提。
- Main 持有窗口、文件对话框、系统集成、凭证与受限资源协议，管理后端进程。不承担模型 Loop、SQL、文档解析或设计业务逻辑。
- 后端独立于 Electron API 和 DOM。utilityProcess 的启动入口与消息适配是薄宿主，Agent Lab 直接调用同一纯 Node 服务。一个后端可处理多个打开项目，每项目一条写入口；会话并行运行，数据库短事务串行。
- CPU 密集的 PDF/图片处理不应长时间阻塞 Main 或后端事件循环。先使用异步库及有界任务，确有计算负担时采用 worker_threads；不按业务模块各建进程或通用任务调度平台。
- 关闭项目标签涉及运行任务时说明影响；普通切换、AI 面板收起与编辑器退出不停止任务。正常关闭项目或应用时停止接受相关新命令，完成必要的本地保存、结束本地运行并关闭相应 DB；外部已提交图像任务依 ImageService 持久状态保留，不要求等待远端完成才允许退出。项目复制或备份恢复不继承可继续执行的旧付费请求，具体见[图像服务](image-service.md)与[项目存储](project-storage.md)。后端意外退出时 UI 标记断开/未保存，重建进程后重新查询状态；普通命令不自动重放，付费恢复按已有规则处理。

## IPC 与系统访问

Renderer 通过 contextBridge 暴露的窄业务 API 与 Main 通信。读写采用 invoke/handle 请求响应，流式输出与提交变更采用事件订阅；Main 与 utilityProcess 通过原生消息通道传递请求与响应。使用进程内请求 ID、项目/Session/Run ID 区分并发返回即可，不建持久消息总线。

- Main 验证调用窗口/frame、当前打开项目与 IPC 输入；后端按领域合同继续验证权限、引用、版本和数据。Renderer 无原始 ipcRenderer、任意 SQL、Shell 或全盘文件 API。
- 工作台请求须来自仍登记的 WebContents、顶层 frame 和精确入口 URL。项目编辑、会话、图像、关闭以及经过文件选择的写入都检查 owner。主页仍可操作目录、读封面、分享和备份。备份在选定保存位置后、复制在校验目标目录后，均向实际 owner 确认保存状态再提交后端。跨窗移除先引导到所属窗口。原生对话框使用经核验的调用窗口。
- Main 只注册一组 IPC 和 Backend 监听。项目、会话、记忆与图像事件发给当前 owner。全局偏好、模型、全局 Skill 与目录变化通知各工作台按需重读。设置窗保持单例，独立于发起窗口的生命周期。返回焦点及 Skills 导航使用最近发起方，来源窗已关闭时回到现有工作台。
- 全局设置各表单持有本次输入和基线，偏好使用现有 AppPreferencesProvider 通知快照。受信任设置窗经 SettingsAction.editing 仅上报类别、是否有修改、是否正在保存。Main 单独处理关窗和 Skills 跳转，退出时将风险合入工作台确认，取消后恢复交互。凭证仍只在独立安全窗口录入。
- 项目会话在原 Renderer 内存中持有设置、Skill、HTML、图像编辑、快速生图和矩阵补图草稿。收起和标签切换不释放会话。重连需显式重新打开项目，编辑器按原目标重读。移动或备份前向实际 owner 请求 flush，编辑保存中或仍有草稿时阻止交接。应用或 Renderer 崩溃不在恢复范围内。
- PM-16 设置窗复用 renderer 构建的 `#settings` 入口和同一个 utilityProcess。Main 按 WebContents、主 frame 和入口 URL 核验设置 IPC。设置使用独立 Electron Session 和专用 preload 接口子集。目录选择、示例和文件关联使用已有宿主动作，资产协议与项目命令仍由工作台持有。配置提交后通知工作台读取有效值，诊断事件只发给设置窗。
- 后端 COMMIT 后返回已保存结果并发送受影响 ID/版本的变更通知；Renderer 重连按实际状态重新查询。流式 token 只更新运行视图，避免每个 token 广播全项目；必要时合并 UI 高频增量，不压缩真实会话语义。
- 原生文件选择/拖入路径经宿主取得并限定授权范围；大文件以受控路径/流/资产 ID 传递，不把 File DOM 对象、Base64 或全部二进制经通用 IPC 往返。
- **项目入口及系统操作**：注册 `.morpho` 文件关联，Main 处理冷启动与已运行时的项目打开请求，入口仅定位同目录项目，由后端核验真实项目身份；入口丢失可从目录打开并重建。文件选择、打开目录/外部软件、项目删除到系统回收站由宿主 API 完成，不将通用文件或 Shell 权限暴露给 Renderer。项目内部回收站由[项目存储](project-storage.md)负责。
- 当前 Windows unpacked 版在设置中显式注册当前用户的候选程序，默认程序由 Windows 设置选择。Main 从启动或 `second-instance` 只接收绝对 `.morpho` 入口文件，实际打开后才授权项目目录。
- 目录拖入复用受信的系统 `File`，与系统目录选择共用分类及初始化流程。复制项目位置、打开位置和回收目录均按真实项目登记或连接核对，Main 只接受专用动作。
- `morpho-asset://` 由 Main 在可信工作台 session 中注册处理，只解析已打开项目且允许访问的资产 ID；后端校验实际相对路径和链接越界。缩略图按需生成，原件按需流式读取；不要为潜在性能问题预建路径映射缓存。关闭项目、删除或替换后不能继续使用失效授权。
- `morpho-asset://cover/<projectId>/<revision>` 独立验证索引、当前库身份和封面版本，可读取已关闭项目的指定 PNG。工作台素材仍沿用已打开项目授权。
- 可信 Renderer 维持 sandbox、contextIsolation、nodeIntegration=false；Preload 输出为可在沙盒执行的单文件 CommonJS bundle（即使项目使用 ESM），不为 ESM 或依赖方便而禁用 sandbox。生产 CSP、限制外部导航与新窗口。
- 生成的 HTML/外部内容使用隔离 WebContents 和独立 session，默认不授予项目 Preload、工作台资产协议、任意外部网络或导航权限；仅提供当前交付物需要的附件读取。不能把生成 HTML 当作可信 React 内容执行。
- **配置与 Skills**：`~/.morpho/` 为全局用户配置、个人资料、目录索引、用户 Skills 与调试记录的存放位置；Electron `userData` 用于宿主内部状态及应用级缓存。全局配置共用一份服务，项目覆写保存在项目内；Main 处理目录选择、挂载及密钥输入，后端负责有效 Skill 集合、模型配置/连接测试、文件监听及实际出站代理设置。凭证与项目数据分离。
- **应用偏好**：`AppPreferencesService` 原子保存 `preferences.json`。工作台/设置读取同一有效配置并监听现有偏好通知。Main 在创建窗口前读取外观，使用 Electron `nativeTheme` 驱动可信界面配色。Renderer 用固定界面字典及 `Intl` 展示选择的语言。头像经调用窗口的文件对话框选择，限制图片字节及像素后保存规范化 WebP，小图直接放在资料字段中。
- **正常退出记录**：Renderer flush 报告标签顺序和活动项，Main 与项目 owner 核对。后端 checkpoint 与关闭成功后写入记录。冷启动从目录索引核对项目 ID 和位置，以正常项目打开路径恢复到首窗，并优先激活显式项目入口。后台图像恢复由现有后端任务生命周期驱动。
- **应用诊断**：设置通过固定请求查询应用和运行时版本，统计及清理持久工作台 session 的 HTTP 缓存，清理后再次统计。调试记录目录沿用原设置入口，设置窗的 session 与 HTML 预览隔离继续独立。
- 凭证使用 Main 管理的系统安全存储，按调用需要交给后端；不进入 Renderer、项目文件、导出或调试记录。系统安全存储不可用时提示并允许当次使用，不自动退化为明文持久保存。BYOK 是工程接入基线，不将未来商业模式作为当前架构前置任务。

## 源码组织

推荐单仓库、单 npm 工程。目录是目标组织示意，按功能出现再创建，不预先铺空目录。

```text
src/
  main/                 # 窗口、系统集成、IPC、utilityProcess 宿主、凭证、协议
  preload/              # 窄 API 与事件订阅
  renderer/
    app/                # 入口、应用壳、导航与项目工作台组合
    design-system/      # tokens、基础 UI 组件
    features/
      projects/
      workspace/        # 工作台组合、跨视图导航与显式带入
      canvas/           # 主画布、布局、React Flow 投影
      evolution/        # 演进视图
      matrix/           # 对照矩阵
      chat/
      image-editor/
      assets/
      exploration/
      memory/
      documents/        # 阅读器、摘录、真实范围定位
      compare/          # 跨视图共用同步看图与预览
      delivery/         # 演示编排、交付区及成品预览/导出
      skills/           # 全局管理与项目配置的复用界面
      settings/
  backend/
    entry/              # utilityProcess 启动与消息适配，不进入纯业务
    projects/
    settings/           # 全局配置与个人资料；凭证由 Main 管理
    workspace/          # 对象、修订、来源、布局命令、探索
    agent/              # Runtime、Context、Tools、Skills、ModelAdapter
    sessions/
    memory/
    images/             # ImageService、Provider、授权、槽位
    assets/
    documents/
    storage/
    export/
  shared/               # 真正跨边界的类型、DTO、Zod 合同和必要纯函数
resources/              # 内置 Skills、应用资源
scripts/                # Agent Lab 等工具
tests/                  # 跨模块集成、桌面 E2E；局部单测可随模块
docs/
```

依赖方向：Renderer → shared/客户端 API；Preload → shared；Main → shared 与宿主适配；后端各模块依实际依赖调用领域服务，存储适配负责 SQL/文件；shared 不依赖进程或业务实现。Agent Tool 调领域命令而非直接写表。避免全局 controllers/services/repositories 分散同一功能、万能 utils、循环依赖与重复业务真相；模块内按复杂度自然拆分，简单模块不强制 DDD 全套层次。必要的边界由 TS 配置与现有 lint/测试支持，不专门搭建架构审计平台。

## 前端与图像编辑

正式 UI 由用户独立完成，当前允许在实际工程内使用基础临时 UI；不制作第二套一次性 Demo。React 组件与 CSS/Design Tokens 管视觉，功能模块的 hooks/commands 管交互，后端 API 管真实事实。局部状态使用 React，需要共享的交互状态时使用轻量 Zustand/现有 React 状态方案，避免全局 store 复制后端数据库。切换正式 UI 时优先调整表现与交互；产品行为变化仍可能涉及后端，不承诺零返工。

React Flow 管 Workspace 空间布局与自定义节点；节点身份对应 CanvasInstance，位置、尺寸、拖动中状态与内容修订分离。通过独立选择器、稳定节点组件、按需图片加载、视口渲染与折叠减少无关重绘；不凭库名称承诺大量高清图的性能。三个视图是共享 Workspace 的独立投影，不把所有历史、聊天和资产像素放进节点或单一顶层状态。主画布的普通分区/交付区、叠卡与摆放按数据架构保存；演进自动组织真实来源，矩阵独立管理路线/维度及显示，不回写手摆坐标。三个视图共享资源、探索、隐藏面板、对象详情、AI 面板和同步看图等已有功能，按需渲染而不重复建设。主画布快捷键、阅读器、聊天输入、图像编辑器、全屏比较和演示按当前焦点处理，切换或退出恢复原现场；跨区主动跳转与撤销分开。

Konva 负责单图内部的交互绘制：框选、标注、拖动变换、必要的选区涂抹；主画布移动与图内像素几何分开。领域数据使用原图 revision/asset 和像素坐标；Mask/Crop/Outpaint 在确定的原图坐标与方向下处理，必要时以原始分辨率生成实际提交的文件，不从低清预览截图冒充原图像素。打开/关闭 Image Editor 只切换交互模式，不改变主画布事实。实际局部生成能力由 ImageProviderAdapter 声明，按 [图像服务](image-service.md) 使用原生参数或视觉引导式改图/扩图；按实际接口验证，不把视觉引导冒充原生蒙版。快速生图、完整编辑器、矩阵补图、样品盘和 AI 会话共享后端 ImageService，编辑器本地调整不触发生图。暂不做完整图层、矢量/通用画笔编辑器或专业滤镜系统。

文档阅读器复用 PDF 原页呈现与真实文本范围，Markdown/Office 使用实际段落/章节的文本视图；文件解析、像素读取与索引由后端承担，阅读器不伪造页码。交付制作保留在画布与 AI 会话现场；画布演示按持久化顺序控制镜头，独立 HTML 交付物由隔离 WebContents 预览，复用受限附件访问与导出服务。HTML 文字轻改的具体支持范围按[演示与交付规格](../product/presentation-and-delivery.md) 实测，不预建通用编辑器。

## 构建、验证与分发

- electron-vite 管 Main、Preload、Renderer 与 utilityProcess 独立入口，使用官方子进程入口构建能力；开发/生产使用同一运行边界。electron-builder 负责应用打包；实际版本决定配置格式。必要原生依赖按 Electron ABI 和打包目录处理；内置 Skill 等资源位于打包可读取位置，用户 Skill 与项目放在可写目录。
- npm 提供 dev/build/package/test/typecheck/lint/test:e2e 及开发和打包宿主检查命令。PM-09 的 `agent:lab` 提供独立 Node 入口。按目标运行环境区分 TS 配置，Renderer 保持沙盒和窄 IPC。
- 初期工程验证围绕实际使用链：目标 Electron 内置 Node/SQLite、Pi 导入与真实模型接口、沙盒 Preload/IPC、项目文件读写与高清图片加载、Konva 像素坐标与 Mask、PDF 解析/栅格化、打包后资源与原生依赖、后端退出/付费恢复。具体待验证项见 [Agent Runtime](agent-runtime.md)、[项目存储](project-storage.md)及[图像服务](image-service.md)。
- Vitest 继续覆盖领域与存储行为，必要的 Electron E2E 走实际应用而非仅浏览器模拟；打包产物至少完成关键链路 smoke。按实际支持平台与发布需求安排 CI。不要现在提前安排自动更新服务、应用商店、复杂签名流水线或全面跨平台测试矩阵。
- 如未来公开分发，届时明确许可证与第三方依赖合规、签名、更新和发布渠道；当前不把这些作为开发前置条件。

## 工程演进与边界

重构原则：**为把新阶段做好，允许大规模重构，不必为了节省开发成本或复用旧代码而牺牲新版架构、功能、体验与可维护性。**

据此，旧 Web v3.2 是真实历史与可参考资产，不是新版必须沿用的工程框架。选择性重建比在 Next.js/tldraw/A+ 上持续打补丁更合适；允许大幅替换代码、依赖、类型、测试和文档。复用不是验收指标，只有语义适合、实现清晰且不带入旧耦合时才复用。开发成本用于比较同等质量的方案，而非阻止必要重构；也不因为授权范围大就无意义重写成熟可用的代码。

| 当前资产 | 新桌面处置 |
| --- | --- |
| Next.js App Router、旧 Server API、浏览器存储、tldraw | 用新桌面结构替换，不在新运行路径保留平行实现 |
| A+ 跨端协调、旧阶段/Proposal/固定 Memory | 不迁入；按 [Agent Runtime](agent-runtime.md) 与 [Workspace 数据](workspace-data.md) 重建 |
| 图像 Provider、来源/版本语义、真实资料读取、纯几何、导入约束 | 逐项判断复用/萃取/重写，按新版需求验证 |
| Agent Lab 与旧测试 | 保留有用行为案例和研究结果，替换与旧机制绑定的测试及宿主 |
| 旧 Web 备份 | 不支持旧 Web 备份导入或 Schema v1–v18 迁移；新版只恢复自身备份 |
| Supabase | 桌面本地核心不依赖登录、额度、远端协调；未来托管付费服务需要时才确定远端边界 |
| 文档 | 新版正式规格确立时迁入 Morpho 对应 canonical 文档；旧资料按用途归档，不保留互相冲突的两套当前规范 |

在现有 Morpho 仓库通过任务分支推进，旧 Web 可由 Git 历史/明确的旧版基线恢复，不预建第二个长期开发仓库。负责人已确认保留旧 Web 在线部署并断开 Production/Preview Git 自动部署；本任务未修改线上配置或数据，确认来源与读取限制见运行手册。正常串行任务在主工作树建 branch，只有明确并行隔离需要才额外 worktree。
具体复用与迁移任务在实施准备时核对当时真实源码。

## 技术参考

- [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)、[IPC / MessagePorts](https://www.electronjs.org/docs/latest/tutorial/message-ports)、[Context Isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation)、[Security](https://www.electronjs.org/docs/latest/tutorial/security)、[ESM 与沙盒 Preload](https://www.electronjs.org/docs/latest/tutorial/esm)
- [Electron Protocol](https://www.electronjs.org/docs/latest/api/protocol)、[safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)
- [electron-vite 开发与子进程构建](https://electron-vite.org/guide/dev.html)、[electron-builder](https://www.electron.build/docs/)
- [React Flow Performance](https://reactflow.dev/learn/advanced-use/performance)、[Konva React Transformer](https://konvajs.org/docs/react/Transformer.html)、[Konva Canvas Export](https://konvajs.org/docs/react/Canvas_Export.html)
- [Playwright Electron](https://playwright.dev/docs/api/class-electron)

## HTML 交付物预览

工作台用 `selectionAction` 提交项目、对象、修订与摆放 ID。主进程经 Backend 核对修订，以入口及显式附件的固定资产构建单次预览清单，复核 SHA-256 后提供内存字节。项目资料中的 HTML 可勾选入口目录及子目录的附件，`attachment:<相对路径>` 保留页面内引用。单 HTML 也可从导入入口建立卡片。

每次打开使用独立非持久 Electron session 和无 Preload 的沙盒窗口，`morpho-delivery` 只服务本清单 URL。宿主拒绝权限、导航、弹窗、下载、WebRTC 和外部请求。页面只在该窗口运行脚本。由主进程持有的菜单和按键处理问 AI、文字轻改、浏览器打开、导出和全屏。工作台只接收主进程发出的项目和修订身份。Esc 或关闭窗口释放清单，关闭项目或 Backend 断开时撤销授权。文字轻改由工作台通过 `htmlText` 读取交付包。`saveHtmlText` 可能等待备份释放文件队列，Main 保留在途请求直到收到结果或连接结束，旧修订和对象版本仍受 OCC 保护。草稿保存项目、对象、修订、可选摆放、rowVersion 与文字块原值和改值，重读不一致时禁止提交。

生成稿首页通过隔离窗口的 `capturePage` 派生，按项目、修订及入口资产缓存。封面失败时可以再次打开预览。外部浏览器入口单独确认并核对整包字节。已相邻落盘的生成包直接打开，分散登记的旧稿通过同一导出能力物化为完整的登记版本。
