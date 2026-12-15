# 跨工程目录契约（Project Layout）

> 本文件是 **`{{PROJECTS_ROOT}}` 下所有被纳管工程**的统一目录契约。
> 它约束的是「工程对外的契约面」（看板、脚本、运维会去碰的那几个路径），**不是**各工程的内部实现。
> 服务卡字段怎么填见 [`service-registration.md`](service-registration.md)；平台自身的目录规矩见 [`guide.md`](guide.md) §1.1。

## 0. 适用范围与例外

契约分两层：工程根在 `{{PROJECTS_ROOT}}` 下的卡套**完整契约**；环境类套 **env 轻量契约**。以下不套完整契约：

| 类别 | 成员 | 理由 |
|---|---|---|
| 环境类 | `rdb` / `redis` / `vectordb` / `nginx` / `adb` | 根在 `{{ENV_ROOT}}\*`，套 env 轻量契约：只校端口真源、启停脚本存在、日志目录存在；不要求 `config/app.json` / `public/` / README——往 MySQL 的 bin 目录塞这些既不合理也没人维护 |
| 虚拟环境 | `wsl` | `workDir` 为空（发行版不是工程），只校三档 systemd 单元与端口转发，不校路径 |
| 模型与 worker | `qwen3-*` / `bge-*` / `paddleocr` / `paraformer-asr` / `vision-*` / `z-image-turbo` | **不在 `data/services/` 里存静态卡**：由 ModelGateWay 统一启动后经 `/api/registry/cards/sync` 登记成看板运行期卡片；宿主工程内部用 `workers/<切片>/model.json` 那套约定 |
| 平台自身 | `node` ↔ `{{PROJECTS_ROOT}}\ServiceBoard` | 端口固定 {{PORT}}，真源是 `config/board.json`，见 `docs/README.md`「平台端口固定 {{PORT}}」 |
| 纯 SDK | `Mq` | 只有 `sdk/` + `README.md`，没有进程、`.env`、启动脚本 |

名实不符的**静态**映射只剩一处，写进 `board.id`：`node` ↔ `ServiceBoard`。
`z-image-turbo` 没有静态卡：它作为 ModelGateWay 登记的运行期卡片出现，宿主工程是 `ImageLab`。

