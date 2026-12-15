'use strict';

/**
 * 服务对看板的调用鉴权：OAuth 2.0 的 client_credentials 模式（RFC 6749 §4.4）。
 *
 * 为什么是这套：
 *  - 调用方是**本机其它服务**（网关、将来的采集器），不是人，没有"登录"这回事；
 *    client_credentials 正好是"机器自己证明自己"，不需要用户、不需要回调。
 *  - 看板只保管每个服务的一把对称密钥（src/services/servicekeys.js），
 *    令牌就用这把密钥做 HMAC-SHA256 签名 —— **密钥即签名密钥**。
 *    于是"轮换密钥 = 旧令牌立刻失效"，不用维护撤销表，也不用多存一份签名密钥。
 *
 * 令牌格式（不追 JWT 的完整规范，只借它"自包含 + 可验签"的形状）：
 *   sbat_<base64url(payload)>.<base64url(hmac)>
 *   payload = { v, typ:'service', sub, scopes, iat, exp, jti, tv }
 *   tv = tokenVersion：轮换 / 吊销时自增，让"密钥没换但想作废"也有抓手。
 *
 * 强制与否由 `config/board.json` 的 `serviceAuth.enforce` 决定（默认开）：
 *  - 开：没带 token / token 无效一律 401；
 *  - 关：没带 token 放行（老服务照常心跳），但**带了无效 token 仍然拒绝**——
 *    静默降级会让人以为密钥配好了，其实一直在裸奔。
 * board.json 每次请求现读，改完不用重启（管理面 QPS 低，这点开销可忽略）。
 *
 * 本文件只管"证明你是谁"；"你能不能改这条数据"由各路由用 requireOwner 追加。
 */
const crypto = require('node:crypto');
const { readBoard, HOST, PORT } = require('./appinfo');
const servicekeys = require('../services/servicekeys');

const TOKEN_PREFIX = 'sbat_';
const TOKEN_TYPE = 'service';
const TOKEN_VERSION = 1;
const DEFAULT_TTL_SECONDS = 3600;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 24 * 3600;
const REALM = 'service-board';
/** 允许的时钟偏差：签发时间比本机快超过这个值就当伪造 */
const CLOCK_SKEW_SECONDS = 60;
/** 签发方标识：将来有第二个签发方（如独立 IdP）时靠它区分 */
const ISSUER = 'service-board';

/**
 * 受众（aud）：**本实例的地址**，而不是"service-board"这种泛称。
 *
 * 为什么必须绑实例：`data/secrets/` 跟着仓库走，同一个 checkout 起第二个实例、
 * 或者目录被复制到另一台机器时，两台机器持有的是同一把密钥 —— 不绑实例的话，
 * A 签的令牌在 B 上照样验得过，等于把环境边界抹平了（2026-11-16 复核时发现的同构风险）。
 */
function audience() {
  return `${HOST}:${PORT}`;
}

function settings() {
  const board = readBoard();
  const doc = board.serviceAuth && typeof board.serviceAuth === 'object' ? board.serviceAuth : {};
  const ttl = Number.parseInt(doc.tokenTtlSeconds, 10);
  return {
    // 缺省即强制：密钥是"配置出来的"，不能因为漏写一行配置就变成可选的
    enforce: doc.enforce !== false,
    ttlSeconds: Number.isFinite(ttl)
      ? Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, ttl))
      : DEFAULT_TTL_SECONDS,
  };
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function sign(body, secret) {
  return crypto.createHmac('sha256', String(secret)).update(body).digest('base64url');
}

function scopesOf(client) {
  return Array.isArray(client && client.scopes) && client.scopes.length
    ? client.scopes
    : [...servicekeys.DEFAULT_SCOPES];
}

/**
 * 签发 access_token。
 * `requested` 是调用方申请的 scope（空格分隔的字符串或数组），必须是该 client 已授予的子集，
 * 越权申请直接拒 —— 别让"申请了 registry:admin 却没生效"变成静默降级。
 */
