'use strict';

/* ===== 服务定义的读写（data/services/<id>.json） =====
 * 页面「服务注册」用它增 / 改 / 删服务：**文件即事实**，没有第二份数据库。
 *
 * 职责边界：
 *  - 读：沿用 src/services/catalog.js（归一化 + 校验），这里只往结果上补"文件在哪、端口是哪来的"
 *  - 写：构造 raw → 校验 → 原子写（tmp + rename）→ **写后重新 load()，error 级 issue 就回滚**
 *  - 删：先查被引用（别的服务的 dependsOn / requires / logs 引用），有引用就拒绝，force 才删
 *
 * 两条不做的：
 *  - 不做重命名（id 就是文件名，改名要同步改所有引用，属于专门工具的事）
 *  - 不接管 dependencyFiles / extraFields / linked 这类字段：编辑时原样保留，别在表单里改丢
 */
const fs = require('node:fs');
const path = require('node:path');
const catalog = require('./catalog');
const graph = require('./graph');
const registry = require('./registry');
const defhistory = require('./defhistory');
const pathguard = require('./pathguard');
const localpath = require('../core/localpath');
const modelEngines = require('../packaging/engines');
const { layerLabelsOf } = require('./labels');

/** 文件名即 id：{{PROJECTS_ROOT}} 下的工程卡直接用工程目录名（如 ScanVault），契约 id 仍保持小写；不能以 _ 开头（_meta.json 是元信息） */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const PORT_MIN = 1;
const PORT_MAX = 65535;

/**
 * 模型类 kind：静态清单禁止登记它们。
 * 模型由 ModelGateWay 统一启动后，经 `/api/registry/cards*` 运行期登记到指定层级；
 * 既不能从 /registry 表单建，也不能靠手改 json 塞回 data/services/。
 */
const MODEL_KINDS = new Set(['llm', 'worker', 'model', 'image', 'video']);

function rejectStaticModelCard(input, base) {
  const wanted = Boolean(input && (input.model === true || MODEL_KINDS.has(cleanText(input.kind))));
  const existing = Boolean(base && (base.model === true || MODEL_KINDS.has(cleanText(base.kind))));
  if (!wanted && !existing) return [];
  return [
    '模型卡片不能写进 data/services/：模型由 ModelGateWay 统一启动，并通过 '
    + 'PUT /api/registry/cards/:id 或 POST /api/registry/cards/sync 运行期登记到指定层级',
  ];
}

/** 建议端口的起扫点：8080 起往 8999 找第一个没被登记的 */
const SUGGEST_FROM = 8080;
const SUGGEST_TO = 8999;

/** 读：真机 data/ 优先，仓库内 data-simple/ 模板兜底 */
function fileOf(id) {
  return localpath.resolve(`data/services/${id}.json`);
}

/** 写：一律落 data/，页面编辑绝不回写会被 git 跟踪的模板 */
function writeFileOf(id) {
  return localpath.writable(`data/services/${id}.json`);
}

