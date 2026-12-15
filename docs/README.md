# 智能服务集群运维平台

> **系统定位**：本机服务与研发资产治理平台。五层运行时服务之外，编译期资产（组件库）
> 与 AI 能力资产（Skills / MCP）统一登记在 `/assets` 研发资产页，各从其源、不建第二份清单；
> 公共资产旁路带已取消，这些资产不构成分层、也不进架构健康图。
> 平台名（浏览器标题、桌面快捷方式）暂沿用既有文案。
>
> Express + EJS + 原生 JS，监听 `127.0.0.1:{{PORT}}`（**端口固定，不可改**），依赖只有 `express` / `ejs` 两个，
> 无构建、无打包。按当前口径的五层「聚合层 → 公共应用层 → 服务层 → 中间件 → 基础设施」管本机服务栈，
> 每层再按域聚簇：聚合层「协同入口」、公共应用层「公共应用」、服务层「业务中台 / 工具」、
> 中间件「技术中间件」、基础设施「运行环境 / 数据存储 / 模型服务」。UIKit 这类编译期资产只在研发资产页登记，
> `asset=true` 不进架构健康图，`hidden: true` 且不常态运行。**每个服务只属于一层一域**。
>
> 纳管对象是 `data/services/` 下的静态服务卡与 `data/run/registered-cards.json` 里的运行期登记卡。
> 层名、层序、域名由 `data/services/_meta.json` 的 `layerLabels` / `domainLabels` 决定。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`README.md`](README.md) | 本文：项目概览 + 文件索引（入口） |
| [`guide.md`](guide.md) | 开发与运维手册：目录职责 / 数据契约 / API / 前端索引 / 改哪里 / 约束 |
| [`architecture.md`](architecture.md) | 架构约定：三层职责、领域归属、依赖方向、真值与模板 |
| [`service-topology.md`](service-topology.md) | 服务拓扑与依赖树：分层结构、依赖穿透、启停连带、网关托管模型 |
| [`service-registration.md`](service-registration.md) | 服务注册卡片字段详解与示例 |
| [`packaging.md`](packaging.md) | 打包为应用：依赖闭包 → 迁移安装包 → 阉割版运维面板 |
| [`project-layout.md`](project-layout.md) | 跨工程目录契约与 `check-layout.js` 自检 |
| [`assets.md`](assets.md) | 研发资产页：开发资产 / Skills / MCP 的真源与页面契约 |
> 沿革、重构决策、未实施方案与带时间戳的盘点快照只留在本机 `docs-local/`，不入库。
> UIKit 组件化现状与审计手册（架构 / 安全 / 交付包）也只留在本机 `docs-local/`，不入库。

---

```powershell
cd {{PROJECTS_ROOT}}\ServiceBoard
.\start.ps1                             # 唯一入口（缺依赖会先 npm install）
.\scripts\start-desktop.ps1             # 拉起平台 + 就绪后自动开浏览器
.\scripts\create-desktop-shortcut.ps1   # 生成/刷新桌面快捷方式
```

八个页面（三个一级菜单）：**服务治理** = 架构健康图 `/` · 服务注册 `/registry` · 聚合日志 `/logs[/:id]`；
**研发资产** = 开发资产 `/assets` · Skills `/assets/skills` · MCP `/assets/mcp`（三个二级菜单，非页内 tab）；
**安全审计** = 操作事件流 `/events[/:id]` · 依赖清单 `/deps`。`/events` 复用 `logs.ejs`，只换接口与数据源。

> 服务详情抽屉里的「打包为应用」把该服务与依赖闭包打成一个可迁移安装包：目标 Windows 机器运行
> `install.ps1` 自动分配端口、安装依赖并生成只显示这些服务的阉割版运维面板，见 [`packaging.md`](packaging.md)。
>
> 完整手册见 [`guide.md`](guide.md)；给 AI 助手：从 `guide.md` 读起，本文件只是文件索引。

---

## 文件索引

### 入口

| 文件 | 职责 |
| --- | --- |
| `server.js` | 装配层：接管 console 日志 → 安全头 / 本机校验 → `/static`、`/uikit` 组件代理与 `/uikit-site` 静态站托管 → 挂路由 → 统一错误出口 → 补注册密钥与 ACL → 预热 state/host + 启动指标采样 → 监听。不含业务逻辑 |
| `start.ps1` | 运维唯一入口：读 `config\board.json` → `node server.js` |
| `package.json` | 依赖只有 `express` + `ejs`；`scripts` 里是各 CLI 自检的快捷方式 |

