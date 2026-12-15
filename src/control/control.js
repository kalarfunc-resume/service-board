'use strict';

/**
 * 服务启停：启动走各工程自己的启动脚本（detached，平台退出后服务继续跑），
 * 停止按"端口占用 → 进程树"方式结束，避免依赖启动脚本的包装层。
 */
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

const processes = require('../collect/processes');
const { probe } = require('../collect/probe');
const logs = require('../logs/logs');
// OS 守护握手：stop 写暂停标记，start/restart 清除，避免守护把人工停止的服务又拉起来
const daemonguard = require('./daemonguard');

const ROOT = require('../core/root');
// 运行记录（data/run/<id>.json）与进程存活判定：读取侧属采集事实，写入侧由本模块调用
const runrecord = require('../collect/runrecord');
// 启停路径到处在调 writeRecord / clearRecord，之前只 require 了模块本身没解构出函数，
// 一点启动/停止就 ReferenceError（2026-11-16 修）
const { writeRecord, clearRecord } = runrecord;
// 运行时状态与数据契约同在 data/ 下（与 catalog.js 的 DATA_DIR 同源）：
// 一服务一个 <id>.json，只记 pid/port/startedAt/logSources，是生成物、不入库（.gitignore 精确忽略）。
// 旧版放在仓库顶层 run/，已合入这里；别再改回顶层，否则又会出现两套状态目录。

// 平台**自己的**日志目录：只允许放本服务的产物（actions.log、board.*.log）。
// 被监控服务的日志留在各工程自己的 logs/ 下，这里只有在 data/services/<id>.json 登记路径、
// 查看时读尾巴聚合，不落盘、不复刻。spawn 也不重定向子进程的 stdout/stderr。
const LOG_DIR = path.join(ROOT, 'logs');
const ACTION_LOG = path.join(LOG_DIR, 'actions.log');

const locks = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 就绪探测超时：网关 /health 会向下游 worker 探活，本机未监听端口的 connect
// 被加速器/VPN 过滤驱动拖慢时可达 2s 以上，2s 阈值会把已就绪的服务判成失败。
const READY_PROBE_TIMEOUT = 5000;

/** 同一服务的启停串行执行，避免连点造成两个进程。 */
function withLock(id, task) {
  const previous = locks.get(id) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  locks.set(id, current);
  return current.finally(() => {
    if (locks.get(id) === current) locks.delete(id);
  });
}

async function logAction(entry) {
  try {
    await fsp.mkdir(LOG_DIR, { recursive: true });
    // 纯 JSON 行：time/level/msg 都是字段，看板按字段解析，不靠正则猜（不再前置裸时间戳）
    const rec = { time: new Date().toISOString(), level: 'info', msg: entry.action || 'action', ...entry };
    await fsp.appendFile(ACTION_LOG, `${JSON.stringify(rec)}\n`, 'utf8');
  } catch {
    /* 记录失败不影响操作 */
  }
}

/**
 * 启动/重启失败时给页面看的尾巴。
 *
 * 平台不接管子进程的 stdout/stderr（接管就得落盘，等于把别人家的日志搬进平台 logs/），
 * 只按 `data/services/<id>.json` 里该服务登记的 `logs` 源现读尾巴 —— 聚合发生在"看"的时候。
 */
async function failureTail(service, linesPerSource = 12) {
  const sources = (service.logs || []).slice(0, 2);
  if (!sources.length) return ['该服务没有登记日志源，取不到启动输出。'];

  const chunks = [];
  for (const source of sources) {
    const result = await logs.tail(source.path, linesPerSource);
    chunks.push(`— ${source.label || source.path}${result.exists ? '' : '（文件不存在）'} —`);
    if (result.lines.length) chunks.push(...result.lines.slice(-linesPerSource));
  }
  return chunks;
}

/** 端口是否有进程在监听（比 PowerShell 快，用于轮询）。 */
function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(800);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitPortFree(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await portOpen(port))) return true;
    await sleep(400);
  }
  return false;
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    if (process.platform === 'win32') {
      // venv / uvicorn 的子进程都要带走，必须 /T
      execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* 已退出 */
      }
    }
    resolve();
  });
}

function startSpec(service) {
  return (service.control && service.control.start) || null;
}