`dbproxy` 在 2026-12-13 从环境类迁出，改为「工程 + 实例」两层：源码与路由模板在
`{{PROJECTS_ROOT}}\DbProxy`（卡片的 `workDir`，脚本必须落在它里面，否则过不了 `pathguard` 的可执行边界），
可运行实例在 `{{ENV_ROOT}}\dbproxy`（`router\` 二进制、渲染出的 `config\mysqlrouter.conf`、`.env`、`logs\`、`run\`，
可随时整目录重建）。Env 不进版本管理，所以脚本与模板不能留在那边。

数据同理：`{{ENV_ROOT}}` 只留安装体，实例数据统一在 `{{PROJECTS_ROOT}}\Data\<服务>`——
`rdb` → `Data\mysql`（`my.ini` 的 `datadir`）、`redis` → `Data\redis`（`redis.windows.conf` 的 `dir`）。
`Data\` 不是工程，不注册服务卡；Kafka 已于 2026-12-13 整体删除（事件总线走 Redis Streams）。

## 1. 三条硬定义

1. **前端资源根 = HTTP 暴露边界**，不是「内容是静态的」的意思。目录名有两个标准值：`public/`（存量默认）与 `web/`（MetaProject `docs/01-structure` §5 把原 `public` 统一改名成它），解析按候选顺序取第一个存在的（代码里的 `PUBLIC_CANDIDATES`），**两个都算标准位置、都不用登记**。
   该目录里任何文件都可能被直接取到（整目录托管或白名单映射），因此**不得**出现 `.env`、密钥、备份、日志、数据库文件、构建产物。
   `static` 只用于 **URL 前缀**（如 `/static/app.js`），不用于磁盘目录名。
2. **零构建是长期前提**。前端资源根里就是最终交付给浏览器的文件；`src/` 恒指后端源码，**不得**同时承载前端源码。
   引入打包器的工程必须另立 profile 并在 `board` 段显式声明，不许悄悄混用。
3. **一个工程只有一个前端资源根、一个后端源码根**。`static/` 与前端资源根不得并存，`src/` 与 `server/` 不得并存。

## 2. 标准工程根

```
<工程>/
├── config/
│   └── app.json          【硬】工程自述：name / title / 业务参数 / 可选 board 段
├── .env                  【硬】端口与密钥（gitignore）
├── .env.example          【硬】键与 .env 对齐，值留空或占位
├── README.md             【硬】五小节：启动 / 端口真源 / 健康检查 / 日志与排障 / 依赖清单
├── start.ps1             【硬·仅新增工程】唯一启动入口；老工程保留原名，用 board.start 登记
├── stop.ps1              【软】可选优雅停机
├── public/ 或 web/       【硬】前端资源根 = 暴露边界（两者皆标准，见 §1）
│   └── embed.go          【go-embed 专有】//go:embed 不能嵌父目录，只能留在本目录内
├── src/                  【node-no-build】后端源码（只有根 server.js 的工程可省）
├── internal/ cmd/        【go-embed】后端源码
├── logs/                 【硬】运行期日志（gitignore）
├── data/                 【软】运行期状态（gitignore）
├── scripts/
│   └── checks/           【硬·有自检时】自检脚本统一落点
├── mcp/                  【硬·有 MCP 时】server.js / tools.json / example.json
├── docs/                 【软】设计文档
└── package.json | go.mod | requirements.txt | pyproject.toml | build.gradle.kts
```

文件名与目录名固定，**内部层级自由**：`src/` 下怎么分模块、`public/js/` 要不要拆子目录，都由工程自己定。

## 3. `config/app.json` 与 `board` 段

`config/app.json` 是工程自述，已有的 `name` / `title` / 业务参数**原样保留**（`title` 是浏览器标签真源，经 `/api/meta` + `/title.js` 生效）。新增可选的 `board` 段，**只在偏离默认时写**：

| 字段 | 默认 | 何时必填 |
|---|---|---|
| `profile` | 按根目录清单推断（§4） | 推断错或例外时 |
| `id` | 目录名 | 静态卡名实不符时填（现只剩 `node` ↔ `ServiceBoard`；`z-image-turbo` 是运行期登记卡，不走 `config/app.json`） |
| `public` | 按候选 `public` → `web` | 两个标准名都不用写；只在"都不叫"时写（UIKit 的 `demo/`）；**`null` 表示无前端资源**（Python 四工程）。候选都不存在又没写 `null` → 报前端根缺失 |
| `src` | 按 profile：`src` / `internal` / 根 | 偏离时写（只有根 `server.js` 的 node 工程不用写，等同默认） |
| `staticUrl` | 不校验 | 仅记录：ServiceBoard 与 Go 两工程 `/static`，CloudDrive 为根路径 |
| `env` | `".env"` | 偏离时写（ScanVault 写 `web/.env`） |
| `portKey` | — | 与 `portSource` 二选一：端口在 `.env` 时用它 |
| `portSource` | — | 端口真源不在 `.env` 时写明（`config/dingtalk.json#port`、`固定 6379`） |
| `start` | `"start.ps1"` | **老工程必填**原名（`run-cinema.ps1` 等） |
| `health` | `"/health"` | 偏离时写 |
| `web` | `"/"` | 偏离时写 |
| `logs` | — | **必填**：登记到工程真实写入的**目录**下的文件名（三档分级 → `artifacts/logs/{access,info,error}.log`，单文件 → `logs/<name>.log`）。目录即真源：级别文件按需生成（`error.log` 没有错误就没有文件，**不算问题**），目录本身不存在才报 warn |
| `manifests` | 按 profile 推断 | 偏离时写 |
| `mcp` | 无 | 有 MCP 时才写 |
| `build` | `false` | **禁止 `true`**；确需构建须另立 profile 并人工评审 |

**`board` 段不是运行真源**：看板运行仍以 `data/services/<id>.json` 为准，两者由 `scripts/tools/check-layout.js` 对账，不相互生成。

### 路径写法

服务卡里的路径可以写绝对路径，也可以写**相对工程根**的 `./xxx`（`workDir` 相对 `projectsRoot`）。
解析只有一处：`src/services/paths.js`，由 `catalog.normalizeService` 在归一化前调用一次；端口、启停、日志、依赖审计、MCP 拿到的仍是绝对路径，下游代码不用改。

- `projectsRoot` 的唯一真源是 `data/services/_meta.json` 的 `projectsRoot`——换盘只改这一处；
- 工程外的路径（`{{ENV_ROOT}}\*`、跨工程日志引用）保持绝对，相对化只对"自己的东西"有意义；
- `mcp.args` 与 `control.*.args` 是命令行参数，**不参与解析**（`-y` 不能被拼成路径）；
- `installPath` 是给人看的描述文本（可能形如 `WSL2 · Ubuntu（{{WSL_ROOT}}\...）`），**不是路径**。

最小示例（Node，零构建）：

```jsonc
{
  "name": "LanIM",
  "title": "内网 IM · 家庭事务中心",
  "board": {
    "portKey": "IM_PORT",
    "start": "run-im.ps1",
    "logs": ["logs/im.log"]
  }
}
```

偏离示例（Go + embed、URL 前缀 `/static`）：

```jsonc
{
  "name": "DemoGoService",
  "title": "示例 Go 服务 · DemoGoService",
  "board": {
    "profile": "go-embed",
    "src": "internal",
    "staticUrl": "/static",
    "portKey": "APP_PORT",
    "start": "run-demo.ps1",
    "logs": ["data/app.log"]
  }
}
```

嵌套子服务示例（ScanVault：Android + `web/` 下的 Node 服务）：

