#!/usr/bin/env node
'use strict';

/**
 * 接口骨架快照（重构护栏，判据见 docs/architecture.md）。
 *
 * 只抓**结构**，不抓数值：重构前后「端点还在、字段没少、id 清单没变」必须成立；
 * 时间戳 / 内存 / 端口 / pid 这些每次都变的东西不进快照，否则 diff 永远是噪音。
 *
 * 用法（板子在 9000 上跑着时用）：
 *   node scripts/tools/snapshot-api.js --save before      # 存基线 → data/run/snapshots/before.json
 *   node scripts/tools/snapshot-api.js --diff before      # 与基线比，有差异退出码 1
 *   node scripts/tools/snapshot-api.js --save after --quiet
 *
 * 退出码：0 = 无差异；1 = 有差异（或抓取失败）。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const localpath = require('../../src/core/localpath');
const SNAP_DIR = path.join(ROOT, 'data', 'run', 'snapshots');

const ENDPOINTS = [
  '/api/state',
  '/api/board',
  '/api/catalog',
  '/api/graph',
  '/api/host',
  '/api/ports',
  '/api/deps',
  '/api/metrics/uptime',
  '/api/logs',
  '/api/logrules',
  '/api/events',
  '/api/services',
  '/api/models',
  '/api/packages',
  '/api/registry/cards',
];

// 页面只比"还在不在 + 结构标记数量"，不比字节数（页面里有时间戳会飘）
const PAGES = ['/', '/registry', '/logs', '/deps', '/events'];
const PAGE_MARKERS = [/<article/g, /data-id="/g, /<tr\b/g, /<section/g];

const args = process.argv.slice(2);
const quiet = args.includes('--quiet');
const saveIndex = args.indexOf('--save');
const diffIndex = args.indexOf('--diff');
const saveName = saveIndex >= 0 ? (args[saveIndex + 1] || '').trim() : '';
const diffName = diffIndex >= 0 ? (args[diffIndex + 1] || '').trim() : '';

function boardBase() {
  let port = 9000;
  try {
    const cfg = JSON.parse(fs.readFileSync(localpath.resolve('config/board.json'), 'utf8').replace(/^\uFEFF/, ''));
    port = Number(cfg.port) || port;
  } catch {
    /* 缺配置就用端口契约默认值 */
  }
  return `http://127.0.0.1:${port}`;
}

/**
 * 类型骨架：对象 → 键集合（键排序），数组 → 只保留首个元素的骨架（不记长度，
 * 长度会随运行时间变），标量 → 类型名。深度 3 层足够区分"字段没少"。
 */
function skeleton(value, depth = 0) {
  if (value === null) return 'null';
  // 数组一律折叠成 'array'，不记长度也不记元素骨架：
  // 长度随采集变化（warnings 今天有空、明天有一条），元素骨架又会因为"空 vs 非空"翻转
  // ——这类差异全是运行时数据，进快照只会训练出"忽略 diff"的坏习惯。
  if (Array.isArray(value)) return 'array';
  if (typeof value !== 'object') return typeof value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = depth >= 2 ? typeof value[key] : skeleton(value[key], depth + 1);
  }
  return out;
}

/** 配置驱动的 id 清单：这些来自数据文件，重构不该改变它们 */
const ID_EXTRACTORS = {
  '/api/catalog': (body) => (body.services || []).map((item) => item.id).sort(),
  '/api/services': (body) => (body.services || []).map((item) => item.id).sort(),
  '/api/state': (body) => (body.services || []).map((item) => item.id).sort(),
  '/api/graph': (body) => (body.nodes || []).map((item) => item.id).sort(),
  '/api/deps': (body) => (body.services || []).map((item) => item.id).sort(),
  '/api/registry/cards': (body) => (body.cards || []).map((item) => item.id).sort(),
};

async function capture() {
  const base = boardBase();
  const out = { base, takenAt: new Date().toISOString(), endpoints: {}, pages: {} };

  for (const endpoint of ENDPOINTS) {
    try {
      const response = await fetch(`${base}${endpoint}`, { redirect: 'manual' });
      const text = await response.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      const pick = ID_EXTRACTORS[endpoint];
      // 降级态（依赖的外部服务没起，例如模型网关离线时的 /api/models）只记"当时不可用"：
      // 它在两个时刻之间翻转是环境问题，不是重构问题，所以只报 warning、不判差异。
      const degraded = response.status >= 500 || (body && body.ok === false);
      out.endpoints[endpoint] = {
        status: response.status,
        degraded: Boolean(degraded),
        skeleton: degraded ? null : (body ? skeleton(body) : `(非 JSON，${text.length} 字节)`),
        ids: !degraded && pick && body ? pick(body) : null,
      };
    } catch (error) {
      out.endpoints[endpoint] = { status: 0, error: error.message };
    }
  }

  for (const page of PAGES) {
    try {
      const response = await fetch(`${base}${page}`);
      const html = await response.text();
      out.pages[page] = {
        status: response.status,
        markers: PAGE_MARKERS.map((re) => (html.match(re) || []).length),
      };
    } catch (error) {
      out.pages[page] = { status: 0, error: error.message };
    }
  }

  return out;
}