function issue(client, requested) {
  if (!client || !client.secret) {
    return { ok: false, error: 'invalid_client', description: '该服务还没有注册密钥' };
  }
  const granted = scopesOf(client);
  let scopes = granted;
  if (requested !== undefined && requested !== null && String(requested).trim()) {
    const want = (Array.isArray(requested) ? requested : String(requested).split(/[\s,]+/))
      .map((item) => String(item).trim())
      .filter(Boolean);
    const bad = want.filter((scope) => !granted.includes(scope));
    if (bad.length) {
      return { ok: false, error: 'invalid_scope', description: `未授权的 scope：${bad.join('、')}` };
    }
    scopes = [...new Set(want)];
  }

  const conf = settings();
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    v: TOKEN_VERSION,
    typ: TOKEN_TYPE,
    iss: ISSUER,
    aud: audience(),
    sub: client.clientId,
    scopes,
    iat: now,
    exp: now + conf.ttlSeconds,
    jti: crypto.randomUUID(),
    tv: Number(client.tokenVersion) || 1,
  };
  const body = base64url(JSON.stringify(payload));
  const token = `${TOKEN_PREFIX}${body}.${sign(body, client.secret)}`;
  servicekeys.touch(client.clientId, 'token');
  return {
    ok: true,
    accessToken: token,
    tokenType: 'Bearer',
    expiresIn: conf.ttlSeconds,
    scope: scopes.join(' '),
    payload,
  };
}

/**
 * 验签 + 校验声明。返回值里 `error` 用 RFC 6749 的词汇（invalid_token / expired_token），
 * 前端与调用方按它决定"重换一个 token"还是"密钥配错了"。
 */
function verify(token) {
  const text = String(token || '').trim();
  if (!text.startsWith(TOKEN_PREFIX)) return { ok: false, error: 'invalid_token', description: '令牌格式不对' };
  const rest = text.slice(TOKEN_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return { ok: false, error: 'invalid_token', description: '令牌格式不对' };
  const body = rest.slice(0, dot);
  const signature = rest.slice(dot + 1);

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'invalid_token', description: '令牌内容无法解析' };
  }
  if (!payload || payload.v !== TOKEN_VERSION || payload.typ !== TOKEN_TYPE) {
    return { ok: false, error: 'invalid_token', description: '令牌版本不受支持' };
  }
  if (payload.iss !== ISSUER) {
    return { ok: false, error: 'invalid_token', description: `令牌签发方不是 ${ISSUER}` };
  }
  // 受众必须正好是本实例：同一个 secrets 目录被复制/共享时，别的实例签的令牌在这里不算数
  if (String(payload.aud || '') !== audience()) {
    return {
      ok: false,
      error: 'invalid_token',
      description: `令牌不是发给本实例的（aud=${payload.aud || '缺失'}，本实例 ${audience()}）`,
    };
  }

  const clientId = String(payload.sub || '');
  const client = servicekeys.raw(clientId);
  if (!client || !client.secret) {
    return { ok: false, error: 'invalid_token', description: `令牌对应的服务「${clientId}」没有注册密钥` };
  }
  if (client.status !== 'active') {
    return { ok: false, error: 'invalid_token', description: `服务「${clientId}」的注册密钥已被吊销` };
  }
  if ((Number(client.tokenVersion) || 1) !== (Number(payload.tv) || 1)) {
    return { ok: false, error: 'invalid_token', description: '令牌已随密钥轮换失效，请重新换取' };
  }

  const expected = sign(body, client.secret);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: 'invalid_token', description: '令牌签名校验失败' };
  }

  const now = Math.floor(Date.now() / 1000);
  const exp = Number(payload.exp) || 0;
  const iat = Number(payload.iat) || 0;
  if (iat - now > CLOCK_SKEW_SECONDS) {
    return { ok: false, error: 'invalid_token', description: '令牌签发时间在未来（检查本机时钟）' };
  }
  if (exp <= now) {
    return { ok: false, error: 'expired_token', description: '令牌已过期，请重新换取' };
  }

  // 授予范围以**当前** client 记录为准：缩权后旧令牌不该继续持有已收回的 scope
  const granted = scopesOf(client);
  const scopes = (Array.isArray(payload.scopes) ? payload.scopes : [])
    .filter((scope) => granted.includes(scope));

  return {
    ok: true,
    clientId,
    scopes,
    tokenVersion: Number(payload.tv) || 1,
    expiresAt: new Date(exp * 1000).toISOString(),
    jti: payload.jti || '',
  };
}

