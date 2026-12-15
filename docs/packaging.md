# 打包为应用（Packaging）

> 把一张服务卡 + 它的依赖闭包 + 它借用的模型能力，打成一个**可独立运行的 Windows 安装包**。
> 目标机器解压后运行 `install.ps1` 即完成：模型引擎与权重落地、WSL 运行时导入、
> 端口冲突检测 / 自动分配、`.env` 改写、npm / pip 依赖安装、桌面快捷方式；
> 双击快捷方式启动**只显示这些服务的阉割版运维面板**。

入口在服务详情抽屉的「打包为应用」按钮（`public/js/package.js`）。
平台自身（{{PORT}}）不提供改端口入口；这里配置的是**安装包在目标机器上的面板端口**。

**一条硬规则：借用了模型网关能力时，打包 worker / WSL / 模型，不打包 ModelGateWay。**
网关的模型注册、显存准入、控制台都不迁移；包里只有能力本体和一层薄路由
（`runtime/router.js`），让消费者仍然连 `127.0.0.1:{{PORT}}`，安装后不依赖网关进程。

---

## 1. 一次打包发生什么

```
服务卡 + 依赖闭包 + 能力卡勾选的模型
   │  src/packaging/plan.js（闭包 / 端口契约 / 卡片改写 / 引擎解析）
   ▼
安装清单 app.json + 改写后的服务卡
   │  src/packaging/build.js（复制服务与 worker、导出 WSL rootfs、生成脚本）
   ▼
data/packages/<服务id>-<版本>-<时间戳>.{zip|tar}
   │  拷到目标 Windows 机器，解压
   ▼
install.ps1 → 建 venv / 导入私有 WSL 发行版 / 写 router.json / 分配端口 / 装依赖
   ▼
run.ps1 → 拉起引擎与路由 → 启动阉割版面板 → /api/control/all/start → 打开浏览器
```

含 WSL 引擎时产物是 **`.tar`**（`Compress-Archive` 撑不住 GB 级单文件），
不含引擎时仍是 `.zip`。下载接口同时接受两种扩展名。

### 依赖闭包

| 边 | 默认 | 说明 |
|---|---|---|
| `requires`（强依赖） | **总是带上** | 起不来就用不了 |
| `dependsOn`（弱依赖） | 勾选「包含弱依赖」才带 | LanIM 这类会拖进大半个平台，默认不带 |

闭包里**不能迁移**的服务不会静默丢掉：进 `excluded`，并在预览、`app.json`、`安装说明.txt`
里写明理由和 `requiredBy`。改写后的服务卡会删掉指向它们的 `dependsOn / requires / related`。

`ModelGateWay` 是特例：它不进 `excluded`（会被误读成"缺外部依赖"），而是进 `replaced`，
标注「由包内 worker / WSL 引擎与本地路由替代」；指向它的边直接从迁移卡里删掉。

### 不能作为打包目标的类型

| 类型 | 理由 |
|---|---|
| 模型卡（`model: true` / `llm` / `worker` / `model` / `image`） | 它本身就是被打包的能力，不是要打包的应用 |
| 运行环境 / 外设（`env` / `node` kind，`wsl` / `node` / `adb` 探活） | 没有可迁移的工程目录 |
| 工程在 `projectRoot`（默认 `{{PROJECTS_ROOT}}`）之外 | MySQL / Redis / Nginx / pgvector 这类环境二进制 |
| 没有 `control.start.script`，或脚本在工程目录外 | 迁移后无法一键运行，且脚本会指向旧机器 |
| `planned` / 运行期登记卡（`dynamic`） | 没有正在运行的实体 |

---

## 2. 能力卡声明：打包哪些模型

服务卡的 `models` 字段是**打包勾选列表的唯一真源**，也是这张卡的能力边界：

```json
{
  "needs": ["paddleocr", "qwen3-0.6b-instruct"],
  "models": {
    "note": "OCR 是硬需求；小模型只用于 AI 纠错",
    "required": ["paddleocr"],
    "optional": [
      { "id": "qwen3-0.6b-instruct", "label": "轻量抽取", "why": "显存可控", "recommended": true }
    ]
  }
}
```

- `required`：**不可取消**，取消会被后端 400 拒绝；
- `optional`：可勾选，`recommended` 预勾（默认选择 = `required` + `recommended`）；
- 声明范围**允许大于 `needs`**（`needs` 是本机当前实际依赖，`models` 是应用能接受的上限）；
- 反过来，`needs` 里没被声明的模型会被记一条警告，且**打包时不可选**；
- 没写 `models` 的服务退回旧行为：勾选列表 = `needs` 全集，全部必需。

