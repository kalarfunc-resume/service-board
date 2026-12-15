'use strict';

/* ===== 版本漂移自检（磁盘 vs 正在跑的进程） =====
 *
 * Node 的 require() 是启动时一次加载、之后一直用内存里那份：改了 server.js / src/*.js
 * 而没重启进程，页面跑的还是旧代码。症状往往不像"没重启"，而像"服务故障"——
 * 比如把探活从 HTTP 改成协议握手后，卡片仍用老口径去 fetch 3306/5432/{{PORT}}，
 * 于是 MySQL 报 HPE_INVALID_CONSTANT、Kafka 报 UND_ERR_SOCKET，
 * 告警里却写成"健康检查失败，但端口被 mysqld 占用"，把人往错误方向引。
 *
 * 判据：文件 mtime 晚于本进程启动时刻 ⇒ 磁盘上的版本比内存里的新。
 *
 * 刻意**只**看启动时读一次的文件：
 *  - data/**.json（服务定义、词表、日志规则）每轮采集都会重读，改完立刻生效，报它等于误报；
 *  - public/**（ETag + maxAge 0）与 views/**（未开 view cache，每次渲染都重读）同理；
 *  - config/board.json 只在 appinfo 启动时读一次，所以它在清单里。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = require('../core/root');
// 启动时加载一次、之后不会自动更新的东西
const CODE_DIRS = ['src'];
const CODE_FILES = ['server.js', path.join('config', 'board.json')];

const SCAN_TTL_MS = 15000;
// 文件与进程几乎同时落地时（比如刚改完就重启）别判成"没生效"
const TOLERANCE_MS = 1500;

let cache = { at: 0, files: [] };

function walk(dir, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(full, out);
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;
    try {
      out.push({ file: path.relative(ROOT, full), mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      /* 单个文件读不到不影响结论 */
    }
  }
}

/** 代码文件清单：目录扫描有成本，15s 内复用同一份 */
function codeFiles() {
  if (Date.now() - cache.at < SCAN_TTL_MS) return cache.files;
  const files = [];
  for (const name of CODE_FILES) {
    const full = path.join(ROOT, name);
    try {
      files.push({ file: name, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      /* board.json 缺失时 appinfo 会回落默认端口，不算漂移 */
    }
  }
  for (const dir of CODE_DIRS) walk(path.join(ROOT, dir), files);
  cache = { at: Date.now(), files };
  return files;
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
}

/**
 * 有没有"磁盘比进程新"的文件。
 * 返回 null 表示一致；否则 { startedAt, newest: {file,mtimeMs,time}, files: [最新几个] }。
 */
function check() {
  const startedMs = Date.now() - process.uptime() * 1000;
  const newer = codeFiles()
    .filter((item) => item.mtimeMs > startedMs + TOLERANCE_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!newer.length) return null;
  return {
    startedMs,
    startedAt: clock(startedMs),
    newest: { ...newer[0], time: clock(newer[0].mtimeMs) },
    count: newer.length,
    files: newer.slice(0, 3).map((item) => ({ file: item.file, time: clock(item.mtimeMs) })),
  };
}

/**
 * 告警正文：一句话说清"发生了什么事、要做什么"就够了——旁边就是「重启」按钮，
 * 长篇的判据与手工命令放 detail，挂成悬停提示，别霸占版面。
 */
function warning(info) {
  return info ? '服务有版本更新' : null;
}

/** 告警细节：凭什么这么说 + 手工重启怎么敲（告警条的 `title`） */
function detail(info, pid) {
  if (!info) return '';
  const more = info.count > 1 ? ` 等 ${info.count} 个文件` : '';
  const files = info.files.map((item) => `${item.file}（${item.time}）`).join('、');
  return `磁盘上的代码比进程里加载的新：${files}${more}，本进程（PID ${pid}）${info.startedAt} 启动。`
    + `手工重启：taskkill /F /PID ${pid} 后再运行 start.ps1（不要加 /T，会连带杀掉网关与 Web）`;
}

/**
 * 平台自身的自检摘要（`/api/state` 的 `board` 字段 + `GET /api/board`）。
 * 页面靠它决定要不要画「重启」按钮，重启后靠 `pid` 变了才知道新进程已接管。
 */
function self() {
  const info = check();
  return {
    pid: process.pid,
    startedAt: clock(info ? info.startedMs : Date.now() - process.uptime() * 1000),
    stale: Boolean(info),
    count: info ? info.count : 0,
    files: info ? info.files : [],
    warning: warning(info),
    detail: detail(info, process.pid),
  };
}

module.exports = { check, warning, detail, self, codeFiles, ROOT };
