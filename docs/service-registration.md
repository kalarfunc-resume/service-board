# 服务注册指南（ServiceBoard）

本目录 `data/services/` 是**静态服务清单的唯一事实来源**：一个被平台纳管的静态服务 = 这里的一个 JSON 文件。
没有数据库、没有第二份配置。加静态服务 = 加文件，改静态服务 = 改文件（或在网页 `/registry` 改，网页也是直接落盘到这里）。

**模型卡不在这里。** 模型由 ModelGateWay 统一启动，启动后由网关通过 `/api/registry/cards/sync`
把"此刻在跑的模型"登记到指定 `layer`，落在 `data/run/registered-cards.json`（运行期文件、`/data/run/` 已 gitignore、带 TTL）。
平台自己只保留 `ModelGateWay.json` 这一张静态卡。见 §2.2 / §4.10。

> 本看板（ServiceBoard）自身也是被纳管服务之一，监听地址唯一真源是 `config/board.json`（端口固定 {{PORT}}）。

---

## 1. 文件位置与命名

- 路径：`data/services/<id>.json`，文件名即服务 `id`。
- `id` 规则（代码里 `ID_RE`）：`^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$`
  —— 字母（可大写）、数字、`.` `_` `-`，1~48 字符，**不能以 `_` 开头**。
  `{{PROJECTS_ROOT}}` 下的独立工程卡**直接用工程目录名**（`CloudDrive.json` ↔ `{{PROJECTS_ROOT}}\CloudDrive`）；
  2026-12-13 起 `ScanVault.json` ↔ `{{PROJECTS_ROOT}}\ScanVault` 同名（原 `ScanLab.json` ↔ `HomeScan` 的历史遗留已消除）；
  `ModelGateWay` 也是独立工程卡，照用工程目录名（`ModelGateWay.json` ↔ `{{PROJECTS_ROOT}}\ModelGateWay`）；
  剩下 `wsl` / `node`、环境类（`{{ENV_ROOT}}\*`）是外部契约或代码硬编码的 id，保持小写，不要改名。
  **模型卡没有静态文件**：它们的 id 由网关注册表（`workers/*/model.json`）决定，运行时经接口登记。
- 文件里的 `id` 字段**必须和文件名一致**；不一致只报警、不报错，但会让人困惑。
- `_meta.json` 是清单元信息（标题、层、域等），**不是服务**，不要往这里塞服务定义。
- 其他 `_` 开头的文件也会被忽略。

---

## 2. 两条注册通道

### 2.1 静态服务卡：文件 / `/registry`

1. **网页注册（推荐首次）**：打开 `/registry` → 「新增服务」。表单按**七类核心配置**组织（见 §2.3），
   填 `id` / `name` 后可点「从工程目录探测」自动带入脚本、端口、日志、MCP 与 Skill；
   探活 / 分类 / 排序 / 展示等次要项收进「高级配置」折叠区，留空取类型默认值。填完即写盘。
2. **直接放文件**：在 `data/services/` 下新建 `<id>.json`，内容照下面字段写。平台每次请求都重读全量目录，刷新即生效。

两种方式等价，最终都是同一个 JSON 文件。**只登记非模型服务**：模型类 `kind`
（`llm` / `worker` / `model` / `image`）或 `model: true` 会被 `servicedefs.create/update` 直接拒绝，
不能从注册页或手改 json 把模型卡塞回静态清单。

### 2.2 运行期登记卡：接口（给别的服务用）