契约校验在 `src/services/model/contract.js` 的 `normalizeModels()`，勾选闭环在
`src/packaging/engines.js` 的 `collect()`——界面不显示的模型，直接调 API 也塞不进来（400）。

### 当前 9 张卡的声明

| 服务 | 必需（随包必带） | 可选（勾选） |
|---|---|---|
| KnowledgeSearch | `bge-small-zh-v1.5`、`bge-reranker-base` | 三档对话模型（4B 推荐） |
| PhotoAlbum | `vision-clip` | `vision-face-detect`、`vision-face-embed`（推荐） |
| AiButler | `paraformer-asr` | 三档对话模型（8B 推荐） |
| LanIM / CapitalOps / CrawlService / AgentBPM | — | 各自声明的三档对话模型（各自推荐档不同） |
| Chronicle | — | —（只依赖 rdb 与 ModelGateWay，不依赖运行期模型） |

> 原票据台账已并入 FinanceBook（票据账本），独立 `InvoiceRecognition` 卡与 OCR / Qwen3-0.6B 打包声明一并归档；
> 若 FinanceBook 后续要在安装包里带 OCR 能力，再在它自己的 `needs` 里声明。别的卡也一样——列表里看不到，就装不进包。

---

## 3. 包内模型引擎

`engines.js` 按 `runtime.type` 把选中的模型归成三类：

| kind | 运行方式 | 随包内容 | 端口 |
|---|---|---|---|
| `win-worker` | Windows `python -m <module>`，自带 `/health` | 切片代码 + 权重 + `requirements.txt` | 安装时分配（原值优先） |
| `wsl-vllm` | WSL systemd 单元（vLLM，OpenAI 兼容） | `/opt/venv` + 权重 → rootfs.tar | 单元里写死（{{PORT}}/{{PORT}}/{{PORT}}） |
| `wsl-comfyui` | WSL systemd 共享引擎（图象 / 视频 / 换脸 / 超分） | `/opt/venv-img` + `/opt/src/ComfyUI` + 按 workflow 精确定位的权重 → rootfs.tar | {{PORT}} |

关键取舍：

- **venv 不跨机复制**：Windows worker 在安装机上按 `requirements.txt` 重建；WSL 的 venv 在
  rootfs 镜像里（它是 Linux 文件系统的一部分）。
- **Windows 权重按路径收集**：`weight_dir`、`runtime.env` 里指向磁盘的路径，以及
  `runtime.python` 反推的家目录下 `models / cache / official_models`；`venv / site-packages`
  等目录跳过（PaddleOCR 的家目录里两者混在一起）。父子路径去重，避免同一份模型复制两遍。
- **WSL 权重按 workflow 精确取文件**：`unet / clip / vae / checkpoint / upscale_model`
  分别落 `diffusion_models / text_encoders / vae / upscale_models`；换脸额外带
  `insightface / facerestore_models / nsfw_detector`。不整盘搬 `/opt/models/image`（本机 50G，
  大半是别的模型的冗余权重）。
- **rootfs 自带发行版**：`build.js` 调 WSL 里的 `tar` 导出 `/bin /etc /lib /sbin /usr /var`
  + 勾选引擎的目录；`install.ps1` 用 `wsl --import <appId>-runtime` 导入成私有发行版，
  写 `/etc/wsl.conf` 打开 systemd。目标机器已有的 Ubuntu 不受影响，卸载时 `--unregister`。

### 包内路由（不是网关）

`runtime/router.js` 零依赖 Node 程序，监听 `127.0.0.1:{{PORT}}`（被占用时顺延并改写消费者 `.env`
里显式写死的地址），按最长路径前缀把请求分发给对应引擎：

```
/v1/audio,/v1/asr  → asr worker        /v1/ocr,/ocr        → PaddleOCR
/v1/embeddings     → bge embed         /v1/rerank          → bge rerank
/v1/chat,/v1/models→ vLLM              /v1/images,/v1/videos → ComfyUI
```

同一能力有多个模型时按请求体的 `model` 字段选，没带则走第一个（推荐档）。
它没有模型注册表、显存准入与控制台——那些仍归 ModelGateWay，这个包不迁移。

