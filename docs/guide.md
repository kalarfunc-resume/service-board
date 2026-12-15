# 智能服务集群运维平台 · 开发与运维手册

> 智能服务集群运维平台：Express + EJS + 原生 JS，监听 `127.0.0.1:{{PORT}}`（**端口固定**）。
> 依赖只有 `express`、`ejs` 两个，无构建、无打包。
>
> 纳管对象是 `data/services/` 下的静态服务卡与 `data/run/registered-cards.json` 里的运行期登记卡；
> 层名 / 层序 / 域名由 `data/services/_meta.json` 的 `layerLabels` / `domainLabels` 决定。
>
> 本文覆盖目录职责、后端模块、数据契约、API、前端索引、改哪里、约束与陷阱。
> 文件索引见 [`README.md`](README.md)；服务卡字段见 [`service-registration.md`](service-registration.md)。

- [1. 目录与文件职责](#1-目录与文件职责)
- [2. 启动与命令](#2-启动与命令)
- [3. 数据契约](#3-数据契约)
- [4. 页面与前端](#4-页面与前端)
- [5. 改哪里（对照表）](#5-改哪里对照表)
- [6. 陷阱与约定](#6-陷阱与约定)
- [7. 关联工程与依赖树（已迁出至 `service-topology.md`）](#7-关联工程与依赖树)
- [8. 自检](#8-自检)

---

## 1. 目录与文件职责

### 1.1 目录树

```
ServiceBoard\
├── server.js            装配层：接管 console 日志 + 安全头与本机校验 + /static 与 /uikit 代理 + 挂路由 + 预热 + 监听
├── start.ps1            运维唯一入口：读 config\board.json → node server.js
├── src\                 后端模块，按领域分包（见 1.2）
│   ├── core\            平台底座：root / appinfo / boardlog / guard / serviceauth / selfrestart / wrap / controller
│   ├── services\        服务清单与契约：catalog / registry / graph / labels / paths / pathguard / layout /
│   │                    servicedefs / defhistory / envfile / servicekeys / mcp / livecards / controller
│   │   └── model\       服务卡三段：repo（读盘）/ contract（字段契约与归一化）/ validate（校验）
│   ├── collect\         采集：winproc / probe / processes / host / wsl / adb / tasks / staleness / runrecord
│   ├── observe\         状态与投影：state / present / metrics / controller
│   ├── control\         生命周期：control / cascade / actions / controller / daemonguard（启停↔OS 守护握手）
│   ├── clients\         网关客户端：gatewaymodels
│   ├── logs\            日志：logs / loglevel / jsonlog / logrules / regexprobe / events / controller
│   ├── audit\           审计：actions（看板操作留痕）/ deps（依赖清单）/ controller
│   ├── assets\          研发资产：scanner（三类真源聚合）/ controller（只读 API）
│   ├── packaging\       「打包为应用」：index / plan / engines / files / build / jobs / resources / controller + templates\
│   ├── eventbus\        事件总线：index / resp / log / controller
│   ├── taskbus\         任务链契约：contract
│   └── routes\          页面与写接口装配：pages / act / keys / oauth / registrations
├── views\               EJS 模板：index.ejs / logs.ejs（兼 /events）/ registry.ejs / deps.ejs / assets.ejs
│   └── partials\        nav / quick / dot / mcp / mcp-fx / styles / scripts
├── public\              前端静态资源，URL 前缀 /static
│   ├── js\              19 个前端模块（主页面 14 个 + 页专属 5 个，见 4.2）
│   └── css\             24 个样式文件 + /uikit/theme.css，层叠顺序在 views\partials\styles.ejs 登记
├── config\              平台自身配置：board.json（监听地址 + serviceAuth）/ daemon.json（A 类服务保活清单）
├── data\                数据契约：services\ / run\（运行期登记卡与运行记录）/ daemon\paused\（人工停止标记）/ secrets\ / history\ / metrics\ / packages\ / dictionary.json / logrules.json
├── docs\                本目录文档
├── scripts\             不参与运行的辅助脚本（见 1.3）
│   └── daemon\          OS 级保活：install / uninstall / supervise / daemon-status（见 2.3）
├── taskbus\             任务链示例与自检（demo / worker / observer + tests）
└── logs\                运行时日志（生成物）
```

**四条规矩**（熵就是从这几处长出来的）：

1. **代码 / 配置 / 状态 / 工具 四类分开放**：`src|views|public` 是代码；`config|data` 是配置（改了即时生效）；
   `logs|data\run` 是生成物（不用手改）；`scripts` 是人工执行的一次性工具，不参与运行。
2. **只有一个启动入口**：`.\start.ps1`。平台端口**固定 {{PORT}}**（`config\board.json` 是唯一真源，也是书签、
   桌面快捷方式、启动器的引用点，不提供在线修改，也不读 `BOARD_PORT` / `BOARD_HOST` 环境变量）；
   改某个服务去 `data\services\<id>.json`（加服务 = 加文件）。
3. **前端资源只在一个地方登记**：样式一律写进 `views\partials\styles.ejs`；主页面脚本写进 `scripts.ejs`
   （`uikit-bridge.js` 是唯一 module，必须在最前；`main.js` 必须最后），页面专属脚本
   （`logs.js` / `logrule.js` / `registry.js` / `deps.js` / `assets.js`）在各自模板末尾 `<script>` 引入，
   别塞 `scripts.ejs`（那是 `index.ejs` 专用，会被所有页面白白加载）。
4. **新增页面同时登记导航**：`views/partials/nav.ejs` 加一条 `nav-item`，路由 render 时传 `active`，
   否则页面进得去但导航里没有入口（目前八个页面：架构健康图 / 服务注册 / 聚合日志 / 开发资产 / Skills / MCP / 操作事件流 / 依赖清单）。
   同一处还要传 `pageTitle`：浏览器标题统一 `<页面名> · <平台名>`，页面名与导航文案一致、
   平台名取 `data/services/_meta.json` 的 `title`（`src/routes/pages.js` 的 `pageTitleOf()`），
   模板里写死平台名会在改 `_meta.json` 后对不上。

### 1.2 后端模块

| 文件 | 职责 |
| --- | --- |
| `server.js` | **装配层**：接管 console 日志 → 安全头 / 本机校验 → `/static`、`/uikit` 组件代理与 `/uikit-site` 静态站托管 → 挂路由 → 统一错误出口 → 补注册密钥与 ACL 收紧 → 预热 → 监听，不含业务逻辑 |
| `core/root.js` | 工程根定位（向上找到 `server.js` 所在目录），所有模块从这里取 `ROOT` |
| `core/appinfo.js` | 平台自身信息：`config/board.json` → `HOST/PORT`、静态资源版本号 `ASSET_VERSION`；文件缺失或写坏回落 `127.0.0.1:{{PORT}}` |
| `core/boardlog.js` | 平台日志：把 `console.*` 同时落结构化 JSON 到 `logs/board.out.log` / `board.err.log`，未捕获异常与未处理拒绝也写入 |
| `core/guard.js` | 管理面入口防护：`remoteAddress` 必须是回环、`Host` 必须是 `127.0.0.1` / `localhost` / `::1`；写方法校验 `Origin` 同源与 `Sec-Fetch-Site` |
| `core/serviceauth.js` | OAuth 2.0 client_credentials：签发 / 校验 `sbat_` 访问令牌，HMAC-SHA256，签名密钥即 client secret；`enforce` 与 TTL 读 `config/board.json` |
| `core/selfrestart.js` | 在线重启本进程：spawn `scripts/restart-board.ps1`，回 202 后退出；只对旧 PID 执行 `taskkill /F /PID`（不加 `/T`） |
| `core/controller.js` | `POST /api/board/restart` |
| `core/wrap.js` | async 路由包装器（Express 4 不捕获 Promise reject） |
| `services/catalog.js` | **服务清单门面**：加载静态卡 + 运行期登记卡 → 归一化 → 校验 → 缓存；对外导出 `load/services/find/FIELDS/DATA_DIR…` |
| `services/model/repo.js` | 读盘层：`DATA_DIR` / `SERVICES_DIR` / `_meta.json` / `dictionary.json` 路径真源 + `readJson()` / `readServiceFiles()` |
| `services/model/contract.js` | 字段契约与归一化：`FIELDS` 白名单 + `normalizeService()` 及各项 `normalize*` + `capabilitiesOf()` + `resolvePort()` |
| `services/model/validate.js` | 校验：字段自洽 / 依赖悬空 / 日志引用 / 层过期 / 必选依赖成环；只追加 issues，不抛异常 |
| `services/registry.js` | 门面：转调 `catalog`，保留 `services()` / `find()` 入口 |
| `services/graph.js` | **拓扑单一数据源**：`topology()` 邻接表 / 边表 / 层级，`toGraph()` nodes+edges，`downstreamClosure()` 下游闭包，`findCycles()`；外加 `strongRequires()` / `closure()` / `startPlan()` 三个纯图算法 |
| `services/labels.js` | 契约派生口径：`layerLabelsOf()` 层名词表、`webUrlOf()` 打开地址、`modelIdOf()` 网关注册 id |
| `services/paths.js` | 路径解析：服务卡里的 `./` 按 `projectsRoot` 解析成绝对路径，绝对路径原样；`mcp.args` / `control.*.args` 不参与 |
| `services/pathguard.js` | 路径边界：读 / 写字段限 `projectsRoot` 与 `envRoots`；可执行字段只允许平台脚本目录或该服务 `workDir`；禁 UNC，realpath 防跳出 |
| `services/layout.js` | 跨工程目录契约检查（`public/` 安全断言、`board` 段对账）；CLI 与 `/registry` 共用同一份规则 |
| `services/servicedefs.js` | **服务定义读写**（`/registry` 后端）：`list()` 补端口来源与文件位置；`create/update/remove` 构造 raw → 校验 → 原子写 → 写后重读、error 级回滚；拒绝模型卡片 |
| `services/defhistory.js` | 服务卡变更历史：写盘前存文件全文到 `data/history/services/<id>/`，每服务最多 20 份；`restore()` 原样写回 |
| `services/livecards.js` | 运行期登记卡：`owner` / `layer` / `ttlSeconds` 校验、过期过滤、单卡登记与按 owner 全量同步；模型卡只走这里 |
| `services/servicekeys.js` | 注册密钥库：`sbk_` + 32 字节随机，只补缺、不覆盖；轮换 / 吊销 / 启用；`harden()` 收紧 `data/secrets/` ACL |
| `services/mcp.js` | `mcp` 声明归一化：传输方式 / 命令 / 工具清单 → `brief` / `title`（卡片角标与详情块同源） |
| `services/envfile.js` | `.env` 读写：保留注释与顺序，只改目标 key；写前备份，临时文件 + 替换 |
| `services/controller.js` | `GET /api/catalog`、`GET /api/graph`、`GET /api/services` |
| `collect/winproc.js` | **系统采样唯一出口（进程 / 端口）**：`netstat -ano` 3s 缓存 + `tasklist` 15s 缓存，stale-while-revalidate |
| `collect/processes.js` | 端口占用表：端口快照 × 进程快照 → `{port,pid,name,memoryMB}`；`portOwner()` 供启停 / 改端口用 |
| `collect/host.js` | 本机 CPU / 内存 / 显存采样（GPU 5s 缓存） |
| `collect/probe.js` | 健康探测与状态归因：`http` / `tcp` / `redis` / `mysql` / `postgres` / `wsl` / `node` / `adb`；`deriveStatus()`、`looksLikeService()`、`probeNode()`、`probeRedis()`、`probeAdb()` |
| `collect/wsl.js` | WSL2 采样：vmmem 内存 / guest `free -m` / systemd 单元；`wsl --shutdown`；VM 未运行时**不调用** `wsl.exe` |
| `collect/adb.js` | ADB 采样：`devices -l` + `dumpsys package`（20s 缓存 + 并发去重） |
| `collect/tasks.js` | Windows 计划任务快照：`Get-ScheduledTask` + `Get-ScheduledTaskInfo`，30s SWR |
| `collect/staleness.js` | 版本漂移自检：比对启动时读一次的文件（`src/**`、`server.js`、`config/board.json`）mtime 与进程启动时刻 |
| `collect/runrecord.js` | `data/run/<id>.json` 读写与 `processAlive()` |
| `observe/state.js` | **状态快照**：探活 / 端口反查 / WSL 采样 / 网关注册表汇总；4s 缓存 + SWR，写操作后 `invalidateState()`；`needs` 按最近网关注入并沿链传播；`withWarningEvents()` 是告警边沿 → 总线事件的唯一出口 |
| `observe/present.js` | **视图投影（纯函数）**：`buildTree()` 依赖树、`buildArch()` 分层图（喇叭线只框登记卡）、`deviceLabel` / `fmtGiB` / `localStamp` / `launchOf` |
| `observe/metrics.js` | **状态历史采样**：每 60s 落 `data/metrics/<本地日期>.ndjson`，保留 7 天；`summary(hours)` 出小时分桶可用率与中断段 |
| `observe/controller.js` | `GET /api/state`、`/api/board`、`/api/host`、`/api/ports`、`/api/metrics/uptime` |
| `control/control.js` | 单节点启停：spawn 启动脚本、按端口占用与进程树停止、就绪轮询、读写 `data/run/`、写 `actions.log` |
| `control/cascade.js` | 启停编排：`startService/stopService/restartService`；start 先拉 `requires`、stop 先停消费者、restart 停下游 → 重启 → 按近到远恢复 |
| `control/actions.js` | 预热：打服务卡 `warmup.path`，默认 10 分钟超时 |
| `control/controller.js` | `/api/host/wsl/release`、`/api/warmup/:id`、`/api/control/*`、`/api/impact/:id`、`/api/models*`；写后 `invalidateState()` |
| `clients/gatewaymodels.js` | ModelGateWay 客户端：轮询 `/admin/models?brief=1`、装卸请求透传；显存预算与互斥由网关裁决；网关离线返回 null |
| `logs/logs.js` | **日志采集**：`tail()` 读文件尾部（64KB 块、最多 2000 行）；`collect()` 多源判等级 → 归组 → 阈值过滤 → 按时间归并；`raw=1` 原样返回 |
| `logs/loglevel.js` | **等级识别与匹配**：5 档归一；结构化字段优先（含 pino 10~60 / syslog 0~7 / OTel 1~24、秒~纳秒时间戳），字段缺失才走自定义规则与内置识别；`parseLine()` / `groupOf()` |
| `logs/jsonlog.js` | **JSON Lines 字段提取**：level / time / message / logger / error，字段名覆盖 pino、bunyan、zap、zerolog、logrus、winston、structlog、python-json-logger、ECS、OTel、GCP |
| `logs/logrules.js` | 解析规则存取（`data/logrules.json`）：等级 `rules` + 分组 `groups[{field}|{pattern}]`；`validate()` 静态校验，`save()` 过沙箱后原子写 |
| `logs/regexprobe.js` | **正则沙箱**：子进程跑恶意样例，1.5s 硬超时 |
| `logs/events.js` | 操作事件流数据源：`logs/events.log`（任务事件）与 `logs/audit.log`（看板操作） |
| `logs/controller.js` | `/api/logs*`、`/api/events*`、`/api/logrules*`；读侧按同一套根边界再挡一次，越界源回报到 `blocked` |
| `audit/actions.js` | **看板操作审计中间件**：写方法统一落 `logs/audit.log`（接口 / 目标 / 参数摘要（脱敏）/ 状态码 / 耗时 / IP）；2xx=info、4xx=warn、5xx=error；2MB 轮转 |
| `audit/deps.js` | **依赖清单聚合**：读 `dependencyFiles` 声明的清单（pypi / npm / maven / gradle / go），出「按生态」与「按服务」两个视角；60s 缓存，不联网、不查 CVE |
| `audit/controller.js` | `GET /api/deps` |
| `packaging/index.js` | 「打包为应用」对外门面：路由只从这里取 |
| `packaging/plan.js` | 判定依赖闭包 / 可打包类型 / 端口契约，改写迁移卡片；不可打包的服务进 `excluded` 并注明理由与依赖者 |
| `packaging/engines.js` | 模型引擎闭包：win-worker / wsl-vllm / wsl-comfyui 的判定与清单（不复制文件、不生成脚本） |
| `packaging/files.js` | 文件遍历 / 体积估算 / 复制；排除规则集中在这里，预览与实拷共用 |
| `packaging/build.js` | 落成目录并压 zip：面板副本 + 服务 + 资源 + 安装脚本 |
| `packaging/jobs.js` | 内存任务队列，并发固定 1；产物落 `data/packages/` |
| `packaging/resources.js` | 把 `needs` 里可独立运行的 OCR / ASR worker 作为软依赖资源随包 |
| `packaging/templates/` | 包内脚本模板：`install.ps1` / `run.ps1` / `uninstall.ps1` / `router.js` |
| `packaging/controller.js` | 预览 / 建任务（202）/ 进度轮询 / 下载 / 删除 zip |
| `eventbus/index.js` | 事件总线门面（Redis Streams）：发布 / 消费组 / 认领 / 有界长度 |
| `eventbus/resp.js` | 极简 RESP 客户端（长连接 + 串行命令队列） |
| `eventbus/log.js` | 投递流水 `logs/bus.log`（NDJSON，4MB 轮转） |
| `eventbus/controller.js` | `POST /api/bus/events`、`GET /api/bus/stats` |
| `taskbus/contract.js` | 任务链契约（纯逻辑）：雪花 ID / 构造 / 校验 / 判归属 / 剥头 / 幂等键 |
| `routes/pages.js` | 页面路由：`/`、`/logs[/:id]`、`/events[/:id]`、`/registry`、`/deps`、`/assets`、`/assets/skills`、`/assets/mcp`；`logCategories()` / `eventCategories()` / `pageTitleOf()` |
| `assets/scanner.js` | 研发资产扫描：开发资产扫 `assetsRoot` 下每个 git 仓库（UIKit / MetaProject）/ Skills 双根扫 `skills/*/SKILL.md` 与 `.codebuddy/skills/*/SKILL.md` / MCP 消费归一化后的 `service.mcp`（真源 `data/assets/mcp.json`）；`snapshot()` 供页面与 API 共用 |
| `assets/config.js` | MCP / Skills 独立配置的唯一读入口：`data/assets/{mcp,skills}.json` 按服务 id 索引，catalog、资产页、mcp.js 生成脚本共用 |
| `assets/controller.js` | `GET /api/assets` 只读聚合快照，与 `/assets` 同源 |
| `routes/act.js` | **写接口装配层**：挂一次 `audit.middleware`，再挂 `control/controller`、`core/controller`、`keys`，并保留改端口、服务卡 CRUD、变更历史查询 / 回滚 |
| `routes/keys.js` | 注册密钥管理面：列表 / 取回 / 补齐 / 轮换 / 吊销 / 启用 / 导入 |
| `routes/oauth.js` | `POST /api/oauth/token`、`GET /api/oauth/whoami` |
| `routes/registrations.js` | 运行期登记接口：`/api/registry/cards` 单卡登记 / 注销、按 owner 全量同步、查询；写后 `invalidateState()` |

### 1.3 模板与静态资源

| 文件 | 职责 |
| --- | --- |
| `views/index.ejs`、`logs.ejs`、`registry.ejs`、`deps.ejs`、`assets.ejs` | 五个页面模板（`logs.ejs` 同时服务 `/logs` 与 `/events`） |
| `views/partials/{nav,quick,dot,mcp,mcp-fx}.ejs` | 导航、卡片快捷开关、状态灯、MCP 角标与动效片段 |
| `views/partials/styles.ejs` / `scripts.ejs` | **前端资源清单**：CSS / JS 的加载顺序只在这里登记 |
| `public/js/*.js`（19 个） | 前端交互，模块索引见 §4.2 |
| `public/css/*.css`（24 个） | 样式，按 `base` → `uikit-fallback` 层叠（顺序在 `styles.ejs` 里登记），索引见 §4.5 |
| `scripts/` | 平台脚本，按作用分区：`control/`（被纳管服务的控制薄壳：nginx / adb）、`bus/`（事件总线投递与跨工程铺装）、`tools/`（清单对账 / 卡片相对化 / 结构审计 / 快照 / MCP 工具链）；平台自身的入口脚本（`start-desktop.ps1` / `create-desktop-shortcut.ps1` / `restart-board.ps1` / `harden-secrets.ps1`）留在根 |
| `scripts/dev/` | 一次性排障/联调脚本（WSL、模型网关、依赖体检），下划线前缀，不参与平台运行 |

### 1.4 `public/` 与 URL 前缀

`public/` 是 Express 的静态目录（`server.js`: `app.use('/static', express.static('public'))`），
浏览器侧的 URL 前缀是 `/static`（如 `/static/js/core.js`）；EJS 模板在 `views/`（`app.set('views', ...)`）。
`public/` 里就是交付给浏览器的最终文件，没有构建步骤，也没有 `dist/`。

---

## 2. 启动与命令

```powershell
cd {{PROJECTS_ROOT}}\ServiceBoard
node server.js                          # 最简启动（等价于 .\start.ps1，端口同样读 config\board.json）
.\start.ps1                             # ★ 运维唯一入口：缺依赖先 npm install（镜像加速）
.\scripts\start-desktop.ps1             # 拉起 start.ps1 + 就绪后自动开浏览器
.\scripts\create-desktop-shortcut.ps1   # 生成/刷新桌面快捷方式
.\scripts\restart-board.ps1 -OldPid <PID>  # 重启平台自身（页面「重启」按钮 / POST /api/board/restart 调它）
.\scripts\harden-secrets.ps1            # 收紧 data\secrets\ 的 ACL（-Verify 查看当前状态）
```

**改完代码怎么生效**：`src/`、`server.js`、`config/board.json` 都是**启动时读一次**，改完必须重启进程
（`data/` 与 `public|views` 每轮重读，改完刷页面即可）。平台自己会比对文件 mtime 与启动时刻，命中就在
**页面顶部置顶**弹出一句**「服务有版本更新」**（`views/index.ejs` 的 `.pinbar`，跟着滚动贴在顶栏下沿；
改了哪几个文件、本进程 PID、手工重启命令都在文字的悬停提示里）。它**不进 `state.warnings`**——那是服务告警，
会被后面几条挤下去。右侧两颗按钮：**「重启」**（`POST /api/board/restart` → `scripts/restart-board.ps1`）与
**「×」**（手动关掉，按 PID 记在 localStorage 里：同一个进程不再提示，重启平台后若仍有漂移会重新出现）。
重启链路：等旧进程退出 → 等 {{PORT}} 释放 → 新开窗口跑
`start.ps1`；前端轮询 `/api/board`，`pid` 变了才 `location.reload()`。整个过程**只结束本进程**
（`taskkill /F /PID`，不加 `/T`），平台上启动过的网关 / Web 不会被连带杀掉。
新平台跑在**新开的控制台窗口**里（保留 `-NoExit`：起不来时能看到报错），旧窗口已经没用了，顺手关掉。
日志在 `logs\board-restart.log`。

**桌面快捷方式链路**：`桌面 .lnk`（可见 PowerShell 窗口，`-NoExit`）→ `scripts\start-desktop.ps1`
→ 新开一个可见 PowerShell 窗口跑 `start.ps1`（关窗口即停平台），轮询最长 150s
等 `/api/catalog` 200 后**再自检一次首页**（`/api/catalog` 只证明进程活着，改了 `views/` 或
`src/` 却没重启时它照常 200、页面却是 500），首页也 200 才开 `http://<board.json 的 host:port>/`。
已在跑则不再重复拉起，直接开浏览器。
启动器窗口保持可见，并把每一步写进 `data\run\desktop-launcher.log`；异常在窗口里直接显示，
`trap` 弹窗只作兼容兜底（COM 被安全软件拦住也不会再"双击什么都没有"）。
注意本机「受控文件夹访问」会拦 PowerShell 往桌面写 `.lnk`，脚本已做兜底：临时目录生成 → 借 node 复制过去。

### 2.1 API（供脚本/调试）

```
# 只读
GET  /api/state[?force=1]          # 全部服务状态（含 latencyMs、pid、startedByBoard、env）
GET  /api/board                    # 平台自身：{pid,startedAt,stale,count,files,warning}，毫秒级
GET  /api/catalog                  # 纯配置视图（不探活）：{ok,title,layerLabels,dictionary,issues,services}
GET  /api/graph[?status=0]         # 拓扑：nodes + edges（depends/requires），status=0 时不采集
GET  /api/host                     # 本机 CPU / 内存 / 显存
GET  /api/ports[?force=1]          # 端口占用表
GET  /api/metrics/uptime[?hours=24]# 24h 可用率与中断段
GET  /api/services                 # 静态服务注册表（含端口来源、日志源、启停脚本、文件路径、openUrl）
GET  /api/deps[?force=1]           # 依赖清单聚合：生态 → 库 → 依赖它的服务（force 跳过 60s 缓存）
GET  /api/logs[?lines&level&raw=1] # 聚合日志：所有登记的源按时间归并
GET  /api/logs/:id?source&lines&level&group&raw=1  # 单个服务（source = logs 数组下标，group = 分组页签）
GET  /api/logrules                 # 解析规则 + 可选项（等级表、窗口上限、分组条数 / 字段名上限、已停用正则）
GET  /api/events[?lines&level]     # 操作事件流（events.log + audit.log）
GET  /api/events/:id               # 单个事件源

# 写（统一过 audit.middleware，落 logs/audit.log）
POST   /api/board/restart          # 重启本服务：回 202 后退出，scripts/restart-board.ps1 接手
POST   /api/ports/:id              # 改端口或关联字段（field=port|extra:<key>，回写 .env）
POST   /api/services               # 新增静态服务（模型类卡片 400；id 重复 / 格式不合规 400）
PUT    /api/services/:id           # 编辑静态服务（只覆盖表单字段，其余原样保留）
DELETE /api/services/:id[?force=1] # 删除：被 dependsOn / requires / 日志引用时 409 + refs，force 才硬删
GET    /api/services/:id/history   # 变更历史列表
GET    /api/services/:id/history/:version   # 某个版本的全文
POST   /api/services/:id/restore   # 回滚到某个版本
POST   /api/control/:id/start|stop|restart  # 单节点启停（带连带）
POST   /api/control/all/start|stop|restart  # 一键全启 / 全停 / 全部重启（串行）
GET    /api/impact/:id?action=start|stop|restart  # 启停连带预览（start 返回强依赖闭包 startPlan）
POST   /api/warmup/:id             # 预热（打 warmup.path，默认 10 分钟超时）
POST   /api/host/wsl/release       # 释放 WSL 内存（软释放 / 硬释放）
GET    /api/models                 # 网关注册表 + 显存预算 + 场景规划
POST   /api/models/load|unload     # 装卸模型：预算与互斥由网关裁决，409 带缺口；单并发
POST   /api/logrules               # 存一组规则 {path,mode,window,rules,groups}
POST   /api/logrules/preview       # 试算：每行判成什么等级、命中第几条规则、落到哪个页签
POST   /api/bus/events             # 投递事件 {stream,key,payload} → 202
GET    /api/bus/stats?stream=…     # 流的长度 / 消费组 / pending
PUT    /api/registry/cards/:id     # 登记 / 续约一张运行期卡（owner 必须是静态服务 id）
POST   /api/registry/cards/sync    # 按 owner 全量替换（心跳；cards: [] 清空）
DELETE /api/registry/cards/:id     # 注销一张登记卡
DELETE /api/registry/cards?owner=… # 清空某个登记者的全部卡
GET    /api/packages/preview?id=…&includeWeak=1&bundleDeps=1   # 打包预览（只读）
POST   /api/packages               # 建打包任务（202），产物落 data/packages/
GET    /api/packages               # 已生成安装包 + 正在跑的任务
GET    /api/packages/jobs/:id      # 任务进度（queued / running / done / failed）
GET    /api/packages/download/:name# 下载 zip（文件名白名单）
DELETE /api/packages/:name         # 删除 zip

# 鉴权与密钥
POST /api/oauth/token              # client_credentials 换令牌（Basic 或表单参数）
GET  /api/oauth/whoami             # 带令牌问"我是谁"
GET  /api/keys                     # 全量列表（掩码）
GET  /api/keys/:id                 # 取回完整密钥 + 接入示例
POST /api/keys/ensure[?id=]        # 补齐缺失密钥
POST /api/keys/:id/rotate          # 轮换（旧令牌立即失效）
POST /api/keys/:id/revoke          # 吊销
POST /api/keys/:id/activate        # 吊销后重新启用
PUT  /api/keys/:id                 # 导入外部已有密钥
```

### 2.2 管理面安全边界

平台只监听 `127.0.0.1:{{PORT}}`，并把「连得上」与「可信」分开处理：

- **连接与 Host**：`src/core/guard.js` 先校验 `remoteAddress` 是回环，再校验 `Host` 是 `127.0.0.1` / `localhost` / `::1`。非本机 Host 直接 403，挡住 DNS rebinding。
- **跨站写**：POST / PUT / PATCH / DELETE 带 `Origin` 时必须同源；`Sec-Fetch-Site: cross-site` 也拒绝。本机脚本 / curl 不带 Origin 仍可用。
- **路径边界**：服务卡里的路径字段统一过 `src/services/pathguard.js`，不允许 UNC，已存在文件用 realpath 防 junction 跳出。分两档：
  - **可执行**（`control.start/stop/restart.script`）：只允许平台自己的脚本目录（本仓库根，`run-*.ps1` / `scripts/` 都在这）或该服务自己的 `workDir`。不能指向别的工程，也不能指向 `{{ENV_ROOT}}` —— 那两处只要能写文件就成了执行入口。`checkScriptPath()` 单独实现。
  - **读/写**（`logs[].path`、`port.file`、`extraFields[].file`、`dependencyFiles[].file`、`mcp.command`）：允许 `_meta.json` 的 `projectsRoot` 与 `envRoots`（默认 `{{ENV_ROOT}}`）内。
- **运行期登记卡**：禁止携带 `control`，`host` 必须是本机回环；日志路径同样过 pathguard。启停只能由静态服务卡声明。
- **打包**：HTTP 接口不再接受 `includeEnv`，安装包默认不含 `.env`；`src/packaging/files.js` 还加了库层闸——只有本机显式设 `BOARD_PACKAGE_INCLUDE_ENV=1` 才可能把 `.env` 复制进包，脚本 / job 直接传 `includeEnv: true` 也无效。密钥由本机操作者安装后手工补。
- **日志读取**：读侧再挡一次路径越界（`data/services/*.json` 是手工可改文件，历史卡可能留着 `~/.ssh/id_rsa` 这类路径）。`/api/logs` 把被挡的源放进响应的 `blocked` 字段（不静默少一行），`/api/logs/:id` 直接 403。WSL 日志是唯一的 UNC 例外（`\\wsl.localhost\` / `\\wsl$\`，只读）。
- **模型网关**：`MODEL_GATEWAY_ADMIN_TOKEN` 会作为 `x-admin-token` 透传给网关；装卸超时用 `BOARD_MODEL_TIMEOUT_MS`（默认 360000，6 分钟）。这个值**必须大于网关的 `MODEL_BOOT_TIMEOUT`**（本机 300s）：看板先断会让网关收到 abort 并取消启动，两边都白等。装卸**单并发**：已有任务在跑时新的 `/api/models/load|unload` 立即 409，body 带 `busy`（动作 / 模型 / 已耗时），不排队——排队只会把多个连接一起钉住。
- **事件总线**：`POST /api/bus/events` 默认仍免鉴权（同机零配置）；设了 `BOARD_BUS_TOKEN` 后必须带 `x-board-token`（或 `Authorization: Bearer`），**读写两个接口都校验**（`/api/bus/stats` 也查）。每次投递（含 401）落 `logs/bus.log`（NDJSON，4MB 轮转），**不进 `logs/audit.log`**：心跳类投递会把操作时间线冲成噪声。
- **依赖清单**：`/api/deps` 只做清单聚合，响应带 `scope: { kind: 'inventory', cve: false, online: false }`；漏洞判定请对具体工程跑 `npm audit` / `pip-audit` / OSV-Scanner。
- **响应头**：CSP（`frame-ancestors 'none'`、`base-uri 'none'`、`connect-src 'self'`）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cross-Origin-Resource-Policy: same-origin`。

按攻击面逐条核对（含探测命令、定级口径、复用步骤）的清单留在本机 `docs-local/audit/vulnerability-audit.md`（不入库）——本节只描述 ServiceBoard 自己现在的边界。

### 2.3 OS 级保活（A 类常驻 HTTP 服务）

看板只负责启停，**进程级保活交给 Windows 自带计划任务**，不依赖 NSSM / WinSW。`config/daemon.json`
是唯一真源，列出需要守护的服务 id（当前 27 个，只收 A 类常驻 HTTP 服务）。B 类（nginx / rdb / redis /
vectordb / dbproxy / adb / wsl，自带守护）、C 类（node / ServiceBoard / Mq / UIKit，无独立进程）、
D 类（CloudDrive Archive / Scrub 这类一次性作业）**不登记**——没有需要被托管的常驻进程。

```powershell
.\scripts\daemon\install-daemon.ps1 -WhatIfOnly     # 先看会注册哪些任务，不改系统
.\scripts\daemon\install-daemon.ps1                 # 注册登录时自启（同名 -Force，可重复执行）
.\scripts\daemon\install-daemon.ps1 -StartNow       # 注册并立刻启动
.\scripts\daemon\install-daemon.ps1 -Prune          # 顺带卸掉清单里已删除的任务
.\scripts\daemon\daemon-status.ps1                  # 只读：注册状态/上次结果/暂停/端口在线
.\scripts\daemon\uninstall-daemon.ps1 -Id AgentBPM  # 只卸一个
.\scripts\daemon\uninstall-daemon.ps1 -All          # 卸掉所有 ServiceBoard-Daemon-* 残留
```

每个服务一个 `ServiceBoard-Daemon-<id>` 任务，动作是 `supervise.ps1 -Id <id>`：每 `pollSeconds`
（默认 10）**只做 TCP connect** 探端口，不发 HTTP `/health`（不再制造探活日志）；掉线就用服务卡自己的
`control.start.script` 拉起（工作目录取 `workDir`），进程退出后 `restartDelaySeconds`（默认 5）再试。
任务绑定当前交互用户、`Interactive` / `Limited` 令牌，`MultipleInstances=IgnoreNew`，脚本内另有互斥锁兜底。
日志只记状态迁移，写 `logs\daemon\<id>.log`，保留 `logDays`（默认 7）天。服务卡的端口 / 路径改动
无需重装任务——守护每轮都重新读盘；只有增删 `daemon.json` 里的服务才要重跑 `install-daemon.ps1`。

**守护开关在详情抽屉里**：点开服务卡，操作区的「开启守护 / 守护中 · 点击关闭」按钮直接开/关守护——
开启会登记清单并注册、立即启动 `ServiceBoard-Daemon-<id>` 任务，关闭会注销任务并移出清单
（当前进程不受影响）。开关不放在简略节点上，避免卡片臃肿；已开启的卡片只带 `.is-guarded`
淡蓝色护盾光晕（`public/css/guard.css`，三种视图共用）。只有清单里登记过的 A 类服务显示这个按钮。
状态真源是 Windows 计划任务（不是清单），复用详情里的计划任务快照采集，不额外冷启 PowerShell；
开关后只同步这一条任务快照，不会出现"开一个亮一片"。看板 `src/` 改动需重启平台才生效。

**停止与守护的关系**：守护开着时，看板点「停止」只是一次停机，**不写** `data\daemon\paused\<id>`，
`supervise.ps1` 会在几秒后把服务拉起；要真正停掉必须先「关闭守护」再停止。暂停标记只由「关闭守护」
写入（防止残留任务误拉起），由「开启守护 / 启动 / 重启」清除；目录是生成物，不入库。
关闭守护时**先写标记、再停掉运行中的守护实例、最后注销任务**——`Unregister-ScheduledTask` 本身不会
结束已启动的任务实例，反过来做会在注销的几百毫秒窗口里把刚停掉的服务又拉起来，导致
「健康检查失败但端口被 node(PID …) 占用」的误告警。

**手动停机的告警抑制**：这条告警本身在守护功能之前就有，判定是「不在线 + 端口表里有占用者」。
端口表有 3s 缓存，所以手动停机后第一轮采样常会看到刚被停掉的 PID，闪一条误报。现在 `doStop`
会把被停的 PID 记进 `data\run\stopped\<id>.json`，`collectWarnings()` 在 60s 内只抑制**同一个 PID**；
换成别的 PID（守护抢拉起、别的程序顶端口）照常告警，真占用不会被藏掉。

**守护日志**：`supervise.ps1` 每次拉起都会写 `logs\daemon\<id>.log`（含 PID 与脚本），
同时追加到汇总文件 `logs\daemon\guard.log`；后者已在 `data/services/ServiceBoard.json` 的 `logs[]`
登记为「守护进程日志」，聚合日志页按平台卡归层就能看到。日志行格式 `时间戳 服务id 文本`
与现有等级解析兼容，没有等级词时按 info 处理。

---

## 3. 数据契约

**配置分三层，别互相污染**

| 层 | 文件 | 放什么 | 改完要重启吗 |
| --- | --- | --- | --- |
| 数据 | `data/services/<id>.json` | 谁存在、依赖谁、端口从哪来、怎么启停、日志在哪、叫什么 | 不用（每次请求重读） |
| 数据 | `data/dictionary.json` | 状态语义（tone/rank）、kind → 默认层/文案、探活方式词表与"哪种类型能用哪几种探活" | 不用（下一轮采集生效） |
| 数据 | `data/logrules.json` | 日志解析**兜底**规则与分组页签（结构化字段优先，这里只管字段认不出的情况；按文件路径，页面右键维护） | 不用（按 mtime 缓存，下次请求即读） |
| 代码 | `src/services/model/{contract,validate,repo}.js` / `src/services/graph.js` | 归一化、校验、读盘、拓扑 | 要（Node 无热重载） |

### 3.1 服务定义字段

> 白名单在 `src/services/model/contract.js` 的 `FIELDS`，新增字段必须同步登记，否则报 `unknown-field`（字段永不生效）。
> 顶层字段之外，`control` 的内部键与形态由 `validateControl()` 单独校验（见下表 `control` 行）——
> `FIELDS` 只保证它"是个对象"，键拼错在那一层之下会一路静默失效。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` / `name` / `kind` | string | 必填；**`id` 必须等于文件名**（不一致会报 `file-id-mismatch`），**全站唯一**（`^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$`，见 `servicedefs.ID_RE`）：`{{PROJECTS_ROOT}}` 下的工程卡 id 就是工程目录名（如 `CloudDrive`），契约 id（`wsl` 等环境卡）仍保持小写；模型卡不落静态文件（见 §7.3）；`ModelGateWay` 属独立工程卡，用工程目录名；注册页边输边校验是否被占用、重复时 `POST /api/services` 直接 400，编辑时 id 不可改；`kind` 必须在 `dictionary.kinds` 里（web/gateway/data/cache/mq/notify/ability/app/llm/worker/env/node） |
| `order` | number | 兄弟节点次序：依赖树同级、分层图同层、日志页二级「条目」都按它排（缺省 1000 = 排最后） |
| `layer` | string | 落在哪一层：填 `_meta.json` 的 `layerLabels` 里的名字（缺省取 `dictionary.kinds[<kind>].layer`）；找不到时回落到按依赖深度，不会凭空多出一层。**运行期登记卡必须显式给 `layer`**（`livecards` 校验，不取缺省），这是"登记到某个层级"的约定 |
| `dependsOn` | array | 下游（被依赖方），**弱依赖**：对方能独立启动，只是事务或业务上会被唤到。**用于画树 / 依赖穿透 / 批量顺序（与 `requires` 一起构成依赖树，但不代为启动）**。注册页从依赖树里点选生成，落盘是 id 字符串数组（历史写法 `{"id":"render","start":true}` 仍能读入，`start` 标记已废弃且保存时被抹平成字符串） |
| `requires` | string[] | **强依赖**：X 不在线，Y 起了也白起。**一键启动/重启唯一会代为拉起的依赖**（任一起不来即中止），也是停止的影响面；**和 `dependsOn` 一样进依赖树**（只是离了它起不来）；同样由依赖树点选 |
| `needs` | string[] | **穿透声明**：透过网关需要的运行期登记卡 id（模型 id）。不是 `dependsOn`、不进拓扑/边表/启停连带；由 `state.js` 挂到最近一层网关的下一层，并顺着依赖链传播到上游卡片。允许目标卡当前不存在（模型没加载），详见 `docs/service-registration.md` §4.12 |
| `related` | string[] | **业务关联（双向、不进拓扑）**：写 `["members","home-apm"]`，对端不用再写一遍——`catalog.expandRelated()` 会在加载时补成双向。它只喂详情面板的「关联（业务协作）」一列（chip 可点跳转），**不画线、不算「复用 N」、不进闭包、不代为启停**。与 `dependsOn` 的差别就在这：`related` 表达的是"同一个业务对象被几端共同消费"（点云建模 ↔ 成员卡 / AssetOps / 仓储），写成 `dependsOn` 会把对等业务协作塞进依赖树当硬父子，既不真也不准（`related` 不进拓扑、允许成环，才是正确的字段）。指向不存在的 id 报 `dangling-related`（只警告，不影响采集） |
| `port` | object | `{value}` 固定端口 / `{file,key,fallback}` 从别的工程 `.env` 读 |
| `healthPath` / `probeType` | string | HTTP 探活路径；`probeType: "wsl"` 走 `src/collect/wsl.js` 采样（无端口），`"node"` 走平台自检，`"adb"` 走 `src/collect/adb.js`（无端口：已授权设备 + `dumpsys` 里的装机版本，手机端应用 `kind: "client"` 用它；连着手机但没装这个包判 idle 而不是故障），`"redis"` 走 `src/collect/probe.js` 的 `probeRedis()`：向 `host:port` 发 RESP `PING`，回 `+PONG` 才 ready（回 `-NOAUTH` 等错误判 error，回非 RESP 数据判 unknown＝端口被别的程序顶着）。`"mysql"` / `"postgres"` 额外做一次协议握手，握手对不上判 unknown 而不是假就绪；`"tcp"` 只验连通（某些自带二进制协议、不值得为它们写专用探针的服务用它）。`http` 分支（默认）请求 `host:port + healthPath`，**必须 HTTP 2xx 且响应体是 JSON 对象才判就绪**；非 2xx 或 HTML/空响应一律不在线、状态 `unknown`（"端口能连"≠"服务就绪"）。`asset=true` 的 demo 站照常探活展示，但不进告警、不影响就绪判定。纯 TCP、无 HTTP 端点的服务都用上面那几种，`healthPath` 留空。**探活方式必须是这个 kind 允许的那几种**（`dictionary.json` 的 `kinds.<kind>.probes`，注册页按类型过滤下拉）：给大模型配 MySQL 握手这类组合，注册页选不出来、`POST/PUT /api/services` 会直接报错，手改 json 也会在「配置问题」里报 `probe-kind-mismatch` |
| `webPath` | string | **声明"这个服务有能打开的 Web 页面"**：`/`、`/ui/` 这类路径（拼到 `host:port` 后面），或完整 `http(s)` 地址。归一化时由 `present.webUrlOf()` 算成 `webUrl`，`/api/state` 原样下发：卡片右上角的「↗」与详情抽屉的「打开页面 ↗」都用它，**且只在服务在线时渲染**（没起的服务点进去只有连接被拒）；不写就是没有页面可看（`/registry` 的「↗ 打开」只看有没有值，它是配置辅助） |
| `mcp` | object | **登记"这个服务把能力暴露成了 MCP 工具"**（真源在 `data/assets/mcp.json`，注册卡只读展示；编辑去 `/assets/mcp`）：`{ server?, transport?, command?, args?, url?, tools?, hint?, note? }`。`transport` ∈ `stdio｜http｜sse`（缺省 `stdio`）；stdio 给 `command` + `args`，http/sse 给 `url`；`tools` 是工具名清单。归一化在 `src/services/mcp.js`（`brief`/`title` 只在那里生成一份）：卡片右侧出现 🔧 角标（悬停隐去，胶囊从右往左展开圈住文本，停留后浮出该服务的 MCP 说明），详情抽屉给出「🔧 具备 MCP」标签 + 接入块（拉起命令 / 工具清单 / 怎么用 / 前置条件）。**扫目录猜不算**：依赖里装了 `mcp` 包 ≠ 这个服务是 MCP server，所以只认这一项声明；stdio 没写 `command`、http 没写 `url` 会报 `mcp-no-command` / `mcp-no-url`。全量视图见 `/assets` 的 MCP 页签，口径见 docs/assets.md |
| `units` / `unit` | string[] / string | WSL 内的 systemd 单元；`unit` 只是 `units[0]` 的兼容别名 |
| `tasks` | array | **声明"由 Windows 计划任务定时驱动"**：元素 `{ name, label?, schedule? }`，也可写成字符串简写（`"CloudDrive-Archive"`）。`name` 必须与计划任务名完全一致，归一化在 `src/services/model/contract.js` 的 `normalizeTasks`（缺 name / 重名会报 `task-no-name` / `task-duplicate`）。详情抽屉据此查本机状态：`src/collect/tasks.js` 用 `Get-ScheduledTask` + `Get-ScheduledTaskInfo`（30s stale-while-revalidate，不在 `/api/state` 的采集路径上等 PowerShell），呈现「就绪 / 运行中 / 已禁用 / 未注册 / 检查中」+ 上次运行结果 + 下次运行。**未注册是正常状态**（声明了但还没装），不报 error，只显示黄色「未注册」；从未运行（`LastTaskResult = 267011`）也不算失败 |
| `model` / `gpu` | bool/bool | **只见于运行期登记卡**：网关托管模型启停走 `/admin/models/*`；**卡片 id 就是网关注册表 id**（`modelId` 由登记者显式给出）。静态清单里没有模型卡 |
| `host` / `distro` / `planned` / `managed` | string / string / bool / bool | `host` 缺省 `127.0.0.1`；`distro` 是 WSL 发行版名；`planned: true` = 规划中（跳过探活、不可启停、状态恒「规划中」）；`managed: true` = 由网关托管的 worker（卡片/详情上标管理方式） |
| `logs` | array | 日志源。自有：`{label, path}`；**引用**：`{service:"<id>"}`（名字与路径都从那个服务取，改名只改一处）。引用不算自有文件，`/api/logs/:id?source=N` 只认 `owner === 服务` 的那几条 |
| `logsNav` | string | 兼容保留字段；日志页一级分类现按**层**走（`_meta.json` 的 `layerLabels`），不再按 `logNav` 分组 |
| `control` | object | **启停能力声明**，静态推导见 `catalog.capabilitiesOf()`（值域 `'script'` / `'gateway'` / `'taskkill'` / `null`）：`start` 只认 `{script, args?, cwd?}` 或 `false`；`stop` 认 `false`（不允许从看板停止）、`true`（默认强杀，与不写等价，写它只是把语义写明）、`{script, args?, cwd?, timeoutMs?, note?}`（优雅停机，超时或未生效才强杀兜底，`note` 作停止按钮的悬停提示）；`restart` 认 `true`（通用 stop→start）、`false`、`{script, …}`（专用重启命令 —— WSL 里的 llm 必须走这条，Windows 侧删监听只会打掉 wslrelay 的转发）。**内部键也校验**（`validateControl()`，只报 warn 不阻断保存）：动作名拼错 → `control-unknown-action`；形态不对 → `control-shape`（`"false"` 这种字符串是真值、`=== false` 不成立，会被当成"允许停止"，布尔必须写裸的）；对象里不认识的键 → `control-unknown-field`；类型不对 → `control-field-type`；`note` 写在 `start` / `restart` 上（只有停止按钮读它）→ `control-ignored-field`；`start` / `restart` 没有 `script` → `control-no-script`；能启动却既停不了也重启不了 → `control-no-stop`（多半是 `stop: false` 之后漏了 `restart`）。`/registry` 表单能直接改 `start.script` 与 `stop` 的三态（下拉：默认强杀 / 优雅停机脚本 / 禁止从看板停止，外加 `note`），映射在 `servicedefs.stopModeOf()` 与 `buildRaw()`；`restart` 与 `stop.args/cwd/timeoutMs` 不在表单里，保存时原样保留 |
| `warmup` / `extraFields` / `linked` / `desc` / `startHint` / `installPath` / `workDir` | — | 展示与运维动作。`desc` 只在详情抽屉展示，**只写事实简介**（200 字内为宜，≤300）；沿革与设计取舍留在本机 `docs-local/history.md`（不入库），口径见 [`service-registration.md` §4.11](service-registration.md) |
| `dependencyFiles` | array | **依赖清单位置（漏洞审计）**：`[{ ecosystem, file, label?, scope? }]`，ecosystem ∈ `pypi｜npm｜maven｜gradle｜go`（不写则按文件名推断），`file` 是绝对路径，`scope: "dev"` 标记开发依赖；有代码却没有这一项的服务在 `/deps` 里算"未登记"（`planned: true` 与 `dependencyMode: "binary"` 的不算） |
| `dependencyMode` | string | 依赖怎么审计：缺省 `manifest`（读 `dependencyFiles`）；`binary` = 没有语言清单、按安装版本审计（MySQL / Redis / PostgreSQL / nginx / adb / WSL 这类二进制与宿主环境）。只影响 `/deps` 的"未登记"口径，不影响探活与启停 |
| `androidPackage` / `adbSerial` | string / string | 手机端应用（`probeType: "adb"`）要查的包名（如 `com.home.homescan`），以及多设备时指定序列号；不写 `adbSerial` 就取第一台已授权设备 |

### 3.2 状态词表

`ready / standby / idle / warming / stopped / planned / unknown / error / offline`。
`statuses[x].tone ∈ ok|wait|muted|warn|bad` 用于配色，`rank` 用于告警排序；
每个服务在 `/api/state`、`/api/graph` 里都带 `statusMeta`，**不要在前端重新解析中文文案**。

`standby` 与 `ready` 同色（tone=ok，灯是浅绿实心），区别只在文案：`ready` = 该加载的都加载了，
`standby` = 在线且可用、但名下东西全是按需拉起（目前只有 ModelGateWay：名下模型全 `auto_start=false`，
0 个在跑是稳态）。**别把这类稳态判成 `idle`**——`idle` 是空心灰灯"待加载"，和"服务没起来"看着一样。

### 3.3 视图与数据源

| 需要什么 | 取哪里 |
| --- | --- |
| 服务清单 / 依赖设计 / 能力 | `GET /api/catalog`（不探活，秒回） |
| 拓扑（nodes + edges + depth + 上下游） | `GET /api/graph`，或 `/api/state` 的 `graph` 字段 |
| 分层图 / 依赖树 | `/api/state` 的 `arch` / `tree`（都是 `graph` 的投影）；`treeVisible` = 同一套 `buildTree()` 在**剔掉规划服务**的清单上重算的那棵树，前端「隐藏规划图」时直接用它（不要对全量树做外科手术：剔掉规划父节点会把 KnowledgeSearch / vectordb / rdb / Mq / OnlineDocs / CrawlService 这些在跑的服务一起带走） |
| 运行态 | `/api/state` 的 `services` |
| 依赖穿透 / 一键启动计划 | `/api/state` 的 `services[].deps`（`[{id,depth,need?,via?,declaredBy?}]`，穿透到底 + `needs` 穿透声明）/ `services[].needs`（原始声明）/ `services[].startChain`（`[{id,name,strict}]`，依赖优先）；单个节点也可以问 `GET /api/impact/:id?action=start` |
| 配置毛病 | `/api/catalog` 的 `issues`（同时进 `state.warnings`） |

### 3.4 事件总线投递接口

投递统一走平台，不在各工程里散落 Redis / RESP 实现：各工程语言不一（Node 居多，另有 Python / Go），
每个塞一份客户端就是几十份副本，改一处漂移一次。所以只有**一个 HTTP 投递口**，任何语言一行调用即可。

| 事项 | 说明 |
| --- | --- |
| 投递 | `POST /api/bus/events`，体 `{ stream, key?, payload }` → `202 {ok, stream, id}`；`400` 字段不合法（`field-stream` / `field-payload`）；`413` payload 序列化后超 192 KB；`503` 总线不可达（事件**没有**入队） |
| 排障 | `GET /api/bus/stats?stream=notify.events` → `{length, groups:[{name, consumers, pending, lastDeliveredId}]}`，「发进去了吗」「有人消费吗」一个响应答完 |
| stream 命名 | 字母开头，只含字母数字 `.` `_` `-`，不能以 `__` 开头（同时挡住拼错造垃圾流、写到 Redis 内部键） |
| 幂等 | 投递口不做去重。要「同一条业务事件只处理一次」就带稳定 `key`（单据号 / 日程 id），由消费方按 key 去重 |
| 长内容 | 正文、二进制先落库，只投引用；总线是解耦通道，不是文件柜 |

客户端（零依赖，复制到工程里即可，不需要 `npm install` / `pip install`）。真源在**事件总线工程**
`{{PROJECTS_ROOT}}\Mq\sdk`（看板卡片 `Mq`），不在本看板工程内；铺到各工程用 `scripts/bus/install-bus-sdk.ps1`
（可选 `BUS_SDK_ROOT` 覆盖 SDK 位置）：

| 语言 | 位置 | 用法 |
| --- | --- | --- |
| Node | `{{PROJECTS_ROOT}}\Mq\sdk\node\eventbus.js` | `const bus = require('./eventbus')` → `await bus.publish('notify.events', 'invoice:1', {...})` → `{ok, id}`，失败**不抛**，由调用方决定降级 |
| Python | `{{PROJECTS_ROOT}}\Mq\sdk\python\eventbus.py` | `from eventbus import publish` → `publish('notify.events', 'invoice:1', {...})` → dict，失败**不抛** |
| Go | `{{PROJECTS_ROOT}}\Mq\sdk\go\eventbus`（module `serviceboard/sdk`） | `eventbus.Publish("notify.events", "invoice:1", payload)` → `(id, error)` |

命令行：`scripts/bus/bus-publish.ps1 -Stream notify.events -Key invoice:1 -Fields @{ service='invoice'; type='done' }`。
PowerShell 直接传 `-Json` 容易被吞掉双引号，优先用 `-Fields`（原生哈希表）或 `-File payload.json`。

消费侧（`XGROUP` / `XREADGROUP` / `XACK` / `PEL` 认领）不在这个接口范围里，参考实现三份：
`src/eventbus/index.js`（taskbus）、`NotifyService/src/streams.js`（通知服务的总线消费端）、`LanIM/src/streams.js`。三份都是自带 RESP 的单文件，
因为各工程独立部署，跨工程 `require` 会在搬目录时碎掉。

---

## 4. 页面与前端

### 4.1 加载链路与导航

```
八个页面共用一套外壳：views/partials/nav.ejs（左侧导航，路由传 active 决定高亮）
 + views/partials/styles.ejs（/uikit/theme.css + 24 个 /static/css/*.css，文件名按用途起、不带序号；顺序 = 层叠顺序）

GET /      → views/index.ejs   架构健康图
  ├─ include('partials/scripts')  → 14 个 /static/js/*.js（uikit-bridge→core→…→main，顺序 = 初始化顺序）
  └─ include('partials/quick')    → 卡片快捷开关片段

GET /logs[/:id] → views/logs.ejs   聚合日志（三级：层 → 服务 → 源；配了分组规则时再多一排页签，
                                   例如网关日志按模型拆开。前端切不跳页；顶栏 #logLevel 是等级阈值，
                                   不是选服务；「解析」关掉 = 原始行）
  ├─ /static/js/logs.js           → 只服务这一页，与主页面无共享代码
  └─ /static/js/logrule.js        → window.LogRule：配置面板（等级规则 + 分组页签），
                                   入口有两个：右键服务/源按钮、行数左侧的齿轮（logrule.css）

GET /events[/:id] → views/logs.ejs 操作事件流（安全审计第一项；模板/前端与聚合日志完全复用，
                                   只换接口 /api/events 与数据源：task.created / task.completed 等
                                   有明确发起主体的事件，服务内部响应仍看聚合日志）

GET /registry → views/registry.ejs  服务注册（服务端直出表格 + 增改删弹窗）
  └─ /static/js/registry.js       → 搜索过滤、日志行增删、表单收集与提交（registry.css）

GET /deps  → views/deps.ejs    依赖清单（服务端直出两份视角，前端切换：按依赖 = 按生态的"库 → 服务"，
                               按服务 = "服务 → 库"；工具条第二行的生态 chips 两边都是快速筛选）
  └─ /static/js/deps.js           → 视角切换/搜索（placeholder 随视角换）/生态筛选/只看共享库（仅按依赖），不请求接口

GET /assets[/skills|/mcp] → views/assets.ejs 研发资产登记三个二级页（路由传 kind，各渲染一张表）
  ├─ /assets              → 开发资产 (kind=devAssets, active=assets)
  ├─ /assets/skills       → Skills  (kind=skills, active=assetsSkills)
  └─ /assets/mcp          → MCP     (kind=mcp,    active=assetsMcp)
  └─ /static/js/assets.js         → 关键字筛选，不请求接口、无页内 tab
                                   同源只读接口 GET /api/assets，真源口径见 docs/assets.md
```

导航结构（`views/partials/nav.ejs`，三个一级菜单）：

```
服务治理 ├── 架构健康图    /
        ├── 服务注册      /registry
        └── 聚合日志      /logs
研发资产 ├── 开发资产      /assets
        ├── Skills        /assets/skills
        └── MCP           /assets/mcp
安全审计 ├── 操作事件流    /events
        └── 依赖清单      /deps
```

### 4.2 JS 模块索引（`public/js/`）

主页面 14 个模块：`uikit-bridge.js` 是唯一的 ES module（先加载，挂 `window.UIKIT`），其余 13 个是**经典脚本**
（不是 ES module），共用同一个全局作用域——函数声明跨文件直接可见，`core.js` 里的 `state / byId / $` 等
全局量谁都能读写。所以**加载顺序只影响首屏初始化**（`main.js` 必须最后），不影响函数互相调用。

页面专属的五个文件是**自我封闭的 IIFE**，各自只认自己页面里的 DOM，互相之间（以及和主页面
那套全局量）没有任何耦合：`logs.js` / `logrule.js`（挂 `window.LogRule`）/ `registry.js` / `deps.js` / `assets.js`。

| 文件 | 行数 | 职责 | 关键词 / 主要函数 |
| --- | --- | --- | --- |
| `uikit-bridge.js` | 146 | 注册 UIKit 组件、挂 `window.UIKIT`（渲染 / 转义 / confirm / toast）、补 `ui-switch` / `ui-modal` 兼容层 | `UIKIT.render` `UIKIT.esc` `UIKIT.confirm` `UIKIT.toast` `UIKIT.ready` |
| `core.js` | 199 | 全局状态、选择器、localStorage、格式化、拉状态、**类型标签词表**（`NODE_TAGS`/`KIND_TAGS`，不回落层名）、复用度与中台判据 | `state` `byId` `nodeById` `$` `$$` `readStore` `writeStore` `esc` `toast` `fmtTime` `fmtGB` `layerOf` `nodeTag` `reuseOf` `isBizCenter` `siblingLink`（同行依赖线的唯一画法）`loadState` |
| `view.js` | 130 | 节点索引、卡片状态同步、视图切换、右键菜单、服务告警条、**置顶的版本更新告警**（显隐/悬停提示/手动关闭/给硬件栏让高度 `--pin-h`） | `indexNodes` `upstreamIds` `updateNode` `applyView` `openCtx` `closeCtx` `warningsHtml` `applyWarnings` `applyPinbar` `dismissPinbar`（`PIN_DISMISS_KEY` 在这里） |
| `hud.js` | 130 | 右侧硬件栏：CPU/内存/显存/WSL 内存、运行中列表；「内存」卡右下角有「释放 WSL」按钮（`releaseWsl`，两段式确认：软释放=卸权重+清页缓存，硬释放=`wsl --shutdown`） | `setBar` `renderHost` `renderEnv` `releaseWsl` `renderRunList` |
| `detail.js` | 599 | 右侧详情抽屉：信息块顺序（网关模型的「启动方式」在此生成）、单元格、抽屉开关、选中态、头部标签（类型 / **业务中台 · 复用 N** / 规划中 / **🔧 具备 MCP**）；**MCP 接入块**（传输方式 / 拉起命令 / 工具清单 / 怎么用 / 前置条件）；**依赖穿透块**（下游闭包到底 + `needs` 穿透声明，每行标 强依赖/仅依赖/网关按需/规划中/所需模型，未登记的模型显示灰色 id）；「一键启动（含 N 个依赖）」按钮文案；「打开页面 ↗」只在线时出现；重启中把「重启」按钮换成转圈且锁住启停 | `openDetail` `closeDetail` `computePin` `renderDetail` `depChainHtml` `mcpBlockHtml` `tasksBlockHtml` `orderedCells` `cellHtml` `orderFor` `loadFieldOrders`（`FIELD_KEYS` 在这里） |
| `arch.js` | 546 | 分层图：**接口登记辖区**高亮（不挪位）、**按实测宽度动态排组**（辖区尽量对齐 owner 卡片，喇叭线不横穿整层）、喇叭口（只框登记卡）、**选中节点的上下游曲线**、双击聚焦（华容道）、卡片 HTML、展开态集合、**MCP 角标与动效层**（扳手 → 悬停隐去 + 胶囊圈住文本 + 停留浮出 MCP 说明） | `archHtml` `paintArch` `rerenderArch` `computeGroupOrder` `insertedCenterX` `orderedGroups` `groupKey` `syncFunnels` `syncArchLinks` `toggleDomainFocus` `shortDomainName` `funnelSvg` `spineClass` `quickHtml` `mcpHtml` `mcpFxHtml`（`expandedIds` `pinnedParent` `focusedDomain` `groupOrder` 在这里） |
| `tree.js` | 143 | 依赖树：焦点剪枝（**下游穿透到底**）、全景开关（全景 → 换 `net.js` 的依赖网络）、树 HTML（`shared` 只画首次出现、`depth` 按实际画出的层算） | `treeHtml` `rerenderTree` `prunedTree` `focusIdFor` `reindex` `downstreamBranch` `syncTreeBar` |
| `net.js` | 246 | **依赖网络（全景）**：节点按层分行、行内按上下游重心排序（迭代重心法），一行放几张随容器宽度折行；边画成贝塞尔曲线，悬停压暗其余节点只留直接上下游 | `netModel` `netLayout` `netEdgePath` `netHtml` `netNodeHtml` `netHighlight`（`netAdjacency` `netCache` 在这里） |
| `expand.js` | 136 | 卡片「▸」就地展开 + 长按拖动排序（FLIP） | `toggleExpand` `insertMore` `collapse` `moreHtml` `startFieldDrag` `flipMove` `applyGridOrder` `refreshOpenMores`（`fieldDrag` `fieldHold` 在这里） |
| `render.js` | 124 | 结构指纹、整体重绘、轮询调度 | `structureKey` `rebuildViews` `render` `schedule` `tick` `tickHost` |
| `models.js` | 237 | 预热与模型加载：多选下拉、显存预算、装卸模型 | `warmup` `openPicker` `closePicker` `refreshModels` `renderPicker` `applyPicked` `unloadModel` `postModel` |
| `control.js` | 322 | 启停/重启/批量操作、连带预览、端口配置弹窗、**重启本服务**（等新 PID 接管后整页 reload）；重启中的按钮转圈与去重（`restartingIds`） | `callControl` `restartNode` `isRestarting` `syncRestarting` `paintRestarting` `bulkControl` `restartBoard` `waitBoardBack` `fetchImpact` `impactLines` `summarizeCascade` `openConfig` `submitConfig` |
| `package.js` | 455 | 「打包为应用」弹窗：预览（依赖闭包 / 排除项 / 端口契约 / 体积）、能力卡与模型引擎勾选、建任务、进度轮询、完成提示 | `openPackage` `closePackage` `loadPreview` `renderPreview` `collectModels` `submitPackage` `pollJob` |
| `main.js` | 331 | 事件委托与首屏启动（**必须最后加载**）；MCP 说明浮层在展开态下按实测余量自动改浮到卡片上方/右侧 | 全局 `click / dblclick / pointerdown / pointerover / change / contextmenu / keydown / visibilitychange`、`applyView(savedView)`（含 `?view=` 直达）、`tick()`、`tickHost` 定时器 |
| `logs.js` | 540 | 聚合日志页：三级导航（层 → 服务 → 源）+ **分组页签** / 等级阈值 / 暂停（只停轮询）/ **解析开关（关 = 原始行）** / 结构化行数提示 / 行渲染 | `load` `schedule` `refresh` `setPaused` `activate` `renderEntries` `renderItems` `renderSources` `renderGroups` `syncUrl` `openRules` `openRulesForCurrent` |
| `logrule.js` | 500 | 解析与分类面板：按等级配字符串/正则**兜底**规则 + **分组（页签）规则**（`{field}` 按 JSON 字段 / `{pattern}` 名称模板 `$1`），试算标出每行落到哪个页签、等级是 `JSON` 字段给的还是第几条规则；保存由服务端沙箱把关；挂 `window.LogRule` | `LogRule.open()` `payload()` `render()` `groupsBox()` `addGroup()` `syncRows()` `preview()` `save()` |
| `registry.js` | 1,149 | 服务注册页：搜索/只看待补过滤、类型联动（探活可选项/端口项）、**依赖树挑选**（已选区 + 添加面板：层 → 域 → 服务，可搜索，只列未加入的；下游 = 弱依赖、强依赖分两组）、id 唯一性边输边校验、**停止方式三态**（默认强杀 / 优雅停机脚本 / 禁止从看板停止，选项联动脚本与提示输入）、日志源行动态增删、新增/编辑弹窗、删除（409 带引用清单时二次确认 force） | `applyFilter` `openForm` `closeForm` `collect` `collectLogs` `addLogRow` `syncPortFields` `syncStopFields` `syncKind` `syncIdState` `resetDeps` `renderDepTree` `addDep` `toggleDepPop` `submit` `removeService` `post` |
| `deps.js` | 173 | 依赖清单页的纯前端筛选与排序（不请求接口）：**视角切换**（按依赖 / 按服务，`data-view` 显隐对应 section）、搜索关键词随视角换 placeholder、生态 chips 两个视角都生效（按服务行按 `data-eco` 匹配）、只看共享库仅按依赖视角、**列头三态排序**（升 → 降 → 恢复默认；`data-type="num"` 按数值大小排不是字典序，键优先取行 `data-*`、缺了取单元格文本，排序只重排 DOM 与筛选正交） | `setView` `apply` `#depSearch` `[data-role="ecoFilter"] .chip` `#onlyShared` `th[data-sort]` `/` 聚焦搜索 |

前端最大三个文件是 `registry.js`（1,149）、`detail.js`（599）、`arch.js`（546）；改哪一块按关键词列定位，别整包读。

**后端接口 → 前端模块**

| 接口 | 用它的模块 |
| --- | --- |
| `GET /api/state[?force=1]` | `core.loadState` → `render.tick` |
| `GET /api/host` | `render.tickHost` → `hud.renderHost` |
| `POST /api/warmup/:id` | `models.warmup` |
| `GET /api/models`、`POST /api/models/load`、`POST /api/models/unload` | `models.*` |
| `GET /api/impact/:id`、`POST /api/control/:id/{start,stop,restart}`、`POST /api/control/all/:action` | `control.*` |
| `POST /api/ports/:id` | `control.submitConfig` |
| `GET /api/board`、`POST /api/board/restart` | `control.restartBoard`（轮询用 `waitBoardBack`，pid 变了才 reload） |
| `GET /api/packages/preview`、`POST /api/packages`、`GET /api/packages/jobs/:id` | `package.*` |
| `GET /api/logs[?lines&level&raw=1]`、`GET /api/logs/:id?source&lines&level&group&raw=1` | `logs.load`（`endpoint()` 拼参数；`group` 只在解析开着时带） |
| `GET /api/events[?lines&level]`、`GET /api/events/:id` | `logs.load`（事件流复用同一套加载器） |
| `GET /api/logrules`、`POST /api/logrules`、`POST /api/logrules/preview` | `logrule.loadMeta/save/preview` |
| `GET /api/services`、`POST /api/services`、`PUT /api/services/:id`、`DELETE /api/services/:id[?force=1]` | `registry.*`（页面本身服务端直出，接口只在保存/删除时用，成功后整页 reload） |
| `GET /deps`（服务端直出）、`GET /api/deps` | `deps.js` 只筛 DOM，**不请求接口** |

### 4.3 全局状态（共享作用域，改之前先看清归属）

| 变量 | 声明在 | 谁写 | 谁读 |
| --- | --- | --- | --- |
| `state` | `core.js` | `render.render` | 几乎所有渲染函数 |
| `byId` / `nodeById` | `core.js` | `render.render` / `view.indexNodes` | `detail` `arch` `tree` `expand` |
| `lastHost`（GPU 数据） | `core.js` | `hud.renderHost` | `detail.orderedCells`（显存格） |
| `detailId` | `core.js` | `detail.openDetail/closeDetail` | `tree.focusIdFor`、`arch` |
| `treeFull` / `treeFocusId` | `core.js` | `main.js`（勾选/点节点） | `tree.*` |
| `expandedIds` | `arch.js` | `expand.toggleExpand/collapse` | `arch.applyView`、`tree.rerenderTree` |
| `groupOrder` | `arch.js` | `arch.paintArch`（量上次布局算新顺序） | `arch.orderedGroups`（渲染时取顺序） |
| `pinnedParent` | `arch.js` | `detail.computePin/closeDetail` | `arch.orderedGroups/spineClass` |
| `fieldOrders` | `detail.js` | `expand.applyGridOrder` | `detail.orderFor` |
| `fieldDrag` / `fieldHold` | `expand.js` | `main.pointerdown`、`expand.startFieldDrag` | `detail.renderDetail`（拖动期间不重绘） |
| `picked` / `modelsCache` | `models.js` | `models.*`、`main.change` | `models.renderPicker` |
| `netAdjacency` / `netCache` | `net.js` | `net.netModel` / `net.netHtml` | `net.netLayout`（重心迭代）、`net.netHighlight`（悬停高亮） |
| `lastStructure` | `render.js` | `render.render` | `render.render`（决定是否重建 DOM） |
| `cfgService` | `core.js` | `control.openConfig/closeConfig` | `control.submitConfig` |
| `restartingIds` | `control.js` | `control.restartNode`（add/delete） | `control.isRestarting/syncRestarting`、`detail.renderDetail`（按钮转圈）、`arch/tree/net` 卡片 class |

> 这些 `let/const` 是**脚本级全局词法绑定**：别的文件在函数里引用没问题，
> 但**不要在文件顶层写代码**去读另一个文件里的全局量（脚本加载顺序会造成 TDZ 报错），
> 顶层只放声明，可执行代码一律放 `main.js`。

### 4.4 DOM 钩子

| 选择器 | 含义 | 代码 |
| --- | --- | --- |
| `[data-service]` | 卡片节点（点它开详情） | `main` → `detail.openDetail` |
| `[data-quick]` | 卡片快捷开关（`<span>`，不能是 `<button>`） | `main` → `control.callControl` |
| `[data-more]` | 已展开的简略块（点选中卡片再次点击触发 `toggleExpand`） | `expand.*` |
| `[data-view]` / `[data-view-pick]` | 视图容器 / 视图切换按钮 | `view.applyView` |
| `[data-role="arch"/"org"/"net"/"treeBar"/"treeFocus"/"treeFull"]` | 编排区专用容器（`org` 缩进树 / `net` 全景依赖网络，二选一显示） | `arch.*`、`tree.rerenderTree`、`net.*` |
| `.net-node`（`[data-role="net"]` 内） | 全景网络图里的卡片：**悬停**只留它和直接上下游（其余压暗），单击开详情 | `net.js` 的 `pointerover`/`pointerout` → `netHighlight`；点击走 `main.js` 的 `[data-service]` |
| `[data-domain]`（`.arch-group--domain`） | 单击：高亮归属的登记者 owner 与这片登记辖区（**不挪位**，再点取消，不开抽屉）；双击：展开成华容道布局（选中居中最大化、左右邻压成竖排条），通道同时亮起来，再双击收起 | `main.js` 的 click（延迟 240ms）与 dblclick 委托 → `arch.rerenderArch` / `arch.toggleDomainFocus` |
| `[data-group-id]` | 层的组标识（辖区=`bridge:<owner>`，域簇=`domain:<name>`），跨重绘保持同一个 key，动态排序才不会串行 | `arch.groupKey` 写，`arch.computeGroupOrder` 按它量宽度 |
| `[data-role="detailBody"]` / `#detail` | 详情抽屉 | `detail.*` |
| `[data-hw]` `[data-bar]` `[data-env]` `[data-role="runlist"]` | 右侧硬件栏（`.layout` 第二列） | `hud.*` |
| `#modelPicker` `[data-pick]` `[data-role="pickerApply"]` | 加载模型下拉 | `models.*` |
| `#configModal` `#cfgForm` | 端口配置弹窗 | `control.*` |
| `[data-role="pinbar"]`（`.pinbar`） | 置顶的版本更新告警：只在 `state.board.stale` 且本 PID 没被关过时显示 | `view.applyPinbar` |
| `[data-board-restart]` / `[data-pinbar-close]` | 置顶告警上的「重启」/「×」 | `main` → `control.restartBoard`（轮询 `GET /api/board`）/ `view.dismissPinbar` |
| `#ctxmenu` `#stage` | 编排区右键菜单 | `view.openCtx` |
| `.nav-item`（`views/partials/nav.ejs`） | 左侧导航，`is-active` 由路由传的 `active` 决定 | 纯服务端渲染 |
| `[data-role="categories"]` 的 `.tab[data-category]`（logs.ejs） | 日志页**一级分类**（`all` = 所有日志，全部源按时间归并）；分类按**层**生成（`layerLabels` 顺序），`logsNav` / `logNav` 仅兼容保留 | `pages.logCategories()` / `logs.js` |
| `[data-role="items"]` 的 `.tab[data-item]` | 日志页**二级条目**（该分类下的服务/模型）；`all` 分类不显示，条目少于 2 个也整行隐藏；**右键**打开等级解析面板 | `logs.js` / `logrule.js` |
| `[data-role="sources"]` 的 `.src-chip` | **第三级「源」**：一个服务挂多个日志文件时才出现；右键只配这一条 | `logs.js` |
| `[data-role="sub"]` / `[data-role="meta"]` / `[data-role="path"]` | 副标题（当前分类/条目的说明）、状态时间戳、源文件路径 | `logs.js` |
| `#logLevel`（logs.ejs 顶栏） | 等级**阈值**下拉（warn = warn 及以上），不是选服务 | `logs.js` |
| `#pauseBtn` `#reloadBtn` `#lineCount` | 暂停/继续轮询、立即刷新、行数 | `logs.js` |
| `.logrule-mask` 里的 `[data-act]` `[data-field]` | 等级解析面板（字符串/正则、试算、保存） | `logrule.js` |
| `#depSearch`、`[data-role="ecoFilter"] .chip[data-eco]`、`#onlyShared` | 依赖清单页筛选（纯 DOM 显隐，不请求接口） | `deps.js` |
| `#regSearch` `#onlyGap` `[data-role="count"]` / `tr[data-gap]` | 服务注册页：关键词与"只看待补"过滤（同样纯 DOM 显隐） | `registry.applyFilter` |
| `#regModal` `#regForm` `[data-field]` `[data-role="portMode"]` | 服务注册的新增/编辑弹窗；`portMode` 切换只显示当前模式的端口输入 | `registry.openForm/syncPortFields` |
| `[data-role="logMode/logLabel/logPath/logService/logRemove"]` | 弹窗里的日志源行：自有路径 ↔ 引用服务切换、增删行 | `registry.addLogRow/collectLogs` |
| `[data-role="depPicker"][data-name]` 里的 `depAdd/depPop/depSearch/depTree/depItem/depList` `[data-dep-remove]` | 依赖挑选：已选 chip 区 + 可折叠的「层 → 域 → 服务」树；面板只列没加进来的服务，Esc 先收面板再关弹窗；提交仍然只有 id 字符串数组 | `registry.resetDeps/renderDepTree/addDep/toggleDepPop` |
| `[data-role="idHint"]` + `input.is-ok/.is-bad` | id 唯一性边输边校验（格式用后端下发的 `options.idPattern`，占用比对现有服务 id） | `registry.syncIdState` |
| `[data-act="edit"]` / `[data-act="delete"]` `[data-id]` | 表格行操作：编辑回填、删除（被引用时 `confirm` 后带 `?force=1` 重试） | `registry.openForm/removeService` |
| `.reg-open` / `.reg-port--link` | 服务注册页的「↗ 打开」：**服务端**按 `openUrl` 决定渲不渲染（服务定义了 `webPath` 才有，路径拼 `host:port`，也接受完整 URL），`target=_blank rel=noopener` | 纯服务端渲染，无 JS |
| `.quick-open` / `[data-open]` | 主页面卡片上的「↗ 打开」（与启停开关并排，`span+role=link`，因为父级是 `<button>`）：点在 `main.js` 里 `window.open(url, '_blank')`；详情抽屉里是 `<a class="btn">打开页面 ↗` | `arch.js` 的 `quickHtml()` / `views/partials/quick.ejs` |
| `.mcp` / `[data-mcp]` + `.mcp-ring` / `.mcp-tip` | 卡片右侧的 **MCP 角标**（🔧）与悬停动效：鼠标一进节点扳手隐去（右缘「就地展开」竖条不再和它重叠），蓝色胶囊从右往左展开把文本圈住、圈内底色与卡片其余部分不同并轻微膨胀收缩；停留约 0.45s 才浮出 `.mcp-tip`（传输 / 接入 / 工具清单 / 怎么用 / 前置），掠过不弹。纯 CSS、不占布局、不发请求；`title`/`aria-label` 兜住触屏与键盘。点角标等同点卡片（进详情看接入信息），键盘 `Enter/Space` 走 `main.js` 的 `[data-mcp]` 分支 | `arch.js` 的 `mcpHtml()` / `mcpFxHtml()` / `views/partials/mcp.ejs` / `views/partials/mcp-fx.ejs` / `mcp.css` |

### 4.5 样式索引（`public/css/`）

顺序即层叠顺序（后面的可以覆盖前面的），顺序只由 `views/partials/styles.ejs` 固定，文件名不带序号。
`/uikit/theme.css` 在所有本地样式之前加载。

| 文件 | 负责什么 | 主要类名 |
| --- | --- | --- |
| `base.css` | 变量、重置、`.layout` 骨架（宽度不封顶，编排区吃满剩余宽度）、顶栏、品牌区、编排区头部（左状态说明 / 右勾选框+视图切换） | `:root`（`--bg/--panel/--accent/--ok/--warn/--err`）、`.topbar` `.brand` `.layout` `.stage-head` `.stage-tools` `.legend` |
| `arch.css` | 视图切换 + 分层图（层数由 `layerLabels` 决定，整体合成一张卡：票根/票面，层间只留 1px 分隔线；配色只有 4 套 `--tone`，按层序循环）+ 辖区聚焦布局（辖区宽度跟内容走、下限一张卡宽，行尾留白） | `.view-switch` `.tab` `.legend` `.arch` `.arch-layer` `.arch-label` `.arch-body` `.arch-group` `.arch-group--domain` `.arch-card` `.arch-items` `.arch-body--focus` `.arch-group--collapsed/-expanded/-squeezed` |
| `tree.css` | 右键菜单 + 依赖树与层级横梁 | `.ctxmenu` `.tree-bar` `.org` `.org-root` `.org-node` `.svc` `.org-children` |
| `status.css` | 状态点配色、服务告警条、置顶的版本更新告警（`.pinbar`）、右侧硬件栏（`.layout` 第二列，窄屏横排；`--pin-h` 让位置顶告警） | `.dot` `.status-*` `.warnings` `.warn` `.pinbar` `.pinbar-text` `.pinbar-close` `.warn-btn` `.hud` `.hud-block` `.bar` `.run-list` |
| `detail.css` | 右侧详情抽屉、信息块网格、长按拖动进度 | `.detail` `.detail-body` `.detail-head` `.detail-grid` `.dcell` `.is-holding` `.is-brief` |
| `controls.css` | 按钮（含「重启中…」的小转圈 `@keyframes spin`）、批量操作按钮组、弹窗、Toast | `.btn` `.btn .spinner` `.btn-group` `.modal` `.cfg-field` `.toast` |
| `logs.css` | 日志页（整页 flex 填满视口，宽度不封顶，只有日志区自己滚） | `.logs-page` `.logs-wrap` `.log-toolbar` `.tabs` `.tabs--sub` `.src-strip` `.src-chip` `.log-notice` `.log-pause` `.log-view` `.log-row` `.log-tag` `.log-lv` `.log-time` `.lvl-*` |
| `card.css` | 窄屏适配、卡片副标题、快捷开关、就地展开态样式 | `@media (max-width:1100px)` `.arch-card-text` `.svc-text` `.quick` |
| `spine.css` | 辖区通道（节点向下张开的弧边梯形，SVG）、展开条（`.more-grid`，展开后与卡片合并成一张） | `.arch-group--domain` `.domain-funnel` `.domain-funnel-fill/-line` `.arch-group--expanded` `.arch-group--linked` `.card-more` `.more-grid` |
| `picker.css` | 详情底部操作条、加载模型多选下拉 | `.detail-actions` `.actions-main` `.actions-own` `.picker` `.picker-row` `.picker-foot` |
| `nav.css` | 左侧导航（固定 188px，窄屏收 56px 只留图标） | `.sidenav` `.nav-group` `.nav-item` `.is-active` `body.has-nav` |
| `deps.css` | 依赖清单页：统计卡、**两行工具条**（行1 搜索+视角切换+只看共享库，行2 生态 chips）、库表（**table-layout: fixed + 统一列宽**，各生态组的列对齐在同一竖线；**列头排序指示** `.th-dir` ▲/▼/↕）、未登记清单 | `.deps-summary` `.dep-stat` `.deps-toolbar` `.deps-toolbar-row` `.chip` `.dep-table` `.th-dir` `.badge-hot` `.scope-*` |
| `logrule.css` | 日志等级解析面板（遮罩弹窗、每个等级一行、试算结果） | `.logrule-mask` `.logrule` `.logrule-row` `.logrule-lv` `.logrule-fields` `.logrule-preview` `.logrule-hit` |
| `registry.css` | 服务注册页：统计卡、筛选条、服务表（**服务名钉左 / 操作钉右**，中间列横向滚动；`border-collapse` 必须是 `separate`，否则粘性列边框不跟着走）、配置问题、新增/编辑弹窗、**依赖挑选树**（已选区 chip + 层/域两级 `details` 折叠 + 搜索） | `.registry-page` `.reg-summary` `.reg-stat` `.reg-toolbar` `.reg-table` `.col-svc` `.col-act` `.reg-port` `.reg-log` `.reg-miss` `.reg-modal` `.reg-form` `.reg-log-row` `.reg-field-note` `.reg-pick-head` `.reg-dep-chip` `.reg-dep-pop` `.reg-tree-layer` `.reg-tree-domain` `.reg-tree-item` |
| `net.css` | **依赖网络（全景）** 与分层图上选中节点的上下游连线：卡片宽高由 JS 决定（改这里要同步 `net.js` 的 `NET_W/NET_H`）；`.arch` 的 `isolation: isolate` 是连线能看见的前提 | `.net` `.net-canvas` `.net-edges` `.net-edge` `.net-node` `.net-node--hub` `.net-in` `.arch-links`（`--base` 喇叭口/`--top` 同排线）`.arch-link-line/-fill` `.arch-link--up/-down` `.arch-card--linked` |
| `mcp.css` | 卡片 **MCP 角标动效**（扳手 → 悬停隐去 + `.mcp-ring` 向左展开圈住文本并呼吸 + 停留后 `.mcp-tip` 列出说明，纯 CSS、带 reduced-motion / 触屏兜底）与详情抽屉的「🔧 具备 MCP」标签 + 接入块（命令用等宽字体、工具名做成 chip） | `.mcp` `.mcp-icon` `.mcp-ring` `@keyframes mcp-breathe` `.mcp-tip*` `.tag-mcp` `.detail-mcp` `.mcp-head` `.mcp-mode` `.mcp-grid` `.mcell` `.mcp-tool` |
| `tasks.css` | 详情抽屉的 **计划任务卡片**：任务名与任务标识、状态徽标（就绪/运行中/已禁用/未注册/检查中）、上次结果与下次运行；左侧色条按 tone（ok/warn/unknown）区分 | `.detail-tasks` `.tasks-head` `.tasks-count` `.task-list` `.task-item` `.task-row` `.task-title` `.task-label` `.task-id` `.task-state` `.task-meta` `.task-hint` |
| `uptime.css` | 首页顶栏的 **24h 可用率色条**（每小时一格；绿=正常 / 黄=有掉线 / 红=大面积故障 / 灰=无样本），数据来自 `metrics.summary(24)` | `.uptime` `.uptime-cell` `.uptime-legend` |
| `history.css` | 服务卡 **变更历史弹窗**（`/registry` 页「历史」按钮）：版本列表、全文查看、回滚确认 | `.history-mask` `.history` `.history-row` `.history-ver` `.history-restore` |
| `package.css` | **「打包为应用」弹窗**：宽版面板、依赖闭包清单、排除项、能力卡勾选、进度条 | `.package` `.pack-panel` `.pack-section` `.pack-dep` `.pack-progress` |
| `scrollbar.css` | 全局滚动条主题（薄槽、无箭头、悬浮胶囊；hover 提亮、按住变 accent 蓝） | `::-webkit-scrollbar` `::-webkit-scrollbar-thumb` |
| `uikit-align.css` | 看板设计令牌 → UIKit 令牌映射（`--ui-*`），组件沿用看板暗色体系 | `:root`（`--ui-*`） |
| `uikit-fallback.css` | UIKit 未就绪时的兜底：`ui-modal` / `ui-drawer` 隐藏，其余未升级标签按原生外观显示 | `ui-modal` `ui-drawer` `ui-switch` |

---

## 5. 改哪里（对照表）

「现象 / 想改的东西 → 落到哪个文件」。

| 需求 | 改这个文件 |
| --- | --- |
| 状态显示不对 | `src/collect/probe.js` 的 `deriveStatus()` |
| 状态文案/颜色不对 | 文案 `data/dictionary.json`（`kinds.<kind>.text` / `statuses.<status>.tone`）+ 颜色 `public/css/status.css` 的 `.status-*` |
| 注册表单里探活方式不对/不全 | `data/dictionary.json`：`probes`（词表：label/hint/要不要端口）+ `kinds.<kind>.probes`（这个类型允许哪几种，有序，第一个是默认） |
| 配置改了没生效 | `GET /api/catalog` 看 `issues`（未知字段、依赖悬空都在这儿报，页面上最多显示 6 条） |
| 启动失败 / 一直「启动中」 | `src/control/control.js` 的 `doStart()`（就绪轮询在那里） |
| 停止不干净 | `src/control/control.js` 的 `doStop()`、`killTree()` |
| 端口显示错 | `src/services/model/contract.js` 的 `resolvePort()` |
| 加一个被平台纳管的服务 | `/registry` 页「＋ 新增服务」，或直接新建 `data/services/<id>.json`（文件名 = id，字段见 §3.1），不用重启 |
| 服务注册页（列、表单、增删改、↗ 打开） | `views/registry.ejs` + `public/js/registry.js` + `registry.css`；校验与写盘在 `src/services/servicedefs.js`（写后 error 级问题会回滚） |
| 编排图（分层架构图 / 依赖树） | `src/observe/present.js` 的 `buildTree()`/`buildArch()`（同一次 `buildState()` 里从 `graph.topology()` 投影，`state.tree` → `state.arch`，**只有一份数据**）+ `views/index.ejs` 两个 `[data-view]` 容器 + `public/js/view.js` 的 `applyView()`（选择存 `localStorage['board.view']`，也可用 `?view=arch|tree` 直达） |
| 分层图布局（层、组、票根） | `views/index.ejs` 的 `.arch` 段 + `public/js/arch.js` + `arch.css` |
| 依赖树剪枝 / 焦点 | `public/js/tree.js` + `tree.css`；树和分层图共用同一棵树（`showPlanned` 关时是 `state.treeVisible`，开时是 `state.tree`），`shared`（WSL 被 6 个模型共享）只画首次出现、`hidden` 子节点顶上来的同时 `depth` 要重算。焦点节点的下游由 `downstreamBranch()` **穿透到底**（选中一张高层卡片 = 想看它靠什么撑着） |
| **依赖穿透 + 一键启动** | 闭包在 `src/services/graph.js` 的 `downstreamClosure()`（拓扑唯一出口），启动计划也在 `src/services/graph.js` 的 `startPlan()`；`state.js` 把它们塞进每个节点的 `deps` / `startChain`，前端 `detail.depChainHtml()` 直接读，别在前端再遍历一遍图 |
| **全景 → 依赖网络**（谁复用谁） | `public/js/net.js` + `net.css`；勾「展示全景」时 `tree.rerenderTree` 收起 `.org` 改填 `.net`。布点行 = 层、列 = 上下游重心，一行几张按容器宽度折行（**不横向滚**）；被复用的次数直接写在卡上（`.net-in`），悬停只留直接上下游。数据来自 `state.graph.edges`（只取 `depends`） |
| 把缩进树当全景用（旧行为） | 已取消：全景不再摊开缩进树。要改回来看 `tree.rerenderTree` 的 `treeFull` 分支 |
| **接口登记辖区**高亮 / 喇叭口（只框登记卡，常态淡、展开亮）/ 双击聚焦；登记卡 ↔ owner 不再叠蓝/青依赖曲线 | `detail.computePin` + `arch.spineClass/syncFunnels/toggleDomainFocus` + `arch.syncArchLinks` 的 `coveredByFunnel()` + `spine.css` + `arch.css` 的 `.arch-body--focus` |
| 分层图上选中节点的依赖连线 | `arch.syncArchLinks`（由 `syncFunnels` 收尾调用）+ `net.css` 的 `.arch-links/.arch-link-line`；默认不画依赖，点 `detailId` 这张卡才画，关掉抽屉就清空。**下游按 `deps` 闭包穿透到底**（后端 `graph.downstreamClosure()` 算好，`needs` 是声明不是边、不画线），上游仍只画直接上游；**弱依赖（dependsOn）蓝线，强依赖（`startChain` = requires 闭包）橙虚线**，与详情抽屉的「强依赖」同源。登记卡与它的 `owner` 之间那条自动补的 `dependsOn` 只留给依赖树，分层图由 `coveredByFunnel()` 跳过（也不会因此画成孤点虚线框）；运行环境卡（`node`）不进业务 `dependsOn`（见 `runtime-as-dependency` 告警）。**同一水平面 = 一条依赖线**——判据是**物理上纵向有交集**（不按"重叠过半"判：卡片高度、组高度不同时并排的两张卡只重叠十几像素，按比例判会画成一根竖着的天线）；上下相邻要求净空 ≤110px，跨多层的画出来是横穿整张图的长线，只给卡片描边（提示在 `arch-card--linked`）。同排那条线走 `core.js` 的 `siblingLink()`，且画在浮层 `.arch-links--top` 上——垫在卡片下面会被一行里途经的卡片整段盖住，看着像线断了 |
| 依赖线的几何（怕打圈） | `public/js/core.js` 的 `siblingLink()`：空隙 ≤36px 画直线，要拱起来时控制点只落在两卡之间。网络图（`net.netEdgePath`）与分层图的同排线都只能走它。分层图的上下依赖线走**单点锚位 + 竖切 S 曲线**：下游统一从选中卡底边中点出、上游统一落到顶边中点；多依赖时不会因为一排出点形成刷子状扇形，曲线也不会像旧公式那样先向外甩再拐回来 |
| 卡片详情抽屉内容与顺序 | `public/js/detail.js`（`orderedCells` 决定有哪些格、`FIELD_KEYS` 决定顺序白名单）+ `detail.css` |
| 卡片「简略信息」（▸ 展开的前两项） | `expand.moreHtml` + `detail.orderFor` + `expand.applyGridOrder`（顺序存 `localStorage['board.detail.fields']`） |
| 卡片副标题、快捷开关行为 | `card.css` + `views/partials/quick.ejs` + `main.js` 的 `[data-quick]` 分支 |
| **具备 MCP 的角标 / 接入信息** | 登记在 `data/assets/mcp.json`（按服务 id 索引），由 `src/assets/config.js` 读入并在 `contract.js` 归一化；`src/services/mcp.js` 负责 `brief`/`title`、`endpoint`。卡片角标 `arch.mcpHtml()` + `views/partials/mcp.ejs` + `mcp.css`，详情块 `detail.mcpBlockHtml()`。`/api/state` 的 `services[].mcp` 与树/分层图节点同源；注册页只读展示，编辑去研发资产登记页 |
| 硬件面板（CPU/内存/显存） | `src/host.js` + `GET /api/host` + `hud.js` |
| 加载模型下拉 | `public/js/models.js` + `picker.css` |
| 启停/重启/批量/端口弹窗 | `public/js/control.js` + `controls.css` |
| 轮询频率 | `core.js` 的 `REFRESH_MS/HOST_REFRESH_MS`（服务端还有 4s 状态缓存） |
| 聚合日志页（标签/等级阈值/暂停/行样式） | `views/logs.ejs` + `public/js/logs.js` + `logs.css`；等级怎么判在 `src/logs/loglevel.js` |
| 日志等级解析面板 | `public/js/logrule.js` + `logrule.css`；规则落 `data/logrules.json`（后端 `src/logs/logrules.js` + 沙箱 `src/logs/regexprobe.js`） |
| 依赖清单页（分组、列、筛选） | `views/deps.ejs` + `public/js/deps.js` + `deps.css`；聚合逻辑在 `src/audit/deps.js` |
| 左侧导航（加菜单/改高亮） | `views/partials/nav.ejs` + `nav.css`；路由 `render` 时传 `active` |

---

## 6. 陷阱与约定

### 6.1 后端 / 运维

1. **`probe` 超时不要设 2s**。网关 `/health` 要向下游 worker 探活，本机装有 UU 加速器/Wintun 隧道时，未监听端口的 connect 要约 2s 才 refused，2s 阈值会把已就绪的服务判成失败。就绪轮询用 `READY_PROBE_TIMEOUT`（5s）。
2. **spawn 不能加 `detached: true`**。Windows 下会变成 DETACHED_PROCESS，没有控制台，`powershell.exe` 立刻静默退出。当前非 detached 的子进程在平台退出后仍存活，这是预期行为。
   **但重启平台时不要用 `taskkill /T /F`**——`/T` 会连带杀掉它拉起的 Web / 网关，正确做法是 `taskkill /F /PID <平台PID>`（不带 `/T`），或在任务管理器里只结束 node 进程。
3. **停进程必须 `taskkill /T /F`**。venv 的 `python.exe` 是启动器，会派生真实解释器，只杀父进程会留端口。
4. **改 `server.js` 或 `src/*.js` 后要重启平台**（Node 无热重载）；改 `data/services/*.json` 不用重启。
5. **`logs/` 只放平台自己的日志**（`board.out.log` / `board.err.log` / `actions.log` / `audit.log` / `bus.log` / `events.log`）。被监控服务的
   日志归各自工程（`{{PROJECTS_ROOT}}\ModelGateWay\logs\*`、`{{PROJECTS_ROOT}}\FinanceBook\logs\financebook.log`），
   平台只在 `data/services/<id>.json` 的 `logs` 里**登记路径**，查看时读尾巴聚合
   （`/logs` 的分类/条目导航、`GET /api/logs`（全部源归并）/ `GET /api/logs/:id?source=N`）。
   所以 `doStart()` 用 `stdio: ['ignore','ignore','ignore']`，**不把** `<id>.<时间戳>.out.log`
   写回 `logs/`；启动失败要看的 `tail` 由 `failureTail()` 现读该服务登记的日志源拼出来。
   不要把这三项改成 `inherit`（会灌进平台 console / `board.*.log`）或 `pipe`（平台退出时子进程 stdout 断掉，EPIPE 会打坏正在跑的服务）。
   `data/run/<id>.json` 同理是"平台启动过谁"的状态记录（pid/port/startedAt/logSources），用于 `startedByBoard`。
6. **{{PORT}} 端口是 vLLM 的**。WSL 里的 vLLM（`qwen3-8b-awq`）由 `wslrelay` 映射到 Windows 的
   `127.0.0.1:{{PORT}}`，别把任何业务卡端口配到 {{PORT}}；误配时平台会把 vLLM 当 web 探活得到
   `404 → status=unknown`（不是故障，是被占）。原票据台账已并入 FinanceBook（票据账本），独立 `APP_PORT` {{PORT}} 不再登记。
7. **WSL 没运行时不要调 `wsl.exe`**。任何 wsl 命令都会触发一次 cold boot，把用户没打算启动的
   虚拟机和模型一起拉起来。`src/collect/wsl.js` 先看 `vmmem*` 进程，只有 VM 已在运行时才进 guest 采样。
8. **vmmem 不主动归还内存**。VM 里空着也可能占十几 GB（实测 11.6GB vs guest 0.6GB），
   直接决定还能不能起下一个模型。差额超过 4GB 平台会告警；「重启运行环境」= `wsl --shutdown`，
   刻意**不代拉模型**——模型只能经网关的显存预算校验启动。
9. **卡片快捷开关必须是 `<span>`**。卡片本身是 `<button>`，嵌套 `<button>` 非法，浏览器会把
   DOM 拆散。`.quick` 默认 `opacity:0`，hover 才出现；点击处理要排在 `[data-service]` 之前。
   MCP 角标（`.mcp`）同理是 `<span>`，且**不能绝对定位**：卡片右下角是"就地展开"竖条的地盘，
   它靠 `align-self: flex-end` 贴底。
10. **轮询路径里禁止出现 `powershell`**。`execFile('powershell', ...)` 每次都是冷启动一个宿主进程，
    实测 700~900ms/次；换成原生命令后同一批数据只要：`netstat -ano -p TCP` ~23ms、
    `tasklist /FO CSV /NH` ~255ms（冷）/ ~60ms（热）。端口与进程信息统一走 `src/winproc.js`。
    仅两处例外：`src/control/control.js` 启动服务时用 `spawn('powershell', ...)` 执行目标工程的
    `.ps1` 启动脚本（那是真启动，不是采样）；`src/collect/wsl.js` 的 guest 侧仍走 `wsl.exe`。
11. **缓存一律 stale-while-revalidate，`force` 才同步等**。`winproc`（端口 3s / 进程 15s）、
    `host` 的 GPU（5s）、`server` 的 state（4s）都是"过期先给旧值 + 后台刷新"，
    所以 `GET /api/state`、`GET /api/host` 稳态是 **1~7ms**，不被 `tasklist`(255ms)、
    `nvidia-smi`(50ms) 拖住。平台 `listen` 之前会先预热一轮 state + host，首屏也不用现拉。
    新加的外部采样请照这个模式写：`src/winproc.js` 的 `read()/refresh()` 就是模板。
12. **"必须准"的路径只查一个端口，别拉全量表**。启停/改端口用
    `processes.portOwner(port)`：`netstat` 强制刷新（~23ms，保证"谁占着"是最新的）+
    该 PID 的进程信息（优先复用 15s 内的全量快照，没有再 `tasklist /FI "PID eq N"` ~64ms）。
    实测 ~25ms。**注意口径**：
    端口占用状态来自 `force` 的 netstat（准），进程名/内存允许最多 15s 陈旧（展示用）。
    只有 `GET /api/ports?force=1`（纯调试接口）走全量刷新，那一段是 ~220ms。
13. **路由注册顺序敏感**：`/api/control/all/:action` 必须排在 `/api/control/:id/{start,stop,restart}`
    **之前**，否则 `all` 会被当成 `:id` 抢先匹配，一键开关直接 404「未知服务」。
    同理新增 `/api/x/special` 这类常量段路由时，放在 `/api/x/:id` 之前。
14. **日志等级解析规则是"用户输入 + 要跑在每行上"，必须两道关**：
    静态（`loglevel.vetPattern()`：长度、反向引用、先行/后行断言、原子组、`量词套量词`、能否编译）
    + 动态（`regexprobe.check()` 用**子进程**跑恶意样例，1.5s 硬超时）。**绝不能在主进程里
    直接 `re.test()` 一个没验过的 pattern**——灾难性回溯卡住的是平台自己的事件循环，
    `/api/state` 会跟着全超时，看板整个假死。运行时还有第三道：单行超 15ms 就把这条规则
    进程内停用（`disabledRules()`，`/api/logrules` 能看到，重启恢复）。
    字符串模式不用正则：只切 `line.slice(start, start+len)` 再 `includes()`，扫描范围由
    用户给的"起始/长度"钉死，长度上限 = 匹配窗口（≤400），不是子串长度上限。
    规则只允许写给 data/services/*.json 里登记过的日志路径，否则 `/api/logrules` 直接 400。
15. **日志等级筛选是"阈值"不是"等于"**：`level=warn` = warn/error/fatal。
    过滤在**服务端 tail 之后、切最后 N 行之前**做，并且每源先多读 8 倍（`OVERSAMPLE`）——
    否则 warn 太稀疏，只读尾部 200 行会筛出 0 条，看起来像"没有告警"。
    没有等级的行一律 INFO，不许丢行：`detect()` 永远返回 5 档之一。
16. **行首的时间与等级只显示一次**：`loglevel.parseLine()` 返回 `{time, level, message}`，
    页面渲染 `message`（时间独立一列、等级独立徽标），`text` 保留原始行给脚本/复制/`title`。
    摘的只是**检测到的那两段**（`autoHit()`/`matchRule()` 会带回 span），且只在行首
    `HEAD_LIMIT`(60) 字符内动手，正文里再出现 `error`、`2026-01-01` 都不受影响。
    时间列固定 `yyyy-MM-dd HH:mm:ss,SSS` 全量显示 + 定宽 172px：按"今天只显示时分秒"
    省地方会让跨天聚合的同一列混排两种长度，既看不出哪天也丢毫秒，正文起点还左右跳。
    - **结构化（JSON）日志优先读字段**（`src/logs/jsonlog.js`），规则和内置识别都只是兜底：
      `level/severity/levelname/lvl/log.level`、`time/timestamp/ts/@timestamp`、
      `message/msg/event/body` 直接取；数值等级按三套标度还原（pino/bunyan 10~60、
      syslog 0~7、OTel 1~24，OTel 靠 `severityNumber` 字段名区分）。兜底是**逐项**的，
      不是整体开关——`{"msg":"…"}` 缺 level 不该整行退回正则。
    - 因此**      自定义规则对 JSON 行只在字段认不出等级时才生效**，这是刻意的：
      `{"level":"warn","msg":"error happened"}` 不该因为正文里有 error 字样被判成 error。
      同理，配了 `mode=custom` 也别指望它覆盖结构化字段，先看 `/api/logrules/preview`
      的 `from`（`json` / `rule` / `auto`）确认等级是谁给的。
    - 分组页签可以写 `{"name":"模型 $1","field":"model"}`（按 JSON 字段，字段顺序变了也不失效），
      也可以写 `{"name":"模型 $1","pattern":"模型\\s+(\\w+)"}`（纯文本兜底）；按顺序取第一条命中，
      所以**字段规则要排在正则前面**，混着配时正则只对纯文本行生效。
17. **WSL guest 里的日志只在 VM 已运行时才读**。ServiceBoard 不登记 VM 内 vLLM 的三条
    `\\wsl.localhost\Ubuntu\root\*.log`（`vllm.log` / `vllm-4b.log` / `vllm-0.6b.log` 仍是 systemd 的
    `StandardOutput=append:/root/<单元名>.log`，要看去网关侧）；ASR 与两个 BGE 的 Windows 侧
    `worker-<id>-<端口>.log` 由网关在**运行期登记卡**里带 `logs` 字段，`catalog.expandLogRefs()` 照常聚合成日志源。
    Windows 访问这个 UNC **会把发行版拉起来**，而日志页每 2s 轮询一次——不设防等于把一台
    "用完自动关机"的虚拟机永久钉住。`logs.tail()` 先用 `wsl.vmRunning()`（只看 vmmem 进程，
    不碰 `wsl.exe`）判一次，VM 没跑就直接返回"WSL 未运行"，连 stat 都不做。
    vLLM / uvicorn 的时间戳只有 `MM-DD HH:MM:SS`（`INFO 10-29 22:10:16`），
    `timeAt()` 拿文件 mtime 反推年份（比参照晚 7 天以上就退一年，跨年读旧文件才对得上）；
    别把它当成"没有时间"退回用 mtime，那样整个文件会显示成同一秒。
18. **配置是"一个服务一个文件"，名字只登记一次**：`data/services/<id>.json`，**文件名 = `id`**，
    写不一致会报 `file-id-mismatch`。想加服务就加文件，不要往
    一个大 `services.json` 里塞。
    - 日志源跨服务复用时写 `{ "service": "qwen3-8b-awq" }`，标签和路径都从那边取——
      网关的 6 个子分类就是这么来的。**别把 `{"label":"WSL · 8B","path":"…"}` 再抄一份**，
      抄了就会出现"卡改名了、日志标签还叫 8B"。
    - 聚合视图按路径去重且**优先留归属服务**（`owner`）：否则 Qwen3-4B 的日志会被标成「模型网关·…」。
    - 由此可保证"日志里出现的服务，健康图上一定有卡片"：日志只能挂在服务上，悬空引用会报
      `log-ref-missing`。

### 6.2 前端

19. **不要引入构建或第三方库**（项目只有 `express`、`ejs` 两个依赖）。
20. **不要改成 ES module**：主页面那 13 个经典脚本靠共享全局作用域，改成 `import/export` 会把它们全部牵动
    （`logs.js` / `logrule.js` / `registry.js` / `deps.js` 是各自 IIFE，本来就不共享；`uikit-bridge.js` 已是 module）。
21. **不要在文件顶层读别的文件的全局量**：脚本按 `<script>` 顺序执行，顶层读后加载文件里的
    `let/const` 会 TDZ 报错。顶层只放声明，可执行代码一律放 `main.js`。
22. **新增 JS/CSS 文件必须登记**：样式进 `views/partials/styles.ejs`；主页面脚本进 `scripts.ejs`，
    页面专属脚本在各自模板末尾引（见 §1.1 规矩 3）。漏登记不会报错，只是静默不生效。
23. **卡片里的可点元素必须是 `<span role="button" tabindex="0">`**，键盘激活（Enter/Space）在
    `main.js` 的 `keydown` 里处理。
24. **`main.js` 的 `click` 委托顺序敏感**：`#modelPicker` 收起 → `[data-view-pick]` → `[data-quick]` →
    … → `[data-service]`。新分支要插在 `[data-service]` 之前，否则会被当成"打开详情"。注意 `[data-service]`
    分支里已选中（`detailId` 即该卡）的卡片再点会 `toggleExpand`，而不是重开详情。
25. **详情抽屉重绘会被 `fieldDrag/fieldHold` 挡住**——拖动排序期间别绕过这个判断，否则 DOM 被换掉后拖动落空。
26. **样式按用途分文件、在 `styles.ejs` 里登记，别在别的文件里抄一份覆盖**；要改哪块就改对应的 `<用途>.css`。
27. **同名不同层**：`public/js/control.js`（前端点击→请求）与 `src/control/control.js`（后端真去 spawn/taskkill）
    是两个东西，别改错边；同理 `public/js/models.js` 对应后端 `src/clients/gatewaymodels.js`（轮询网关）+ `src/control/actions.js`（模型装卸），运行期模型卡片由 `src/services/livecards.js` 登记。
28. **改前端不用重启平台**（静态资源 `maxAge: 0` + `?v=assetV`），刷新即生效；
   但改了 `src/*.js` 必须重启（见第 4 条）；`views/*.ejs` 报错看平台控制台的 EJS 异常
   （include 路径相对 `views/`）。
29. **同行依赖线只能走 `core.js` 的 `siblingLink()`，别自己外扩控制点，也别把"同层"理解成层名**。
   - 相邻两张卡的空隙只有 20 来像素，控制点一旦固定外扩 40+px，三阶贝塞尔会绕回来**打成一个圈**
     （"箭头套了个环"）。`siblingLink()` 的规矩：空隙 ≤36px 直接画直线，要拱起来时控制点横坐标
     只落在两卡之间（跨度的 35%，封顶 90px），拱起量 ≤12px（这层线画在卡片**下面**，拱高了会被
     旁边的卡挡住，像箭头消失在半空）。
   - **"同层"是物理位置，不是 `_meta.layerLabels` 的概念层**：判据是两张卡的纵向范围有重叠
     （`syncArchLinks` 里的 `overlap`）。用 `layerOf()` 判会让"基础设施里的模型 ↔ WSL"（一个在
     模型服务行、一个在运行环境行）被当成同层，画成一条横跨两行的斜线——那正是"诡异曲线"的来源。

---

## 7. 关联工程与依赖树

已迁至 [`service-topology.md`](service-topology.md)：分层结构与依赖表、依赖穿透、启停连带、网关托管模型、各工程端口与 Nginx 入口代理。服务卡字段见 [`service-registration.md`](service-registration.md)。

---

## 8. 自检

```powershell
cd {{PROJECTS_ROOT}}\ServiceBoard
node --check public\js\core.js        # 逐个文件过语法（或直接看平台是否报错）
node --check src\control\daemonguard.js  # 启停↔守护握手模块
node server.js                        # 打开 http://127.0.0.1:{{PORT}} 看控制台
node scripts\tools\audit-structure.js            # 规模 / 依赖方向 / 跨域占比 / 循环 / MVC 越界
node scripts\tools\snapshot-api.js --save new    # 存接口与页面骨架基线
node scripts\tools\snapshot-api.js --diff new    # 与基线比对（有差异退出码 1）
node scripts\tools\check-layout.js               # 跨工程目录契约体检
node scripts\tools\mcp.js check                  # 各工程 MCP 自检
.\scripts\daemon\install-daemon.ps1 -WhatIfOnly  # 守护任务注册预演（只读，不落系统）
.\scripts\daemon\daemon-status.ps1               # 守护任务与端口在线状态（只读）
```

页面加载失败先看浏览器控制台：跨文件引用错误基本只有两种——全局量改名没同步、
或者在顶层代码里引用了后加载文件里的 `let/const`（TDZ）。
改了 `src/*.js` 后页面 500 而 `/api/catalog` 照常 200，说明**该重启平台了**（Node 无热重载）。
