#!/usr/bin/env node
'use strict';

/**
 * 架构 MCP 工具链：盘点 / 生成 / 自检 / 登记。
 *
 *   node scripts/tools/mcp.js scan        盘点全部服务，谁有 MCP、谁可以补
 *   node scripts/tools/mcp.js gen todo    给某个服务生成 mcp/（server.js + tools.json + 客户端样例 + 自检）
 *   node scripts/tools/mcp.js gen --all   给所有"有 HTTP API 但还没 MCP"的服务生成
 *   node scripts/tools/mcp.js register    把已生成/已存在的 mcp 写进 data/assets/mcp.json（能力资产配置）
 *   node scripts/tools/mcp.js check [id]  跑目标工程里的 scripts/checks/check-mcp.js（旧布局回落 scripts/check-mcp.js）
 *
 * 约定（跟 Bill / Wiki / DataService 已有的那套一致）：
 *   - 传输只用 stdio（本机自用，客户端直接拉子进程）；
 *   - MCP 服务**只是本服务的 HTTP 客户端**，业务规则不搬第二份；
 *   - 工具清单落 `<工程>/mcp/tools.json`，人可读可手改，改完 `gen --force` 会尊重手写的 tools；
 *   - 生成物一律只新增文件，不碰目标工程已有代码。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const paths = require('../../src/services/paths');
const assetConfig = require('../../src/assets/config');
const localpath = require('../../src/core/localpath');
const SERVICES_DIR = localpath.resolveDir('data/services');
const DOCS_DIR = path.join(ROOT, 'docs-local');
const NODE_EXE = process.execPath;

/* ------------------------------------------------------------------ 读服务 */

function text(value, limit = 400) {
  const out = typeof value === 'string' ? value.trim() : '';
  return out.length > limit ? `${out.slice(0, limit)}…` : out;
}

/** 端口声明三种写法：{value} / {file,key,fallback} / 数字 */
function portOf(service) {
  const raw = service.port;
  if (typeof raw === 'number') return { port: raw, source: 'inline' };
  if (raw && typeof raw === 'object') {
    if (typeof raw.value === 'number') return { port: raw.value, source: 'inline' };
    if (raw.file && raw.key) {
      const fromFile = readEnv(raw.file, raw.key);
      if (fromFile) return { port: fromFile, source: raw.file };
      if (typeof raw.fallback === 'number') return { port: raw.fallback, source: 'fallback' };
    }
  }
  return { port: 0, source: '' };
}

