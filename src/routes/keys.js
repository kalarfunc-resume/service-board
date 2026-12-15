'use strict';

/**
 * 注册密钥的管理面接口（谁持有哪把密钥、换一把、吊销一把）。
 *
 * 接口：
 *   GET    /api/keys               全量列表（掩码，安全）
 *   GET    /api/keys/:id           取回完整密钥 + 接入示例（本机管理面）
 *   POST   /api/keys/ensure        给所有缺密钥的服务补齐（幂等）
 *   POST   /api/keys/:id/rotate    换一把新密钥（旧令牌立即失效）
 *   POST   /api/keys/:id/revoke    吊销（此后换不到令牌）
 *   POST   /api/keys/:id/activate  吊销后重新启用（等价于再换一把）
 *   PUT    /api/keys/:id           导入外部已有密钥（服务侧已经配好了同一把时用）
 *
 * 挂载点是 src/routes/act.js：这些接口都会改状态，统一吃那一层的审计中间件
 * （审计的参数摘要会把 secret / client_secret 这类键打码，不会把密钥写进 audit.log）。
 */
const express = require('express');
const servicekeys = require('../services/servicekeys');
const { PORT } = require('../core/appinfo');
const wrap = require('../core/wrap');

const router = express.Router();

const TOKEN_URL = `http://127.0.0.1:${PORT}/api/oauth/token`;

router.get('/api/keys', wrap(async (req, res) => {
  res.json(servicekeys.list());
}));

router.get('/api/keys/:id', wrap(async (req, res) => {
  const revealed = servicekeys.reveal(req.params.id);
  if (!revealed.ok) return res.status(404).json(revealed);
  res.json({
    ...revealed,
    tokenUrl: TOKEN_URL,
    // 三段现成的接入片段：粘贴即用，省得每次照着文档手拼（也少一个"抄错了一行"的来源）
    examples: {
      curl: `curl -s -X POST ${TOKEN_URL} `
        + '-H "content-type: application/json" '
        + `-d '{"grant_type":"client_credentials","client_id":"${revealed.clientId}",`
        + `"client_secret":"${revealed.secret}"}'`,
      env: `BOARD_CLIENT_ID=${revealed.clientId}\nBOARD_CLIENT_SECRET=${revealed.secret}`,
      json: JSON.stringify({
        clientId: revealed.clientId,
        clientSecret: revealed.secret,
        tokenUrl: TOKEN_URL,
      }, null, 2),
    },
  });
}));

router.post('/api/keys/ensure', wrap(async (req, res) => {
  const id = String((req.body && req.body.id) || req.query.id || '').trim();
  const result = id ? servicekeys.ensure(id) : servicekeys.ensureAll();
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
}));

router.post('/api/keys/:id/rotate', wrap(async (req, res) => {
  const result = servicekeys.rotate(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
}));

router.post('/api/keys/:id/revoke', wrap(async (req, res) => {
  const result = servicekeys.revoke(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
}));

router.post('/api/keys/:id/activate', wrap(async (req, res) => {
  const result = servicekeys.activate(req.params.id);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
}));

router.put('/api/keys/:id', wrap(async (req, res) => {
  const secret = String((req.body && req.body.secret) || '').trim();
  if (!secret) return res.status(400).json({ ok: false, error: '缺少 secret' });
  const result = servicekeys.setSecret(req.params.id, secret);
  if (!result.ok) return res.status(400).json(result);
  res.json(result);
}));

module.exports = router;
