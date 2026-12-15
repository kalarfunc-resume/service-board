'use strict';

/**
 * ModelGateWay 的看板客户端（src/clients/ 包：各注册服务的看板客户端统一放这里，用于复杂业务与通信）。
 * 模型网关的注册表视图（资源层的数据源）。
 *
 * 资源层不再由 services/*.json 写死：卡片只代表"此刻真的加载着的模型"。
 * 网关照旧是唯一启停入口，平台这边只做三件事：
 *  - 轮询 `/admin/models?brief=1` 拿运行态（brief 省掉 5 个场景的背包计算）；
 *  - 把 running 列表映射成节点卡片（没加载的不出现）；
 *  - 把加载/卸载请求原样转给网关，预算与互斥校验仍由网关裁决（409 里带缺口）。
 *
 * 网关离线时返回 null，调用方降级为静态展示，不要伪造一份"空资源层"。
 */
const registry = require('../services/registry');

const TTL_MS = 1200;
// 网关的 /admin/models 要并行探 3 个 LLM 端点 + worker，正常 2s 内，留足余量
const TIMEOUT_MS = 8000;
// 模型装卸是重操作，超时要把网关的冷启动预算包住：MODEL_BOOT_TIMEOUT（本机配 300s）
// + WSL 唤醒与 systemctl 收发的余量。看板先断 = 网关收到 abort = 启动被取消，
// 所以这里**必须比网关大**，否则网关那边等到了、看板这边已经放弃（2026-11-15 实测）。
// 仍可用 BOARD_MODEL_TIMEOUT_MS 覆盖；单并发闸保证同时只有一个请求被钉住。
const ACTION_TIMEOUT_MS = Math.max(10_000, Number.parseInt(process.env.BOARD_MODEL_TIMEOUT_MS || '', 10) || 360_000);
// 装卸互斥：冷启动要 30~180s，放行并发等于让多个连接一起挂住，
// 且后到的请求携带的是"已经过期的期望状态"（前一个装卸还没定论）。
// 这里选快速失败而不是排队：调用方立刻拿到 409，知道自己没排上队。
let busy = null;
// 网关配置了 MODEL_GATEWAY_ADMIN_TOKEN 时，看板必须带上，否则 /admin/* 会 403
const ADMIN_TOKEN = String(process.env.MODEL_GATEWAY_ADMIN_TOKEN || '').trim();
// GET /admin/models 有副作用（并行探活），网关按「控制台专属头」放行（gateway.js 的
// ADMIN_GET_EFFECTS + consoleClient）。不带这个头即便本机调用也一律 403，
// 平台会把网关误判成"离线"，资源层整片消失——所以它是必需头，不是可选头。
const CONSOLE_HEADER = { 'x-admin-console': 'model-gateway-console' };

function adminHeaders(extra = {}) {
  return { ...CONSOLE_HEADER, ...extra, ...(ADMIN_TOKEN ? { 'x-admin-token': ADMIN_TOKEN } : {}) };
}

let cache = { at: 0, value: null, pending: null };
let baseCache = { at: 0, value: null };
// 加载/卸载会 invalidate；必须用代次拦住"请求飞在路上"的旧结果，否则旧快照会写回缓存
let generation = 0;

/**
 * 网关地址必须从 `registry.services()` 取：`find()` 返回的是原始定义，
 * 里面的 port 还是 {file,key,fallback} 对象，拼进 URL 会变成 [object Object]。
 */
function baseUrl() {
  if (Date.now() - baseCache.at < 5000) return baseCache.value;
  let value = null;
  try {
    const { list } = registry.services();
    const gateway = list.find((service) => service.id === 'ModelGateWay');
    if (gateway && gateway.port) value = `http://${gateway.host || '127.0.0.1'}:${gateway.port}`;
  } catch {
    value = null;
  }
  baseCache = { at: Date.now(), value };
  return value;
}