模型这类的"此刻才存在"的服务，由**别的服务**（当前是 ModelGateWay）在启动后通过接口登记，
落 `data/run/registered-cards.json`，不入库、不进 `/registry` 表单、不写 `data/services/`。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/registry/cards` | 列出当前未过期的登记卡（含 `expiresAt`） |
| `PUT` | `/api/registry/cards/:id` | 登记 / 续约单张卡（body 里也要带 `owner` / `layer`） |
| `DELETE` | `/api/registry/cards/:id` | 注销单张卡 |
| `POST` | `/api/registry/cards/sync` | 按 `owner` 全量替换（心跳；`cards: []` 即清空） |
| `DELETE` | `/api/registry/cards?owner=<id>` | 清空某个登记者的全部卡片 |

约定（校验在 `src/services/livecards.js`，字段写错直接 400，不静默失效）：

- `owner`：**必须**是 `data/services/` 里已存在的静态服务 id（喇叭线要连回它的卡片），一个 id 的归属不能半路改；
- `layer`：**必须**是 `_meta.json` 的 `layerLabels` 之一——"在某个层级登记为服务卡片"就靠它；
- `id`：同静态卡的 `ID_RE`，且**不能与静态服务重名**（不能覆盖 `data/services/<id>.json`）；
- `ttlSeconds`：租约，15~3600 秒，缺省 90。登记者要定期 `PUT` / `sync` 续约；
  断线后卡片按 `expiresAt` 自动消失，不留幽灵卡片；
- 卡片字段：`name` / `kind`（必须在 `dictionary.kinds` 里）/ `host` / `port` / `healthPath` /
  `webPath` / `model` / `gpu` / `modelId` / `dependsOn` / `desc` / `logs`（`[{label,path}]`）/
  `startHint` / `subtitle` / `metrics` / `control`。未知字段一律 400。
- `model: true` 的登记卡不重复探活：网关只登记"在跑"的模型，看板以网关在线为准；
  `model: false` 的登记卡（外部引擎）走普通 HTTP 探活，可用 `control: {start:false,stop:false,restart:false}` 做成只读卡。

`POST /api/registry/cards/sync` 示例（网关心跳）：

```json
{
  "owner": "ModelGateWay",
  "layer": "基础设施",
  "ttlSeconds": 90,
  "cards": [
    {
      "id": "qwen3-8b-awq",
      "name": "Qwen3-8B-AWQ",
      "kind": "llm",
      "host": "127.0.0.1",
      "port": {{PORT}},
      "healthPath": "/v1/models",
      "model": true,
      "gpu": true,
      "dependsOn": ["wsl"],
      "subtitle": "GPU · 7.2 GB"
    }
  ]
}
```

看板加载时（`catalog.load()`）把静态卡与登记卡合并成一份清单，两者走同一套归一化 / 校验 / 探活 / 投影；
登记卡会自动补一条 `dependsOn: [owner]`，因此依赖树里挂在登记者名下。
**喇叭线（辖区通道）现在只框这类接口登记卡**：同一 `owner` 的登记卡聚成
`「<owner> · 登记辖区」`，静态调度者（数据服务等）、域簇、空框都不画喇叭线。
登记卡与 `owner` 的归属由喇叭线表达，`arch.syncArchLinks()` 会跳过这条边，
**不叠蓝/青依赖曲线**（`dependsOn` 只用于依赖树，也不画成孤点虚线框）。

### 2.3 注册密钥与调用鉴权（OAuth 2.0 client_credentials）

上面的写接口（`PUT` / `DELETE` / `POST sync`）要带访问令牌；令牌用**该服务的注册密钥**换。
一套密钥只属于一个服务，看板替所有本机服务保管这些对称密钥。

**凭据在哪**

- 每个 `data/services/<id>.json` 就是一个 client：**client_id = 服务 id**；
- client_secret 由看板生成（`sbk_` + 32 字节随机），保存在 `data/secrets/service-keys.json`
  （已 gitignore，写盘时顺手 chmod 0600）；**看板是唯一保管方**，服务侧只保存自己那一把；
- 首次启动会为所有静态服务自动补齐（只补缺的，已有的一律不动）；新加服务后去
  `/registry` 点顶部「补齐注册密钥」，或点该行「密钥 → 生成密钥」。

**换取令牌**

```bash
# 1) 换令牌（Basic 或表单参数两种客户端认证都行）
curl -s -X POST http://127.0.0.1:{{PORT}}/api/oauth/token \
  -H "content-type: application/json" \
  -d '{"grant_type":"client_credentials","client_id":"ModelGateWay","client_secret":"sbk_..."}'
# → {"access_token":"sbat_...","token_type":"Bearer","expires_in":3600,"scope":"registry:write"}

# 2) 带着令牌调接口
curl -s -X POST http://127.0.0.1:{{PORT}}/api/registry/cards/sync \
  -H "authorization: Bearer sbat_..." -H "content-type: application/json" \
  -d '{"owner":"ModelGateWay","layer":"基础设施","cards":[]}'
```

**令牌的语义**

| 项 | 说明 |
| --- | --- |
| 有效期 | `config/board.json` 的 `serviceAuth.tokenTtlSeconds`，默认 3600s（60~86400） |
| 签名 | HMAC-SHA256，**签名密钥就是该 client 的 secret** |
| 签发方 `iss` | 固定 `service-board` |
| 受众 `aud` | **本实例地址**（`<host>:<port>`，即 `config/board.json` 那对值）。不匹配一律 401 |
| 轮换 | `POST /api/keys/:id/rotate` 换 secret → 旧令牌立即验签失败（无需撤销表） |
| 吊销 | `POST /api/keys/:id/revoke` → 此后换不到令牌，已发的也作废 |
| 身份绑定 | 登记卡 / 注销的 `owner` **必须等于**令牌所属 client，否则 403（防止 A 冒充 B 登记） |
| 传递方式 | **只认 `Authorization: Bearer`**。`?access_token=` 已移除——URL 会进访问日志、审计与浏览器历史 |
| 强制开关 | `config/board.json` 的 `serviceAuth.enforce`（默认 `true`）。改成 `false` 只放行"完全没带令牌"的老调用方，带了无效令牌照样 401 |

**为什么令牌要绑实例（`aud`）**：`data/secrets/` 跟着仓库走。同一个 checkout 起第二个实例、
或者把目录复制到另一台机器，两台拿到的就是同一把密钥。不绑实例的话，A 签的令牌在 B 上照样
验得过，环境边界等于不存在——这类"结构同构导致边界消失"才是内部用 OAuth 的真实风险。
令牌里没带 `aud` 的旧令牌升级后会统一 401，重新换一张即可（网关有 401 自动重换）。

**本机真正的边界是 ACL，不是令牌**：OAuth 只回答"调用方有没有密钥"，拦不住同用户进程直接读
密钥文件。启动时会做一次目录收紧（Windows 走 `icacls`：去掉继承，只留当前用户 /
Administrators / SYSTEM；POSIX 走 `chmod 0700`），标记文件 `data/secrets/.acl-hardened`。
换机器、还原备份、或被压缩工具改回继承权限后，手动重跑：

```powershell
.\scripts\harden-secrets.ps1           # 收紧
.\scripts\harden-secrets.ps1 -Verify   # 看当前 ACL 与上次硬化时间
```

> `icacls` 有两个坑，都会把当前用户锁在门外：
> 1. **每条 ACE 要各自带一个 `/grant:r`**。写成 `icacls <dir> /grant:r a b c` 时 b、c 会被
>    当成路径，grant 静默落空，而 `/inheritance:r` 已生效 → 目录变成空 ACL。
> 2. **绝不要对目录加 `/T`**。`/T` 会把 `(OI)(CI)` 显式写到每个文件上，而 OI/CI 在文件上
>    表示"仅继承"，文件自身一条有效 ACE 都没有 → 连创建者都 EPERM。
>
> 正确做法：只对目录设 `(OI)(CI)F`（不带 `/T`），文件通过继承拿到带 `(I)` 标志的 ACE；
> 对已有文件再 `/reset` 一次，清掉历史遗留的显式 ACE。改完必须直接读一次密钥文件自检
> （`fs.existsSync` 在 EPERM 时也返回 false，拿它当门会把失败误判成"文件不存在"），
> 读不了立刻回滚继承。

**管理接口**（都在本机管理面，前端入口是 `/registry` 每行的「密钥」按钮）

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/keys` | 全量列表（只有掩码，不含 secret） |
| `GET` | `/api/keys/:id` | 取回完整密钥 + curl / .env / JSON 三段接入示例 |
| `POST` | `/api/keys/ensure` | 给缺密钥的服务补齐（`?id=` 只补一个） |
| `POST` | `/api/keys/:id/rotate` | 换一把新密钥 |
| `POST` | `/api/keys/:id/revoke` | 吊销 |
| `POST` | `/api/keys/:id/activate` | 吊销后重新启用（= 再换一把） |
| `PUT` | `/api/keys/:id` | 导入外部已有密钥（body `{secret}`，迁移时用） |

