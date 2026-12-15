'use strict';

/* ===== 任务链执行器 =====
 * 顺序严格按「先 todo 再改数据」：
 *   判归属 → 消费侧幂等 → 业务处理 → 后继先落 outbox → send 确认 → 销 todo → 才 DECR。
 * 后继投递失败时不扣计数、释放幂等锁，由重放或补投重来，b 不会凭空少一个节点。
 */

const contract = require('../src/taskbus/contract');
const { TOPICS } = require('./bus');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 启动时补投未销的 outbox 记录（对应 DataGovernance 的「每分钟补投」） */
async function replayOutbox(redis, producer, log = console.log) {
  const keys = (await redis.keys('outbox:*')) || [];
  for (const key of keys) {
    const value = await redis.get(key);
    if (!value) continue;
    let head;
    try { head = contract.decode(value); } catch { continue; }
    try {
      await producer.send({
        topic: TOPICS.head,
        messages: [{ key: head.taskId, value: contract.encode(head) }],
      });
      await redis.del(key);
      log(`[outbox] 补投成功 ${key}`);
    } catch (error) {
      log(`[outbox] 补投失败，保留 ${key}：${error.message}`);
    }
  }
}

async function handleHead(raw, { myId, redis, producer, workMs = 120, log = console.log }) {
  let head;
  try { head = contract.decode(raw); } catch { return { skip: true, reason: 'bad-message' }; }
  if (!contract.isFor(head, myId)) return { skip: true, reason: 'not-for-me' };

  const stateKey = `task:${head.taskId}:remaining`;
  // 任务已回收（或属于上一次演示）的消息不再处理
  if ((await redis.get(stateKey)) === null) return { skip: true, reason: 'task-gone' };

  const idem = contract.idempotencyKey(head);
  if (!(await redis.setnx(`idem:${idem}`, '1'))) return { skip: true, reason: 'duplicate' };

  log(`[${myId}] 受理 task=${head.taskId} step=${head.step} to=[${head.to.join(',')}]`);
  await sleep(workMs);

  const next = contract.nextHead(head, myId);
  if (next) {
    const outboxKey = `outbox:${idem}`;
    await redis.set(outboxKey, contract.encode(next)); // 先落 todo
    try {
      await producer.send({
        topic: TOPICS.head,
        messages: [{ key: next.taskId, value: contract.encode(next) }],
      });
      await redis.del(outboxKey);                     // 确认发出才销 todo
      log(`[${myId}] 后继已投递 → [${next.to.join(',')}]`);
    } catch (error) {
      await redis.del(`idem:${idem}`);                // 释放幂等锁，允许重来
      log(`[${myId}] 后继投递失败，不扣计数：${error.message}`);
      throw error;
    }
  }

  const left = await redis.decr(stateKey);            // 唯一扣减点
  log(`[${myId}] 完成 step=${head.step} remaining=${left}`);
  return { ok: true, left, completed: left === 0, taskId: head.taskId };
}

module.exports = { handleHead, replayOutbox };
