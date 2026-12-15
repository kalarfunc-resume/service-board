'use strict';

/**
 * 本机硬件采样：CPU 利用率 / 内存 / 显存。
 *
 * 平台本身就是跑在本机的 Node 服务，网页通过 HTTP 向它要数据，不需要额外的采集端。
 * 显存走 `nvidia-smi`（Windows WDDM 模式下拿不到单进程显存，只能给整卡口径），
 * 结果做 5s 缓存 + stale-while-revalidate：前端 2s 轮询 `/api/host` 时直接拿旧值，
 * 子进程在后台跑，不让一次 50ms 的 spawn 卡在响应路径上。
 */
const os = require('node:os');
const { execFile } = require('node:child_process');

const GPU_TTL_MS = 5000;
const gpuCache = { at: 0, value: null, pending: null };

let lastCpuTimes = readCpuTimes();

function readCpuTimes() {
  return os.cpus().map((cpu) => ({ ...cpu.times }));
}

/** 与上一次采样做差算整体利用率；首次调用返回 0（没有基线）。 */
function cpuPercent() {
  const now = readCpuTimes();
  const before = lastCpuTimes;
  lastCpuTimes = now;
  if (!before.length) return 0;

  let idle = 0;
  let total = 0;
  for (let index = 0; index < now.length && index < before.length; index += 1) {
    const cur = now[index];
    const old = before[index];
    idle += cur.idle - old.idle;
    total += (cur.user - old.user)
      + (cur.nice - old.nice)
      + (cur.sys - old.sys)
      + (cur.irq - old.irq)
      + (cur.idle - old.idle);
  }
  if (total <= 0) return 0;
  const value = (1 - idle / total) * 100;
  return Math.round(value * 10) / 10;
}

function memoryInfo() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = totalBytes - freeBytes;
  const toMB = (bytes) => Math.round(bytes / 1048576);
  return {
    totalMB: toMB(totalBytes),
    usedMB: toMB(usedBytes),
    percent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
  };
}

function parseGpu(stdout) {
  const rows = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const gpus = [];
  for (const row of rows) {
    const [name, total, used, util] = row.split(',').map((part) => part.trim());
    const totalMB = Number.parseInt(total, 10);
    const usedMB = Number.parseInt(used, 10);
    if (!Number.isFinite(totalMB) || totalMB <= 0) continue;
    gpus.push({
      name: name || 'GPU',
      totalMB,
      usedMB: Number.isFinite(usedMB) ? usedMB : 0,
      percent: Math.round(((Number.isFinite(usedMB) ? usedMB : 0) / totalMB) * 1000) / 10,
      utilPercent: Number.parseInt(util, 10) || 0,
    });
  }
  return gpus;
}

function readGpu() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
      { timeout: 4000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve({ gpus: [], error: '未检测到 NVIDIA 驱动或 nvidia-smi' });
          return;
        }
        resolve({ gpus: parseGpu(stdout), error: null });
      }
    );
  });
}

function refreshGpu() {
  if (gpuCache.pending) return gpuCache.pending;
  gpuCache.pending = readGpu()
    .then((value) => {
      gpuCache.value = value;
      gpuCache.at = Date.now();
      return value;
    })
    .finally(() => {
      gpuCache.pending = null;
    });
  return gpuCache.pending;
}

async function gpuInfo() {
  if (gpuCache.value && Date.now() - gpuCache.at < GPU_TTL_MS) return gpuCache.value;
  // 过期但有旧值：先返回旧值，nvidia-smi 在后台跑（显存面板差 5s 看不出来）
  if (gpuCache.value) {
    refreshGpu();
    return gpuCache.value;
  }
  return refreshGpu();
}

let baselineReady = false;
let baselinePending = null;

/** 一次完整采样，供 `GET /api/host` 使用。 */
async function sample() {
  // 刚启动就请求时 CPU 时间差接近 0，会恒定显示 0%；先等一个短窗口再取差值。
  // 并发请求共用同一个等待（预热和首屏请求会同时命中这里，别各睡 300ms）。
  if (!baselineReady) {
    if (!baselinePending) {
      baselinePending = new Promise((resolve) => setTimeout(resolve, 300))
        .then(() => { baselineReady = true; })
        .finally(() => { baselinePending = null; });
    }
    await baselinePending;
  }
  const [gpu] = await Promise.all([gpuInfo()]);
  const cpuList = os.cpus();
  const cpu = {
    percent: cpuPercent(),
    cores: cpuList.length,
    model: (cpuList[0] && cpuList[0].model ? cpuList[0].model : '').trim(),
  };
  baselineReady = true;
  return {
    host: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    cpu,
    memory: memoryInfo(),
    gpus: gpu.gpus,
    gpuError: gpu.error,
    sampledAt: new Date().toISOString(),
  };
}

module.exports = { sample, cpuPercent, memoryInfo, gpuInfo };
