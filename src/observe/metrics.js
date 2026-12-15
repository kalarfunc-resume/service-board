'use strict';

/* ===== 状态历史采样（data/metrics/<本地日期>.ndjson） =====
 * 回答「过去 24h 谁掉过、掉了多久」：/api/state 只有 4s 缓存，不落库，
 * 重启一次进程历史就归零；没有历史就答不了可用率与故障时长。
 *
 * 做法刻意轻：
 *  - 平台自己每 60s 采一次 getState() 快照（采样顺带把缓存焐热，页面轮询更顺）；
 *  - 每次一行 NDJSON 追加到按天分的数据文件，零依赖、不用数据库；
 *  - 每服务只存 online 0/1 与状态码 —— 一天约 1.5MB，保留 KEEP_DAYS 天后自动删旧文件。
 *
 * 读侧 summary(hours)：
 *  - 按小时聚合出「可用率色条」（首页顶栏那条 24 格）；
 *  - 按服务统计在线率与中断段（outage = 连续 online:false 的时间区间）；
 *  - 顺带带出 CPU / 内存均值与磁盘剩余 —— 磁盘吃满是本机最常见的静默故障。
 *
 * 采样失败（getState 抛错）只跳过这一轮，绝不影响平台本身。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');
const host = require('../collect/host');

const METRICS_DIR = path.join(ROOT, 'data', 'metrics');
const INTERVAL_MS = 60 * 1000;
const KEEP_DAYS = 7;
const SUMMARY_TTL_MS = 60 * 1000;

let timer = null;
let sampling = false;
let summaryCache = { at: 0, hours: 0, value: null };

const pad = (n) => String(n).padStart(2, '0');

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 磁盘剩余（GB）：Node < 18.15 没有 statfs 时给 null，页面显示 — */
function diskFreeGB() {
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(ROOT);
    if (!st || !st.bsize || st.bavail === undefined) return null;
    return Math.round(((st.bavail * st.bsize) / 1e9) * 10) / 10;
  } catch {
    return null;
  }
}

/** 删掉 KEEP_DAYS 天前的旧数据文件（文件名即日期，按名比对即可） */
function pruneOld() {
  let names;
  try {
    names = fs.readdirSync(METRICS_DIR).filter((name) => /^\d{4}-\d{2}-\d{2}\.ndjson$/.test(name)).sort();
  } catch {
    return;
  }
  const cutoff = localDay(new Date(Date.now() - KEEP_DAYS * 24 * 3600 * 1000));
  for (const name of names) {
    if (name.slice(0, 10) < cutoff) {
      try { fs.rmSync(path.join(METRICS_DIR, name), { force: true }); } catch { /* 下轮再试 */ }
    }
  }
}

/** 采一轮并落盘；并发保护（上一轮没写完就跳过） */
async function sampleOnce() {
  if (sampling) return;
  sampling = true;
  try {
    const { getState } = require('./state');
    const state = await getState();
    const hw = await host.sample().catch(() => null);
    const services = {};
    let up = 0;
    let total = 0;
    for (const service of state.services || []) {
      if (service.planned) continue; // 规划中的没有进程，不参与可用率
      const online = service.online ? 1 : 0;
      services[service.id] = online;
      total += 1;
      up += online;
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      up,
      total,
      cpu: hw && hw.cpu ? hw.cpu.percent : null,
      mem: hw && hw.memory ? hw.memory.percent : null,
      diskFreeGB: diskFreeGB(),
      services,
    });
    fs.mkdirSync(METRICS_DIR, { recursive: true });
    fs.appendFileSync(path.join(METRICS_DIR, `${localDay()}.ndjson`), `${line}\n`, 'utf8');
    pruneOld();
  } catch {
    /* 采样失败跳过这一轮 */
  } finally {
    sampling = false;
  }
}

function readSamples(hours) {
  const since = Date.now() - hours * 3600 * 1000;
  const rows = [];
  // 最多读「昨天 + 今天」两份文件（hours 最大也就 24×7，超长窗口按天扩展）
  const days = Math.min(Math.ceil(hours / 24) + 1, KEEP_DAYS);
  for (let back = days - 1; back >= 0; back -= 1) {
    const file = path.join(METRICS_DIR, `${localDay(new Date(Date.now() - back * 24 * 3600 * 1000))}.ndjson`);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (Date.parse(row.at) >= since) rows.push(row);
      } catch { /* 坏行跳过 */ }
    }
  }
  return rows;
}

function toneOf(ratio) {
  if (ratio === null) return 'none';
  if (ratio >= 0.995) return 'ok';
  if (ratio >= 0.9) return 'warn';
  return 'err';
}

/**
 * 可用率摘要。
 * @returns {Promise<object>} buckets（按小时，新的在右）/ services / host / ratioText
 */