> **边界**：当前 11 张服务卡没有 `image / video` 模型的 `needs`，实际包里不会出现
> `wsl-comfyui` 引擎。引擎的解析 / 权重 / 镜像 / 启停已按同一约定支持，但网关把
> OpenAI `/v1/images/generations` 翻成 ComfyUI `/prompt` 的协议适配层没有迁移；
> 若以后给某张卡声明图象模型，需要同步补这一层，或直接按 ComfyUI 原生 `/prompt` 调用。

---

## 4. 包结构

```
<服务id>-<版本>/
├── app.json              安装清单（服务、端口契约、engines、router、外部依赖、警告）
├── install.ps1           一键安装
├── run.ps1               一键运行
├── uninstall.ps1         卸载（含 wsl --unregister）
├── 安装说明.txt
├── board/                阉割版面板（ServiceBoard 运行副本）
│   ├── server.js / start.ps1 / package.json / node_modules
│   ├── src/ views/ public/
│   ├── config/board.json       host=127.0.0.1，port=安装时改写，含 lite 段
│   └── data/services/          只有本包服务的卡 + _meta.json + dictionary.json
├── services/<id>/        各工程文件（日志 / 缓存 / .git / node_modules 默认不进包）
├── resources/engines/<切片>/   Windows worker 代码 + weights/ + requirements.txt
├── runtime/
│   ├── router.js / router.json  包内能力路由（安装时写端口）
│   ├── wsl/rootfs.tar           WSL 私有发行版镜像（needsWsl 时才有）
│   └── engines.json             安装时生成：引擎端口 / Python / WSL 单元 / ready 状态
└── skipped-files.json    被跳过的文件与理由（有跳过项时才生成）
```

面板是**完整代码副本**，但 `data/services/` 里只有迁移过来的服务；`appinfo.js` 读
`board/config/board.json`，`lite` 段让导航隐藏「服务注册 / 依赖清单」，`/registry` 与
`/deps` 直接 302 回首页。它和平台自身（固定 {{PORT}}）是两套独立进程，互不影响。

### 默认不进包的东西

`files.js` 统一判定，预览体积与实际复制共用同一套规则：

- 目录：`.git`、`logs`、`node_modules`（勾「打包 node_modules」才带）、`__pycache__`、
  `.venv` / `venv`、`.gradle`、`.idea` / `.vscode`、`coverage`；
- 文件：`*.log`、`*.ndjson`、`*.zip / 7z / rar / tar / gz`、`*.pyc`、`*.pdb`、`*.tmp / bak / swp`；
- `.env` 默认不带（`.env.example` 一定带）；库层即使收到 `includeEnv: true`，也要本机显式设
  `BOARD_PACKAGE_INCLUDE_ENV=1` 才生效（HTTP 层不接受这个参数）；
- **业务数据 `data/runtime/`**（上传、SQLite、导出、APK、`oauth-jwt.key` / `oauth_clients.json`）默认**不进包**，
  勾「随包携带业务数据」（`includeData`）才带。分发安装包的常态是部署一套干净环境，
  整环境搬迁才显式勾选；它和 `includeEnv` 是两回事：后者只管 `.env` 里的密钥，挡不住数据；
- 服务源码单文件超过 256MB 跳过（记进 `skipped-files.json`）。**注意**：这条只管服务工程文件，
  权重走 `engines.js` 的独立通道，不受 256MB 限制——这正是"带模型进包"的例外；
- **包中包**：目录里同时有 `app.json` + `install.ps1` + `run.ps1`（打包产物三件套）时整棵跳过——
  那是解开或安装过的应用副本，二次进包每套一层路径就长一截，结局是 `Compress-Archive` 撞
  MAX_PATH、整包打不出来；
- **压缩前预检**：按暂存目录的实际长度扫一遍包内路径，超过 255 字符直接失败并列出前 3 条，
  不再等几十秒复制全做完才在 91% 报一句看不懂的压缩失败；
- **构建产物目录 `build/`**：只有能确认它是构建输出时才跳过——父目录有
  `build.gradle(.kts)` / `settings.gradle(.kts)` / `pom.xml` / `gradlew`，或目录内有
  `intermediates / outputs / generated / kotlin` 子目录。名字本身不算判据。
  这条是为了绕开 `Compress-Archive` 的 MAX_PATH 限制（Android `app/build/intermediates/...`）。

> 已知例外：面板自身的 `src/logs/` 是源码模块，不是生成物；复制面板时用 `keepDirs: ['logs']` 放行。
>
> 面板的 `data/logrules.json` **不随包**：它是按源机器日志绝对路径登记的解析调参数据，到新机器必然对不上，
> 还会把旧机器的 `{{PROJECTS_ROOT}}` 路径带进包。缺这个文件时日志页按「全部自动识别」处理。

