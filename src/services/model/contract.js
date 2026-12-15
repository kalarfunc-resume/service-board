'use strict';

/* ===== 服务卡的字段契约与归一化（Model 的"契约"层） =====
 * FIELDS 是字段白名单真源（新增字段先加这里，否则页面不报错但字段永远不生效）；
 * normalize* 把手工可改的 JSON 收拾成运行期形状，边收边记 issues。
 */
const path = require('node:path');
const ROOT = require('../../core/root');
const envfile = require('../envfile');
const paths = require('../paths');
const mcpMeta = require('../mcp');
// MCP / Skills 已独立成能力资产配置，这里只按服务 id 取原文：
// 优先 data/services/_capabilities/<id>.json（项目约定位置发现、支持 ignore/additional），
// 回退 data/assets/{mcp,skills}.json（尚未迁移的旧数据）
const assetConfig = require('../../assets/config');
const capabilities = require('../../assets/capabilities');
// 「打开页面」的地址由契约决定（见 labels.webUrlOf），归一化时算一次
const { webUrlOf } = require('../labels');

/**
 * 服务定义的字段白名单：type 用于校验，未列出的字段一律报"未知字段"。
 * 新增字段先加到这里，否则页面不报错但字段永远不生效——这是最容易踩的坑。
 */
const FIELDS = {
  id: 'string',
  name: 'string',
  order: 'number',
  kind: 'string',
  layer: 'string',
  // 业务域（企业架构的横切维度）：层回答"这是什么东西"，域回答"属于哪块业务"。
  // 同一层里按域聚簇成一簇，标签取自 _meta.json 的 domainLabels
  domain: 'string',
  probeType: 'string',
  distro: 'string',
  unit: 'string',
  units: 'array',
  host: 'string',
  port: 'object',
  healthPath: 'string',
  // 声明"有可打开的 Web 页面"：页面路径（/、/ui/ …）或完整 http(s) 地址。
  // 只有声明了这一项，服务注册页才会给「↗ 打开」入口——端口能连 ≠ 有页面可看
  webPath: 'string',
  // 声明"具备 MCP（自然语言可调用）"：{ transport, command, args, url, tools, hint, note }。
  // 归一化在 src/services/mcp.js：卡片右下角的 🔧 角标、详情抽屉的接入信息都只认这一份
  mcp: 'object',
  // 声明这个服务对外提供的 skill 资产：数组，元素 { id, dir, name?, tools? } 或路径字符串。
  // 与 mcp 的区别：mcp 是"运行时可调用的入口"，skill 是"给模型看的操作说明（SKILL.md）"。
  skills: 'array',
  // 声明"由 Windows 计划任务定时驱动"：数组，元素 { name, label?, schedule? }。
  // name 是唯一标识，必须与计划任务里的名字完全一致（详情抽屉据此查状态）；
  // 查不到就如实显示"未注册"——声明了但还没装，是正常状态，不该当错误
  tasks: 'array',
  warmup: 'object',
  dependsOn: 'array',
  // 历史字段：旧版本用它标"一键启动时连带拉起"。启动连带现在只认 requires，
  // 这项保留在白名单里只为让老文件读得进来（值会被忽略），新文件不要再写。
  startDeps: 'array',
  requires: 'array',
  // 穿透声明：静态卡透过网关声明"还需要哪些运行期登记的模型卡"（id 数组）。
  // 它不是拓扑边、不代为启动；由 state.js 在依赖穿透里挂到网关下一层，见 §4.12。
  needs: 'array',
  // 能力卡声明：「打包为应用」时**允许**随包带走哪些模型。
  // { required: [模型id], optional: [模型id | {id,label,why,recommended}], note? }
  // 打包勾选列表只认这一份；没声明的 needs 一律不可选（避免把用不上的大模型塞进包）。
  // required 是"没有它应用就不成立"，打包时强制带上且不可取消。
  models: 'object',
  // 允许被任务链按需唤起：观察哨只在 to[0] 命中且显式声明了这一项时才调看板的 start 接口。
  // 弱依赖 dependsOn 表达的是「可降级的业务承接」，不等于可唤醒；默认 false，避免为一个异步
  // 任务顺带拉起整片服务（KnowledgeSearch 这类带强依赖的还会连锁拉起 vectordb 与网关）。
  wakeable: 'boolean',
  // 业务关联（双向、不进拓扑）：A 写了 B，B 的详情里也会出现 A。
  // 用它表达 dependsOn 表达不了的"配套关系"（同一个业务对象被几端共同消费），
  // 典型是点云建模 ↔ 成员卡 / 数字孪生 / 中控：互为上下游但不构成依赖，
  // 写成 dependsOn 会成环（环在 validate 里是 error 级），所以单独一档
  related: 'array',
  extraFields: 'array',
  linked: 'array',
  logs: 'array',
  logsNav: 'string',
  dependencyFiles: 'array',
  // 依赖怎么审计：'manifest'（默认，读 dependencyFiles）| 'binary'（没有清单，按安装版本审计，
  // 如 MySQL / Redis / PostgreSQL / Kafka / adb / WSL 这类二进制与宿主环境）。
  // 只影响 /deps 的"未登记"口径：声明 binary 的服务不会被当成漏登记清单
  dependencyMode: 'string',
  // 手机端应用（probeType=adb）：要查的 Android 包名，以及多设备时指定序列号（可选）
  androidPackage: 'string',
  adbSerial: 'string',
  workDir: 'string',
  installPath: 'string',
  startHint: 'string',
  desc: 'string',
  control: 'object',
  planned: 'boolean',
  // 在架构健康图里隐藏节点（网关托管的未加载模型 / 不常态运行的开发资产）：卡仍登记，不渲染
  hidden: 'boolean',
  managed: 'boolean',
  // 编译期资产 / 公共库标记（asset=true）：表示它**不是运行时被网络调用的服务**，而是被上游
  // 工程在构建期 import / 静态内联复用的资产（典型是 UIKit 这类前端组件库）。
  // 于是它只在 /assets 登记、不进架构健康图（不进运行时五层栈），也不进拓扑 / 不算复用度 /
  // 不参与启停连带与影响面 / 日志页不单列（它本就无运行时上下游，asset 只是把这层语义写死）。
  asset: 'boolean',
  gpu: 'boolean',
  model: 'boolean',
  modelId: 'string',
  // 运行期登记卡专用（只由 /api/registry/cards* 写入 data/run/，静态文件不要写）：
  // dynamic = 来源是接口登记；owner = 登记者（喇叭线连回它）；subtitle/metrics = 登记者自带的展示口径
  dynamic: 'boolean',
  owner: 'string',
  subtitle: 'string',
  metrics: 'array',
};