async function summary(hours = 24) {
  const wanted = Math.min(Math.max(Number(hours) || 24, 1), 24 * KEEP_DAYS);
  if (summaryCache.value && summaryCache.hours === wanted && Date.now() - summaryCache.at < SUMMARY_TTL_MS) {
    return summaryCache.value;
  }
  const rows = readSamples(wanted);
  const now = Date.now();

  // ---- 按小时分桶：ratio = 平均在线数 / 平均服务数（缺样本的桶 ratio=null，画成空格）----
  const bucketMap = new Map();
  for (const row of rows) {
    const at = new Date(row.at);
    const key = `${localDay(at)} ${pad(at.getHours())}:00`;
    const bucket = bucketMap.get(key) || { at: key, up: 0, total: 0, samples: 0 };
    bucket.up += Number(row.up) || 0;
    bucket.total += Number(row.total) || 0;
    bucket.samples += 1;
    bucketMap.set(key, bucket);
  }
  const buckets = [...bucketMap.values()].map((bucket) => {
    const ratio = bucket.samples ? (bucket.total ? bucket.up / bucket.total : null) : null;
    return {
      at: bucket.at,
      samples: bucket.samples,
      ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
      ratioText: ratio === null ? '无样本' : `${Math.round(ratio * 1000) / 10}%`,
      tone: toneOf(ratio),
      title: `${bucket.at} · 平均 ${bucket.total ? (bucket.up / bucket.samples).toFixed(1) : '—'}/${bucket.total ? (bucket.total / bucket.samples).toFixed(1) : '—'} 在线 · ${bucket.ratioText}`,
    };
  });

  // ---- 按服务：在线率 + 最近一次掉线/恢复 + 中断段（最多列 5 段）----
  const perService = new Map();
  for (const row of rows) {
    const services = row.services || {};
    const at = Date.parse(row.at);
    for (const [id, online] of Object.entries(services)) {
      const entry = perService.get(id) || { id, samples: 0, online: 0, lastUpAt: null, lastDownAt: null, outages: [], openSince: null };
      entry.samples += 1;
      if (online) {
        entry.online += 1;
        entry.lastUpAt = at;
        if (entry.openSince !== null) {
          entry.outages.push({ from: entry.openSince, to: at, minutes: Math.round((at - entry.openSince) / 60000) });
          entry.openSince = null;
        }
      } else {
        entry.lastDownAt = at;
        if (entry.openSince === null) entry.openSince = at;
      }
      perService.set(id, entry);
    }
  }
  // 样本按时间序读入，行序本身就是时间序，无需再排序
  const services = [...perService.values()].map((entry) => {
    // 窗口结束时仍在中断中的段收尾为"至今"
    if (entry.openSince !== null) {
      entry.outages.push({ from: entry.openSince, to: null, minutes: Math.round((now - entry.openSince) / 60000) });
      entry.openSince = null;
    }
    const ratio = entry.samples ? entry.online / entry.samples : null;
    const fmt = (at) => {
      if (!at) return null;
      const d = new Date(at);
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    return {
      id: entry.id,
      samples: entry.samples,
      ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
      ratioText: ratio === null ? '—' : `${Math.round(ratio * 1000) / 10}%`,
      lastUpText: fmt(entry.lastUpAt),
      lastDownText: fmt(entry.lastDownAt),
      outages: entry.outages.slice(-5).map((outage) => ({
        fromText: fmt(outage.from),
        toText: outage.to === null ? '至今' : fmt(outage.to),
        minutes: outage.minutes,
      })),
    };
  }).sort((a, b) => (a.ratio ?? 1) - (b.ratio ?? 1) || a.id.localeCompare(b.id));

  // ---- 主机：均值 + 磁盘用最新一个非空值 ----
  let cpuAvg = null;
  let memAvg = null;
  let disk = null;
  if (rows.length) {
    const withCpu = rows.filter((row) => row.cpu !== null && row.cpu !== undefined);
    const withMem = rows.filter((row) => row.mem !== null && row.mem !== undefined);
    if (withCpu.length) cpuAvg = Math.round((withCpu.reduce((s, r) => s + r.cpu, 0) / withCpu.length) * 10) / 10;
    if (withMem.length) memAvg = Math.round((withMem.reduce((s, r) => s + r.mem, 0) / withMem.length) * 10) / 10;
    for (let i = rows.length - 1; i >= 0 && disk === null; i -= 1) disk = rows[i].diskFreeGB ?? null;
  }

  // 整体口径：全部样本里在线的占比
  const totalSamples = rows.reduce((s, r) => s + (Number(r.total) || 0), 0);
  const totalUp = rows.reduce((s, r) => s + (Number(r.up) || 0), 0);
  const ratio = totalSamples ? totalUp / totalSamples : null;
  const value = {
    hours: wanted,
    since: rows.length ? rows[0].at : null,
    generatedAt: new Date().toISOString(),
    ratio,
    ratioText: ratio === null ? '无样本' : `${Math.round(ratio * 1000) / 10}%`,
    buckets,
    services,
    host: { cpuAvg, memAvg, diskFreeGB: disk },
  };
  summaryCache = { at: Date.now(), hours: wanted, value };
  return value;
}

/** 启动定时采样：server.js 调一次；句柄 unref，不阻止进程退出 */
function start() {
  if (timer) return;
  // 启动后先给 getState 预热留 5s，再采第一份
  const first = setTimeout(() => { sampleOnce().catch(() => {}); }, 5000);
  if (first.unref) first.unref();
  timer = setInterval(() => { sampleOnce().catch(() => {}); }, INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { METRICS_DIR, INTERVAL_MS, KEEP_DAYS, sampleOnce, summary, start, stop };
