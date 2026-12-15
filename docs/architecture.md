# 架构约定（ServiceBoard）

> 只记当前判据与代码归属。沿革、重构盘点、方案取舍与带时间戳的快照留在本机 `docs-local/`，不入库。
> 规模与依赖方向由 `node scripts/tools/audit-structure.js` 现算，本文不留数字快照。

## 1. 三层职责

| 层 | 职责 | 不做 |
| --- | --- | --- |
| Model | 字段契约、归一化 / 校验、读写 `data/` 与 `config/`、纯领域算法（拓扑、端口、能力推导） | 不碰 HTTP `req/res`，不传字符串给终端，不拼 HTML |
| View | 把算好的数据渲染成 HTML / DOM | 不查数据，不算统计，不做表单校验 |
| Controller | 解析入参 → 调 Model / Service → 组织响应与状态码 | 不落盘，不起进程，不写业务分支 |

本项目是 Express + EJS + 原生 JS，没有 ORM 也没有框架 DI；“M”由契约、仓储、校验三段组成，分别在 `src/services/model/contract.js`、`repo.js`、`validate.js`。

## 2. 领域归属

- `core/`：平台底座（root / appinfo / guard / serviceauth / selfrestart / controller / wrap）。
- `services/`：服务清单与契约（catalog / graph / labels / paths / servicedefs / livecards / controller）。
- `collect/`：探活与进程 / 主机 / WSL / ADB 采集，只依赖 `core`。
- `observe/`：状态聚合与投影；`present.js` 是纯投影，属于 View。
- `control/`：生命周期、级联启停、与 OS 守护的握手。
- `logs/`：日志读取、分级、正则解析、事件流。
- `audit/`：操作留痕与依赖清单。
- `packaging/`：依赖闭包、安装包生成、阉割版面板。
- `eventbus/`、`taskbus/`：事件总线与任务链契约。
- `routes/`、`views/`、`public/`：所有领域的 View + Controller；领域端点在各自的 `<domain>/controller.js`。

## 3. 依赖方向

- 依赖按“领域门面 → 领域内部”单向流动；Model 不依赖 Controller / View / 观测层。
- `routes/` 只做装配与页面路由，不写业务逻辑；控制器不落盘、不起进程。
- 模板里不做数据查询与统计；前端共享状态统一见 [`guide.md` §4.3](guide.md)。

## 4. 真值与模板

- 真值目录：`data/`、`config/`，整目录 gitignore。
- 入库模板：`data-simple/`、`config-simple/`。
- 加载器先读真值，缺失才回落模板；写操作只写真值目录，不回写模板。

## 5. 自检

```powershell
npm run audit:structure
```

脚本只产数字与依赖方向；判据以本文为准。