---

## 5. 端口策略

服务卡里的端口契约只有两种：

| 写法 | 安装时 |
|---|---|
| `port.file` + `port.key`（各工程 `.env` 的惯例） | 可重新分配：写进新机器的 `.env` |
| `port.value`（写死） | 不能改；目标机器被占用时告警，需人工腾端口 |

安装参数：

```powershell
.\install.ps1 [-InstallDir <路径>] [-BoardPort <端口>] [-BasePort <端口>] [-Force] [-SkipDeps] [-NoShortcut] [-StartNow]
              [-SkipEngines] [-WslDistro <名字>] [-RouterPort <端口>]
```

- `-BoardPort` 省略：从 {{PORT}} 起找空闲端口；显式指定且被占用时**直接失败**（不静默换，免得书签对不上）。
- `-BasePort` 省略：优先沿用各服务原端口，冲突时向后顺延；
  指定后所有服务从该端口开始顺序分配。
- 分配前先取一次 `Get-NetTCPConnection -State Listen`：Windows 允许 `0.0.0.0` 已监听时
  再绑 `127.0.0.1`，只靠 bind 探测会误判空闲。
- `-RouterPort` 默认优先 {{PORT}}（消费者默认地址）；被占用时顺延并改写消费者 `.env` 里
  显式写死的 `*_GATEWAY_URL / LLM_BASE_URL / ASR_BASE_URL / OCR_*` 等键，
  `RENDER_BASE_URL / MCP_BASE_URL` 这类非模型地址不会被误伤。
- WSL 引擎的端口写在镜像里的 unit 中，安装脚本只检测冲突并告警，不擅自改 unit。
- 结果写 `<安装目录>\port-map.json`：原端口、新端口、引擎端口、WSL 发行版名、固定端口告警都在里面。

`extraFields` / `linked`（指向**别的服务**的端口，比如业务卡的
`OCR_SERVICE_PORT → 网关 {{PORT}}`）不会按"自己监听"来分配；勾了模型引擎时它们由包内路由接管，
迁移卡片里这两类字段会被移除并在预览里给出提示。

---

## 6. 安装与运行

```powershell
# 安装（默认 %LOCALAPPDATA%\ServiceBoardApps\<服务id>）
.\install.ps1
.\install.ps1 -InstallDir "D:\Apps\FinanceBook" -BoardPort {{PORT}}
.\install.ps1 -BasePort 30000 -Force
.\install.ps1 -SkipEngines                 # 只落地文件，运行时手工准备
.\install.ps1 -WslDistro "inv-runtime"     # 指定私有发行版名

# 运行（桌面快捷方式等价）
.\run.ps1
.\run.ps1 -BoardOnly     # 只开面板，不自动启动服务
.\run.ps1 -NoBrowser
```

`install.ps1` 的顺序：复制安装目录 → 分配服务端口 → 生成 / 改写 `.env` →
**建 worker venv / pip 依赖 / 导入 WSL 镜像 / 启动 systemd 单元** → 写
`runtime/engines.json` 与 `runtime/router.json`（OCR 的 `PADDLEOCR_IMAGE_ROOTS` 按目标机重算：
保留真实存在的原根目录、补上消费者自己的 `data\runtime\uploads`、剔除打包机带来的死路径）→ 改写
`board/data/services/_meta.json` 的 `projectsRoot` 与 `board/config/board.json` 的 `port`
→ 装服务依赖 → 写 `port-map.json` → 建桌面快捷方式。

`run.ps1`：先按 `engines.json` 拉起未就绪的引擎（Windows worker 起进程，WSL 起 unit）并探活 →
拉起 `router.js` 并等 `/health` → 面板没在跑就新开窗口执行 `board/start.ps1` →
等 `/api/catalog` 就绪 → 打开浏览器 → 调 `POST /api/control/all/start`
（面板按依赖顺序串行启动，单个服务失败不影响其它服务）。

### 依赖安装

