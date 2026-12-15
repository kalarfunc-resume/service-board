'use strict';

/**
 * 采集（collect）：健康探测 + 状态归因 + 关键指标提取。
 * 纯采集器——行为完全由服务卡片（data/services/<id>.json）的字段驱动：
 * probeType 决定走哪条采集路径（wsl / node / adb / redis / mysql / postgres / tcp / http），
 * host / port / distro / units / androidPackage 等是采集参数；不在代码里写死任何业务服务的特定逻辑。
 */
const net = require('node:net');
const wsl = require('./wsl');
const winproc = require('./winproc');
const adb = require('./adb');
const appinfo = require('../core/appinfo');

function describeError(error) {
  if (!error) return '未知错误';
  if (error.name === 'TimeoutError') return '超时';
  if (error.cause && error.cause.code) {
    if (error.cause.code === 'ECONNREFUSED') return '端口未监听（服务未启动）';
    if (error.cause.code === 'ECONNRESET') return '连接被重置';
    return error.cause.code;
  }
  return error.message || String(error);
}

/** 响应是否真的来自目标服务（端口可能被别的程序占用）。 */
function looksLikeService(kind, body) {
  if (!body || typeof body !== 'object') return false;
  // 网关自报身份用项目名 ModelGateWay（端口可能被别的程序占用，靠这个字段认人）。
  if (kind === 'gateway') return 'worker' in body || body.service === 'ModelGateWay';
  if (kind === 'worker') return 'initialized' in body || 'paddle_version' in body;
  // OpenAI 兼容的大模型服务：/v1/models 返回 {object:'list', data:[...]}
  if (kind === 'llm') return Array.isArray(body.data) || body.object === 'list';
  // 文生图（ComfyUI）：/queue 返回 {queue_running:[], queue_pending:[]}
  if (kind === 'image') return Array.isArray(body.queue_running) && Array.isArray(body.queue_pending);
  return typeof body.ok === 'boolean';
}

/** 把健康响应归到统一状态：ready / warming / idle / stopped / error / offline / unknown。 */
function deriveStatus(kind, body) {
  if (!body || typeof body !== 'object') return 'unknown';
  if (!looksLikeService(kind, body)) return 'unknown';
  if (kind === 'gateway') {
    // Node 版 ModelGateWay 是多模型网关：没有"唯一 worker"，worker=stopped 只是说明
    // 当前没有 Python worker 在跑，不代表网关没在工作。自报 service 后按模型运行态判：
    // ready=有模型在跑，standby=网关在线但模型都没加载（全部 auto_start=false、按需拉起），
    // warming=worker 加载中。
    //
    // standby 而不是 idle：网关是"路由器"，进程在线、/health 能应答、/v1 能路由就是健康；
    // 它名下 15 个模型全是按需加载，0 个在跑是稳态而不是"待加载"的半死状态。
    // 以前这里返回 idle，卡片就常年挂一颗空心灰灯（待加载），和"服务没起来"看起来一样。
    // 模型数没丢：卡片指标区仍是「N / 总数 运行」。
    if (body.service === 'ModelGateWay') {
      const gw = body.gateway && typeof body.gateway === 'object' ? body.gateway : {};
      if (gw.warming || body.warming) return 'warming';
      if (Number(gw.running_models) > 0) return 'ready';
      return 'standby';
    }
    // 单 worker 时代的兼容口径（worker===ready 才算模型已加载）
    if (body.worker === 'ready') return body.initialized ? 'ready' : 'idle';
    return 'stopped';
  }
  if (kind === 'worker') {
    if (body.initialized) return 'ready';
    if (body.warming) return 'warming';
    return 'idle';
  }
  if (kind === 'data') {
    if (body.ok === false) return 'error';
    return body.ready === false ? 'idle' : 'ready';
  }
  // 常驻大模型：进程在、模型列表能拿到就算就绪
  if (kind === 'llm') {
    return Array.isArray(body.data) && body.data.length ? 'ready' : 'idle';
  }
  // 文生图：/queue 里有正在跑的 prompt 就是「渲染中」，别只报一句"在线"让人以为卡死
  if (kind === 'image') {
    const running = Array.isArray(body.queue_running) ? body.queue_running.length : 0;
    const pending = Array.isArray(body.queue_pending) ? body.queue_pending.length : 0;
    if (running > 0) return 'warming';
    return pending > 0 ? 'idle' : 'ready';
  }
  // web：平台在线但引擎未必加载，分开表达
  if (kind === 'web') {
    if (body.ok === false) return 'error';
    if (body.ocr_initialized) return 'ready';
    if (body.ocr_warming) return 'warming';
    return 'idle';
  }
  // notify：进程好着但一个通道都没配 = idle（词表里就是「在线 · 未配置通道」），
  // 不是故障。别在这里判队列——队列断在 mq 卡片上说，通知类服务不该替它背红叉。
  if (kind === 'notify') {
    if (body.ok === false) return 'error';
    return body.channels_ready === false ? 'idle' : 'ready';
  }
  // 其余 kind（mq / 以后新加的）：只认通用的 ok 字段。
  // 别让新卡片继承 web 的 OCR 口径——那样它永远落在 idle，永远等不来 ready。
  // 约定：新 kind 的健康端点返回 {ok:true[, ...]}，否则 looksLikeService 认不出、归为 unknown。
  if (body.ok === false) return 'error';
  return 'ready';
}

