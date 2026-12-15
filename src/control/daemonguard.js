'use strict';

/**
 * 看板启停 ↔ OS 守护 的握手：data/daemon/paused/<id> 现在只表示「守护已关闭/被暂停」。
 * 看板点「停止」不再写这个标记——守护开着时，停掉的服务就该被 supervise.ps1 在几秒后拉起；
 * 只有点「关闭守护」才写标记，确保注销任务后不会有残留进程把它复活。
 *
 * 设计约束：
 * - 标记目录是生成物，不入库（.gitignore 里 /data/daemon/）。
 * - 失败一律吞掉：守护开关不该因为标记写不进去就报错。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const ROOT = require('../core/root');
const localpath = require('../core/localpath');

const MANIFEST = localpath.resolve('config/daemon.json');
const PAUSE_DIR = path.join(ROOT, 'data', 'daemon', 'paused');
const SCRIPT_DIR = path.join(ROOT, 'scripts', 'daemon');
const PS_TIMEOUT_MS = 60 * 1000;

function readManifest() {
  try {
    const raw = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    return Array.isArray(raw.services) ? raw : null;
  } catch {
    return null;
  }
}

function managed(id) {
  const raw = readManifest();
  return Boolean(raw && raw.services.includes(id));
}

function listIds() {
  const raw = readManifest();
  return raw ? raw.services.slice() : [];
}

function taskName(id) {
  const raw = readManifest();
  const prefix = raw && typeof raw.taskPrefix === 'string' && raw.taskPrefix ? raw.taskPrefix : 'ServiceBoard-Daemon-';
  return prefix + id;
}

function validId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.-]+$/.test(id);
}

/** 清标记：开启守护时调用，把服务交回 supervise.ps1 */
function clear(id) {
  if (!validId(id)) return;
  try {
    fs.rmSync(path.join(PAUSE_DIR, id), { force: true });
  } catch {
    /* 标记失败不影响守护开关本身 */
  }
}

/** 写标记：关闭守护时调用，防止已注销的任务或残留进程把服务又拉起来 */
function pause(id) {
  if (!validId(id)) return;
  try {
    fs.mkdirSync(PAUSE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PAUSE_DIR, id), new Date().toISOString(), 'utf8');
  } catch {
    /* 标记失败不影响守护开关本身 */
  }
}

function runScript(file, args) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(SCRIPT_DIR, file), ...args],
      { cwd: ROOT, windowsHide: true, timeout: PS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = [stdout, stderr].filter(Boolean).join('\n').trim();
        if (error) reject(new Error(text || error.message));
        else resolve(text);
      }
    );
  });
}

/**
 * 看板「守护」开关：清单 + 计划任务一起改，不允许只改一边。
 * 先动系统（任务注册/注销）再落清单；失败时回滚清单，避免下次开机安装出幽灵任务。
 */
async function setEnabled(id, enabled) {
  if (!validId(id)) throw new Error('非法服务 id');
  const raw = readManifest();
  if (!raw) throw new Error(`守护清单不可读：${MANIFEST}`);
  const ids = raw.services;
  const inList = ids.includes(id);
  if (enabled) {
    if (!inList) ids.push(id);
    try {
      await runScript('install-daemon.ps1', ['-Id', id, '-StartNow']);
    } catch (error) {
      if (!inList) {
        ids.splice(ids.indexOf(id), 1);
        fs.writeFileSync(MANIFEST, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
      }
      throw error;
    }
    if (!inList) fs.writeFileSync(MANIFEST, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    clear(id);
    return { ok: true, id, guarded: true };
  }
  // 必须先写标记再动系统：注销任务要几百毫秒，且 Unregister-ScheduledTask 不会停掉
  // 已经在跑的守护循环。这个窗口里点停止，守护会把服务又拉起来，端口被新 PID 占着。
  pause(id);
  try {
    await runScript('uninstall-daemon.ps1', ['-Id', id]);
  } catch (error) {
    clear(id); // 注销失败 = 守护还开着，不能留下标记把它废掉
    throw error;
  }
  const index = ids.indexOf(id);
  if (index >= 0) {
    ids.splice(index, 1);
    fs.writeFileSync(MANIFEST, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  }
  return { ok: true, id, guarded: false };
}

/** 人为启动/重启：清标记，把服务交回守护。 */
function resume(id) {
  if (!managed(id)) return;
  try {
    fs.rmSync(path.join(PAUSE_DIR, id), { force: true });
  } catch {
    /* 清除失败不影响启动本身 */
  }
}

module.exports = { pause, resume, clear, managed, listIds, taskName, setEnabled, PAUSE_DIR, MANIFEST };
