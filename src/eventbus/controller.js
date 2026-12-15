'use strict';

/**
 * 事件总线投递口：跨语言、零客户端。
 *
 * 为什么做成 HTTP 而不是让每个项目直连 6380：
 *   34 个项目里 26 个 Node、4 个 Python、2 个 Go，逐个塞一份 RESP 客户端就是三十多份副本，
 *   改一处漂移一次。这里收成唯一入口，任何项目一行 fetch / urllib / net/http 就能投递，
 *   也不用知道 Redis 地址、Streams 命令、MAXLEN 怎么设。
 *
 * 契约（POST /api/bus/events）：
 *   { "stream": "notify.events", "key": "biz-123", "payload": { ... } }
 *   → 202 { ok: true, stream, id }        id 是 stream 内的消息 ID
 *   → 400 字段不合法（stream 名、payload 缺失/超长）
 *   → 503 事件总线（Redis 6380）不可达，事件没有入队
 *
 * 两条边界：
 *   - stream 名必须字母开头、只含字母数字 . _ -，且不能以 __ 开头（那是 Redis 内部名）；
 *     这条规约同时挡住「拼错 stream 名造出一堆垃圾流」和「写到 __consumer_offsets 这类内部键」。
 *   - payload 序列化后 ≤ 192 KB。总线是解耦通道不是文件柜，大块内容请落库后只投引用。
 *
 * 刻意不做的事：去重、重试。去重是业务语义（各家用 biz_key），重试由调用方决定要不要做。
 *
 * 鉴权与留痕（2026-11 加固）：
 *   - 默认仍免鉴权（同机项目零配置即可投递）；设了 `BOARD_BUS_TOKEN` 后必须带
 *     `x-board-token: <token>`（或 `Authorization: Bearer <token>`），否则 401。
 *   - 每次投递（含被拒）都落 `logs/bus.log`（NDJSON，4MB 轮转）。**不写 logs/audit.log**：
 *     那是"有人在看板上点了按钮"的时间线，心跳类投递会把它冲成噪声；
 *     总线自己的流水单独一册，事后要查"谁往哪个 stream 注入了什么"看这里。
 */
const crypto = require('node:crypto');
const express = require('express');
const wrap = require('../core/wrap');
const { EventBus } = require('../eventbus');
const appinfo = require('../core/appinfo');
// 投递流水落盘归事件总线领域（控制器不碰 fs，见 docs/architecture.md）
const busLog = require('../eventbus/log');

const MAX_PAYLOAD_BYTES = 192 * 1024;
const STREAM_RE = /^[A-Za-z][A-Za-z0-9._-]{1,63}$/;
// 空 = 不校验。设了就必须匹配，避免"写错一个字就以为开了鉴权"
const BUS_TOKEN = String(process.env.BOARD_BUS_TOKEN || '').trim();

let bus = null;

function tokenOk(req) {
  if (!BUS_TOKEN) return true;
  const header = String(req.headers['x-board-token'] || '').trim();
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const given = header || bearer;
  if (!given || given.length !== BUS_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(BUS_TOKEN));
  } catch {
    return false;
  }
}

/** 懒建一条共享连接：投递口不是热路径，没必要在平台启动时就占住 Redis */
function getBus() {
  if (!bus) {
    bus = new EventBus({ host: appinfo.BUS_HOST, port: appinfo.BUS_PORT, maxlen: 100000 });
  }
  return bus;
}

const router = express.Router();

router.post('/api/bus/events', wrap(async (req, res) => {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || '';
  if (!tokenOk(req)) {
    busLog.record({ level: 'warn', ok: false, status: 401, ip, msg: '投递被拒：token 不匹配' });
    return res.status(401).json({ ok: false, code: 'unauthorized', error: 'x-board-token 不匹配' });
  }

  const body = req.body || {};
  const stream = String(body.stream || '').trim();

  if (!stream) {
    return res.status(400).json({ ok: false, code: 'field-stream', error: 'stream 不能为空' });
  }
  if (!STREAM_RE.test(stream) || stream.startsWith('__')) {
    return res.status(400).json({
      ok: false,
      code: 'field-stream',
      error: 'stream 名不合法：字母开头，只含字母数字 . _ -，且不能以 __ 开头',
    });
  }

  // payload 与 event 等价，方便不同项目按自己的叫法写
  const payload = body.payload === undefined ? body.event : body.payload;
  if (payload === undefined || payload === null) {
    return res.status(400).json({ ok: false, code: 'field-payload', error: 'payload 不能为空' });
  }

  let text;
  try {
    text = JSON.stringify(payload);
  } catch (error) {
    return res.status(400).json({ ok: false, code: 'field-payload', error: `payload 无法序列化：${error.message}` });
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES) {
    return res.status(413).json({
      ok: false,
      code: 'payload-too-large',
      error: `payload 超过 ${MAX_PAYLOAD_BYTES / 1024} KB：大块内容请落库，只投引用`,
    });
  }

  const key = body.key === undefined || body.key === null ? '' : String(body.key);
  const bytes = Buffer.byteLength(text, 'utf8');

  try {
    const id = await getBus().publish(stream, key, text);
    busLog.record({ level: 'info', ok: true, status: 202, ip, stream, key, id, bytes });
    return res.status(202).json({ ok: true, stream, id });
  } catch (error) {
    busLog.record({ level: 'error', ok: false, status: 503, ip, stream, key, bytes, error: error.message });
    return res.status(503).json({
      ok: false,
      code: 'bus-down',
      error: `事件总线不可达，事件没有入队：${error.message}`,
    });
  }
}));

/**
 * 排障用：看某个 stream 的长度与消费组进度。
 * 投递方最常问的两个问题「我发进去了吗」「有人消费吗」在这一个响应里都能答。
 */
router.get('/api/bus/stats', wrap(async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ ok: false, code: 'unauthorized', error: 'x-board-token 不匹配' });
  const stream = String(req.query.stream || '').trim();
  if (!stream) {
    return res.status(400).json({ ok: false, code: 'field-stream', error: 'stream 不能为空' });
  }
  try {
    const stats = await getBus().stats(stream);
    return res.json({ ok: true, ...stats });
  } catch (error) {
    return res.status(503).json({ ok: false, code: 'bus-down', error: error.message });
  }
}));

module.exports = router;
