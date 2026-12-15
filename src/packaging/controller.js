'use strict';

/* ===== 应用打包接口（「打包为应用」） =====
 * GET  /api/packages/preview   预览（只读）：闭包里的服务、被排除依赖、端口契约、体积
 * POST /api/packages           建打包任务（异步，返回 jobId）
 * GET  /api/packages/jobs/:id  任务进度
 * GET  /api/packages           已生成的安装包 + 正在跑的任务
 * GET  /api/packages/download/:name  下载 zip
 * DELETE /api/packages/:name   删除 zip
 *
 * 写接口统一过 audit.middleware（与 act.js 同口径）：谁打了包、删了包，事件流里查得到。
 * 预览用 GET 而不是 POST：勾选选项会反复预览，POST 会让审计日志被"看"刷屏。
 */

const express = require('express');
const path = require('node:path');

const ROOT = require('../core/root');
const audit = require('../audit/actions');
const wrap = require('../core/wrap');
const pack = require('../packaging');

const router = express.Router();
router.use(audit.middleware);

/** models 可能是对象，也可能是 GET 查询里的 JSON 字符串；两种都收 */
function parseModels(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 请求体 → buildPlan 入参（只认白名单，别把任意对象透传进去） */
function packInput(body) {
  const source = body && typeof body === 'object' ? body : {};
  return {
    id: source.id,
    includeWeak: Boolean(source.includeWeak),
    // 安装包不再从 HTTP 接收 includeEnv：.env 里是模型网关 Token、数据库口令，
    // 一旦打包接口被跨站/DNS rebinding 调用就是整机密钥泄露。需要迁移密钥时
    // 由本机操作者手工拷贝，不提供远程开关。
    includeEnv: false,
    bundleDeps: Boolean(source.bundleDeps),
    // 业务数据默认不进包（发票图、数据库属隐私）；与 includeEnv 不同，可远程勾选
    includeData: Boolean(source.includeData),
    appName: source.appName,
    version: source.version,
    boardPort: source.boardPort,
    // 能力卡勾选：{ 服务id: [模型id] }；不传则用每张卡的默认选择
    models: parseModels(source.models),
    distro: source.distro,
  };
}

router.get('/api/packages/preview', wrap(async (req, res) => {
  const query = req.query || {};
  const plan = await pack.buildPlan(packInput({
    id: query.id,
    includeWeak: query.includeWeak === '1' || query.includeWeak === 'true',
    bundleDeps: query.bundleDeps === '1' || query.bundleDeps === 'true',
    includeData: query.includeData === '1' || query.includeData === 'true',
    appName: query.appName,
    version: query.version,
    boardPort: query.boardPort,
    models: query.models,
    distro: query.distro,
  }));
  res.json(pack.previewOf(plan));
}));

router.post('/api/packages', wrap(async (req, res) => {
  const job = await pack.createJob(packInput(req.body));
  res.status(202).json({ ok: true, job });
}));

router.get('/api/packages/jobs/:id', wrap(async (req, res) => {
  const job = pack.getJob(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '打包任务不存在（可能进程已重启）' });
  res.json({ ok: true, job });
}));

router.get('/api/packages', wrap(async (req, res) => {
  res.json({
    ok: true,
    packages: pack.listPackages(),
    active: pack.activeJobs(),
    dir: path.join(ROOT, 'data', 'packages'),
  });
}));

router.get('/api/packages/download/:name', wrap(async (req, res) => {
  const file = pack.safePackageFile(req.params.name);
  if (!file) return res.status(404).json({ ok: false, error: '安装包不存在' });
  res.download(file, path.basename(file));
}));

router.delete('/api/packages/:name', wrap(async (req, res) => {
  const removed = pack.removePackage(req.params.name);
  if (!removed) return res.status(404).json({ ok: false, error: '安装包不存在' });
  res.json({ ok: true, message: '已删除安装包' });
}));

// 打包计划里的"不能打包"是业务判断（400/404），别让它落到统一 500 出口
router.use((err, req, res, next) => {
  if (err instanceof pack.PackError) {
    return res.status(err.status || 400).json({ ok: false, error: err.message });
  }
  return next(err);
});

module.exports = router;