const EMPTY_DICTIONARY = { version: 0, statuses: {}, kinds: {}, tones: {}, probes: {} };

function typeOf(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

/** 端口可以有三种写法：固定值、从别的工程 .env 读、或干脆没有（运行环境/规划中） */

/** 端口可以有三种写法：固定值、从别的工程 .env 读、或干脆没有（运行环境/规划中） */
function resolvePort(service) {
  const spec = service.port || {};
  if (Number.isInteger(spec.value)) return spec.value;
  const fallback = Number.isInteger(spec.fallback) ? spec.fallback : null;
  return envfile.readNumber(spec.file, spec.key, fallback);
}

/**
 * 静态能力：能否启停、由谁执行。和 buildState 里的 canStart/canStop 不是一回事——
 * 这里不看"此刻是否在线"，只回答"这个节点在设计上怎么操作"。
 * 值为 'script'（本机脚本）/ 'gateway'（网关裁决）/ null（不可操作）。
 */

/**
 * 静态能力：能否启停、由谁执行。和 buildState 里的 canStart/canStop 不是一回事——
 * 这里不看"此刻是否在线"，只回答"这个节点在设计上怎么操作"。
 * 值为 'script'（本机脚本）/ 'gateway'（网关裁决）/ null（不可操作）。
 */
function capabilitiesOf(service) {
  const cfg = service.control || {};
  if (service.planned) return { start: null, stop: null, restart: null };
  if (service.model) return { start: 'gateway', stop: 'gateway', restart: 'gateway' };
  const canScript = Boolean(cfg.start && cfg.start.script);
  const restartScript = Boolean(cfg.restart && typeof cfg.restart === 'object' && cfg.restart.script);
  let restart = null;
  if (cfg.restart === false) restart = null;
  else if (restartScript) restart = 'script';
  else if (cfg.restart) restart = service.probeType === 'wsl' ? 'wsl-shutdown' : 'script';
  else if (canScript) restart = 'script';
  return {
    start: canScript ? 'script' : null,
    stop: cfg.stop === false
      ? null
      : (cfg.stop && cfg.stop.script ? 'script' : (service.probeType === 'wsl' ? null : 'taskkill')),
    restart,
  };
}

/**
 * `control` 内部的合法动作及其形态。顶层只校验"是不是对象"（FIELDS），
 * 内部键从来没校验过——拼错的代价是**静默失效**，正是本文件开头那条硬约束要防的事：
 *   "stpo": false     → 停止按钮照旧在，点了照样 taskkill
 *   "stop": "false"   → 字符串是真值，`=== false` 不成立，等于没声明
 *   "start": true     → 没有 script，canStart 恒为 null，启动入口直接消失
 * 只报 warn、不阻断页面：配置问题要能被看见，但不该让看板起不来。
 */

/**
 * `control` 内部的合法动作及其形态。顶层只校验"是不是对象"（FIELDS），
 * 内部键从来没校验过——拼错的代价是**静默失效**，正是本文件开头那条硬约束要防的事：
 *   "stpo": false     → 停止按钮照旧在，点了照样 taskkill
 *   "stop": "false"   → 字符串是真值，`=== false` 不成立，等于没声明
 *   "start": true     → 没有 script，canStart 恒为 null，启动入口直接消失
 * 只报 warn、不阻断页面：配置问题要能被看见，但不该让看板起不来。
 */
const CONTROL_ACTIONS = {
  // start：只有 {script} 能让"启动"生效；false = 明确不给从看板启动（外部托管 / 手机应用）。
  // 写 true 是无效声明（canStart 仍为 null），要单独报出来
  start: { short: [false] },
  // stop：false = 不允许从看板停止（WSL 模型、网关托管的 worker：停了只会打掉转发，
  // 必须让 systemd 自己来）；true = "允许停止、走默认强杀"，与不写等价但语义明确，认它；
  // {script} = 优雅停机，超时/未生效才强杀兜底，可带 note 作按钮提示
  stop: { short: [false, true] },
  // restart：true = 通用 stop→start；false = 不给重启；{script} = 专用重启命令（llm 必须走这条）
  restart: { short: [false, true] },
};

/** `control.<动作>` 里认识的键。note 只对 stop 有意义（停止按钮的提示），其余动作写了也不生效 */

/** `control.<动作>` 里认识的键。note 只对 stop 有意义（停止按钮的提示），其余动作写了也不生效 */
const CONTROL_SPEC_KEYS = {
  script: 'string',
  args: 'array',
  cwd: 'string',
  timeoutMs: 'number',
  note: 'string',
};

/**
 * 校验 `control` 的三层：动作名 → 动作形态（false / true / 对象）→ 对象内部的键与类型。
 * 刻意不做脚本存在性检查：catalog 每次刷新都会重读全部服务，不该顺手 stat 几十个磁盘路径；
 * 真缺脚本时 `src/control/control.js` 在点击那一刻就会带明确报错。
 */

/**
 * 校验 `control` 的三层：动作名 → 动作形态（false / true / 对象）→ 对象内部的键与类型。
 * 刻意不做脚本存在性检查：catalog 每次刷新都会重读全部服务，不该顺手 stat 几十个磁盘路径；
 * 真缺脚本时 `src/control/control.js` 在点击那一刻就会带明确报错。
 */
function validateControl(raw, id, issues) {
  if (typeOf(raw) !== 'object') return; // 顶层类型已由 FIELDS 报过
  const warn = (code, text) => issues.push({ level: 'warn', code, service: id, text });
  const usable = Object.keys(CONTROL_SPEC_KEYS).join(' / ');

  for (const key of Object.keys(raw)) {
    if (!CONTROL_ACTIONS[key]) {
      warn('control-unknown-action',
        `服务「${id}」的 control.${key} 不是可识别的动作（只有 ${Object.keys(CONTROL_ACTIONS).join(' / ')}），这条声明不会生效`);
    }
  }

  for (const [action, rule] of Object.entries(CONTROL_ACTIONS)) {
    if (!(action in raw)) continue;
    const spec = raw[action];

    // 布尔简写（false / true）：按动作各自的语义白名单放过，其余落到下面的类型报错。
    // 这里必须比对**身份**，不能 String() 后比较——否则 "false" 这个字符串会被当成合法的 false，
    // 而 `spec === false` 不成立，声明照样静默失效
    if (rule.short.includes(spec)) continue;
    if (spec === true) {
      // 只有 start 会走到这里：true 不是"允许启动"，它没有 script，等于什么都没声明
      warn('control-shape',
        `服务「${id}」的 control.${action} 写成 true 等于没写（能不能启动只看 ${action}.script），`
        + '要么改成 false 明确禁用，要么给出 {script}');
      continue;
    }
    if (typeOf(spec) !== 'object') {
      warn('control-shape',
        `服务「${id}」的 control.${action} 只能是 false / true / {script, ...}，实际是 ${typeOf(spec)}`
        + (action === 'stop' ? '——写成字符串 "false" 会被当成"允许停止"，布尔要用裸 false' : ''));
      continue;
    }

    for (const [key, value] of Object.entries(spec)) {
      const expected = CONTROL_SPEC_KEYS[key];
      if (!expected) {
        warn('control-unknown-field',
          `服务「${id}」的 control.${action}.${key} 不认识，不会生效（可用：${usable}）`);
        continue;
      }
      // note 是停止按钮的悬停提示（state.js 只读 control.stop.note），写在别的动作上没人读
      if (key === 'note' && action !== 'stop') {
        warn('control-ignored-field',
          `服务「${id}」的 control.${action}.note 不会被展示（note 只用于停止按钮），可以删掉`);
        continue;
      }
      if (typeOf(value) !== expected) {
        warn('control-field-type',
          `服务「${id}」的 control.${action}.${key} 应为 ${expected}，实际是 ${typeOf(value)}`);
      }
    }

    // start / restart 的对象形态必须以 script 为核心，缺了整条声明都白写；
    // stop 允许只写 note（说明"这里为什么只能强杀"），不带 script 时回退 taskkill
    if (action !== 'stop' && !(typeof spec.script === 'string' && spec.script.trim())) {
      warn('control-no-script',
        `服务「${id}」的 control.${action} 没有 script，这条声明不会生效（不可用就写 false）`);
    }
  }
}

/** 依赖清单的生态白名单：和 src/audit/deps.js 的 ECOSYSTEMS 对齐 */

/** 依赖清单的生态白名单：和 src/audit/deps.js 的 ECOSYSTEMS 对齐 */
const DEP_ECOSYSTEMS = new Set(['pypi', 'npm', 'maven', 'gradle', 'go']);

/** 没写 ecosystem 时按文件名猜一个，别让人为了一个字段去查文档 */

/** 没写 ecosystem 时按文件名猜一个，别让人为了一个字段去查文档 */
function inferEcosystem(file) {
  const base = path.basename(String(file)).toLowerCase();
  if (base === 'package.json') return 'npm';
  if (base === 'pom.xml') return 'maven';
  if (base === 'build.gradle' || base === 'build.gradle.kts') return 'gradle';
  if (base === 'go.mod') return 'go';
  if (base === 'pyproject.toml' || base === 'pipfile' || base.startsWith('requirements')) return 'pypi';
  return '';
}

/**
 * 归一化 `dependencyFiles`（漏洞审计用的清单位置）：
 * [{ ecosystem?, file, label?, scope? }] → [{ ecosystem, file, label, scope }]
 * 认不出的生态直接丢弃并报一条 issue，避免审计页出现"半个生态"。
 */

/**
 * 归一化 `dependencyFiles`（漏洞审计用的清单位置）：
 * [{ ecosystem?, file, label?, scope? }] → [{ ecosystem, file, label, scope }]
 * 认不出的生态直接丢弃并报一条 issue，避免审计页出现"半个生态"。
 */
function normalizeDependencyFiles(raw, serviceId, issues) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const file = typeof item.file === 'string' ? item.file.trim() : '';
    if (!file) {
      issues.push({
        level: 'warn',
        code: 'dep-file-no-path',
        service: serviceId,
        text: `服务「${serviceId}」的 dependencyFiles 有一项没写 file，已跳过`,
      });
      continue;
    }
    const ecosystem = (typeof item.ecosystem === 'string' ? item.ecosystem.trim().toLowerCase() : '') || inferEcosystem(file);
    if (!DEP_ECOSYSTEMS.has(ecosystem)) {
      issues.push({
        level: 'warn',
        code: 'dep-file-ecosystem',
        service: serviceId,
        text: `服务「${serviceId}」的依赖清单 ${file} 认不出生态（支持 pypi / npm / maven / go，也可以直接写 ecosystem）`,
      });
      continue;
    }
    out.push({
      ecosystem,
      file,
      label: typeof item.label === 'string' ? item.label : '',
      scope: item.scope === 'dev' ? 'dev' : 'runtime',
    });
  }
  return out;
}