> 表里的 `tokenCount` / `useCount` / `lastTokenAt` / `lastUseAt` 只是观察用的统计：在内存累加、
> 每 60s 落一次盘，进程退出时补写一次（`servicekeys.flush()`）。鉴权路径上不碰磁盘——
> 网关心跳 15s 一次，如果每次整份重写 17KB JSON，并发时还会互相覆盖丢计数。
> 被强杀的最坏情况是丢最后 60s 的计数，与鉴权无关。

**接入方的配置放哪**

密钥是凭据，别写进会入库的文件：

- ModelGateWay：`config/service-board.local.json`（已 gitignore）写 `{"clientId":"...","clientSecret":"..."}`，
  主文件 `config/service-board.json` 只放 `enabled` / `url` / `owner` / `layer` / `ttlSeconds`；
  网关会先读主文件再叠加 local（浅覆盖），令牌缓存到过期前 60s，401 时自动换一张重试一次。
- 其它服务：写自己的 `.env`（也都在各仓库的 gitignore 里），用 `GET /api/keys/:id` 返回的 `examples.env` 粘贴。

**常见状态码**

| 码 | `code` | 处理 |
| --- | --- | --- |
| 401 | `missing_token` | 没带 `Authorization`；先换令牌 |
| 401 | `invalid_token` | client 不存在 / 密钥已轮换或吊销 / 签名不对（多用旧密钥换了新令牌） |
| 401 | `expired_token` | 令牌过期，重新换一张（别改 TTL 掩盖问题） |
| 403 | `insufficient_scope` | 令牌缺 `registry:write`，或 `owner` 与令牌所属服务不一致 |

---

### 2.3 最小注册配置：七类核心项

注册表单只强制 `id` / `name`；其余按下列顺序填，能探测的都不用手抄：

| 组 | 字段 | 自动探测 |
|---|---|---|
| 1 标识与目录 | `id`、`name`、`workDir`、`kind` | `workDir` 由探测带入；`kind` 只提供**默认层**与**可用探活集合**，不直接等于层 |
| 2 端口与探活 | `port` 三选一 + label、`probeType`、HTTP 的 `healthPath` | `.env` 的 `*_PORT`、`config/app.json`、npm `--port`；探活协议按 `kind` 过滤 |
| 3 日志 | `logs[]` | `logs/`、`data/logs/`、`web/logs/` 下的 `*.log` |
| 4 服务启停脚本 | `control.start.script`、`control.stop` 三态 | `start.ps1` / `run-*.ps1` / `*.bat` |
| 5 上下游依赖 | `dependsOn`（弱依赖） | 不探测：需要业务语义 |
| 6 必要依赖与模型能力 | `requires`（强依赖）、`needs`、`models` | 不探测：模型候选用 datalist 提示，勾选范围由能力卡声明决定 |
| 7 MCP 与 Skill | 只读展示（真源在 `data/assets/`） | 编辑去研发资产页，见 [`assets.md`](assets.md) |

探测接口 `GET /api/services/infer?dir=<工程目录>` 只读，路径限定在 `projectsRoot` 下；
结果**只覆盖空字段**，已填的值不会被悄悄改写。它不猜依赖与模型——猜错的代价远高于手填两行。

「高级配置」折叠区放 `layer` / `domain` / `order` / `host` /
`webPath` / `logsNav` / `stopNote` / `startHint` / `desc`，外加**注册分类**（`regClass`）：
选「运行时服务」进调用链，选「资产展示窗口」写 `asset=true`——后者是组件库这类编译期资产的 demo 站，
不进运行时调用链/启动链/影响面，也不占健康分层；本体只在研发资产登记页管理。字段编辑时保留原值，新增时留空即可。

