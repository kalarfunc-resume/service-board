'use strict';

/**
 * 服务卡路径边界：只允许工程根（_meta.json 的 projectsRoot）与环境根内的路径。
 *
 * 为什么需要它：服务卡里的 control.start.script 会被 PowerShell 直接执行，
 * logs[].path 会被 tail 读取，port.file / extraFields[].file 会被写入。
 * 这些字段原来只校验「是不是字符串」，等于把任意文件读写能力开放给了写接口。
 *
 * 允许的根：
 *  - 读/写类字段（logs[].path、port.file、extraFields[].file、dependencyFiles[].file）：
 *    projectsRoot（默认 {{PROJECTS_ROOT}}）或 _meta.json 的 envRoots（默认 {{ENV_ROOT}}）。
 *  - **可执行字段**（control.start/stop/restart.script）：只允许
 *    ① 平台自己的脚本目录（本仓库根，所有 run-*.ps1 / scripts/ 都在这）；
 *    ② 该服务自己的 workDir。
 *    不能指向别的工程、也不能指向 {{ENV_ROOT}} —— 那两处只要能写文件就能变成执行入口。
 * 不允许 UNC；已存在的文件用 realpath 校验，防止 junction/symlink 跳出根。
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');
const ROOT = require('../core/root');
const localpath = require('../core/localpath');

const META_FILE = localpath.resolve('data/services/_meta.json');
const DEFAULT_ENV_ROOTS = ['{{ENV_ROOT}}'];
const ROOT_TTL_MS = 10_000;

let rootCache = { value: null, at: 0 };

function envRoots() {
  const now = Date.now();
  if (rootCache.value && now - rootCache.at < ROOT_TTL_MS) return rootCache.value;
  let value = DEFAULT_ENV_ROOTS;
  try {
    const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (Array.isArray(meta.envRoots)) {
      const clean = meta.envRoots.filter((item) => typeof item === 'string' && item.trim());
      if (clean.length) value = clean;
    }
  } catch {
    // 读不到就用默认根，不阻断服务加载
  }
  rootCache = { value, at: now };
  return value;
}

function allowedRoots() {
  return [...new Set([paths.projectsRoot(), ...envRoots()])];
}

function isWithin(file, root) {
  const rel = path.relative(
    path.resolve(root).toLowerCase(),
    path.resolve(file).toLowerCase(),
  );
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function realOrResolve(file) {
  const abs = path.resolve(file);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * @returns {string|null} 错误文案；通过返回 null
 */
function checkPath(file, label) {
  if (typeof file !== 'string' || !file.trim()) return null;
  if (/^\\\\/.test(file.trim())) {
    return `${label} 不允许 UNC 路径：${file}`;
  }
  const abs = realOrResolve(file);
  const roots = allowedRoots();
  if (!roots.some((root) => isWithin(abs, root))) {
    return `${label} 不在允许的工程/环境根内（${roots.join(' / ')}）：${file}`;
  }
  return null;
}

/**
 * 可执行脚本的边界（比读/写更严）：平台脚本目录 ∪ 该服务 workDir。
 *
 * 为什么不用 projectsRoot：45 张卡的启动脚本全在平台仓库根下（run-*.ps1），
 * 收紧到"只在 workDir 内"会把整张清单打死；但放开到 projectsRoot 又等于
 * 允许指向 {{PROJECTS_ROOT}} 下任意工程的任意 .ps1。取中间：平台自己的脚本 + 服务自己的目录。
 * envRoots（{{ENV_ROOT}}）不再算可执行根——那里放的是数据库/缓存，写进去一个脚本不该能被执行。
 *
 * @returns {string|null} 错误文案；通过返回 null
 */
function checkScriptPath(file, label, workDir) {
  if (typeof file !== 'string' || !file.trim()) return null;
  if (/^\\\\/.test(file.trim())) return `${label} 不允许 UNC 路径：${file}`;
  const abs = realOrResolve(file);
  const roots = [ROOT];
  if (workDir) roots.push(workDir);
  if (!roots.some((root) => isWithin(abs, root))) {
    return `${label} 必须落在平台脚本目录（${ROOT}）或该服务 workDir（${workDir || '未登记'}）内：${file}`;
  }
  return null;
}

/** 服务卡里的相对路径按 workDir（没有则 projectsRoot）解析 */
function resolveInService(value, workDir) {
  if (typeof value !== 'string') return value;
  return paths.resolve(value, workDir || paths.projectsRoot());
}

/**
 * 校验即将落盘的服务卡。raw 可以带相对路径；内部先按 catalog 的同一套规则归一化。
 * @returns {string[]} 错误列表
 */
function validateServicePaths(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const normalized = paths.normalizeRaw(raw);
  const errors = [];
  const add = (file, label) => {
    const error = checkPath(file, label);
    if (error) errors.push(error);
  };

  const workDir = normalized.workDir || '';
  const serviceDir = workDir || paths.projectsRoot();
  if (workDir) add(workDir, 'workDir');

  for (const action of ['start', 'stop', 'restart']) {
    const spec = normalized.control && normalized.control[action];
    if (spec && typeof spec === 'object' && spec.script) {
      const error = checkScriptPath(spec.script, `control.${action}.script`, workDir);
      if (error) errors.push(error);
    }
  }

  for (const item of Array.isArray(normalized.logs) ? normalized.logs : []) {
    if (item && typeof item === 'object' && item.path) add(item.path, 'logs[].path');
  }

  if (normalized.port && normalized.port.file) add(normalized.port.file, 'port.file');

  for (const item of Array.isArray(raw.extraFields) ? raw.extraFields : []) {
    if (item && typeof item === 'object' && item.file) {
      add(resolveInService(item.file, serviceDir), 'extraFields[].file');
    }
  }

  for (const item of Array.isArray(normalized.dependencyFiles) ? normalized.dependencyFiles : []) {
    if (item && typeof item === 'object' && item.file) add(item.file, 'dependencyFiles[].file');
  }

  if (raw.mcp && typeof raw.mcp === 'object' && raw.mcp.command) {
    add(resolveInService(raw.mcp.command, serviceDir), 'mcp.command');
  }

  return errors;
}

module.exports = { checkPath, checkScriptPath, validateServicePaths, allowedRoots, envRoots };
