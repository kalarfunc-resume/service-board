'use strict';

/* 一键演示 a→b ∥ c：先投递再挂消费者，验证「下游没起时消息留在总线」。
 * 运行：在 taskbus/ 下 npm install，然后 node demo.js
 * 前置：事件总线（Redis 6380）在线。
 */

const net = require('node:net');
const appinfo = require('../src/core/appinfo');
const contract = require('../src/taskbus/contract');
const eventLog = require('../src/logs/events');
const { Redis } = require('./redis');
const { TOPICS, client, ensureTopics, makeProducer, makeConsumer } = require('./bus');
const { handleHead, replayOutbox } = require('./worker');

const SERVICES = ['a', 'b', 'c'];
const PLAN = [['a', 'b'], ['c']]; // 两条并发链：a→b 与 c
const TIMEOUT_MS = 40000;

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(1200);
    const finish = (ok) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function main() {
  if (!(await portOpen(appinfo.BUS_PORT))) throw new Error(`Redis ${appinfo.BUS_PORT} 未就绪：先在看板启动 Mq 节点`);

  const redis = new Redis();
  if (!(await redis.ping())) throw new Error(`${appinfo.BUS_PORT} 上不是 Redis（RESP PING 未回 PONG）`);

  const kafka = client();
  await ensureTopics(kafka);
  const producer = await makeProducer(kafka);
  await replayOutbox(redis, producer);
  // 固定 groupId 重跑会读历史 head；清掉上次演示的任务状态，旧消息靠 stateKey 缺失被跳过
  for (const pattern of ['task:*:remaining', 'idem:*']) {
    for (const key of (await redis.keys(pattern)) || []) await redis.del(key);
  }

  contract.setWorkerId(18); // 取服务清单里 Wiki 的 order 当 workerId
  const taskId = contract.snowflakeId();
  const heads = contract.expandChains(PLAN, { taskId, traceId: taskId, from: 'me' });
  const expected = contract.expectedNodes(PLAN);
  const stateKey = `task:${taskId}:remaining`;
  await redis.set(stateKey, String(expected));

  await producer.send({
    topic: TOPICS.body,
    messages: [{ key: taskId, value: JSON.stringify(contract.makeBody({ taskId, content: 'a→b ∥ c 演示载荷' })) }],
  });
  await producer.send({
    topic: TOPICS.head,
    messages: heads.map((head) => ({ key: taskId, value: contract.encode(head) })),
  });

  await eventLog.append({
    type: 'task.created', msg: `发起任务 ${JSON.stringify(PLAN)}`,
    taskId, traceId: taskId, from: 'me', plan: PLAN, expected,
  });
  console.log(`\n已投递 taskId=${taskId} plan=${JSON.stringify(PLAN)} expected=${expected}`);
  console.log('故意先不挂消费者（模拟下游未启动），1.5s 后再起三个独立 group…\n');
  await new Promise((resolve) => setTimeout(resolve, 1500));

  let completed = false;
  const consumers = [];
  for (const id of SERVICES) {
    // 固定 groupId：首次上线 fromBeginning 读历史；重跑从已提交 offset 继续，不重复处理
    consumers.push(await makeConsumer(kafka, `taskbus-demo-${id}`, async (raw) => {
      const result = await handleHead(raw, { myId: id, redis, producer });
      if (result && result.completed) {
        await producer.send({
          topic: TOPICS.events,
          messages: [{
            key: taskId,
            value: JSON.stringify({ type: 'task.completed', taskId, traceId: taskId, time: new Date().toISOString() }),
          }],
        });
        await eventLog.append({
          type: 'task.completed', msg: `任务完成 expected=${expected}`,
          taskId, traceId: taskId, from: id, remaining: 0,
        });
        console.log('\n>>> task.completed 已写入 task.events（事件流只显示这一条结果）');
        completed = true;
      }
    }));
  }

  const deadline = Date.now() + TIMEOUT_MS;
  while (!completed && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const left = await redis.get(stateKey);
    if (left !== null && Number(left) <= 0) completed = true;
  }

  const left = await redis.get(stateKey);
  console.log(`\n结果：remaining=${left}${completed ? '（归零 → 回收）' : '（超时未完成）'}`);
  if (completed) await redis.del(stateKey);
  else {
    await eventLog.append({
      type: 'task.failed', msg: `任务超时未完成 remaining=${left}`,
      taskId, level: 'error', remaining: Number(left),
    });
  }

  for (const consumer of consumers) await consumer.disconnect().catch(() => {});
  await producer.disconnect().catch(() => {});
  if (!completed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
