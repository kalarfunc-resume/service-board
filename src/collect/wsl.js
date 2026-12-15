'use strict';

/**
 * WSL 运行环境采样：把 WSL2 虚拟机当作平台的一个"运行环境"节点来观测。
 *
 * 三个口径，缺一不可：
 *  - Windows 侧 `vmmem*` 进程：WSL2 VM 的整体内存占用（含内核/页表/未回收页），
 *    Win10 叫 vmmem、Win11 叫 vmmemWSL，用通配匹配；
 *  - Guest 侧 `free -m`：Linux 内部真实用量，用于区分"VM 占着但里面空"；
 *  - `systemctl is-active <unit>`：里面那个模型服务（vllm）是否在跑。
 *
 * **不要在 WSL 没运行时去调 `wsl.exe`**：任何 wsl 命令都会触发一次 cold boot，
 * 把用户没打算启动的虚拟机和小模型一起拉起来。所以 guest 侧采样只在
 * `vmmem` 进程存在时执行。
 *
 * 重启 = `wsl --shutdown` + 等 vmmem 消失。默认不代拉模型：模型只能经网关
 * 的显存预算校验启动，绕过它会把 OCR 挤爆（见 ModelGateWay/models.json 的 policy）。
 */
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const winproc = require('./winproc');

const WINDOWS_CACHE_MS = 1500;
const GUEST_CACHE_MS = 5000;
const LIMITS_CACHE_MS = 60000;
const DEFAULT_DISTRO = 'Ubuntu';
const DEFAULT_UNIT = 'vllm';

/**
 * .wslconfig 里的配额：决定这台 VM 最多能占多少内存、swap 落在哪个盘。
 * 这些是静态配置（改完要 wsl --shutdown 才生效），开机后不会变，缓存 60s 足够。
 */
let limitsCache = { at: 0, value: null };

function readLimits() {
  const now = Date.now();
  if (limitsCache.value && now - limitsCache.at < LIMITS_CACHE_MS) return limitsCache.value;
  const file = path.join(os.homedir(), '.wslconfig');
  const value = { file, memory: null, swap: null, swapFile: null, processors: null };
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('[')) continue;
      const hit = /^(memory|swap|swapFile|processors)\s*=\s*(.+)$/i.exec(line);
      if (!hit) continue;
      const key = hit[1].toLowerCase() === 'swapfile' ? 'swapFile' : hit[1].toLowerCase();
      if (!value[key]) value[key] = hit[2].trim();
    }
  } catch {
    /* 没有 .wslconfig 或读不到：保留 null，前端显示 "—" */
  }
  limitsCache = { at: now, value };
  return value;
}

let windowsCache = { at: 0, value: null, pending: null };
let guestCache = { at: 0, value: null, pending: null, pid: null };
// 内核版本在同一台 VM 的生命周期内不会变：跟着 vmmem 的 pid 缓存，别每轮都 spawn 一次 wsl.exe
const KERNEL_TTL_MS = 600000;
let kernelCache = { pid: null, value: null, at: 0 };

function exec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error ? (error.code ?? 1) : 0,
          stdout: stdout || '',
          stderr: stderr || (error && error.message) || '',
        });
      }
    );
  });
}

/**
 * Windows 侧：vmmem 进程是否存在、占多少内存。
 * 走 `src/collect/winproc.js` 的 tasklist 快照（5s 缓存），不再为这件事冷启动 PowerShell。
 * 内存口径不变：tasklist 的「内存使用」= WorkingSet64。
 */
async function readWindows(force) {
  try {
    // vmmem（Win10）/ vmmemWSL（Win11），同家族取占用最大的那个
    const hit = await winproc.findProcess(/^vmmem/i, { force: Boolean(force) });
    if (!hit) return { running: false, pid: null, name: null, memoryMB: null, error: null };
    return {
      running: true,
      pid: hit.pid,
      name: hit.name,
      memoryMB: Math.round(hit.memoryMB),
      error: null,
    };
  } catch (error) {
    return { running: false, error: error.message || 'WSL 进程采样失败' };
  }
}

async function windowsInfo(force) {
  if (force) {
    // 释放类动作后必须读实时值：tasklist 的 5s 缓存会让"释放了没有"永远判成没释放
    const value = await readWindows(true);
    windowsCache = { at: Date.now(), value, pending: null };
    return value;
  }
  const now = Date.now();
  if (windowsCache.value && now - windowsCache.at < WINDOWS_CACHE_MS) return windowsCache.value;
  if (windowsCache.pending) return windowsCache.pending;
  windowsCache.pending = readWindows()
    .then((value) => {
      windowsCache.value = value;
      windowsCache.at = Date.now();
      return value;
    })
    .finally(() => {
      windowsCache.pending = null;
    });
  return windowsCache.pending;
}