function push(rows, label, value) {
  if (value === undefined || value === null || value === '') return;
  rows.push({ label, value: String(value) });
}

/** 采样时刻：时间戳只用来判断这格数据新不新，给个 HH:mm:ss 就够 */
function clockOf(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleTimeString('zh-CN', { hour12: false });
}

function metricsFor(kind, body) {
  if (!body || typeof body !== 'object') return [];
  const rows = [];
  if (kind === 'gateway') {
    if (body.service === 'ModelGateWay') {
      // 多模型网关：显示"运行中 / 总数"，比"worker 未拉起"更贴近它实际在做什么
      const gw = body.gateway && typeof body.gateway === 'object' ? body.gateway : {};
      const running = Number(gw.running_models);
      const total = Number(gw.total_models ?? body.models);
      if (Number.isFinite(running)) {
        push(rows, '模型', Number.isFinite(total) ? `${running} / ${total} 运行` : `${running} 个运行`);
      }
    } else {
      push(rows, 'worker', body.worker === 'ready' ? '在线' : body.worker || '未拉起');
      push(rows, '模型', body.initialized ? '已加载' : '未加载');
    }
    push(rows, 'PID', body.pid);
    push(rows, 'device', body.device);
    push(rows, 'paddle', body.paddle_version);
    push(rows, 'paddleocr', body.paddleocr_version);
  } else if (kind === 'worker') {
    push(rows, 'PID', body.pid);
    push(rows, 'device', body.device);
    push(rows, 'lang', body.lang);
    push(rows, 'paddle', body.paddle_version);
    push(rows, 'paddleocr', body.paddleocr_version);
    push(rows, '运行', body.uptime_s ? `${Math.round(Number(body.uptime_s))}s` : null);
  } else if (kind === 'llm') {
    const models = Array.isArray(body.data) ? body.data : [];
    const first = models[0] || {};
    push(rows, '模型', first.id);
    push(rows, '上下文', first.max_model_len ? `${first.max_model_len} tokens` : null);
    push(rows, '已加载', models.length ? `${models.length} 个` : '无');
    push(rows, '接口', 'OpenAI /v1');
  } else if (kind === 'data') {
    push(rows, '向量库', body.vector_store || body.vector || null);
    push(rows, '关系库', body.relational || body.database || null);
    push(rows, 'PID', body.pid);
  } else if (kind === 'image') {
    const running = Array.isArray(body.queue_running) ? body.queue_running.length : 0;
    const pending = Array.isArray(body.queue_pending) ? body.queue_pending.length : 0;
    push(rows, '渲染', running ? `进行中 ${running} 个` : '空闲');
    push(rows, '排队', pending ? `${pending} 个` : '无');
  } else if (kind === 'web') {
    push(rows, 'OCR 引擎', body.ocr_initialized ? '已加载' : body.ocr_warming ? '加载中' : '未加载');
    push(rows, '模型缓存', body.models_downloaded ? '已下载' : '未下载');
    push(rows, 'paddle', body.paddle_version);
    push(rows, 'paddleocr', body.paddleocr_version);
    push(rows, '网关地址', body.settings && body.settings.ocr_server_url);
  } else if (kind === 'notify') {
    const kafka = body.kafka || {};
    const store = body.store || {};
    const runtime = body.notifier || {};
    const channels = body.channels && typeof body.channels === 'object' ? body.channels : {};
    const configured = Object.keys(channels).filter((name) => channels[name] && channels[name].configured);
    push(rows, '队列', kafka.state === 'connected'
      ? `已连接 · ${kafka.topic || ''}`
      : `未连接${kafka.error ? `（${kafka.error}）` : ''}`);
    push(rows, '通道', configured.length ? configured.join(' / ') : '未配置');
    push(rows, '本次运行', `发 ${runtime.sent || 0} · 跳过 ${runtime.skipped || 0} · 失败 ${runtime.failed || 0}`);
    push(rows, '去重窗口', `${runtime.dedupeWindowS || 0}s`);
    push(rows, '流水', store.state === 'ready' ? '就绪' : `不可用（${store.state || 'unknown'}）`);
    push(rows, 'PID', body.pid);
    push(rows, '版本', body.version);
    push(rows, '运行', body.uptime_s ? `${Math.round(Number(body.uptime_s))}s` : null);
  } else {
    // 未知 kind（mq / notify / 以后新加的）：只放它自己给的通用标量，不猜业务字段，
    // 免得新卡片里挂着"OCR 引擎 未加载"这种完全无关的行
    push(rows, 'PID', body.pid);
    push(rows, '版本', body.version);
    push(rows, '运行', body.uptime_s ? `${Math.round(Number(body.uptime_s))}s` : null);
  }
  return rows;
}

