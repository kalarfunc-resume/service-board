'use strict';

/* ===== 能力发现：清单优先、约定回退，只读扫出 MCP / Skill 候选 =====
 * 非侵入式：项目侧只要按约定放文件，ServiceBoard 不改项目一行代码。
 *   清单优先 —— 项目 config/app.json 的 board.capabilities 显式声明能力路径
 *   （mcp.entry / mcp.tools / mcp.example / skills），声明了就以声明为准；
 *   约定回退 —— 没声明才按下面的固定位置扫描：
 *   MCP   —— <project>/mcp/tools.json（server / tools / title）+
 *            <project>/mcp.example.json 的 mcpServers.<name>（command / args / 端口）；
 *            也认 config/mcp.json、.mcp.json 这类「完整声明」的现成配置。
 *   Skill —— <project>/skills/<id>/SKILL.md 与 .codebuddy/skills/<id>/SKILL.md
 *            的 front matter（name / description / version / tools），与资产页同口径。
 *
 * 这里只产出候选，不写盘、不判断用户意愿；ignore / additional 的叠加在 capabilities.js。
 * 一个项目对应一个服务 id（目录名），跨项目的能力（如 Wiki 落在 LanIM/wiki）靠
 * 显式声明文件在目标服务目录下给出路径，不做模糊猜测。
 */
const fs = require('node:fs');
const path = require('node:path');
const { parseFrontMatter } = require('./frontmatter');

