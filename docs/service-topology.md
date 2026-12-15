# 服务拓扑与依赖树（ServiceBoard）

> 只记当前事实；沿革、分层判据与决策结论留在本机 `docs-local/`（不入库）：`history.md` / `layering-refactor.md`。
> 架构约定见 [`architecture.md`](architecture.md)；服务卡字段怎么填见 [`service-registration.md`](service-registration.md)；跨工程目录契约见 [`project-layout.md`](project-layout.md)。

依赖是**树**，不是一条链。每个服务的文件里 `dependsOn` 列出它的下游（被依赖方），
`buildTree()` 据此拼嵌套结构；同一节点被多个上游引用时只展开一次，其余标「共享」。

拓扑之外还有一档 **`related`（业务关联）**：表达"同一个业务对象被几端共同消费"，
但两端互为上下游、写进 `dependsOn` 会成环（例：成员卡存模型，资产库读成员卡，点云建模
再把资产挂到成员/物资/孪生/中控/电器名下）。它**双向补全、不进任何拓扑计算**，
只在服务详情里长出一列「关联（业务协作）」的 chip——点云建模那张卡的详情因此能直接
跳到成员信息卡、AssetOps、仓储管理，而架构图上不多一条线、
启停也不连带任何一家。

## 1. 分层结构与依赖关系

层名、层序与域名由 `data/services/_meta.json` 的 `layerLabels` / `domainLabels` 决定，每个服务只占一层一域。
层序即依赖方向：上一层只依赖下一层（业务卡直连 `rdb` 是刻意——记账、聊天不需要绕道数据调度）。
当前静态卡以 `data/services/` 为准；UIKit 仍是开发资产卡，但已设 `hidden: true` 退出架构健康图（不常态运行）：

```
聚合层     协同入口：AiButler（{{PORT}}）· LanIM（{{PORT}}）
公共应用层 公共应用：Members（{{PORT}}）· PhotoAlbum（{{PORT}}）· OnlineSchool（{{PORT}}）· YouleBox（{{PORT}}）
           OnlineDocs（{{PORT}}）· Events（{{PORT}}）· Chronicle（{{PORT}}）· NotifyService（{{PORT}}）
服务层     业务中台：AssetOps（{{PORT}}）· FinanceBook（{{PORT}}）· Inventory（{{PORT}}）· CapitalOps（{{PORT}}）
           CloudDrive（{{PORT}}）· KnowledgeSearch（{{PORT}}）· CrawlService（{{PORT}}）
           DataGovernance（{{PORT}}）· ServiceBoard（{{PORT}}，本平台）
           工具：PdfRender（{{PORT}}）· PdfToMd（{{PORT}}）· FileConvert（{{PORT}}）· ScanVault（{{PORT}}）
中间件     技术中间件：ModelGateWay（{{PORT}}）· dbproxy（6446 读写 / 6447 只读）· Mq（6380，独立事件总线 Redis，与缓存实例分开）
           DataService（{{PORT}}）· AgentBPM（{{PORT}}）· DingTalkService（{{PORT}}）· adb（5037）
基础设施   运行环境：wsl（WSL2 Ubuntu）· node（本平台进程）· nginx（80，有证书时 443）
           数据存储：rdb（3306，MySQL）· redis（6379，缓存/键值存储，独立于事件总线 6380）· vectordb（5432，PostgreSQL + pgvector）
           模型服务：网关托管的运行期登记卡（见 §3，无静态卡）
```
Skills（各工程 `SKILL.md`）与 MCP（`data/assets/` 独立配置）在 `/assets` 研发资产页登记，口径见 `docs/assets.md`；公共资产旁路带已取消，UIKit 卡只保留资产登记、不进健康图。

**依赖关系**（`dependsOn` = 弱依赖 / `requires` = 强依赖 / `needs` = 穿透声明的运行期模型）：

