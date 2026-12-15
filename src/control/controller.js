'use strict';

/* ===== 生命周期控制领域的控制器（会改状态） =====
 * /api/host/wsl/release、/api/warmup/:id、/api/control/*、/api/impact/:id、/api/models*。
 *
 * 编排全在 cascade.js / actions.js（纯逻辑，不碰 HTTP）；本文件只做参数解析与响应整形。
 * 每个写操作结束都 invalidateState()：快照立刻作废，下一次读取重新采集。
 *
 * 本路由**不带审计中间件**：操作留痕统一由外层挂载点（src/routes/act.js 的 audit.middleware）
 * 记一次——多个 router 各自挂一遍会让同一次点击写出多行审计。
 */
const express = require('express');
const registry = require('../services/registry');
const { getState, invalidateState } = require('../observe/state');
const { deviceLabel } = require('../observe/present');
const cascade = require('./cascade');
const gatewayModels = require('../clients/gatewaymodels');
const wsl = require('../collect/wsl');
const actions = require('./actions');
const daemonguard = require('./daemonguard');
const taskStatus = require('../collect/tasks');
const wrap = require('../core/wrap');

const {
  startService, stopService, restartService,
  cascadeStart, cascadeStop, cascadeRestart,
} = cascade;
// 拓扑是契约派生物：直接从 services/graph 取，不经控制层转手
const { strongRequires, closure, startPlan } = require('../services/graph');

const router = express.Router();

/**
 * 释放 WSL 占的内存（首页右栏「内存」卡右下角的按钮打这里）。
 *
 *  - soft（默认）：先让 ModelGateWay 把权重卸掉（占内存的大头），再清 guest 页缓存；
 *    进程都留着，模型下次请求重新加载。
 *  - hard：`wsl --shutdown`，vmmem 直接消失；里面所有服务中断，模型必须重新经网关拉起。
 *
 * 不在这里代拉模型：模型只能经网关的显存预算校验启动。
 */
router.post('/api/host/wsl/release', wrap(async (req, res) => {
  const hard = Boolean(req.body && (req.body.hard === true || req.body.hard === '1'));
  let unload = null;
  if (!hard) {
    // 只卸 probe 口径（WSL 里常驻、网关不代启停的外部引擎）。
    // 不能用"卸全部"：那会把 Windows 侧的 python worker 一起停掉，越界了。
    unload = { ok: true, unloaded: [], skipped: [], failed: [] };
    try {
      const view = await gatewayModels.sample({ force: true });
      // 不要求 running：出图刚结束时探活可能刚好超时，网关对"没在跑"的 unload 只会回 skipped，无副作用
      const targets = (view ? view.models : []).filter((model) => model.runKind === 'probe'
        || (model.runtime && model.runtime.type === 'external'));
      for (const model of targets) {
        const result = await gatewayModels.unload(model.id);
        const body = result.body || {};
        if (result.ok && Array.isArray(body.unloaded) && body.unloaded.includes(model.id)) {
          unload.unloaded.push(model.id);
        } else if (!result.ok) {
          unload.failed.push({ id: model.id, error: body.error || body.message || ('HTTP ' + result.status) });
        } else {
          const hit = Array.isArray(body.skipped) ? body.skipped.find((item) => item.id === model.id) : null;
          unload.skipped.push({ id: model.id, reason: (hit && hit.reason) || body.message || '网关未卸这个模型' });
        }
      }
      if (!view) unload = { ok: false, error: '模型网关未运行', unloaded: [], skipped: [], failed: [] };
    } catch (error) {
      // 网关没起也不该拦住释放：只卸不掉权重，页缓存照样能清
      unload = { ok: false, error: error.message, unloaded: [], failed: [] };
    }
  }
  const result = await wsl.release({ hard });
  invalidateState();
  res.status(result.ok ? 200 : 500).json({ ...result, unload });
}));

router.post('/api/warmup/:id', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });
  if (!service.warmup) return res.status(400).json({ ok: false, error: '该服务不支持预热' });
  const result = await actions.warmup(service);
  invalidateState();
  res.status(result.ok ? 200 : 502).json(result);
}));

/**
 * 一键开关/重启：按依赖顺序批量串行执行。
 * 启动与重启用反向 DFS（下游先动），停止用正向（上游先停）：
 * 重启下游时上游还在跑会打到半死的服务，所以必须自下而上。
 * 串行执行：并行启动会抢端口/显存，也看不清是谁失败。
 * 注意：必须注册在 `/api/control/:id/*` **之前**，否则 `all` 会被 `:id` 抢先匹配成"未知服务" 404。
 */
