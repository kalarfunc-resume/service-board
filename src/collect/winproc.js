'use strict';

/**
 * Windows 原生进程/端口快照：**本模块是全项目唯一跑外部命令拿系统信息的地方**。
 *
 * 为什么不用 PowerShell：`execFile('powershell', ...)` 每次都是冷启动一个宿主进程，
 * 实测 700~900ms/次；而同样数据的原生命令是：
 *
 *   netstat -ano -p TCP      ~12 ms    监听端口 → PID
 *   tasklist /FO CSV /NH     ~220 ms   PID → 进程名 + 工作集内存
 *
 * 内存口径不变：tasklist 的「内存使用」= WorkingSet64（实测 vmmem 1,188,708K ↔ 1160.8MB）。
 *
 * 缓存策略是 stale-while-revalidate：端口 3s / 进程 15s，过期先给旧值再后台刷新，
 * 所以 `GET /api/state` 的采集路径上**只剩 23ms 的 netstat**，255ms 的 tasklist 落到后台；
 * 只有 `force: true`（启停前判端口占用、用户点刷新）才同步等新数据。
 *
 * 兼容性说明：
 *  - 只认 `TCP` 协议行，靠"对端地址是 0.0.0.0:0 / [::]:0"判监听，
 *    不依赖状态列文案（中文系统的 netstat 会本地化表头与部分字段）；
 *  - 进程名取映像文件名，理论上可能含非 ASCII（此时按当前控制台代码页解出乱码），
 *    只影响展示，不影响 PID/内存；实际纳管的 node.exe / python.exe 都是 ASCII。
 */
const { execFile } = require('node:child_process');

const PORT_TTL_MS = 3000;
// 进程名/内存只是展示用，15s 足够新；tasklist 是这里最贵的一条（~255ms），别按端口节奏跑
const PROC_TTL_MS = 15000;
const CMD_TIMEOUT_MS = 8000;

const supported = process.platform === 'win32';

function run(file, args) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: CMD_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) resolve({ ok: false, stdout: '', error: stderr || error.message });
        else resolve({ ok: true, stdout: stdout || '', error: null });
      }
    );
  });
}

/** netstat 一行：`TCP  0.0.0.0:9000  0.0.0.0:0  LISTENING  16036` */
function parseListeners(stdout) {
  const seen = new Map();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || !/^TCP\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    const remote = cols[2];
    // 只有监听态的对端是通配地址：这样不用解析本地化的状态列
    if (remote !== '0.0.0.0:0' && remote !== '[::]:0') continue;
    const local = cols[1];
    const pid = Number.parseInt(cols[cols.length - 1], 10);
    const port = Number.parseInt(local.slice(local.lastIndexOf(':') + 1), 10);
    if (!Number.isInteger(port) || port <= 0) continue;
    if (seen.has(port)) continue;   // 同一端口 IPv4/IPv6 各一行，留第一行
    seen.set(port, { port, pid: Number.isInteger(pid) ? pid : 0 });
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}

/** tasklist CSV 一行：`"node.exe","16036","Console","1","60,124 K"` */
function splitCsv(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') { quoted = !quoted; continue; }
    if (ch === ',' && !quoted) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function parseProcs(stdout) {
  const map = new Map();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = splitCsv(line);
    if (cols.length < 5) continue;
    const pid = Number.parseInt(cols[1], 10);
    if (!Number.isInteger(pid)) continue;
    const kb = Number.parseInt(String(cols[4]).replace(/[^\d]/g, ''), 10);
    map.set(pid, {
      name: cols[0] || '',
      memoryMB: Number.isFinite(kb) ? Math.round((kb / 1024) * 10) / 10 : 0,
    });
  }
  return map;
}

const cache = {
  listeners: { at: 0, value: null, pending: null },
  procs: { at: 0, value: null, pending: null },
};

/** 触发一次采样，并发去重：同一时刻多个调用共用一次结果。 */
function refresh(key, loader) {
  const slot = cache[key];
  if (slot.pending) return slot.pending;
  slot.pending = loader()
    .then((value) => {
      slot.value = value;
      slot.at = Date.now();
      return value;
    })
    .catch(() => slot.value)
    .finally(() => { slot.pending = null; });
  return slot.pending;
}