| 服务 | dependsOn | requires | needs |
| --- | --- | --- | --- |
| `AgentBPM` | ModelGateWay, DingTalkService, DataService | — | qwen3-4b-instruct-2507 |
| `AiButler` | AgentBPM, KnowledgeSearch, LanIM, DataGovernance, DingTalkService | ModelGateWay | paraformer-asr, qwen3-8b-awq |
| `AssetOps` | Mq, DingTalkService, Inventory, CloudDrive | — | — |
| `FinanceBook` | DataGovernance, DingTalkService, DataService | rdb | — |
| `OnlineSchool` | DataGovernance, CloudDrive, KnowledgeSearch, rdb | — | — |
| `Chronicle` | rdb, ModelGateWay | — | — |
| `CrawlService` | rdb, ModelGateWay | vectordb | qwen3-0.6b-instruct, qwen3-4b-instruct-2507, qwen3-8b-awq |
| `DataGovernance` | DataService, Mq, dbproxy | rdb | — |
| `DataService` | vectordb, Mq | rdb | — |
| `dbproxy` | — | rdb | — |
| `DingTalkService` | — | — | — |
| `Events` | DataService, DataGovernance, DingTalkService | rdb | — |
| `FileConvert` | — | — | — |
| `YouleBox` | — | — | — |
| `ScanVault` | adb | — | — |
| `Inventory` | DataService, DingTalkService | rdb | — |
| `ServiceBoard` | — | — | — |
| `KnowledgeSearch` | PdfToMd | vectordb, ModelGateWay | bge-small-zh-v1.5, bge-reranker-base, qwen3-4b-instruct-2507 |
| `LanIM` | DataGovernance, OnlineDocs, Events, DataService, DingTalkService, Inventory, AssetOps, Chronicle, KnowledgeSearch, CrawlService, ModelGateWay | Mq | qwen3-8b-awq |
| `Members` | dbproxy | — | — |
| `ModelGateWay` | — | — | — |
| `Mq` | — | redis | — |
| `NotifyService` | rdb | Mq | — |
| `OnlineDocs` | KnowledgeSearch, PdfToMd | — | — |
| `PhotoAlbum` | ModelGateWay | — | vision-clip, vision-face-detect, vision-face-embed |
| `CapitalOps` | CrawlService, DingTalkService, ModelGateWay | rdb | qwen3-0.6b-instruct, qwen3-4b-instruct-2507, qwen3-8b-awq |
| `adb` / `CloudDrive` / `nginx` / `node` / `PdfRender` / `PdfToMd` / `rdb` / `redis` / `vectordb` / `wsl` | — | — | — |

票据台账已并入 `FinanceBook`（票据账本），原 `InvoiceRecognition` 卡归档到 `data/services.bak-20261213/`；`ServiceBoard` 与 `node` / `nginx` 只以 `related` 关联，不构成启停依赖。

在线学堂（2026-12-13 调整后）：对外只暴露学堂语义，`/video/` 是“学堂视频”而非影院；视频可从本机上传，也可由爬虫侧找片下载后通过 `/video/api/videos/register` 登记归档目录。`CrawlService` 与 `ModelGateWay` 记为 `related` 的可选能力关联，不进 `dependsOn` / `needs`；练习、随堂考与阅读主链路不依赖它们。数据调度（`DataService`）从未直接登记在线学堂，花名册来自 `DataGovernance`。

成员口径（2026-12-13 调整后）：**名单/身份由 DataGovernance 二次分发**（`GET /api/members`、
`GET /api/members/overview`，底层经 dbproxy 只读口 6447 访问 `members` 库）；下游应用不再直连
Members {{PORT}}。Members 只保留档案维护、健康提醒与画像模型文件等应用能力：健康提醒经事件总线交给
Events / NotifyService 消费（IM 侧读 Events 的统一提醒端点），模型文件互调属于画像能力集成，
记在 `related` 而非 `dependsOn`。

依赖树与依赖穿透都由 `services/graph.js` 计算：`buildTree()` 拼嵌套结构，同一节点被多个上游引用时只展开一次、
其余标「共享」；`downstreamClosure()` 沿 `dependsOn` / `requires` 走到底，结果进 `state.services[].deps`。
`related`（业务关联）双向补全、不进任何拓扑计算，只在详情里长出「关联（业务协作）」chip。

