'use strict';

/* ===== MCP 能力登记（`data/services/<id>.json` 的 `mcp`） =====
 * 这个字段只回答一件事：**这个服务有没有把能力暴露成 MCP（Model Context Protocol）工具**，
 * 也就是"能不能被 AI 客户端用自然语言直接调"。有它，卡片右下角才会出现 🔧 角标，
 * 详情抽屉里才会给出接入方式、启动命令与工具清单。
 *
 * 为什么要在看板上登记、而不是靠扫代码猜：
 *  - 卡片角标和详情是给人看的，得能解释"凭什么说它有 MCP"（命令 + 工具名就是证据）；
 *  - 扫目录猜会误判（依赖里装了 mcp 包 ≠ 这个服务是 MCP server），
 *    而且看板不该去读别人工程的源码；
 *  - 约定大于配置：服务自己声明，`docs/guide.md` §3.1 有字段说明。
 *
 * 归一化后下发给 `/api/state`（`services[].mcp`）与树/分层图（卡片角标用），
 * 前端不再自己拼文案——`brief` / `title` 只在这里生成一份。
 */

/** MCP 的三种传输：stdio（子进程，最常见）、http、sse */
const TRANSPORTS = new Set(['stdio', 'http', 'sse']);
const DEFAULT_TRANSPORT = 'stdio';

function text(value, limit = 600) {
  const out = typeof value === 'string' ? value.trim() : '';
  return out.length > limit ? `${out.slice(0, limit)}…` : out;
}

/** 字符串数组：去空、去重、保持声明顺序（工具清单的顺序就是介绍顺序） */
function list(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** 带空格的路径要补引号，否则粘进 mcp 配置里会被拆成两个参数 */
function quote(value) {
  return /\s/.test(value) ? `"${value}"` : value;
}

/** 拼一条能直接粘进客户端配置的命令行 */
function commandLineOf(command, args) {
  const parts = [command, ...args].filter(Boolean);
  return parts.map((part, index) => (index === 0 ? quote(part) : part)).join(' ');
}

/**
 * 归一化服务的 `mcp` 声明。
 * 认不出的写法收进 issues（warn，不阻断页面）——MCP 登记错了不该让看板打不开，
 * 但必须在「配置问题」里看得见，否则角标会长期挂着一条不成立的声明。
 *
 * @param {object} raw     服务文件里的 mcp 原文
 * @param {string} serviceId 服务 id（报错定位用，也是 server 名的兜底）
 * @param {string} serviceName 服务显示名（title 文案用）
 * @param {Array}  issues  收集配置问题
 * @returns {null | object}
 */
function normalize(raw, serviceId, serviceName, issues) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const warn = (code, message) => {
    if (Array.isArray(issues)) issues.push({ level: 'warn', code, service: serviceId, text: message });
  };

  const declared = text(raw.transport).toLowerCase();
  let transport = DEFAULT_TRANSPORT;
  if (declared && !TRANSPORTS.has(declared)) {
    warn('mcp-transport',
      `服务「${serviceId}」的 mcp.transport=${declared} 认不出（可选：stdio / http / sse），已按 stdio 处理`);
  } else if (declared) {
    transport = declared;
  }

  const command = text(raw.command);
  const args = list(raw.args);
  const url = text(raw.url, 300);
  const tools = list(raw.tools);
  // 服务器名：MCP 客户端里注册的名字（mcp.example.json 的 mcpServers.<name>）
  const server = text(raw.server, 60) || text(raw.label, 60) || serviceId;
  const hint = text(raw.hint);
  const note = text(raw.note);

  if (transport === 'stdio' && !command) {
    warn('mcp-no-command',
      `服务「${serviceId}」声明了 mcp（stdio）却没写 command：`
      + '写上是哪个可执行文件拉起 MCP 服务（如 {{PROJECTS_ROOT}}\\X\\bin\\x.exe，参数放 args）');
  }
  if (transport !== 'stdio' && !url) {
    warn('mcp-no-url',
      `服务「${serviceId}」声明了 mcp（${transport}）却没写 url：`
      + '写上是哪个地址对外提供 MCP（如 http://127.0.0.1:{{PORT}}/mcp）');
  }

  const endpoint = transport === 'stdio' ? commandLineOf(command, args) : url;
  const toolText = tools.length ? `${tools.length} 个工具` : '未登记工具清单';
  // 角标的一句话兜底文案：说清"是什么协议、能调几个工具"（title / aria-label 没有 title 时用它）
  const brief = `MCP · ${transport} · ${toolText}`;
  // 角标的原生 title（触屏/键盘也能读到的兜底说明）
  const title = `${serviceName || serviceId} 具备 MCP：${transport} · ${toolText}`
    + `${hint ? `。${hint}` : ''}（点开卡片看接入详情）`;

  return { server, transport, command, args, url, endpoint, tools, hint, note, brief, title };
}

module.exports = { TRANSPORTS, normalize };