async function doStart(service, specOverride = null, action = 'start') {
  const spec = specOverride || startSpec(service);
  if (!spec || !spec.script) throw new Error('该服务没有配置启动命令');
  if (!fs.existsSync(spec.script)) throw new Error(`启动脚本不存在：${spec.script}`);

  // 人工启动（含 restart 的启动段）：把服务交回守护，清掉可能的暂停标记
  daemonguard.resume(service.id);

  // 只要这一个端口：netstat(23ms) + 单 PID 查询(64ms)，比拉全量表(255ms)快一倍多
  const occupied = await processes.portOwner(service.port);
  // 重启时端口本来就该被旧进程占着（restart 脚本要自己把旧的换掉），
  // 这里只对"启动"做"已在运行"的短路，否则 systemctl restart 根本不会执行。
  if (occupied && action === 'start') {
    const health = await probe(service, READY_PROBE_TIMEOUT);
    if (health.online) {
      await logAction({ action, id: service.id, result: 'already-running', pid: occupied.pid });
      return { ok: true, already: true, pid: occupied.pid, message: '服务已经在运行' };
    }
    throw new Error(`端口 ${service.port} 已被 ${occupied.name || '其他程序'}(PID ${occupied.pid}) 占用`);
  }

  const startedAt = Date.now();
  let child;
  try {
    child = spawn(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', spec.script, ...(spec.args || [])],
      {
        // 不能用 detached：Windows 下它以 DETACHED_PROCESS 启动，没有控制台，
        // powershell.exe 会"静默启动即退出"。非 detached 的子进程在平台退出后依然存活。
        cwd: spec.cwd || service.workDir || ROOT,
        windowsHide: true,
        // 输出一律丢弃：服务的日志该由它自己写在自己的 logs/ 里。
        // 用 inherit 会把别人家的日志灌进平台的 console / board.*.log，用 pipe 则会在
        // 平台退出时把子进程的 stdout 弄断（EPIPE），都可能打坏正在跑的服务。
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
  } catch (error) {
    await logAction({ action, id: service.id, result: 'spawn-failed', error: error.message });
    throw error;
  }
  child.unref();

  await writeRecord(service.id, {
    pid: child.pid,
    port: service.port,
    startedAt: new Date().toISOString(),
    logSources: (service.logs || []).map((item) => item.path),
  });
  await logAction({ action, id: service.id, result: 'spawned', pid: child.pid });

  const timeout = spec.timeoutMs || 90000;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const health = await probe(service, READY_PROBE_TIMEOUT);
    if (health.online) {
      const elapsedMs = Date.now() - startedAt;
      await logAction({ action, id: service.id, result: 'ready', pid: child.pid, elapsedMs });
      return {
        ok: true,
        pid: child.pid,
        ready: true,
        elapsedMs,
        message: `已${action === 'restart' ? '重启' : '启动'}（${(elapsedMs / 1000).toFixed(1)}s）`,
      };
    }
    if (!runrecord.processAlive(child.pid)) break;
    await sleep(1000);
  }

  const tail = await failureTail(service);
  await logAction({ action, id: service.id, result: 'failed', pid: child.pid });
  return {
    ok: false,
    pid: child.pid,
    ready: false,
    elapsedMs: Date.now() - startedAt,
    message: `${action === 'restart' ? '重启' : '启动'}未成功（${Math.round(timeout / 1000)}s 内未通过健康检查），请看该服务自己的日志`,
    tail,
  };
}

/**
 * 跑优雅停机脚本（MySQL 的 mysqladmin shutdown / PostgreSQL 的 pg_ctl stop）。
 * 数据库绝不能走 killTree：taskkill /F 会让 InnoDB、PG 下次启动做崩溃恢复。
 *
 * 这里刻意抓 stderr（与 doStart 的 stdio 全丢弃不同）：停机脚本是短命的，
 * 不会像常驻服务那样在平台退出时撞 EPIPE，而失败原因必须能带回页面。
 */
function runStopScript(service, spec) {
  return new Promise((resolve) => {
    let stderr = '';
    const child = spawn(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', spec.script, ...(spec.args || [])],
      {
        cwd: spec.cwd || service.workDir || ROOT,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString();
    });
    child.once('error', (error) => resolve({ code: -1, stderr: error.message }));
    child.once('exit', (code) => resolve({ code, stderr: stderr.trim() }));
  });
}

/** 停机脚本的兜底超时：unref 掉，别让定时器拖住平台退出。 */
function stopTimeout(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: -1, stderr: '', timedOut: true }), ms);
    if (timer.unref) timer.unref();
  });
}

