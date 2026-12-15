'use strict';

/**
 * 安装包内的能力路由（不是模型网关）。
 *
 * 它只做一件事：把消费者原本发往 127.0.0.1:8765 的请求，按路径分发给包内引擎。
 * 没有模型注册表、没有显存准入、没有控制台、没有外部 provider —— 那些仍归 ModelGateWay，
 * 而这个包不迁移网关。
 *
 * 配置来自同目录的 router.json（安装时由 install.ps1 写入端口与引擎清单）：
 *   { "port": 8765, "routes": { "llm": { "prefixes": [...], "engines": [{key,port,models}] } } }
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const CONFIG_FILE = path.join(__dirname, 'router.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
}

const config = loadConfig();
const routes = config.routes || {};
// 前缀从长到短：/v1/ocr 必须先于 /ocr 命中
const rules = [];
for (const [capability, rule] of Object.entries(routes)) {
  for (const prefix of rule.prefixes || []) {
    rules.push({ capability, prefix, rule });
  }
}
rules.sort((a, b) => b.prefix.length - a.prefix.length);

function matchRule(url) {
  const pathname = String(url || '').split('?')[0];
  for (const rule of rules) {
    if (pathname === rule.prefix || pathname.startsWith(`${rule.prefix}/`)) return rule;
  }
  return null;
}

function engineOf(rule, modelName) {
  const engines = (rule && rule.rule && rule.rule.engines) || [];
  if (!engines.length) return null;
  if (modelName) {
    const hit = engines.find((engine) => (engine.models || []).includes(modelName));
    if (hit) return hit;
  }
  return engines[0];
}

/** 只在 JSON 且体积可控时读请求体，用来按 model 字段选引擎；图片/音频请求不缓冲 */
function readSmallJson(req, callback) {
  const type = String(req.headers['content-type'] || '');
  if (!type.includes('application/json')) return callback(null);
  let size = 0;
  const chunks = [];
  let done = false;
  const finish = (value) => {
    if (done) return;
    done = true;
    callback(value);
  };
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 1024 * 1024) {
      // 超限就当没有 model 字段；已读的字节还要转发，放回 chunks 交给下游
      finish({ parsed: null, raw: Buffer.concat(chunks) });
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (done) return;
    const raw = Buffer.concat(chunks);
    let parsed = null;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* 非 JSON：原样转发 */ }
    finish({ parsed, raw });
  });
  req.on('error', () => finish(null));
}

function proxy(req, res, engine, buffered) {
  const headers = { ...req.headers, host: `127.0.0.1:${engine.port}` };
  if (buffered && buffered.raw) headers['content-length'] = String(buffered.raw.length);

  const upstream = http.request({
    host: '127.0.0.1',
    port: engine.port,
    method: req.method,
    path: req.url,
    headers,
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });

  upstream.on('error', (error) => {
    if (res.headersSent) return res.end();
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: false,
      error: `包内引擎不可达（${engine.key} :${engine.port}）：${error.message}；请看安装目录 runtime 下的日志`,
    }));
  });

  if (buffered && buffered.raw) upstream.end(buffered.raw);
  else req.pipe(upstream);
}

/** 探一个引擎的 /health；1.5s 超时，失败返回 null（只等一次，不拉起引擎）。 */
function probeEngine(engine) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: engine.port, path: '/health', timeout: 1500 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 非 JSON 视作不可达 */ }
        resolve(body && typeof body === 'object' ? body : null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/** /health 聚合成 ModelGateWay 的 workers[] 形状：消费者（如票据台账 web）按
 *  「worker 直连 / 网关聚合」两种形态归一化状态，这里必须认其中一种，
 *  否则前端徽标恒显「未安装」。不拉起引擎、不做准入，仍然只是一层薄路由。 */
async function aggregateHealth() {
  const seen = new Map();
  for (const rule of Object.values(routes)) {
    for (const engine of rule.engines || []) {
      if (!seen.has(engine.port)) seen.set(engine.port, engine);
    }
  }
  const entries = [...seen.values()];
  const probed = await Promise.all(entries.map(async (engine) => {
    const body = await probeEngine(engine);
    const state = !body ? 'stopped' : (body.warming ? 'loading' : (body.initialized ? 'ready' : 'stopped'));
    // python：消费者判「已安装」的字段（对齐网关 workers[] 契约），win-worker 有 venv 路径才有值
    return { id: String(engine.key || engine.port), module: String(engine.key || ''), port: engine.port, state, python: String(engine.python || '') };
  }));
  return { ok: true, router: true, port: config.port, initialized: true, workers: probed };
}

const server = http.createServer((req, res) => {
  const pathname = String(req.url || '').split('?')[0];
  if (pathname === '/health' || pathname === '/router/health') {
    aggregateHealth().then((payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    return;
  }

  const rule = matchRule(req.url);
  if (!rule) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: `包内没有能处理 ${pathname} 的引擎` }));
    return;
  }

  readSmallJson(req, (buffered) => {
    const modelName = buffered && buffered.parsed && typeof buffered.parsed.model === 'string'
      ? buffered.parsed.model
      : '';
    const engine = engineOf(rule, modelName);
    if (!engine) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `能力 ${rule.capability} 没有可用引擎` }));
      return;
    }
    proxy(req, res, engine, buffered);
  });
});

server.listen(config.port, '127.0.0.1', () => {
  console.log(`[router] 已监听 127.0.0.1:${config.port}，能力：${Object.keys(routes).join(' / ') || '无'}`);
});
