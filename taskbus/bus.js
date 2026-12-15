'use strict';

/* ===== 事件总线出入口（Redis Streams） =====
 *
 * 2026-11-13 从 Kafka 切过来：这条链只需要「解耦」，不需要按 offset 重放、分区并行、
 * compact 压缩，Kafka 全套（JVM + KRaft + 50 个分区的 __consumer_offsets + cleaner）
 * 都是为用不上的能力付账，而且在 Windows 上 cleaner 根本不可用。
 *
 * 语义对应（调用方无需感知）：
 *   topic          → stream key，沿用 task.head / task.body / task.events
 *   consumer group → Redis consumer group，一条消息每组各得一份
 *   commit offset  → XACK，处理成功才确认；失败留在 PEL 等认领
 *   fromBeginning  → 组初始位点 0（组的消费位置在 Redis 里持久，重启接着读）
 *
 * 保留这三个约定（与 Kafka 版一致，别改）：
 *   - 下游没起时消息先到，消费者首次上线必须能读到历史消息 → 组位点从 0 开始；
 *   - 处理成功才确认 → onMessage 抛错不 XACK，进程被杀不会把没做完的任务标记完成；
 *   - 每个服务一个独立 group → 同组竞争会把不属于自己的 head 吞掉。
 */

const { EventBus } = require('../src/eventbus');
const appinfo = require('../src/core/appinfo');

const STREAMS = Object.freeze({
  head: 'task.head',
  body: 'task.body',
  events: 'task.events',
});

// 保留旧名字：worker.js / observer.js / demo.js 都在 import TOPICS
const TOPICS = STREAMS;

/**
 * 建一个总线客户端。
 * 第一个参数是历史遗留（原 Kafka brokers 数组），现在只认 127.0.0.1:6380，
 * 传数组不会报错，但也不会被使用——地址由 src/core/appinfo 的 bus 段决定。
 */
function client() {
  return new EventBus({ host: appinfo.BUS_HOST, port: appinfo.BUS_PORT, maxlen: 100000 });
}

/**
 * 原 Kafka 版用来建 topic；stream 由 XADD / XGROUP MKSTREAM 惰性创建，
 * 这里只做一次连通性校验，把「Redis 没起」这种错误提前到启动阶段。
 */
async function ensureTopics(bus) {
  const online = await bus.ping();
  if (!online) throw new Error(`事件总线（Redis ${bus.address}）未就绪：先在看板启动 Mq 节点`);
  return { streams: Object.values(STREAMS) };
}

/** 生产者：把 kafkajs 的 {topic, messages:[{key, value}]} 换成逐条 XADD */
async function makeProducer(bus) {
  return {
    async send({ topic, messages = [] }) {
      for (const message of messages) {
        await bus.publish(topic, message.key, message.value);
      }
      return { ok: true, count: messages.length };
    },
    async disconnect() {
      // 连接由 client 持有，生产者不单独断开
    },
  };
}

/** 消费者：每个服务一个 group，处理成功才 XACK */
async function makeConsumer(bus, groupId, onMessage) {
  const handle = await bus.consume({
    stream: STREAMS.head,
    group: groupId,
    consumer: groupId,
    onMessage,
    onError: (error) => console.error(`[${groupId}] ${error.message}`),
  });
  return {
    async disconnect() {
      await handle.stop();
    },
  };
}

module.exports = { TOPICS, STREAMS, client, ensureTopics, makeProducer, makeConsumer };
