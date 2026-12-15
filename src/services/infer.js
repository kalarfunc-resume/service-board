'use strict';

/**
 * 服务注册「从工程目录自动探测」：只读本地文件，不写任何东西。
 *
 * 目标是让新增一张服务卡时只填 id / name，其余七类核心配置（端口、日志、启停脚本、
 * 上下游依赖、必要依赖、模型能力、MCP / Skill）能给出可信候选值，人工只做确认/删改。
 * 本模块**不猜依赖与模型**：那两类需要业务语义，猜错的代价远高于手填两行，
 * 所以只探测有文件系统事实支撑的五项（workDir / 端口 / 日志 / 启动脚本 / MCP / Skill）。
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');

const MAX_DIRS = 40;
const MAX_PORT_CANDIDATES = 6;
const MAX_LOG_CANDIDATES = 6;

function exists(target) {
  try { return fs.existsSync(target); } catch { return false; }
}

function isDir(target) {
  try { return fs.statSync(target).isDirectory(); } catch { return false; }
}

function readText(file, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function readJson(file) {
  const text = readText(file);
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

/** 工程根必须在 projectsRoot 下：这个接口接受路径入参，不能让它读任意磁盘位置 */
function safeDir(input) {
  const root = paths.projectsRoot();
  const target = path.resolve(String(input || '').trim());
  if (!target || target === root) return null;
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return isDir(target) ? target : null;
}

/** 启动脚本：约定名优先，其次 run-*.ps1 / *.bat；package.json 的 scripts 只作提示 */
function detectStartScripts(dir) {
  const out = [];
  const push = (rel, label, hint) => {
    const full = path.join(dir, rel);
    if (!exists(full)) return;
    out.push({ script: full, label, hint: hint || '' });
  };
  push('start.ps1', 'start.ps1', '看板启动脚本约定名');
  push('run.ps1', 'run.ps1', '通用启动脚本');
  push('run-dev.ps1', 'run-dev.ps1', '开发模式启动脚本');
  push('run-cloud-drive.ps1', 'run-cloud-drive.ps1', '服务启动脚本');
  for (const entry of listDir(dir)) {
    if (entry.isFile() && /^run-.*\.ps1$/i.test(entry.name) && !out.some((item) => item.script === path.join(dir, entry.name))) {
      push(entry.name, entry.name, 'run-*.ps1 启动脚本');
    }
  }
  for (const name of ['start.bat', 'run.bat', 'run-dev.bat']) push(name, name, 'Windows 批处理启动脚本');

  const pkg = readJson(path.join(dir, 'package.json'));
  const scripts = (pkg && pkg.scripts) || {};
  const startCmd = scripts.start || scripts.dev || scripts.serve;
  if (startCmd) {
    out.push({
      script: '',
      label: 'npm script',
      hint: `package.json scripts → ${startCmd}（仅作提示；control.start.script 要指向 .ps1/.bat 启动脚本）`,
    });
  }
  return out.slice(0, 8);
}

/** 端口：.env / .env.example 的 *_PORT 键、config/app.json、npm script 里的 --port */
function detectPorts(dir) {
  const out = [];
  const push = (candidate) => {
    if (!candidate) return;
    const key = `${candidate.mode}|${candidate.file || ''}|${candidate.key || ''}|${candidate.value || ''}`;
    if (out.some((item) => item._key === key)) return;
    out.push({ ...candidate, _key: key });
  };

  for (const envRel of ['.env', '.env.example']) {
    const file = path.join(dir, envRel);
    const text = readText(file);
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]*PORT[A-Za-z0-9_]*)\s*=\s*(\d{2,5})\s*(?:#.*)?$/i);
      if (!match) continue;
      const value = Number(match[2]);
      if (value < 1 || value > 65535) continue;
      push({
        mode: 'env',
        file,
        key: match[1],
        fallback: value,
        label: `${envRel} · ${match[1]}`,
        source: envRel,
      });
    }
  }

  const app = readJson(path.join(dir, 'config', 'app.json'));
  const candidates = [app && app.port, app && app.board && app.board.port, app && app.server && app.server.port];
  for (const value of candidates) {
    const port = Number(value);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      push({ mode: 'value', value: port, label: 'config/app.json', source: 'config/app.json' });
    }
  }

  const pkg = readJson(path.join(dir, 'package.json'));
  const scriptText = Object.values((pkg && pkg.scripts) || {}).join(' ');
  const portArgs = scriptText.match(/--port[= ]+(\d{2,5})/gi) || [];
  for (const arg of portArgs) {
    const value = Number(arg.replace(/--port[= ]+/i, ''));
    if (Number.isInteger(value) && value >= 1 && value <= 65535) {
      push({ mode: 'value', value, label: 'npm script --port', source: 'package.json' });
    }
  }

  return out.slice(0, MAX_PORT_CANDIDATES).map(({ _key, ...item }) => item);
}

