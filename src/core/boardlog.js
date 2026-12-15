'use strict';

/**
 * 平台自己的日志：把 console.* 同时落一份 **结构化 JSON** 到 logs/board.out.log / board.err.log，
 * 看板按字段解析，不靠正则猜。真实 console 输出原样保留（开发期在终端/窗口里看的还是人类可读文本）。
 *
 * 只在 server.js 最顶部 require 一次；必须在其它模块打日志之前接管 console。
 * 未捕获异常 / 未处理的 Promise 拒绝也转成 JSON 写进 board.err.log（进程崩了也有迹可循）。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = require('./root');
const LOG_DIR = path.join(ROOT, 'logs');
const OUT = path.join(LOG_DIR, 'board.out.log');
const ERR = path.join(LOG_DIR, 'board.err.log');

const safe = (v) => {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

function ensureDir() {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch {
    /* 目录建不出来就丢弃文件这份，不影响服务 */
  }
}

function write(file, level, args) {
  const rec = {
    time: new Date().toISOString(),
    level,
    msg: args.map(safe).join(' '),
  };
  try {
    ensureDir();
    fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
  } catch {
    /* 落盘失败不影响服务本身 */
  }
}

const orig = {
  log: console.log.bind(console),
  info: console.info ? console.info.bind(console) : console.log.bind(console),
  debug: console.debug ? console.debug.bind(console) : console.log.bind(console),
  warn: console.warn ? console.warn.bind(console) : console.error.bind(console),
  error: console.error.bind(console),
};

console.log = (...args) => { orig.log(...args); write(OUT, 'info', args); };
console.info = (...args) => { orig.info(...args); write(OUT, 'info', args); };
console.debug = (...args) => { orig.debug(...args); write(OUT, 'debug', args); };
console.warn = (...args) => { orig.warn(...args); write(ERR, 'warn', args); };
console.error = (...args) => { orig.error(...args); write(ERR, 'error', args); };

process.on('uncaughtException', (err) => {
  write(ERR, 'error', ['uncaughtException', err && err.stack ? err.stack : err]);
});
process.on('unhandledRejection', (reason) => {
  write(ERR, 'error', ['unhandledRejection', reason && reason.stack ? reason.stack : reason]);
});

module.exports = {};
