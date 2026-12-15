'use strict';

/* ===== 审计领域的控制器 =====
 * /api/deps（依赖清单聚合，给漏洞审计用）。
 * 看板操作留痕（data/audit 时间线）没有对外端点，走 /api/events 的日志通道。
 */
const express = require('express');
const deps = require('./deps');
const wrap = require('../core/wrap');

const router = express.Router();

/**
 * 依赖清单聚合（漏洞审计）：按生态分组、库 → 依赖它的服务。
 * `?force=1` 跳过 60s 缓存（审计页「重新聚合」用）。
 */
router.get('/api/deps', wrap(async (req, res) => {
  const snapshot = await deps.snapshot({ force: req.query.force === '1' });
  res.json({ ok: true, ...snapshot });
}));

module.exports = router;