/**
 * 取值策略（stale-while-revalidate）：
 *  - `force`   同步等新数据（启停前判端口占用、用户点「刷新」时必须准）
 *  - 缓存新鲜  直接给
 *  - 过期有旧值 **立刻**给旧值、后台再采一次 —— 这是关键：`/api/state` 的采集
 *    不能被 tasklist 的 255ms 拖住，最多容忍 15s 的进程名/内存陈旧
 *  - 从没采过  只能等（首次仍要 ~250ms，平台启动时会预热，见 server.js）
 */
function read(key, ttlMs, loader, force) {
  const slot = cache[key];
  if (force) return refresh(key, loader);
  if (slot.value && Date.now() - slot.at < ttlMs) return Promise.resolve(slot.value);
  if (slot.value) {
    refresh(key, loader);
    return Promise.resolve(slot.value);
  }
  return refresh(key, loader);
}

/** [{ port, pid }]，按端口升序 */
function listeners(options = {}) {
  if (!supported) return Promise.resolve([]);
  return read('listeners', PORT_TTL_MS, async () => {
    const result = await run('netstat', ['-ano', '-p', 'TCP']);
    return result.ok ? parseListeners(result.stdout) : [];
  }, Boolean(options.force));
}

/** Map<pid, { name, memoryMB }> */
function procs(options = {}) {
  if (!supported) return Promise.resolve(new Map());
  return read('procs', PROC_TTL_MS, async () => {
    const result = await run('tasklist', ['/FO', 'CSV', '/NH']);
    // 失败时给空表：调用方会退化成"只显示端口，不显示进程信息"
    return result.ok ? parseProcs(result.stdout) : new Map();
  }, Boolean(options.force));
}

/**
 * 按进程名找占用内存最大的那个（`vmmem` / `vmmemWSL` 这种同一家族取主进程）。
 * @param {RegExp} pattern
 */
async function findProcess(pattern, options = {}) {
  // force：释放内存后要读"现在的"vmmem，不能给 5s 前的旧快照
  const map = await procs({ force: Boolean(options.force) });
  let hit = null;
  for (const [pid, info] of map) {
    if (!pattern.test(info.name)) continue;
    if (!hit || info.memoryMB > hit.memoryMB) hit = { pid, name: info.name, memoryMB: info.memoryMB };
  }
  return hit;
}

/**
 * 按需精确查单个 PID：`tasklist /FI "PID eq N"` 只要 ~64ms，而全量快照是 255ms。
 * 只在"必须准、且只要一个进程"的路径上用（启停判占用、改端口），表本身仍走全量缓存。
 */
const FILTERED_TTL_MS = 3000;
const PID_CACHE_MAX = 64;
const pidCache = new Map();

function rememberPid(pid, value) {
  if (pidCache.size >= PID_CACHE_MAX) pidCache.clear();   // 封顶，别让它无限长（内存约束）
  pidCache.set(pid, { at: Date.now(), value });
}

async function procByPid(pid) {
  if (!supported || !Number.isInteger(pid) || pid <= 0) return null;
  // 先看全量表快照是否还新鲜：端口有没有人监听由 netstat 强制刷新保证，
  // 进程名/内存在 15s 内复用足够（PID 复用极少见，且这里只是展示用）
  const slot = cache.procs;
  if (slot.value && Date.now() - slot.at < PROC_TTL_MS) {
    const hit = slot.value.get(pid);
    if (hit) return hit;
  }
  const cached = pidCache.get(pid);
  if (cached && Date.now() - cached.at < FILTERED_TTL_MS) return cached.value;
  const result = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
  // 没有匹配时 tasklist 会打印一句本地化提示，parseProcs 得到空表 → null
  const value = result.ok ? parseProcs(result.stdout).get(pid) || null : null;
  rememberPid(pid, value);
  return value;
}

/**
 * 某个端口**此刻**的占用者：netstat 强制刷新（23ms，必须准）+ 按 PID 精确查进程（~64ms）。
 * 比起"全量 tasklist 255ms"，启停/改端口这条同步路径从 ~220ms 压到 ~90ms。
 */
async function portOwner(port) {
  if (!supported) return null;
  const ports = await listeners({ force: true });
  const hit = ports.find((row) => row.port === port);
  if (!hit) return null;
  const info = await procByPid(hit.pid);
  return {
    port,
    pid: hit.pid,
    name: info ? info.name.replace(/\.exe$/i, '') : '',
    memoryMB: info ? info.memoryMB : 0,
    path: '',
  };
}

module.exports = {
  supported,
  listeners,
  procs,
  findProcess,
  procByPid,
  portOwner,
  parseListeners,
  parseProcs,
};