## 2. 启停连带（运维惯例：启动依赖优先，停止消费者优先）

每个服务文件里有两个依赖字段，作用严格区分：

| 字段 | 含义 | 用途 |
| --- | --- | --- |
| `dependsOn` | 弱依赖：对方**能独立启动**，只是事务或业务上会被唤到（web→网关、web→数据服务）。**运行环境卡（`node`）不写在这里**：各服务只是复用它承载进程，不是业务依赖 | 画树、**依赖穿透**、批量顺序；**一键启动不会代它拉起** |
| `requires` | 强依赖：X 不在线，Y 起了也白起 | **一键启动/重启的连带**（失败即中止）、停止的影响面 |
| `needs` | 穿透声明：透过网关要哪些运行期登记卡（模型 id） | 只进依赖穿透展示（挂在网关下一层、沿链传播）；**不进拓扑、不代为启动** |

**一键启动（`start X`）**：先算 `startPlan`（`src/services/graph.js`），再按它逐个拉起，最后起 X 本身。

1. 只展开 `requires` 的传递闭包：任一失败/不可启动即中止，不留半条链路；
2. `dependsOn` 一概不代为拉起（见下"边界"）——起不来就中止的那一套只对强依赖生效；
3. 排序 = 依赖优先（被依赖的先起、同层按清单 `order`）；**网关托管的模型排在网关之后**——
   它只能由 `POST /admin/models/start` 加载，网关没起时先加载必然失败（`gatewaymodels.baseUrl()`
   与这里按同一个 id 认网关，别改成按 `kind`：`nginx` 也是 `kind: gateway`）；
4. 前置被跳过的节点不再尝试，免得起来一个半残。

`ModelGateWay` 的 `control.start.timeoutMs` 是 180s（不是代码默认的 90s）：它的 `/health` 要现算
`host.snapshot()`，冷机得先唤醒 WSL（30~110s）再读 3 个 systemd 单元，60s 的预算会把"还在冷启动"
误判成启动失败；网关本体其实秒级就绪，这段预算买的是冷机第一次探活能返回而不是超时。

卡片上点「▶」、详情里的「一键启动（含 N 个依赖）」走的是同一条接口与同一份计划，
确认框里列出这次会先拉起哪些强依赖（`GET /api/impact/:id?action=start`）。

- `stop X`：先停依赖 X 的在线消费者（远的下游先），下游不可停则整体中止。
- `restart X`：停下游 → 重启 X → 按近到远恢复下游；`wsl` 例外——强制中断里面
  的模型但**不代拉**，模型只能经网关显存预算校验启动。
- 边界：`ModelGateWay` 的 `dependsOn` / `requires` 都为空，模型通过运行期登记卡挂在它名下，不参与拓扑、不参与一键启动；
  `PhotoAlbum` 的 `ModelGateWay` 也是弱依赖。票据台账已并入 `FinanceBook`（票据账本），原 `InvoiceRecognition` 的模型需求不再单独登记。
  弱依赖全靠自己起，一键启动一概不碰。`dependsOn` 描述的是"业务上会被唤到"，不是"没它就不转"；
  顺手带起 10GB 大模型既慢又绕开网关的显存预算校验，而 OCR / 渲染 / 队列各自有独立入口，该起谁由人决定。
  `wsl` 不在 `ModelGateWay.dependsOn` 里：那条边由 3 个 WSL 模型（Qwen3）在登记卡里各自持有
  （`dependsOn: ["wsl"]`）；bge / ASR / 三个视觉切片是 Windows 侧 gateway-worker，不依赖 WSL。
- 现状速查：`KnowledgeSearch` → `vectordb` + 模型网关（两个都是强依赖：没有库既存不了也搜不了，没有网关
  则 embedding / rerank / 回答全废），模型本身由网关按需拉起，所以 PaddleOCR 与各 LLM
  不在一键启动清单里；模型可在知识库 Web 的「模型」页签手动切换：清单来自网关
  `config/catalog.json` + `GET /model-catalog`，保存时由知识库侧的 gateway-catalog 串行调
  `POST /admin/models/stop → start → bind` 换绑（网关忙或在途请求时会 409 `binding_conflict`），
  成功后才写回知识库自己的 `.env`，失败按 `restoreBinding` 回滚到原绑定；`dbproxy` → rdb（强依赖：代理只转连接，库没起来它起了也白起，
  所以一键启动会先拉起 MySQL；反过来从看板停 rdb 会先停 dbproxy——代理是库的消费者，
  先停它比留一条指着停掉的库的路由干净）。