router.post('/api/control/all/:action', wrap(async (req, res) => {
  const action = req.params.action;
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ ok: false, error: 'action 必须是 start / stop / restart' });
  }
  const state = await getState(true);
  const byIdNow = Object.fromEntries(state.services.map((item) => [item.id, item]));
  const ordered = action === 'stop' ? state.chain : [...state.chain].reverse();
  const run = { start: startService, stop: stopService, restart: restartService };
  const targets = ordered.filter((node) => {
    const service = byIdNow[node.id];
    if (!service || service.planned) return false;
    if (action === 'start') return service.control.canStart && !service.online;
    if (action === 'stop') return service.control.canStop && service.online;
    return service.control.canRestart && service.online;
  });

  const results = [];
  for (const node of targets) {
    const service = registry.find(node.id);
    try {
      const result = await run[action](service);
      results.push({ id: node.id, name: node.name, ok: Boolean(result.ok), message: result.message || '' });
    } catch (error) {
      results.push({ id: node.id, name: node.name, ok: false, message: error.message });
    }
  }
  invalidateState();
  const failed = results.filter((item) => !item.ok);
  const verb = { start: '启动', stop: '停止', restart: '重启' }[action];
  res.json({
    ok: failed.length === 0,
    action,
    total: results.length,
    failed: failed.length,
    results,
    message: targets.length
      ? `${verb} ${results.length - failed.length}/${targets.length}`
      : '没有需要操作的节点',
  });
}));

/**
 * 守护开关（详情抽屉里）：enable = 登记清单 + 注册并启动计划任务；disable = 注销任务 + 移出清单。
 * 状态真源是 Windows 计划任务，不是清单——清单只决定「哪些服务允许开守护」。
 * 只同步被操作的这一条任务快照，其他服务的护盾不受影响；invalidateState 让下一轮重建。
 */
router.post('/api/daemon/:id/:action', wrap(async (req, res) => {
  const { id, action } = req.params;
  if (action !== 'enable' && action !== 'disable') {
    return res.status(400).json({ ok: false, error: 'action 必须是 enable / disable' });
  }
  const service = registry.find(id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });
  if (action === 'enable' && !daemonguard.managed(id)) {
    return res.status(400).json({ ok: false, error: '该服务未登记守护脚本（config/daemon.json 里没有）' });
  }
  try {
    const result = await daemonguard.setEnabled(id, action === 'enable');
    taskStatus.setExists(daemonguard.taskName(id), result.guarded);
    invalidateState();
    res.json({ ...result, message: result.guarded ? '已开启守护' : '已关闭守护' });
  } catch (error) {
    invalidateState();
    res.status(500).json({ ok: false, error: error.message });
  }
}));

/**
 * 启动（一键启动）：先按 startPlan 拉起依赖，再起自己。
 *  - 强依赖（requires）失败 → 409 + 中止，避免半启动；
 *  - 登记的「一键启动依赖」失败 → 继续起自己，失败项放在 cascade.failed 里如实回报。
 * 模型节点也走这条：startService 会转给网关（预算/互斥由网关裁决）。
 */
router.post('/api/control/:id/start', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });
  const hasScript = Boolean(service.control && service.control.start && service.control.start.script);
  if (!hasScript && !service.model) {
    return res.status(400).json({ ok: false, error: '该服务没有配置启动命令' });
  }
  try {
    const state = await getState(true);
    const chain = await cascadeStart(service, state);
    if (!chain.ok) {
      invalidateState();
      return res.status(409).json({ ok: false, ...chain });
    }
    const result = await startService(service);
    invalidateState();
    res.status(result.ok ? 200 : 500).json({
      ...result,
      cascade: { started: chain.started, skipped: chain.skipped, failed: chain.failed },
    });
  } catch (error) {
    invalidateState();
    res.status(409).json({ ok: false, error: error.message });
  }
}));

// 停止：先停消费者（远的下游先停）；下游停不掉就整体中止，不留半死链路
router.post('/api/control/:id/stop', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });
  if (service.control && service.control.stop === false) {
    return res.status(400).json({ ok: false, error: '该服务不允许从看板停止' });
  }
  const state = await getState(true);
  const cascade = await cascadeStop(service, state);
  if (!cascade.ok) {
    invalidateState();
    return res.status(409).json({ ok: false, ...cascade });
  }
  const result = await stopService(service);
  invalidateState();
  res.status(result.ok ? 200 : 500).json({
    ...result,
    cascade: { stopped: cascade.stopped, skipped: cascade.skipped },
  });
}));

/**
 * 重启单个节点。
 * - 运行环境（WSL）：走 `wsl --shutdown`，刻意不代拉模型（模型只能经网关预算校验启动）；
 * - 配了 `control.restart.script` 的（llm）：跑专用重启脚本，因为它的 stop 被禁用；
 * - 其余：通用 stop → start，整段在 control.js 的同一把锁里，防止连点叠进程。
 */