function parseFree(stdout) {
  // 第二行：Mem:  total  used  free  shared  buff/cache  available
  const line = String(stdout || '')
    .split(/\r?\n/)
    .find((row) => /^Mem:/.test(row.trim()));
  if (!line) return null;
  const nums = line.trim().split(/\s+/).slice(1).map((part) => Number.parseInt(part, 10));
  if (nums.length < 2 || !Number.isFinite(nums[0])) return null;
  const [totalMB, usedMB, freeMB, sharedMB, cacheMB, availableMB] = nums;
  return {
    totalMB,
    usedMB,
    freeMB,
    cacheMB: Number.isFinite(cacheMB) ? cacheMB : null,
    availableMB: Number.isFinite(availableMB) ? availableMB : null,
    sharedMB: Number.isFinite(sharedMB) ? sharedMB : null,
    percent: totalMB > 0 ? Math.round((usedMB / totalMB) * 1000) / 10 : 0,
  };
}

/**
 * Guest 侧：只在该 VM 已运行时调用，避免把 WSL 拉起来。
 *
 * 一次 `systemctl is-active a b c` 查全部 vLLM 单元（输出按参数顺序逐行给出）。
 * 不能只认某一个 unit：8B 停了、4B 在跑时，单查 vllm 会把整台 WSL 判成"待加载"。
 *
 * wsl.exe 每次往返要 150~300ms（都要过一遍 Windows→VM 的通道），三次并行也是抢同一条通道，
 * 所以合并成**一次** `sh -c`：free + 单元状态 +（缓存过期时的）内核，用固定分隔串切开。
 * 有 inactive 单元时 systemctl 退出码是 1，末尾 `exit 0` 兜住，否则整次采样会被判失败。
 */
const GUEST_MARK = '@@board@@';

/** sh 单引号参数：单元名来自配置，仍按最保守方式转义 */
function shellWord(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

async function readGuestOnce(distro, units, wantKernel) {
  const script = [
    'free -m',
    `echo ${GUEST_MARK}`,
    `systemctl is-active ${units.map(shellWord).join(' ')}`,
    `echo ${GUEST_MARK}`,
  ];
  if (wantKernel) script.push('uname -r');
  script.push('exit 0');
  const result = await exec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'sh', '-c', script.join('; ')], 12000);
  if (!result.ok) return null;
  const chunks = result.stdout.split(GUEST_MARK);
  if (chunks.length < 3) return null;
  return { free: chunks[0], units: chunks[1], kernel: chunks[2] };
}

/**
 * 内核版本：WSL2 的内核跟发行版无关，排障时最常被问；但它在 VM 生命周期内恒定，
 * 所以按 vmmem 的 pid 缓存 10 分钟——合并调用失败退回旧路径时才会单独问一次。
 */
async function readKernel(distro, vmPid) {
  const now = Date.now();
  if (kernelCache.pid === vmPid && now - kernelCache.at < KERNEL_TTL_MS) return kernelCache.value;
  const result = await exec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'uname', '-r'], 8000);
  const value = result.ok ? result.stdout.trim() || null : null;
  kernelCache = { pid: vmPid, value, at: Date.now() };
  return value;
}

async function readGuest(distro, units, vmPid) {
  const now = Date.now();
  const wantKernel = !(kernelCache.pid === vmPid && now - kernelCache.at < KERNEL_TTL_MS);
  const merged = await readGuestOnce(distro, units, wantKernel);

  let freeOut = null;
  let unitOut = '';
  let kernel = null;
  let error = null;

  if (merged) {
    freeOut = merged.free;
    unitOut = merged.units;
    if (wantKernel) {
      kernel = merged.kernel.trim() || null;
      kernelCache = { pid: vmPid, value: kernel, at: Date.now() };
    } else {
      kernel = kernelCache.value;
    }
    if (!parseFree(freeOut)) error = 'guest 输出无法解析（free -m）';
  } else {
    // 合并调用失败（缺 sh、输出被改写、通道异常）：退回三次独立调用，行为与旧版一致
    const [freeResult, unitResult, kernelValue] = await Promise.all([
      exec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'free', '-m'], 8000),
      exec('wsl.exe', ['-d', distro, '-u', 'root', '--', 'systemctl', 'is-active', ...units], 8000),
      readKernel(distro, vmPid),
    ]);
    freeOut = freeResult.ok ? freeResult.stdout : null;
    unitOut = unitResult.stdout || '';
    kernel = kernelValue;
    error = freeResult.ok ? null : freeResult.stderr.trim() || 'guest 采样失败';
  }

  const lines = String(unitOut || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const states = {};
  units.forEach((name, index) => { states[name] = lines[index] || 'unknown'; });
  const activeUnits = units.filter((name) => states[name] === 'active');
  return {
    pid: vmPid,
    memory: freeOut === null ? null : parseFree(freeOut),
    kernel,
    units,
    states,
    activeUnits,
    unitActive: activeUnits.length > 0,
    // 对外仍给 unit/unitState：单单元时等价于旧语义，多单元时指"正在承载模型的那些"
    unit: activeUnits[0] || units[0],
    unitState: activeUnits.length ? activeUnits.join(',') : (states[units[0]] || 'unknown'),
    error,
  };
}

