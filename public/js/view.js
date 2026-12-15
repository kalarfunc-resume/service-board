/* ===== view —— 状态落地、节点刷新、视图切换、右键菜单、告警条 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// ------------------------------------------------------------ 服务编排图
function indexNodes(nodes) {
  for (const node of nodes || []) {
    // shared 是同一服务在树里的重复引用（children 为空的空壳）。按 id 落表时不能让空壳
    // 盖掉首次展开的那份：否则点开被多处依赖的卡片（知识检索等）时，arch.js 的
    // downstreamOf() 读到空 children，下游连线——包括 requires 的橙色强依赖线——一条都画不出来。
    // 反过来也要兜住：先遇到空壳、后遇到展开节点时，以后者为准。
    const prev = nodeById[node.id];
    if (!prev || (!node.shared && prev.shared)) nodeById[node.id] = node;
    indexNodes(node.children);
  }
}

/** 节点声明的全部上游；后端没给 parents 时退化成单个 parent（老接口兼容） */
function upstreamIds(node) {
  const list = Array.isArray(node && node.parents) ? node.parents.filter(Boolean) : [];
  if (list.length) return list;
  return node && node.parent ? [node.parent] : [];
}

function updateNode(service) {
  // 两种视图（分层架构 / 依赖树）用同一份状态，按 data-service 一起刷
  for (const el of $$(`[data-service="${service.id}"]`)) {
    for (const cls of Array.from(el.classList)) {
      if (cls.startsWith('status-')) el.classList.remove(cls);
    }
    el.classList.add(`status-${service.status}`);
    el.title = `${service.name} · ${service.statusText}`;
    const dot = $('[data-role="dot"]', el);
    if (dot) dot.className = `dot status-${service.status}`;
    // 运行环境层的内存副标题随采样变化，必须跟着刷
    const sub = $('[data-role="sub"]', el);
    if (sub) sub.textContent = service.subtitle || '';
    // 卡片上只留光晕，开关在详情抽屉里；跟状态灯一起刷，不必重建整张卡
    el.classList.toggle('is-guarded', Boolean(service.guarded));
  }
}

// ------------------------------------------------------------ 视图切换
const VIEW_KEY = 'board.view';
const VIEWS = ['arch', 'tree'];
let currentView = VIEWS[0];

function applyView(view) {
  const target = VIEWS.includes(view) ? view : VIEWS[0];
  currentView = target;
  for (const el of $$('[data-view]')) {
    if (VIEWS.includes(el.dataset.view)) el.hidden = el.dataset.view !== target;
  }
  for (const btn of $$('[data-view-pick]')) {
    btn.dataset.active = btn.dataset.viewPick === target ? '1' : '0';
  }
  // 顶部视图切换（ui-segmented）：选项由 uikit-bridge 登记，这里同步选中值
  const seg = $('ui-segmented[data-role="viewSwitch"]');
  if (seg) seg.setAttribute('value', target);
  try {
    localStorage.setItem(VIEW_KEY, target);
  } catch {
    /* 隐私模式下 localStorage 不可写，忽略 */
  }
  // 展开条只属于当前视图：换视图时把已展开的挪到可见的那张卡下面，别留在隐藏层
  for (const id of expandedIds) {
    if (!byId[id]) continue;
    collapse(id);
    insertMore(id);
  }
  // 树是按焦点剪枝画的，换视图/换焦点后要重画一次
  rerenderTree();
  // 分层图刚从 hidden 切回来，尺寸这时才有效：按新宽度重排辖区顺序并重画通道
  if (target === 'arch') rerenderArch();
  else syncFunnels();
}

function closeCtx() {
  const menu = $('#ctxmenu');
  if (menu) menu.hidden = true;
}

function openCtx(x, y) {
  const menu = $('#ctxmenu');
  if (!menu) return;
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 12)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 12)}px`;
}

/** 服务告警条 HTML。结构与 views/index.ejs 里的 .warnings 段必须一致（首屏服务端直出，之后每轮 tick 由这里重画） */
function warningsHtml(list) {
  return (list || []).map((text) => `<ui-alert type="warning">${esc(text)}</ui-alert>`).join('');
}

let lastWarningsHtml = '';

function applyWarnings(list) {
  const box = $('[data-role="warnings"]');
  if (!box) return;
  const html = warningsHtml(list);
  if (html !== lastWarningsHtml) {
    box.innerHTML = html;
    lastWarningsHtml = html;
  }
  box.hidden = !html;
}

// ------------------------------------------------------------ 置顶告警（版本更新）
// 关掉后按 PID 记住：同一个进程不再烦人，重启平台（PID 变了）后若仍有漂移会重新出现。
const PIN_DISMISS_KEY = 'board.drift.dismissed';

/**
 * 置顶那条（`views/index.ejs` 的 `.pinbar`）：代码在进程启动后被改过 → 服务有版本更新。
 * 结构由服务端直出（含「重启」与「×」），这里只负责显隐、文案与悬停提示——
 * 别整段重画：那样会把「重启中…」的 disabled 状态冲掉。
 */
function applyPinbar(board) {
  const bar = $('[data-role="pinbar"]');
  if (!bar) return;
  const pid = board && board.pid ? String(board.pid) : '';
  const dismissed = Boolean(pid) && readStore(PIN_DISMISS_KEY) === pid;
  bar.hidden = !(board && board.stale) || dismissed;
  // 它是 sticky 的：露出来时把右侧硬件栏的贴顶位置往下推，免得滚动时压住 CPU 块
  document.documentElement.style.setProperty(
    '--pin-h',
    bar.hidden ? '0px' : `${bar.offsetHeight + 12}px`
  );
  const text = $('[data-role="pinbarText"]', bar);
  if (text && board && board.warning) {
    text.textContent = board.warning;
    text.title = board.detail || '';
  }
}

/** 手动关掉置顶告警：只记"这个 PID 已经看过"，不写服务端状态 */
function dismissPinbar(button) {
  const pid = state && state.board && state.board.pid ? String(state.board.pid) : '';
  if (pid) writeStore(PIN_DISMISS_KEY, pid);
  const bar = button.closest('[data-role="pinbar"]');
  if (bar) bar.hidden = true;
}
