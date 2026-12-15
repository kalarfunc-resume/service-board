'use strict';

/**
 * 管理面入口防护：只接受本机回环连接 + 本机 Host，并拦住跨站写请求。
 *
 * 背景：平台长期按「只监听 127.0.0.1 = 同机可信」设计，没有鉴权。这个前提挡不住
 * 浏览器里的恶意页面：DNS rebinding 能让攻击者域名解析到 127.0.0.1，Host 头仍是
 * 攻击者域名；普通表单 POST 也能跨站打到无 body 的 /api/control/all/stop。
 *
 * 这里不引入账号体系，只把「本机」这件事验证到请求本身：
 *  - remoteAddress 必须是回环（防止有人把 board.json 的 host 改成 0.0.0.0 后裸奔）；
 *  - Host 头必须是 127.0.0.1 / localhost / ::1（挡住 DNS rebinding）；
 *  - 写方法带 Origin 时必须同源，且拒绝 Sec-Fetch-Site: cross-site（挡住 CSRF）。
 *
 * 本机脚本 / curl 不带 Origin 仍然可用；浏览器同源页面不受影响。
 */

const { PORT } = require('./appinfo');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function hostnameOf(header) {
  const text = String(header || '').trim().toLowerCase();
  if (!text) return '';
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    return end > 0 ? text.slice(1, end) : '';
  }
  const colon = text.lastIndexOf(':');
  return colon > 0 ? text.slice(0, colon) : text;
}

function isLoopbackHost(header) {
  return LOOPBACK_HOSTS.has(hostnameOf(header));
}

function isLoopbackRemote(req) {
  const raw = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  return raw === '127.0.0.1' || raw === '::1';
}

function originAllowed(origin) {
  if (!origin) return true; // curl / 本机脚本 / 老客户端
  if (origin === 'null') return false; // sandboxed iframe / file://
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  const port = Number.parseInt(url.port, 10) || (url.protocol === 'https:' ? 443 : 80);
  return port === PORT;
}

function deny(res, message) {
  res.status(403).json({ ok: false, error: message });
}

function guard(req, res, next) {
  if (!isLoopbackRemote(req)) {
    return deny(res, '管理面只接受本机回环连接');
  }

  const host = req.headers.host;
  if (!host || !isLoopbackHost(host)) {
    return deny(res, `管理面拒绝非本机 Host（${host || '缺失'}）：疑似 DNS rebinding`);
  }

  const origin = req.headers.origin;
  if (!originAllowed(origin)) {
    return deny(res, '管理面拒绝跨站来源');
  }

  if (WRITE_METHODS.has(req.method)) {
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site === 'cross-site') {
      return deny(res, '管理面拒绝跨站写请求');
    }
  }

  return next();
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // 页面本身有内联脚本，script/style 必须留 unsafe-inline；其余尽量收到 self。
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
  ].join('; '));
  return next();
}

module.exports = { guard, securityHeaders, isLoopbackHost, originAllowed };