function readEnv(file, key) {
  try {
    const body = fs.readFileSync(file, 'utf8');
    for (const line of body.split(/\r?\n/)) {
      const hit = /^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/.exec(line);
      if (hit && hit[1] === key) return Number(hit[2].replace(/^["']|["']$/g, '')) || 0;
    }
  } catch {
    /* 文件不在就用 fallback */
  }
  return 0;
}

function loadServices() {
  return fs.readdirSync(SERVICES_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const file = path.join(SERVICES_DIR, name);
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        // 服务卡可以是相对路径（./run-x.ps1），与看板同一套解析，否则 path.resolve 会按 cwd 拼错
        const service = paths.normalizeRaw({ ...raw, id: raw.id || name.slice(0, -5) });
        // MCP 原文已迁到 data/assets/mcp.json，服务卡不再承载
        return { ...service, mcp: assetConfig.mcpOf(service.id), file };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** 本平台自己（workDir 指向本仓库）：不给自己生成 MCP，也不算进"可补" */
function isSelfService(service) {
  return Boolean(service.workDir) && path.resolve(service.workDir).toLowerCase() === ROOT.toLowerCase();
}

/** 模型 worker 共用 ModelGateWay 目录，扫出来的是网关的路由，不能算到模型头上 */
function isModelWorker(service) {
  return /模型服务/.test(service.domain || '') || ['worker', 'llm'].includes(service.kind || '');
}

/* ------------------------------------------------------------------ 读 README */

/**
 * 从 README 的接口表里抠出端点。约定是：
 *   | GET | `/api/tasks?status=&q=` | 清单 |
 * 只收 GET：自动生成的东西只做只读；写操作要不要暴露、怎么写，由人补进 tools.json 的 extra 里。
 */
function parseReadme(workDir) {
  const readme = path.join(workDir, 'README.md');
  let body = '';
  try {
    body = fs.readFileSync(readme, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of body.split(/\r?\n/)) {
    const hit = /^\|\s*(GET|POST|PUT|PATCH|DELETE)\s*\|\s*`([^`]+)`\s*\|\s*(.*?)\s*\|/.exec(line);
    if (!hit) continue;
    const [, method, rawPath, desc] = hit;
    const clean = rawPath.trim();
    if (!clean.startsWith('/')) continue;
    if (!clean.startsWith('/api/') && !clean.startsWith('/health')) continue;
    rows.push({ method, path: clean, desc: desc.replace(/\s+/g, ' ') });
  }
  return rows;
}

/** 只收这几类路径：接口清单要看的是 /api/*，/health 用来判断"有没有 HTTP 服务" */
function isEndpointPath(endpointPath) {
  return /^\/(?:api\/|health\b)/.test(endpointPath);
}

/** 沿着一行往上收注释（最多 2 行），当接口描述 */
function commentAbove(lines, index) {
  const before = [];
  for (let i = index - 1; i >= 0 && before.length < 2; i -= 1) {
    const lineText = lines[i].trim();
    if (!lineText) break;
    const comment = /^(?:\/\/+|\/\*+|\*|#)\s*(.+?)\s*(?:\*\/)?$/.exec(lineText);
    if (comment) before.unshift(comment[1]);
    else break;
  }
  return before.join(' ').replace(/^\s*-{1,3}\s*/, '');
}

/** 候选路由文件：约定的 router.js 必看；src/ 下（含任意层级子目录，如 services/、collect/、observe/）的 js 也扫，routes/ 拆分很常见 */
function routeFiles(workDir) {
  const files = [];
  const push = (abs) => {
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(abs);
    } catch {
      /* 读不到就当没有 */
    }
  };
  for (const rel of ['src/router.js', 'router.js', 'src/routes.js', 'src/http.js', 'src/api.js', 'server.js', 'src/server.js', 'src/main.js']) {
    push(path.join(workDir, rel));
  }
  // 递归扫 src/ 下所有 .js（任意层级）——子包化后模块多在两级深，不再只扫一级子目录
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && entry.name.endsWith('.js')) push(abs);
    }
  };
  walk(path.join(workDir, 'src'));
  return [...new Set(files)];
}

/**
 * README 没写接口表的服务（有些只写了"看代码"），退一步读代码里的路由。
 * 四种写法都认，路径一律还原成 `/api/xxx/:id` 这种可调用的形式：
 *   1. { method: 'GET', pattern: /^\/api\/xxx$/ }      —— 自带路由表（Stock / Bill / Todo…）
 *   2. if (req.method === 'GET' && pathname === '/api/xxx')  —— 手写分发（Album / Cinema / Bookshelf）
 *   3. app.get('/api/xxx', handler)                    —— Express（KnowledgeSearch / DataGovernance）
 *   4. route('GET', '/api/xxx', handler)               —— 自定义宏（Cinema）
 */
function parseJsRoutes(workDir) {
  const rows = [];
  const seen = new Set();
  for (const file of routeFiles(workDir)) {
    let body = '';
    try {
      body = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = body.split(/\r?\n/);
    const add = (method, rawPath, index) => {
      if (!isEndpointPath(rawPath)) return;
      const key = `${method} ${rawPath}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ method, path: rawPath, desc: commentAbove(lines, index) });
    };
    const lineIndex = (offset) => body.slice(0, offset).split('\n').length - 1;

    // 1. 路由表：路径要抓到"未被反斜杠转义的 /"为止（`\/` 是分隔符，不能当结尾），
    //    且允许 `method` 与 `pattern` 分写两行。
    const tableRe = /method:\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*pattern:\s*\/\^((?:[^/\\]|\\.)+?)\$?\//g;
    for (const hit of body.matchAll(tableRe)) {
      const raw = hit[2]
        .replace(/\\\//g, '/')
        .replace(/\\\./g, '.')
        .replace(/\(([^)]+)\)/g, ':id');
      add(hit[1], raw, lineIndex(hit.index));
    }

    lines.forEach((line, index) => {
      // 2. req.method / method 与 pathname / path 的比较（同一行内）
      const methodRe = /(?:\breq\.)?\bmethod\s*===?\s*'(GET|POST|PUT|PATCH|DELETE)'[^;]*?\bpath(?:name)?\s*(?:===\s*'([^']+)'|\.startsWith\(\s*'([^']+)')/g;
      for (const hit of line.matchAll(methodRe)) add(hit[1], hit[2] || hit[3], index);

      // 3. app.get('/api/x', …) / router.post('/api/x', …)
      const expressRe = /\b(?:app|router|server|api)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/g;
      for (const hit of line.matchAll(expressRe)) add(hit[1].toUpperCase(), hit[2], index);

      // 4. route('GET', '/api/x', …)
      const macroRe = /\broute\(\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*'([^']+)'/g;
      for (const hit of line.matchAll(macroRe)) add(hit[1], hit[2], index);
    });
  }
  return rows;
}