`server.js` 挂载的路由（顺序即优先级）：`routes/pages` → `observe/controller` → `services/controller` → `logs/controller` →
`audit/controller` → `routes/act` → `eventbus/controller` → `routes/oauth` → `routes/registrations` → `packaging/controller`。

### 后端 `src/`

**平台底座 `core/`**

| 文件 | 职责 |
| --- | --- |
| `core/root.js` | 工程根定位（向上找到 `server.js` 所在目录），所有模块从这里取 `ROOT` |
| `core/appinfo.js` | `config/board.json` → `HOST/PORT`、静态资源版本号 `ASSET_VERSION`；文件缺失回落 `127.0.0.1:{{PORT}}` |
| `core/boardlog.js` | 把 `console.*` 同时落结构化 JSON 到 `logs/board.out.log` / `board.err.log`，含未捕获异常 |
| `core/guard.js` | 管理面入口防护：只接受回环 `remoteAddress` 与本机 `Host`；写方法校验 `Origin` 与 `Sec-Fetch-Site` |
| `core/serviceauth.js` | OAuth 2.0 client_credentials：签发与校验 `sbat_` 访问令牌（HMAC-SHA256，密钥即 client secret） |
| `core/selfrestart.js` | 在线重启本进程：spawn `scripts/restart-board.ps1`，回 202 后退出；只对旧 PID `taskkill /F /PID` |
| `core/controller.js` | `POST /api/board/restart` |
| `core/wrap.js` | async 路由包装器（Express 4 不捕获 Promise reject） |

**服务清单与契约 `services/`**

| 文件 | 职责 |
| --- | --- |
| `services/catalog.js` | 清单门面：加载静态卡 + 运行期登记卡 → 归一化 → 校验 → 缓存；导出 `load/services/find/FIELDS…` |
| `services/model/repo.js` | 读盘层：`DATA_DIR` / `SERVICES_DIR` / `_meta.json` / `dictionary.json` 路径真源 + `readJson()` / `readServiceFiles()` |
| `services/model/contract.js` | 字段白名单 `FIELDS` + `normalizeService()` 及各项 `normalize*` + `capabilitiesOf()` + `resolvePort()` |
| `services/model/validate.js` | 校验：字段自洽、依赖悬空、日志引用、层过期、成环；只追加 issues，不抛异常 |
| `services/registry.js` | 门面：转调 `catalog`，保留 `services()` / `find()` 入口 |
| `services/graph.js` | 拓扑单一数据源：邻接表、边表、层级、成环检测，外加 `strongRequires()` / `closure()` / `startPlan()`（纯图算法） |
| `services/labels.js` | 契约派生口径：`layerLabelsOf()` 层名词表、`webUrlOf()` 打开地址、`modelIdOf()` 网关注册 id |
| `services/paths.js` | 服务卡路径解析：`./` 相对 `projectsRoot`（真源在 `_meta.json`），绝对路径原样 |
| `services/pathguard.js` | 路径边界：读/写字段限 `projectsRoot` / `envRoots`；可执行字段只允许平台脚本目录或该服务 `workDir`；禁 UNC |
| `services/layout.js` | 跨工程目录契约检查（`public/` 安全断言、`board` 段对账），CLI 与 `/registry` 共用 |
| `services/servicedefs.js` | 静态服务读写（`/registry` 后端）：构造 raw → 校验 → 原子写 → 写后重读、error 级回滚；拒绝模型类卡片 |
| `services/defhistory.js` | 服务卡变更历史（`data/history/services/`，写前全文快照，每服务 20 份）与回滚 |
| `services/livecards.js` | 运行期登记卡：`owner` / `layer` / TTL 校验、过期过滤、单卡登记与按 owner 同步；模型卡只走这里 |
| `services/mcp.js` | `mcp` 声明归一化：传输方式 / 命令 / 工具清单 → `brief` / `title`（角标与详情块同源） |
| `services/envfile.js` | `.env` 读写（保留注释与顺序、只改目标 key、写前备份） |
| `services/servicekeys.js` | 每个服务一把注册密钥（`data/secrets/service-keys.json`），补齐、轮换、吊销、ACL 收紧 |
| `services/controller.js` | `GET /api/catalog` / `api/graph` / `api/services` |