/**
 * 只从 `Authorization` 头取 Bearer，**不接受 `?access_token=`**。
 * 查询参数会顺着 URL 进访问日志、审计、浏览器历史与 Referer —— 那等于把"令牌短期、
 * 不留在记录里"这个唯一收益又吐回去了。调试请用 `-H "authorization: Bearer ..."`。
 */
function bearerOf(req) {
  const header = String((req.headers && req.headers.authorization) || '').trim();
  return /^bearer /i.test(header) ? header.slice(7).trim() : '';
}

function unauthorized(res, error, description) {
  // 响应头只允许 latin1：中文说明塞进 WWW-Authenticate 会让 setHeader 抛 ERR_INVALID_CHAR，
  // 401 就变成 500 了。头里只留机器可读的 error 码，人话放 body。
  res.setHeader('WWW-Authenticate', `Bearer realm="${REALM}", error="${error}"`);
  return res.status(401).json({ ok: false, error: description, code: error });
}

/**
 * 路由级中间件：解析并校验 Bearer，成功后把身份挂到 `req.service`。
 * enforce 关闭时未带令牌的请求会以 `req.service = null` 放行（兼容旧调用方）。
 */
function middleware() {
  return (req, res, next) => {
    const conf = settings();
    const token = bearerOf(req);
    if (!token) {
      if (!conf.enforce) {
        req.service = null;
        return next();
      }
      return unauthorized(res, 'missing_token', '缺少访问令牌：先 POST /api/oauth/token 用注册密钥换取');
    }
    const result = verify(token);
    if (!result.ok) return unauthorized(res, result.error, result.description);
    req.service = {
      clientId: result.clientId,
      scopes: result.scopes,
      expiresAt: result.expiresAt,
    };
    servicekeys.touch(result.clientId, 'use');
    return next();
  };
}

/** 需要的 scope；enforce 关闭且未带令牌时不做限制（否则老调用方全被打回） */
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.service) return next();
    if (!Array.isArray(req.service.scopes) || !req.service.scopes.includes(scope)) {
      return res.status(403).json({
        ok: false,
        error: `令牌缺少 scope：${scope}`,
        code: 'insufficient_scope',
        granted: req.service.scopes,
      });
    }
    return next();
  };
}

/**
 * 身份绑定：登记卡 / 注销都只能动自己名下的东西。
 * 没有这一层，"任何拿到自己密钥的服务都能给别人登记卡片"——密钥就白发了。
 */
function requireOwner(getOwner) {
  return (req, res, next) => {
    if (!req.service) return next();
    const owner = String((typeof getOwner === 'function' ? getOwner(req) : '') || '').trim();
    if (!owner) return res.status(400).json({ ok: false, error: '缺少 owner' });
    if (owner !== req.service.clientId) {
      return res.status(403).json({
        ok: false,
        error: `令牌属于「${req.service.clientId}」，不能以「${owner}」的身份操作`,
        code: 'insufficient_scope',
      });
    }
    return next();
  };
}

module.exports = {
  TOKEN_PREFIX,
  ISSUER,
  MIN_TTL_SECONDS,
  MAX_TTL_SECONDS,
  audience,
  settings,
  issue,
  verify,
  bearerOf,
  middleware,
  requireScope,
  requireOwner,
};
