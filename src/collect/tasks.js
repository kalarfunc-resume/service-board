'use strict';

/**
 * Windows 计划任务快照：给详情抽屉的「计划任务」卡片喂数据。
 *
 * 为什么不用 `schtasks /fo CSV /v`：列顺序随版本变、表头还会本地化，
 * 解析出来的字段随时可能错位。`Get-ScheduledTask` + `Get-ScheduledTaskInfo`
 * 输出的是对象属性，字段名与系统语言无关，代价是一次 PowerShell 冷启动。
 *
 * 冷启动 ~700ms，所以不放进 /api/state 的采集路径同步等它：
 * 采用 stale-while-revalidate —— 前台永远读到上一份快照（可能是空），
 * 后台刷新完下一轮轮询自然就有了。详情里先显示「检查中」，不会卡住整页。
 */
const { execFile } = require('node:child_process');

const TTL_MS = 30 * 1000;
const TIMEOUT_MS = 20 * 1000;
const SUPPORTED = process.platform === 'win32';

// 有谁在声明计划任务：由 state 每轮登记，仅用于知道"要查哪些名字"
const known = new Set();
const cache = { at: 0, entries: new Map(), error: '' };
let inflight = null;

function register(names) {
  let added = false;
  for (const raw of names || []) {
    const name = String(raw || '').trim();
    if (!name || known.has(name)) continue;
    known.add(name);
    added = true;
  }
  // 出现了没查过的任务名，立刻失效缓存，否则新卡片要等满 TTL 才有状态
  if (added) cache.at = 0;
}

/** 守护开关写入后同步这一条任务的状态。
 *  绝不能清空整张缓存：护盾以"任务是否存在"为唯一真源，清掉后缺失会被判成未注册，
 *  让刚开的那个又灭掉；更不能回退到清单口径，否则开一个会让清单里 27 个全亮。 */
function setExists(name, exists) {
  const key = String(name || '').trim();
  if (!key) return;
  known.add(key);
  const prev = cache.entries.get(key) || {};
  cache.entries.set(key, { ...prev, name: key, exists: Boolean(exists) });
}

function psQuote(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

function buildScript(names) {
  return [
    '$ProgressPreference = "SilentlyContinue"',
    `$names = @(${names.map(psQuote).join(',')})`,
    '$out = foreach ($n in $names) {',
    '  $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue',
    '  if (-not $t) { [pscustomobject]@{ name = $n; exists = $false }; continue }',
    '  $info = $null',
    '  try { $info = Get-ScheduledTaskInfo -TaskName $n -ErrorAction Stop } catch { }',
    "  $last = ''; $next = ''; $result = $null",
    "  if ($info) { $last = $info.LastRunTime.ToString('o'); $next = $info.NextRunTime.ToString('o'); $result = [int]$info.LastTaskResult }",
    "  $execText = (@($t.Actions | ForEach-Object { $_.Execute }) -join '; ')",
    "  $argText = (@($t.Actions | ForEach-Object { $_.Arguments }) -join '; ')",
    '  [pscustomobject]@{ name = $n; exists = $true; state = [string]$t.State; path = [string]$t.TaskPath; lastRun = $last; nextRun = $next; lastResult = $result; execute = $execText; arguments = $argText }',
    '}',
    '$out | ConvertTo-Json -Compress -Depth 4',
  ].join('\r\n');
}

function runScript(script) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error && !stdout) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function parse(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((item) => item && item.name);
}

async function refresh() {
  const names = [...known];
  if (!names.length) {
    cache.at = Date.now();
    cache.entries = new Map();
    return;
  }
  const stdout = await runScript(buildScript(names));
  const entries = new Map();
  for (const item of parse(stdout)) entries.set(item.name, item);
  cache.entries = entries;
  cache.error = '';
  cache.at = Date.now();
}

/** 业务状态：只描述"该不该亮红"，具体文案由 describe 统一给 */
function describe(info) {
  if (!info) return { stateText: '检查中', tone: 'unknown' };
  if (!info.exists) return { stateText: '未注册', tone: 'warn' };
  const labels = { Ready: '就绪', Running: '运行中', Disabled: '已禁用', Queued: '排队中', Unknown: '未知' };
  const stateText = labels[info.state] || info.state || '未知';
  // 267011 = 从未运行（刚注册、还没到点），267009 = 正在运行：两者都不是失败
  const neverRan = info.lastResult === 267011 || info.lastResult === 267009;
  const healthy = info.state !== 'Disabled' && (info.lastResult === 0 || info.lastResult === null || neverRan);
  return { stateText, tone: healthy ? 'ok' : 'warn', neverRan };
}

/** 上次执行结果：0 = 成功；267011 = 从未运行；其余给十六进制 */
function resultText(value) {
  if (value === null || value === undefined || value === '') return '—';
  const code = Number(value);
  if (!Number.isFinite(code)) return '—';
  if (code === 0) return '成功';
  if (code === 267011) return '尚未运行';
  if (code === 267009) return '正在运行';
  return `0x${(code >>> 0).toString(16)}`;
}

/**
 * 取快照：永不 await，过期就顺手在后台刷一次。
 * 非 Windows 直接返回 unsupported，让前端不渲染这块。
 */
function snapshot() {
  if (!SUPPORTED) return { supported: false, at: 0, entries: cache.entries, refreshing: false, error: '' };

  const stale = Date.now() - cache.at > TTL_MS;
  if (stale && !inflight) {
    inflight = refresh()
      .catch((error) => {
        cache.error = error.message || String(error);
        cache.at = Date.now(); // 失败也认作"刚查过"，30s 后再试，别每轮都打 PowerShell
      })
      .finally(() => {
        inflight = null;
      });
  }

  return {
    supported: true,
    at: cache.at,
    entries: cache.entries,
    refreshing: Boolean(inflight),
    error: cache.error,
  };
}

module.exports = { register, setExists, snapshot, describe, resultText };