/**
 * 归一化 `dependsOn`（"我依赖谁"）：
 *
 *   "render"                            → 下游：画树、穿透展示
 *   { "id": "render", "start": true }   → 同上（`start` 标记已废弃，老文件仍能读，值被忽略）
 *
 * 依赖只有两档，别混：`dependsOn` 是**弱依赖**（对方能独立启动，只是业务上会被唤到），
 * 只用于拓扑（树 / 分层图 / 穿透闭包 / 批量顺序），**不代为启动**；
 * `requires` 才是强依赖，一键启动先拉它、起不来就中止。
 *
 * 为什么不把 dependsOn 也当启动清单：网关登记了 7 个模型，顺手带起 10GB 的大模型
 * 既慢又绕开网关自己的显存预算校验——"我只想开个页面"不该变成一次冷启动。
 */

/**
 * 归一化 `dependsOn`（"我依赖谁"）：
 *
 *   "render"                            → 下游：画树、穿透展示
 *   { "id": "render", "start": true }   → 同上（`start` 标记已废弃，老文件仍能读，值被忽略）
 *
 * 依赖只有两档，别混：`dependsOn` 是**弱依赖**（对方能独立启动，只是业务上会被唤到），
 * 只用于拓扑（树 / 分层图 / 穿透闭包 / 批量顺序），**不代为启动**；
 * `requires` 才是强依赖，一键启动先拉它、起不来就中止。
 *
 * 为什么不把 dependsOn 也当启动清单：网关登记了 7 个模型，顺手带起 10GB 的大模型
 * 既慢又绕开网关自己的显存预算校验——"我只想开个页面"不该变成一次冷启动。
 */
