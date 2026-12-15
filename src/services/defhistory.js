'use strict';

/* ===== 服务卡变更历史（data/history/services/<id>/） =====
 * 回答「这张卡被谁改成什么样、能不能改回去」：
 *  - servicedefs 每次写盘（update / remove / restore）前，把**变更前的文件全文**存一份快照；
 *  - 回滚 = 取某个快照的内容重写回 data/services/<id>.json（写前同样先存快照，回滚本身也可撤销）；
 *  - 每服务最多留 KEEP 份，超出删最旧的——历史是排障兜底，不是归档系统。
 *
 * 为什么存全文而不是 diff：
 *   快照要能独立恢复（不依赖上一份还在），而 diff 链一环断了整条链就废了。
 *   单份卡片就几 KB，全文快照的体积代价可以忽略。
 *
 * data/history/ 整目录是生成物，已 gitignore；删掉不影响平台运行。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');

const HISTORY_DIR = path.join(ROOT, 'data', 'history', 'services');
const KEEP = 20;
const VERSION_RE = /^\d{8}-\d{6}-\d{3}(-\d)?$/;

function dirOf(id) {
  return path.join(HISTORY_DIR, String(id));
}

/** 本地时间戳做版本号：20261114-164012-123（同毫秒撞车时追加序号） */
function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function prune(id) {
  const dir = dirOf(id);
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => VERSION_RE.test(name)).sort();
  } catch {
    return;
  }
  // 文件名即时间序：旧的在前，超出 KEEP 的删掉
  for (const name of names.slice(0, Math.max(0, names.length - KEEP))) {
    try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* 留着也无妨 */ }
  }
}

/**
 * 保存一份"变更前"快照。text 是文件原样全文（不 parse，坏 JSON 也能留证）。
 * @returns {{ version: string } | null} 失败返回 null（历史是旁路，不能挡住真正的写盘）
 */
function saveBefore(id, text, { action = 'update', by = 'board' } = {}) {
  const dir = dirOf(id);
  let version = stamp();
  try {
    fs.mkdirSync(dir, { recursive: true });
    while (fs.existsSync(path.join(dir, `${version}.json`))) {
      version = `${version}-${Math.floor(Math.random() * 9) + 2}`;
      if (version.length > 40) return null;
    }
    fs.writeFileSync(path.join(dir, `${version}.json`), JSON.stringify({
      id: String(id),
      version,
      at: new Date().toISOString(),
      action,
      by,
      // content 是**原样文本**：恢复时按它重写，不经过任何归一化
      content: String(text ?? ''),
    }, null, 2), 'utf8');
  } catch {
    return null;
  }
  prune(id);
  return { version };
}

/** 某服务的版本列表，新的在前 */
function list(id) {
  const dir = dirOf(id);
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => VERSION_RE.test(name)).sort().reverse();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      out.push({
        version: raw.version || name.replace(/\.json$/, ''),
        at: raw.at || '',
        action: raw.action || '',
        by: raw.by || '',
        bytes: Buffer.byteLength(String(raw.content || ''), 'utf8'),
      });
    } catch {
      out.push({ version: name.replace(/\.json$/, ''), at: '', action: '损坏的快照', by: '', bytes: 0 });
    }
  }
  return out;
}

/** 读一份快照；不存在返回 null */
function read(id, version) {
  if (!VERSION_RE.test(String(version))) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dirOf(id), `${version}.json`), 'utf8'));
    return {
      id: String(id),
      version: raw.version || String(version),
      at: raw.at || '',
      action: raw.action || '',
      by: raw.by || '',
      content: String(raw.content ?? ''),
    };
  } catch {
    return null;
  }
}

module.exports = { HISTORY_DIR, KEEP, saveBefore, list, read };