**探活统一格式**：协议与参数在表单预览、列表、搜索里都是一条文案，模板真源是
`data/dictionary.json` 的 `probes[*].template`。例如 `ability` 的类型提示是
`能力服务 · 默认层 服务层 · 可用探活 HTTP 探活 / TCP 连通 · 需要端口`；选中 HTTP 后显示
`HTTP /health`（路径可改，例如 `HTTP /api/health`），Redis 显示 `Redis · RESP PING`，
MySQL 显示 `MySQL · 协议握手`，PostgreSQL 显示 `PostgreSQL · SSLRequest`。
非路径型协议不写 `healthPath`：保存时会清掉上一次残留的路径，避免出现两套互相打架的探活声明。

**判活口径**（写在这里，不写在配置面板上）：HTTP 探活请求 `baseUrl + healthPath`（缺省 `/health`），
必须同时满足 **HTTP 2xx** 且**响应体能解析成 JSON 对象**才判 `online=true` 并进入就绪态。
非 2xx（500 的 HTML 错误页）或拿不到 JSON（Vite 回退的 `index.html`、空响应）一律不在线、
状态记 `unknown`——"端口能连"不等于"服务就绪"。`asset=true` 的 demo 站照常探活、照常展示在线信息，
但探活结果不进告警、不影响就绪判定。

---

## 3. 字段总表

