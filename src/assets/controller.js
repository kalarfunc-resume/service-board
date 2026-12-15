'use strict';

/* ===== 研发资产只读接口 =====
 * GET /api/assets → 组件库 / Skills / MCP 的聚合快照，与 /assets 页面共用 scanner.snapshot()。
 * 三类资产的真源都在各工程目录与服务卡里，这里只做聚合，不写盘。
 */
const express = require('express');
const wrap = require('../core/wrap');
const scanner = require('./scanner');
const capabilities = require('./capabilities');

const router = express.Router();

router.get('/api/assets', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...scanner.snapshot() });
}));

// 能力登记镜像（data/services/_capabilities/）的只读视图：页面据此显示发现/覆盖状态
router.get('/api/assets/capabilities', wrap(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, items: capabilities.list() });
}));

router.get('/api/assets/capabilities/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '').replace(/[^\w.-]/g, '');
  const record = capabilities.read(id);
  if (!record) return res.status(404).json({ ok: false, error: '该服务还没有能力登记（先点发现）' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, id, ...record, effective: capabilities.effective(id) });
}));

module.exports = router;
