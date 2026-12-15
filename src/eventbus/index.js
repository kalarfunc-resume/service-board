'use strict';

/**
 * 事件总线（Redis Streams 实现）
 *
 * 定位：只要「解耦」——发布方不等消费方、下游没起时消息留着、消费方各自独立消费。
 * 不提供 Kafka 那套东西（分区并行、跨机扩展、按 offset 重放、compact 压缩），
 * 也因此没有 JVM、没有 KRaft、没有 `__consumer_offsets`、没有 cleaner。
 *
 * 与 Kafka 语义的对应关系（迁移时按这张表看）：
 *   topic            → stream key（同名沿用 task.head / task.body / task.events）
 *   consumer group   → Redis consumer group（XGROUP，一条消息每组各得一份）
 *   commit offset    → XACK（处理成功后才确认，未确认留在 PEL）
 *   rebalance 接管   → XPENDING + XCLAIM（认领空闲超时的未确认消息）
 *   retention        → XADD 的 MAXLEN（写入端裁剪，不需要后台清理线程）
 *
 * 三条底线（也是本模块存在的理由）：
 *   1. onMessage 成功才 XACK，抛错就不确认，消息留在 PEL 等认领——不静默丢事件；
 *   2. 消费组用 MKSTREAM 幂等创建，先起消费方、后发消息也不会丢；
 *   3. 每条发布都带 MAXLEN，长度有界，不依赖运维定时脚本。
 */

const { RespConnection } = require('./resp');
const appinfo = require('../core/appinfo');

const DEFAULT_HOST = appinfo.BUS_HOST;
const DEFAULT_PORT = appinfo.BUS_PORT;
const DEFAULT_MAXLEN = 100000;
const DEFAULT_COUNT = 20;
const DEFAULT_BLOCK_MS = 800;
const DEFAULT_CLAIM_IDLE_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** XREADGROUP / XCLAIM 的条目结构统一拍平成 [{ id, key, value, fields }] */
function flattenEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map(([id, fields]) => {
    const pairs = Array.isArray(fields) ? fields : [];
    const map = {};
    for (let i = 0; i + 1 < pairs.length; i += 2) map[pairs[i]] = pairs[i + 1];
    return {
      id,
      key: map.k === undefined ? null : map.k,
      value: map.v === undefined ? null : map.v,
      fields: map,
    };
  });
}

class EventBus {
  constructor(options = {}) {
    this.host = options.host || DEFAULT_HOST;
    this.port = Number(options.port) || DEFAULT_PORT;
    this.maxlen = Number(options.maxlen) || DEFAULT_MAXLEN;
    this.link = new RespConnection({ host: this.host, port: this.port, label: 'eventbus' });
    // 消费循环的句柄：close() 时一并停下，避免进程退出前挂着一堆 BLOCK
    this.loops = new Set();
  }

  get address() {
    return `${this.host}:${this.port}`;
  }

  async ping() {
    try {
      return (await this.link.command(['PING'], 2000)) === 'PONG';
    } catch {
      return false;
    }
  }

  /**
   * 发布一条事件。
   * @returns {Promise<string>} stream 内的消息 ID（毫秒-序号）
   */
  async publish(stream, key, payload, { maxlen = this.maxlen } = {}) {
    const args = ['XADD', stream, 'MAXLEN', '~', String(Math.max(1, Number(maxlen) || this.maxlen)),
      '*', 'k', String(key === undefined || key === null ? '' : key), 'v', String(payload)];
    return this.link.command(args, 5000);
  }

  /**
   * 幂等建组：组已存在时 Redis 回 BUSYGROUP，视作成功。
   * MKSTREAM 让 stream 不存在时也一并创建——先起消费者、后发消息的场景靠它。
   */
  async ensureGroup(stream, group) {
    try {
      await this.link.command(['XGROUP', 'CREATE', stream, group, '0', 'MKSTREAM'], 5000);
      return { created: true };
    } catch (error) {
      if (/BUSYGROUP/i.test(error.message)) return { created: false };
      throw error;
    }
  }

  /** 一个消费组的待确认（PEL）摘要：条数、最老/最新 ID、各消费者持有量 */
  async pending(stream, group) {
    const summary = await this.link.command(
      ['XPENDING', stream, group, '-', '+', '1000'], 5000,
    );
    const rows = Array.isArray(summary) ? summary : [];
    const detail = rows.map(([id, consumer, idle, deliveries]) => ({
      id, consumer, idleMs: Number(idle), deliveries: Number(deliveries),
    }));
    const byConsumer = new Map();
    for (const row of detail) {
      byConsumer.set(row.consumer, (byConsumer.get(row.consumer) || 0) + 1);
    }
    return {
      count: detail.length,
      oldestIdleMs: detail.length ? Math.max(...detail.map((row) => row.idleMs)) : 0,
      byConsumer: Object.fromEntries(byConsumer),
      detail,
    };
  }

