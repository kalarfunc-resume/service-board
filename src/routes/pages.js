'use strict';

/* ===== 页面路由 =====
 * GET /        架构健康图（服务端直出首屏 HTML + 状态）
 * GET /logs    聚合日志入口：默认「所有日志」（所有服务按时间归并），标签栏可切到单个服务
 * GET /logs/:id 同一张页面，深链到某个服务
 * GET /events  安全审计 · 操作事件流
 * GET /deps    安全审计 · 依赖清单
 * GET /assets          研发资产登记 · 开发资产
 * GET /assets/skills   研发资产登记 · Skills
 * GET /assets/mcp      研发资产登记 · MCP
 */
const express = require('express');
const registry = require('../services/registry');
const eventSources = require('../logs/events');
const { getState } = require('../observe/state');
const deps = require('../audit/deps');
const servicedefs = require('../services/servicedefs');
const servicekeys = require('../services/servicekeys');
const catalog = require('../services/catalog');
const layout = require('../services/layout');
const assets = require('../assets/scanner');
const capabilities = require('../assets/capabilities');
const metrics = require('../observe/metrics');
const { ASSET_VERSION, readBoard } = require('../core/appinfo');
const wrap = require('../core/wrap');

const router = express.Router();

/**
 * 阉割版面板：由「打包为应用」生成，config/board.json 里有 `lite` 段。
 * 它只服务安装包迁移过来的服务，所以隐藏「服务注册 / 依赖清单」这类平台级入口；
 * 架构图、聚合日志、事件流照常可用（运维要看的就是这几个）。
 */
const LITE = readBoard().lite || null;

// ---------------------------------------------------------------- 页面标题
/**
 * 浏览器标题统一成 `<页面名> · <平台名>`，页面名与左侧导航文案一致：
 *   架构健康图 / 服务注册 / 聚合日志 / 开发资产 / Skills / MCP / 操作事件流 / 依赖清单
 * 平台名取 `data/services/_meta.json` 的 title（改一处全站生效），兜底与 `state.js` 一致。
 * 别在模板里写死平台名：日志页原来写死"智能服务集群运维平台"、依赖页写的是分组名"安全审计"，
 * 一改 _meta.json 就对不上。
 */
const PAGE_NAMES = {
  arch: '架构健康图',
  registry: '服务注册',
  logs: '聚合日志',
  assets: '开发资产',
  assetsSkills: 'Skills',
  assetsMcp: 'MCP',
  events: '操作事件流',
  deps: '依赖清单',
};

function pageTitleOf(key) {
  const { config } = registry.services();
  return `${PAGE_NAMES[key]} · ${config.title || '智能服务集群运维平台'}`;
}

// ---------------------------------------------------------------- 页面
router.get('/', wrap(async (req, res) => {
  const state = await getState(true);
  // 顶栏的 24h 可用率色条：数据来自每分钟的定时采样，60s 缓存；失败就藏条，别挡住首页
  let uptime = null;
  try { uptime = await metrics.summary(24); } catch { uptime = null; }
  res.render('index', {
    state,
    uptime,
    assetV: ASSET_VERSION,
    active: 'arch',
    lite: LITE,
    pageTitle: `${PAGE_NAMES.arch} · ${state.title}`,
  });
}));

/**
 * 日志页导航：一级 = **架构健康图的层**（`_meta.layerLabels` 的顺序），
 * 二级 = 该层下有日志文件的服务，三级 = 同一服务挂的多个文件（以及按规则拆出来的分组页签）。
 *
 * 一级为什么跟着层走：日志回答的是"哪个服务在说话"，而层就是它在架构图上的位置——
 * 以前按 `logsNav` 手写分类（接入层 / 模型网关…），加一个服务就得想着再补一条分类，
 * 结果日志页的分类和架构图各说各话。现在层是唯一真源（`_meta.json` 的 layerLabels），
 * 服务换层，日志页跟着换。
 *
 * 例外是「本平台日志」：平台自己的几份日志高频排查，单独提到「所有日志」之后、各层之前，
 * 一份文件一个二级条目，点一下直达，不用先选服务再在三级里翻文件。它不改变 ServiceBoard
 * 卡在服务层/业务中台的归属，只是日志页的一个快捷分类。
 *
 * 引用的日志（`{"service": "<id>"}`）不再另算一个条目：那些文件的主人自己就在同一层里，
 * 各归各家才不会同一个模型在两个分类下各出现一次。
 */
