'use strict';

/* ===== 能力登记（非侵入式）：发现结果落盘 + ignore / additional 覆盖 =====
 * 每个服务一份 data/services/_capabilities/<id>.json：
 *   {
 *     "discovered":  { "mcp": {...}|null, "skills": [{id,name,description,version,dir}] },
 *     "ignore":      { "mcp": false, "skills": ["skill-id"] },
 *     "additional":  { "mcp": {...}|null, "skills": [...] }
 *   }
 * 生效值 = (discovered 去掉 ignore) ∪ additional；mcp 的 additional 非空则整体替代。
 *
 * 设计要点：
 *  - 项目侧是声明源，这里只是「ServiceBoard 侧的登记镜像」；发现可重跑，不覆盖手工覆盖项。
 *  - 没登记文件的服务回退到 data/assets/mcp.json（兼容尚未迁移的旧数据），不丢能力。
 *  - 写盘只动 _capabilities 目录，绝不改项目代码，也绝不改服务卡。
 */
const fs = require('node:fs');
const localpath = require('../core/localpath');
const { discover, liveProbe } = require('./discover');
// 旧能力配置只用于补 note：项目侧的 MCP 约定位置没有 note 字段，而人工文案写在 mcp.json 里。
// 发现结果仍以项目为准；这里只在发现值缺 note 时兜底，不反过来覆盖项目。
const assetConfig = require('./config');

const CAP_DIR = localpath.resolveDir('data/services/_capabilities');
const CAP_WRITE_DIR = localpath.localOf('data/services/_capabilities');

function capRel(id) {
  return `data/services/_capabilities/${String(id).replace(/[^\w.-]/g, '_')}.json`;
}

/** 读：本地覆盖优先，仓库内同名文件仅作模板兜底 */
function capFile(id) {
  return localpath.resolve(capRel(id));
}

/** 写：只落 data/ */
function writeCapFile(id) {
  return localpath.writable(capRel(id));
}