- `PdfToMd`（{{PORT}}）是 `KnowledgeSearch` 与 `OnlineDocs` 的 `dependsOn` **弱依赖**：
  导入 PDF 时优先走它转成 Markdown；它没起或转换失败时，知识库回退本地 pdfjs-dist、
  在线文档保留原 PDF 并把原因透传到界面。两端都不写进 `requires`，一键启动不会代拉，
  只是依赖树/详情里能看到这条边。

**依赖穿透**（"选了卡片就把它依赖看到底"）：`graph.downstreamClosure()` 沿 `dependsOn` / `requires`
一路走到底，`state.services[].deps` 是 `[{id, depth}]`（`depth` 从 1 起，`requires` 里不在闭包内的补成第 1 层）。
详情抽屉的「依赖穿透」块、依赖树剪枝视图都读这一份；前端不再自己遍历图。每行标出
`强依赖 / 仅依赖 / 网关按需 / 规划中`，回答的是"点一键启动会不会先拉起它"。

`needs` 是叠在这份清单上的**穿透声明**：`state.js` 先算出每个服务"离自己最近的一层网关类服务"
（`kind: gateway`，或有运行期登记卡挂在它名下的 `owner`），再把「自己 + 链上每个下游服务」
用 `needs` 声明的模型挂到那层网关的再下一层，带 `{need:true, via, declaredBy}`。
因此上层服务不必重复声明下游要的模型：点 `LanIM` 能看到 `KnowledgeSearch` 的 bge 系列，
点 `FinanceBook` 不再展开原票据台账的 OCR 模型需求（已并入账本）。
`needs` **不进拓扑、不进 `startPlan`**；目标卡没登记时详情显示灰色 id +「所需模型 · 未登记」，
网关没起或模型没加载都属正常。校验码见 [`service-registration.md`](service-registration.md) §4.12。

## 3. 运行环境层与网关托管模型

**层名、层序、层数只由 `data/services/_meta.json` 的 `layerLabels` 决定**（当前五层：聚合层 → 公共应用层 → 服务层 →
中间件 → 基础设施）；横向域名由同文件的 `domainLabels` 决定（协同入口 / 公共应用 / 业务中台 / 工具 /
技术中间件 / 运行环境 / 数据存储 / 模型服务 / 研发底座）。
`data/dictionary.json` 的 `kinds[*].layer` 与每个服务的 `layer` 是同一套名字，对不上的服务会退回
"按依赖深度落层"，并报 `unknown-layer` 汇总。

节点落在哪一层：先看它自己的 `layer`（缺省取 `dictionary.kinds[<kind>].layer`）在 `layerLabels` 里的下标；
找不到（层被删了、或还写着旧名）就按依赖深度跑一遍，运行环境节点兜底落最后一层。因此：

- 给**某个节点换层** → 只改那个服务文件的 `layer`；
- **改名/加层/删层** → 只改 `layerLabels`（`dictionary` 与各服务里的旧层名会报 `kind-layer-stale` 或 `unknown-layer`）；
- 层数没有上限：多配一层就多一行（没人落进去时显示空层提示），配色按 `depth % 4` 循环；
- 前端不写死层名（详情默认信息块按"角色"选，见 `public/js/detail.js` 的 `ROLE_DEFAULT`）。

没有 `domain` 的服务在层内平铺；当前静态卡都已设 `domain`。域按层内职责切：服务层两簇——
「业务中台」装资产运营、账本、仓储、投资、云盘、知识库、爬虫、治理平台与 ServiceBoard；
「工具」装 PDF 渲染 / PDF 转 MD / 文件格式转换 / 语音转写 / 点云资产库。其余各层一域：
聚合层「协同入口」、公共应用层「公共应用」、中间件「技术中间件」、基础设施「运行环境 / 数据存储 / 模型服务」。

