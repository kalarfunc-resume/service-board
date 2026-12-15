'use strict';

/* ===== 观测聚合（observe/state） =====
 * 观测（observe）：把 collect/ 各采集器的结果汇总成看板快照，再交给 present/graph 投影。
 * 聚合规则只认服务卡片字段与 data/dictionary.json 的词表（probes / kinds），不写死业务服务。
 * 一次采集 → 页面/接口要的状态快照：探活、端口反查、WSL 采样、网关注册表全在这里汇总。
 * 视图投影（依赖树 buildTree / 分层图 buildArch / 文案与标签）是纯函数，统一在 src/observe/present.js。
 * 缓存 4s + stale-while-revalidate：过期先给旧值、后台重建，采集几百毫秒也不会让页面卡在上一轮。
 * 写操作后调 invalidateState()，下一轮必须重建。
 */
const registry = require('../services/registry');
const { probeAll } = require('../collect/probe');
const processes = require('../collect/processes');
const runrecord = require('../collect/runrecord');
const gatewayModels = require('../clients/gatewaymodels');
const envfile = require('../services/envfile');
const graph = require('../services/graph');

const staleness = require('../collect/staleness');
const taskStatus = require('../collect/tasks');
const daemonguard = require('../control/daemonguard');
const crypto = require('node:crypto');
const appinfo = require('../core/appinfo');

// 一次完整采集约 2s（网关 2s + 探活并行），TTL 必须覆盖前端轮询周期 3s，
// 否则每轮询都 miss，页面看起来一直在转。
const STATE_TTL_MS = 4000;

let stateCache = { at: 0, value: null };
// 后台刷新中的 Promise：多个请求同时命中过期快照时只重建一次
let refreshPending = null;

/**
 * 状态文案来自 `data/dictionary.json`：同一份词表前后端共用，
 * 后端不再维护第二份 STATUS_TEXT（以前改文案要改两处，加 kind 会静默落到 web 的表）。
 * 每次 buildState 都会同步一次，改 dictionary 不用重启。
 */
let activeDictionary = { version: 0, statuses: {}, kinds: {}, tones: {} };

/**
 * 没走 HTTP 探活的节点（网关托管的模型）的占位结果：
 * 探活字段一律为空，状态口径由网关快照给——见 buildState 里 modelInfo 那段。
 */
const NO_PROBE = {
  online: false, httpStatus: 0, latencyMs: null, status: 'offline', metrics: [], error: null, body: null,
};

function statusText(kind, status) {
  // 规划中的服务没有进程，统一显示，不参与健康归因
  if (status === 'planned') return (activeDictionary.statuses.planned || {}).text || '规划中';
  const meta = (activeDictionary.kinds || {})[kind] || {};
  return (meta.text || {})[status] || status;
}

/** 状态语义：tone（配色）与 rank（告警排序），可视化与告警面板按它排序上色 */
function statusMeta(status) {
  return (activeDictionary.statuses || {})[status] || null;
}

// 视图投影是纯函数，统一放在 present.js；这里解构成本地名字，下面正文不用改
const {
  buildTree, flattenTree, buildArch, launchOf,
  deviceLabel, fmtGiB, localStamp,
} = require('./present');
// 契约派生口径在 services/labels（层名词表 / 网关注册 id），不在投影层
const { layerLabelsOf, modelIdOf } = require('../services/labels');


/**
 * 模型卡片不再由看板按网关快照"临时补"：
 * 静态清单里没有模型卡，运行中的模型由 ModelGateWay 通过 `/api/registry/cards/sync`
 * 登记到 `data/run/registered-cards.json`（带 owner / layer / TTL），
 * `catalog.load()` 已经把它们并进 declared，和静态卡走同一条归一化 / 探活 / 投影链路。
 * 这里只负责状态口径：登记的模型卡（model:true）以网关在线为准；外部引擎型登记卡走普通探活。
 */

/** 运行环境层卡片上的副标题：vmmem 总量 + guest 实际已用。 */
function envSubtitle(env) {
  if (!env) return '';
  if (!env.running) return '未运行';
  const toGB = (mb) => `${(Number(mb) / 1024).toFixed(1)} GB`;
  const vm = env.memoryMB === null ? '—' : toGB(env.memoryMB);
  const guest = env.guest ? `${toGB(env.guest.usedMB)} 已用` : '';
  return guest ? `vmmem ${vm} · ${guest}` : `vmmem ${vm}`;
}