```jsonc
{
  "name": "ScanVault",
  "title": "点云资产库 · ScanVault",
  "board": {
    "profile": "android-subservice",
    "public": "web/public",
    "src": "web",
    "env": "web/.env",
    "portKey": "SCANVAULT_WEB_PORT",
    "start": "web/run-homescan-web.ps1",
    "logs": ["web/logs/homescan.log"]
  }
}
```

## 4. profile

| profile | 判定 | public | 后端源码 | 代表 |
|---|---|---|---|---|
| `node-no-build` | 根有 `package.json` | `public/` 或 `web/` | `src/`；只有根 `server.js` 的工程以根为源码根 | 24 个 Node 工程 + `ServiceBoard` |
| `go-embed` | 根有 `go.mod` | `public/` 或 `web/`（含 `embed.go`） | `internal/` + `cmd/` | `DemoGoService`（原票据台账已并入 FinanceBook） |
| `python` | 根有 `requirements.txt` / `pyproject.toml` | 默认 `null`（无前端） | 根或包目录 | `CrawlService`、`PdfRender`、`PdfToMd`、`ImageLab` |
| `android-subservice` | 根有 `build.gradle.kts` | `web/public` | `web/` | `ScanVault` |
| `sdk-only` | 根只有 `sdk/` | `null` | — | `Mq` |
| `env` | 根在 `{{ENV_ROOT}}` | 不适用 | 不适用 | `rdb` / `redis` / `nginx` … |

`web/` 在本体检器里有两种含义，按工程分辨：**嵌套子服务根**（ScanVault 的 `web/public`），或**前端资源根**——
MetaProject `docs/01-structure` §5 把原 `public` 统一命名为 `web/`，OnlineSchool / AiButler / CapitalOps / Events / Appliance / AgentBPM
六个 Node 工程按此命名。**两者都是标准位置，体检按候选顺序自动识别，不需要在 `board.public` 里登记**；
只有两个候选都不叫的工程（UIKit 的 `demo/`）才写 `board.public`。Go 两工程用 `public/`。

`env` profile 只校三件事：端口真源（`port.value`，或 `port.file` + `port.key` 且文件存在）、`control.*.script` 存在、`logs[].path` 的父目录存在。
模型卡（`model: true`，目录约定在 ModelGateWay 的 `workers/<切片>`）与运行期登记卡（`dynamic: true`，别人自报）不参与布局检查，体检输出按类汇总而不是逐张刷屏。

## 5. `public/` 安全断言

体检器递归扫描 `public/`（跳过 `node_modules` 不扫，遇到即报错）：

- **error**：`.env*`、文件名含 `secret|credential|private`、`*.key|pem|p12|pfx`、`*.bak|tmp|log`、`*.db|sqlite*`；
  存在 `dist/` `build/` `.vite/` `node_modules/` `coverage/`；`static/` 与 `public/` 并存；`src/` 与 `server/` 并存。
- **允许扩展名**：`html js mjs css svg png jpg jpeg gif webp ico woff woff2 ttf eot pfb bcmap wasm cur json map txt md`，外加 `embed.go` 一项显式白名单（`go-embed` 必需）。其余 `.go` 一律 error。`.pfb` / `.bcmap` 来自 PDF.js 的 `standard_fonts`，属合法静态资源。
- **warn**：白名单外的扩展名或无扩展名文件；`public/` 内有源码文件时提示确认托管白名单已排除它。

只报不删。`-Fix` **不进入 `public/`**——哪些文件该删只能由人判断。

## 6. 自检

```powershell
node scripts\tools\check-layout.js           # 全量，人读格式；有 error 时退出码 1
node scripts\tools\check-layout.js --json    # 机器读，供脚本/CI 用
node scripts\tools\check-layout.js CapitalOps     # 只查一个工程（服务卡 id）
node scripts\tools\check-layout.js -Fix      # 只补缺失骨架，不覆盖、不改 .env、不碰 public/
```

`-Fix` 只做四件事：缺 `config/app.json` 就生成（含按卡片推断的 `board` 段）、缺 `.env.example` 就按 `.env` 的键生成空值模板、缺 `logs/` 就建目录与 `.gitkeep`、其余不动。
**README 五小节不自动生成**——内容必须人写。

`/registry` 页的「配置问题」同时展示 error / warn 级结果：判定规则只在 `src/services/layout.js` 一处，CLI 与页面共用；页面侧 30s 缓存（`public/` 递归扫描不便宜），info 级不占告警位。

服务卡的路径可以用 `scripts/tools/relativize-cards.js` 批量改成相对形式：默认 dry-run，`--write` 落盘并生成 `.bak`，`--only=A,B` 指定范围；落在工程外的路径保持绝对。

## 7. 与其它文档的边界

| 文档 | 回答的问题 |
|---|---|
| 本文 | **工程目录该长什么样**（跨工程契约） |
| [`service-registration.md`](service-registration.md) | **服务卡字段怎么填**（怎么被纳管） |
| [`guide.md`](guide.md) | **本平台自己怎么改**（模块职责、数据契约、约束） |