function normalizeDependsOn(raw, serviceId, issues) {
  const dependsOn = [];
  const add = (id) => { if (id && !dependsOn.includes(id)) dependsOn.push(id); };

  for (const item of Array.isArray(raw.dependsOn) ? raw.dependsOn : []) {
    if (typeof item === 'string') {
      add(item.trim());
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) {
        issues.push({
          level: 'warn',
          code: 'dep-entry-no-id',
          service: serviceId,
          text: `服务「${serviceId}」的 dependsOn 有一项没写 id（写成 "render" 或 {"id":"render"} 都可以），已跳过`,
        });
        continue;
      }
      add(id);
      continue;
    }
    issues.push({
      level: 'warn',
      code: 'dep-entry-type',
      service: serviceId,
      text: `服务「${serviceId}」的 dependsOn 只接受 id 字符串或 {"id"} 对象，已跳过一项`,
    });
  }

  return { dependsOn };
}

/**
 * 归一化 `needs`：静态卡透过网关声明"还需要哪些运行期登记的模型卡"。
 *
 * 只收 id 字符串数组，去重、去空白；**允许指向当前不存在的卡**——模型由网关按需加载，
 * 未加载时本来就没有登记卡，所以这里绝不报 dangling（那会把"模型没开"误报成配置错）。
 * id 是否合法（格式 / 不能写自己 / 依赖链上有没有网关）留给 validate 统一报。
 */