/** Node 服务器卡片的副标题：PID + 驻留内存 + 已运行多久 */
function nodeSubtitle(node) {
  if (!node) return '';
  return [`PID ${node.pid}`, `${node.memoryMB} MB`, node.uptimeText].filter(Boolean).join(' · ');
}

/** 手机端应用卡片的副标题：机型/序列号 + 装机版本（没装就直说，别空着） */
function adbSubtitle(sample) {
  if (!sample) return '';
  if (!sample.supported) return 'adb 不可用';
  const target = sample.target;
  if (!target) return sample.devices && sample.devices.length ? '设备不可用' : '手机未连接';
  const name = target.model || target.serial;
  if (sample.installed === false) return `${name} · 未安装`;
  return `${name}${sample.versionName ? ` · v${sample.versionName}` : ''}`;
}

function serviceInfo(body) {
  if (!body || typeof body !== 'object') return null;
  return {
    worker: body.worker || null,
    initialized: body.initialized ?? body.ocr_initialized ?? null,
    warming: body.warming ?? body.ocr_warming ?? null,
    pid: body.pid ?? null,
  };
}

function editableFields(service) {
  const port = service.portSpec || {};
  // 端口没绑定 .env（外部托管/固定端口）时不提供在线编辑，避免写回一个没人读的文件
  const fields = port.file && port.key
    ? [{
      field: 'port',
      label: port.label || '端口',
      key: port.key,
      file: port.file,
      value: service.port,
    }]
    : [];
  for (const extra of service.extraFields || []) {
    const raw = envfile.readValue(extra.file, extra.key);
    fields.push({
      field: `extra:${extra.key}`,
      label: extra.label || extra.key,
      key: extra.key,
      file: extra.file,
      value: raw === null ? null : Number.parseInt(raw, 10),
    });
  }
  return fields;
}

function collectWarnings(services, byId, list) {
  const warnings = [];
  for (const service of services) {
    // 研发资产由平台托管或仅作登记，探活失败不代表组件库坏了，不进告警
    if (service.asset) continue;
    if (service.online && service.status === 'unknown' && service.process) {
      warnings.push(
        `${service.name}：端口 ${service.port} 返回的不是预期的健康信息，`
        + `可能被 ${service.process.name || '其他程序'}(PID ${service.process.pid}) 占用`
      );
      continue;
    }
    if (!service.online && service.process) {
      // 手动停机后的 3s 内端口表还是旧快照，仍指向刚被停掉的 PID——这不是健康检查失败。
      // 只抑制这一条 PID；若占用者换了（守护抢拉起、别的程序顶端口），照常告警。
      const last = runrecord.lastStop(service.id);
      const justStopped = last && last.pid === service.process.pid
        && Date.now() - last.at < runrecord.STOP_WINDOW_MS;
      if (justStopped) continue;
      warnings.push(
        `${service.name} 健康检查失败，但端口 ${service.port} 被 ${service.process.name || '未知进程'}`
        + `(PID ${service.process.pid}) 占用`
      );
    }
  }
  const gateway = byId.ModelGateWay;
  // OCR worker 的登记卡 id 是 paddleocr（由网关在运行期登记，不在 data/services/ 里），不是 ocr：
  // 以前这里写 byId.ocr，永远取到 undefined，孤儿 worker 告警从来没触发过。
  const ocr = byId.paddleocr;
  if (gateway && gateway.online && ocr && ocr.online && gateway.info && gateway.info.worker === 'stopped') {
    warnings.push(
      `OCR worker 在线（PID ${ocr.info?.pid ?? '?'}），但网关认为 worker 未拉起：`
      + '可能是上次异常退出残留的孤儿进程，空闲回收不会生效'
    );
  }
  const webRaw = list.find((item) => item.id === 'web');
  const gatewayRaw = list.find((item) => item.id === 'ModelGateWay');
  if (webRaw && gatewayRaw) {
    const field = (webRaw.extraFields || []).find((item) => item.key === 'OCR_SERVICE_PORT');
    if (field) {
      const configured = envfile.readNumber(field.file, field.key, null);
      if (configured && gatewayRaw.port && configured !== gatewayRaw.port) {
        warnings.push(
          `Web 配置的网关端口 ${configured} 与网关实际端口 ${gatewayRaw.port} 不一致，识别请求会失败`
        );
      }
    }
  }
  // WSL2 的 vmmem 不主动归还内存：VM 里空着也可能占着十几 GB，
  // 这直接影响还能不能起下一个模型，所以差额超过 4GB 就提示回收。
  // 认 probeType 而不是"第一个 kind=env"：运行环境层现在不止 WSL 一家。
  const envService = services.find((service) => service.probeType === 'wsl');
  const env = envService && envService.env;
  if (env && env.running && env.guest && env.memoryMB) {
    const vmMB = Number(env.memoryMB);
    const guestMB = Number(env.guest.usedMB);
    if (vmMB - guestMB > 4096) {
      warnings.push(
        `WSL 的 vmmem 占 ${(vmMB / 1024).toFixed(1)}GB，但 guest 只用了 `
        + `${(guestMB / 1024).toFixed(1)}GB：多出来的 ${((vmMB - guestMB) / 1024).toFixed(1)}GB `
        + '是 WSL2 未归还的缓存，会挤占模型显存之外的主机内存。'
        + '可在 .wslconfig 开 autoMemoryReclaim=gradual，或在「运行环境」里重启 WSL'
      );
    }
  }
  // 平台端口被别人顶着：看板进程还在，但对外请求打到的是另一个程序
  const nodeRuntime = services.find((service) => service.node && service.node.stolen);
  if (nodeRuntime) {
    const info = nodeRuntime.node;
    warnings.push(
      `平台端口 ${info.port} 被 ${info.ownerName || '其他进程'}(PID ${info.ownerPid}) 占用，`
      + '对外请求可能打到了别的程序上。平台端口固定 9000（config\\board.json 是全仓唯一真源），'
      + '请腾退占用该端口的进程后重启平台，而不是给看板换端口'
    );
  }
  return warnings;
}