function logCategories() {
  const { config, list } = registry.services();
  const layers = Array.isArray(config.layerLabels) ? config.layerLabels : [];

  // 只留"自己的"文件：引用别人的那几条 owner 指向别人，不算这个服务的源。
  // 前端 `?source=N` 是这套数组的下标，`GET /api/logs/:id` 用同一套过滤，两边顺序必须一致。
  const sourcesOf = (service) => (service.logs || [])
    .filter((item) => item && item.path && (item.owner || service.id) === service.id)
    .map((item, index) => ({ label: item.label || `日志 ${index + 1}`, path: item.path, index }));

  const itemOf = (service, sources) => ({
    key: service.id,
    serviceId: service.id,
    label: service.name,
    host: service.host || '',
    port: service.port || '',
    source: 0,
    sources,
  });

  const categories = [];
  const placed = new Set();

  // 平台自身日志：每个文件一个二级条目，source 保留它在服务 logs[] 里的原下标
  // （接口 /api/logs/:id 按那个下标取文件，不能从 0 重编）。服务层不再重复列「服务治理运维平台」。
  const board = list.find((service) => service.id === 'ServiceBoard');
  const boardSources = board ? sourcesOf(board) : [];
  if (boardSources.length) {
    // 本平台日志已从服务层的二级条目里摘出，也别掉进「未分层」兜底
    placed.add(board.id);
    categories.push({
      id: '本平台日志',
      name: '本平台日志',
      desc: '平台自身日志 · 每份文件一个入口',
      items: boardSources.map((source) => ({
        key: `ServiceBoard/${source.index}`,
        serviceId: board.id,
        label: source.label,
        host: board.host || '',
        port: board.port || '',
        source: source.index,
        sources: [source],
      })),
    });
  }

  for (const label of layers) {
    const items = [];
    for (const service of list) {
      if (service.layer !== label) continue;
      if (service.id === 'ServiceBoard') continue;   // 日志已在「本平台日志」，服务层不再重复列一份
      const sources = sourcesOf(service);
      if (!sources.length) continue;
      items.push(itemOf(service, sources));
      placed.add(service.id);
    }
    if (items.length) {
      categories.push({
        id: label,
        name: label,
        desc: `${label} · ${items.length} 个服务有日志`,
        items,
      });
    }
  }

  // 层写错（不在 layerLabels 里）的服务也得看得见：单独兜底一类，
  // 否则它们的日志会在日志页上凭空消失，比"少一层"更难排查。
  const stray = list.filter((service) => !placed.has(service.id) && sourcesOf(service).length);
  if (stray.length) {
    categories.push({
      id: '未分层',
      name: '未分层',
      desc: '这些服务的 layer 不在 _meta.json 的 layerLabels 里，建议先去 /registry 补齐',
      items: stray.map((service) => itemOf(service, sourcesOf(service))),
    });
  }
  return categories;
}

/** 把 `:id` / `?item=` 解析成（分类, 条目）：:id 既可以是分类 id，也可以是服务 id（老链接） */
function resolveLogNav(categories, wantedId, wantedItem) {
  // 老链接兼容：平台日志原先挂在服务层（item=ServiceBoard / /logs/ServiceBoard），
  // 现在统一落到「本平台日志」的第一份文件，别点开后跳到别的服务。
  if (wantedItem === 'ServiceBoard' || wantedId === 'ServiceBoard') {
    const boardCategory = categories.find((entry) => entry.id === '本平台日志');
    if (boardCategory) return { category: boardCategory, item: boardCategory.items[0] };
  }
  let category = categories.find((item) => item.id === wantedId) || null;
  if (category) {
    const item = category.items.find((entry) => entry.key === wantedItem)
      || category.items.find((entry) => entry.serviceId === wantedItem)
      || category.items[0]
      || null;
    return { category, item };
  }
  for (const candidate of categories) {
    const hit = candidate.items.find((entry) => entry.serviceId === wantedId);
    if (hit) return { category: candidate, item: hit };
  }
  return { category: null, item: null };
}

