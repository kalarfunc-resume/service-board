'use strict';

/**
 * 运行期服务卡片登记接口（给别的服务用，不给平台自己存模型卡）。
 *
 * 约定：
 *  - `owner` 必须是 `data/services/` 里已存在的静态服务 id（喇叭线要连回那张卡）；
 *  - `layer` 必须是 `_meta.json` 的 `layerLabels` 之一（"在某个层级登记"就靠它）；
 *  - 卡片只写进 `data/run/registered-cards.json`（已 gitignore），**不写 data/services/**；
 *  - `ttlSeconds` 是租约：登记者要定期 sync / put 续约，断线后卡片自动消失。
 *
 * 接口：
 *  GET    /api/registry/cards                 列当前未过期的登记卡
 *  PUT    /api/registry/cards/:id             登记 / 续约单张卡
 *  DELETE /api/registry/cards/:id             注销单张卡
 *  POST   /api/registry/cards/sync            按 owner 全量替换（心跳；cards: [] 即清空）
 *  DELETE /api/registry/cards?owner=<id>      清空某个 owner 的全部登记卡
 *
 * 鉴权（OAuth 2.0 client_credentials，见 src/core/serviceauth.js）：
 *  写接口要 `Authorization: Bearer <access_token>`，令牌由 `POST /api/oauth/token`
 *  用该服务的注册密钥换取；并且 **owner 必须等于令牌所属服务**——
 *  "任何拿到自己密钥的服务都能替别人登记卡片"等于密钥白发了，所以再加一层身份绑定。
 *  `config/board.json` 的 `serviceAuth.enforce=false` 时允许不带令牌（老调用方兼容），
 *  但带了无效令牌仍然拒绝：静默降级会让人以为密钥配好了。
 *
 * 平台只监听 127.0.0.1，回环 + Host + Origin 仍由 src/core/guard.js 在请求层验证。
 * 所有写操作都 invalidateState()：下一次 /api/state 立刻看到新卡片与新的喇叭线分组。
 */
const express = require('express');
const livecards = require('../services/livecards');
const serviceauth = require('../core/serviceauth');
const { invalidateState } = require('../observe/state');
const audit = require('../audit/actions');
const wrap = require('../core/wrap');

const router = express.Router();

/* 登记卡也是"改变状态"的操作（网关注册 / 注销模型卡），一并留痕 */
router.use(audit.middleware);

/** 写接口的三道门：有令牌 → 有 registry:write → 只能动自己名下的卡 */
const writeAuth = [serviceauth.middleware(), serviceauth.requireScope('registry:write')];

router.get('/api/registry/cards', wrap(async (req, res) => {
  res.json(livecards.snapshot());
}));

router.post('/api/registry/cards/sync',
  ...writeAuth,
  serviceauth.requireOwner((req) => (req.body || {}).owner),
  wrap(async (req, res) => {
    const result = livecards.sync(req.body || {});
    if (!result.ok) return res.status(400).json(result);
    invalidateState();
    res.json(result);
  }));

router.put('/api/registry/cards/:id',
  ...writeAuth,
  serviceauth.requireOwner((req) => (req.body || {}).owner),
  wrap(async (req, res) => {
    const result = livecards.upsert(req.params.id, req.body || {});
    if (!result.ok) return res.status(result.errors ? 400 : 409).json(result);
    invalidateState();
    res.json(result);
  }));

router.delete('/api/registry/cards/:id',
  ...writeAuth,
  // 单卡注销：卡的归属从存储里查，调用方不用把 owner 再写一遍
  serviceauth.requireOwner((req) => livecards.ownerOf(req.params.id)),
  wrap(async (req, res) => {
    const result = livecards.remove(req.params.id);
    if (!result.ok) return res.status(404).json(result);
    invalidateState();
    res.json(result);
  }));

router.delete('/api/registry/cards',
  ...writeAuth,
  serviceauth.requireOwner((req) => req.query.owner),
  wrap(async (req, res) => {
    const result = livecards.removeOwner(req.query.owner);
    if (!result.ok) return res.status(400).json(result);
    invalidateState();
    res.json(result);
  }));

module.exports = router;