所有字段都在 `src/services/model/contract.js` 的 `FIELDS` 白名单里（归一化也在这里）。**新增字段必须先加进 `FIELDS`**，否则页面不会报错但字段永远不生效（最容易踩的坑）。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | string | 是 | 服务标识，必须与文件名一致 |
| `name` | string | 是 | 展示名（中文即可） |
| `order` | number | 否 | 同级节点排序（依赖树/分层图/日志栏），缺省 1000 |
| `kind` | string | 否 | 服务类型，取 `data/dictionary.json` 的 `kinds` 键；缺省 `web`。只提供默认层与可用探活集合（见 §4.1 / §4.2） |
| `layer` | string | 否 | 所属层（纵向分层）；不写取该 `kind` 的默认层，写了就是显式覆盖 |
| `domain` | string | 否 | 业务域（横向聚簇），取 `_meta.json` 的 `domainLabels` |
| `probeType` | string | 否 | 探活协议；缺省 `http`，且必须属于该 `kind` 的可用集合（见 §4.1） |
| `distro` | string | 否 | WSL 发行版名（如 `Ubuntu`），`probeType=wsl` 时用 |
| `unit` / `units` | string / array | 否 | systemd 单元名（单/多）；`units` 优先，`unit` 只取第一个 |
| `host` | string | 否 | 探活主机，缺省 `127.0.0.1` |
| `port` | object | 否 | 端口来源，三种写法见 §4.4 |
| `healthPath` | string | 否 | 路径型探活的路径，缺省 `/health`；仅 HTTP 使用，非路径型协议保存时会删除 |
| `webPath` | string | 否 | 有可打开的 Web 页面才写；不写则卡片无「↗ 打开」入口 |
| `mcp` | object | 否 | 声明具备 MCP（自然语言可调用）能力见 §4.7；注册表单第 7 组可填 server/transport/command/args/tools |
| `skills` | array | 否 | 对外提供的 skill 资产：`[{id,dir,name?,tools?}]` 或路径字符串；与 MCP 的区别是"给模型看的操作说明"而非运行时入口 |
| `tasks` | array | 否 | 由 Windows 计划任务定时驱动，见 §4.8 |
| `warmup` | object | 否 | 预热参数（按需启用） |
| `dependsOn` | array | 否 | **弱依赖**（进依赖树 / 拓扑连线，不代为启停）见 §4.5 |
| `requires` | array | 否 | **强依赖**（一键启动先拉它；同样进依赖树，只是离了它起不来）见 §4.5 |
| `needs` | array | 否 | **穿透声明**：透过网关需要的运行期登记卡（模型 id）；不是拓扑边、不代为启动，见 §4.12 |
| `models` | object | 否 | **能力卡声明**：`{required:[模型id], optional:[模型id\|{id,label,why,recommended}], note?}`；打包勾选列表的唯一真源，见 `docs/packaging.md` §2 |
| `related` | array | 否 | **业务关联**（双向、不进拓扑、可成环）见 §4.5 |
| `logs` | array | 否 | 日志源（自有 `{label,path}` 或引用 `{service}`）见 §4.6 |
| `logsNav` | string | 否 | 兼容保留字段，日志页一级分类已改按层走，一般不用 |
| `dependencyFiles` | array | 否 | 漏洞审计用清单位置，见 §4.9 |
| `dependencyMode` | string | 否 | `'manifest'`（默认，读清单）或 `'binary'`（无清单，按安装版本审计） |
| `androidPackage` | string | 否 | `probeType=adb` 时查的 Android 包名 |
| `adbSerial` | string | 否 | 多设备时指定序列号 |
| `workDir` | string | 否 | 工程目录（展示/启动用） |
| `installPath` | string | 否 | 安装位置描述（展示用） |
| `startHint` | string | 否 | 启动提示（**纯展示**，可写多行命令）。机器真源是 `control.*.script`：改脚本只改那里，这里别写成第二份真源——写路径时用 `.\`（相对 `workDir` 或仓库根）并注明在哪执行，否则工程一改名提示就指向不存在的目录 |
| `desc` | string | 否 | 服务说明（详情抽屉展示）。**只写事实简介**，沿革与设计取舍留在本机 `docs-local/history.md`（不入库），见 §4.11 |
| `control` | object | 否 | 启停能力，见 §4.3 |
| `planned` | boolean | 否 | `true` = 规划中（不可操作、显示「规划中」） |
| `managed` | boolean | 否 | 是否由外部托管（展示用） |
| `gpu` | boolean | 否 | 是否吃显卡（展示用） |
| `model` | boolean | 否 | `true` = 模型实例，生命周期由网关裁决，见 §4.10 |
| `modelId` | string | 否 | 模型在网关侧的 id（展示用） |
| `extraFields` / `linked` | array | 否 | 历史/扩展字段，原样保留 |
| `startDeps` | array | 否 | **已废弃**，读取时忽略，新文件不要写 |

---

## 4. 关键字段详解

### 4.1 探活协议 `probeType`

探活统一表达为**协议 + 参数**一条文案；模板真源在 `data/dictionary.json` 的
`probes[*].template`，列表页、编辑页预览、搜索都读它，不再各写一套 if/else。

| probeType | 统一格式 | 参数 | 需要端口 |
|---|---|---|---|
| `http` | `HTTP /health` | `healthPath`，可改成 `/api/health` 等（**默认**，落盘时一般不写 `probeType`） | 是 |
| `tcp` | `TCP 连通` | 无 | 是 |
| `redis` | `Redis · RESP PING` | 无（RESP 握手） | 是 |
| `mysql` | `MySQL · 协议握手` | 无（读协议版本） | 是 |
| `postgres` | `PostgreSQL · SSLRequest` | 无（SSLRequest 校验） | 是 |
| `wsl` | `WSL 采样` | `distro` / `unit` / `units` | 否 |
| `node` | `Node 自检` | 平台固定 {{PORT}} 端口，不写进卡片 | 否 |
| `adb` | `ADB 设备` | `androidPackage` / `adbSerial` | 否 |

`path: true` 是协议声明"需要路径参数"的唯一标记（当前只有 `http`）。
保存时按这个标记决定是否保留 `healthPath`：非路径型协议不会留下上一次的路径。

**约束**：`probeType` 必须属于该 `kind` 在 `kinds[<kind>].probes` 里声明的集合，否则探活结果不可信并报警。手改 JSON 也能绕过表单，所以加载时会对账。

### 4.2 类型 `kind` / 层 `layer` / 域 `domain`

- `kind`：状态文案、图标、**默认层**与**可用探活集合**都来自 `data/dictionary.json` 的 `kinds`。
  它是一个"预设组合"，不是层本身，也不直接决定端口：端口看当前选中协议的 `port` 标记。
  不认识的 `kind` 退回默认（`web`）。**新增类型改 `dictionary.json`**（见 §7）。
- `layer`：纵向分层，可覆盖 `kind` 给出的默认层。层名与层序的**唯一真源是 `_meta.json` 的 `layerLabels`**
  （当前为 `["聚合层","公共应用层","服务层","中间件","基础设施"]`）。节点不写 `layer` 时取
  `kinds[<kind>].layer`（代码对外叫 `defaultLayer`）；写了但不在 `layerLabels` 里则报警并回落按依赖深度落层。
- `domain`：横向业务聚簇，取 `_meta.json` 的 `domainLabels`。不写则按上游辖区聚簇。

### 4.3 启停 `control`

只在 `control` 里声明，页面才出现对应按钮。**拼错键会静默失效**，所以加载时会专门校验。

三个动作：`start` / `stop` / `restart`。

- **start**：只有 `{ "script": "<路径>" }` 能让「启动」生效；写 `true` 等于没写（会报警）。`false` = 明确禁止从看板启动（外部托管 / 手机应用）。
- **stop**：`false` = 不允许从看板停止（WSL 模型、网关托管 worker）；不写或 `true` = 按 PID 强杀；`{ "script": "..." }` = 优雅停机脚本（超时兜底强杀）；可带 `note` 作按钮悬停提示。
- **restart**：`true` = 通用 stop→start；`false` = 不给重启；`{ "script": "..." }` = 专用重启命令（大模型必须走这条）。

> 能启动却停不了/重启不了会报警（`control-no-stop`），若是有意声明可忽略。

### 4.4 端口 `port` 三种写法

```jsonc
"port": { "value": 6379, "label": "Redis 端口" }            // 固定值
"port": { "file": "{{PROJECTS_ROOT}}\\X\\.env", "key": "PORT",    // 从别的工程 .env 读
          "fallback": {{PORT}}, "label": "资产库端口" }
