'use strict';

/**
 * 服务卡路径解析层（docs/project-layout.md §3）。**唯一入口**：
 * catalog 在 normalizeService 之前调一次 normalizeRaw，之后所有读取方
 * （envfile 读端口、control 起停、日志页、依赖审计、MCP 启动）拿到的都是绝对路径。
 *
 * 约定：
 *   - 绝对路径（盘符 / UNC / path.isAbsolute）原样保留 —— 老的 54 张卡不动也照常工作；
 *   - 其它一律视为 **相对工程根**（workDir），未声明 workDir 时相对 projectsRoot；
 *   - `mcp.args` 与 `control.*.args` 是命令行参数，**不解析**（`-y` 不能被拼成路径）。
 *
 * projectsRoot 的真源是 `data/services/_meta.json` 的 projectsRoot（换盘/改根只改这一处）。
 */

const fs = require('node:fs');
const path = require('node:path');
const localpath = require('../core/localpath');

const META_FILE = localpath.resolve('data/services/_meta.json');
const DEFAULT_ROOT = '{{PROJECTS_ROOT}}';
const ROOT_TTL_MS = 10_000;
const CONTROL_ACTIONS = ['start', 'stop', 'restart'];
// 注意：installPath 是给人看的"安装位置"描述（可能是
// "WSL2 · Ubuntu 24.04（{{WSL_ROOT}}\...）" 这种文本），当路径拼接会直接破坏它，所以不解析。
// workDir 也只在下面单独处理一次——放进通用循环会以它自己为 base 再拼一遍。

let rootCache = { value: DEFAULT_ROOT, at: 0 };

function projectsRoot() {
  const now = Date.now();
  if (now - rootCache.at < ROOT_TTL_MS) return rootCache.value;
  let value = DEFAULT_ROOT;
  try {
    const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof meta.projectsRoot === 'string' && meta.projectsRoot.trim()) {
      value = meta.projectsRoot.trim();
    }
  } catch {
    // 读不到就用默认根，不阻断加载
  }
  rootCache = { value, at: now };
  return value;
}

function isAbsoluteLike(value) {
  return path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

/** 相对 → 绝对（相对 root）；绝对原样返回 */
function resolve(value, root) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || isAbsoluteLike(text)) return value;
  return path.resolve(root, text);
}

/**
 * 把一张原始服务卡里的路径字段归一化成绝对路径。
 * @param {object} raw 原始服务卡（data/services/*.json 或运行期登记卡）
 * @param {string} [rootOverride] 一般不用传，默认读 _meta.json
 */
function normalizeRaw(raw, rootOverride) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const root = rootOverride || projectsRoot();
  const out = { ...raw };

  // workDir 相对 projectsRoot，其余路径相对 workDir
  const workDir = raw.workDir ? resolve(raw.workDir, root) : raw.workDir;
  if (raw.workDir) out.workDir = workDir;
  const base = workDir || root;

  if (raw.port && typeof raw.port === 'object' && typeof raw.port.file === 'string' && raw.port.file.trim()) {
    out.port = { ...raw.port, file: resolve(raw.port.file, base) };
  }

  if (Array.isArray(raw.logs)) {
    out.logs = raw.logs.map((item) => (
      item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()
        ? { ...item, path: resolve(item.path, base) }
        : item
    ));
  }

  if (raw.control && typeof raw.control === 'object' && !Array.isArray(raw.control)) {
    const control = { ...raw.control };
    for (const action of CONTROL_ACTIONS) {
      const spec = control[action];
      if (spec && typeof spec === 'object' && !Array.isArray(spec)
        && typeof spec.script === 'string' && spec.script.trim()) {
        control[action] = { ...spec, script: resolve(spec.script, base) };
      }
    }
    out.control = control;
  }

  if (Array.isArray(raw.dependencyFiles)) {
    out.dependencyFiles = raw.dependencyFiles.map((item) => (
      item && typeof item === 'object' && typeof item.file === 'string' && item.file.trim()
        ? { ...item, file: resolve(item.file, base) }
        : item
    ));
  }

  return out;
}

/** 反操作：把绝对路径转回"相对工程根"的 `./` 形式（工程外返回 null，调用方保留绝对） */
function relativize(absPath, base) {
  if (typeof absPath !== 'string' || !absPath.trim()) return null;
  if (!isAbsoluteLike(absPath)) return absPath;
  const rel = path.relative(base, absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return `./${rel.replace(/\\/g, '/')}`;
}

module.exports = {
  projectsRoot,
  normalizeRaw,
  resolve,
  relativize,
  isAbsoluteLike,
  DEFAULT_ROOT,
};