/**
 * 归一化 `needs`：静态卡透过网关声明"还需要哪些运行期登记的模型卡"。
 *
 * 只收 id 字符串数组，去重、去空白；**允许指向当前不存在的卡**——模型由网关按需加载，
 * 未加载时本来就没有登记卡，所以这里绝不报 dangling（那会把"模型没开"误报成配置错）。
 * id 是否合法（格式 / 不能写自己 / 依赖链上有没有网关）留给 validate 统一报。
 */
function normalizeNeeds(raw, serviceId, issues) {
  const out = [];
  const idRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || !idRe.test(id)) {
      issues.push({
        level: 'warn',
        code: 'needs-entry-invalid',
        service: serviceId,
        text: `服务「${serviceId}」的 needs 只接受合法的模型/服务 id 字符串，已跳过「${String(item)}」`,
      });
      continue;
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 归一化 `models`（能力卡声明）：打包勾选列表的唯一真源。
 *
 *   { "required": ["paddleocr"],
 *     "optional": ["qwen3-0.6b-instruct", { "id": "qwen3-4b-instruct-2507", "label": "增强抽取" }] }
 *
 * 两条硬约束（都在这里报，不打到 validate 里，因为需要和 needs 对账）：
 *  1. 声明的 id 必须出现在 needs 里——否则等于"凭空多出一个可选模型"；
 *  2. needs 里没被声明的 id 只警告不剔除 needs：打包时它不可选，这是收窄口径的正常结果。
 * 未声明 models 的服务返回 null，打包回退为"needs 全集、全部 required"。
 */
function normalizeModels(raw, serviceId, needs, issues) {
  if (raw === undefined || raw === null) return null;
  if (typeOf(raw) !== 'object') {
    issues.push({
      level: 'warn', code: 'models-shape', service: serviceId,
      text: `服务「${serviceId}」的 models 应为对象 { required, optional }，实际是 ${typeOf(raw)}`,
    });
    return null;
  }
  const declared = new Set(needs);
  const seen = new Set();
  const pick = (item, role) => {
    const id = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim() : '');
    if (!id) {
      issues.push({
        level: 'warn', code: 'models-entry-invalid', service: serviceId,
        text: `服务「${serviceId}」的 models.${role} 只接受模型 id 字符串或 {id,...}，已跳过「${String(item)}」`,
      });
      return null;
    }
    if (seen.has(id)) return null;
    // 声明范围允许大于 needs：needs 是"本机当前实际依赖"，models 是"这个应用能接受的模型上限"。
    // 打包时勾选到的模型会替代 needs 里的同名能力（安装后 .env 直连本地引擎），所以不在这里剔除。
    seen.add(id);
    const entry = { id, role };
    if (item && typeof item === 'object') {
      if (typeof item.label === 'string' && item.label.trim()) entry.label = item.label.trim();
      if (typeof item.why === 'string' && item.why.trim()) entry.why = item.why.trim();
      if (item.recommended === true) entry.recommended = true;
    }
    return entry;
  };

  const required = [];
  for (const item of Array.isArray(raw.required) ? raw.required : []) {
    const entry = pick(item, 'required');
    if (entry) {
      entry.required = true;
      entry.recommended = true;
      required.push(entry);
    }
  }
  const optional = [];
  for (const item of Array.isArray(raw.optional) ? raw.optional : []) {
    const entry = pick(item, 'optional');
    if (entry) optional.push(entry);
  }

  for (const id of needs) {
    if (!seen.has(id)) {
      issues.push({
        level: 'warn', code: 'models-missing-declaration', service: serviceId,
        text: `服务「${serviceId}」的 needs 里「${id}」没有出现在 models 声明中，打包时不可选`
          + '（确认用不上就从 needs 里删掉，用得上就补进 required / optional）',
      });
    }
  }

  return {
    required,
    optional,
    note: typeof raw.note === 'string' ? raw.note.trim() : '',
  };
}