const EXCLUDE = new Set(['node_modules', '.venv', 'venv', '.git', '.next', 'dist', 'build']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function exists(file) { return fs.existsSync(file); }

/**
 * 清单式发现：读项目 config/app.json 的 board.capabilities，归一化成
 * { skills, mcp: { entry, tools, example } }（空串 = 未声明该键）。
 * 没声明、形状不对、全空都返回 null，让调用方回落约定扫描。
 */
function readCapabilities(projectDir) {
  const app = readJson(path.join(projectDir, 'config', 'app.json'));
  const caps = app && app.board && app.board.capabilities;
  if (!caps || typeof caps !== 'object') return null;
  const rel = (value) => (typeof value === 'string' && value.trim() ? value.trim().replace(/\\/g, '/') : '');
  const mcp = caps.mcp && typeof caps.mcp === 'object' ? caps.mcp : null;
  const out = {
    skills: rel(caps.skills),
    mcp: mcp ? { entry: rel(mcp.entry), tools: rel(mcp.tools), example: rel(mcp.example) } : null,
  };
  const declared = out.skills || (out.mcp && (out.mcp.entry || out.mcp.tools || out.mcp.example));
  return declared ? out : null;
}

/**
 * 从 <project>/mcp.example.json 里取第一个 mcpServers.<name> 作为启动命令来源。
 * 键名不固定（events / bill / crawlservice…），所以取第一条即可——一个项目通常一套 MCP。
 * 清单声明过 example 的排到候选最前。
 */
function clientCommand(projectDir, caps) {
  const preferred = caps && caps.mcp && caps.mcp.example ? [caps.mcp.example] : [];
  for (const rel of [...preferred, 'mcp.example.json', 'mcp/example.json', 'mcp/client.json', 'config/mcp.json', '.mcp.json']) {
    const file = path.join(projectDir, rel);
    if (!exists(file)) continue;
    const cfg = readJson(file);
    if (!cfg || typeof cfg !== 'object') continue;
    const servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : null;
    const direct = servers ? Object.values(servers)[0] : (cfg.command ? cfg : null);
    if (!direct || typeof direct !== 'object') continue;
    const out = {};
    if (typeof direct.command === 'string') out.command = direct.command;
    if (Array.isArray(direct.args) && direct.args.length) out.args = direct.args.map(String);
    if (typeof direct.url === 'string') out.url = direct.url;
    if (typeof direct.type === 'string') out.transport = direct.type;
    if (Object.keys(out).length) return { ...out, source: rel };
  }
  return null;
}

/**
 * 发现单个项目的 MCP。返回 null 表示这个项目没有 MCP 配置。
 * 优先级：完整的 config/mcp.json > tools 清单 + example 组合 > 只有 example；
 * 其中 tools / example 路径优先取 board.capabilities 声明，缺省才认 mcp/ 约定位。
 */
function discoverMcp(projectDir, caps) {
  const toolsRel = (caps && caps.mcp && caps.mcp.tools) || path.join('mcp', 'tools.json');
  const toolsFile = path.join(projectDir, toolsRel);
  const manifest = exists(toolsFile) ? readJson(toolsFile) : null;
  const client = clientCommand(projectDir, caps);

  // 完整声明文件：本身就是 service.mcp 的形状（server/transport/command/args/tools…）
  const fullCfg = readJson(path.join(projectDir, 'config', 'mcp.json'))
    || readJson(path.join(projectDir, '.mcp.json'));
  if (fullCfg && fullCfg.transport) {
    return {
      server: fullCfg.server || (manifest && manifest.server) || path.basename(projectDir),
      transport: fullCfg.transport,
      command: fullCfg.command || (client && client.command) || '',
      args: Array.isArray(fullCfg.args) ? fullCfg.args.map(String) : ((client && client.args) || []),
      url: fullCfg.url || (client && client.url) || '',
      tools: Array.isArray(fullCfg.tools) ? fullCfg.tools.map(String) : [],
      hint: fullCfg.hint || fullCfg.description || '',
      note: fullCfg.note || '',
      sources: ['config/mcp.json'],
    };
  }

  if (!manifest && !client) return null;
  const tools = Array.isArray(manifest && manifest.tools)
    ? manifest.tools.map((tool) => (typeof tool === 'string' ? tool : (tool && tool.name))).filter(Boolean)
    : (Array.isArray(fullCfg && fullCfg.tools) ? fullCfg.tools.map(String) : []);
  const transport = (client && client.transport) || 'stdio';
  const sources = [];
  if (manifest) {
    // 清单声明过 tools 的记声明值；约定位维持历史口径 'mcp/tools.json'，快照 diff 干净
    sources.push((caps && caps.mcp && caps.mcp.tools) || 'mcp/tools.json');
  }
  if (client) sources.push(client.source);
  return {
    server: (manifest && manifest.server) || path.basename(projectDir),
    transport,
    command: (client && client.command) || '',
    args: (client && client.args) || [],
    url: (client && client.url) || '',
    tools,
    hint: (manifest && manifest.description) || '',
    note: '',
    sources,
  };
}

/**
 * 发现单个项目的 Skill（front matter 单一真源，与资产页 scanSkills 同口径）。
 * 技能根优先取 caps.skills 声明；.codebuddy/skills 是固定补充位，不受清单影响。
 */
function discoverSkills(projectDir, caps) {
  const out = [];
  const roots = [caps && caps.skills, 'skills', '.codebuddy/skills'].filter(Boolean);
  for (const rel of new Set(roots)) {
    const dir = path.join(projectDir, rel);
    if (!exists(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || EXCLUDE.has(entry.name)) continue;
      const file = path.join(dir, entry.name, 'SKILL.md');
      if (!exists(file)) continue;
      let meta = {};
      try {
        meta = parseFrontMatter(fs.readFileSync(file, 'utf8')).meta;
      } catch {
        /* 坏文件只留目录名兜底 */
      }
      out.push({
        id: entry.name,
        name: typeof meta.name === 'string' && meta.name ? meta.name : entry.name,
        description: typeof meta.description === 'string' ? meta.description : '',
        version: typeof meta.version === 'string' ? meta.version : '',
        dir: path.relative(projectDir, file).split(path.sep).join('/'),
      });
    }
  }
  return out;
}

/** 扫一个根下所有项目目录，按项目目录名（= 服务 id）分组 */
function discoverRoot(root) {
  const found = {};
  if (!root || !exists(root)) return found;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || EXCLUDE.has(entry.name) || entry.name.startsWith('.')) continue;
    const dir = path.join(root, entry.name);
    const caps = readCapabilities(dir);
    const mcp = discoverMcp(dir, caps);
    const skills = discoverSkills(dir, caps);
    if (mcp || skills.length) found[entry.name] = { mcp, skills };
  }
  return found;
}

/**
 * 全量发现：合并两个根（projectsRoot / assetsRoot），同名项目以 projectsRoot 优先。
 * 返回 { <serviceId>: { mcp, skills, sources } }，只包含真正发现了能力的服务。
 */
function discover(options) {
  const projectsRoot = options.projectsRoot;
  const assetsRoot = options.assetsRoot || '';
  const fromAssets = discoverRoot(assetsRoot);
  const fromProjects = discoverRoot(projectsRoot);
  const merged = { ...fromAssets, ...fromProjects };
  for (const [id, item] of Object.entries(merged)) {
    item.sources = [
      ...(fromProjects[id] ? ['projectsRoot'] : []),
      ...(fromAssets[id] ? ['assetsRoot'] : []),
    ];
  }
  return merged;
}

/* ---------------- 可选活探测（默认关，失败静默回落静态）----------------
 * 静态 tools.json 是基线；看板勾选「活探测」时，按发现的 transport 跑一遍
 * initialize + tools/list：探到就用活清单并标 drift（与静态的差集），探不到
 * （起不来 / 超时 / 报错 / 返回非清单）一律原样回落静态。
 * 只做只读探测，不写盘、不调工具；整段用超时 + try/catch 兜死，绝不让一次探测拖垮发现。
 * 探测的开关与落盘合并在 capabilities.discoverAndSave（那里 await 本函数），本模块只提供原语。
 */