**采集 `collect/`**

| 文件 | 职责 |
| --- | --- |
| `collect/winproc.js` | 系统采样唯一出口：`netstat`（3s 缓存）+ `tasklist`（15s 缓存），stale-while-revalidate |
| `collect/processes.js` | 端口占用表：端口快照 × 进程快照 → `{port,pid,name,memoryMB}` |
| `collect/host.js` | 本机 CPU / 内存 / 显存（GPU 5s 缓存） |
| `collect/probe.js` | 探活与状态归因：http / tcp / redis / mysql / postgres / wsl / node / adb |
| `collect/wsl.js` | WSL2 采样（vmmem / guest 内存 / systemd 单元）与 `wsl --shutdown` |
| `collect/adb.js` | ADB 采样：`devices -l` + `dumpsys package`（20s 缓存），供 `probeType: "adb"` 的卡 |
| `collect/tasks.js` | Windows 计划任务快照（`Get-ScheduledTask`，30s SWR） |
| `collect/staleness.js` | 版本漂移自检：启动时读一次的文件 mtime 晚于进程启动时刻即告警 |
| `collect/runrecord.js` | `data/run/<id>.json` 读写与 `processAlive()` |

**观测 `observe/`**

| 文件 | 职责 |
| --- | --- |
| `observe/state.js` | 状态快照：探活 / 端口反查 / WSL 采样 / 网关注册表汇总，4s SWR 缓存，写操作后 `invalidateState()` |
| `observe/present.js` | 视图投影（纯函数）：`buildTree()` 依赖树、`buildArch()` 分层图、单位与时间格式化 |
| `observe/metrics.js` | 状态历史采样：每 60s 落 `data/metrics/<日期>.ndjson`，`summary()` 出 24h 可用率与中断段 |
| `observe/controller.js` | `GET /api/state` / `api/board` / `api/host` / `api/ports` / `api/metrics/uptime` |

**生命周期控制 `control/` 与 `clients/`**

| 文件 | 职责 |
| --- | --- |
| `control/control.js` | 单节点启停：spawn 启动脚本、按端口/进程树停止、就绪轮询、写运行记录 |
| `control/cascade.js` | 启停编排：`start` 先拉 `requires`、`stop` 先停消费者、`restart` 停下游→重启→恢复 |
| `control/actions.js` | 预热：打服务卡 `warmup.path`，默认 10 分钟超时 |
| `control/controller.js` | `/api/host/wsl/release`、`/api/warmup/:id`、`/api/control/*`、`/api/impact/:id`、`/api/models*` |
| `clients/gatewaymodels.js` | ModelGateWay 客户端：轮询 `/admin/models?brief=1`、装卸请求透传、显存与互斥由网关裁决 |

**日志 `logs/`**

| 文件 | 职责 |
| --- | --- |
| `logs/logs.js` | `tail()` 读文件尾部 + `collect()` 多源归并（等级、分组、时间排序、`raw=1` 原样） |
| `logs/loglevel.js` | 等级识别（5 档）：结构化字段优先，字段缺失才走规则与内置识别；`parseLine()` / `groupOf()` |
| `logs/jsonlog.js` | JSON Lines 字段提取：level / time / message / logger / error，覆盖 pino、bunyan、zap、zerolog、logrus、winston、structlog、python-json-logger、ECS、OTel、GCP |
| `logs/logrules.js` | 解析规则存取（`data/logrules.json`：等级 `rules` + 分组 `groups`）+ 静态校验 + 沙箱保存 |
| `logs/regexprobe.js` | 正则沙箱：子进程跑恶意样例，1.5s 硬超时 |
| `logs/events.js` | 操作事件流数据源（`logs/events.log`、`logs/audit.log`） |
| `logs/controller.js` | `/api/logs*`、`/api/events*`、`/api/logrules*`；读侧再做一次路径边界校验，越界源进 `blocked` |

**审计 `audit/`**