function walkDiff(a, b, at, out) {
  if (a === b) return;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    out.push(`${at}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
    return;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of [...keys].sort()) {
    if (!(key in a)) {
      out.push(`${at}.${key}: (新增) ${JSON.stringify(b[key])}`);
      continue;
    }
    if (!(key in b)) {
      out.push(`${at}.${key}: (缺失) ${JSON.stringify(a[key])}`);
      continue;
    }
    walkDiff(a[key], b[key], `${at}.${key}`, out);
  }
}

function diff(before, after) {
  const lines = [];
  const warnings = [];
  const beforeEp = before.endpoints || {};
  const afterEp = after.endpoints || {};
  for (const endpoint of new Set([...Object.keys(beforeEp), ...Object.keys(afterEp)])) {
    const a = beforeEp[endpoint];
    const b = afterEp[endpoint];
    if (!a || !b) {
      lines.push(`endpoints.${endpoint}: ${a ? '(缺失)' : '(新增)'}`);
      continue;
    }
    if (a.degraded || b.degraded) {
      // 可用性翻转（外部服务离线）只提示，不判失败
      if (a.degraded !== b.degraded) {
        warnings.push(`endpoints.${endpoint}: 可用性变化 ${a.status} -> ${b.status}（外部依赖，不计差异）`);
      }
      continue;
    }
    walkDiff({ status: a.status, skeleton: a.skeleton, ids: a.ids },
      { status: b.status, skeleton: b.skeleton, ids: b.ids }, `endpoints.${endpoint}`, lines);
  }
  walkDiff(before.pages || {}, after.pages || {}, 'pages', lines);
  return { lines, warnings };
}

function fileOf(name) {
  return path.join(SNAP_DIR, `${name.replace(/[^\w.-]/g, '_')}.json`);
}

(async () => {
  fs.mkdirSync(SNAP_DIR, { recursive: true });

  if (diffName) {
    const beforeFile = fileOf(diffName);
    if (!fs.existsSync(beforeFile)) {
      console.error(`[snapshot] 找不到基线：${beforeFile}（先 --save ${diffName}）`);
      process.exit(1);
    }
    const before = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
    const after = await capture();
    const { lines, warnings } = diff(before, after);
    for (const warning of warnings) console.error(`  ⚠ ${warning}`);
    if (!lines.length) {
      console.log(`[snapshot] 与基线 ${diffName} 一致（${Object.keys(after.endpoints).length} 个端点 / ${Object.keys(after.pages).length} 个页面）`);
      if (saveName) fs.writeFileSync(fileOf(saveName), `${JSON.stringify(after, null, 2)}\n`, 'utf8');
      return;
    }
    console.error(`[snapshot] 与基线 ${diffName} 有 ${lines.length} 处差异：`);
    for (const line of lines) console.error(`  ${line}`);
    process.exit(1);
  }

  const snapshot = await capture();
  // 降级态（外部依赖离线）不算抓取失败，它已经是快照里被认可的一种状态
  const failed = Object.entries(snapshot.endpoints).filter(([, item]) => item.status !== 200 && !item.degraded);
  if (!quiet) {
    for (const [endpoint, item] of Object.entries(snapshot.endpoints)) {
      console.log(`  ${String(item.status).padStart(3)}  ${endpoint}${item.ids ? `  ids=${item.ids.length}` : ''}`);
    }
    for (const [page, item] of Object.entries(snapshot.pages)) {
      console.log(`  ${String(item.status).padStart(3)}  ${page}  markers=${(item.markers || []).join('/')}`);
    }
  }
  if (!saveName) {
    console.log('[snapshot] 只抓不存；要留基线加 --save <名字>');
    return;
  }
  const target = fileOf(saveName);
  fs.writeFileSync(target, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`[snapshot] 已保存 ${path.relative(ROOT, target)}`);
  if (failed.length) {
    console.error(`[snapshot] 抓取失败：${failed.map(([endpoint]) => endpoint).join(', ')}`);
    process.exit(1);
  }
})().catch((error) => {
  console.error('[snapshot] 失败：', error && error.message ? error.message : error);
  process.exit(1);
});
