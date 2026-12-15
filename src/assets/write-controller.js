'use strict';

/* ===== 能力登记的写接口（发现和注册）=====
 * 挂在 routes/act.js 的审计挂载点下，所有写操作留痕 logs/audit.log。
 *  - POST /api/assets/capabilities/discover  扫各项目约定位置 → 写 data/services/_capabilities/<id>.json
 *  - POST /api/assets/capabilities/:id       保存某个服务的 ignore / additional（不动 discovered）
 * 全部只写 data/services/_capabilities/，不改项目代码、不改服务卡——非侵入式。
 */
const fs = require('node:fs');
const express = require('express');
const wrap = require('../core/wrap');
const localpath = require('../core/localpath');
const paths = require('../services/paths');
const capabilities = require('./capabilities');

const router = express.Router();

function roots() {
  let assetsRoot = '';
  try {
    const meta = JSON.parse(fs.readFileSync(localpath.resolve('data/services/_meta.json'), 'utf8').replace(/^\uFEFF/, ''));
    assetsRoot = typeof meta.assetsRoot === 'string' ? meta.assetsRoot : '';
  } catch {
    /* 读不到就只扫 projectsRoot */
  }
  return { projectsRoot: paths.projectsRoot(), assetsRoot };
}

/**
 * 发现并落盘。
 *  - body.only 可选：只重扫指定 id（数组），不传则全量。
 *  - body.live 可选：默认关。开启时对每个发现的 MCP 追加一次活探测（spawn/fetch 跑 tools/list），
 *    探到用活清单 + 标 drift，探不到静默回落静态。也可用环境变量 BOARD_DISCOVER_LIVE=1 全局默认开。
 *    探测会起子进程、有开销，别设成每次发现都跑。
 */
router.post('/api/assets/capabilities/discover', wrap(async (req, res) => {
  const only = Array.isArray(req.body && req.body.only)
    ? req.body.only.map(String).filter(Boolean) : null;
  const live = (req.body && req.body.live === true) || process.env.BOARD_DISCOVER_LIVE === '1';
  const result = await capabilities.discoverAndSave({ ...roots(), live }, only);
  res.json({ ok: true, live: Boolean(live), ...result });
}));

/** 保存某个服务的 ignore / additional；discovered 保持发现值不变。 */
router.post('/api/assets/capabilities/:id', wrap(async (req, res) => {
  const id = String(req.params.id || '').replace(/[^\w.-]/g, '');
  if (!id) return res.status(400).json({ ok: false, error: '服务 id 不合法' });
  const body = req.body || {};
  if (!body.ignore && !body.additional) {
    return res.status(400).json({ ok: false, error: '至少提交 ignore 或 additional 其中一项' });
  }
  const record = capabilities.saveOverrides(id, body, roots());
  res.json({ ok: true, id, ...record, effective: capabilities.effective(id) });
}));

module.exports = router;