/**
 * 运行环境节点（WSL）：没有 HTTP 端口，靠 vmmem 进程 + guest free 判断。
 * 状态口径：VM 在跑且内部单元 active = ready；VM 在跑但单元没起 = idle；VM 未跑 = offline。
 */
async function probeEnv(service) {
  const started = process.hrtime.bigint();
  let sample;
  try {
    sample = await wsl.sample({
      distro: service.distro,
      unit: service.unit,
      units: service.units,
    });
  } catch (error) {
    // wsl.exe may be unavailable or blocked by policy. An environment sampler
    // must not take down /api/state (and every control action behind it).
    const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    const message = error && error.message ? error.message : String(error);
    const failed = { running: false, sampledAt: new Date().toISOString(), error: message };
    return {
      online: false,
      httpStatus: 0,
      latencyMs,
      status: 'offline',
      metrics: [],
      error: `WSL 采样失败：${message}`,
      body: failed,
      env: failed,
    };
  }
  const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  // 口径分工：内存/发行版/承载单元这些在详情信息块里有更细的格子，
  // 指标区只放"逐个单元状态 + vmmem 进程"，避免两边重复。
  const metrics = [];
  if (sample.running) {
    const states = sample.states || {};
    const names = Object.keys(states);
    if (names.length) {
      for (const name of names) {
        push(metrics, name, states[name] === 'active' ? 'active · 已加载' : states[name]);
      }
    } else {
      push(metrics, 'systemd', `${sample.unit} · ${sample.unitState || 'unknown'}`);
    }
    push(metrics, 'vmmem 进程', `${sample.processName || 'vmmem'} · PID ${sample.pid}`);
    push(metrics, '采样时刻', clockOf(sample.sampledAt));
  }
  return {
    online: sample.running,
    httpStatus: 0,
    latencyMs,
    status: sample.running ? (sample.unitActive ? 'ready' : 'idle') : 'offline',
    metrics,
    error: sample.error,
    body: sample,
    env: sample,
  };
}