/**
 * 归一化 `skills`：这个服务对外提供的技能资产声明。
 * 表单给的是字符串数组（目录或 id）；允许写成对象补充 name / tools。
 * 只在格式上收口，不检查目录是否存在——声明可以指向"还没落地"的技能，跟 needs 一个口径。
 */
function normalizeSkills(raw, serviceId, issues) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    issues.push({
      level: 'warn', code: 'skills-shape', service: serviceId,
      text: `服务「${serviceId}」的 skills 应为数组，实际是 ${typeOf(raw)}`,
    });
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item === 'string') {
      const dir = item.trim();
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      out.push({ id: path.basename(dir.replace(/[\\/]+$/, '')), dir });
      continue;
    }
    if (item && typeof item === 'object') {
      const dir = String(item.dir || '').trim();
      const id = String(item.id || '').trim() || (dir ? path.basename(dir.replace(/[\\/]+$/, '')) : '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const entry = { id, dir };
      if (typeof item.name === 'string' && item.name.trim()) entry.name = item.name.trim();
      if (Array.isArray(item.tools) && item.tools.length) entry.tools = item.tools.map(String);
      out.push(entry);
      continue;
    }
    issues.push({
      level: 'warn', code: 'skills-entry-invalid', service: serviceId,
      text: `服务「${serviceId}」的 skills 只接受路径字符串或 {id,dir,...}，已跳过「${String(item)}」`,
    });
  }
  return out;
}

/**
 * 归一化 `related`（"业务上和谁配套"的**双向**关联）：
 *
 *   ["members", "home-twin"]          → 关联两个服务
 *   [{ "id": "members" }, ...]        → 同上（防手写时抄 dependsOn 的对象形状）
 *
 * 与 `dependsOn` 严格分开，三条差别（混用会静默出错）：
 *  1. **不进拓扑**：不画线、不算「复用 N」、不进下游闭包、不参与启停连带；
 *  2. **双向**：A 声明 B，B 的详情里也会出现 A（补全在 expandRelated），只写一侧就够；
 *  3. **允许成环**：成员卡 ↔ 点云建模这种互为上下游的业务协作，写 dependsOn 会触发
 *     dependency-cycle（error 级），related 不会——因为它压根不是依赖。
 * 指向不存在的服务不在这里报，留给 validate 统一出 `dangling-related`。
 */
function normalizeRelated(raw, serviceId, issues) {
  const out = [];
  const add = (id) => {
    if (!id) return;
    if (id === serviceId) {
      issues.push({
        level: 'warn',
        code: 'self-related',
        service: serviceId,
        text: `服务「${serviceId}」的 related 里写了自己，已跳过`,
      });
      return;
    }
    if (!out.includes(id)) out.push(id);
  };
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item === 'string') {
      add(item.trim());
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      add(typeof item.id === 'string' ? item.id.trim() : '');
      continue;
    }
    issues.push({
      level: 'warn',
      code: 'related-entry-type',
      service: serviceId,
      text: `服务「${serviceId}」的 related 只接受 id 字符串或 {"id"} 对象，已跳过一项`,
    });
  }
  return out;
}

