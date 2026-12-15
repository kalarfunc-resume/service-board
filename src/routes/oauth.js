'use strict';

/**
 * OAuth 2.0 令牌端点（client_credentials）：服务用"注册密钥"换一张短期访问令牌。
 *
 * 接口：
 *   POST /api/oauth/token     grant_type=client_credentials，取 access_token
 *   GET  /api/oauth/whoami    带着令牌问"我是谁"，排障用
 *
 * 为什么不是每次请求都直接带密钥：
 *  - 密钥是长期凭据（写在各服务的配置文件里），不该出现在每一条请求头上；
 *  - 令牌短期（默认 1h）且可随密钥轮换立刻失效，泄露窗口小得多；
 *  - 与 OAuth 2.0 的语义对齐，别的语言/工具按标准流程接就行，不用记我们的私有头。
 *
 * 客户端的两种认证方式都支持（RFC 6749 §2.3.1）：
 *  - HTTP Basic：`Authorization: Basic base64(client_id:client_secret)`（推荐）
 *  - 表单参数：`client_id` + `client_secret`（curl 手测方便）
 * 两条路都走 servicekeys 的常量时间比较，不存在"先比 id 再比密钥"的短路。
 *
 * 不实现 refresh_token：机器自己存着长期密钥，过期了重新换一张就是，
 * 多一层刷新令牌只会多一份要保管的秘密。
 */
const express = require('express');
const servicekeys = require('../services/servicekeys');
const serviceauth = require('../core/serviceauth');
const audit = require('../audit/actions');
const wrap = require('../core/wrap');

const router = express.Router();

/** RFC 6749 §5.1：令牌响应不得被任何一层缓存 */
function noStore(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function fail(res, status, error, description) {
  noStore(res);
  if (error === 'invalid_client') {
    res.setHeader('WWW-Authenticate', `Basic realm="service-board"`);
  }
  return res.status(status).json({ error, error_description: description });
}

/** Basic 头里的 id/secret 是 URL 编码过的（RFC 6749 §2.3.1），解不开就按原文算 */
function decodePart(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function clientCredentials(req) {
  const header = String(req.headers.authorization || '').trim();
  if (/^basic /i.test(header)) {
    const raw = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const colon = raw.indexOf(':');
    if (colon >= 0) {
      return { clientId: decodePart(raw.slice(0, colon)), secret: decodePart(raw.slice(colon + 1)) };
    }
    return { clientId: '', secret: '' };
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  return { clientId: String(body.client_id || '').trim(), secret: String(body.client_secret || '') };
}

router.post('/api/oauth/token',
  // OAuth 2.0 客户端按标准是 application/x-www-form-urlencoded；
  // 也接受 JSON（Node 服务用 JSON 更顺手），两条路解析到同一个 body
  express.urlencoded({ extended: false, limit: '16kb' }),
  audit.middleware,
  wrap(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const grantType = String(body.grant_type || '').trim();
    if (!grantType) return fail(res, 400, 'invalid_request', '缺少 grant_type');
    if (grantType !== 'client_credentials') {
      return fail(res, 400, 'unsupported_grant_type',
        `只支持 client_credentials，收到「${grantType}」`);
    }

    const { clientId, secret } = clientCredentials(req);
    if (!clientId || !secret) {
      return fail(res, 401, 'invalid_client', '缺少 client_id / client_secret（Basic 头或表单参数）');
    }
    const checked = servicekeys.verifyCredentials(clientId, secret);
    if (!checked.ok) {
      return fail(res, 401, 'invalid_client', checked.detail || 'client_id 或 client_secret 不正确');
    }

    const issued = serviceauth.issue(checked.client, body.scope);
    if (!issued.ok) return fail(res, 400, issued.error, issued.description);
    noStore(res);
    return res.json({
      access_token: issued.accessToken,
      token_type: issued.tokenType,
      expires_in: issued.expiresIn,
      scope: issued.scope,
    });
  }));

/** 自检：证书配没配对，一条请求就看得出来（比等 15s 心跳失败要快） */
router.get('/api/oauth/whoami', serviceauth.middleware(), wrap(async (req, res) => {
  if (!req.service) {
    return res.json({ ok: true, authenticated: false, note: 'serviceAuth.enforce 已关闭，本次请求未带令牌' });
  }
  res.json({
    ok: true,
    authenticated: true,
    clientId: req.service.clientId,
    scopes: req.service.scopes,
    expiresAt: req.service.expiresAt,
    ttlSeconds: serviceauth.settings().ttlSeconds,
    issuer: serviceauth.ISSUER,
    // 受众 = 本实例地址：换令牌时可用它确认"我换到的是这台看板的令牌"
    audience: serviceauth.audience(),
  });
}));

module.exports = router;