/* ===== 告警边沿 → 事件（事件总线链路的生产者） =====
 * warnings 是「此刻有哪些问题」，快照每 4s 重算一次；照着每轮转发会把同一条告警
 * 灌进总线无数遍。这里只投「变化」——新告警要连续 CONFIRM_ROUNDS 轮仍在才发
 * （滤探活抖动），已确认的告警消失时发恢复事件（board.warning.clear）。
 * 投递走平台自己的事件总线口 /api/bus/events（202 只代表入队）。通知服务与钉钉微服务
 * 拆回独立进程后，节点间一律靠事件总线通信：看板不找任何一张服务卡片的 /api/events，
 * 也不必引入消息客户端 —— package.json 的「只有 express + ejs，不要加库」仍然成立；
 * 地址取 appinfo（config/board.json，端口固定 9000），不给平台自身新增接口。
 * 全链路 fire-and-forget：总线没起、投递超时、非 2xx 都只丢事件，
 * 绝不让告警发不出去反过来拖垮状态快照。
 */
const NOTIFY_TIMEOUT_MS = 1500;
const WARNING_STREAM = 'notify.events';
// 告警要连续存在 CONFIRM_ROUNDS 轮（每轮 ≈4s 采集）才投事件：探活抖一下
// （网关重启中、磁盘忙导致超时）只闪一轮的不算数，别让通知服务跟着抖。
const CONFIRM_ROUNDS = 2;
// null = 首轮尚未建基线：平台刚启动时的存量告警不重发（事件是「变化」，不是「现状」）
let knownBefore = null;
// 确认队列：text -> 首次出现的轮次；连续 CONFIRM_ROUNDS 轮仍在才转正
let pendingSince = new Map();
let roundNo = 0;
let notifyFailureLogged = false;

/**
 * 一轮告警合并成一条事件：一轮最多一个请求，天然限流不刷屏。
 * biz_key 按本批内容取指纹，不同批次不会被通知服务的 5 分钟去重窗口互相吞掉。
 * @param {string[]} fresh 新确认的告警（可能为空——恢复事件时只有 cleared）
 * @param {string[]} cleared 已恢复（消失）的告警
 */
async function postWarningEvent(fresh, cleared) {
  const batch = `${fresh.join('\n')}||${cleared.join('\n')}`;
  const bizKey = crypto.createHash('sha1').update(batch).digest('hex').slice(0, 16);
  const sections = [];
  if (fresh.length) {
    sections.push(`新增 ${fresh.length} 条告警：\n${fresh.map((text, index) => `${index + 1}. ${text}`).join('\n')}`);
  }
  if (cleared.length) {
    sections.push(`恢复 ${cleared.length} 条：\n${cleared.map((text) => `- ${text}`).join('\n')}`);
  }
  const payload = {
    service: 'ServiceBoard',
    type: fresh.length && cleared.length ? 'board.warning.update'
      : fresh.length ? 'board.warning.new' : 'board.warning.clear',
    level: fresh.some((text) => /错误|失败|离线|占用/.test(text)) ? 'error'
      : (fresh.length ? 'warn' : 'info'),
    title: fresh.length && cleared.length
      ? `看板告警：新增 ${fresh.length} 条、恢复 ${cleared.length} 条`
      : fresh.length ? `看板新增 ${fresh.length} 条告警` : `看板恢复 ${cleared.length} 条告警`,
    text: sections.join('\n\n'),
    biz_key: bizKey,
    at: new Date().toISOString(),
  };
  const url = `http://${appinfo.HOST}:${appinfo.PORT}/api/bus/events`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stream: WARNING_STREAM, key: bizKey, payload }),
    signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
  });
  await response.text(); // 消费掉响应体，连接才能复用；503 = 总线不可达，按失败处理
  if (!response.ok) throw new Error(`/api/bus/events 返回 ${response.status}`);
}

