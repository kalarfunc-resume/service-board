/* ===== core —— 全局状态、选择器、缓存与格式化工具 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';


const REFRESH_MS = window.__REFRESH_MS__ || 3000;
const HOST_REFRESH_MS = 2000;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

let state = null;
let byId = {};
let nodeById = {};
let lastHost = null;
let detailId = null;
let timer = null;
let hostTimer = null;

// 依赖树默认只看一个焦点节点（它 + 上游链路 + 直接下游），勾「展示全景」才摊开整棵树
const TREE_FULL_KEY = 'board.tree.full';
const TREE_FOCUS_KEY = 'board.tree.focus';
// 规划中的服务默认不显示（顶部「显示规划图」才放出来）：过滤在 render.js 的 withoutPlanned()
const SHOW_PLANNED_KEY = 'board.show.planned';

function readStore(key) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式下 localStorage 不可写，忽略 */
  }
}

let treeFull = readStore(TREE_FULL_KEY) === '1';
let treeFocusId = readStore(TREE_FOCUS_KEY);
let showPlanned = readStore(SHOW_PLANNED_KEY) === '1';

/** 节点属于哪一层（服务对象本身不带层名，从编排图的分层数据里反查） */
function layerOf(id) {
  for (const layer of (state && state.arch) || []) {
    for (const group of layer.groups || []) {
      if ((group.items || []).some((item) => item.id === id)) return layer.label;
    }
  }
  return '';
}

// 详情头部的小标签按"它是什么东西"来标，而不是它落在第几层：
// 层级已经在编排图上看得很清楚，标签用来回答"这是个什么角色"。
// 口径是企业架构的那套：缓存 / 消息队列 / 网关是**中间件**，库是**数据库**，
// 数据调度是**数据能力**——别把层名（基础设施 / 中间件）当类型印在卡片上。
const NODE_TAGS = {
  web: 'Web应用',
  gateway: '模型网关',
  data: '数据调度',
  // 详情标签按 id 说人话；钉钉卡拆回纯 Stream 服务后不再挂通知路由
  DingTalkService: '钉钉微服务',
  vectordb: '向量库',
  rdb: '关系库',
  // 数据库代理：kind 仍是 data（探活要用 mysql 握手），但标签不能写"数据服务"——
  // 它不存数据，只转连接，标成数据服务会让人以为重启它=动库
  dbproxy: '数据库代理',
  redis: '缓存',
  mq: '消息队列',
  wsl: '运行环境',
  node: 'Node',
  // ADB 调试桥连的是手机这类外部设备，域归「外设」：标签别跟着 kind 叫「能力服务」
  adb: '外设',
  // 独立的 PDF→PNG 微服务：标签说清"处理什么文档"，不跟着 kind 叫"能力服务"
  render: '文档处理',
  // PDF→Markdown 同属文档处理，和 render 一样是"纯微服务"，不面向人直接打开
  pdf2md: '文档处理',
};
const KIND_TAGS = {
  web: 'Web应用',
  app: '家庭应用',
  ability: '能力服务',
  library: '公共库',
  notify: '通知服务',
  gateway: '能力网关',
  proxy: '入口代理',
  data: '数据服务',
  cache: '缓存',
  mq: '消息队列',
  llm: '模型',
  worker: '推理进程',
  env: '运行环境',
  node: 'Node',
};

function nodeTag(service) {
  if (!service) return '';
  // 兜底**不再回落 layer**：层不是类型，回落过一次就把「基础设施」当标签印在了 Kafka 卡上
  return NODE_TAGS[service.id] || KIND_TAGS[service.kind] || '';
}

/**
 * 复用度 = 有多少个服务依赖它（`graph.nodes[].upstreams`，就是详情里「上游」那一列）。
 * 中台不是靠名字封的：被 ≥2 个上游复用、自己又没有面向人的入口，才叫业务中台。
 */
function reuseOf(id) {
  const nodes = (state && state.graph && state.graph.nodes) || [];
  const node = nodes.find((item) => item.id === id);
  const upstreams = (node && node.upstreams) || [];
  return { count: upstreams.length, upstreams };
}