/**
 * /logs            → 所有日志（默认）：全部服务的日志按时间归并
 * /logs/:id        → :id 是分类 id（按层名 / access）或服务 id（深链）
 * `?item=` 选二级条目，`?source=N` 选文件，`?level=warn` 设等级阈值，都给深链用。
 */
router.get(['/logs', '/logs/:id'], wrap(async (req, res) => {
  const categories = logCategories();
  const wanted = req.params.id || 'all';
  const wantedItem = String(req.query.item || '');
  const initialLevel = String(req.query.level || '');

  // 按文件路径去重：同一个文件被两个服务登记时，聚合视图只会读一遍
  const total = new Set(categories.flatMap((category) => category.items
    .flatMap((item) => item.sources.map((source) => source.path)))).size;
  const allText = `全部服务 · ${total} 个日志源 · 按时间归并`;

  const render = (payload) => res.render('logs', {
    assetV: ASSET_VERSION,
    active: 'logs',
    lite: LITE,
    categories,
    allText,
    initialLevel,
    pageTitle: pageTitleOf('logs'),
    // 同一个模板也服务 /events；这里必须给回默认值 —— EJS 访问未定义变量会直接抛
    // ReferenceError，模板里写 `pageHeading || '聚合日志'` 并不能兜底。
    pageHeading: '聚合日志',
    allLabel: '所有日志',
    apiBase: '/api/logs',
    ...payload,
  });

  if (!categories.length) {
    // 一个都没配：给空页面，明确提示去哪配
    return render({
      service: { id: 'all', name: '所有日志', host: '', port: '', empty: true },
      sources: [], activeCategory: 'all', activeItem: '', initialSource: 0,
    });
  }
  if (wanted === 'all') {
    return render({
      service: { id: 'all', name: '所有日志', host: '', port: '', sourceCount: total },
      sources: [], activeCategory: 'all', activeItem: '', initialSource: 0,
    });
  }

  const { category, item } = resolveLogNav(categories, wanted, wantedItem);
  if (!category || !item) {
    const exists = registry.find(wanted);
    if (!exists) return res.status(404).send('未知服务');
    // 服务在，但没登记日志源：仍然渲染页面，让中间显示"未配置日志源"
    return render({
      service: { id: exists.id, name: exists.name, host: exists.host, port: exists.port },
      sources: [], activeCategory: '', activeItem: '', initialSource: 0,
    });
  }

  const initialSource = req.query.source === undefined
    ? item.source
    : Math.max(0, Number.parseInt(req.query.source, 10) || 0);
  const owner = registry.find(item.serviceId) || {};
  render({
    service: {
      id: item.serviceId,
      name: item.label,
      host: owner.host || '',
      port: owner.port || '',
    },
    sources: item.sources,
    activeCategory: category.id,
    activeItem: item.key,
    initialSource,
  });
}));

/**
 * 操作事件流：安全审计的第一项，与聚合日志平级，复用同一个模板与前端 JS，只换接口地址和数据源。
 * 分类不是架构层，而是「哪一类事件」——事件流回答「谁发起了什么、结果是什么」，
 * 服务内部响应属于聚合日志，不混在这里。
 */
function eventCategories() {
  return [{
    id: '操作事件流',
    name: '操作事件流',
    desc: '人或 AI 的操作与任务执行结果；服务内部响应请看「聚合日志」',
    items: eventSources.sources().map((source) => ({
      key: source.id,
      serviceId: source.id,
      label: source.label,
      host: '',
      port: '',
      source: 0,
      sources: [{ label: source.label, path: source.path, index: 0 }],
    })),
  }];
}