/** 读单个服务的能力文件；不存在或损坏返回 null（不抛错，不让一张坏卡拖垮整页） */
function read(id) {
  try {
    return JSON.parse(fs.readFileSync(capFile(id), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function emptyRecord() {
  return {
    discovered: { mcp: null, skills: [] },
    ignore: { mcp: false, skills: [] },
    additional: { mcp: null, skills: [] },
  };
}

/** 规整用户提交的覆盖配置：只认白名单字段，避免脏数据进盘 */
function normalizeOverrides(input) {
  const ignore = (input && input.ignore) || {};
  const additional = (input && input.additional) || {};
  return {
    ignore: {
      mcp: ignore.mcp === true,
      skills: Array.isArray(ignore.skills) ? ignore.skills.map(String).filter(Boolean) : [],
    },
    additional: {
      mcp: additional.mcp && typeof additional.mcp === 'object' && !Array.isArray(additional.mcp)
        ? additional.mcp : null,
      skills: Array.isArray(additional.skills) ? additional.skills : [],
    },
  };
}

/** 写覆盖配置：保留已发现的 discovered，只更新 ignore / additional */
function saveOverrides(id, input, options) {
  const current = read(id) || emptyRecord();
  const record = { ...current, ...normalizeOverrides(input) };
  fs.mkdirSync(CAP_WRITE_DIR, { recursive: true });
  fs.writeFileSync(writeCapFile(id), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

/**
 * 发现并落盘：扫项目约定位置，把候选写进每个有发现的服务文件。
 * 只覆盖 discovered，保留用户已有的 ignore / additional。
 * options.live=true 时对每个发现的 MCP 追加一次可选活探测（见 discover.liveProbe）：
 *   探到 → 用活清单填充 tools、标 live:true + drift（与静态差集），静态清单留档到 staticTools；
 *   探不到（服务没起 / 超时 / 报错）→ live:false，静态 tools 原样保留。默认关，探测失败绝不阻断发现。
 * 返回 { discovered:[{id,mcp,skills}], kept, total }。
 */
async function discoverAndSave(options, only) {
  const all = discover(options);
  const legacy = assetConfig.allMcp();
  // 发现范围 = 项目扫到的服务 ∪ 旧 mcp.json 里已登记的服务。
  // 后者（如 DataService 的 tools 写在 JS 模块里、Wiki 落在别的项目下）发现不到时，
  // 用旧声明作基线，保证迁移零丢失；用户可在能力文件里 ignore / additional 覆盖。
  const scope = { ...all };
  for (const id of Object.keys(legacy)) {
    if (!scope[id]) scope[id] = { mcp: null, skills: [], sources: ['legacy:mcp.json'] };
  }
  const ids = only && only.length
    ? only.filter((id) => scope[id])
    : Object.keys(scope);
  fs.mkdirSync(CAP_WRITE_DIR, { recursive: true });
  const written = [];
  for (const id of ids) {
    const found = scope[id];
    const current = read(id) || emptyRecord();
    let mcp = found.mcp ? { ...found.mcp } : null;
    if (!mcp && legacy[id]) mcp = { ...legacy[id] };
    // 项目侧的 tools.json / example.json 无 note 约定；沿用旧配置里的人工说明，避免发现后丢失
    if (mcp && !mcp.note && legacy[id] && legacy[id].note) mcp.note = legacy[id].note;
    // 部分服务（Python / exe / 跨项目 server）没有 tools.json，项目侧发现不到工具清单；
    // 沿用旧登记的 tools，避免发现后工具数归零。一旦项目补上 tools.json，发现值会自然覆盖它。
    if (mcp && (!mcp.tools || !mcp.tools.length) && legacy[id] && Array.isArray(legacy[id].tools)) {
      mcp.tools = legacy[id].tools.map(String);
    }
    // 可选活探测：只有开关打开且有 mcp 时才 spawn / fetch；探不到就回落静态，绝不抛。
    if (options && options.live && mcp) {
      let probe = null;
      try {
        probe = await liveProbe(mcp, options);
      } catch {
        probe = null;
      }
      mcp = probe
        ? { ...mcp, staticTools: mcp.tools || [], ...probe }
        : { ...mcp, live: false };
    }
    const record = {
      discovered: {
        mcp,
        skills: Array.isArray(found.skills) ? found.skills : [],
      },
      ignore: current.ignore || { mcp: false, skills: [] },
      additional: current.additional || { mcp: null, skills: [] },
      discoveredAt: new Date().toISOString(),
      sources: found.sources || [],
      projectsRoot: options.projectsRoot,
    };
    fs.writeFileSync(writeCapFile(id), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    written.push({ id, mcp: Boolean(record.discovered.mcp), skills: record.discovered.skills.length });
  }
  return { discovered: written, total: Object.keys(all).length };
}

/** 生效值：发现项应用 ignore，再叠加 additional */
function effective(id) {
  const record = read(id);
  if (!record) return null;
  const discovered = record.discovered || {};
  const ignore = record.ignore || {};
  const additional = record.additional || {};
  const mcp = additional.mcp || (ignore.mcp ? null : (discovered.mcp || null));
  const ignored = new Set(Array.isArray(ignore.skills) ? ignore.skills : []);
  const skills = [
    ...(Array.isArray(discovered.skills) ? discovered.skills : []).filter((s) => !ignored.has(s.id || s)),
    ...(Array.isArray(additional.skills) ? additional.skills : []),
  ];
  return { mcp, skills };
}

/** 列全部登记文件（页面清单用）：{ id, hasMcp, skillCount, overridden, discoveredAt } */
function list() {
  let files = [];
  try {
    files = fs.readdirSync(CAP_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return files.map((name) => {
    const id = name.slice(0, -5);
    const record = read(id) || {};
    return {
      id,
      hasMcp: Boolean((record.discovered || {}).mcp),
      skillCount: ((record.discovered || {}).skills || []).length,
      overridden: Boolean(((record.ignore || {}).mcp) || ((record.additional || {}).mcp)
        || ((record.ignore || {}).skills || []).length || ((record.additional || {}).skills || []).length),
      discoveredAt: record.discoveredAt || '',
    };
  }).sort((a, b) => a.id.localeCompare(b.id, 'zh'));
}

module.exports = { CAP_DIR, read, effective, list, discoverAndSave, saveOverrides, normalizeOverrides, emptyRecord };