运行环境域有两个节点，都是自采样（不探端口）：

- `wsl`（`kind: env`，`probeType: "wsl"`）：`src/collect/wsl.js` 采样 vmmem 内存 + guest `free -m` + `systemctl is-active`；
- `node`（`kind: node`，`probeType: "node"`）：**平台自身**的 Node 进程，`probeNode()` 直接读 `process`
  （PID / RSS / 版本 / 运行时长），再用 `winproc` 的 netstat 快照对账端口归属（本进程监听 = ready /
  没监听 = idle / 被别人顶着 = error）。端口不写在服务文件里，读 `config/board.json`。

按 `kind` 判断"是不是运行环境"会漏掉 `node`，统一用 `probeType` 或 `present.js` 的 `isEnvKind()`。
`adb`（`probeType: "tcp"`）是宿主到手机的设备通道，按新口径归中间件的技术中间件域，不再算基础设施外设。
节点卡片上的快捷开关（`views/partials/quick.ejs`）在线显示 ■、离线显示 ▶，
全部启动/停止在顶栏。卡片右下角还可能有 **MCP 角标**（`views/partials/mcp.ejs`）：只有服务文件里写了
`mcp` 才出现，扳手 🔧 悬停时换成 ▸ 并浮出"`MCP · stdio · N 个工具`"，接入命令与工具清单在详情抽屉里。
当前 14 张卡声明了 `mcp`（AgentBPM、AiButler、AssetOps、Chronicle、CloudDrive、CrawlService、
DataService、Events、FinanceBook、Inventory、LanIM、Members、NotifyService、OnlineDocs）；百科 MCP 随工程并入 LanIM，覆盖快照留在本机 `docs-local/mcp-coverage.md`（不入库）——**靠声明，不靠扫目录**：依赖里装了
`mcp` 包或目录里有个 `mcp.example.json`，都不等于这个服务真的是 MCP server。

**网关托管模型**：服务卡 `needs` 声明到的共 10 个——`qwen3-8b-awq` / `qwen3-4b-instruct-2507` / `qwen3-0.6b-instruct` /
`paraformer-asr` / `bge-small-zh-v1.5` / `bge-reranker-base` / `paddleocr` / `vision-clip` /
`vision-face-detect` / `vision-face-embed`。平台对它们只显示状态、不自己探活——状态口径是
"网关说 `running` 即就绪"，启停一律 `POST /admin/models/{start,stop}` 交给网关裁决（显存预算 +
`gpu-llm` 互斥组 + 冷启动都在那侧），所以它们的 `control.start` 由 `startService()` 特判，
写 `control.script` 会绕开预算校验。

按运行方式分两类：三个 Qwen3 是 WSL 的 systemd 单元（`runtime.type = wsl-systemd`），
其余 7 个是 **gateway-worker**——Windows 侧独立进程，由网关 `Popen` 拉起：paddleocr 用 OCR 的 venv，
bge 两个 / ASR 共用 `{{MODELS_ROOT}}\runtime\venv-models`，视觉切片用 `{{MODELS_ROOT}}\vision\venv`。
CPU worker（三个视觉切片）`vram_mib = 0`、卡片 `gpu: false`；GPU worker（bge 两个、ASR、OCR）按实测记显存。
启动都走同一套网关裁决，显存实测偏差校验也照跑（`machine.json` 的 `desktop_baseline_mib` 随桌面实测更新）。
网关的 `/v1/embeddings`、`/v1/rerank`、`/v1/asr`、`/v1/audio/*` 在 `data.py` 里**先按 worker 的
`prefixes` 匹配**，命中就直转 worker，未命中才回落"按能力路由到 endpoint"。

