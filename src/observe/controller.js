'use strict';

/* ===== 状态与观测领域的控制器 =====
 * /api/state、/api/board、/api/host、/api/ports、/api/metrics/uptime。
 *
 * 全是只读端点，随便刷；聚合在 state.js，采集在 collect/*，采样在 metrics.js。
 * 本文件不碰 fs、不起进程、不写任何状态——这是分层的硬规则（docs/architecture.md）。
 */
const express = require('express');
const { getState } = require('./state');
const host = require('../collect/host');
const processes = require('../collect/processes');
const staleness = require('../collect/staleness');
const metrics = require('./metrics');
const wrap = require('../core/wrap');

const router = express.Router();

router.get('/api/state', wrap(async (req, res) => {
  res.json(await getState(req.query.force === '1'));
}));

/**
 * 平台自身：PID / 启动时刻 / 是否有代码漂移。
 * 刻意不碰服务采集（毫秒级）：页面点了「重启本服务」要每 1.5s 轮询它，
 * 拿它跟旧 PID 对账，变了才算新进程真的接管了；顺带去 /api/state 会把采集拖成瓶颈。
 */
router.get('/api/board', (req, res) => {
  res.json({ ok: true, ...staleness.self() });
});

// 本机硬件：由平台自己采集，网页只负责展示（浏览器拿不到 CPU/显存这类权限）
router.get('/api/host', wrap(async (req, res) => {
  res.json(await host.sample());
}));

router.get('/api/ports', wrap(async (req, res) => {
  const listeners = await processes.listListeners({ force: req.query.force === '1' });
  res.json({ ok: true, listeners });
}));

/**
 * 可用率历史（近 N 小时，默认 24）：数据来自每分钟的定时采样（data/metrics/<日期>.ndjson）。
 * 首页顶栏的色条与详情/第三方可视化都从这里取，不在渲染层重算。
 */
router.get('/api/metrics/uptime', wrap(async (req, res) => {
  const hours = Number.parseInt(req.query.hours, 10) || 24;
  res.json({ ok: true, ...(await metrics.summary(hours)) });
}));

module.exports = router;
