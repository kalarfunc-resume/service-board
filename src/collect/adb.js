'use strict';

/**
 * ADB 采样：手机端应用（`kind: "client"`，探活方式 `adb`）的"探活"。
 *
 * 手机上的应用没有监听端口，看板能观测到的只有两件事：
 *  - 有没有设备连着（`adb devices -l`）：没插手机 = 这张卡不可能是"在线"；
 *  - 装没装、装的哪一版（`adb -s <serial> shell dumpsys package <包名>` 里的
 *    `versionName` / `versionCode`）：连着手机但不装这个 App，是"待安装"，不是"就绪"。
 *
 * 两条命令实测 0.3~1.5s（`dumpsys` 要等设备回包），而 /api/state 是 3s 一轮，
 * 所以这里做 20s 缓存 + 并发去重：卡片状态最多滞后 20s，换来的是一轮采集不多等 1s。
 *
 * 与 scripts/control/adb-server.ps1 的关系：那个脚本负责 **启动 adb server**（平台只执行 .ps1），
 * 这里只负责 **问 adb 要数据**。两者找 adb.exe 的候选顺序必须一致（ANDROID_SDK_ROOT →
 * ANDROID_HOME → {{ENV_ROOT}}\android-sdk\platform-tools → PATH），改一处就要改两处。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const winproc = require('./winproc');

// 设备/安装信息不会秒级变化：20s 足够，还能让"装完 app 刷新一下"在 20s 内看到结果
const TTL_MS = 20000;
const DEVICES_TIMEOUT_MS = 8000;
const SHELL_TIMEOUT_MS = 10000;

const ANDROID_HOME_FALLBACK = '{{ENV_ROOT}}\\android-sdk\\platform-tools\\adb.exe';
// adb server 的本地端口（与 data/services/adb.json 的 port.value 必须一致）
const ADB_PORT = Number(process.env.ANDROID_ADB_SERVER_PORT) || 5037;
// adb devices 的合法状态列。用白名单是为了把 "adb.exe: no devices/emulators found"
// 这类提示行排除掉，而不是靠列数猜。
const DEVICE_STATES = new Set(['device', 'offline', 'unauthorized', 'recovery', 'sideload', 'bootloader', 'host', 'rescue']);

let adbPath;    // undefined = 还没解析过；null = 解析过但没有可用路径

/** 找 adb.exe：先看 SDK 环境变量，再看本机固定安装位置，最后交给 PATH */
function resolveAdb() {
  if (adbPath !== undefined) return adbPath;
  const candidates = [];
  for (const root of [process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME]) {
    if (root) candidates.push(path.join(root, 'platform-tools', 'adb.exe'));
  }
  candidates.push(ANDROID_HOME_FALLBACK);
  const hit = candidates.find((file) => {
    try {
      return fs.existsSync(file);
    } catch {
      return false;
    }
  });
  // 都不在就写 'adb.exe'，让 PATH 决定；跑不起来会在 sample 里变成"adb 不可用"
  adbPath = hit || 'adb.exe';
  return adbPath;
}

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: error ? (error.code ?? 1) : 0,
          stdout: stdout || '',
          stderr: stderr || (error && error.message) || '',
        });
      },
    );
  });
}

/**
 * 解析 `adb devices -l`：
 *   List of devices attached
 *   R58M12ABCDE   device product:beyond1 model:SM_G9730 device:beyond1
 *   emulator-5554 offline
 */
function parseDevices(stdout) {
  const list = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of devices/i.test(line) || /^(?:\*|adb(?:\.exe)?:)/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    const serial = cols[0];
    const state = cols[1];
    if (!serial || !DEVICE_STATES.has(state)) continue;
    const model = (line.match(/\bmodel:([^\s]+)/) || [])[1] || '';
    // adb 用下划线代替空格（SM_G9730），展示时换回来
    list.push({ serial, state, model: model.replace(/_/g, ' ') });
  }
  return list;
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
}

