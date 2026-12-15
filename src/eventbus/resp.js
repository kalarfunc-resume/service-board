'use strict';

/**
 * 极简 RESP 客户端（长连接 + 串行命令队列），只为事件总线服务。
 *
 * 与 taskbus/redis.js 那份「一条命令一个连接」不同：这里要跑 XREADGROUP BLOCK，
 * 一次阻塞最长 800ms，每轮新建连接会把 TIME_WAIT 堆起来。所以保持一条连接，
 * 命令按队列串行写出——RESP 没有请求 ID，并发写会让回复错位，串行是唯一安全的形态。
 *
 * 超时一律销毁连接：BLOCK 到期与「真的没回」在客户端无法区分，留在原地等
 * 下一条回复会把后续命令全部对错号，宁可重连。
 */

const net = require('node:net');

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

class RespConnection {
  constructor({ host = '127.0.0.1', port = 6380, label = 'eventbus' } = {}) {
    this.host = host;
    this.port = port;
    this.label = label;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.queue = [];
    this.ready = false;
    this.connectError = null;
  }

  _settle(item, error, value) {
    if (item.settled) return;
    item.settled = true;
    if (item.timer) clearTimeout(item.timer);
    if (error) item.reject(error);
    else item.resolve(value);
  }

  /** 连接断开：所有在途命令一律拒绝，避免调用方永远 await 住 */
  _fail(error) {
    this.ready = false;
    this.connectError = error;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    const pending = this.queue;
    this.queue = [];
    this.buffer = Buffer.alloc(0);
    for (const item of pending) this._settle(item, error);
  }

  _ensure() {
    if (this.socket && this.ready) return;
    if (this.socket) return;
    this.buffer = Buffer.alloc(0);
    const socket = net.connect({ host: this.host, port: this.port });
    this.socket = socket;
    socket.on('connect', () => {
      this.ready = true;
      this.connectError = null;
      this._flush();
    });
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => this._fail(error));
    socket.on('close', () => {
      if (this.socket === socket) this._fail(new Error(`${this.label}：连接已关闭`));
    });
  }

  _flush() {
    if (!this.ready || !this.socket) return;
    // 只写队首那条：串行语义，回复按发送顺序回来
    const head = this.queue[0];
    if (!head || head.written) return;
    head.written = true;
    this.socket.write(encode(head.args));
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const head = this.queue[0];
      if (!head) {
        // 没有在途命令却收到数据：协议已错位，重建连接
        this._fail(new Error(`${this.label}：收到无主回复`));
        return;
      }
      let reply;
      try {
        reply = readReply(this.buffer, 0);
      } catch (error) {
        this._fail(error);
        return;
      }
      if (!reply) return;
      this.buffer = this.buffer.subarray(reply.pos);
      this.queue.shift();
      this._settle(head, reply.value instanceof Error ? reply.value : null, reply.value);
      // 可能一次 data 里攒了多条完整回复：继续解队首
      if (!this.queue.length) return;
      if (!this.queue[0].written) this._flush();
    }
  }

  command(args, timeoutMs = 5000) {
    this._ensure();
    return new Promise((resolve, reject) => {
      const item = { args, resolve, reject, settled: false, written: false, timer: null };
      item.timer = setTimeout(() => {
        const index = this.queue.indexOf(item);
        if (index >= 0) this.queue.splice(index, 1);
        this._settle(item, new Error(`${this.label}：命令超时（${args[0]}）`));
        // 超时后连接状态不可信，直接丢弃重建
        this._fail(new Error(`${this.label}：命令超时（${args[0]}）`));
      }, timeoutMs);
      this.queue.push(item);
      if (this.ready) this._flush();
    });
  }

  close() {
    this._fail(new Error(`${this.label}：客户端已关闭`));
  }
}

module.exports = { RespConnection, encode, readReply };