/**
 * 关联补全：`related` 是双向的，但文件里只写一侧就够。
 * 两遍走完再做一次按清单顺序的排序，落盘/下发的顺序不随"谁先声明"抖动
 * （与 dependsOn 的排序同一个理由：页面顺序该由 order 决定，不是遍历顺序）。
 */

/**
 * 关联补全：`related` 是双向的，但文件里只写一侧就够。
 * 两遍走完再做一次按清单顺序的排序，落盘/下发的顺序不随"谁先声明"抖动
 * （与 dependsOn 的排序同一个理由：页面顺序该由 order 决定，不是遍历顺序）。
 */
function expandRelated(list) {
  const byId = new Map(list.map((service) => [service.id, service]));
  for (const service of list) {
    for (const otherId of service.related) {
      const other = byId.get(otherId);
      if (!other) continue; // 悬空留给 validate 报，别在这里重复刷屏
      if (!other.related.includes(service.id)) other.related.push(service.id);
    }
  }
  const rankOf = new Map(list.map((service, index) => [service.id, index]));
  for (const service of list) {
    service.related.sort((a, b) => (rankOf.get(a) ?? 999) - (rankOf.get(b) ?? 999));
  }
}

/**
 * 计划任务声明：只保留 { name, label, schedule }。
 * 允许写成字符串简写（"CloudDrive-Archive"），归一化成对象，省得每个文件都写三行。
 */

/**
 * 计划任务声明：只保留 { name, label, schedule }。
 * 允许写成字符串简写（"CloudDrive-Archive"），归一化成对象，省得每个文件都写三行。
 */
function normalizeTasks(raw, id, issues) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const source = typeof item === 'string' ? { name: item } : (item && typeof item === 'object' ? item : null);
    const name = source && typeof source.name === 'string' ? source.name.trim() : '';
    if (!name) {
      issues.push({
        level: 'warn',
        code: 'task-no-name',
        service: id,
        text: `服务「${id}」的 tasks 里有一项没有 name，已忽略（任务名必须与计划任务名一致）`,
      });
      continue;
    }
    if (seen.has(name.toLowerCase())) {
      issues.push({
        level: 'warn',
        code: 'task-duplicate',
        service: id,
        text: `服务「${id}」的 tasks 里任务 ${name} 重复声明，只保留一条`,
      });
      continue;
    }
    seen.add(name.toLowerCase());
    out.push({
      name,
      label: typeof source.label === 'string' ? source.label.trim() : '',
      schedule: typeof source.schedule === 'string' ? source.schedule.trim() : '',
    });
  }
  return out;
}