/** 运行时长：卡片副标题够用就好，别摆出 86400.5 秒这种数 */
function uptimeText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const day = Math.floor(total / 86400);
  const hour = Math.floor((total % 86400) / 3600);
  const minute = Math.floor((total % 3600) / 60);
  if (day) return `${day}d ${hour}h`;
  if (hour) return `${hour}h ${minute}m`;
  return `${minute}m`;
}

/**
 * Node 服务器节点（平台自身）：不 HTTP 自访，读本进程 + netstat 对账。
 * 三种状态口径：
 *  - ready：端口由本进程监听（正常）
 *  - idle ：进程在，但端口没监听（启动脚本还没绑上端口，或 board.json 被改过又没重启）
 *  - error：端口被别的进程顶着（请求打到别人身上：腾退占用者，端口固定 9000 不换）
 */
async function probeNode(service) {
  const started = process.hrtime.bigint();
  const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const uptimeS = Math.round(process.uptime());
  const port = appinfo.PORT;

  // 两张快照都带缓存（3s / 15s），state 那一轮本来就采过，这里不会多跑命令
  let owner = null;
  try {
    const listeners = await winproc.listeners();
    const hit = listeners.find((row) => row.port === port) || null;
    if (hit) {
      const procs = await winproc.procs();
      owner = { pid: hit.pid, name: ((procs.get(hit.pid) || {}).name || '').replace(/\.exe$/i, '') };
    }
  } catch {
    /* netstat 失败只影响"端口归属"这一格，不当成探活失败 */
  }

  const listening = Boolean(owner) && owner.pid === process.pid;
  const stolen = Boolean(owner) && owner.pid !== process.pid;
  const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);

  const metrics = [];
  push(metrics, '进程', `node · PID ${process.pid}`);
  push(metrics, '端口', listening
    ? `${port} · 本进程监听中`
    : stolen
      ? `${port} · 被 ${owner.name || '其他进程'}(PID ${owner.pid}) 占用`
      : `${port} · 未监听`);
  push(metrics, '内存', `${memMB} MB（驻留）`);
  push(metrics, 'Node', process.version);
  push(metrics, '运行', uptimeText(uptimeS));
  push(metrics, '采样时刻', clockOf(new Date().toISOString()));

  return {
    online: true,
    httpStatus: 0,
    latencyMs,
    status: stolen ? 'error' : (listening ? 'ready' : 'idle'),
    metrics,
    error: stolen ? `端口 ${port} 被 ${owner.name || '其他进程'}(PID ${owner.pid}) 占用` : null,
    body: null,
    node: {
      pid: process.pid,
      port,
      listening,
      stolen,
      ownerPid: owner ? owner.pid : null,
      ownerName: owner ? owner.name : '',
      memoryMB: memMB,
      uptimeS,
      uptimeText: uptimeText(uptimeS),
      version: process.version,
    },
  };
}

/**
 * 手机端应用（kind=client）：没有端口，看的是"手机在不在 + 这个包装没装"。
 * 三种状态口径：
 *  - ready  ：有已授权设备，且应用已安装（顺带给出装机版本）
 *  - idle   ：设备在，但没装这个包（属于"待安装"，不是故障）
 *  - offline：一台设备都没有；设备插着但没授权时归 unknown 并说清原因
 */