router.get(['/events', '/events/:id'], wrap(async (req, res) => {
  const categories = eventCategories();
  const total = eventSources.sources().length;
  const wanted = req.params.id || 'all';
  let service = { id: 'all', name: '操作事件流', host: '', port: '', sourceCount: total };
  let activeCategory = 'all';
  let activeItem = '';

  if (wanted !== 'all') {
    const item = categories[0].items.find((entry) => entry.serviceId === wanted);
    if (!item) return res.status(404).send('未知事件源');
    service = { id: item.serviceId, name: item.label, host: '', port: '' };
    activeCategory = categories[0].id;
    activeItem = item.key;
  }

  res.render('logs', {
    assetV: ASSET_VERSION,
    active: 'events',
    lite: LITE,
    categories,
    allText: `全部事件 · ${total} 个源 · 按时间归并`,
    initialLevel: String(req.query.level || ''),
    pageTitle: pageTitleOf('events'),
    pageHeading: '操作事件流',
    allLabel: '全部事件',
    apiBase: '/api/events',
    service,
    sources: [],
    activeCategory,
    activeItem,
    initialSource: 0,
  });
}));

/**
 * 服务注册：数据契约（data/services/<id>.json）的图形化入口。
 * 列表由 src/servicedefs.list() 直出（含"端口是怎么来的"），增改删走 /api/services。
 */
router.get('/registry', wrap(async (req, res) => {
  // 阉割版面板没有平台级注册表：迁移来的服务是安装包的一部分，不该在目标机器上被改
  if (LITE) return res.redirect('/');
  const data = servicedefs.list();
  // 工程布局体检（docs/project-layout.md）：只读、30s 缓存，问题并入「配置问题」区块。
  // 只展示 error / warn —— info 是"日志还没生成"这类正常状态，不该占据告警位。
  const layoutIssues = layout.scan(catalog.readServiceFiles([])).findings
    .filter((finding) => finding.level === 'error' || finding.level === 'warn')
    .map((finding) => ({
      level: finding.level,
      service: finding.project,
      text: `[工程布局] ${finding.message}`,
    }));
  res.render('registry', {
    assetV: ASSET_VERSION,
    active: 'registry',
    lite: LITE,
    pageTitle: `${PAGE_NAMES.registry} · ${data.title}`,
    registry: { ...data, issues: [...data.issues, ...layoutIssues] },
    options: servicedefs.options(),
    // 每个服务一把注册密钥（列表只给掩码；明文要点开弹窗现取）
    keys: servicekeys.list(),
  });
}));

/**
 * 研发资产不构成运行时分层，三个二级页共用 assets.ejs：传 kind 决定渲染哪张表，
 * 不做页内 tab —— 三个菜单项各自是独立路由，可直接深链 / 刷新 / 分享。
 * 阉割版面板不含研发入口，与安全审计页同口径重定向回首页。
 */
function renderAssets(res, kind, active) {
  if (LITE) return res.redirect('/');
  return res.render('assets', {
    assetV: ASSET_VERSION,
    active,
    lite: LITE,
    kind,
    assets: assets.snapshot(),
    caps: capabilities.list(),
    pageTitle: pageTitleOf(active),
  });
}
router.get('/assets', wrap(async (req, res) => renderAssets(res, 'devAssets', 'assets')));
router.get('/assets/skills', wrap(async (req, res) => renderAssets(res, 'skills', 'assetsSkills')));
router.get('/assets/mcp', wrap(async (req, res) => renderAssets(res, 'mcp', 'assetsMcp')));

router.get('/deps', wrap(async (req, res) => {
  // 依赖清单是平台级审计视图；阉割版只保留运行与排障入口
  if (LITE) return res.redirect('/');
  const snapshot = await deps.snapshot({ force: req.query.force === '1' });
  res.render('deps', {
    assetV: ASSET_VERSION,
    active: 'deps',
    lite: LITE,
    deps: snapshot,
    pageTitle: pageTitleOf('deps'),
  });
}));

module.exports = router;
