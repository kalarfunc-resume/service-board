# 研发资产：开发资产 / Skills / MCP

> 2026-12-13 更新。本文是 `/assets` 研发资产登记页的契约，只读接口在 `GET /api/assets`。
> 公共资产旁路带已取消：这些资产不构成分层、不进架构健康图。
> 分层总口径见 [`README.md`](README.md)，运行时服务卡字段见 [`service-registration.md`](service-registration.md)。

## 1. 为什么单独登记

五层（聚合 → 公共应用 → 服务 → 中间件 → 基础设施）描述的是**运行时调用链**：谁在网络上调谁。
但下面三类东西不在这条链上：

- **开发资产**是 `{{ASSETS_ROOT}}` 下的独立 git 仓库：UIKit 这类组件库是构建期被 import / 静态内联的编译期资产（demo 站由 ServiceBoard 以 `/uikit-site/` 静态托管，不再是独立进程），MetaProject 这类规约资产是团队级文档单一真源，两者都不是普通 Web 服务；
- **Skills** 是「这类事该怎么做」的提示词资产，落在各工程的 `SKILL.md`，由 AI IDE 读取；
- **MCP** 是把服务能力暴露给 AI 客户端的工具声明，它挂在服务卡上，但本身不是服务。

把它们塞进任一层都会污染「每个服务只属于一层一域」的口径，因此只做**研发资产登记**：
不进启动链、不算影响面、不参与级联启停、不占运行时五层，也不再单列旁路带。

系统定位随之从「智能服务集群运维平台」扩展为**本机服务与研发资产治理平台**：前者管运行时，
后者管编译期与 AI 能力资产。平台名（浏览器标题、桌面快捷方式）暂沿用既有文案，避免与已固化
的外部引用点脱节——定位与平台名是两件事，不要混为一谈。

## 2. 三类资产的真源

| 类目 | 唯一真源 | 聚合方式 | 不在真源内的典型误判 |
|:--|:--|:--|:--|
| 开发资产 | `assetsRoot`（`{{ASSETS_ROOT}}`）下每个含 `.git` 的目录 | 扫仓库根，元信息优先取 `package.json`、退回 README 标题与首段引述 | MetaProject 没有服务卡，靠服务卡扫会永远漏掉它 |
| Skills | 各工程 `skills/<id>/SKILL.md`（兼容历史单数 `skill/`）、`.codebuddy/skills/<id>/SKILL.md` 的 YAML front matter | 扫 `projectsRoot`（`{{PROJECTS_ROOT}}`）与 `assetsRoot`（`{{ASSETS_ROOT}}`）两个根的直接子目录，按 id 去重；MetaProject 规约资产迁到 DevAssets 后仍被收口 | `node_modules` / `.venv` / 插件市场里自带的 SKILL.md 不算项目资产 |
| MCP | `data/assets/mcp.json`（按服务 id 索引） | `src/assets/config.js` 读入 → `contract.js` 归一化 → 资产页消费 `service.mcp` | 服务卡里残留的 `mcp` 只兼容未迁移的运行期卡；依赖里有 `mcp` 包或有 `mcp/` 目录但没登记，都不算 |

**看板不维护第二份清单**。`src/assets/scanner.js` 是唯一聚合点，`/assets` 页面与
`GET /api/assets` 共用它的 `snapshot()`，避免出现「页面说 18、接口说 20」。

Skills 的 front matter 只解析 `name` / `description` / `version` / `tools` 四种写法
（`key: value`、`key: [a, b]`、`key:` + `- item`），不引 YAML 库；解析失败时仅用目录名兜底，
不让一个坏文件打断整次扫描。

MCP 工具数只认声明，不靠扫目录猜；`node scripts/tools/mcp.js scan` 生成的全局覆盖快照留在本机
`docs-local/mcp-coverage.md`（不入库）。本页是同一批数据的「可按服务筛选的全量视图」，
服务卡片上的 🔧 角标仍是单服务快捷入口。

## 3. 页面与接口

三个类目是**二级菜单、独立路由**，不是页内 tab。共用 `views/assets.ejs`，路由传 `kind`
决定渲染哪张表：

| 二级菜单 | 路由 | `kind` | `active` |
|:--|:--|:--|:--|
| 开发资产 | `/assets` | `devAssets` | `assets` |
| Skills | `/assets/skills` | `skills` | `assetsSkills` |
| MCP | `/assets/mcp` | `mcp` | `assetsMcp` |

每页服务端直出一张表，`public/js/assets.js` 只做关键字筛选；没有页内切换状态，三个地址
可直接深链、刷新、分享。顶部统计条三页共用，给全局概览。开发资产表另有「静态网站」列：
带 `webPath` 的资产卡会显示静态启动链接，UIKit 指向看板自身托管的 `/uikit-site/`。

- `GET /api/assets` → `{ ok, generatedAt, projectsRoot, assetsRoot, devAssets, skills, mcp, totals, issues }`，
  `Cache-Control: no-store`，便于第三方工具直接消费。
- 阉割版面板（`config/board.json` 的 `lite` 段）不暴露研发入口：三个路由都重定向回首页，
  导航项也不渲染。

## 4. 改哪里

| 要改什么 | 动哪里 | 要不要重启 |
|:--|:--|:--|
| 新增 / 移除开发资产 | 在 `assetsRoot` 下 git clone / 删除一个含 `.git` 的目录 | 不用，每次扫描读盘 |
| 新增 Skill | 在工程的 `skills/<id>/` 或 `.codebuddy/skills/<id>/` 放 `SKILL.md` | 不用，每次扫描读盘 |
| 新增 MCP 声明 | `data/assets/mcp.json` 的 `services` 下加一个以服务 id 为键的对象 | 不用，每次请求重读 |
| 改扫描范围 / front matter 解析 | `src/assets/scanner.js` | 要（`src/` 启动时读一次） |
| 改页面结构 / 样式 | `views/assets.ejs`、`public/css/assets.css`、`views/partials/styles.ejs` | 不用（刷新即生效） |
| 改开发资产根目录 | `data/services/_meta.json` 的 `assetsRoot`（同时维护 `envRoots`），同步 `server.js` 的 `/uikit`、`/uikit-site` 静态托管与服务卡 `workDir` | 要（`server.js` 启动时读一次） |
| 改平台名 | `data/services/_meta.json` 的 `title` | 不用，但桌面快捷方式等外部引用点要同步重建 |
