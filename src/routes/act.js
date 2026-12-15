'use strict';

/* ===== 写接口的装配层（会改状态的入口都从这里进） =====
 * 职责只有两件：
 *   1. 挂一次**操作审计**中间件（`logs/audit.log`）——写接口有十几处，逐个手写必然漏；
 *   2. 挂载各领域自己的写控制器，并保留服务卡 CRUD / 改端口这几个"文件即事实"的端点。
 *
 * 各领域控制器的位置（按领域分家，不再堆在这一个文件里）：
 *   - 生命周期控制、模型装卸、WSL 释放：src/control/controller.js
 *   - 服务清单读写（catalog / graph）：src/services/controller.js（只读部分挂 app 层）
 *   - 平台自身重启：src/core/controller.js
 *
 * 为什么不给每个领域控制器各挂一遍 audit.middleware：
 * 中间件按 `res.on('finish')` 落一条，多个 router 各挂一遍 → 同一次点击写出多行审计。
 * 所以审计只在**这个挂载点**挂一次，跨 router 的请求也只记一行。
 */
const express = require('express');
const registry = require('../services/registry');
const { invalidateState } = require('../observe/state');
const envfile = require('../services/envfile');
const processes = require('../collect/processes');
const servicedefs = require('../services/servicedefs');
const infer = require('../services/infer');
const defhistory = require('../services/defhistory');
const audit = require('../audit/actions');
const wrap = require('../core/wrap');

const router = express.Router();

/* 看板操作审计：所有写接口统一留痕到 logs/audit.log（事件流页的「看板操作」源就是它） */
router.use(audit.middleware);

// 各领域的写控制器
router.use(require('../control/controller'));
router.use(require('../core/controller'));
// 研发资产的能力发现与注册（写 data/services/_capabilities/，非侵入式）
router.use(require('../assets/write-controller'));
// 服务注册密钥（OAuth 2.0 client_credentials 的 client 管理）：生成 / 轮换 / 吊销
router.use(require('./keys'));

router.post('/api/ports/:id', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });

  const { field, value } = req.body || {};
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ ok: false, error: '端口必须是 1~65535 的整数' });
  }

  let spec = null;
  if (field === 'port') {
    spec = service.portSpec;
  } else if (typeof field === 'string' && field.startsWith('extra:')) {
    const key = field.slice('extra:'.length);
    spec = (service.extraFields || []).find((item) => item.key === key) || null;
  }
  if (!spec || !spec.file || !spec.key) {
    return res.status(400).json({ ok: false, error: '未知的可编辑字段' });
  }

  const warnings = [];
  const occupied = await processes.portOwner(port);
  if (occupied) {
    warnings.push(
      `端口 ${port} 当前被 ${occupied.name || '未知进程'}(PID ${occupied.pid}) 占用，`
      + '需要先停止占用进程才能用新端口启动'
    );
  }

  const writes = [];
  try {
    writes.push({
      label: spec.label || spec.key,
      file: spec.file,
      key: spec.key,
      ...envfile.writeValue(spec.file, spec.key, port),
    });
    if (field === 'port' && Array.isArray(service.linked)) {
      for (const link of service.linked) {
        writes.push({
          label: link.label || link.key,
          file: link.file,
          key: link.key,
          ...envfile.writeValue(link.file, link.key, port),
        });
      }
    }
  } catch (error) {
    return res.status(500).json({ ok: false, error: `写入配置失败：${error.message}`, writes });
  }

  invalidateState();
  res.json({
    ok: true,
    port,
    writes,
    warnings,
    message: '已写入配置文件，重启对应服务后生效',
  });
}));

/* ---------- 服务注册：直接读写 data/services/<id>.json ----------
 * 文件即事实（加服务 = 加文件），所以这里没有"表结构"，只有 JSON 落盘。
 * 校验在 src/services/servicedefs.js：写前拦字段错，写后重读全量清单，error 级问题当场回滚。
 * 删服务默认拒绝被引用的（dependsOn / requires / 日志引用），?force=1 才硬删。
 */
/** 注册表单的「从工程目录探测」：只读，不写服务卡；路径必须在 projectsRoot 下 */
router.get('/api/services/infer', wrap(async (req, res) => {
  const result = infer.infer(req.query.dir);
  res.status(result.ok ? 200 : 400).json(result);
}));

router.post('/api/services', wrap(async (req, res) => {
  const result = servicedefs.create(req.body || {});
  if (!result.ok) return res.status(400).json(result);
  invalidateState();
  res.json(result);
}));

router.put('/api/services/:id', wrap(async (req, res) => {
  const result = servicedefs.update(req.params.id, req.body || {});
  if (!result.ok) return res.status(400).json(result);
  invalidateState();
  res.json(result);
}));

router.delete('/api/services/:id', wrap(async (req, res) => {
  const force = req.query.force === '1';
  const result = servicedefs.remove(req.params.id, { force });
  // 409：还被别人引用，前端据此弹"确认强制删除"
  if (!result.ok) return res.status(409).json(result);
  invalidateState();
  res.json(result);
}));

/* ---------- 服务卡变更历史：注册页「历史」弹窗与回滚 ----------
 * 快照在 servicedefs.update / remove / restore 写盘前生成（data/history/services/<id>/），
 * 这里只做查询与恢复入口；快照本身是文件全文，恢复 = 原样写回 + 同一套 verifyOrRollback。
 */
router.get('/api/services/:id/history', wrap(async (req, res) => {
  res.json(servicedefs.history(req.params.id));
}));

router.get('/api/services/:id/history/:version', wrap(async (req, res) => {
  const snap = defhistory.read(req.params.id, req.params.version);
  if (!snap) return res.status(404).json({ ok: false, error: '历史版本不存在' });
  res.json({ ok: true, ...snap });
}));

router.post('/api/services/:id/restore', wrap(async (req, res) => {
  const version = String((req.body && req.body.version) || '').trim();
  if (!version) return res.status(400).json({ ok: false, error: '缺少 version' });
  const result = servicedefs.restore(req.params.id, version);
  if (!result.ok) return res.status(400).json(result);
  invalidateState();
  res.json(result);
}));

module.exports = router;