/** 边沿检测（带确认窗口）后异步投递，原样返回 warnings —— 调用点仍是一行数组，不改快照结构 */
function withWarningEvents(warnings) {
  roundNo += 1;
  const current = new Set(warnings);

  // 首轮：只建基线不投递 —— 启动时的存量告警是「现状」
  if (knownBefore === null) {
    knownBefore = current;
    pendingSince = new Map();
    return warnings;
  }

  // 新出现 → 先进确认队列
  for (const text of current) {
    if (knownBefore.has(text) || pendingSince.has(text)) continue;
    pendingSince.set(text, roundNo);
  }
  // 连续 CONFIRM_ROUNDS 轮仍在 → 转正为「新告警」；中途消失就从队列里除名（抖动不出队）
  const fresh = [];
  for (const [text, since] of [...pendingSince]) {
    if (!current.has(text)) {
      pendingSince.delete(text);
      continue;
    }
    if (roundNo - since + 1 >= CONFIRM_ROUNDS) {
      fresh.push(text);
      pendingSince.delete(text);
      knownBefore.add(text);
    }
  }
  // 已确认在场的告警消失了 → 发恢复事件（巡检视角：掉过又回来了也值得知道）
  const cleared = [...knownBefore].filter((text) => !current.has(text));
  for (const text of cleared) knownBefore.delete(text);

  if (!fresh.length && !cleared.length) return warnings;

  void postWarningEvent(fresh, cleared)
    .then(() => { notifyFailureLogged = false; })
    .catch(() => {
      // 静默降级：只在「由好转坏」时提示一行，否则总线挂掉会每 4s 刷屏
      if (!notifyFailureLogged) {
        notifyFailureLogged = true;
        console.warn('[state] 告警事件入队失败（不影响看板状态）：检查 Mq 与通知服务');
      }
    });
  return warnings;
}