function toInt(value) {
  const n = Number.parseInt(String(value == null ? '' : value), 10);
  return Number.isInteger(n) ? n : null;
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * `control.stop` 反推成表单里的三态。表单只覆盖这三种常见形态，
 * `stop` 里更细的键（args / cwd / timeoutMs）不进表单，但会被 buildRaw 原样保留。
 *   auto   = 没写或写了 true：按 PID 强杀（默认）
 *   script = {script}：跑停机脚本，超时/未生效才强杀兜底
 *   off    = false：不允许从看板停止（WSL 模型、网关托管 worker）
 */
function stopModeOf(control) {
  const stop = control && control.stop;
  if (stop === false) return 'off';
  if (stop && typeof stop === 'object' && cleanText(stop.script)) return 'script';
  return 'auto';
}

/** 所有服务当前登记过的端口（解析值 + fallback + 固定值），给"建议端口"和冲突提示用 */
function usedPorts() {
  const { list } = registry.services();
  const used = new Set();
  for (const service of list) {
    if (Number.isInteger(service.port)) used.add(service.port);
    const spec = service.portSpec || {};
    if (Number.isInteger(spec.value)) used.add(spec.value);
    if (Number.isInteger(spec.fallback)) used.add(spec.fallback);
  }
  return used;
}

/** 下一个没被占用的端口号；全被占了就返回 null（表单里留空） */
function suggestPort() {
  const used = usedPorts();
  for (let port = SUGGEST_FROM; port <= SUGGEST_TO; port += 1) {
    if (!used.has(port)) return port;
  }
  return null;
}

/** kind 对外只暴露"默认层"：词表里老键 layer 与新键 defaultLayer 都认 */
function defaultLayerOf(meta) {
  return cleanText(meta && (meta.defaultLayer || meta.layer));
}

/**
 * 探活是否需要路径参数。词表 http 写 `path: true`；老词表没写这个键时按 id 兜底，
 * 这样历史 dictionary.json 不用改也能继续工作。
 */
function probeNeedsPath(id, meta) {
  if (!meta || !('path' in meta)) return id === 'http';
  return meta.path === true;
}

/**
 * 统一的探活展示格式：协议 + 参数一条写完。
 *  - HTTP → `HTTP /health`（路径跟卡片走，没填时显示缺省 /health）
 *  - Redis / MySQL / PostgreSQL / TCP → 协议自己的握手方式，不再借 healthPath 表达
 *  - WSL / Node / ADB → 自采样，既不用端口也不用路径
 * 模板放在 dictionary.probes[id].template，新增探活只改词表一处。
 */
function probeFormat(id, path, dictionary) {
  const meta = ((dictionary && dictionary.probes) || {})[id] || {};
  const template = cleanText(meta.template);
  if (probeNeedsPath(id, meta) && template.includes('{path}')) {
    return template.replace('{path}', cleanText(path) || '/health');
  }
  return template || cleanText(meta.label) || id || 'HTTP 探活';
}

/**
 * 探活方式词表（`dictionary.json` 的 `probes`）：顺序即注册页下拉里的展示顺序。
 * 以前这套"label / 说明"在 registry.ejs 的表单和表格里各抄了一份，加一种探活要改两处，
 * 现在只有这里一份。
 */
function probeList(dictionary) {
  return Object.entries((dictionary && dictionary.probes) || {}).map(([id, meta]) => ({
    id,
    label: cleanText(meta && meta.label) || id,
    hint: cleanText(meta && meta.hint),
    template: cleanText(meta && meta.template),
    format: probeFormat(id, '', dictionary),
    needsPath: probeNeedsPath(id, meta),
    // port=false 的自采样型（WSL 采样 / Node 自检）不需要端口，注册表单会据此收起端口项
    port: !(meta && meta.port === false),
  }));
}

/**
 * 某个类型允许的探活方式（`kinds[].probes`，顺序即优先级，第一个是该类型的默认值）。
 * 这是为了挡住"大模型配 MySQL 握手"这类组合：类型定了，探活就只能在这个集合里选。
 * 老词表没写 probes 的，退回 http + tcp，别让页面直接空掉。
 */
function probesOf(kind, dictionary) {
  const meta = (dictionary && dictionary.kinds && dictionary.kinds[kind]) || {};
  const known = new Set(probeList(dictionary).map((probe) => probe.id));
  const declared = (Array.isArray(meta.probes) ? meta.probes : []).filter((id) => known.has(id));
  return declared.length ? declared : ['http', 'tcp'].filter((id) => known.has(id));
}

/** 探活方式的展示文案；id 不在词表里（老文件/手写 json）就原样返回 id */
function probeMetaOf(id, dictionary) {
  const meta = ((dictionary && dictionary.probes) || {})[id] || null;
  return {
    label: cleanText(meta && meta.label) || id || 'HTTP 探活',
    hint: cleanText(meta && meta.hint),
    template: cleanText(meta && meta.template),
    format: probeFormat(id, '', dictionary),
    needsPath: probeNeedsPath(id, meta),
    port: !(meta && meta.port === false),
  };
}

/**
 * 注册页「端口/探活/日志待补」的判定，只算这张卡真正需要的字段。
 * 以前模板里写死 `!port || !logs || !healthPath`，结果：
 *  - MySQL / Redis / postgres / tcp 探活本来就不看 healthPath，却一律算"探活未登记"；
 *  - wsl / node 这类自采样探活按词表就不该有端口，却一律算"端口未登记"。
 * 判定口径与 validate.js 的 missing-port 对齐（同一份 dictionary.probes[x].port），
 * 也把规划中卡、网关托管模型卡、平台静态托管的资产卡排除——它们没有可补的端口/探活路径。
 * 返回缺哪个字段的数组，让表格能告诉用户"缺的是什么"，而不只是一个红灯。
 */
function gapsOf(service, dictionary, raw) {
  const probeType = service.probeType || 'http';
  const probeMeta = ((dictionary && dictionary.probes) || {})[probeType] || {};
  const needsPort = probeMeta.port !== false;
  // 要不要路径只看协议自己的声明（老词表按 id 兜底），不再在这里写死 http
  const needsHealth = probeNeedsPath(probeType, probeMeta);
  // 与 validate.js 的 hostedAsset 同一条口径：asset + 完整 webUrl + 无独立端口
  const hostedAsset = Boolean(service.asset) && Boolean(service.webUrl) && !service.port;
  const exempt = Boolean(service.planned || service.model || hostedAsset);
  // 源文件里显式写 `logs: []` = 这张卡刻意没有日志文件（wsl 的 guest 日志按 docs/guide.md §17
  // 不能登记：Windows 访问 UNC 会把"用完自动关机"的 VM 拉起来；adb 的 logcat 是设备流不是文件）。
  // 表单提交会删掉空数组（buildRaw），所以这个标记只由手改文件产生，正好当"已确认无日志"用。
  const noLogsByDesign = Boolean(raw && Array.isArray(raw.logs) && raw.logs.length === 0);
  const gaps = [];
  if (!exempt && needsPort && !service.port) gaps.push('port');
  if (!exempt && needsHealth && !service.healthPath) gaps.push('health');
  if (!exempt && !noLogsByDesign && !(service.logs || []).length) gaps.push('logs');
  return gaps;
}

/** +新增 / 编辑表单的可选项：类型、层、日志分类、可依赖的服务 */
function options() {
  const { config, dictionary, list: allServices } = registry.services();
  // 运行期登记卡不是静态服务：既不能出现在注册表单里，也不能被静态卡的依赖/日志引用。
  // 动态卡与登记者的关系由 catalog.liveRawOf() 补的 owner 边表达，不靠人工写 dependsOn。
  const list = allServices.filter((service) => !service.dynamic);
  const kinds = Object.entries(dictionary.kinds || {}).map(([id, meta]) => {
    const probes = probesOf(id, dictionary);
    const defaultLayer = defaultLayerOf(meta);
    return {
      id,
      label: cleanText(meta && meta.label) || id,
      // kind 只提供两个默认值：默认层与可用探活集合。卡片里的 layer / probeType 可以覆盖，
      // 但仍要落在 layers / probes 的白名单里；端口由"选中的协议"决定，不由 kind 直接决定。
      defaultLayer,
      layer: defaultLayer, // 兼容老调用方
      probes,
      probe: probes[0] || 'http',
      needsPort: probes.some((probe) => ((dictionary.probes || {})[probe] || {}).port !== false),
      port: probes.some((probe) => ((dictionary.probes || {})[probe] || {}).port !== false),
    };
  });
  const layers = layerLabelsOf(config, dictionary);
  // 层名是 json 配的：改过名/删过层之后，老服务文件里可能还留着旧层名。
  // 这些值要在下拉里留个位置（并标注），否则编辑旧服务时 select 找不到它，
  // 会静默退化成"按类型默认层"——等于替用户改了一份配置。
  const staleLayers = [...new Set([
    ...Object.values(dictionary.kinds || {}).map((meta) => defaultLayerOf(meta)),
    ...list.map((service) => service.layer || ''),
  ].map((label) => String(label).trim()).filter((label) => label && !layers.includes(label)))];
  // 业务域：层是纵向的能力分层，域是横向的归属切分（企业架构里那两维）。
  // 域名同样由 json 配，历史服务里可能留着已删的域名，一并留给下拉并标注。
  const domains = (Array.isArray(config.domainLabels) ? config.domainLabels : [])
    .map((name) => String(name).trim()).filter(Boolean);
  const staleDomains = [...new Set(list
    .map((service) => String(service.domain || '').trim())
    .filter((name) => name && !domains.includes(name)))];
  const logNav = Object.entries(config.logNav || {}).map(([id, def]) => ({
    id,
    name: (def && def.name) || id,
  }));
  // 模型能力候选：ModelGateWay 的 worker 切片 + 运行期登记的模型卡。
  // 表单只用它做提示/校验，不强制只能选这些——needs 允许写"当前还没加载"的模型 id。
  const modelIndex = modelEngines.indexModels(modelEngines.workersRoot(allServices));
  const modelMap = new Map();
  for (const { model } of modelIndex.values()) {
    modelMap.set(model.id, {
      id: model.id,
      label: model.label || model.id,
      kind: model.kind || '',
      source: 'worker',
    });
  }
  for (const service of allServices) {
    if (!service.model && !(service.kind === 'llm')) continue;
    if (!modelMap.has(service.id)) {
      modelMap.set(service.id, {
        id: service.id,
        label: service.name || service.id,
        kind: service.kind || 'llm',
        source: 'live',
      });
    }
  }
  const models = [...modelMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  // 依赖挑选的候选节点：表单里的"添加依赖"是一棵「层 → 域 → 服务」的树，
  // 所以这里把落层（已按 kind 兜底）与归属域一起带上，前端只按 options.layers /
  // options.domains 给出的顺序排，不用自己再猜层序。
  const services = list
    .map((service) => ({
      id: service.id,
      name: service.name,
      kind: service.kind,
      kindLabel: (dictionary.kinds[service.kind] && dictionary.kinds[service.kind].label) || service.kind,
      layer: service.layer || '',
      domain: service.domain || '',
      planned: Boolean(service.planned),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    kinds, layers, staleLayers, domains, staleDomains, logNav, services, models,
    probes: probeList(dictionary),
    // id 规则只写一份（ID_RE），前端拿它做"边输边校验"，别在 js 里再抄一遍
    idPattern: ID_RE.source,
    suggestPort: suggestPort(),
    usedPorts: [...usedPorts()].sort((a, b) => a - b),
  };
}

// 「打开页面」的地址由 catalog 归一化时算好（labels.webUrlOf），这里只取用，
// 保证注册页、卡片、详情抽屉三处口径一致

/**
 * 列表：给页面用。比 /api/catalog 多两样东西——
 *  - 端口是**怎么来的**（固定值 / 从哪个 .env 的哪个键读 / fallback），配置错了一眼能看见
 *  - 服务定义的原始文件路径，方便直接去改文件
 */
function list() {
  const { config, dictionary, list: allServices, issues } = registry.services();
  // /registry 是静态清单的编辑页：运行期登记卡由接口 + TTL 管理，这里只列可落盘的那一份
  const services = allServices.filter((service) => !service.dynamic);
  const rawById = new Map(
    catalog.readServiceFiles([]).map((raw) => [String(raw.id), raw])
  );
  return {
    services: services.map((service) => {
      const spec = service.portSpec || {};
      let portMode = 'none';
      if (Number.isInteger(spec.value)) portMode = 'value';
      else if (spec.file || spec.key) portMode = 'env';
      const gaps = gapsOf(service, dictionary, rawById.get(service.id));
      return {
        id: service.id,
        // 待补判定随服务一起下发，模板不再自己按字段拼规则（口径只有这一处）
        gaps,
        name: service.name,
        kind: service.kind,
        kindLabel: (dictionary.kinds[service.kind] && dictionary.kinds[service.kind].label) || service.kind,
        layer: service.layer,
        domain: service.domain || '',
        order: Number.isFinite(Number(service.order)) ? Number(service.order) : null,
        planned: Boolean(service.planned),
        model: Boolean(service.model),
        managed: Boolean(service.managed),
        // 编译期资产 / 公共库：驱动注册页的勾选框回填与列表标签（只在 /assets 登记，不进健康图）
        asset: Boolean(service.asset),
        host: service.host,
        port: service.port,
        portMode,
        portLabel: spec.label || '',
        portFile: spec.file || '',
        portKey: spec.key || '',
        portFallback: Number.isInteger(spec.fallback) ? spec.fallback : null,
        healthPath: service.healthPath || '',
        probeType: service.probeType || 'http',
        // 表格、搜索、表单预览共用同一条"协议 + 参数"格式，不再各写一套 if/else
        probeFormat: probeFormat(service.probeType || 'http', service.healthPath, dictionary),
        probeLabel: probeMetaOf(service.probeType || 'http', dictionary).label,
        probeHint: probeMetaOf(service.probeType || 'http', dictionary).hint,
        // "一键打开"的地址：只在服务显式声明了 webPath 时才有（见 labels.webUrlOf）
        webPath: service.webPath || '',
        openUrl: service.webUrl || '',
        logSources: (service.logs || []).map((item) => ({
          label: item.label || '',
          path: item.path || '',
          owner: item.owner || service.id,
          shared: item.owner && item.owner !== service.id,
        })),
        logsNav: service.logsNav || '',
        startScript: (service.control && service.control.start && service.control.start.script) || '',
        // 停止方式三态（与 control.stop 一一对应）：auto = 不写、按 PID 强杀；
        // script = {script} 优雅停机；off = false 禁止从看板停止
        stopMode: stopModeOf(service.control),
        stopScript: (service.control && typeof service.control.stop === 'object' && service.control.stop.script) || '',
        stopNote: (service.control && typeof service.control.stop === 'object' && service.control.stop.note) || '',
        workDir: service.workDir || '',
        startHint: service.startHint || '',
        dependsOn: service.dependsOn || [],
        requires: service.requires || [],
        needs: service.needs || [],
        // 能力卡：注册表单第 6 组回填用；MCP / Skill 只读展示（真源在 data/assets/）
        models: service.models || null,
        mcp: service.mcp || null,
        skills: service.skills || [],
        desc: service.desc || '',
        file: `data/services/${service.id}.json`,
        raw: rawById.get(service.id) || null,
      };
    }),
    issues: issues.filter((issue) => issue.service || issue.level === 'error'),
    title: config.title || '智能服务集群运维平台',
  };
}

/**
 * 把一个表单提交（或 API 调用）的输入规范化成要落盘的 raw。
 * `base` 是编辑时的原文件内容：**表单没覆盖的字段原样保留**（dependencyFiles、extraFields、
 * control.restart/stop、modelId 这些都不该因为"改了个名字"被抹掉）。
 */
function buildRaw(input, { id, ids, opts }) {
  const errors = [];
  const base = input.base && typeof input.base === 'object' ? input.base : {};
  const raw = { ...base };

  const name = cleanText(input.name);
  if (!name) errors.push('服务名称不能为空');
  const kind = cleanText(input.kind) || 'web';
  if (!opts.kinds.some((item) => item.id === kind)) {
    errors.push(`类型 kind=${kind} 不在 data/dictionary.json 的 kinds 里（可选：${opts.kinds.map((k) => k.id).join(' / ')}）`);
  }
  const layer = cleanText(input.layer);
  // 编辑时保留原值不算错：层名可能在 _meta.json 里改过/删过，别让人"只想改个端口"
  // 却卡在层校验上（真要改成别的层，照旧校验）。
  if (layer && layer !== cleanText(base.layer) && !opts.layers.includes(layer)) {
    errors.push(`层 layer=${layer} 不在 layerLabels 里（可选：${opts.layers.join(' / ')}）`);
  }

  raw.id = id;
  raw.name = name;
  raw.kind = kind;
  if (layer) raw.layer = layer;
  else delete raw.layer;

  // ---- 业务域：层内横向聚簇，留空就退回"按上游辖区"分组 ----
  const domain = cleanText(input.domain);
  const knownDomains = Array.isArray(opts.domains) ? opts.domains : [];
  if (domain && knownDomains.length && !knownDomains.includes(domain)) {
    errors.push(`域 domain=${domain} 不在 domainLabels 里（可选：${knownDomains.join(' / ')}）`);
  } else if (domain) {
    raw.domain = domain;
  } else {
    delete raw.domain;
  }

  const order = toInt(input.order);
  if (Number.isInteger(order)) raw.order = order;
  raw.host = cleanText(input.host) || '127.0.0.1';

  // ---- 端口：三种写法，选哪种就只留哪种，别把旧的残留下来 ----
  const port = input.port && typeof input.port === 'object' ? input.port : {};
  const mode = cleanText(port.mode) || 'none';
  if (mode === 'none') {
    delete raw.port;
  } else if (mode === 'value') {
    const value = toInt(port.value);
    if (!Number.isInteger(value) || value < PORT_MIN || value > PORT_MAX) {
      errors.push(`固定端口必须是 ${PORT_MIN}~${PORT_MAX} 的整数`);
    } else {
      raw.port = { value, label: cleanText(port.label) || undefined };
      if (!raw.port.label) delete raw.port.label;
    }
  } else if (mode === 'env') {
    const file = cleanText(port.file);
    const key = cleanText(port.key);
    if (!file || !key) errors.push('从 .env 读端口时，文件路径与键名都要填');
    const fallback = toInt(port.fallback);
    raw.port = { file, key };
    if (Number.isInteger(fallback)) raw.port.fallback = fallback;
    const label = cleanText(port.label);
    if (label) raw.port.label = label;
  } else {
    errors.push(`未知的端口模式 ${mode}`);
  }

  // ---- 探活：协议 + 参数；kind 只给可用集合，具体协议决定要不要路径 / 端口 ----
  const probeType = cleanText(input.probeType) || 'http';
  const PROBE_TYPES = ['wsl', 'node', 'adb', 'redis', 'mysql', 'postgres', 'tcp'];
  // 探活必须先跟类型对得上：给能力服务配"MySQL 握手"这种组合一律拒掉——
  // 它不会报错，只会让探活结果长期不可信（页面还一本正经写着"MySQL 握手"）
  const kindOpt = opts.kinds.find((item) => item.id === kind) || {};
  const allowedProbes = Array.isArray(kindOpt.probes) ? kindOpt.probes : [];
  if (allowedProbes.length && !allowedProbes.includes(probeType)) {
    errors.push(`类型 ${kind}（${kindOpt.label || kind}）不能用 ${probeType} 探活，`
      + `可选：${allowedProbes.join(' / ')}`);
  }
  const probeOpt = (opts.probes || []).find((item) => item.id === probeType) || null;
  const needsPath = probeOpt ? probeOpt.needsPath : probeType === 'http';
  const healthPath = cleanText(input.healthPath);
  if (needsPath && healthPath) {
    raw.healthPath = healthPath.startsWith('/') ? healthPath : `/${healthPath}`;
  } else {
    // 非路径型协议（TCP / Redis / MySQL / PostgreSQL / 自采样）不保留上一次的 healthPath，
    // 否则文件里会同时出现 Redis PING 和 /health 两套互相打架的探活声明
    delete raw.healthPath;
  }
  // http 是缺省，只有非默认协议才落盘 probeType
  if (PROBE_TYPES.includes(probeType)) raw.probeType = probeType;
  else delete raw.probeType;

  // 声明"有 Web 页面"：留空 = 收回「↗ 打开」入口（端口能连不等于有页面）
  const webPath = cleanText(input.webPath);
  if (webPath) raw.webPath = webPath;
  else delete raw.webPath;

  // ---- 日志源：自有 {label,path} 或引用 {service}；空表就删掉，别在文件里留 [] ----
  const logs = (Array.isArray(input.logs) ? input.logs : [])
    .map((item) => (item && typeof item === 'object' ? item : null))
    .filter(Boolean);
  const sources = [];
  for (const item of logs) {
    const viaService = cleanText(item.service);
    if (cleanText(item.mode) === 'ref' || viaService) {
      if (!viaService) { errors.push('日志源选了"引用别的服务"，但没选引用谁'); continue; }
      if (!ids.has(viaService)) { errors.push(`日志源引用的服务「${viaService}」不存在`); continue; }
      if (viaService === id) { errors.push('日志源不能引用自己'); continue; }
      sources.push({ service: viaService });
      continue;
    }
    const logPath = cleanText(item.path);
    if (!logPath) continue;
    // 日志要按路径去读，相对路径在平台进程的 CWD 下解析，等于写了个猜不到的地方
    if (!path.isAbsolute(logPath)) { errors.push(`日志路径必须是绝对路径：${logPath}`); continue; }
    const label = cleanText(item.label);
    sources.push(label ? { label, path: logPath } : { path: logPath });
  }
  if (sources.length) raw.logs = sources;
  else delete raw.logs;

  const logsNav = cleanText(input.logsNav);
  if (logsNav) raw.logsNav = logsNav;
  else delete raw.logsNav;

  // ---- 依赖：只认可存在的 id，去重、去自环 ----
  const deps = (fieldName) => {
    const out = [];
    for (const value of Array.isArray(input[fieldName]) ? input[fieldName] : []) {
      const depId = cleanText(typeof value === 'object' && value ? value.id : value);
      if (!depId) continue;
      if (depId === id) { errors.push(`${fieldName} 里不能写自己`); continue; }
      if (!ids.has(depId)) { errors.push(`${fieldName} 里的「${depId}」不存在`); continue; }
      if (!out.includes(depId)) out.push(depId);
    }
    return out;
  };
  const dependsOn = deps('dependsOn');
  const requires = deps('requires');
  // 依赖按 id 稳定排序：存盘顺序不随勾选顺序抖动，文件 diff 才读得下去
  const orderOf = new Map(opts.services.map((service, index) => [service.id, index]));
  dependsOn.sort((a, b) => (orderOf.get(a) ?? 999) - (orderOf.get(b) ?? 999));
  requires.sort((a, b) => (orderOf.get(a) ?? 999) - (orderOf.get(b) ?? 999));
  // 落盘只有一种形状：id 字符串数组。启动连带只认 requires，dependsOn 里的
  // { id, start: true } 标记已废弃——老文件读到后就在这次保存里被抹平成字符串。
  if (dependsOn.length) raw.dependsOn = [...dependsOn];
  else delete raw.dependsOn;
  delete raw.startDeps;
  if (requires.length) raw.requires = requires;
  else delete raw.requires;

  // ---- 穿透声明 needs ----
  // 和 dependsOn 不同：这里允许写"当前还没有登记卡"的模型 id（网关按需加载），
  // 所以不查 ids；只拦自指、非法 id、以及把静态服务卡误写进来。
  const needs = [];
  for (const value of Array.isArray(input.needs) ? input.needs : []) {
    const needId = cleanText(typeof value === 'string' ? value : (value && typeof value === 'object' ? value.id : ''));
    if (!needId) continue;
    if (needId === id) { errors.push('needs 里不能写自己'); continue; }
    if (!ID_RE.test(needId)) { errors.push(`needs 里的「${needId}」不是合法 id`); continue; }
    if (ids.has(needId)) {
      errors.push(`needs 里的「${needId}」是静态服务卡，请用 dependsOn / requires 声明`);
      continue;
    }
    if (!needs.includes(needId)) needs.push(needId);
  }
  if (needs.length) raw.needs = needs;
  else delete raw.needs;

  // ---- 模型能力：needs 之上的「能力卡声明」（打包勾选列表的唯一真源） ----
  // 表单给的是逗号/换行分隔的字符串，API 也可以直接给数组；统一收成契约形状。
  const parseModelIds = (value) => {
    const list = Array.isArray(value) ? value : String(value || '').split(/[,，\r\n]+/);
    const out = [];
    for (const entry of list) {
      const item = typeof entry === 'string' ? entry.trim().split(/\s+/)[0] : cleanText(entry && entry.id);
      if (!item) continue;
      if (!ID_RE.test(item)) { errors.push(`模型 id「${item}」不合法`); continue; }
      if (!out.includes(item)) out.push(item);
    }
    return out;
  };
  if ('models' in input) {
    const form = input.models && typeof input.models === 'object' ? input.models : {};
    const requiredIds = parseModelIds(form.required);
    const optionalIds = parseModelIds(form.optional).filter((item) => !requiredIds.includes(item));
    if (requiredIds.length || optionalIds.length) {
      const declared = {
        required: requiredIds,
        optional: optionalIds.map((item) => ({ id: item })),
      };
      const note = cleanText(form.note);
      if (note) declared.note = note;
      raw.models = declared;
    } else {
      delete raw.models;
    }
  }

  // ---- MCP / Skill 能力声明 ----
  // 表单只暴露最常用的几个键；command/args/tools 这类复杂键按逗号/换行拆，
  // 没暴露到的键（restart、timeout 等）仍在 base 里原样保留。
  // MCP / Skills 已迁到 data/assets/{mcp,skills}.json：注册表单不再提交这两个字段，
  // 后端也不再往服务卡里写（保留这段空注释是为了让"这里曾经写过"可追溯）。

  // ---- 启停 ----
  // start 只看 start.script；stop 按表单的下拉三态重建；restart 与 args / cwd / timeoutMs
  // 这些表单没覆盖的键一律原样保留（wsl 的 restart:true、模型的 stop:false 不能被"改个名字"抹掉）
  const startScript = cleanText(input.startScript);
  const control = { ...(base.control && typeof base.control === 'object' ? base.control : {}) };
  if (startScript) control.start = { ...(control.start || {}), script: startScript };
  else delete control.start;

  // 只有表单明确给了 stopMode 才动 stop：API 直连（不带这个字段）保持文件里的原写法
  const stopMode = cleanText(input.stopMode);
  if (stopMode === 'off') {
    control.stop = false;
  } else if (stopMode === 'script') {
    const stopScript = cleanText(input.stopScript);
    if (!stopScript) {
      errors.push('停止方式选了「优雅停机脚本」，但没填停止脚本路径');
    } else {
      const prev = control.stop && typeof control.stop === 'object' ? control.stop : {};
      control.stop = { ...prev, script: stopScript };
      const note = cleanText(input.stopNote);
      if (note) control.stop.note = note;
      else delete control.stop.note;
    }
  } else if (stopMode === 'auto') {
    // 默认强杀：脚本要去掉；note 留作停止按钮的悬停说明，没有就整个删掉（别留空对象）
    const note = cleanText(input.stopNote);
    if (note) control.stop = { note };
    else delete control.stop;
  } else if (stopMode) {
    errors.push(`未知的停止方式 ${stopMode}`);
  }

  if (Object.keys(control).length) raw.control = control;
  else delete raw.control;

  const workDir = cleanText(input.workDir);
  if (workDir) raw.workDir = workDir;
  else delete raw.workDir;
  const startHint = cleanText(input.startHint);
  if (startHint) raw.startHint = startHint;
  else delete raw.startHint;
  const desc = cleanText(input.desc);
  if (desc) raw.desc = desc;
  else delete raw.desc;

  // ---- 编译期资产 asset ----
  // 只有表单/API 明确给了这一项才动（跟 stopMode 同一口径）：表单总是下发布尔值，
  // API 直连不带 asset 键时保留文件里的原值，不因为"只改个名字"把 asset 抹掉。
  if ('asset' in input) {
    if (input.asset === true || input.asset === 'true' || input.asset === 1) raw.asset = true;
    else delete raw.asset;
  }

  // 是否在架构健康图里隐藏：API 直连不带 hidden 时保留文件里的原值。
  if ('hidden' in input) {
    if (input.hidden === true || input.hidden === 'true' || input.hidden === 1) raw.hidden = true;
    else delete raw.hidden;
  }

  // 路径边界必须在落盘前校验：脚本会被 PowerShell 执行，日志会被 tail 读取，
  // .env 会被写入；只校验“是不是字符串”等于开放任意文件读写。
  errors.push(...pathguard.validateServicePaths(raw));

  return { errors, raw };
}

/** 按 catalog 的字段顺序输出：文件 diff 才不会因为"键位置变了"整段翻红 */
function orderKeys(raw) {
  const out = {};
  for (const key of Object.keys(catalog.FIELDS)) {
    if (raw[key] !== undefined) out[key] = raw[key];
  }
  for (const [key, value] of Object.entries(raw)) {
    if (out[key] === undefined) out[key] = value;
  }
  return out;
}

function writeRaw(id, raw) {
  const file = writeFileOf(id);
  const body = `${JSON.stringify(orderKeys(raw), null, 2)}\n`;
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, body, 'utf8');
  fs.renameSync(temp, file);
}

/**
 * 写完立刻重读一遍全量清单：配置错了（成环、id 与文件名不一致、JSON 坏了）
 * 当场回滚，别把一台起不来的平台留给下一次请求。
 */
function verifyOrRollback(id, rollback) {
  const { list, issues } = registry.services();
  const errors = issues
    .filter((issue) => issue.level === 'error' && issue.service === id)
    .map((issue) => issue.text);
  // 成环的 root 不一定是刚写的这条，得单独按"环里含不含它"判（findCycles 只认 requires，即启动死锁）
  for (const cycle of graph.findCycles(list)) {
    if (cycle.includes(id)) errors.push(`必选依赖成环（启动死锁）：${cycle.join(' → ')}`);
  }
  if (!errors.length) return { ok: true };
  try { rollback(); } catch { /* 回滚失败也要把错误原样返回 */ }
  return { ok: false, errors };
}

function create(input) {
  const opts = options();
  // 不做 toLowerCase：文件名即 id，悄悄改名比报错更难排查
  const id = cleanText(input && input.id);
  if (!ID_RE.test(id)) {
    return {
      ok: false,
      errors: [
        `服务 id 只能用字母（可大写）、数字、点、下划线、短横线（1~48 字符，不能以 _ 开头），当前是「${id}」`,
      ],
    };
  }
  const ids = new Set(opts.services.map((service) => service.id));
  if (ids.has(id)) return { ok: false, errors: [`服务「${id}」已经存在（data/services/${id}.json）`] };
  const modelErrors = rejectStaticModelCard(input, null);
  if (modelErrors.length) return { ok: false, errors: modelErrors };

  const { errors, raw } = buildRaw(input, { id, ids, opts });
  if (errors.length) return { ok: false, errors };

  writeRaw(id, raw);
  const checked = verifyOrRollback(id, () => fs.unlinkSync(writeFileOf(id)));
  if (!checked.ok) return checked;
  return { ok: true, id, file: `data/services/${id}.json` };
}

function update(id, input) {
  const opts = options();
  const wanted = cleanText(id);
  if (!ID_RE.test(wanted)) return { ok: false, errors: [`非法的服务 id「${wanted}」`] };
  const file = fileOf(wanted);
  if (!fs.existsSync(file)) return { ok: false, errors: [`服务「${wanted}」不存在`] };

  const before = fs.readFileSync(file, 'utf8');
  let base = {};
  try {
    base = JSON.parse(before.replace(/^\uFEFF/, ''));
  } catch (error) {
    return { ok: false, errors: [`data/services/${wanted}.json 不是合法 JSON，先修好它：${error.message}`] };
  }

  const modelErrors = rejectStaticModelCard(input, base);
  if (modelErrors.length) return { ok: false, errors: modelErrors };
  const ids = new Set(opts.services.map((service) => service.id));
  const { errors, raw } = buildRaw({ ...input, base }, { id: wanted, ids, opts });
  if (errors.length) return { ok: false, errors };

  // 变更前先存快照：历史是旁路，存不上不拦保存
  const snapshot = defhistory.saveBefore(wanted, before, { action: 'update' });
  writeRaw(wanted, raw);
  const checked = verifyOrRollback(wanted, () => fs.writeFileSync(writeFileOf(wanted), before, 'utf8'));
  if (!checked.ok) return checked;
  return { ok: true, id: wanted, file: `data/services/${wanted}.json`, version: snapshot ? snapshot.version : null };
}

/**
 * 谁在引用这个服务：dependsOn / requires / 日志引用。删之前必须问一句。
 * dependsOn 的条目可能是 `{id}` 对象（历史写法还带 start 标记），必须走归一化再比对 id——
 * 直接 `includes(id)` 会漏掉对象形状的那些引用，删完才发现别人起不来。
 */
function referencesOf(id) {
  const raw = catalog.readServiceFiles([]);
  const refs = [];
  for (const item of raw) {
    if (String(item.id) === id) continue;
    const depends = catalog.normalizeDependsOn(item, String(item.id), []).dependsOn;
    const requires = Array.isArray(item.requires) ? item.requires : [];
    for (const [field, label, list] of [
      ['dependsOn', '下游', depends],
      ['requires', '强依赖', requires],
      ['needs', '穿透声明', Array.isArray(item.needs) ? item.needs : []],
    ]) {
      if (list.includes(id)) refs.push(`${item.id} 的${label}（${field}）`);
    }
    for (const source of Array.isArray(item.logs) ? item.logs : []) {
      if (source && String(source.service) === id) refs.push(`${item.id} 的日志源引用`);
    }
  }
  return refs;
}

function remove(id, { force = false } = {}) {
  const wanted = cleanText(id);
  if (!ID_RE.test(wanted)) return { ok: false, errors: [`非法的服务 id「${wanted}」`] };
  const file = fileOf(wanted);
  if (!fs.existsSync(file)) return { ok: false, errors: [`服务「${wanted}」不存在`] };

  const refs = referencesOf(wanted);
  if (refs.length && !force) {
    return {
      ok: false,
      refs,
      errors: [`「${wanted}」还被 ${refs.length} 处引用，先摘掉这些引用再删（或确认强制删除）`],
    };
  }

  // 删卡也留快照：删错的服务可以从 data/history/services/<id>/ 找回内容
  const snapshot = defhistory.saveBefore(wanted, fs.readFileSync(file, 'utf8'), { action: 'remove' });
  fs.unlinkSync(file);
  return { ok: true, id: wanted, forced: refs.length > 0, refs, version: snapshot ? snapshot.version : null };
}

/**
 * 回滚到某个历史快照。
 * 流程与 update 相同：先把当前内容存成快照（action:'restore'，回滚本身可撤销），
 * 写入目标版本，verifyOrRollback 不过就回滚——绝不让坏配置留在盘上。
 */
function restore(id, version, { by = 'board' } = {}) {
  const wanted = cleanText(id);
  if (!ID_RE.test(wanted)) return { ok: false, errors: [`非法的服务 id「${wanted}」`] };
  const file = fileOf(wanted);
  if (!fs.existsSync(file)) return { ok: false, errors: [`服务「${wanted}」不存在，恢复历史请手动把快照内容写回 data/services/${wanted}.json`] };

  const snap = defhistory.read(wanted, version);
  if (!snap) return { ok: false, errors: [`历史版本「${version}」不存在（可先查 GET /api/services/${wanted}/history）`] };
  if (!String(snap.content || '').trim()) return { ok: false, errors: [`历史版本「${version}」内容为空，拒绝恢复`] };

  const current = fs.readFileSync(file, 'utf8');
  const snapshot = defhistory.saveBefore(wanted, current, { action: 'restore', by });
  fs.writeFileSync(writeFileOf(wanted), snap.content, 'utf8');
  const checked = verifyOrRollback(wanted, () => fs.writeFileSync(writeFileOf(wanted), current, 'utf8'));
  if (!checked.ok) return checked;
  return { ok: true, id: wanted, version: snap.version, at: snap.at, action: snap.action, prevVersion: snapshot ? snapshot.version : null };
}

/** 历史清单（给 API 与注册页的「历史」弹窗用） */
function history(id) {
  return { ok: true, id: cleanText(id), versions: defhistory.list(id), keep: defhistory.KEEP };
}

module.exports = {
  ID_RE,
  fileOf,
  options,
  list,
  gapsOf,
  probeFormat,
  probeNeedsPath,
  // 纯函数形式（不写盘）：脚本/测试可以单点验证"表单输入 → 落盘 raw"的映射
  buildRaw,
  create,
  update,
  remove,
  restore,
  history,
  referencesOf,
  suggestPort,
  usedPorts,
};