**没加载的模型没有卡片**：静态清单里没有模型卡，网关只把运行中的模型登记成运行期卡片
（TTL 90s、心跳 15s，停模型后下一轮 sync 即消失，网关挂了则到期自动清），登记卡 id 等于网关注册表 id；
`runtime.type === 'wsl-systemd'` 的模型由网关在登记卡里带 `dependsOn: ["wsl"]`，
`catalog.liveRawOf()` 再补上指向 owner（ModelGateWay）的边。`runtime.type = remote` 的外部 API
（如 `aliyun-qwen`）不占本机资源，不登记卡片。网关托管模型的**启动方式**由 `present.launchOf()`
从 `/admin/models` 的 `runtime` 推导，进详情抽屉的「启动方式」格。

## 4. 各工程端口

端口真源是各服务卡的 `port`（`value` 为固定端口，`file` + `key` 为读该工程 `.env` 的动态端口，括号里是变量名）。

| 服务 | 名称 | 工作目录 | 端口 |
| --- | --- | --- | --- |
| adb | ADB 调试桥 | `{{ENV_ROOT}}\android-sdk\platform-tools` | 5037 |
| AgentBPM | agent 工作流编排 | `{{PROJECTS_ROOT}}\AgentBPM` | {{PORT}}（AGENT_BPM_PORT） |
| AiButler | AI 管家 | `{{PROJECTS_ROOT}}\AiButler` | {{PORT}}（AIBUTLER_PORT） |
| AssetOps | 资产运营 | `{{PROJECTS_ROOT}}\AssetOps` | {{PORT}}（HOME_APM_PORT） |
| FinanceBook | 票据账本 | `{{PROJECTS_ROOT}}\FinanceBook` | {{PORT}}（FINANCEBOOK_PORT） |
| OnlineSchool | 在线学堂 | `{{PROJECTS_ROOT}}\OnlineSchool` | {{PORT}}（ONLINE_SCHOOL_PORT） |
| Chronicle | 纪实 | `{{PROJECTS_ROOT}}\Chronicle` | {{PORT}}（CHRONICLE_PORT） |
| CloudDrive | 私有云盘 | `{{PROJECTS_ROOT}}\CloudDrive` | {{PORT}}（CD_PORT） |
| CrawlService | 网络爬虫 | `{{PROJECTS_ROOT}}\CrawlService` | {{PORT}}（CRAWL_API_PORT） |
| DataGovernance | 数据治理平台 | `{{PROJECTS_ROOT}}\DataGovernance` | {{PORT}}（GOV_PORT） |
| DataService | 数据调度 | `{{PROJECTS_ROOT}}\DataService` | {{PORT}}（DATA_SERVICE_PORT） |
| dbproxy | 数据库代理 | `{{PROJECTS_ROOT}}\DbProxy`（实例 `{{ENV_ROOT}}\dbproxy`） | 6446 读写 / 6447 只读（DBPROXY_PORT） |
| DingTalkService | 钉钉微服务 | `{{PROJECTS_ROOT}}\DingTalkService` | {{PORT}} |
| Events | 计划与待办 | `{{PROJECTS_ROOT}}\Events` | {{PORT}}（EVENTS_PORT） |
| FileConvert | 文件格式转换 | `{{PROJECTS_ROOT}}\FileConvert` | {{PORT}}（FILE_CONVERT_PORT） |
| YouleBox | 游乐盒子 | `{{PROJECTS_ROOT}}\YouleBox` | {{PORT}}（GAMEBOX_PORT） |
| ScanVault | 点云资产库 | `{{PROJECTS_ROOT}}\ScanVault` | {{PORT}}（SCANVAULT_WEB_PORT） |
| Inventory | 仓储管理系统 | `{{PROJECTS_ROOT}}\Inventory` | {{PORT}}（INVENTORY_PORT） |
| ServiceBoard | 服务治理运维平台 | `{{PROJECTS_ROOT}}\ServiceBoard` | {{PORT}}（真源 `config\board.json`，固定） |
| KnowledgeSearch | 知识库 | `{{PROJECTS_ROOT}}\KnowledgeSearch` | {{PORT}}（KB_PORT） |
| LanIM | 内网 IM | `{{PROJECTS_ROOT}}\LanIM` | {{PORT}}（IM_PORT） |
| Members | 成员信息卡 | `{{PROJECTS_ROOT}}\Members` | {{PORT}}（MEMBERS_PORT） |
| ModelGateWay | 模型网关 | `{{PROJECTS_ROOT}}\ModelGateWay` | {{PORT}}（MODEL_GATEWAY_PORT） |
| Mq | 事件总线 | `{{PROJECTS_ROOT}}\Mq`（事件总线 Redis 实例 `{{ENV_ROOT}}\redis-bus`，数据 `{{PROJECTS_ROOT}}\Data\redis-bus`，日志 `{{ENV_ROOT}}\redis-bus\redis.log`） | 6380（独立 Redis 实例，与缓存 6379 分开；Mq 卡启停只作用于 6380，不影响缓存） |
| nginx | Nginx 入口 | `{{ENV_ROOT}}\nginx` | 80（有证书时 443） |
| node | Node 服务器 | `{{PROJECTS_ROOT}}\ServiceBoard` | 读 `config/board.json`（固定 {{PORT}}） |
| NotifyService | 通知服务 | `{{PROJECTS_ROOT}}\NotifyService` | {{PORT}}（NOTIFY_PORT） |
| OnlineDocs | 在线文档 | `{{PROJECTS_ROOT}}\OnlineDocs` | {{PORT}}（DOCS_PORT） |
| PdfRender | PDF 渲染 | `{{PROJECTS_ROOT}}\PdfRender` | {{PORT}}（RENDER_PORT） |
| PdfToMd | PDF 转 Markdown | `{{PROJECTS_ROOT}}\PdfToMd` | {{PORT}}（PDF2MD_PORT） |
| PhotoAlbum | 电子相册 | `{{PROJECTS_ROOT}}\PhotoAlbum` | {{PORT}}（ALBUM_PORT） |
| rdb | MySQL | `{{ENV_ROOT}}\mysql\bin`（数据 `{{PROJECTS_ROOT}}\Data\mysql`） | 3306（MYSQL_PORT） |
| redis | Redis 缓存（独立于事件总线实例） | `{{ENV_ROOT}}\redis`（数据 `{{PROJECTS_ROOT}}\Data\redis`） | 6379（缓存实例；事件总线另用 6380） |
| CapitalOps | 资本投资管理平台 | `{{PROJECTS_ROOT}}\CapitalOps` | {{PORT}}（STOCK_PORT） |
| UIKit | 原生前端组件库（开发资产，`hidden: true`，不在架构健康图显示） | `{{ASSETS_ROOT}}\UIKit` | 无独立端口；由 ServiceBoard {{PORT}} 以 `/uikit-site/` 静态托管 |
| vectordb | PostgreSQL · pgvector | `{{ENV_ROOT}}\pgsql\bin` | 5432（PG_PORT） |
| wsl | WSL 运行环境 | — | 无端口（`probeType: "wsl"`） |

