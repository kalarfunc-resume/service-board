'use strict';

/**
 * 总线投递流水（`logs/bus.log`，NDJSON，4MB 轮转）。
 *
 * 为什么单独落在 eventbus 而不是写在 `routes/bus.js` 里：
 * 落盘是 Model 的职责，控制器只该做"解析入参 → 调领域 → 出响应"。
 * 原来这段在路由里（见 docs/architecture.md），控制器自己 `mkdirSync`/`renameSync`，
 * 等于把轮转与编码规则埋进了 HTTP 层，别的投递入口（脚本、将来的重放工具）想复用就得抄一遍。
 *
 * 语义与原来一致：**写失败不影响投递本身**（流水是旁路），所以整体 try/catch 吞掉。
 * 也不写 `logs/audit.log`：那是"有人在看板上点了按钮"的时间线，心跳类投递会把它冲成噪声。
 */

const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');

const BUS_LOG = path.join(ROOT, 'logs', 'bus.log');
const BUS_LOG_MAX_BYTES = 4 * 1024 * 1024;

function record(entry) {
  try {
    fs.mkdirSync(path.dirname(BUS_LOG), { recursive: true });
    let size = 0;
    try {
      size = fs.statSync(BUS_LOG).size;
    } catch {
      size = 0;
    }
    if (size >= BUS_LOG_MAX_BYTES) {
      fs.rmSync(`${BUS_LOG}.1`, { force: true });
      fs.renameSync(BUS_LOG, `${BUS_LOG}.1`);
    }
    const row = {
      time: new Date().toISOString(),
      source: 'bus',
      ...entry,
    };
    fs.appendFileSync(BUS_LOG, `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    /* 流水落盘失败不影响投递 */
  }
}

module.exports = { record, BUS_LOG, BUS_LOG_MAX_BYTES };
