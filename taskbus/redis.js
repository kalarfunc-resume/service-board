'use strict';

/* ===== 极简 RESP 客户端（零依赖） =====
 * 与 src/collect/probe.js 的 pingRedis 同一套思路：手写 RESP，不引 ioredis。
 * 只实现本骨架用到的命令；每次一条命令一个连接，演示量级足够。
 */

const net = require('node:net');
const appinfo = require('../src/core/appinfo');

function encode(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const value = Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${value.length}\r\n`), value, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

/** 解析一条 RESP 回复；数据不足返回 null，由调用方等下一个 data 事件 */
function readReply(buf, offset = 0) {
  const eol = buf.indexOf('\r\n', offset);
  if (eol < 0) return null;
  const line = buf.toString('utf8', offset, eol);
  const type = line[0];
  const body = line.slice(1);
  const pos = eol + 2;
  if (type === '+') return { value: body, pos };
  if (type === '-') return { value: new Error(body), pos };
  if (type === ':') return { value: Number(body), pos };
  if (type === '$') {
    const length = Number(body);
    if (length < 0) return { value: null, pos };
    if (buf.length < pos + length + 2) return null;
    return { value: buf.toString('utf8', pos, pos + length), pos: pos + length + 2 };
  }
  if (type === '*') {
    const count = Number(body);
    if (count < 0) return { value: null, pos };
    const items = [];
    let cursor = pos;
    for (let i = 0; i < count; i += 1) {
      const item = readReply(buf, cursor);
      if (!item) return null;
      items.push(item.value);
      cursor = item.pos;
    }
    return { value: items, pos: cursor };
  }
  throw new Error(`未知 RESP 类型：${type}`);
}

function command(host, port, args, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => socket.write(encode(args)));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const reply = readReply(buffer, 0);
      if (reply) finish(reply.value instanceof Error ? reply.value : null, reply.value);
    });
    socket.once('timeout', () => finish(new Error('Redis 响应超时')));
    socket.once('error', (error) => finish(error));
  });
}

class Redis {
  constructor({ host = appinfo.BUS_HOST, port = appinfo.BUS_PORT } = {}) {
    this.host = host;
    this.port = port;
  }

  cmd(...args) {
    return command(this.host, this.port, args);
  }

  async ping() {
    try { return (await this.cmd('PING')) === 'PONG'; } catch { return false; }
  }

  /** SETNX 语义：拿到锁返回 true（用于消费侧幂等） */
  async setnx(key, value) {
    return (await this.cmd('SET', key, value, 'NX')) === 'OK';
  }

  set(key, value) { return this.cmd('SET', key, value); }
  get(key) { return this.cmd('GET', key); }
  decr(key) { return this.cmd('DECR', key); }
  del(key) { return this.cmd('DEL', key); }
  keys(pattern) { return this.cmd('KEYS', pattern); }
}

module.exports = { Redis, encode, readReply };
