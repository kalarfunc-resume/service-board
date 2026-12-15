'use strict';

/* ===== 服务清单与契约领域的控制器（只读部分） =====
 * /api/catalog、/api/graph。
 *
 * 为什么留着「不用等采集」的两个视图：可视化 / 第三方工具 / 排障想画拓扑时，
 * 不必等 2s 的状态采集；`?status=0` 就是纯配置视图。写操作（增删改卡、历史回滚）在同领域
 * 的另一批端点上，见 src/routes/act.js（P1-b 第二批搬过来）。
 */
const express = require('express');
const registry = require('./registry');
const graph = require('./graph');
const { layerLabelsOf, modelIdOf } = require('./labels');
const servicedefs = require('./servicedefs');
const { getState } = require('../observe/state');
const wrap = require('../core/wrap');

const router = express.Router();

/**
 * 配置视图：只读 `data/*.json`，不探活、不连网关，毫秒级返回。
 * 这里只描述"设计上是什么"，运行态一律去 /api/graph 或 /api/state 取。
 */
router.get('/api/catalog', wrap(async (req, res) => {
  const { config, dictionary, list, issues } = registry.services();
  res.json({
    ok: true,
    title: config.title || '智能服务集群运维平台',
    layerLabels: layerLabelsOf(config, dictionary),
    dictionary,
    issues,
    services: list.map((service) => ({
      id: service.id,
      name: service.name,
      kind: service.kind,
      layer: service.layer,
      planned: Boolean(service.planned),
      host: service.host,
      port: service.port,
      baseUrl: service.baseUrl,
      healthPath: service.healthPath || null,
      probeType: service.probeType || 'http',
      distro: service.distro || null,
      units: service.units,
      dependsOn: service.dependsOn,
      requires: service.requires,
      model: Boolean(service.model),
      modelId: modelIdOf(service),
      gpu: Boolean(service.gpu),
      managed: Boolean(service.managed),
      // 设计上能做什么、由谁执行（script / gateway / taskkill / null）
      actions: service.capabilities,
      warmup: service.warmup ? true : false,
      logs: (service.logs || []).map((item) => item.label),
      workDir: service.workDir || '',
      installPath: service.installPath || '',
      startHint: service.startHint || '',
      desc: service.desc || '',
    })),
  });
}));

/**
 * 拓扑视图：nodes + edges（depends / requires 两类边），可选是否带状态。
 * `?status=0` 走纯配置（不采集）；默认带状态，复用 /api/state 的缓存。
 */
router.get('/api/graph', wrap(async (req, res) => {
  if (req.query.status === '0') {
    const { list } = registry.services();
    return res.json({ ok: true, generatedAt: new Date().toISOString(), ...graph.toGraph(list) });
  }
  const state = await getState(req.query.force === '1');
  res.json({
    ok: true,
    generatedAt: state.generatedAt,
    dictionary: state.dictionary,
    ...graph.toGraph(state.services),
  });
}));

router.get('/api/services', wrap(async (req, res) => {
  res.json({ ok: true, ...servicedefs.list() });
}));

module.exports = router;
