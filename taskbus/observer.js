'use strict';

/* ===== ServiceBoard 观察哨（第三种架构：只登记，不阻止消费） =====
 * 独立 consumer group 订阅 task.head 读全量 head：记录观察流水，并**只按 to[0]**
 * 判断是否按需唤起。链后面的节点要等前驱剥头后再发消息，绝不提前拉起。
 *
 * 刻意不放看板主进程：根 package.json 只有 express+ejs，事件总线走 src/eventbus 的零依赖 RESP 实现。
 * 唤起走看板已有的 POST /api/control/:id/start —— 启动锁、requires 连带、
 * 就绪探测、already-running 短路都在主进程里，观察哨不重复实现一套。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const contract = require('../src/taskbus/contract');
const { TOPICS, client, ensureTopics, makeConsumer } = require('./bus');
const { HOST, PORT } = require('../src/core/appinfo');
const registry = require('../src/services/registry');

const ROOT = path.resolve(__dirname, '..');
const TASK_LOG = path.join(ROOT, 'logs', 'tasks.log');
const BOARD_URL = `http://${HOST}:${PORT}`;
const WAKE_TIMEOUT_MS = 12000;

async function appendRecord(record) {
  await fsp.mkdir(path.dirname(TASK_LOG), { recursive: true });
  await fsp.appendFile(TASK_LOG, `${JSON.stringify({
    ...record,
    time: new Date().toISOString(),
    level: 'info',
  })}\n`, 'utf8');
}

/** 白名单来自服务清单；同时要求有启动命令，否则看板的 start 接口会直接 400 */
function isWakeable(id) {
  try {
    const service = registry.services().list.find((item) => item.id === id);
    return Boolean(service && service.wakeable === true
      && service.control && service.control.start && service.control.start.script);
  } catch {
    return false;
  }
}

async function wake(id) {
  const response = await fetch(`${BOARD_URL}/api/control/${encodeURIComponent(id)}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return {
    ok: response.ok,
    status: response.status,
    result: body.result || body.message || body.error || '',
    // start 接口会带回 requires 连锁拉起的结果，追踪里要看得见「为什么起了三个」
    cascade: body.cascade || null,
  };
}

const woken = new Set();

/** 纯逻辑主体：deps 可注入，自测不需要 Kafka / 看板在线 */
async function observeHead(raw, deps = {}) {
  const {
    wakeableOf = isWakeable, wakeUp = wake, write = appendRecord, log = console.log,
  } = deps;

  let head;
  try { head = contract.decode(raw); } catch { return { skip: true, reason: 'bad-message' }; }

  const target = head.to[0]; // 唯一允许被唤起的位置
  await write({
    type: 'task.observed',
    msg: `任务已观察 → ${target}`,
    taskId: head.taskId, traceId: head.traceId, from: head.from,
    to: head.to, step: head.step, head: target,
  });

  const key = `${head.taskId}:${head.step}:${target}`;
  if (woken.has(key)) return { observed: true, target, wake: 'deduped' };
  if (!wakeableOf(target)) return { observed: true, target, wake: 'not-wakeable' };
  if (woken.size > 2000) woken.clear();
  woken.add(key);

  try {
    const result = await wakeUp(target);
    await write({
      type: 'task.wake', msg: `按需唤起 ${target}`,
      taskId: head.taskId, traceId: head.traceId, target,
      ok: result.ok, status: result.status, result: result.result, cascade: result.cascade,
    });
    log(`[observer] 唤起 ${target}：${result.ok ? 'ok' : 'failed'} ${result.result}`);
    return { observed: true, target, wake: result.ok ? 'ok' : 'failed' };
  } catch (error) {
    await write({
      type: 'task.wake', msg: `按需唤起 ${target} 失败`,
      taskId: head.taskId, target, ok: false, error: error.message,
    });
    log(`[observer] 唤起 ${target} 失败：${error.message}`);
    return { observed: true, target, wake: 'error' };
  }
}

async function main() {
  const kafka = client(['127.0.0.1:9092'], 'serviceboard-observer');
  await ensureTopics(kafka);
  // 独立 group：与 a/b/c 的 group 互不竞争，同一条 head 各方都能读到
  const consumer = await makeConsumer(kafka, 'serviceboard-observer', (raw) => observeHead(raw));
  console.log(`[observer] 已订阅 ${TOPICS.head}；看板 ${BOARD_URL}；流水 ${TASK_LOG}`);
  return consumer;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`FAIL ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  observeHead, main, isWakeable, wake, appendRecord, TASK_LOG, BOARD_URL,
};