const PROBE_TIMEOUT_MS = 3000;
const PROBE_PROTOCOL_VERSION = '2024-11-05';

function pickToolNames(result) {
  const list = result && result.tools;
  if (!Array.isArray(list)) return null;
  return list.map((tool) => (typeof tool === 'string' ? tool : (tool && tool.name))).filter(Boolean);
}

/** stdio：spawn 子进程，走换行分隔的 JSON-RPC（initialize → notifications/initialized → tools/list）。 */
function probeStdio(entry, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!entry.command) return reject(new Error('stdio 探测缺 command'));
    let child;
    try {
      child = require('node:child_process').spawn(entry.command, entry.args || [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, ...(entry.env || {}) },
      });
    } catch (error) {
      return reject(error);
    }
    let buffer = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 已退出 */ }
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('probe-timeout')), timeoutMs);
    const write = (obj) => {
      try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch (error) { finish(error); }
    };
    child.on('error', (error) => finish(error));
    child.stderr.on('data', () => { /* 服务端日志走 stderr，忽略 */ });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) finish(new Error('initialize-error'));
          else {
            write({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
            write({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          }
        } else if (msg.id === 2) {
          if (msg.error) finish(new Error('tools-list-error'));
          else finish(null, pickToolNames(msg.result) || []);
        }
      }
    });
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROBE_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ServiceBoard-probe', version: '1' } } });
  });
}

/** 解析 Streamable HTTP 响应体：可能是 application/json，也可能是 text/event-stream 帧（取最后一个 data）。 */
async function readRpc(res) {
  const text = await res.text();
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('text/event-stream')) {
    let last = null;
    for (const line of text.split(/\r?\n/)) {
      const hit = /^data:\s*(.+)$/.exec(line.trim());
      if (!hit) continue;
      try { last = JSON.parse(hit[1]); } catch { /* 跳过非 JSON 帧 */ }
    }
    return last;
  }
  try { return JSON.parse(text); } catch { return null; }
}

/** http：POST initialize（拿 Mcp-Session-Id + 协商版本）→ initialized → tools/list。best-effort。 */
async function probeHttp(entry, timeoutMs) {
  if (!entry.url) throw new Error('http 探测缺 url');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = (sid, pv) => {
    const out = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (sid) out['Mcp-Session-Id'] = sid;
    if (pv) out['MCP-Protocol-Version'] = pv;
    return out;
  };
  try {
    const init = await fetch(entry.url, {
      method: 'POST',
      headers: headers('', ''),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROBE_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'ServiceBoard-probe', version: '1' } } }),
      signal: ctrl.signal,
    });
    const iBody = await readRpc(init);
    if (!iBody || iBody.error) throw new Error('initialize-error');
    const sid = init.headers.get('mcp-session-id') || '';
    const pv = (iBody.result && iBody.result.protocolVersion) || PROBE_PROTOCOL_VERSION;
    try {
      await fetch(entry.url, { method: 'POST', headers: headers(sid, pv), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), signal: ctrl.signal });
    } catch { /* 通知失败不致命，继续尝试列表 */ }
    const list = await fetch(entry.url, { method: 'POST', headers: headers(sid, pv), body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), signal: ctrl.signal });
    const lBody = await readRpc(list);
    if (!lBody || lBody.error) throw new Error('tools-list-error');
    return pickToolNames(lBody.result) || [];
  } finally {
    clearTimeout(timer);
  }
}

function isHttpTransport(entry) {
  if (entry.transport === 'http' || entry.transport === 'streamable-http' || entry.transport === 'sse') return true;
  return !entry.command && Boolean(entry.url);
}

/**
 * 探一次活工具清单。成功返回 { tools, live:true, liveAt, drift:{added,removed} }；
 * 任何失败/超时/非清单返回一律 null（调用方据此保留静态清单）。
 */
async function liveProbe(entry, options = {}) {
  if (!entry) return null;
  const timeoutMs = Number(options.timeoutMs) || PROBE_TIMEOUT_MS;
  let liveTools;
  try {
    liveTools = isHttpTransport(entry)
      ? await probeHttp(entry, timeoutMs)
      : await probeStdio(entry, timeoutMs);
  } catch {
    return null;
  }
  if (!Array.isArray(liveTools)) return null;
  const staticSet = new Set(entry.tools || []);
  const liveSet = new Set(liveTools);
  return {
    tools: liveTools,
    live: true,
    liveAt: new Date().toISOString(),
    drift: {
      added: liveTools.filter((name) => !staticSet.has(name)),
      removed: (entry.tools || []).filter((name) => !liveSet.has(name)),
    },
  };
}

module.exports = { discover, discoverMcp, discoverSkills, discoverRoot, clientCommand, readCapabilities, liveProbe };