| 文件 | 职责 |
| --- | --- |
| `audit/actions.js` | 看板操作审计中间件：写方法统一落 `logs/audit.log`（接口 / 目标 / 参数摘要 / 结果 / 耗时 / IP） |
| `audit/deps.js` | 依赖清单聚合（pypi / npm / maven / gradle / go），60s 缓存，不联网、不查 CVE |
| `audit/controller.js` | `GET /api/deps` |

**打包 `packaging/`**

| 文件 | 职责 |
| --- | --- |
| `packaging/index.js` | 对外门面：路由只从这里取 |
| `packaging/plan.js` | 判定依赖闭包 / 可打包类型 / 端口契约，改写迁移卡片 |
| `packaging/files.js` | 遍历、体积估算与复制规则（预览与实拷同一套） |
| `packaging/build.js` | 生成面板副本 + 资源 + 安装脚本 + zip |
| `packaging/jobs.js` | 内存任务队列，并发固定 1；产物落 `data/packages/` |
| `packaging/resources.js` | `needs` 里可独立运行的 OCR / ASR worker 作为软依赖资源随包 |
| `packaging/engines.js` | 模型引擎闭包（win-worker / wsl-vllm / wsl-comfyui）判定与清单 |
| `packaging/templates/` | 包内脚本模板：`install.ps1` / `run.ps1` / `uninstall.ps1` / `router.js` |
| `packaging/controller.js` | `/api/packages/preview`、建任务、进度、下载、删除 |

**事件总线 `eventbus/` 与任务链 `taskbus/`**

| 文件 | 职责 |
| --- | --- |
| `eventbus/index.js` | Redis Streams 总线门面：发布 / 消费组 / 认领 / 有界长度 |
| `eventbus/resp.js` | 极简 RESP 客户端（长连接 + 串行命令队列） |
| `eventbus/log.js` | 投递流水 `logs/bus.log`（NDJSON，4MB 轮转） |
| `eventbus/controller.js` | `POST /api/bus/events`、`GET /api/bus/stats` |
| `taskbus/contract.js` | 任务链契约（纯逻辑）：雪花 ID、链构造、校验、剥头、幂等键 |

### 路由 `src/routes/`

| 文件 | 职责 |
| --- | --- |
| `pages.js` | 五个页面的 render + `logCategories()` / `eventCategories()` + `pageTitleOf()` |
| `act.js` | 写接口装配层：挂一次 `audit.middleware` + 改端口 + 服务卡 CRUD + 变更历史查询/回滚 |
| `keys.js` | 注册密钥管理面：列表 / 取回 / 补齐 / 轮换 / 吊销 / 启用 / 导入 |
| `oauth.js` | `POST /api/oauth/token`、`GET /api/oauth/whoami` |
| `registrations.js` | 运行期登记卡：单卡登记/续约/注销、按 owner 全量同步、查询 |

### 模板 `views/`

| 文件 | 职责 |
| --- | --- |
| `index.ejs` | 架构健康图（分层图 / 依赖树两个 `[data-view]` 容器；树视图中含缩进树 `.org` 与全景网络 `.net`） |
| `logs.ejs` | 聚合日志 / 操作事件流共用（层 → 服务 → 源三级导航、分组页签、解析开关、规则齿轮） |
| `registry.ejs` | 服务注册（表格 + 新增/编辑弹窗 + 密钥入口） |
| `deps.ejs` | 依赖清单（统计卡 + 库表 + 未登记清单） |
| `partials/nav.ejs` | 左侧导航，`active` 由路由决定高亮 |
| `partials/quick.ejs` | 卡片上的快捷启停开关 |
| `partials/dot.ejs` | 状态灯片段 |
| `partials/mcp.ejs` | 卡片右侧的 MCP 扳手角标 |
| `partials/mcp-fx.ejs` | MCP 动效层（胶囊展开 + 说明浮层） |
| `partials/styles.ejs` | **CSS 加载清单**（`theme.css` → 23 个本地样式，顺序即层叠顺序） |
| `partials/scripts.ejs` | **主页面 JS 加载清单**（`uikit-bridge.js` + 13 个经典脚本，`main.js` 必须最后） |

### 前端脚本 `public/js/`

主页面 14 个（`uikit-bridge.js` 是唯一 ES module，其余为共享全局作用域的经典脚本）：