网关托管模型的端口：`paddleocr` {{PORT}}、Qwen3-8B {{PORT}}（`wslrelay` 转发）、Qwen3-4B {{PORT}}、
Qwen3-0.6B {{PORT}}、`paraformer-asr` {{PORT}}、`bge-small-zh-v1.5` {{PORT}}、`bge-reranker-base` {{PORT}}、
`vision-face-*` {{PORT}}、`vision-clip` {{PORT}}。它们没有静态卡，端口以网关注册表为准。

加新服务只需新建一个 `data/services/<id>.json` 并写好 `dependsOn`，平台与依赖树自动展开。
`planned: true` 的服务跳过探活、不显示启停与端口编辑按钮，状态恒为「规划中」。

**数据库代理（工程 `{{PROJECTS_ROOT}}\DbProxy`，实例 `{{ENV_ROOT}}\dbproxy`）的四条约束**（静态路由转发壳已实现：Members 与 DataGovernance 已登记依赖并经 6447 只读口分发名单；8 张业务卡仍直连 3306，未整体切流）：

1. `config\mysqlrouter.conf` 是**生成物**：`start-dbproxy.ps1` 每次启动按代理 `.env` +
   rdb 的 `.env` 重新渲染。手改它下次启动就没了；改端口/上限只改 `.env`（或 `/registry` 的「改端口」，
   写的就是同一个 `DBPROXY_PORT`）。