/** 真正干活的一次采样：devices → 选中可用设备 → dumpsys 问安装情况 */
async function refresh({ packageName, serial }) {
  const file = resolveAdb();
  const sampledAt = new Date().toISOString();

  // 先确认 adb server 在监听：server 没起来时 `adb devices` 会**顺手把它拉起来**，
  // 而探活不该改变被观测对象的状态（用户刚停了 adb，刷新看板又给拉起来，是最难查的那类问题）。
  // 端口快照来自 winproc（3s 缓存）——这一轮采集本来就采过，不会多跑命令。
  let listening = true;
  try {
    listening = (await winproc.listeners()).some((row) => row.port === ADB_PORT);
  } catch {
    /* 拿不到端口快照就别拦，按原样直接问 adb */
  }
  if (!listening) {
    return {
      supported: true,
      adbPath: file,
      serverRunning: false,
      devices: [],
      connected: false,
      packageName,
      serial,
      target: null,
      installed: null,
      versionName: '',
      versionCode: null,
      error: `adb server 未监听 ${ADB_PORT}（先启动「ADB 调试桥」卡片）`,
      sampledAt,
    };
  }

  const dev = await run(file, ['devices', '-l'], DEVICES_TIMEOUT_MS);
  if (!dev.ok && !dev.stdout) {
    return {
      supported: false,
      adbPath: file,
      serverRunning: true,
      devices: [],
      connected: false,
      packageName,
      serial,
      target: null,
      installed: null,
      versionName: '',
      versionCode: null,
      error: `adb 不可用：${firstLine(dev.stderr) || '执行失败'}`,
      sampledAt,
    };
  }

  const devices = parseDevices(dev.stdout);
  const usable = devices.filter((item) => item.state === 'device');
  const target = (serial ? usable.find((item) => item.serial === serial) : usable[0]) || null;
  const result = {
    supported: true,
    adbPath: file,
    serverRunning: true,
    packageName,
    serial,
    devices,
    target,
    connected: Boolean(target),
    installed: null,
    versionName: '',
    versionCode: null,
    error: null,
    sampledAt,
  };

  if (!target) {
    const blocked = devices.find((item) => item.state !== 'device');
    if (blocked) {
      result.error = `${blocked.serial} 状态 ${blocked.state}`
        + (blocked.state === 'unauthorized' ? '（在手机上确认 USB 调试授权）' : '');
    }
    return result;
  }
  if (!packageName) return result;

  const info = await run(file, ['-s', target.serial, 'shell', 'dumpsys', 'package', packageName], SHELL_TIMEOUT_MS);
  const text = `${info.stdout}\n${info.stderr}`;
  if (/Unable to find package/i.test(text)) {
    result.installed = false;
    return result;
  }
  if (!info.ok && !info.stdout) {
    result.error = `dumpsys 失败：${firstLine(info.stderr) || '设备无响应'}`;
    return result;
  }
  const versionName = (text.match(/versionName=([^\s]+)/) || [])[1] || '';
  const versionCode = (info.stdout.match(/versionCode=(\d+)/) || [])[1];
  result.installed = Boolean(versionName || versionCode);
  result.versionName = versionName;
  result.versionCode = versionCode ? Number(versionCode) : null;
  return result;
}

const cache = { at: 0, key: '', value: null, pending: null };

/**
 * 取一次采样（20s 缓存）。返回结构固定，前端/探活都按它读：
 * { supported, adbPath, devices[], target, connected, installed, versionName, versionCode, error, sampledAt }
 */
function sample({ packageName = '', serial = '', force = false } = {}) {
  const key = `${serial}\u0000${packageName}`;
  const fresh = cache.value && cache.key === key && !force && Date.now() - cache.at < TTL_MS;
  if (fresh) return Promise.resolve(cache.value);
  // 同一时刻只跑一次：state 4s 一轮 + 详情页并行请求时不该各起一套 adb
  if (cache.pending) return cache.pending;
  cache.pending = refresh({ packageName, serial })
    .catch((error) => ({
      supported: true,
      adbPath: resolveAdb(),
      serverRunning: true,
      devices: [],
      connected: false,
      packageName,
      serial,
      target: null,
      installed: null,
      versionName: '',
      versionCode: null,
      error: error.message || String(error),
      sampledAt: new Date().toISOString(),
    }))
    .then((value) => {
      cache.key = key;
      cache.value = value;
      cache.at = Date.now();
      return value;
    })
    .finally(() => { cache.pending = null; });
  return cache.pending;
}

module.exports = { sample, parseDevices, resolveAdb, TTL_MS };