/** 业务中台判据：在服务层 + 被 ≥2 个服务依赖 + 自己不面向最终用户 */
function isBizCenter(service, reuse) {
  if (!service) return false;
  if (service.layer !== '服务层') return false;
  if (service.webUrl) return false;
  return (reuse ? reuse.count : reuseOf(service.id).count) >= 2;
}
let cfgService = null;

function esc(text) {
  return String(text ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

let toastTimer = null;
function toast(message, kind) {
  // UIKit 就绪后走组件库的堆叠提示（右上角、可悬停驻留）；
  // 未就绪（首屏极早期）时退回自带 #toast，绝不报错。
  const api = window.UIKIT && window.UIKIT.toast;
  if (api) {
    const options = { duration: kind === 'err' ? 8000 : 4500 };
    if (kind === 'err') api.error(message, options);
    else if (kind === 'ok') api.success(message, options);
    else api.show(message, options);
    return;
  }
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'err' ? 8000 : 4500);
}

/**
 * 确认框：UIKit 就绪时用 ui-modal 命令式确认（保留 \n 多行），
 * 否则退回 window.confirm。统一返回 Promise<boolean>，调用方 await。
 * 原来同步的 `if (!window.confirm(q)) return;` 迁移为 `if (!(await confirmBox(q))) return;`。
 */
function confirmBox(message, options = {}) {
  const api = window.UIKIT && window.UIKIT.confirmDialog;
  if (api) {
    return api({
      title: options.title || '请确认',
      message,
      confirmText: options.confirmText || '确定',
      cancelText: options.cancelText || '取消',
      danger: Boolean(options.danger),
    });
  }
  return Promise.resolve(window.confirm(message));
}

/** 提示框：UIKit 就绪时用只带「知道了」的确认弹窗，否则退回 window.alert。返回 Promise。 */
function alertBox(message, options = {}) {
  const api = window.UIKIT && window.UIKIT.confirmDialog;
  if (api) return api({ title: options.title || '提示', message, confirmText: '知道了', cancelText: '关闭' });
  window.alert(message);
  return Promise.resolve();
}

/** ISO（UTC）转本地时间串：直接截断会把 UTC 当本地显示，差出一整个时区 */
function fmtTime(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} `
    + `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

function fmtGB(mb) {
  return `${(Number(mb) / 1024).toFixed(1)} GB`;
}

/**
 * 同一行 / 同一层两张卡之间的连线（依赖线）：从侧面出、侧面进。
 * 依赖树（全景网络）与分层图（选中节点的同层上下游）共用，两边口径必须一致。
 *
 * 两条硬性约束，都是为了不出"圈"：
 *  1. 挨着（横向空隙 ≤ 36px）就画直线——空隙里没有绕行的余地，一绕就是个环；
 *  2. 要拱起来时，控制点的横坐标必须落在两卡之间（各取跨度的 35%，最多 90px）。
 *     以前是固定外扩 40~46px，而相邻两张卡的空隙只有 20px，控制点被甩到卡片外侧，
 *     三阶贝塞尔就会绕回来打成一个圈——那是过冲，不是风格。
 */
function siblingLink(x1, y1, x2, y2) {
  const span = Math.abs(x2 - x1);
  const dir = x2 >= x1 ? 1 : -1;
  if (span <= 36) return `M${x1},${y1} L${x2},${y2}`;
  // 拱起量必须小：这层线画在卡片**下面**（z-index:-1），拱高了会被旁边的卡挡住，
  // 看起来像箭头消失在半空；浅拱则始终贴着两卡之间的缝
  const lift = Math.min(12, Math.max(6, span * 0.12));
  const inner = Math.min(span * 0.35, 90);
  const midY = Math.min(y1, y2) - lift;
  return `M${x1},${y1} C${x1 + dir * inner},${midY} ${x2 - dir * inner},${midY} ${x2},${y2}`;
}

async function loadState(force) {
  const response = await fetch('/api/state' + (force ? '?force=1' : ''), {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}