function normalize(payload) {
  const models = (payload.models || []).map((item) => ({
    id: item.id,
    kind: item.kind,
    label: item.label,
    enabled: Boolean(item.enabled),
    running: Boolean(item.running),
    vramMiB: item.vram_mib,
    vramSource: item.vram_source,
    coldStartS: item.cold_start_s,
    device: item.device || null,
    exclusiveGroup: item.exclusive_group || null,
    endpoint: item.endpoint || null,
    // 怎么被拉起来的：gateway-worker（网关拉子进程）/ wsl-systemd（WSL 单元）…
    // 详情里"启动方式"就靠它，缺了只能看到一排同样写着"已加载"的卡
    runtime: item.runtime || null,
    // 运行态判定口径由网关裁决（managed / worker / probe / remote）：
    // "释放 WSL" 只认 probe（WSL 里常驻、网关不代启停的外部引擎），别误伤 Windows 侧 worker
    runKind: item.run_kind || null,
    notes: item.notes || '',
  }));
  return {
    ok: true,
    budgetMiB: payload.budget_mib,
    modeledUsedMiB: payload.modeled_used_mib,
    gpuUsedMiB: payload.gpu_used_mib,
    headroomMiB: payload.headroom_mib,
    llmBound: payload.llm_bound || null,
    running: payload.running || [],
    models,
    byId: Object.fromEntries(models.map((model) => [model.id, model])),
  };
}

async function sample(options = {}) {
  const force = Boolean(options.force);
  const now = Date.now();
  if (!force && cache.value && now - cache.at < TTL_MS) return cache.value;
  if (cache.pending) return cache.pending;

  const myGeneration = generation;
  cache.pending = (async () => {
    const base = baseUrl();
    if (!base) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(`${base}/admin/models?brief=1`, {
        signal: controller.signal,
        headers: adminHeaders({ accept: 'application/json' }),
      });
      if (!response.ok) return null;
      return normalize(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  })()
    .then((value) => {
      if (myGeneration === generation) cache = { at: Date.now(), value, pending: null };
      return value;
    })
    .catch(() => {
      if (myGeneration === generation) cache = { at: 0, value: null, pending: null };
      return null;
    });

  return cache.pending;
}

/** 当前装卸任务（没有则 null）：409 里带上"谁在占着、占了多久"，用户知道该等还是该查 */
function busyState() {
  if (!busy) return null;
  return { action: busy.action, model: busy.model, elapsedMs: Date.now() - busy.startedAt };
}

async function call(pathname, payload) {
  const base = baseUrl();
  if (!base) return { ok: false, status: 0, body: { error: '模型网关未运行，无法管理模型' } };
  if (busy) {
    const action = busy.action === 'unload' ? '卸载' : '加载';
    const seconds = Math.round((Date.now() - busy.startedAt) / 1000);
    return {
      ok: false,
      status: 409,
      busy: true,
      body: {
        error: `已有模型在${action}（${busy.model || '未知'}，已 ${seconds}s），等它结束再试`,
        busy: busyState(),
      },
    };
  }
  busy = {
    action: pathname === '/admin/models/unload' ? 'unload' : 'load',
    model: String((payload && payload.id) || ''),
    startedAt: Date.now(),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ACTION_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}${pathname}`, {
      method: 'POST',
      signal: controller.signal,
      headers: adminHeaders({ 'content-type': 'application/json; charset=utf-8' }),
      body: JSON.stringify(payload || {}),
    });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text || '{}');
    } catch {
      body = { error: text.slice(0, 400) };
    }
    invalidate(); // 状态已变，下一轮重新拉（并让在途旧请求作废）
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: { error: error.message } };
  } finally {
    clearTimeout(timer);
    busy = null; // 无论成败都放锁：卡死的装卸不该永远占着下一次机会
  }
}

const load = (id) => call('/admin/models/start', { id });
// 卸载走 /admin/models/unload：只放权重、保留引擎进程（external 引擎调它自己的 unload_path）。
// 早前打的是 /admin/models/stop，对"只探活"的引擎等于什么都没做，按钮点了不掉内存。
const unload = (id) => call('/admin/models/unload', { id });
function invalidate() {
  generation += 1;
  cache = { at: 0, value: null, pending: null };
}

module.exports = { sample, load, unload, invalidate, baseUrl, busyState };