| 文件 | 职责 |
| --- | --- |
| `uikit-bridge.js` | 注册 UIKit 组件、挂 `window.UIKIT`、补 `ui-switch` / `ui-modal` 兼容 |
| `core.js` | 全局状态、选择器、localStorage、格式化、拉状态、类型标签词表 |
| `view.js` | 节点索引、卡片状态同步、视图切换、右键菜单、告警条与置顶版本告警 |
| `hud.js` | 右侧硬件栏：CPU / 内存 / 显存 / WSL 内存、运行中列表、释放 WSL |
| `detail.js` | 详情抽屉：信息块顺序、单元格、依赖穿透、MCP 接入块、计划任务 |
| `arch.js` | 分层图：登记辖区与喇叭口、上下游曲线、双击聚焦、卡片 HTML、MCP 角标 |
| `tree.js` | 依赖树：焦点剪枝、全景开关、树 HTML |
| `net.js` | 依赖网络（全景）：按层分行 + 上下游重心布点、依赖边、悬停高亮 |
| `expand.js` | 卡片「▸」就地展开 + 长按拖动排序 |
| `render.js` | 结构指纹、整体重绘、轮询调度 |
| `models.js` | 预热与模型加载：多选下拉、显存预算 |
| `control.js` | 启停/重启/批量、连带预览、端口配置弹窗、重启本服务 |
| `package.js` | 「打包为应用」弹窗与进度 |
| `main.js` | 事件委托与首屏启动（**必须最后加载**） |

页面专属 4 个（各自 IIFE）：

| 文件 | 职责 |
| --- | --- |
| `logs.js` | 聚合日志页：三级导航、分组页签、等级阈值、解析开关、暂停、行渲染 |
| `logrule.js` | 日志解析与分类面板（`window.LogRule`） |
| `registry.js` | 服务注册页：过滤、类型联动、依赖树挑选、id 校验、日志行、停止方式三态、表单与删除 |
| `deps.js` | 依赖清单页筛选：视角切换、搜索、生态 chips、只看共享库、列头排序 |

### 样式 `public/css/`

23 个本地文件，文件名按用途起、不带序号；加载顺序（= 层叠顺序）在 `views/partials/styles.ejs` 里登记，
`/uikit/theme.css` 最先加载：

`base` · `arch` · `tree` · `status` · `detail` · `controls` · `logs` · `card` · `spine` · `picker` · `nav` ·
`deps` · `logrule` · `registry` · `net` · `mcp` · `scrollbar` · `tasks` · `uptime` · `history` · `package` ·
`uikit-align` · `uikit-fallback`

### 配置 `config/` 与数据 `data/`

| 文件 | 职责 |
| --- | --- |
| `config/board.json` | 平台监听地址（**端口固定 {{PORT}}**，全仓唯一真源）+ `serviceAuth`（`enforce` / `tokenTtlSeconds`） |
| `data/services/<id>.json` | **静态服务卡：一个服务一个文件，文件名 = id**（加静态服务 = 加文件；不存模型卡） |
| `data/run/registered-cards.json` | **运行期登记卡**：别的服务经 `/api/registry/cards*` 写入，带 `owner` / `layer` / `expiresAt`，TTL 到期自动清卡 |
| `data/services/_meta.json` | 单元信息：`title` / `refreshMs` / `probeTimeoutMs` / `projectsRoot` / `envRoots` / `layerLabels` / `domainLabels` / `logNav` |
| `data/dictionary.json` | 状态词表：`statuses`（tone / rank）、`kinds`（默认层 / 文案 / 允许的探活方式）、`probes`、`tones` |
| `data/logrules.json` | 日志解析规则：等级兜底 `rules` 与分组页签 `groups`（`{field}` 走 JSON 字段 / `{pattern}` 走正则） |
| `data/secrets/service-keys.json` | 每个服务的注册密钥（`sbk_`），gitignored；`data/secrets/.acl-hardened` 记 ACL 收紧标记 |

### 工具 `scripts/`