  /** 卡片/排障用的一览：长度 + 组 + PEL */
  async stats(stream, group) {
    const [length, groups] = await Promise.all([
      this.link.command(['XLEN', stream], 5000).catch(() => 0),
      this.link.command(['XINFO', 'GROUPS', stream], 5000).catch(() => []),
    ]);
    const groupRows = (Array.isArray(groups) ? groups : []).map((row) => {
      const map = {};
      for (let i = 0; i + 1 < row.length; i += 2) map[row[i]] = row[i + 1];
      return {
        name: map.name,
        consumers: Number(map.consumers || 0),
        pending: Number(map.pending || 0),
        lastDeliveredId: map['last-delivered-id'] || null,
      };
    });
    return { stream, length: Number(length) || 0, groups: groupRows, group };
  }

  /**
   * 订阅一个 stream：处理成功才 XACK。
   *
   * 失败语义与 Kafka 版 bus.js 一致——不确认、留在 PEL，等空闲超时后被本组
   * 任一消费者认领重试。这里不做无限重试，重试次数由 business 侧幂等锁兜住。
   *
   * @returns {Promise<{ stop: () => Promise<void>, group: string, stream: string, consumer: string }>}
   */
  async consume(options) {
    const {
      stream,
      group,
      consumer = `${group}-${process.pid}`,
      onMessage,
      count = DEFAULT_COUNT,
      blockMs = DEFAULT_BLOCK_MS,
      claimIdleMs = DEFAULT_CLAIM_IDLE_MS,
      claimEveryMs = 5000,
      onError = (error) => console.error(`[eventbus] ${stream}/${group}：${error.message}`),
    } = options || {};

    if (!stream || !group) throw new Error('consume 需要 stream 与 group');
    if (typeof onMessage !== 'function') throw new Error('consume 需要 onMessage 回调');

    await this.ensureGroup(stream, group);

    let stopped = false;
    let lastClaimAt = 0;

    const loop = (async () => {
      while (!stopped) {
        let entries = [];
        try {
          const reply = await this.link.command([
            'XREADGROUP', 'GROUP', group, consumer,
            'COUNT', String(count), 'BLOCK', String(blockMs),
            'STREAMS', stream, '>',
          ], blockMs + 2500);
          // 阻塞到期时 Redis 回 nil，不是错误
          if (Array.isArray(reply) && reply.length) {
            const [, streamEntries] = reply[0];
            entries = flattenEntries(streamEntries);
          }
        } catch (error) {
          if (stopped) break;
          // 超时/断连：等一下重试，别把消费循环打死
          onError(error);
          await sleep(500);
          continue;
        }

        for (const entry of entries) {
          try {
            await onMessage(entry.value, entry);
          } catch (error) {
            // 不 XACK：消息留在 PEL，claimIdleMs 之后被认领重试
            onError(error);
            continue;
          }
          try {
            await this.link.command(['XACK', stream, group, entry.id], 5000);
          } catch (error) {
            onError(error);
          }
        }

        // 周期性认领本组「已投递但长时间没确认」的消息（Redis 5.0 没有 XAUTOCLAIM）
        if (Date.now() - lastClaimAt >= claimEveryMs) {
          lastClaimAt = Date.now();
          try {
            const pending = await this.pending(stream, group);
            const stale = pending.detail.filter((row) => row.idleMs >= claimIdleMs);
            if (stale.length) {
              const reply = await this.link.command([
                'XCLAIM', stream, group, consumer, String(claimIdleMs),
                ...stale.map((row) => row.id),
              ], 5000);
              for (const entry of flattenEntries(reply)) {
                try {
                  await onMessage(entry.value, entry);
                  await this.link.command(['XACK', stream, group, entry.id], 5000);
                } catch (error) {
                  onError(error);
                }
              }
            }
          } catch (error) {
            if (!stopped) onError(error);
          }
        }
      }
    })();

    const handle = {
      stream,
      group,
      consumer,
      stop: async () => {
        stopped = true;
        await loop.catch(() => {});
        this.loops.delete(handle);
      },
    };
    this.loops.add(handle);
    return handle;
  }

  async close() {
    for (const handle of [...this.loops]) await handle.stop().catch(() => {});
    this.loops.clear();
    this.link.close();
  }
}

module.exports = { EventBus, DEFAULT_MAXLEN, flattenEntries };
