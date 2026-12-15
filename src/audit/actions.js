'use strict';

/* ===== 看板操作审计（logs/audit.log） =====
 * 回答「谁在看板上动了什么」：接口、目标、参数摘要、结果、耗时、来源 IP。
 *
 * 为什么挂在路由层做中间件，而不是在每个 handler 里手写一行：
 *   写接口有十几处（启停 / 批量 / 改端口 / 模型装卸 / 服务卡增改删 / 释放 WSL），
 *   逐个补记录必然会漏；漏掉的那一条恰好就是出事时想查的那一条。
 *   统一挂在 act.js 与 registrations.js 上，新增写接口自动被覆盖。
 *
 * 只记「改变状态」的方法（POST / PUT / PATCH / DELETE）：
 *   GET 是看，不是操作，记进来只会把时间线冲成一片噪声。
 *   `/api/bus/events` 也不在这里记——那是别的服务经总线投递业务事件，
 *   属于「系统发生了什么」，不属于「有人在看板上点了按钮」。
 *   总线自己的流水在 `logs/bus.log`（src/routes/bus.js 写），与这份操作留痕分册。
 *
 * 一行一条 NDJSON，字段齐、正文可读（msg 给人看，其余给筛选/统计用）：
 *   { time, level, msg, method, route, action, target, status, ok, ms, ip, params }
 * 等级：2xx=info，4xx=warn，5xx=error —— 事件流页的「等级」筛选直接可用。
 *
 * 写入失败绝不影响操作本身（审计是旁路，不是业务的一环）。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');

const LOG_DIR = path.join(ROOT, 'logs');
const AUDIT_LOG = path.join(LOG_DIR, 'audit.log');
// 轮转：单文件超过 2MB 就滚到 audit.1.log（只留一份旧档）。
// 审计日志按天分文件更"正规"，但这里没有清理任务，单文件轮转是零成本的兜底。
const MAX_BYTES = 2 * 1024 * 1024;

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
// 参数摘要里永远不落盘的键（值不像口令也要挡：.env 写入接口的 body 可能带整段配置）。
// 用「包含」而不是「全等」：client_secret / access_token / refreshToken 这类派生键名
// 只靠全等匹配会整条漏过去，而 OAuth 令牌端点正好就往 body 里塞这些。
const SECRET_KEYS = /(password|passwd|secret|token|authorization|cookie|api[-_]?key|credential)/i;
const MAX_VALUE_LEN = 160;
const MAX_PARAM_KEYS = 12;

function rotateIfNeeded() {
  try {
    const stat = fs.statSync(AUDIT_LOG);
    if (stat.size < MAX_BYTES) return;
    const old = path.join(LOG_DIR, 'audit.1.log');
    fs.rmSync(old, { force: true });
    fs.renameSync(AUDIT_LOG, old);
  } catch {
    /* 文件还不存在 / 被占用：继续往当前文件写 */
  }
}

/** 参数摘要：只留顶层键，值截断；数组只报长度，别把整份 payload 灌进审计 */
function summarizeParams(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(body)) {
    if (count >= MAX_PARAM_KEYS) break;
    if (SECRET_KEYS.test(key)) { out[key] = '***'; count += 1; continue; }
    if (value === null || value === undefined) { out[key] = null; count += 1; continue; }
    if (Array.isArray(value)) { out[key] = `[${value.length}]`; count += 1; continue; }
    if (typeof value === 'object') {
      let text = '';
      try { text = JSON.stringify(value); } catch { text = '[object]'; }
      out[key] = text.length > MAX_VALUE_LEN ? `${text.slice(0, MAX_VALUE_LEN)}…` : text;
      count += 1;
      continue;
    }
    const text = String(value);
    out[key] = text.length > MAX_VALUE_LEN ? `${text.slice(0, MAX_VALUE_LEN)}…` : text;
    count += 1;
  }
  return count ? out : null;
}

/** 路由模板 → 动作名：/api/control/:id/stop → "POST control/{参数}/stop"（模板里留 * 表示参数位） */
function actionOf(method, route) {
  const clean = String(route || '').replace(/^\/api\/?/, '').split('?')[0];
  const segs = clean.split('/').filter(Boolean).map((seg) => (seg.startsWith(':') ? '*' : seg));
  return `${method} ${segs.join('/')}`.trim();
}

/** 目标：参数位 / body 里的 id，按「越具体越前」的顺序取 */
function targetOf(req) {
  const params = req.params || {};
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return String(params.id || params.version || body.id || body.service || body.model || '').slice(0, 64);
}

/**
 * 写一条审计记录。字段顺序固定，方便 `Select-String` 与人工翻阅。
 * @param {object} entry
 */
function record(entry) {
  const at = entry.time || new Date().toISOString();
  const status = Number(entry.status) || 0;
  const ok = entry.ok === undefined ? (status > 0 && status < 400) : Boolean(entry.ok);
  const ms = Number(entry.ms) || 0;
  const route = entry.route || '';
  const target = entry.target || '';
  const suffix = target ? ` ${target}` : '';
  const rec = {
    time: at,
    level: entry.level || (ok ? 'info' : (status >= 500 ? 'error' : 'warn')),
    msg: `${entry.method || '?'} ${route}${suffix} → ${status || '—'} · ${ms}ms${ok ? '' : ' · 失败'}`,
    source: 'board',
    method: entry.method || '',
    route,
    action: entry.action || actionOf(entry.method || '', route),
    target,
    status,
    ok,
    ms,
    ip: entry.ip || '',
    params: entry.params || null,
  };
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    rotateIfNeeded();
    fs.appendFileSync(AUDIT_LOG, `${JSON.stringify(rec)}\n`, 'utf8');
  } catch {
    /* 审计落盘失败不影响操作 */
  }
  return rec;
}

/** Express 中间件：包住所有写方法，等响应结束后落一条 */
function middleware(req, res, next) {
  if (!WRITE_METHODS.has(req.method)) return next();
  const startedAt = Date.now();
  res.on('finish', () => {
    // 路由模板在 handler 匹配后才挂到 req.route 上；404 时退回原始 URL
    const route = (req.route && req.route.path) || req.baseUrl + req.path || req.originalUrl;
    record({
      method: req.method,
      route: String(route),
      target: targetOf(req),
      status: res.statusCode,
      ms: Date.now() - startedAt,
      ip: req.ip || (req.socket && req.socket.remoteAddress) || '',
      params: summarizeParams(req.body),
    });
  });
  next();
}

module.exports = { AUDIT_LOG, record, middleware, actionOf, summarizeParams };