async function guestInfo(distro, units, vmPid) {
  const now = Date.now();
  const fresh = guestCache.value
    && guestCache.pid === vmPid
    && now - guestCache.at < GUEST_CACHE_MS;
  if (fresh) return guestCache.value;
  if (guestCache.pending) return guestCache.pending;
  guestCache.pending = readGuest(distro, units, vmPid)
    .then((value) => {
      guestCache.value = value;
      guestCache.at = Date.now();
      guestCache.pid = vmPid;
      return value;
    })
    .finally(() => {
      guestCache.pending = null;
    });
  return guestCache.pending;
}

/** units 优先；只给了 unit 时退化成单元素数组（保持旧调用方式可用）。 */
function normalizeUnits(options = {}) {
  const list = Array.isArray(options.units) ? options.units.filter(Boolean) : [];
  if (list.length) return list;
  return [options.unit || DEFAULT_UNIT];
}

/**
 * 一次完整采样。
 * @param {{distro?: string, unit?: string, units?: string[]}} options
 */
async function sample(options = {}) {
  const distro = options.distro || DEFAULT_DISTRO;
  const units = normalizeUnits(options);
  const vm = await windowsInfo();
  if (!vm.running) {
    return {
      running: false,
      distro,
      units,
      unit: units[0],
      unitActive: false,
      activeUnits: [],
      states: {},
      pid: null,
      memoryMB: null,
      guest: null,
      kernel: null,
      limits: readLimits(),
      error: vm.error || null,
      sampledAt: new Date().toISOString(),
    };
  }
  const guest = await guestInfo(distro, units, vm.pid);
  return {
    running: true,
    distro,
    units,
    unit: guest.unit,
    unitActive: Boolean(guest.unitActive),
    unitState: guest.unitState,
    activeUnits: guest.activeUnits,
    states: guest.states,
    pid: vm.pid,
    processName: vm.name,
    // 对外统一给 MB：卡片/详情都用这个口径
    memoryMB: vm.memoryMB,
    guest: guest.memory,
    kernel: guest.kernel,
    limits: readLimits(),
    error: guest.error,
    sampledAt: new Date().toISOString(),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitStopped(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    windowsCache = { at: 0, value: null, pending: null };
    const vm = await windowsInfo();
    if (!vm.running) return true;
    await sleep(500);
  }
  return false;
}

/**
 * 重启运行环境：`wsl --shutdown`，等 vmmem 释放。
 * 不代拉模型——模型必须走网关的预算校验。
 */
async function restart(options = {}) {
  const distro = options.distro || DEFAULT_DISTRO;
  const unit = options.unit || DEFAULT_UNIT;
  const startedAt = Date.now();
  const shutdown = await exec('wsl.exe', ['--shutdown'], 30000);
  if (!shutdown.ok) {
    return { ok: false, message: `wsl --shutdown 失败：${shutdown.stderr.trim() || shutdown.code}` };
  }
  const stopped = await waitStopped(20000);
  guestCache = { at: 0, value: null, pending: null, pid: null };
  kernelCache = { pid: null, value: null, at: 0 };
  if (!stopped) {
    return { ok: false, message: '已发出关停命令，但 20s 内 vmmem 仍在，请检查 WSL' };
  }
  return {
    ok: true,
    elapsedMs: Date.now() - startedAt,
    distro,
    unit,
    message: 'WSL 已关机（内存已全部归还）；里面的服务已中断，模型要重新加载：'
      + 'vLLM 走「模型网关」启动，ComfyUI 用 ImageLab 的 image.ps1 Start',
  };
}

// vmmem 的归还是一条阶梯：WSL 每轮回收一批，隔几秒掉一截。采样窗口给到 ~16s，
// 连续 3 轮不降再收手（否则固定等 3s 只会在第一阶梯之前收工，报成"没释放"）。
const RELEASE_POLL_MS = 2000;

/**
 * 释放 WSL 占的内存。两档口径，都不负责卸模型权重（那是 ModelGateWay 的 unload，
 * 由 /api/host/wsl/release 路由先调网关，再进这里）：
 *
 *  - soft（默认）：清 guest 页缓存，随后内核把空页还回 Windows。.wslconfig 里是
 *    `autoMemoryReclaim=gradual`，通常几秒内 vmmem 就掉，最迟空闲 5 分钟内完成。
 *    不动任何进程——ComfyUI / vLLM 都还在，只是权重没了要重新加载。
 *  - hard：`wsl --shutdown`，vmmem 直接消失。里面所有服务中断，模型必须重新经网关拉起。
 */
async function release(options = {}) {
  const distro = options.distro || DEFAULT_DISTRO;
  const hard = Boolean(options.hard);
  const before = await windowsInfo();
  if (!before.running) {
    return {
      ok: true,
      mode: hard ? 'hard' : 'soft',
      beforeMB: null,
      afterMB: null,
      freedMB: 0,
      message: 'WSL 没在运行，没有可释放的内存',
    };
  }

  if (hard) {
    const result = await restart({ distro, unit: options.unit || DEFAULT_UNIT });
    const after = await windowsInfo();
    return {
      ok: result.ok,
      mode: 'hard',
      beforeMB: before.memoryMB,
      afterMB: after.running ? after.memoryMB : 0,
      freedMB: before.memoryMB != null ? Math.max(0, before.memoryMB - (after.running ? after.memoryMB : 0)) : 0,
      message: result.message,
      elapsedMs: result.elapsedMs,
    };
  }

  const trimmed = await exec(
    'wsl.exe',
    ['-d', distro, '-u', 'root', '--', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches; exit 0'],
    20000
  );
  if (!trimmed.ok) {
    return {
      ok: false,
      mode: 'soft',
      beforeMB: before.memoryMB,
      afterMB: before.memoryMB,
      freedMB: 0,
      message: `清页缓存失败：${trimmed.stderr.trim() || trimmed.code}`,
    };
  }
  // 两处缓存都要作废：否则读到的是释放前的旧快照，看起来"一点没掉"
  windowsCache = { at: 0, value: null, pending: null };
  guestCache = { at: 0, value: null, pending: null, pid: null };
  // 归还是一条阶梯（WSL 每轮回收一批），不是瞬间：轮询到稳定为止（最多约 16s），
  // 每次都用 force 读实时 vmmem —— tasklist 的 5s 缓存会让"释放了没有"永远判成没释放。
  let after = await windowsInfo(true);
  let flat = 0;
  for (let i = 0; i < 8; i += 1) {
    await sleep(RELEASE_POLL_MS);
    const now = await windowsInfo(true);
    if (!now.running) {
      after = now;
      break;
    }
    if (now.memoryMB != null && (after.memoryMB == null || now.memoryMB < after.memoryMB)) {
      after = now;
      flat = 0;
    } else {
      flat += 1;
      if (flat >= 3) break;
    }
  }
  const freedMB = before.memoryMB != null && after.memoryMB != null
    ? Math.max(0, before.memoryMB - after.memoryMB)
    : 0;
  const freedGB = Math.round((freedMB / 1024) * 10) / 10;
  return {
    ok: true,
    mode: 'soft',
    beforeMB: before.memoryMB,
    afterMB: after.memoryMB,
    freedMB,
    message: freedMB >= 64
      ? `已归还 ${freedGB} GB 给 Windows`
      : '页缓存已清空，但 vmmem 没回落：里面还有进程真占着内存（看 guest 用量），要立刻归还只能关机释放',
  };
}

/** 平台启动时探一次，决定是否展示"WSL 不可用"提示。 */
async function available() {
  const result = await exec('wsl.exe', ['--status'], 8000);
  return result.ok;
}

/**
 * VM 现在是否在跑（只看 Windows 侧有没有 vmmem）。
 * 不碰 wsl.exe，所以拿它做"要不要去读 guest 文件"的前置判断是安全的：
 * 日志页每 2s 轮询一次，走 wsl.exe 会把一台上次用完后自动关机的虚拟机常年钉住。
 */
async function vmRunning() {
  const vm = await windowsInfo();
  return Boolean(vm && vm.running);
}

module.exports = { sample, restart, release, available, vmRunning, parseFree, DEFAULT_DISTRO, DEFAULT_UNIT };
