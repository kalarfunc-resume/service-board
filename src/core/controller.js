'use strict';

/* ===== 平台自身的控制器 =====
 * /api/board/restart：重启看板本进程。
 * 与业务无关，属于平台底座；由 src/routes/act.js 挂在写接口层（审计一次）。
 */
const express = require('express');
const selfrestart = require('./selfrestart');
const wrap = require('./wrap');

const router = express.Router();

/**
 * 重启本服务（平台自身）。
 * 只在本机侧发起：本进程回 202 后由 scripts/restart-board.ps1 接手（等端口释放 → 新开窗口跑 start.ps1）。
 * 前端拿到 pid 后轮询 /api/board，变了才 reload——否则页面会刷到还活着的旧进程上。
 */
router.post('/api/board/restart', wrap(async (req, res) => {
  const result = selfrestart.start();
  if (!result.ok) return res.status(result.status || 500).json(result);
  res.status(202).json(result);
}));

module.exports = router;