/** 日志：目录存在才有资格给候选；级别文件没有生成时给约定文件名而不是瞎猜 */
function detectLogs(dir) {
  const dirs = ['logs', 'data/logs', 'web/logs', 'var/log'].filter((rel) => isDir(path.join(dir, rel)));
  const out = [];
  for (const rel of dirs) {
    const full = path.join(dir, rel);
    const files = listDir(full).filter((entry) => entry.isFile() && /\.log$/i.test(entry.name));
    const names = files.map((entry) => entry.name);
    const picked = ['error.log', 'info.log', 'access.log', 'server.log', 'app.log']
      .filter((name) => names.includes(name));
    for (const name of picked) out.push({ label: `${rel}/${name}`, path: path.join(full, name) });
    for (const entry of files) {
      if (out.length >= MAX_LOG_CANDIDATES) break;
      if (picked.includes(entry.name)) continue;
      out.push({ label: `${rel}/${entry.name}`, path: path.join(full, entry.name) });
    }
    // 空目录：只给一条约定路径，避免让用户去翻目录
    if (!files.length) out.push({ label: `${rel}（目录已存在，尚无日志文件）`, path: path.join(full, 'server.log') });
  }
  return out.slice(0, MAX_LOG_CANDIDATES);
}

/** 工程自述里声明的能力路径（config/app.json 的 board.capabilities），没有则 null。 */
function boardCaps(dir) {
  const app = readJson(path.join(dir, 'config', 'app.json'));
  const caps = app && app.board && app.board.capabilities;
  if (!caps || typeof caps !== 'object') return null;
  const rel = (value) => (typeof value === 'string' && value.trim() ? value.trim().replace(/\\/g, '/') : '');
  const mcp = caps.mcp && typeof caps.mcp === 'object' ? caps.mcp : null;
  return { skills: rel(caps.skills), entry: mcp ? rel(mcp.entry) : '', tools: mcp ? rel(mcp.tools) : '' };
}

/** MCP：有入口文件才声明，不根据"工程像不像 agent"硬猜；清单声明的入口排候选最前 */
function detectMcp(dir) {
  const caps = boardCaps(dir) || {};
  const candidates = [caps.entry, 'mcp/server.js', 'mcp/index.js', 'src/mcp.js', 'mcp/server.py', 'mcp_server.py'].filter(Boolean);
  for (const rel of candidates) {
    const full = path.join(dir, rel);
    if (!exists(full)) continue;
    const isPy = /\.py$/i.test(rel);
    return {
      server: path.basename(path.dirname(full)) === 'mcp' ? path.basename(dir) : 'mcp',
      transport: 'stdio',
      command: isPy ? 'python' : 'node',
      args: [full],
      tools: [],
      hint: `从 ${rel} 探测到 MCP 入口；tools 需要按实际能力补`,
    };
  }
  for (const rel of ['config/mcp.json', '.mcp.json']) {
    const raw = readJson(path.join(dir, rel));
    if (!raw) continue;
    return { ...raw, hint: `从 ${rel} 读取的 MCP 声明` };
  }
  return null;
}

/** Skill：技能根优先取 board.capabilities.skills 声明，缺省认 skills/<id>/SKILL.md 的约定形态 */
function detectSkills(dir) {
  const caps = boardCaps(dir) || {};
  const root = path.join(dir, caps.skills || 'skills');
  if (!isDir(root)) return [];
  const out = [];
  for (const entry of listDir(root)) {
    if (!entry.isDirectory()) continue;
    const skillFile = path.join(root, entry.name, 'SKILL.md');
    if (exists(skillFile)) out.push(path.join(root, entry.name));
  }
  return out.slice(0, MAX_DIRS);
}

/**
 * @param {string} inputDir 工程目录（必须是 projectsRoot 下的现存目录）
 */
function infer(inputDir) {
  const dir = safeDir(inputDir);
  if (!dir) {
    return { ok: false, error: '目录不存在，或不在 projectsRoot 下（只能用本机已有工程）' };
  }
  const profileText = ['build.gradle.kts', 'go.mod', 'package.json', 'requirements.txt', 'pyproject.toml']
    .find((name) => exists(path.join(dir, name))) || '';
  return {
    ok: true,
    dir,
    profile: profileText || 'unknown',
    startScripts: detectStartScripts(dir),
    ports: detectPorts(dir),
    logs: detectLogs(dir),
    mcp: detectMcp(dir),
    skills: detectSkills(dir),
    hints: [
      '上下游依赖与必要依赖不自动推断：它们需要业务语义，请手动选。',
      '模型能力不自动推断：从服务实际调用的模型 id 手填，避免把无关模型带进包。',
    ],
  };
}

module.exports = { infer, safeDir };