| 文件 | 职责 |
| --- | --- |
| `start-desktop.ps1` | 拉起 `start.ps1` + 就绪自检后开浏览器（桌面快捷方式指向它） |
| `create-desktop-shortcut.ps1` | 生成/刷新桌面快捷方式 |
| `restart-board.ps1` | 平台自重启（`src/core/selfrestart.js` 调它） |
| `harden-secrets.ps1` | 收紧 `data/secrets/` 的 ACL（`-Verify` 查看当前状态） |
| `control/adb-server.ps1` | adb 卡片启停壳：`start` 幂等、`stop` 走 `adb kill-server` |
| `control/start-nginx.ps1` | Nginx 入口启停（`start` / `stop` / `reload` / `status` / `test`）；先重算站点再 `nginx -t` |
| `control/gen-nginx-sites.js` | 按服务卡 `webPath` + `config/board.json` 生成 `{{ENV_ROOT}}\nginx\conf\sites\services.conf` |
| `bus/bus-publish.ps1` | 往事件总线投递一条事件 |
| `bus/install-bus-sdk.ps1` | 把事件总线客户端铺到各工程（Node / Python / Go） |
| `tools/check-layout.js` | 跨工程目录体检（`--json` / 单工程 / `-Fix`） |
| `tools/audit-structure.js` | 代码结构审计取数（规模 / 依赖方向 / 跨域占比 / 循环 / MVC 越界） |
| `tools/snapshot-api.js` | 接口骨架快照护栏：`--save <名字>` 存基线、`--diff <名字>` 比对 |
| `tools/relativize-cards.js` | 服务卡路径批量相对化（默认 dry-run，`--write` 落盘并备份） |
| `tools/mcp.js` | MCP 工具链：`scan` 盘点 / `gen` 生成 / `register` 登记 / `check` 自检 |
| `dev/` | 一次性排障脚本（WSL 装模型、依赖检查、网关压测），不参与运行 |

### 生成物与文档

| 路径 | 说明 |
| --- | --- |
| `logs/` | 平台自己的日志（`board.out/err.log` / `audit.log` / `bus.log` / `actions.log` / `events.log` / `board-restart.log`） |
| `data/run/<id>.json` | 平台启动过谁（pid / port / startedAt / logSources），gitignored |
| `data/history/services/<id>/` | 服务卡变更历史（全文快照，最多 20 份），gitignored |
| `data/metrics/<日期>.ndjson` | 状态历史采样（每分钟一份、保留 7 天），gitignored |
| `data/packages/` | 打包产物 zip，gitignored |
| `docs/` | 本目录：索引、手册、契约与审计文档 |
| `.codebuddy/rules/` | 项目级 AI 规则（含「端口固定 {{PORT}}」） |

---

## 平台端口固定 {{PORT}}

平台监听端口是**固定值 {{PORT}}**，写在 `config/board.json`，是全仓唯一真源：

- 书签、桌面快捷方式、`scripts/start-desktop.ps1` 的就绪探测都指向这个地址；
- `server.js` 只读这个文件，`BOARD_PORT` / `BOARD_HOST` 环境变量不参与；
- 页面上的「改端口」只作用于**被纳管的服务**（改它们各自的 `.env`），平台自身没有这个入口；
- `{{PROJECTS_ROOT}}\ModelGateWay\config\service-board.json` 的 `url` 也指向 `http://127.0.0.1:{{PORT}}`，
  网关按约定把运行中的模型登记成运行期卡片。

迁移（换机器 / 换端口段）需要同时改 `config/board.json` 的 `host`/`port`、`src/core/appinfo.js` 的
`DEFAULT_HOST`/`DEFAULT_PORT`、`start.ps1` 与 `scripts/start-desktop.ps1` 的回落默认值、
`{{PROJECTS_ROOT}}\ModelGateWay\config\service-board.json` 的 `url`，再重建桌面快捷方式，并同步 `.codebuddy/rules/platform-port/RULE.mdc`。

---

## 三条最常踩的

1. **改 `src/*.js` 要重启平台**（Node 无热重载）；改 `data/services/*.json` 不用。
2. **重启平台不要用 `taskkill /T /F`**——`/T` 会连带杀掉它拉起的 Web 和网关，用 `/F /PID <平台PID>`。
3. **前端资源必须登记**：样式进 `partials/styles.ejs`，主页面脚本进 `partials/scripts.ejs`，
   页面专属脚本在各自模板末尾引；漏了不报错，只是静默不生效。

其余约束与陷阱见 [`guide.md` §6](guide.md)。