async function buildState() {
  const { config, dictionary, list: declared, issues } = registry.services();
  // 词表随配置热加载：改 dictionary.json 不用重启，下一轮采集就换文案
  activeDictionary = dictionary;
  const timeout = config.probeTimeoutMs || 2500;
  // 网关托管 / 接口登记的模型卡（model:true）**不自己探活**：网关的 /admin/models
  // 本来就会并行探一遍每个端点，平台再发一次等于每个模型每轮挨两次探活。
  // 外部引擎型登记卡（model:false）没有网关裁决状态，照旧走普通 HTTP 探活。
  const probed = declared.filter((service) => !service.model);

  // 网关采样和已知服务的探活必须并行。网关的 /admin/models 要并行探 4 个端点（~2s），
  // 而未监听端口的 connect 又可能被安全软件/隧道拖到 2s 才 refused；
  // 这两段串行 await 会让一次采集变成 4s 以上，页面 3s 一轮询就永远在转。
  const [gw, probedResults, baseRecords, listeners] = await Promise.all([
    gatewayModels.sample(),
    probeAll(probed, timeout),
    Promise.all(declared.map((service) => runrecord.readRecord(service.id))),
    processes.listListeners(),
  ]);
  // 按 id 回填成与 declared 等长的数组：没探的模型留 null，下面统一按网关快照取状态
  const probedById = new Map(probed.map((service, index) => [service.id, probedResults[index]]));
  const baseProbes = declared.map((service) => probedById.get(service.id) || null);

  // 静态卡 + 运行期登记卡都已在 declared 里，不再由观测层凭网关快照补卡片
  const list = declared;

  // 计划任务：先登记所有声明，再取快照。快照是 stale-while-revalidate，
  // 首次为空（详情显示"检查中"），后台查完下一轮自然就有了——绝不在这里等 PowerShell 冷启动。
  // 守护任务也走同一个采集器：卡片上的护盾读的就是它的 exists，不额外冷启一个 PowerShell。
  const daemonIds = daemonguard.listIds();
  const daemonSet = new Set(daemonIds);
  taskStatus.register([
    ...list.flatMap((service) => (service.tasks || []).map((task) => task.name)),
    ...daemonIds.map((id) => daemonguard.taskName(id)),
  ]);
  const taskSnapshot = taskStatus.snapshot();
  // 只有"计划任务确实存在"才算守护开启。快照还没回来时保持全灰（首次加载本就没有任务），
  // 绝不能拿清单兜底：清单只是"允许开守护"的白名单，拿它当状态会让开一个亮一片。
  const guardedIds = new Set(daemonIds.filter((id) => {
    const info = taskSnapshot.entries.get(daemonguard.taskName(id));
    return Boolean(info && info.exists === true);
  }));

  // 探活 / 启停记录与 declared 等长，不再有"运行期临时补卡"这一段
  const probes = baseProbes;
  const records = baseRecords;
  const portMap = processes.byPort(listeners);

  const services = list.map((service, index) => {
    // 没探活的节点（网关托管的模型）用空探活占位：下面 modelInfo 分支会把口径补上
    const probe = probes[index] || NO_PROBE;
    const controlCfg = service.control || {};
    // 静态能力（能否启停、由谁执行）来自 catalog，动态补卡的模型也得有兜底
    const capabilities = service.capabilities || { start: null, stop: null, restart: null };
    const record = records[index];
    // 运行环境节点：进程口径来自 vmmem，而不是端口反查
    const env = probe.env || null;
    const envProcess = env && env.running
      ? { pid: env.pid, name: env.processName || 'vmmem', memoryMB: env.memoryMB }
      : null;
    // Node 服务器节点：口径来自本进程自己报的数，端口归属另由 netstat 对账
    const nodeRun = probe.node || null;
    const nodeProcess = nodeRun
      ? { pid: nodeRun.pid, name: 'node', memoryMB: nodeRun.memoryMB }
      : null;
    // 手机端应用节点：口径来自 adb（设备是否连接 + 应用是否已安装）
    const adbRun = probe.adb || null;

    // 登记卡的存在性由登记者保证：网关只把"此刻在跑"的模型登记进来，
    // 所以 dynamic + model 的卡片只要网关在线就是 ready；网关离线则等 TTL 到期自动消失。
    // 外部引擎型登记卡（model:false）没走网关托管链路，状态照旧由平台探活决定。
    // 只有网关托管 / 登记为 model:true 的卡片才查网关运行态：
    // 外部引擎登记卡（model:false）即便 modelId 与注册表同名，也不能让 /admin/models 的
    // running=false 覆盖平台自己的探活（ComfyUI 不在网关的 runningModels() 里）。
    const gatewayManaged = Boolean(service.model);
    const registeredModel = Boolean(service.dynamic && service.model);
    const modelInfo = gatewayManaged && gw && gw.byId ? gw.byId[modelIdOf(service)] || null : null;
    const modelRunning = registeredModel ? Boolean(gw) : Boolean(modelInfo && modelInfo.running);
    const device = modelInfo ? deviceLabel(modelInfo) : '';
    const online = registeredModel ? Boolean(gw)
      : (modelInfo ? modelRunning : probe.online);
    const status = registeredModel ? (gw ? 'ready' : 'offline')
      : (modelInfo ? (modelRunning ? 'ready' : 'warming') : probe.status);
    const modelSubtitle = [
      device,
      modelInfo && modelInfo.vramMiB ? fmtGiB(modelInfo.vramMiB) : '',
    ].filter(Boolean).join(' · ');
    const fallbackSubtitle = env
      ? envSubtitle(env)
      : (adbRun ? adbSubtitle(adbRun) : nodeSubtitle(nodeRun));
    const subtitle = registeredModel
      ? (service.subtitle || modelSubtitle)
      : (modelInfo ? modelSubtitle
        : (service.dynamic ? (service.subtitle || '') : fallbackSubtitle));
    const gatewayMetrics = modelInfo
      ? [
        { label: '设备', value: `${device}${modelInfo.device ? `（${modelInfo.device}）` : ''}` },
        {
          label: '显存',
          value: modelInfo.vramMiB
            ? `${modelInfo.vramMiB} MiB · ${modelInfo.vramSource === 'measured' ? '实测' : '估算'}`
            : '—',
        },
        { label: '冷启动', value: modelInfo.coldStartS ? `${modelInfo.coldStartS}s` : '—' },
        { label: '互斥组', value: modelInfo.exclusiveGroup || '无' },
      ]
      : null;
    const registeredMetrics = service.dynamic
      && Array.isArray(service.metrics) && service.metrics.length
      ? service.metrics : null;
    const metrics = registeredModel
      ? (registeredMetrics || gatewayMetrics || [])
      : (gatewayMetrics || registeredMetrics || probe.metrics);

    // 计划任务：声明 + 运行状态（未注册是正常状态，不等于故障）
    const taskViews = (service.tasks || []).map((task) => {
      const info = taskSnapshot.entries.get(task.name) || null;
      const described = taskStatus.describe(info);
      // 267011 = 从未运行：Windows 会把"上次运行时间"填成 1999-11-30 这个哨兵值
      const neverRan = Boolean(described.neverRan);
      return {
        name: task.name,
        label: task.label || '',
        schedule: task.schedule || '',
        exists: info ? Boolean(info.exists) : null,
        state: info && info.exists ? info.state : '',
        stateText: described.stateText,
        tone: described.tone,
        lastRun: info && info.exists && !neverRan ? info.lastRun || '' : '',
        nextRun: info && info.exists ? info.nextRun || '' : '',
        lastResultText: info && info.exists ? taskStatus.resultText(info.lastResult) : '',
        action: info && info.exists ? [info.execute, info.arguments].filter(Boolean).join(' ') : '',
      };
    });

    return {
      id: service.id,
      name: service.name,
      kind: service.kind,
      // 运行期登记卡：前端分层图据此把组收敛到 owner 名下，并只给这类组画喇叭线
      dynamic: Boolean(service.dynamic),
      owner: service.owner || '',
      // 域是横切维度：层定行（layer 在下面和 planned 一起给）、域定簇；
      // 少带一个，前端就只能退回"按上游辖区"的老分组
      domain: service.domain || '',
      // 弱依赖：只画拓扑；一键启动不会代它拉起（那部分只认下面的 requires）
      dependsOn: service.dependsOn || [],
      // 强依赖：一键启动先拉它，起不来就中止
      requires: Array.isArray(service.requires) ? service.requires : [],
      // 穿透声明：透过网关需要的运行期登记卡（模型 id），由下面的 deps 注入挂到网关下一层
      needs: Array.isArray(service.needs) ? service.needs : [],
      // 业务关联（双向、不画线、不代为启停）：详情面板的「关联（业务协作）」读它
      related: Array.isArray(service.related) ? service.related : [],
      host: service.host,
      port: service.port,
      baseUrl: service.baseUrl,
      online,
      status,
      statusText: registeredModel
        ? (gw ? `已加载 · ${service.owner || '接口登记'}` : '登记未续约 · 等待 TTL 到期')
        : (modelInfo
          ? (modelRunning ? `已加载 · ${device || '模型'}` : '加载中 / 未就绪')
          : statusText(service.kind, probe.status)),
      // 语义化状态：tone 用于配色，rank 用于告警排序（可视化不必再解析中文文案）
      statusMeta: statusMeta(status),
      httpStatus: probe.httpStatus,
      latencyMs: probe.latencyMs,
      error: probe.error,
      metrics,
      info: serviceInfo(probe.body),
      env,
      node: nodeRun,
      // 手机端应用：设备/装机信息（详情信息块的"设备/已装版本/包名"读它）
      adb: adbRun,
      androidPackage: service.androidPackage || '',
      // 探活方式：前端据此区分"WSL 采样""Node 自检""ADB 设备"和普通 HTTP 探活，别按 kind 猜
      probeType: service.probeType || 'http',
      managed: Boolean(service.managed),
      // 守护开关：guardable = 清单里登记过（只有 A 类常驻服务），guarded = 计划任务实际存在
      guardable: daemonSet.has(service.id),
      guarded: guardedIds.has(service.id),
      warmup: service.warmup ? { label: service.warmup.label || '预热' } : null,
      logs: (service.logs || []).map((item) => item.label),
      startHint: service.startHint || '',
      // 「↗ 打开」：服务声明了 webPath 才有（卡片/详情抽屉用这个，别在前端拼端口）
      webUrl: service.webUrl || '',
      // MCP 能力：有声明才给对象（卡片角标 + 详情抽屉的接入信息都读它，前端不拼文案）
      mcp: service.mcp || null,
      // 计划任务：详情抽屉的「计划任务」卡片读这一份（含未注册/检查中两种未完成态）
      tasks: taskViews,
      desc: service.desc || (modelInfo ? modelInfo.notes : ''),
      workDir: service.workDir || '',
      // 展示用的安装位置：WSL 内路径等拿不到 Windows 工作目录时由 data/services/*.json 单独登记
      installPath: service.installPath || '',
      process: envProcess || nodeProcess || portMap.get(service.port) || null,
      planned: Boolean(service.planned),
      // 编译期资产标记：分层图 buildArch 的 walk 靠它把公共库从架构健康图里完全剔除，
      // 不带这一路，present.js 里的 byId.get(node.id).asset 在快照里永远是 undefined。
      asset: Boolean(service.asset),
      layer: service.layer || '',
      // 编排图上直接显示的关键量化：运行环境层用内存，模型层用"设备 + 显存"
      subtitle,
      // 会用显存的服务（模型类），详情里额外展示显存口径
      gpu: Boolean(service.gpu),
      model: gatewayManaged,
      modelInfo,
      device,
      // 网关托管模型的启动方式（worker / systemd 单元），详情里单独一块
      launch: launchOf(modelInfo),
      // 未加载的模型：服务树里保留（撑层级），但不渲染卡片
      hidden: Boolean(service.hidden),
      // 规划中的服务没有 .env，避免在线改端口时凭空创建配置文件
      editable: service.planned ? [] : editableFields(service),
      control: {
        // 静态能力由 catalog.capabilitiesOf() 推导（'script' / 'gateway' / 'taskkill' / null），
        // 这里只叠"此刻是否在线"这一层运行态，别在两处各写一份判定。
        // 模型卡只在"已加载"时出现，启动动作交给顶部「加载模型」。
        canStart: gatewayManaged ? false : capabilities.start === 'script',
        canStop: gatewayManaged ? modelRunning : capabilities.stop !== null,
        canRestart: gatewayManaged ? modelRunning : capabilities.restart !== null,
        stopNote: (controlCfg.stop && controlCfg.stop.note) || '',
        startedByBoard: Boolean(record && runrecord.processAlive(record.pid)),
        startedAt: record ? record.startedAt : null,
      },
    };
  });

  // 依赖穿透 + 一键启动计划：两者都基于同一份 dependsOn / requires 算一次，
  // 前端只读结果、不再自己遍历图（"点了卡片看到几层"与"点启动会拉起谁"必须同源）。
  const topo = graph.topology(services);
  const serviceById = new Map(services.map((service) => [service.id, service]));
  // 网关类服务：kind=gateway（词表里的能力网关），或当下有运行期登记卡挂在它名下（owner）。
  // 不写死 ModelGateWay 这个 id——以后多一个网关照样按同一套判据收。
  const gatewayIds = new Set(services.filter((service) => (
    service.kind === 'gateway'
    || services.some((card) => card.dynamic && card.owner === service.id)
  )).map((service) => service.id));
  // 每个服务"从自己出发、最近的一层网关"：{depth, id}。needs 挂在这一层的再下一层。
  const gatewayStep = new Map();
  for (const service of services) {
    let best = null;
    for (const dep of graph.downstreamClosure(topo, service.id)) {
      if (!gatewayIds.has(dep.id)) continue;
      if (!best || dep.depth < best.depth) best = { depth: dep.depth, id: dep.id };
    }
    if (best) gatewayStep.set(service.id, best);
  }
  for (const service of services) {
    const base = graph.downstreamClosure(topo, service.id);
    const known = new Map(base.map((dep) => [dep.id, dep.depth]));
    // 把「自己 + 链上每个下游服务」用 needs 声明的模型都注入这份穿透清单：
    // 声明方 D 的模型挂在 D 那层网关的下一层（D 的绝对深度 + 相对网关深度 + 1），
    // 于是上层服务不必重写一遍，也能顺着依赖链看到下游真正要的模型。
    const declared = new Map();
    const collect = (declId, declDepth) => {
      const decl = serviceById.get(declId);
      const step = gatewayStep.get(declId);
      if (!decl || !step || !decl.needs || !decl.needs.length) return;
      const depth = declDepth + step.depth + 1;
      for (const needId of decl.needs) {
        if (known.has(needId)) continue; // 已是真实拓扑节点，别重复也别覆盖
        const prev = declared.get(needId);
        if (!prev || depth < prev.depth) {
          declared.set(needId, {
            id: needId, depth, need: true, via: step.id, declaredBy: declId,
          });
        }
      }
    };
    collect(service.id, 0);
    for (const dep of base) collect(dep.id, dep.depth);
    service.deps = [...base, ...declared.values()].sort((a, b) => a.depth - b.depth);
    // requires 是画树之外的边：补进穿透清单，别让"强依赖"在详情里看不见
    for (const depId of service.requires) {
      if (!service.deps.some((dep) => dep.id === depId)) service.deps.unshift({ id: depId, depth: 1 });
    }
    service.startChain = graph.startPlan(services, service);
  }

  const byId = Object.fromEntries(services.map((service) => [service.id, service]));
  const tree = buildTree(services);
  // 「隐藏规划图」时该画的那棵树，由**同一个** buildTree 在过滤后的清单上重算一次：
  // 前端过去是拿全量树做"剔除规划节点"的外科手术，剔完父节点还得把子树提上来，
  // 提上来又会出现同一服务两份（一份带 children、一份是 shared 空壳，按 id 落表时后者覆盖前者），
  // 结果 knowledge-search / vectordb / rdb / mq / doc-library / transcribe / crawler 这些**在跑**的服务
  // 在依赖树里要么找不到、要么只剩下一个光秃秃的节点，卡片上看着像"依赖没声明"。
  // 按过滤后的清单重建，父节点没了自然会成为根，children 也由同一套规则重新分配。
  const treeVisible = buildTree(services.filter((service) => !service.planned));
  const layerLabels = layerLabelsOf(config, dictionary);
  const now = new Date();
  // 平台自身的自检：PID / 启动时刻 / 有没有"磁盘比进程新"。页面靠它决定画不画「重启本服务」
  const board = staleness.self();
  return {
    title: config.title || '智能服务集群运维平台',
    refreshMs: config.refreshMs || 3000,
    generatedAt: now.toISOString(),
    // 页面上直接用这个：ISO 是 UTC，直接截断会让人以为数据停在八小时前
    generatedText: localStamp(now),
    layerLabels,
    // 词表随状态下发：前端 / 第三方可视化直接按 tone 上色、按 rank 排序，不再各写一份
    dictionary,
    services,
    tree,
    // 不含规划中服务的树：前端「隐藏规划图」时直接用这一份，不再自己做剔除（口径见上）
    treeVisible,
    // 视图无关的图数据：可视化扩展从这里取，不要在渲染层重算邻接关系
    graph: graph.toGraph(services),
    arch: buildArch(services, tree, layerLabels, config.domainLabels),
    chain: flattenTree(tree),
    // 配置问题必须能看见：字段拼错、依赖悬空以前是静默失效的
    issues,
    // 平台自身（与 services 无关）：前端拿 pid 判断"重启后是否换了新进程"，stale 判断要不要画重启按钮。
    // 代码改了没重启这件事**不进 warnings**：它是置顶那条独立告警（可手动关掉），
    // 混在服务告警里会被后面的条目挤下去——见 views/index.ejs 的 .pinbar。
    board,
    // 事件在这里收口：只在告警**新出现**时投一次，原样返回数组不改快照结构
    warnings: withWarningEvents([
      ...collectWarnings(services, byId, list),
      // 配置问题最多报 6 条，剩下的提示去看 /api/catalog（issues 全量在那儿）
      ...issues.slice(0, 6).map((issue) => `${issue.level === 'error' ? '配置错误' : '配置问题'}：${issue.text}`),
      ...(issues.length > 6 ? [`还有 ${issues.length - 6} 条配置问题，完整清单见 /api/catalog`] : []),
      ...(gw
        ? []
        : ['模型网关离线：接口登记的模型卡片会在 TTL 到期后自动消失，加载模型前先启动网关']),
    ]),
  };
}

async function getState(force = false) {
  const fresh = Boolean(stateCache.value) && Date.now() - stateCache.at < STATE_TTL_MS;
  if (fresh && !force) return stateCache.value;

  // 有过期快照就先返回旧的、后台重建（stale-while-revalidate）：
  // 采集要 2s，页面 3s 一轮询若都同步等，就会一直显示上一轮没回来。
  if (!force && stateCache.value) {
    if (!refreshPending) {
      refreshPending = buildState()
        .then((value) => { stateCache = { at: Date.now(), value }; })
        .catch(() => { /* 采集失败：保留旧快照，下轮再试 */ })
        .finally(() => { refreshPending = null; });
    }
    return stateCache.value;
  }

  const value = await buildState();
  stateCache = { at: Date.now(), value };
  return value;
}

/** 写操作后让快照失效：下一次读取必须重建，而不是继续给 4s 内的旧值 */
function invalidateState() {
  stateCache = { at: 0, value: null };
}

// 视图投影（buildTree/buildArch/层标签/单位换算）在 src/observe/present.js，别从这里绕
module.exports = { getState, buildState, invalidateState };
