'use strict';

/* ===== 能力资产配置（MCP / Skills）=====
 * 真源在 data/assets/{mcp,skills}.json，按服务 id 索引。服务卡只管注册发现，不再承载这两类字段。
 * 这里是唯一读入口：catalog 归一化、资产页扫描、mcp.js 生成脚本都走它，避免三处各读一份口径漂移。
 *
 * MCP 配置原文保持服务卡时期的字段（server/transport/command/args/tools/hint/note），
 * 归一化仍由 src/services/mcp.js 负责，本模块只做"按 id 取原文"。
 */
const fs = require('node:fs');
const localpath = require('../core/localpath');

const ASSETS_DIR = localpath.resolveDir('data/assets');
const FILES = { mcp: 'mcp.json', skills: 'skills.json' };

function readMap(kind) {
  const file = localpath.resolve(`data/assets/${FILES[kind] || FILES.mcp}`);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed.services === 'object' && !Array.isArray(parsed.services)
      ? parsed.services : {};
  } catch {
    return {};
  }
}

/** 按服务 id 取 MCP 原文；没有登记返回 null。 */
function mcpOf(id) {
  return readMap('mcp')[id] || null;
}

/** 按服务 id 取 skills 原文；没有登记返回空数组。 */
function skillsOf(id) {
  const value = readMap('skills')[id];
  return Array.isArray(value) ? value : [];
}

/** 全量：资产页 MCP 清单用。 */
function allMcp() {
  return readMap('mcp');
}

module.exports = { ASSETS_DIR, readMap, mcpOf, skillsOf, allMcp };