async function probeAdb(service) {
  const started = process.hrtime.bigint();
  const sample = await adb.sample({
    packageName: service.androidPackage || '',
    serial: service.adbSerial || '',
  });
  const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);

  if (!sample.supported) {
    return {
      online: false,
      httpStatus: 0,
      latencyMs,
      status: 'unknown',
      metrics: [{ label: 'adb', value: sample.adbPath || '不可用' }],
      error: sample.error || 'adb 不可用',
      body: null,
      adb: sample,
    };
  }

  const target = sample.target || null;
  const status = target
    ? (sample.installed === null ? 'unknown' : (sample.installed ? 'ready' : 'idle'))
    : (sample.error ? 'unknown' : 'offline');

  const metrics = [];
  if (target) {
    push(metrics, '设备', `${target.model || 'Android'}（${target.serial}）`);
    push(metrics, '包名', sample.packageName);
    push(metrics, '已装版本', sample.installed === false
      ? '未安装'
      : `${sample.versionName || '未知'}${sample.versionCode ? ` · ${sample.versionCode}` : ''}`);
    push(metrics, '连接设备数', `${sample.devices.length} 台`);
  } else {
    push(metrics, '设备', sample.serverRunning === false
      ? 'adb server 未启动'
      : sample.devices.length
        ? `${sample.devices.length} 台（均不可用）`
        : '未连接');
    push(metrics, '包名', sample.packageName);
  }
  push(metrics, '采样时刻', clockOf(sample.sampledAt));

  return {
    online: Boolean(target),
    httpStatus: 0,
    latencyMs,
    status,
    metrics,
    error: sample.error || null,
    body: null,
    adb: sample,
  };
}

/**
 * Redis 探活（RESP PING）：Redis 是纯 TCP 协议、没有 HTTP 健康端点。
 * 只 connect 一下证明不了什么——6379 被别的程序顶着时照样连得上。这里发一条
 * PING 要求回 `+PONG`，才说明端口上真的是 Redis；回别的（非 RESP 数据）判为
 * unknown，让 collectWarnings 能说出"端口被其他程序占用"。
 *
 * 返回 { reply: 'pong' | 'error' | 'foreign' | 'timeout' | 'connect', text?, code? }
 */
function pingRedis(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let buffer = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      // RESP 数组形式：*1\r\n$4\r\nPING\r\n
      socket.write('*1\r\n$4\r\nPING\r\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      // 只看第一行：一行就够判断端口上是谁在应答
      const end = buffer.indexOf('\r\n');
      if (end < 0) return;
      const line = buffer.slice(0, end);
      if (line === '+PONG') finish({ reply: 'pong' });
      else if (line.startsWith('-')) finish({ reply: 'error', text: line });
      else finish({ reply: 'foreign', text: line });
    });
    socket.once('timeout', () => finish({ reply: 'timeout' }));
    socket.once('error', (error) => finish({ reply: 'connect', code: error.code, text: error.message }));
  });
}

/** Redis 节点：能 PING 通才算在线，端口通但不应答 PONG 的归为 unknown。 */
async function probeRedis(service, timeoutMs = 2500) {
  const host = service.host || '127.0.0.1';
  const port = service.port;
  if (!port) {
    return {
      online: false,
      httpStatus: 0,
      latencyMs: null,
      status: 'offline',
      metrics: [],
      error: '端口未配置（请检查 .env）',
      body: null,
    };
  }

  const started = process.hrtime.bigint();
  const result = await pingRedis(host, port, timeoutMs);
  const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  const metrics = [
    { label: '地址', value: `${host}:${port}` },
    { label: '协议', value: 'RESP · PING/PONG' },
  ];

  if (result.reply === 'pong') {
    metrics.push({ label: '响应', value: '+PONG' });
    return { online: true, httpStatus: 0, latencyMs, status: 'ready', metrics, error: null, body: null };
  }
  if (result.reply === 'error') {
    // 端口上确实是 Redis，但拒绝执行：多半是配了 requirepass（-NOAUTH）
    metrics.push({ label: '响应', value: result.text || '错误' });
    return {
      online: true,
      httpStatus: 0,
      latencyMs,
      status: 'error',
      metrics,
      error: `Redis 拒绝了 PING：${result.text || '未授权'}`,
      body: null,
    };
  }
  if (result.reply === 'foreign') {
    metrics.push({ label: '响应', value: result.text || '非 Redis 协议' });
    return {
      online: true,
      httpStatus: 0,
      latencyMs,
      status: 'unknown',
      metrics,
      error: `端口 ${port} 应答的不是 Redis 协议（可能被其他程序占用）`,
      body: null,
    };
  }
  return {
    online: false,
    httpStatus: 0,
    latencyMs: null,
    status: 'offline',
    metrics: [],
    error: result.reply === 'timeout'
      ? '超时'
      : (result.code === 'ECONNREFUSED' ? '端口未监听（服务未启动）' : (result.code || '连接失败')),
    body: null,
  };
}