// 不写 port = 没有端口来源（运行环境 / 规划中）
```

- `probeType` 不需要端口的（`wsl`/`node`/`adb`）必须省略 `port`，否则报警 `missing-port`。
- 从 `.env` 读时，`file` 与 `key` 都要填，可给 `fallback` 兜底。

### 4.5 三种「关系」别混

| 字段 | 含义 | 拓扑 | 启动连带 | 成环 |
|---|---|---|---|---|
| `dependsOn` | 弱依赖（对方独立可跑，只是业务上被唤到） | 画线、算复用度、进闭包、进依赖树 | **不**代为启动 | 不报错（可选依赖不致死锁；树靠 visited 自动断环，不会退化） |
| `requires` | 强依赖（一键启动先拉它，起不来中止） | 同 dependsOn | **代为启动** | 报错（error）：启动死锁——`requires` 互指，谁都起不来 |
| `related` | 业务关联（双向、只展示） | 不画线 | 不启动 | **允许** |

- 写法：`["idA","idB"]` 或 `[{"id":"idA"}]`。引用的 id 必须存在，否则报警。
- **运行环境卡不写进 `dependsOn` / `requires`**：`node`（Node 服务器）只被各服务**复用**来承载进程，
  不是业务依赖——把 `node` 写进 `dependsOn` 会让分层图凭空长出一堆没有业务语义的蓝线。
  要表达「跑在哪个运行时」用卡片自己的 `probeType` / `kind`；写错了会报 `runtime-as-dependency` 告警。
- `related` 只写一侧即可，平台会双向补全；成员卡 ↔ 点云建模这种互为上下游的**业务协作**必须用 `related`——它表达"同一业务对象被几端共同消费"，不是谁依赖谁。写成 `dependsOn` 会把对等关系塞进依赖树当硬父子，且双向 `dependsOn` 在树里只会单向嵌套，既不真也不准；`related` 不进拓扑、允许成环。
- **同一个 id 不要同时写进 `dependsOn` 和 `requires`**：`requires` 已经在拓扑、穿透、启动计划里算过一遍（`graph.js` 会去重，不会多画线），重复只是让"弱依赖"这一栏说谎——写进 `dependsOn` 的意思是"没它也能起"，写进 `requires` 的意思是"一键启动先拉它"，两句话不可能同时成立。2026-12 清理过一轮（16 张卡 17 条边），只保留更强的那一侧。

### 4.6 日志 `logs`

- 自有日志：`{ "label": "应用日志", "path": "E:\\…\\app.log" }`，**路径必须是绝对路径**（相对路径在平台 CWD 下解析，等于写了个猜不到的地方）。
- 引用别人：`{ "service": "qwen3-8b-awq" }` —— 标签和路径都从那边取，避免抄两份导致不一致。引用不存在的服务会忽略。

### 4.7 MCP 能力 `mcp`

声明「具备可被自然语言调用的能力」：`{ "transport", "command", "args", "url", "tools", "hint", "note" }`。归一化后卡片右下角出现 🔧 角标、详情抽屉展示接入信息，只认这一份。

### 4.8 计划任务 `tasks`

由 Windows 计划任务定时驱动：`[{ "name": "...", "label": "...", "schedule": "..." }]` 或字符串简写 `"TaskName"`。**`name` 必须与计划任务名完全一致**，否则查不到运行状态（查不到如实显示「未注册」，不是错误）。

### 4.9 依赖审计 `dependencyFiles`

漏洞审计用的清单位置：`[{ "ecosystem": "pypi", "file": "...", "label": "...", "scope": "runtime" }]`。
- 生态支持 `pypi / npm / maven / gradle / go`；不写 `ecosystem` 时按文件名猜（`package.json`→npm、`pom.xml`→maven、`go.mod`→go 等）。
- 认不出的生态直接丢弃并报警。
- `dependencyMode: "binary"` 表示没有清单（MySQL / Redis / WSL 这类），不会被当成漏登记。

### 4.10 模型服务：不在静态清单里

模型生命周期**由 ModelGateWay 裁决**（显存预算、互斥都在网关侧），所以 `data/services/`
里既没有模型卡，也不该给模型写 `control` 启停脚本。网关启动模型后按 §2.2 的约定登记带
`model: true` 的运行期卡；`catalog.capabilitiesOf()` 把这类卡的启停能力标成 `'gateway'`，
详情里的「卸载」经 `POST /api/models/unload` → `gatewaymodels.unload()` → 网关 `POST /admin/models/unload`。

`src/clients/gatewaymodels.js` 只轮询 `/admin/models?brief=1` 给「加载模型」弹窗与详情显存指标用，
**不据此临时补卡片**。外部引擎（`runtime.type=external`，如 ComfyUI）由网关登记 `model: false` 的只读卡，
状态由看板按 `healthPath` 探活。

### 4.11 卡片说明 `desc`：只写事实简介

`desc` 只在详情抽屉里展示（`.detail-desc`，一段文字），是「这个服务是什么」的速览，不是设计文档，也不是变更日志。

- **写什么**（事实，200 字内为宜，硬上限 300）：是什么 / 主要能力与数据落点 / 端口真源 / 与邻居的硬边界（哪类请求归谁）。
- **不写什么**：改名与合并沿革（「原名…」）、已废弃的口径（「以前…」「不再按…」）、踩坑与实测过程、为什么这样设计的论证、里程碑（「已落地第一版」）、未落地规划与 TODO。
- **这类内容去哪**：留在本机 `docs-local/history.md`（不入库），按卡片分小节存原文与要点；公开 `docs/` 只保留当前说明与契约。
- 判据：把 `desc` 给一个没参与开发的人看，他应该能判断「该不该打开、端口在哪、边界归谁」，而不是先读到一段改名前后对比。

### 4.12 穿透声明 `needs`：透过网关要哪些模型

`dependsOn: ["ModelGateWay"]` 只说明「我会调网关」，没回答「我要网关里的什么」。
`needs` 补的就是这一层：静态卡声明它**透过网关需要的运行期登记卡 id**（模型 id）。

```json
"dependsOn": ["ModelGateWay", "PdfRender"],
"requires": ["ModelGateWay"],
"needs": ["paddleocr", "qwen3-8b-awq"]
```

约定：

- 只写模型 / 登记卡 id，**允许当前没有这张卡**：模型由网关按需加载，未加载本来就没有登记卡。
  所以 `needs` 不进 `dependsOn` 的悬空校验、不进拓扑边表、也不进 `startPlan`；
- 挂在哪一层由 `src/observe/state.js` 算：从本卡出发找到最近的一层网关类服务
  （`kind: gateway`，或当下有运行期登记卡挂在它名下的 `owner`），`needs` 挂在它的再下一层。
  **声明会顺着依赖链传播**：LanIM 不必重写 KnowledgeSearch 要的 bge 模型，
  点 LanIM 的「依赖穿透」就能看到下游声明的模型；
- 网关没起 / 模型没加载时，详情里显示灰色 id + 「所需模型 · 未登记」，这是正常状态，不是故障；
- 校验会拦三种写法（告警码 `needs-no-gateway` / `needs-self` / `needs-static-service`）：
  依赖链穿透不到网关、写了自己、把静态服务卡误写进来（后者该用 `dependsOn` / `requires`）；
- `/registry` 表单最后一项是 `needs`（逗号分隔），表格里显示「穿透需要」；
- 网关侧 `config/catalog.json` 的 `projects` 是**准入与分配策略**，
  ServiceBoard 的 `needs` 是**消费方声明**，两者不互相覆盖。

---

## 5. 完整示例

### 普通 Web 服务（固定端口 + 自托管启停）
```json
{
  "id": "redis",
  "order": 135,
  "name": "Redis 缓存",
  "kind": "cache",
  "layer": "基础设施",
  "domain": "数据存储",
  "host": "127.0.0.1",
  "port": { "value": 6379, "label": "Redis 端口" },
  "probeType": "redis",
  "dependencyMode": "binary",
  "logs": [{ "label": "Redis 日志", "path": "{{ENV_ROOT}}\\redis\\redis.log" }],
  "workDir": "{{ENV_ROOT}}\\redis",
  "startHint": "{{ENV_ROOT}}\\redis\\start-redis.ps1",
  "control": {
    "start": { "script": "{{ENV_ROOT}}\\redis\\start-redis.ps1", "timeoutMs": 30000 }
  }
}
```

### 从别的工程 `.env` 读端口的网关
```json
{
  "id": "ModelGateWay",
  "order": 30,
  "name": "模型网关",
  "kind": "gateway",
  "layer": "中间件",
  "domain": "技术中间件",
  "host": "127.0.0.1",
  "port": { "file": "{{PROJECTS_ROOT}}\\ModelGateWay\\.env", "key": "MODEL_GATEWAY_PORT", "fallback": {{PORT}} },
  "healthPath": "/health",
  "webPath": "/ui/",
  "dependsOn": ["paddleocr", "qwen3-8b-awq"],
  "logs": [{ "label": "网关日志", "path": "{{PROJECTS_ROOT}}\\ModelGateWay\\logs\\gateway.log" }],
  "control": {
    "start": { "script": "{{PROJECTS_ROOT}}\\ModelGateWay\\run-gateway.ps1", "timeoutMs": 60000 }
  }
}
```

### WSL 运行环境（自采样、不占端口）
```json
{
  "id": "wsl",
  "order": 100,
  "name": "WSL 运行环境",
  "kind": "env",
  "layer": "基础设施",
  "domain": "运行环境",
  "probeType": "wsl",
  "distro": "Ubuntu",
  "units": ["vllm", "vllm-4b", "vllm-0.6b"],
  "dependencyMode": "binary",
  "control": { "stop": false, "restart": true }
}
```

### 模型实例（由网关控制启停，不写 control 脚本）
```json
{
  "id": "qwen3-8b-awq",
  "order": 50,
  "name": "Qwen3-8B-AWQ",
  "kind": "llm",
  "layer": "基础设施",
  "domain": "模型服务",
  "host": "127.0.0.1",
  "gpu": true,
  "model": true,
  "port": { "value": {{PORT}}, "label": "vLLM 端口" },
  "healthPath": "/v1/models",
  "unit": "vllm",
  "requires": ["wsl"],
  "logs": [{ "label": "vLLM 日志", "path": "\\\\wsl.localhost\\Ubuntu\\root\\vllm.log" }],
  "startHint": "irm http://127.0.0.1:{{PORT}}/admin/models/start -Method Post -Body '{\"id\":\"qwen3-8b-awq\"}'"
}
```

### 点云链路（ScanVault.json，http 探活 + 手机端采集登记）
```json
{
  "id": "ScanVault",
  "order": 22,
  "name": "点云资产库",
  "kind": "ability",
  "layer": "服务层",
  "probeType": "http",
  "workDir": "./ScanVault",
  "port": { "file": "./web/.env", "key": "SCANVAULT_WEB_PORT", "fallback": {{PORT}} },
  "healthPath": "/health",
  "webPath": "/",
  "dependsOn": ["adb"],
  "related": ["Members", "AssetOps", "Inventory"],
  "control": {
    "start": { "script": "./web/run-homescan-web.ps1", "timeoutMs": 30000 },
    "stop": { "note": "强杀进程树；手机采集不受影响" }
  }
}
```

路径相对 `workDir` 写（`./web/...`），`workDir` 本身相对 `{{PROJECTS_ROOT}}`。这张卡的 id 与工程目录不同名
现与目录同名（`ScanVault.json` ↔ `{{PROJECTS_ROOT}}\ScanVault`）。改名分两期完成：先改卡片 id 与引用，再改物理目录与 `SCANVAULT_*` 变量；旧 `HOMESCAN_*` 仍兼容读取，`com.home.homescan` 包名保持不变以免触发手机重装。

---

## 6. 校验与排查

平台加载时做校验，**刻意不阻断页面**：问题收进 `issues`，在 `/registry` 页面以警告展示。

- **error 级**（会导致服务被跳过 / 回滚）：文件不是合法 JSON、没有 `id`、id 重复、`requires` 成环（启动死锁）、`_meta.json` 读不到。
- **warn 级**（页面照常，但要看得见）：字段不在 `FIELDS` 里（不生效）、字段类型错、`kind` 不在词表、`layer` 不在 `layerLabels`、`probeType` 与 `kind` 不匹配、依赖/关联指向不存在的 id、端口缺失、`control` 拼错键、日志引用缺失等。

> 加服务后建议去 `/registry` 看一眼 warnings：拼错字段名、依赖指错 id 这类问题都会出现在那里。
> 运行期登记卡不走 `issues`：字段白名单是 `src/services/livecards.js` 的 `CARD_FIELDS`，
> `owner` / `layer` / `id` / `ttlSeconds` 在接口写入时直接校验，错了回 400 而不是让页面悄悄不显示。

### 6.1 「端口/探活/日志待补」怎么算

顶部那张统计卡与「只看待补」过滤器共用 `src/services/servicedefs.js` 的 `gapsOf()`，
**只算这张卡真正需要、却还没填的字段**——不是对所有卡执行同一条 `!port || !logs || !healthPath`：

| 项 | 什么时候算缺口 | 什么时候不算 |
|---|---|---|
| 端口 | `probeType` 需要端口（词表 `dictionary.probes[x].port !== false`）且没有 `port` | `wsl` / `node` / `adb` 这类自采样探活按词表就不该有端口；加了反而报 `missing-port` |
| 探活路径 | 仅 `http` 探活缺 `healthPath` | `mysql` / `postgres` / `redis` / `tcp` 走协议握手或连通，根本不读 `healthPath`（见 §4.1）；表格里这几类显示的是探活方式文案，不是路径 |
| 日志源 | 没有 `logs` 且没声明"有意留空" | `planned` / `model` / 平台托管的 `asset` 卡；以及源文件里**显式写了 `logs: []`** 的卡（`wsl` 的 guest 日志见 `guide.md` §17，`adb` 的 logcat 是设备流不是文件） |

所以改这张统计卡不要去改 `views/registry.ejs` 里的 `filter`：模板只数 `s.gaps.length`，
判定口径只有 `gapsOf()` 一处。表单提交会删掉空 `logs` 数组（`buildRaw`），"显式 `logs: []`" 这个
标记只由手改文件产生，正好用来区分"确认无日志"和"还没填"。

---

## 7. 扩展词表与层（给其他项目）

新增能力**优先改数据，不要改采集/观测代码**：

- **新增类型 `kind`**：在 `data/dictionary.json` 的 `kinds` 里加一项 `{ "label", "layer", "glyph", "probes": [...], "text": {...} }`。`probes` 是该类型允许的探活集合（第一个是默认）。
- **新增探活 `probeType`**：在 `dictionary.json` 的 `probes` 里加一项 `{ "label", "hint", "port": true|false }`；真正的采集逻辑在 `src/collect/`（按 `probeType` 路由），新类型需要在采集器里加对应分支。
- **新增层 / 域**：只改 `_meta.json` 的 `layerLabels` / `domainLabels` 数组，节点改自己的 `layer`/`domain` 即可归位。

---

## 8. 常见静默失效陷阱

1. **新字段没加进 `FIELDS`**：字段写进文件但页面/采集完全不读，只报 `unknown-field`。
2. **`control` 拼错键**：`stpo`/`stop` 写成字符串 `"false"`/`start: true` 都让声明白写。
3. **`logs[].path` 用相对路径**：在平台 CWD 下解析，路径对不上还无声。
4. **`probeType` 与 `kind` 不匹配**：如大模型配 `mysql` 握手，页面照常显示但探活长期不可信。
5. **`port` 残留旧写法**：编辑时三种模式只留一种，别把 `value` 和 `env` 混着留。
6. **`dependsOn` 当启停清单**：想连带启动要用 `requires`；`dependsOn` 只进依赖树/拓扑、不代为启动。
7. **成员 ↔ 点云这种互为上下游写 `dependsOn`**：会成环报错，改用 `related`。
8. **id 与文件名不一致**：加载即报警，依赖解析按文件名（id）走，会乱。
9. **把模型卡写回 `data/services/`**：静态清单只放非模型服务；模型由 ModelGateWay 启动后经
   `/api/registry/cards*` 登记到指定 `layer`，写静态文件会被 `servicedefs` 拒绝，也不会有喇叭线。
10. **声明了 `needs` 却没在 `dependsOn` / `requires` 里写网关**：声明挂不进依赖穿透
    （`needs-no-gateway` 告警）；反过来只写 `dependsOn: ["ModelGateWay"]` 不写 `needs`，
    就只看到网关这一层，读不出「这个服务到底要哪个模型」。
11. **把 `node` 写进 `dependsOn`**：Node 服务器是运行环境复用，不是业务依赖；
    写了会报 `runtime-as-dependency` 告警，分层图上也会凭空多出一堆蓝线。