async function doStop(service) {
  // 守护开着时，停止只是一次停机：不写暂停标记，supervise.ps1 会在几秒后把服务拉起。
  // 暂停标记只由「关闭守护」写入；要永久停就先关守护再停服务。
  const record = await runrecord.readRecord(service.id);
  const occupied = await processes.portOwner(service.port);
  const recorded = record && runrecord.processAlive(record.pid) ? record.pid : null;
  // 优先使用平台自己拉起的进程（精确），记录丢失时退回端口反查
  const target = recorded || (occupied ? occupied.pid : null);

  if (!target) {
    await clearRecord(service.id);
    return { ok: true, pid: null, message: '服务未在运行' };
  }

  // 声明了 control.stop:{script} 的走优雅停机；只有脚本不生效时才强杀兜底
  const stopSpec = service.control && typeof service.control.stop === 'object' ? service.control.stop : null;
  if (stopSpec && stopSpec.script) {
    if (!fs.existsSync(stopSpec.script)) throw new Error(`停止脚本不存在：${stopSpec.script}`);
    const timeoutMs = stopSpec.timeoutMs || 90000;
    const outcome = await Promise.race([runStopScript(service, stopSpec), stopTimeout(timeoutMs)]);
    const freed = await waitPortFree(service.port, 15000);
    if (freed) {
      await clearRecord(service.id);
      await runrecord.markStopped(service.id, target);
      await logAction({ action: 'stop', id: service.id, result: 'stopped', pid: target });
      return { ok: true, pid: target, message: '已停止', scripted: true };
    }

    const detail = outcome.timedOut
      ? `停机脚本 ${Math.round(timeoutMs / 1000)}s 未结束`
      : outcome.stderr || `exit=${outcome.code}`;
    await killTree(target);
    const freedAfterKill = await waitPortFree(service.port, 10000);
    await clearRecord(service.id);
    await runrecord.markStopped(service.id, target);
    await logAction({
      action: 'stop',
      id: service.id,
      result: freedAfterKill ? 'force-killed' : 'port-busy',
      pid: target,
    });
    return {
      ok: freedAfterKill,
      pid: target,
      scripted: true,
      message: freedAfterKill
        ? `停机脚本未生效（${detail}），已强制结束进程树`
        : `停机脚本未生效（${detail}），且端口 ${service.port} 仍被占用`,
    };
  }

  await killTree(target);
  const freed = await waitPortFree(service.port, 15000);
  await clearRecord(service.id);
  await runrecord.markStopped(service.id, target);
  await logAction({ action: 'stop', id: service.id, result: freed ? 'stopped' : 'port-busy', pid: target });
  return {
    ok: freed,
    pid: target,
    message: freed ? '已停止' : `已发送终止命令，但端口 ${service.port} 仍被占用`,
  };
}

function start(service) {
  return withLock(service.id, () => doStart(service));
}

function stop(service) {
  return withLock(service.id, () => doStop(service));
}

/**
 * 重启单个服务（整段在同一个锁里，避免连点叠出两个进程）。
 *
 * 两种模式：
 * - `control.restart` 给了 `{script}`：跑专用重启命令。llm 必须走这条——
 *   它跑在 WSL 里，`control.stop: false`，Windows 侧删掉 8000 的监听只会打掉
 *   wslrelay 的转发，必须让 systemd 自己 restart。
 * - 其余：通用 stop → start。doStop 里已经等到端口释放，紧接着 doStart 才不会
 *   被"端口被占用"判失败。
 */
async function doRestart(service) {
  const spec = service.control && service.control.restart;
  if (spec && typeof spec === 'object' && spec.script) {
    return doStart(service, spec, 'restart');
  }

  const stopped = await doStop(service);
  if (!stopped.ok) {
    await logAction({ action: 'restart', id: service.id, result: 'stop-failed' });
    return {
      ok: false,
      message: `重启中止：停止失败（${stopped.message || '未知原因'}）`,
      stop: stopped,
    };
  }
  const started = await doStart(service, null, 'restart');
  await logAction({
    action: 'restart',
    id: service.id,
    result: started.ok ? 'restarted' : 'start-failed',
  });
  return {
    ok: Boolean(started.ok),
    pid: started.pid ?? null,
    message: started.ok
      ? started.message || '已重启'
      : `已停止，但启动失败：${started.message || '未知原因'}`,
    stop: stopped,
    start: started,
    tail: started.tail,
  };
}

function restart(service) {
  return withLock(service.id, () => doRestart(service));
}

module.exports = { start, stop, restart, ACTION_LOG };
