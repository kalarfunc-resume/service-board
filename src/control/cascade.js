'use strict';

/* ===== 启停编排（cascade） =====
 * 单节点启停 + 依赖连带：start 先拉 requires（强依赖，失败即中止），
 * stop 先停消费者（远的先），restart 走 停下游 → 重启自身 → 按近到远恢复。
 * dependsOn 是弱依赖，只画拓扑、不代为启动。批量顺序不在这里，走 state.chain。
 * 依赖字段分工见 docs/guide.md §7.2。
 */
const registry = require('../services/registry');
const control = require('./control');
const gatewayModels = require('../clients/gatewaymodels');
const { modelIdOf } = require('../services/labels');
// 拓扑（strongRequires / closure / startPlan）在 services/graph.js：它们是纯图算法，不是控制逻辑
const { strongRequires, closure, startPlan } = require('../services/graph');

// ---------------------------------------------------------------- 模型启停
/**
 * 模型节点的启停一律转给网关，不走本机的 systemctl / taskkill：
 * 显存预算、互斥组、冷启动都在网关那侧裁决，平台绕过去就等于关了安全闸。
 */
async function startService(service) {
  if (!service.model) return control.start(service);
  const result = await gatewayModels.load(modelIdOf(service));
  const body = result.body || {};
  return {
    ok: result.ok,
    message: result.ok
      ? `已加载${body.gpu_used_mib ? `（整卡 ${body.gpu_used_mib}MiB）` : ''}`
      : body.message || body.reason || body.error || `网关返回 ${result.status}`,
    verdict: body.verdict || body,
    status: result.status,
  };
}

async function stopService(service) {
  if (!service.model) return control.stop(service);
  const result = await gatewayModels.unload(modelIdOf(service));
  const body = result.body || {};
  return {
    ok: result.ok,
    message: result.ok ? '模型已卸载' : body.message || body.reason || body.error || `网关返回 ${result.status}`,
    status: result.status,
  };
}

async function restartService(service) {
  if (!service.model) return control.restart(service);
  const stopped = await stopService(service);
  if (!stopped.ok) return { ok: false, message: `卸载失败：${stopped.message}` };
  const started = await startService(service);
  return {
    ok: started.ok,
    message: started.ok ? '已重新加载' : `已卸载，但加载失败：${started.message}`,
  };
}

/** 能不能由平台拉起来：脚本启动，或者网关托管的模型（走 /admin/models/start） */
function canWake(live) {
  if (!live) return false;
  if (live.planned) return false;
  if (live.model) return true;
  return Boolean(live.control && live.control.canStart);
}

/**
 * 启动连带：按 startPlan 的次序逐个拉起。
 *  - 计划里每一项都是强依赖：不可启动 / 启动失败 → 立即中止（避免只起一半链路）；
 *  - 已在线、只在运行态出现的节点跳过并如实报告；
 *  - 前置没起来的节点不再尝试，免得起来一个半残。
 */
async function cascadeStart(service, state) {
  const live = new Map(state.services.map((item) => [item.id, item]));
  const started = [];
  const skipped = [];
  const failed = [];
  const blocked = new Set();

  for (const step of startPlan(state.services, service)) {
    const node = live.get(step.id);
    if (!node) continue;
    if (node.online) {
      skipped.push({ id: step.id, name: step.name, reason: '已在线' });
      continue;
    }
    const missing = strongRequires(node).filter((depId) => blocked.has(depId));
    const why = node.planned ? '规划中，不能启动' : (canWake(node) ? '' : '没有可用的启动方式');

    if (!missing.length && !why) {
      // 运行时动态补的卡片（网关里有、data/services 里没登记）没有启动脚本可读，跳过
      const declared = registry.find(step.id);
      if (!declared) {
        blocked.add(step.id);
        skipped.push({ id: step.id, name: step.name, reason: '只在运行态出现（没有登记文件）' });
        continue;
      }
      const result = await startService(declared);
      const entry = { id: step.id, name: step.name, ok: Boolean(result.ok), message: result.message || '' };
      if (result.ok) {
        started.push(entry);
        continue;
      }
      blocked.add(step.id);
      failed.push(entry);
      return {
        ok: false,
        error: `强依赖「${step.name}」启动失败，已中止（避免只起一半链路）`,
        blocked: { id: step.id, name: step.name },
        started,
        skipped,
        failed,
      };
    }

    blocked.add(step.id);
    const text = missing.length
      ? `前置「${missing.map((depId) => (live.get(depId) || {}).name || depId).join('、')}」未就绪`
      : why;
    return {
      ok: false,
      error: `强依赖「${step.name}」${text}，已中止（避免只起一半链路）`,
      blocked: { id: step.id, name: step.name },
      started,
      skipped,
      failed,
    };
  }
  return { ok: true, started, skipped, failed };
}

/** 停止连带：先停消费者（离 X 最远的），遇到不可停的下游就整体中止。 */
async function cascadeStop(service, state) {
  const stopped = [];
  const skipped = [];
  for (const dep of closure(state.services, service.id, true)) {
    const live = state.services.find((item) => item.id === dep.id);
    if (!live || !live.online) {
      skipped.push({ id: dep.id, name: dep.name, reason: '本就未运行' });
      continue;
    }
    if (!live.control.canStop) {
      return {
        ok: false,
        error: `下游「${dep.name}」不允许从平台停止，请先手工处理它再停「${service.name}」`,
        blocked: { id: dep.id, name: dep.name },
        stopped,
        skipped,
      };
    }
    const result = await stopService(registry.find(dep.id));
    stopped.push({ id: dep.id, name: dep.name, ok: Boolean(result.ok), message: result.message || '' });
    if (!result.ok) {
      return {
        ok: false,
        error: `下游「${dep.name}」停止失败，已中止`,
        failed: { id: dep.id, name: dep.name, message: result.message || '' },
        stopped,
        skipped,
      };
    }
  }
  return { ok: true, stopped, skipped };
}

/** 重启连带：停下游 → 重启自身 → 把刚才停掉的下游按"近的优先"恢复。 */
async function cascadeRestart(service, state) {
  const downstream = closure(state.services, service.id, true)
    .map((dep) => ({ dep, live: state.services.find((item) => item.id === dep.id) }))
    .filter((entry) => entry.live && entry.live.online && entry.live.control.canStop);

  const stopped = [];
  for (const { dep } of downstream) {
    const result = await stopService(registry.find(dep.id));
    if (result.ok) stopped.push({ id: dep.id, name: dep.name });
  }

  const main = await restartService(service);

  const restored = [];
  for (const { dep } of [...downstream].reverse()) {
    if (!stopped.some((item) => item.id === dep.id)) continue;
    const result = await startService(registry.find(dep.id));
    restored.push({ id: dep.id, name: dep.name, ok: Boolean(result.ok), message: result.message || '' });
  }

  return { ok: Boolean(main.ok), main, cascade: { stopped, restored } };
}

module.exports = {
  startService,
  stopService,
  restartService,
  canWake,
  cascadeStart,
  cascadeStop,
  cascadeRestart,
};
