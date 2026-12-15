'use strict';

/* ===== 任务链契约（零依赖纯逻辑） =====
 * task_head 一条消息 = 一条线性链，to[0] 是游标，多条 head 天然并发；
 * 前驱处理成功后剥头再发剩余链，to.length === 1 即链尾。
 * 这里只管「ID / 构造 / 校验 / 判归属 / 剥头 / 展开 / 幂等键」，
 * 不碰 Kafka（append-only 流）也不碰 Redis（短命状态与计数）。
 *
 * 跨 Node / Go / Python 的工程：taskId 一律字符串。雪花 63 位在 JS 内部用 BigInt 算，
 * 对外 padStart(19) 成定长 —— 字典序 = 数值序 = 时间序，可排序，且不会丢精度。
 */

const EPOCH_MS = 1735689600000n; // 2025-01-01T00:00:00Z
const WORKER_BITS = 10n;         // 0..1023，直接取 data/services/*.json 的 order
const SEQ_BITS = 12n;            // 每 worker 每毫秒 4096 个
const SHIFT = WORKER_BITS + SEQ_BITS;
const MAX_WORKER = (1n << WORKER_BITS) - 1n;
const MAX_SEQ = (1n << SEQ_BITS) - 1n;
const ID_WIDTH = 19;             // 63 bit 上限 9.22e18，正好 19 位十进制

let workerId = 0n;
let lastMs = -1n;
let seq = 0n;

function setWorkerId(id) {
  const value = BigInt(id);
  if (value < 0n || value > MAX_WORKER) {
    throw new RangeError(`workerId 必须在 0..${MAX_WORKER}`);
  }
  workerId = value;
}

/** 单调逻辑时钟：回拨或同毫秒序列溢出时向前借 1ms，宁可时间戳微超前也不出重复 ID */
function snowflakeId(now = Date.now()) {
  const real = BigInt(now) - EPOCH_MS;
  if (real < 0n) throw new Error('系统时间早于雪花 epoch');
  let ms = real > lastMs ? real : lastMs;
  if (ms === lastMs) {
    seq += 1n;
    if (seq > MAX_SEQ) { ms += 1n; seq = 0n; }
  } else {
    seq = 0n;
  }
  lastMs = ms;
  const id = (ms << SHIFT) | (workerId << SEQ_BITS) | seq;
  return id.toString().padStart(ID_WIDTH, '0');
}

function normalizeTaskId(value) {
  const text = String(value == null ? '' : value).trim();
  if (!/^\d{1,19}$/.test(text)) throw new TypeError('taskId 必须是十进制雪花 ID 字符串');
  return text.padStart(ID_WIDTH, '0');
}

function assertChain(to) {
  if (!Array.isArray(to) || to.length === 0) throw new TypeError('to 必须是非空数组');
  for (const id of to) {
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('to 内必须是服务 id 字符串');
  }
  return [...to];
}

/** task_head：一条消息一条链，to[0] 是当前该消费的服务 */
function makeHead({ taskId, traceId, from, to, step = 0, time } = {}) {
  const tid = normalizeTaskId(taskId);
  if (typeof from !== 'string' || !from.trim()) throw new TypeError('from 必填');
  if (!Number.isInteger(step) || step < 0) throw new TypeError('step 必须是非负整数');
  return {
    taskId: tid,
    traceId: String(traceId || tid),
    from,
    to: assertChain(to),
    step,
    time: time || new Date().toISOString(),
  };
}

/** task_body：全任务一份、不可变载荷，不携带计数（计数在 Redis 的 task_state） */
function makeBody({ taskId, content } = {}) {
  return { taskId: normalizeTaskId(taskId), content };
}

/** [[a,b],[c]] → 两条并发 head；展开时按 sum(chain.length) 校验 remaining 初值 */
function expandChains(plan, { taskId, traceId, from } = {}) {
  if (!Array.isArray(plan) || plan.length === 0) throw new TypeError('plan 必须是非空二维数组');
  return plan.map((chain) => makeHead({ taskId, traceId, from, to: chain, step: 0 }));
}

function expectedNodes(plan) {
  if (!Array.isArray(plan)) return 0;
  return plan.reduce((sum, chain) => sum + (Array.isArray(chain) ? chain.length : 0), 0);
}

/** 所有服务都读全量 head，只有 to[0] 命中自己才处理；其余跳过并前进 offset */
function isFor(head, myId) {
  return Boolean(head && Array.isArray(head.to) && head.to[0] === myId);
}

/** 前驱成功后剥头再发；链尾返回 null，不再投新 head */
function nextHead(head, from) {
  const rest = head.to.slice(1);
  if (!rest.length) return null;
  return makeHead({
    taskId: head.taskId,
    traceId: head.traceId,
    from,
    to: rest,
    step: head.step + 1,
  });
}

/** at-least-once 投递下的消费侧幂等键：同一节点重投只算一次 */
function idempotencyKey(head) {
  return `${head.taskId}:${head.step}:${head.to[0]}`;
}

function encode(head) {
  return JSON.stringify(makeHead(head));
}

function decode(raw) {
  return makeHead(typeof raw === 'string' ? JSON.parse(raw) : raw);
}

module.exports = {
  setWorkerId, snowflakeId, normalizeTaskId,
  makeHead, makeBody, expandChains, expectedNodes,
  isFor, nextHead, idempotencyKey, encode, decode,
  ID_WIDTH,
};
