'use strict';

/* ===== 重启本服务（平台自身） =====
 *
 * 页面告警「代码在进程启动后被改过」下面那个按钮走这里：让用户点一下就把新代码跑起来，
 * 而不是手抄 `taskkill /F /PID 31960` 再找 start.ps1。
 *
 * 为什么不由本进程自己"杀自己再 listen"：
 *  - 端口只有一个，旧进程没退干净时新进程 listen 会 EADDRINUSE，结果比重启前更糟；
 *  - 在请求线程里 taskkill 自己，响应会被一起截断，页面只看到"连接被重置"。
 * 所以：spawn `scripts/restart-board.ps1`，由它
 * "等旧进程退出 → 等端口释放 → 新开窗口跑 start.ps1"；本进程回完 202 再退出。
 * 脚本自己分两跳：本进程的直接子进程在有些环境下会随父进程退出被收掉，
 * 所以第一跳只负责用 Start-Process 甩出第二跳（隐藏窗口），第二跳才是真正干活的。
 *
 * 助手只对旧 PID 做 `taskkill /F /PID`，**刻意不加 /T**：平台上「启动」过的模型网关 / Web
 * 是本进程的子进程，/T 会把它们（连同显存里的模型）一起带走。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = require('./root');
const SCRIPT = path.join(ROOT, 'scripts', 'restart-board.ps1');
const LOG = path.join('logs', 'board-restart.log');

// 连点保护：本进程还没退掉之前重复点，会起两个助手去抢 9000
let pending = false;

/**
 * 发起重启。返回 `{ok, status?, error?, pid, log}`；
 * pid 是**即将退出的**那个 PID，前端拿它跟重启后的 /api/board 对账，
 * 变了才算真的换了进程（同 PID 说明还是老的，等于没重启）。
 */
function start() {
  if (pending) {
    return { ok: false, status: 409, error: '已经在重启中，等新进程接管后再刷新页面' };
  }
  if (process.platform !== 'win32') {
    return { ok: false, status: 501, error: '在线重启目前只实现了 Windows（scripts/restart-board.ps1）' };
  }
  if (!fs.existsSync(SCRIPT)) {
    return { ok: false, status: 500, error: `重启助手不存在：${SCRIPT}` };
  }

  const pid = process.pid;
  let child;
  try {
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-OldPid', String(pid)],
      {
        cwd: ROOT,
        // 与 control.js 拉服务时同一套约定：windowsHide 不带控制台（旧窗口关掉也不会连带杀掉助手），
        // 但**不能**用 detached——Windows 下 DETACHED_PROCESS 的 powershell 会静默启动即退出。
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      }
    );
  } catch (error) {
    return { ok: false, status: 500, error: `拉起重启助手失败：${error.message}` };
  }

  // spawn 同步失败（powershell.exe 找不到等）时没有 pid：这种绝不能退出本进程，否则平台就没了
  if (!child.pid) {
    return { ok: false, status: 500, error: '重启助手没有启动（powershell.exe 不可用？）' };
  }
  child.unref();

  pending = true;
  // 先把 202 刷出去再退出（浏览器立刻拿到响应，不用等进程真的没了）。
  // 这 1.8s 也是留给第一跳脚本"甩出第二跳"的：它若被父进程退出连带结束，
  // 只要 Start-Process 已经发出去了，隐藏窗口里那一跳就会接着干完（见 scripts/restart-board.ps1）。
  setTimeout(() => {
    console.log(`[board] 重启本服务：PID ${pid} 退出，交给重启助手 PID ${child.pid}`);
    process.exit(0);
  }, 1800);

  return {
    ok: true,
    pid,
    helperPid: child.pid,
    log: LOG,
    message: '已交给重启助手：本进程即将退出，新进程在新窗口里启动，页面稍后自动恢复',
  };
}

module.exports = { start, SCRIPT, LOG };