/**
 * MySQL 握手包嗅探。MySQL 是"服务端先开口"的协议，连上就能验明正身：
 * 首包 [3B payload 长度][1B 序号=0][1B 协议版本=10][server version\0...]，
 * 首字节 payload 为 0xFF 则表示服务端直接抛 ErrorPacket（同样出自 MySQL）。
 * 只 connect 不校验的话，3306 被别的程序顶着也会显示在线。
 */
function sniffMySQL(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 6) return;
      const protocol = buffer[4];
      const version = buffer.slice(5).toString('latin1').split('\0')[0];
      if (protocol === 10) done({ ok: true, version });
      else if (protocol === 0xff) done({ ok: true, version: null });
      else done({ ok: false, text: `应答的不是 MySQL 协议（protocol=${protocol}）` });
    });
    socket.once('timeout', () => done({ ok: false, code: 'timeout' }));
    socket.once('error', (error) => done({ ok: false, code: error.code || 'error' }));
  });
}

/**
 * PostgreSQL 嗅探：发 SSLRequest（长度 8 + magic 80877103），PG 会回单个 'S' 或 'N'。
 * 回别的字节说明端口上不是 PG；这比发 StartupMessage 轻，也不会在日志里留下认证失败记录。
 */
function sniffPostgres(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      const request = Buffer.alloc(8);
      request.writeInt32BE(8, 0);
      request.writeInt32BE(80877103, 4);
      socket.write(request);
    });
    socket.once('data', (chunk) => {
      const code = String.fromCharCode(chunk[0]);
      if (code === 'S' || code === 'N') done({ ok: true, ssl: code === 'S' });
      else done({ ok: false, text: `应答的不是 PostgreSQL 协议（首字节 ${chunk[0]}）` });
    });
    socket.once('timeout', () => done({ ok: false, code: 'timeout' }));
    socket.once('error', (error) => done({ ok: false, code: error.code || 'error' }));
  });
}

/** 只验连通的通用 TCP 探活（协议未知的服务用它）。 */
function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ ok: true }));
    socket.once('timeout', () => done({ ok: false, code: 'timeout' }));
    socket.once('error', (error) => done({ ok: false, code: error.code || 'error' }));
  });
}

function describeTcpCode(code) {
  if (code === 'timeout') return '连接超时';
  if (code === 'ECONNREFUSED') return '端口未监听（服务未启动）';
  if (code === 'ECONNRESET') return '连接被重置';
  return code || '连接失败';
}

/**
 * 纯 TCP 服务探活：`tcp` 只验连通，`mysql` / `postgres` 额外做一次协议握手。
 * 握手这一层是有用的——端口被别的程序顶替时卡片不会假装"就绪"，
 * 启动按钮也不会因为"探活说在线"而直接返回"已经在运行"。
 */
