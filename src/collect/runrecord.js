'use strict';

/* ===== 运行记录（data/run/<id>.json）与进程存活判定 =====
 * 这两个能力原先住在 control/control.js，但它们是**读取侧的事实**：
 * 「这个 id 上次是谁起的、那个 pid 还活着吗」——观测层要它，控制层也要它（自己写、自己读回）。
 * 放在控制层会让 observe/state 为了读一条记录而反向依赖 control（架构审计 V4）。
 * 现在写入侧仍由 control 决定"写什么"，只是文件位置的唯一真源在这里。
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const ROOT = require('../core/root');

// 运行时状态与数据契约同在 data/ 下（与 catalog.js 的 DATA_DIR 同源）：
// 一服务一个 <id>.json，只记 pid/port/startedAt/logSources，是生成物、不入库（.gitignore 精确忽略）。
// 旧版放在仓库顶层 run/，已合入这里；别再改回顶层，否则又会出现两套状态目录。
const RUN_DIR = path.join(ROOT, 'data', 'run');
// 刚被看板停掉的记录：端口表有 3s 缓存，停机后一轮采集仍会看到同一个 PID，
// 那不是"健康检查失败"，只是旧快照。只抑制这个 PID，别的占用照常告警。
const STOPPED_DIR = path.join(RUN_DIR, 'stopped');
const STOP_WINDOW_MS = 60 * 1000;

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function pidFile(id) {
  return path.join(RUN_DIR, `${id}.json`);
}

async function readRecord(id) {
  try {
    return JSON.parse(await fsp.readFile(pidFile(id), 'utf8'));
  } catch {
    return null;
  }
}

async function writeRecord(id, data) {
  await fsp.mkdir(RUN_DIR, { recursive: true });
  await fsp.writeFile(pidFile(id), JSON.stringify(data, null, 2), 'utf8');
}

async function clearRecord(id) {
  await fsp.rm(pidFile(id), { force: true }).catch(() => {});
}

function stoppedFile(id) {
  return path.join(STOPPED_DIR, `${id}.json`);
}

async function markStopped(id, pid) {
  try {
    await fsp.mkdir(STOPPED_DIR, { recursive: true });
    await fsp.writeFile(stoppedFile(id), JSON.stringify({ pid: pid || null, at: Date.now() }), 'utf8');
  } catch {
    // 标记失败只影响告警抑制，不影响停机
  }
}

/** 同步读：observe/state 的告警收集是纯同步函数，不能在这里 await */
function lastStop(id) {
  try {
    return JSON.parse(fs.readFileSync(stoppedFile(id), 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  RUN_DIR, pidFile, processAlive, readRecord, writeRecord, clearRecord,
  markStopped, lastStop, STOP_WINDOW_MS,
};