/**
 * Python 服务（PdfRender / PdfToMd / ModelGateWay 这类）：
 *   - `@app.get("/api/x")` 装饰器；
 *   - BaseHTTPRequestHandler 里 `if route == "/render":` / `if route in ("/health", "/")`，
 *     方法取当前所在的 do_GET / do_POST。
 * 只认 /api/* 与 /health，别的一律不管。
 */
function parsePythonRoutes(workDir) {
  const rows = [];
  const seen = new Set();
  for (const rel of ['server.py', 'app.py', 'main.py', 'gateway.py']) {
    const file = path.join(workDir, rel);
    if (!fs.existsSync(file)) continue;
    let body = '';
    try {
      body = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = body.split(/\r?\n/);
    let current = 'GET';
    const add = (method, rawPath, index) => {
      if (!isEndpointPath(rawPath)) return;
      const key = `${method} ${rawPath}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ method, path: rawPath, desc: commentAbove(lines, index) });
    };
    lines.forEach((line, index) => {
      const handler = /^\s*(?:async\s+)?def\s+do_(GET|POST|PUT|PATCH|DELETE)\b/i.exec(line);
      if (handler) {
        current = handler[1].toUpperCase();
        return;
      }
      const decorated = /^\s*@(?:app|router)\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/i.exec(line);
      if (decorated) return add(decorated[1].toUpperCase(), decorated[2], index);
      const equal = /\b(?:self\.)?(?:route|path)\s*==\s*['"]([^'"]+)['"]/.exec(line);
      if (equal) return add(current, equal[1], index);
      const member = /\b(?:self\.)?(?:route|path)\s+in\s+[([][^)\]]*[)\]]/.exec(line);
      if (member) {
        for (const hit of member[0].matchAll(/['"]([^'"]+)['"]/g)) add(current, hit[1], index);
      }
    });
  }
  return rows;
}

/** 接口表优先（描述写得好），代码里的路由补全（全但没描述）。 */
function parseEndpoints(workDir) {
  const fromReadme = parseReadme(workDir);
  const seen = new Set(fromReadme.map((item) => `${item.method} ${item.path}`));
  const rows = [...fromReadme];
  for (const item of [...parseJsRoutes(workDir), ...parsePythonRoutes(workDir)]) {
    const key = `${item.method} ${item.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ ...item, desc: item.desc || '' });
  }
  return rows;
}

/** 从路径挤出一个像样的工具名：/api/tasks/:id → get_task，/api/reminders → list_reminders */
function toolNameOf(endpointPath) {
  let p = endpointPath.split('?')[0].replace(/\/+$/, '');
  const hasId = /\/:[\w]+$/.test(p);
  p = p.replace(/\/:[\w]+/g, '').replace(/^\/api\//, '').replace(/^\//, '');
  const segments = p.split('/').filter(Boolean);
  const noun = (segments[segments.length - 1] || 'root').replace(/[^A-Za-z0-9_]+/g, '_').toLowerCase();
  const base = noun.endsWith('s') && !noun.endsWith('ss') ? noun.slice(0, -1) : noun;
  if (hasId) return `get_${base}`;
  if (['overview', 'stats', 'summary', 'meta', 'today', 'calendar', 'health', 'search', 'tree', 'trend'].includes(noun)) {
    return noun === 'search' ? `search_${base}` : noun;
  }
  return `list_${noun}`;
}

/** 路径里的 :id 与 ?a=&b= 变成参数表（:id 必填，query 选填） */
function paramsOf(endpointPath) {
  const params = [];
  const [plain, query] = endpointPath.split('?');
  for (const hit of plain.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
    params.push({ name: hit[1], in: 'path', required: true, type: 'string', description: `${hit[1]}（路径参数）` });
  }
  for (const pair of (query || '').split('&')) {
    if (!pair) continue;
    const name = decodeURIComponent(pair.split('=')[0] || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    params.push({ name, in: 'query', required: false, type: 'string', description: `${name}（查询参数，可留空）` });
  }
  return params;
}

function toolsOf(service, endpoints, limit) {
  const exists = new Set();
  const tools = [];
  for (const item of endpoints) {
    if (tools.length >= limit) break;
    if (item.method !== 'GET') continue;
    if (item.path.startsWith('/health')) continue;
    if (/\.(ics|png|jpg|svg|css|js)$/i.test(item.path)) continue;
    // SSE / 长连接不是"一问一答"，当普通工具调用只会挂到超时（AgentBPM 的 /api/stream 就踩过）
    if (/(^|\/)(stream|sse)$/i.test(item.path)) continue;
    if (/SSE|server-sent|事件流/i.test(item.desc || '')) continue;
    const tool = {
      name: toolNameOf(item.path),
      title: `${service.name || service.id} · ${item.desc.slice(0, 24) || item.path}`,
      description: `${service.name || service.id}：${item.desc || item.path}`,
      method: 'GET',
      path: item.path,
      params: paramsOf(item.path),
    };
    if (exists.has(tool.name)) tool.name = `${tool.name}_2`;
    exists.add(tool.name);
    tools.push(tool);
  }
  return tools;
}

/* ------------------------------------------------------------------ 生成物 */

function serverSource(toolsFileTitle) {
  return `#!/usr/bin/env node
'use strict';

/**
 * ${toolsFileTitle} 的 MCP 服务端（stdio）。
 *
 * 它只是一层壳：把 mcp/tools.json 里登记的工具翻译成对本服务的 HTTP 请求，
 * **不碰业务、不读 data 目录**——端口、校验、权限仍然只有服务端一份。
 *
 * 协议：JSON-RPC 2.0 over stdio（每行一条消息）；stdout 只放协议，日志一律走 stderr。
 * 客户端配置见 mcp.example.json，自检见目标工程 scripts/ 下的 check-mcp.js（可在 scripts/checks/ 子目录）。
 *
 * 这个文件由 ServiceBoard 的 scripts/tools/mcp.js 生成；手改请在 mcp/tools.json 里改（本文件可重新生成）。
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST = path.join(__dirname, 'tools.json');

// stdout 是协议通道：先锁死，任何依赖的 console.log 都不许进来
console.log = (...args) => console.error(...args);

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const SERVER_INFO = { name: manifest.server || manifest.service, version: manifest.version || '0.1.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const TIMEOUT = Number(manifest.timeoutMs) || 20000;

/** .env 里的一个值：端口与 Bearer 口令都从工程自己的文件读，不写死在清单里。 */
function envValue(file, key) {
  if (!file || !key) return '';
  try {
    const body = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\\uFEFF/, '');
    for (const line of body.split(/\\r?\\n/)) {
      const hit = /^\\s*([A-Z0-9_]+)\\s*=\\s*(.+?)\\s*$/.exec(line);
      if (hit && hit[1] === key) return hit[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    /* 没 .env 就用回落值 */
  }
  return '';
}

/** 端口优先读工程自己的 .env，读不到才用 tools.json 里的 fallback */
function resolvePort() {
  const base = manifest.baseUrl || {};
  if (base.url) return base.url.replace(/\\/+$/, '');
  const port = Number(envValue(base.file, base.key)) || Number(base.port) || 0;
  return \`http://127.0.0.1:\${port || base.fallback || 80}\`;
}

/** 写接口在服务端配了口令时要带 Bearer；口令只在运行时从 .env 取。 */
function resolveAuth() {
  const spec = manifest.auth || {};
  const token = envValue(spec.file || '.env', spec.key);
  return token ? { Authorization: \`Bearer \${token}\` } : {};
}

const BASE = resolvePort();
const AUTH = resolveAuth();
/**
 * 人管控闸：manifest.humanOnlyTools 里的工具默认不暴露给云端模型。
 * 要让某个 MCP 客户端代人操作，显式设 MCP_HUMAN=1（或 manifest.humanFlag 指定的变量）。
 * tools/list 与 tools/call 都走 TOOLS，藏起来的工具调也调不到。
 */
const ALLOW_HUMAN = process.env[manifest.humanFlag || 'MCP_HUMAN'] === '1';
const HUMAN_ONLY = new Set(manifest.humanOnlyTools || []);
const TOOLS = new Map((manifest.tools || [])
  .filter((tool) => ALLOW_HUMAN || !HUMAN_ONLY.has(tool.name))
  .map((tool) => [tool.name, tool]));

function send(message) {
  process.stdout.write(\`\${JSON.stringify(message)}\\n\`);
}

function ok(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function schemaOf(tool) {
  const properties = {};
  const required = [];
  for (const param of tool.params || []) {
    properties[param.name] = {
      type: param.type || 'string',
      description: param.description || param.name,
      ...(param.enum ? { enum: param.enum } : {}),
    };
    if (param.required) required.push(param.name);
  }
  if (tool.body) {
    properties.body = {
      type: 'object',
      description: tool.bodyDescription || '请求体（对象）',
    };
    if (tool.bodyRequired) required.push('body');
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

async function callTool(name, args) {
  const tool = TOOLS.get(name);
  if (!tool) throw new Error(\`没有这个工具：\${name}\`);
  const input = args && typeof args === 'object' ? args : {};

  let url = BASE + tool.path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, key) => {
    const value = input[key];
    if (value === undefined || value === null || value === '') throw new Error(\`缺少路径参数 \${key}\`);
    return encodeURIComponent(String(value));
  });
  const query = new URLSearchParams();
  for (const param of tool.params || []) {
    if (param.in !== 'query') continue;
    const value = input[param.name];
    if (value === undefined || value === null || value === '') continue;
    query.set(param.name, String(value));
  }
  if ([...query.keys()].length) url += (url.includes('?') ? '&' : '?') + query.toString();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const response = await fetch(url, {
      method: tool.method || 'GET',
      headers: { 'Content-Type': 'application/json', ...(manifest.headers || {}), ...AUTH },
      body: tool.method && tool.method !== 'GET' && tool.body
        ? JSON.stringify(input.body === undefined ? {} : input.body)
        : undefined,
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(\`HTTP \${response.status}：\${raw.slice(0, 300)}\`);
    let text = raw;
    try {
      text = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      /* 不是 JSON 就原样回 */
    }
    return { content: [{ type: 'text', text }], isError: false };
  } catch (error) {
    const reason = error.name === 'AbortError' ? \`超时（\${TIMEOUT}ms）\` : error.message;
    return { content: [{ type: 'text', text: \`调用 \${manifest.service} 失败：\${reason}\` }], isError: true };
  } finally {
    clearTimeout(timer);
  }
}

async function handle(message) {
  const { id, method, params } = message;
  // 通知（没有 id）不需要回：initialized / cancelled 之类
  if (id === undefined || id === null) return;

  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      return ok(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, {
        tools: [...TOOLS.values()].map((tool) => ({
          name: tool.name,
          title: tool.title || tool.name,
          description: tool.description || tool.name,
          inputSchema: schemaOf(tool),
        })),
      });
    case 'tools/call': {
      const result = await callTool(params && params.name, (params && params.arguments) || {});
      return ok(id, result);
    }
    case 'resources/list':
      return ok(id, { resources: [] });
    case 'prompts/list':
      return ok(id, { prompts: [] });
    default:
      return fail(id, -32601, \`不支持的方法：\${method}\`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法 JSON' } });
  }
  handle(message).catch((error) => {
    if (message && message.id !== undefined) fail(message.id, -32603, error.message);
  });
});
`;
}

function checkSource() {
  return `#!/usr/bin/env node
'use strict';

/**
 * MCP 自检：拉起 mcp/server.js，走一遍 initialize → tools/list → tools/call（可跳过）。
 *
 *   node scripts/check-mcp.js            只验协议与工具清单（服务没起也能过）
 *   node scripts/check-mcp.js --live     额外真调第一个只读工具（需要服务在线）
 *
 * 零依赖：直接按 stdio 的 JSON-RPC 发消息，不引 SDK。
 */

const path = require('node:path');
const { spawn } = require('node:child_process');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'mcp', 'server.js');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'tools.json'), 'utf8'));
const live = process.argv.includes('--live');

let failed = 0;
const ok = (label, pass, detail) => {
  if (pass) {
    console.log(\`  ✓ \${label}\`);
    return true;
  }
  failed += 1;
  console.log(\`  ✗ \${label}\${detail ? \`：\${detail}\` : ''}\`);
  return false;
};

const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'] });
let buffer = '';
const pending = new Map();
let seq = 0;

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id && pending.has(message.id)) {
      const { resolve } = pending.get(message.id);
      pending.delete(message.id);
      resolve(message);
    }
  }
});

child.stderr.on('data', (chunk) => process.stderr.write(chunk));

function request(method, params) {
  seq += 1;
  const id = seq;
  child.stdin.write(\`\${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\\n\`);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve });
    setTimeout(() => reject(new Error(\`\${method} 超时\`)), 15000);
  });
}

(async () => {
  console.log(\`自检 \${manifest.service}（\${manifest.tools.length} 个工具）\`);

  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'check-mcp', version: '1.0.0' },
  });
  ok('initialize', Boolean(init.result && init.result.serverInfo), JSON.stringify(init.error || {}));
  child.stdin.write(\`\${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\\n\`);

  const listed = await request('tools/list');
  const tools = (listed.result && listed.result.tools) || [];
  ok('tools/list 有工具', tools.length > 0, \`实际 \${tools.length}\`);
  // humanOnlyTools 默认不暴露给云端模型，只有 MCP_HUMAN=1 时才全部出现
  const humanOnly = new Set(manifest.humanOnlyTools || []);
  const allowHuman = process.env.MCP_HUMAN === '1';
  const expected = manifest.tools.filter((tool) => allowHuman || !humanOnly.has(tool.name));
  ok('工具数对得上 tools.json（扣掉人管控工具）',
    tools.length === expected.length, \`预期 \${expected.length} / 返回 \${tools.length}\`);
  ok('人管控工具确实被藏起来',
    allowHuman || tools.every((tool) => !humanOnly.has(tool.name)),
    tools.filter((tool) => humanOnly.has(tool.name)).map((tool) => tool.name).join(','));
  ok('每个工具都有 inputSchema', tools.every((tool) => tool.inputSchema && tool.inputSchema.type === 'object'));

  if (live && tools.length) {
    const target = tools.find((tool) => !(manifest.tools.find((item) => item.name === tool.name).params || [])
      .some((param) => param.required)) || tools[0];
    const called = await request('tools/call', { name: target.name, arguments: {} });
    const text = called.result && called.result.content && called.result.content[0] ? called.result.content[0].text : '';
    ok(\`真调 \${target.name}\`, Boolean(called.result) && !called.result.isError, String(text).slice(0, 160));
  }

  child.kill();
  console.log(failed ? \`\\n自检失败：\${failed} 项\` : '\\n自检通过');
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error(\`自检异常：\${error.message}\`);
  child.kill();
  process.exit(1);
});
`;
}

function clientExample(service, tools) {
  return `${JSON.stringify({
    mcpServers: {
      [service.id]: {
        command: NODE_EXE,
        args: [path.join(service.workDir, 'mcp', 'server.js')],
        env: {},
      },
    },
    _note: `把上面 mcpServers 整段粘进 CodeBuddy（Settings → MCP → Add MCP）或 Claude Desktop 配置；工具：${tools.map((tool) => tool.name).join(' / ')}`,
  }, null, 2)}\n`;
}

/* ------------------------------------------------------------------ 子命令 */

function candidates(services) {
  return services.filter((service) => {
    if (!service.workDir || !fs.existsSync(service.workDir)) return false;
    if (isSelfService(service) || isModelWorker(service)) return false;
    if (service.mcp) return false;
    if (fs.existsSync(path.join(service.workDir, 'mcp'))) return false;
    const endpoints = parseEndpoints(service.workDir);
    return endpoints.some((item) => item.method === 'GET' && !item.path.startsWith('/health'));
  });
}

function gen(service, options) {
  const opts = options || {};
  const workDir = service.workDir;
  const endpoints = parseEndpoints(workDir);
  const limit = Number(opts.limit) || 12;
  const tools = toolsOf(service, endpoints, limit);
  if (!tools.length) return { skipped: '没有可用的 GET 端点' };

  const mcpDir = path.join(workDir, 'mcp');
  fs.mkdirSync(mcpDir, { recursive: true });

  const port = portOf(service);
  const manifest = {
    service: service.id,
    server: service.id,
    title: service.name || service.id,
    version: '0.1.0',
    description: service.desc ? text(service.desc, 200) : '',
    baseUrl: {
      file: '.env',
      key: (service.port && service.port.key) || '',
      fallback: port.port || 80,
    },
    timeoutMs: 20000,
    generatedBy: 'ServiceBoard/scripts/tools/mcp.js',
    generatedAt: new Date().toISOString(),
    tools,
  };

  const toolsFile = path.join(mcpDir, 'tools.json');
  const kept = !opts.force && fs.existsSync(toolsFile);
  if (!kept) {
    fs.writeFileSync(toolsFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } else {
    // 尊重手改：只补新端点，不覆盖已有工具
    const existing = JSON.parse(fs.readFileSync(toolsFile, 'utf8'));
    const names = new Set((existing.tools || []).map((tool) => tool.name));
    const added = tools.filter((tool) => !names.has(tool.name));
    if (added.length) {
      existing.tools = [...(existing.tools || []), ...added];
      fs.writeFileSync(toolsFile, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    }
    manifest.tools = existing.tools || tools;
  }

  fs.writeFileSync(path.join(mcpDir, 'server.js'), serverSource(manifest.title), 'utf8');
  fs.writeFileSync(path.join(mcpDir, 'example.json'), clientExample(service, manifest.tools), 'utf8');

  const scriptsDir = path.join(workDir, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  // 两种布局：旧工程在 scripts/ 根，按领域切分过的工程在 scripts/checks/（ROOT 退两层，模板不能覆盖它）
  const checksFile = path.join(scriptsDir, 'checks', 'check-mcp.js');
  const legacyFile = path.join(scriptsDir, 'check-mcp.js');
  if (!fs.existsSync(checksFile) && (!fs.existsSync(legacyFile) || opts.force)) {
    fs.writeFileSync(legacyFile, checkSource(), 'utf8');
  }

  return { tools: manifest.tools, kept };
}

function scan(services) {
  const rows = services.map((service) => {
    const port = portOf(service);
    const workDir = service.workDir || '';
    const isSelf = isSelfService(service);
    const endpoints = workDir && !isSelf && !isModelWorker(service) && fs.existsSync(workDir) ? parseEndpoints(workDir) : [];
    const gets = endpoints.filter((item) => item.method === 'GET' && !item.path.startsWith('/health'));
    const mcpDir = workDir ? path.join(workDir, 'mcp') : '';
    const hasFiles = Boolean(mcpDir && fs.existsSync(mcpDir));
    const declared = Boolean(service.mcp);
    return {
      id: service.id,
      name: service.name || service.id,
      layer: service.layer || '',
      domain: service.domain || '',
      kind: service.kind || '',
      port: port.port,
      workDir: Boolean(workDir),
      api: gets.length,
      http: endpoints.length,
      declared,
      hasFiles,
      tools: declared && Array.isArray(service.mcp.tools) ? service.mcp.tools.length : 0,
      // 有 HTTP 服务但只有 POST / 健康检查的，不是"无接口"，别混进 n/a
      status: isSelf ? 'self' : declared ? 'done' : hasFiles ? 'files-only' : gets.length ? 'candidate' : endpoints.length ? 'http-only' : 'n/a',
    };
  });

  const byStatus = (status) => rows.filter((row) => row.status === status);
  console.log(`服务 ${rows.length} 个：已登记 MCP ${byStatus('done').length} · 有文件未登记 ${byStatus('files-only').length} · 可补 ${byStatus('candidate').length} · 仅写接口 ${byStatus('http-only').length} · 平台自身 ${byStatus('self').length} · 不适用 ${byStatus('n/a').length}`);

  const lines = [];
  lines.push('# 架构 MCP 覆盖表');
  lines.push('');
  lines.push('> 由 `node scripts/tools/mcp.js scan` 生成。判定依据：`data/assets/mcp.json` 是否登记了该服务的 `mcp`；');
  lines.push('> 文件存在但未登记会标成 `有文件未登记`（`node scripts/tools/mcp.js register` 可补登记）。');
  lines.push('> `可补` = 代码里找得到 `GET /api/*`（README 接口表，或 router.js 里的路由声明），目录里还没有 `mcp/`。');
  lines.push('> `仅写接口` = 有 HTTP 服务，但只暴露 POST / 健康检查，工具得手写进 `mcp/tools.json`。');
  lines.push('> `self` = 本平台自己（ServiceBoard），不给自身生成 MCP。');
  lines.push('> `n/a` = 扫不到任何 HTTP 路由（基础设施 / 模型 / 客户端），不做。');
  lines.push('');
  lines.push(`生成时间：${new Date().toISOString().slice(0, 19).replace('T', ' ')}　服务总数：${rows.length}`);
  lines.push('');
  lines.push('| 状态 | 数量 |');
  lines.push('| --- | --- |');
  for (const status of ['done', 'files-only', 'candidate', 'http-only', 'self', 'n/a']) {
    lines.push(`| ${status} | ${byStatus(status).length} |`);
  }
  lines.push('');
  lines.push('| 服务 | 层 / 域 | 端口 | MCP | 工具数 | 可生成工具 | 动作 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  const action = {
    done: '已接入',
    'files-only': '`mcp.js register` 补登记',
    candidate: '`mcp.js gen <id>` 生成',
    'http-only': '手写 `mcp/tools.json`（只有写接口 / 健康检查）',
    self: '平台自身，不生成',
    'n/a': '无 HTTP 接口（基础设施 / 模型 / 客户端），不做',
  };
  for (const row of rows.sort((a, b) => (a.layer + a.domain + a.id).localeCompare(b.layer + b.domain + b.id))) {
    lines.push(`| ${row.id} | ${row.layer} / ${row.domain} | ${row.port || '—'} | ${row.declared ? row.tools + ' 工具' : row.hasFiles ? '有文件' : '—'} | ${row.tools || 0} | ${row.api} | ${action[row.status]} |`);
  }

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  const docFile = path.join(DOCS_DIR, 'mcp-coverage.md');
  fs.writeFileSync(docFile, `${lines.join('\n')}\n`, 'utf8');
  console.log(`清单已写入 ${docFile}`);
  for (const row of byStatus('candidate')) console.log(`  可补：${row.id}（${row.api} 个 GET 端点）`);
  return rows;
}

function register(services) {
  const file = path.join(assetConfig.ASSETS_DIR, 'mcp.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const map = config.services || (config.services = {});
  let changed = 0;
  for (const service of services) {
    if (service.mcp || !service.workDir) continue;
    const toolsFile = path.join(service.workDir, 'mcp', 'tools.json');
    if (!fs.existsSync(toolsFile)) continue;
    const manifest = JSON.parse(fs.readFileSync(toolsFile, 'utf8'));
    const entry = {
      server: manifest.server || service.id,
      transport: 'stdio',
      command: NODE_EXE,
      args: [path.join(service.workDir, 'mcp', 'server.js')],
      tools: (manifest.tools || []).map((tool) => tool.name),
      hint: '由 ServiceBoard/scripts/tools/mcp.js 生成，只是本服务 HTTP 接口的 MCP 外壳',
    };
    map[service.id] = entry;
    changed += 1;
    console.log(`登记 ${service.id}：${entry.tools.length} 个工具`);
  }
  if (changed) fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  console.log(`共登记 ${changed} 个服务`);
}

function check(services, only) {
  const list = only ? services.filter((service) => service.id === only) : services.filter((service) => service.mcp);
  let bad = 0;
  for (const service of list) {
    const script = [
      path.join(service.workDir || '', 'scripts', 'checks', 'check-mcp.js'),
      path.join(service.workDir || '', 'scripts', 'check-mcp.js'),
    ].find((file) => fs.existsSync(file));
    if (!script) {
      console.log(`跳过 ${service.id}：没有 scripts/checks/check-mcp.js 或 scripts/check-mcp.js（非 JS 实现或未生成）`);
      continue;
    }
    try {
      const output = execFileSync(NODE_EXE, [script], { cwd: service.workDir, encoding: 'utf8', timeout: 60000 });
      const last = output.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      console.log(`✓ ${service.id}：${last}`);
    } catch (error) {
      bad += 1;
      const detail = (error.stdout || error.message || '').trim().split(/\r?\n/).slice(-3).join(' / ');
      console.log(`✗ ${service.id}：${detail}`);
    }
  }
  if (bad) {
    console.log(`\n${bad} 个服务自检失败`);
    process.exitCode = 1;
  }
}

/* ------------------------------------------------------------------ 入口 */

function main() {
  const [command, arg] = process.argv.slice(2);
  const services = loadServices();
  switch (command) {
    case 'scan':
      scan(services);
      break;
    case 'gen': {
      const targets = arg === '--all'
        ? candidates(services)
        : services.filter((service) => service.id === arg);
      if (!targets.length) {
        console.log(arg === '--all' ? '没有可生成的服务' : `没有这个服务：${arg}`);
        process.exitCode = 1;
        break;
      }
      for (const service of targets) {
        try {
          const result = gen(service, { force: process.argv.includes('--force') });
          if (result.skipped) {
            console.log(`跳过 ${service.id}：${result.skipped}`);
            continue;
          }
          console.log(`${result.kept ? '补' : '生成'} ${service.id}：${result.tools.length} 个工具 → ${path.join(service.workDir, 'mcp')}`);
        } catch (error) {
          console.log(`✗ ${service.id}：${error.message}`);
          process.exitCode = 1;
        }
      }
      break;
    }
    case 'register':
      register(services);
      break;
    case 'check':
      check(services, arg);
      break;
    default:
      console.log('用法：node scripts/tools/mcp.js scan | gen <id> | gen --all [--force] | register | check [id]');
  }
}

main();