| 运行形态 | 安装动作 |
|---|---|
| Node（有 `package.json`） | 有 `dependencies` 且没打包 `node_modules` 时执行 `npm install --omit=dev` |
| Python（`requirements.txt`） | `python -m pip install -r requirements.txt` |
| Go（`go.mod`） | 不构建；要求目录里已有可执行文件（安装时提示） |
| Windows worker 引擎 | 安装机上建 `venv`，按切片 `requirements.txt` 装依赖；权重已在包里 |
| WSL 引擎 | `wsl --import` 私有发行版 + `systemd=true` + `systemctl start <unit>`；venv 与权重已在镜像里 |
| 未识别 | 不装依赖，只提示确认启动脚本可用 |

`-SkipDeps` 跳过服务依赖安装；`-SkipEngines` 跳过引擎运行时（文件仍落地，便于离线分发再手工补）。
引擎自检失败不算安装失败：记进 `engines.json.failures` 并在结尾列出，`run.ps1` 启动时跳过。

---

## 7. 不随包迁移的东西

- **ModelGateWay 本体**：不打包；能力由包内 worker / WSL 引擎 + 路由替代（`replaced`）；
- **外部环境**：MySQL / Redis / pgvector / Nginx / ADB 等，进 `excluded`；
- **计划任务**：`tasks` 不迁移，安装后需在目标机器重新注册；
- **MCP 声明**：`command / args` 指向旧机器路径，默认移除（页面上的 🔧 角标会消失）；
- **预热配置**：依赖旧机器网关，移除；
- **密钥**：默认不带 `.env`；安装时从 `.env.example` 生成并写端口，其余键需手工补
  （`安装说明.txt` 会写明这一点）。确需连密钥一起迁移时，由本机操作者设
  `BOARD_PACKAGE_INCLUDE_ENV=1` 后从库层打包（HTTP 接口没有这个开关），并自行保管包文件。

---

## 8. HTTP 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/packages/preview?id=…&includeWeak=1&bundleDeps=0&includeData=0&models=<JSON>` | 预览闭包、模型勾选、引擎、排除项、端口、体积（只读） |
| POST | `/api/packages` | 建打包任务，body 同上 + `models: {服务id:[模型id]}`，返回 `{job}`（202） |
| GET | `/api/packages/jobs/:id` | 任务进度：`queued / running / done / failed`、`progress`、`stage`、`downloadUrl` |
| GET | `/api/packages` | 已生成的 `.zip` / `.tar` 列表 + 正在跑的任务 |
| GET | `/api/packages/download/:name` | 下载包（文件名白名单校验，含 `.tar`） |
| DELETE | `/api/packages/:name` | 删除包 |

`models` 省略时用每张能力卡的默认选择；传了就按勾选重算引擎闭包，越界返回 400。

任务队列在内存里，并发固定 1（两个大工程同时复制会互相拖慢、容易撞文件占用）。
进度百分比来自复制字节数 / 预览估算字节数；压缩阶段是幂等的 91~97%。

产物统一落 `data/packages/`（gitignore）。

---

## 9. 自检

```powershell
# 计划：闭包 / 能力卡 / 引擎 / 端口契约
node -e "require('./src/packaging/plan').buildPlan({id:'KnowledgeSearch'}).then(p=>console.log(p.engines.map(e=>e.key+':'+e.models),p.replaced.map(r=>r.id)))"

# 构建：无 WSL 的小包（有 WSL 的包要导出数 GB rootfs，别在自检里跑）
node -e "const p=require('./src/packaging/plan'),b=require('./src/packaging/build');(async()=>{const plan=await p.buildPlan({id:'Chronicle'});console.log((await b.buildPackage(plan,{jobStamp:'selftest'},()=>{})).file)})()"

# PowerShell 语法（打包出来的脚本必须 0 error；模板 BOM 由 build.js 负责）
$errs=$null; [System.Management.Automation.Language.Parser]::ParseFile('<解压后的 install.ps1>',[ref]$null,[ref]$errs); $errs.Count
```

包内脚本的几条固定约束：

1. `.ps1` 模板统一由 `build.js` 的 `copyPsTemplate()` 补 UTF-8 BOM（PowerShell 5.1 无 BOM 时按 ANSI 解析，
   中文注释会变乱码甚至语法错误）。
2. 复制面板时 `keepDirs: ['logs']`：`board/src/logs/` 是源码模块，不按"日志生成物"跳过。
3. 端口空闲探测先取 `Get-NetTCPConnection -State Listen`，只靠 bind 探测会漏掉 `0.0.0.0` 上的监听。
4. 依赖闭包默认不带 `dependsOn`，只有勾「包含弱依赖」才展开。
5. `runtime/router.js` 里禁止写模型注册 / 准入逻辑：它只做路径分流，否则就变成又打包了一个网关。