2. 写这份 ini **不能带 BOM**：Router 的解析器会在第一行报
   `Configuration error: Option line before start of section` 后直接退出。
   PowerShell 5.1 的 `Set-Content -Encoding UTF8` 是带 BOM 的，必须走
   `[System.IO.File]::WriteAllText(..., UTF8Encoding($false))`。
3. **`[logger]` 段必须显式写**，否则 Router 只在启动早期往 stderr 打一行
   `logging facility initialized...`，之后再也不落盘——卡片登记的日志源永远是 0 字节空文件。
   级别定在 `WARNING` 是有意的：看板每轮探活都会握手后断开，`INFO` 下每次弃连要打两条记录，
   几天就把真故障冲走；启动期的报错另接在 `logs\mysqlrouter.console.log`（stderr）。
4. **不要加 `--disable-rest`**：该选项只在 `-B/--bootstrap` 下合法，静态路由带上它
   会 `Error: Option --disable-rest can only be used together with -B/--bootstrap` 后退出
   （此时端口一个都没起，脚本只会报"启动超时"）。静态路由本来就没有 REST 插件可禁。

被管理工程的模块级索引见各工程 `AGENTS.md`；票据台账已并入 `{{PROJECTS_ROOT}}\FinanceBook`。

## 5. 入口代理（Nginx，`*.lan`）

可选入口，不是单点：它挂了业务照旧走 `127.0.0.1:{{PORT}}` 与各自端口。一个服务一个子域名，
`server_name` 直转回环端口，不跨服务挂路径前缀（前缀会让应用改一遍静态资源 / cookie / 重定向）。

| 文件 | 作用 |
| --- | --- |
| `{{ENV_ROOT}}\nginx\conf\nginx.conf` | 全局设置 + default_server：`/health` 直接 200，别的 Host 404 |
| `{{ENV_ROOT}}\nginx\conf\sites\services.conf` | **生成物**：`data/services/*.json` 里声明了 `webPath` 的服务 + `config/board.json` |
| `scripts\control\gen-nginx-sites.js` | 生成上面那份（`--out` / `--suffix` 可覆盖） |
| `scripts\control\start-nginx.ps1` | `start` 幂等、`stop` 走 `nginx -s quit`、`reload` / `test` 先重算再 `nginx -t` |

```powershell
.\scripts\control\start-nginx.ps1 start      # 没跑就拉起，已在跑则重算站点后 reload
.\scripts\control\start-nginx.ps1 status
.\scripts\control\start-nginx.ps1 test       # 只生成 + nginx -t，不碰进程
```

加一个带页面的服务：在 `data/services/<id>.json` 写 `"webPath": "/"`，重跑 start / reload 就多出
`<id>.lan`——端口只从清单折算，不抄第二份。DNS 只用一条通配：AdGuard Home 里
`*.lan → 192.168.1.18`（看板所在机的局域网地址；写 127.0.0.1 只有本机解析得到）。
TLS：`mkcert` 签 `*.lan`，证书放 `{{ENV_ROOT}}\nginx\conf\certs\lan.pem` + `lan-key.pem`，
生成器检测到就自动加 443、80 改 301；没有证书只开 80。上游业务端口继续只监听回环。
签证书与信任（手机 / 其他设备要单独装一次 `rootCA.pem`，否则浏览器不认）：

```powershell
mkcert -install
mkcert -cert-file {{ENV_ROOT}}\nginx\conf\certs\lan.pem -key-file {{ENV_ROOT}}\nginx\conf\certs\lan-key.pem "*.lan" lan
.\scripts\control\start-nginx.ps1 reload
```

类型是 `proxy`（入口代理），别写成 `gateway`：详情页会给 `kind: gateway` 挂「加载模型」按钮，
而且状态文案会变成"模型已加载"。80 被 System / IIS 占着时 `start` 会报出占用方 PID：
腾占用方，不要因此改业务端口。