function normalizeService(input, dictionary, issues) {
  // 路径归一化（相对工程根 → 绝对）：之后所有读取方（端口 / 启停 / 日志 / 审计 / MCP）只看绝对路径。
  // 老卡写绝对路径时是恒等变换，行为不变；新卡可写 "./run-stock.ps1"。
  const raw = paths.normalizeRaw(input);
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) {
    issues.push({ level: 'error', code: 'missing-id', service: null, text: '存在没有 id 的服务定义，已跳过' });
    return null;
  }

  for (const [key, value] of Object.entries(raw)) {
    const expected = FIELDS[key];
    if (!expected) {
      issues.push({
        level: 'warn',
        code: 'unknown-field',
        service: id,
        text: `服务「${id}」的字段 ${key} 不在 schema 里，不会生效（新字段要先加到 src/services/catalog.js 的 FIELDS）`,
      });
      continue;
    }
    if (typeOf(value) !== expected) {
      issues.push({
        level: 'warn',
        code: 'field-type',
        service: id,
        text: `服务「${id}」的字段 ${key} 应为 ${expected}，实际是 ${typeOf(value)}`,
      });
    }
  }

  // control 的内部键要单独校验：FIELDS 只保证它是个对象，拼错的键在那之后一路静默
  validateControl(raw.control, id, issues);

  const kind = raw.kind || 'web';
  const kindMeta = (dictionary.kinds || {})[kind];
  if (!kindMeta) {
    issues.push({
      level: 'warn',
      code: 'unknown-kind',
      service: id,
      text: `服务「${id}」的 kind=${kind} 不在 dictionary.json 的 kinds 里，层级与状态文案会退回默认值`,
    });
  }

  const host = raw.host || '127.0.0.1';
  const port = resolvePort(raw);
  const baseUrl = port ? `http://${host}:${port}` : null;
  const units = Array.isArray(raw.units) && raw.units.length
    ? raw.units.filter(Boolean)
    : (raw.unit ? [raw.unit] : []);
  const depSpec = normalizeDependsOn(raw, id, issues);
  // needs 与 models 必须一起归一化：models 的合法性依赖 needs（声明不能超范围）
  const needs = normalizeNeeds(raw.needs, id, issues);
  // 能力镜像只读一次：Skill 与 MCP 都从这里取生效值（项目约定位置发现 + ignore/additional）
  const capEffective = capabilities.effective(id);

  const service = {
    ...raw,
    id,
    name: raw.name || id,
    kind,
    layer: raw.layer || (kindMeta && kindMeta.layer) || '',
    host,
    port,
    portSpec: raw.port || {},
    baseUrl,
    healthUrl: baseUrl ? `${baseUrl}${raw.healthPath || '/health'}` : null,
    // 弱依赖：只画拓扑，不代为启动（启动连带只看下面的 requires）
    dependsOn: depSpec.dependsOn,
    requires: Array.isArray(raw.requires) ? raw.requires : [],
    // 穿透声明：它要的模型由网关运行期登记，不在拓扑里，也不进启停连带
    needs,
    // 能力卡声明：打包时允许随包的模型（required 强制、optional 可选）；null = 未声明
    models: normalizeModels(raw.models, id, needs, issues),
    // 对外提供的 skill 资产：优先能力文件的生效值（项目约定位置发现 + ignore/additional），
    // 回退 data/assets/skills.json 与 raw（兼容未迁移的运行期卡）
    skills: normalizeSkills(raw.skills || (capEffective || {}).skills || assetConfig.skillsOf(id), id, issues),
    // 业务关联：双向、不进拓扑（补全在 load() 的 expandRelated）
    related: normalizeRelated(raw.related, id, issues),
    logs: Array.isArray(raw.logs) ? raw.logs : [],
    // 历史字段：日志页的一级分类已经改成"架构健康图的层"，这里只保留兼容（不再影响分类）
    logsNav: typeof raw.logsNav === 'string' ? raw.logsNav.trim() : '',
    dependencyFiles: normalizeDependencyFiles(raw.dependencyFiles, id, issues),
    // 多单元是常态（一台 WSL 跑三个 vLLM），unit 只是"第一个"的兼容别名
    units,
    unit: units[0] || raw.unit || '',
  };
  // 老文件里可能还写着顶层的 startDeps（等价简写）：值已不参与任何逻辑，别再下发出去
  delete service.startDeps;
  service.capabilities = capabilitiesOf(service);
  // 能启动、却既停不了也重启不了：多半是写了 stop:false 之后漏了 restart，
  // 页面上就是"点得开、关不掉"，只能去 taskkill 或手工处理。
  // 反过来的"完全不可操作"（平台自身 node、adb 装机类应用）是有意声明，不该吵。
  if (service.capabilities.start && !service.capabilities.stop && !service.capabilities.restart) {
    issues.push({
      level: 'warn',
      code: 'control-no-stop',
      service: id,
      text: `服务「${id}」能从看板启动，却没有任何停止/重启手段`
        + '（control.stop: false 且没给 control.restart），要关它只能手工处理；若是有意的，忽略这条',
    });
  }
  // 「↗ 打开」的地址：只有服务显式声明了 webPath 才有（端口能连 ≠ 有页面可看）
  service.webUrl = webUrlOf(service);
  // MCP / Skills 已迁到 data/assets/ 独立配置（服务注册发现层不再承载）。
  // raw 里若还有旧字段则优先读它——兼容还没迁移完的运行期登记卡；静态卡一律走 config。
  const capMcp = (capEffective || {}).mcp;
  const assetMcp = raw.mcp || capMcp || assetConfig.mcpOf(id);
  service.mcp = mcpMeta.normalize(assetMcp, id, service.name, issues);
  // 计划任务：只留声明，运行状态在 state.js 里按任务名查询后附加
  service.tasks = normalizeTasks(raw.tasks, id, issues);
  return service;
}

/** 跨服务的校验：id 唯一、依赖必须存在、层标签有效、探活与类型对得上、不能成环。 */

module.exports = {
  FIELDS, EMPTY_DICTIONARY, typeOf, resolvePort, capabilitiesOf,
  validateControl, inferEcosystem, normalizeDependencyFiles, normalizeDependsOn,
  normalizeNeeds, normalizeModels, normalizeSkills, normalizeRelated,
  expandRelated, normalizeTasks, normalizeService,
};