async function probeTcp(service, timeoutMs = 2500) {
  const host = service.host || '127.0.0.1';
  const port = Number(service.port);
  const base = { httpStatus: 0, body: null };
  if (!port) {
    return { ...base, online: false, latencyMs: null, status: 'offline', metrics: [], error: '端口未配置（请检查 .env）' };
  }
  const started = process.hrtime.bigint();
  const how = service.probeType;
  const result = how === 'mysql'
    ? await sniffMySQL(host, port, timeoutMs)
    : how === 'postgres'
      ? await sniffPostgres(host, port, timeoutMs)
      : await tcpConnect(host, port, timeoutMs);
  const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);

  if (!result.ok) {
    // 端口通、协议对不上：不判 offline（服务确实在监听），留 unknown 并说清是谁占着
    if (result.text) {
      const metrics = [
        { label: '延迟', value: `${latencyMs}ms` },
        { label: '响应', value: result.text },
      ];
      return {
        ...base,
        online: true,
        latencyMs,
        status: 'unknown',
        metrics,
        error: `端口 ${port} ${result.text}（可能被其他程序占用）`,
      };
    }
    return {
      ...base,
      online: false,
      latencyMs: null,
      status: 'offline',
      metrics: [],
      error: describeTcpCode(result.code),
    };
  }

  const metrics = [{ label: '延迟', value: `${latencyMs}ms` }];
  push(metrics, '版本', result.version);
  if (result.ssl !== undefined) metrics.push({ label: 'SSL', value: result.ssl ? '支持' : '未启用' });
  return { ...base, online: true, latencyMs, status: 'ready', metrics, error: null };
}

async function probe(service, timeoutMs = 2500) {
  // 运行环境（WSL）没有 HTTP 端口，改走进程/guest 采样
  if (service.probeType === 'wsl') return probeEnv(service);
  // Node 服务器（平台自身）：HTTP 自访既慢又绕，直接读本进程 + netstat 对账
  if (service.probeType === 'node') return probeNode(service);
  // 手机端应用：没有端口，靠 adb 查设备与已装版本
  if (service.probeType === 'adb') return probeAdb(service);
  // 规划中的服务只有占位定义，没有真实进程，跳过探活避免误报红叉。
  if (service.planned) {
    return {
      online: false,
      httpStatus: 0,
      latencyMs: null,
      status: 'planned',
      metrics: [],
      error: null,
      body: null,
    };
  }
  // Redis：纯 TCP，没有 HTTP 健康端点，发 RESP PING 验明正身
  if (service.probeType === 'redis') return probeRedis(service, timeoutMs);
  // MySQL / PostgreSQL / 通用 TCP：同样没有 HTTP 健康端点，靠协议握手或单纯连通判定
  if (service.probeType === 'mysql' || service.probeType === 'postgres' || service.probeType === 'tcp') {
    return probeTcp(service, timeoutMs);
  }
  if (!service.healthUrl) {
    return {
      online: false,
      httpStatus: 0,
      latencyMs: null,
      status: 'offline',
      metrics: [],
      error: '端口未配置（请检查 .env）',
    };
  }
  const started = process.hrtime.bigint();
  try {
    const response = await fetch(service.healthUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const latencyMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
    // 就绪口径：HTTP 2xx 且响应体是 JSON 对象才算在线。非 2xx 或拿不到 JSON 一律不在线，
    // 避免 500 的 HTML 错误页、Vite 的 index.html 兜底被当成"服务好了"。
    const jsonOk = Boolean(body) && typeof body === 'object' && !Array.isArray(body);
    const online = response.ok && jsonOk;
    return {
      online,
      httpStatus: response.status,
      latencyMs,
      status: online ? deriveStatus(service.kind, body) : 'unknown',
      metrics: online ? metricsFor(service.kind, body) : [],
      error: online ? null : (!response.ok ? `HTTP ${response.status}` : '探活路径未返回 JSON'),
      body,
    };
  } catch (error) {
    return {
      online: false,
      httpStatus: 0,
      latencyMs: null,
      status: 'offline',
      metrics: [],
      error: describeError(error),
      body: null,
    };
  }
}

async function probeAll(list, timeoutMs) {
  return Promise.all(list.map((service) => probe(service, timeoutMs)));
}

module.exports = { probe, probeAll, deriveStatus, metricsFor, describeError, probeRedis, probeTcp, probeAdb };