router.post('/api/control/:id/restart', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });

  const cfg = service.control || {};
  const isEnv = service.probeType === 'wsl';
  const hasScript = Boolean(cfg.start && cfg.start.script);
  const hasRestart = cfg.restart && typeof cfg.restart === 'object' && cfg.restart.script;
  if (cfg.restart === false) {
    return res.status(400).json({ ok: false, error: '该节点不允许重启' });
  }
  if (!isEnv && !hasScript && !hasRestart && !service.model) {
    return res.status(400).json({
      ok: false,
      error: '该节点没有启动脚本，无法重启（worker 由网关按需拉起，停掉后下次请求会自动恢复）',
    });
  }

  try {
    const state = await getState(true);
    if (isEnv) {
      // 运行环境重启：里面的模型必然被强制中断，但**不代拉**——模型只能经网关预算校验启动
      const downstream = closure(state.services, service.id, true)
        .filter((dep) => (state.services.find((item) => item.id === dep.id) || {}).online);
      const result = await wsl.restart({ distro: service.distro, unit: service.unit });
      invalidateState();
      const names = downstream.map((dep) => dep.name).join('、');
      return res.status(result.ok ? 200 : 500).json({
        ...result,
        cascade: { stopped: downstream.map((dep) => ({ id: dep.id, name: dep.name })), restored: [] },
        note: names
          ? `WSL 内的 ${names} 已被强制中断；重启后请到对应节点或模型网关重新启动`
          : '运行环境已重启',
      });
    }

    const outcome = await cascadeRestart(service, state);
    invalidateState();
    res.status(outcome.ok ? 200 : 500).json({ ...outcome.main, cascade: outcome.cascade });
  } catch (error) {
    invalidateState();
    res.status(409).json({ ok: false, error: error.message });
  }
}));

/**
 * 启停连线预览：前端在确认框里列出"点这个按钮会连带动到谁"。
 * 只读，不触发任何操作。
 *
 * 启动的口径与真正执行的一致（cascade.startPlan）：只列 `requires` 的传递闭包，
 * 全部是强依赖（失败即中止）。`dependsOn` 是弱依赖，不代为启动，所以不出现在这里。
 */
router.get('/api/impact/:id', wrap(async (req, res) => {
  const service = registry.find(req.params.id);
  if (!service) return res.status(404).json({ ok: false, error: '未知服务' });
  const action = String(req.query.action || 'start');
  if (!['start', 'stop', 'restart'].includes(action)) {
    return res.status(400).json({ ok: false, error: 'action 必须是 start / stop / restart' });
  }
  const state = await getState(true);
  const liveById = new Map(state.services.map((item) => [item.id, item]));
  const pick = (id) => {
    const live = liveById.get(id) || {};
    return {
      id,
      name: live.name || id,
      online: Boolean(live.online),
      status: live.status || 'offline',
      planned: Boolean(live.planned),
      model: Boolean(live.model),
      canStart: Boolean(live.control && live.control.canStart),
      canStop: Boolean(live.control && live.control.canStop),
    };
  };
  const items = (action === 'start'
    ? startPlan(state.services, service).map((step) => ({ ...pick(step.id), strict: step.strict }))
    : closure(state.services, service.id, true).map((dep) => pick(dep.id)));
  res.json({
    ok: true,
    id: service.id,
    action,
    strongDeps: strongRequires(service),
    items,
    note: service.probeType === 'wsl'
      ? 'WSL 重启会强制中断内部模型，且不会自动恢复'
      : '',
  });
}));

// 资源层数据源：模型注册表 + 预算 + 运行态（「加载模型」弹窗用）
router.get('/api/models', wrap(async (req, res) => {
  const data = await gatewayModels.sample({ force: true });
  if (!data) {
    return res.status(503).json({ ok: false, error: '模型网关未运行，或未配置 models.json 注册表' });
  }
  res.json({
    ok: true,
    budgetMiB: data.budgetMiB,
    modeledUsedMiB: data.modeledUsedMiB,
    gpuUsedMiB: data.gpuUsedMiB,
    headroomMiB: data.headroomMiB,
    llmBound: data.llmBound,
    running: data.running,
    models: data.models.map((model) => ({ ...model, deviceLabel: deviceLabel(model) })),
  });
}));

// 加载/卸载：预算与互斥由网关裁决，409 会把"差多少显存/和谁冲突"原样带回来
router.post('/api/models/load', wrap(async (req, res) => {
  const id = String((req.body && (req.body.id || req.body.model)) || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: '缺少 id' });
  const result = await gatewayModels.load(id);
  invalidateState();
  res.status(result.ok ? 200 : result.status === 409 ? 409 : 502).json({
    ok: result.ok,
    model: id,
    ...result.body,
  });
}));

router.post('/api/models/unload', wrap(async (req, res) => {
  const id = String((req.body && (req.body.id || req.body.model)) || '').trim();
  if (!id) return res.status(400).json({ ok: false, error: '缺少 id' });
  const result = await gatewayModels.unload(id);
  invalidateState();
  // 409：已有装卸在跑（单并发闸），body 里带上当前任务与已耗时
  res.status(result.ok ? 200 : result.status === 409 ? 409 : 502)
    .json({ ok: result.ok, model: id, ...result.body });
}));

module.exports = router;
