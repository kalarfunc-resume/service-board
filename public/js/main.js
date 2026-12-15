/* ===== main —— 事件绑定与首屏启动（必须最后加载） =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// 辖区单击要等 dblclick 定不了性才执行：浏览器双击时也会先发两次 click，
// 不拦就会"闪一下再展开"。
let domainClickTimer = null;
// 窗口尺寸变了要重新按实测宽度排一次组；防抖，别在拖拽窗口时反复整块重绘
let archResizeTimer = null;

/** 顶部图例：不显示规划节点时，「规划中」这个图例项一起收起来
 *  （不然图例在解释一个图里根本不存在的状态） */
function syncPlannedLegend() {
  const item = $('[data-legend="planned"]');
  if (item) item.hidden = !showPlanned;
}

/** 单击辖区：高亮它归属的调度者与这片辖区（不挪位、不画线）；再点同一个熄灭 */
function pinDomain(id) {
  const wasPinned = pinnedParent === id;
  if (!$('#detail').hidden) closeDetail();   // closeDetail 会重置 pin，先收再设
  pinnedParent = wasPinned ? null : id;
  rerenderArch();
}

document.addEventListener('click', (event) => {
  // 下拉必须在所有分支之前判：下面每条分支都 return，
  // 点中右侧「运行中」列表那类带 data-service 的地方就永远收不起来。
  if (!event.target.closest('#modelPicker') && !event.target.closest('[data-action="models"]')) {
    closePicker();
  }
  // 「打包为应用」弹窗的事件由 package.js 自己处理：这里直接让路，
  // 否则点弹窗会被下面"点空白处关详情"当成背景。
  if (event.target.closest('#packageModal')) return;
  // 右栏「内存」卡右下角的「释放 WSL」：必须早于空白点击（否则会被当成关详情）
  const envRelease = event.target.closest('[data-env-release]');
  if (envRelease) {
    event.preventDefault();
    releaseWsl(envRelease);
    return;
  }
  const pick = event.target.closest('[data-view-pick]');
  if (pick) {
    applyView(pick.dataset.viewPick);
    closeCtx();
    return;
  }
  // 置顶告警（版本更新）上的按钮：要排在 [data-service] / 空白点击之前，
  // 否则都会被当成"点空白处关详情"。
  if (event.target.closest('[data-pinbar-close]')) {
    dismissPinbar(event.target.closest('[data-pinbar-close]'));
    return;
  }
  const boardRestart = event.target.closest('[data-board-restart]');
  if (boardRestart) {
    restartBoard(boardRestart);
    return;
  }
  // 卡片上的「↗ 打开」：新标签打开服务自己的页面，不打开详情、不触发启停
  const open = event.target.closest('[data-open]');
  if (open) {
    event.preventDefault();
    event.stopPropagation();
    window.open(open.dataset.open, '_blank', 'noopener');
    return;
  }
  // 卡片上的快捷开关：必须比 [data-service] 先判断，否则会被当成"打开详情"
  const quick = event.target.closest('[data-quick]');
  if (quick) {
    event.preventDefault();
    callControl(quick, quick.dataset.quick);
    return;
  }
  const modelApply = event.target.closest('[data-role="pickerApply"]');
  if (modelApply) {
    applyPicked(modelApply);
    return;
  }
  const modelUnload = event.target.closest('[data-model-unload]');
  if (modelUnload) {
    unloadModel(modelUnload, modelUnload.dataset.modelUnload);
    return;
  }
  const bulk = event.target.closest('[data-bulk]');
  if (bulk) {
    bulkControl(bulk);
    return;
  }
  if (event.target.closest('[data-close-detail]')) {
    closeDetail();
    return;
  }
  const action = event.target.closest('[data-action]');
  if (action) {
    if (action.dataset.action === 'warmup') warmup(action);
    if (action.dataset.action === 'models') openPicker(action);
    if (action.dataset.action === 'config') openConfig(action.dataset.id);
    if (action.dataset.action === 'restart') restartNode(action);
    if (action.dataset.action === 'package') openPackage(action.dataset.id);
    if (action.dataset.action === 'guard') toggleGuard(action);
    if (action.dataset.action === 'start' || action.dataset.action === 'stop') {
      callControl(action, action.dataset.action);
    }
    return;
  }
  const target = event.target.closest('[data-service]');
  if (target) {
    const id = target.dataset.service;
    // 已经选中（蓝外框）的卡片再点一下：就地切换展开 / 收起，不再重开详情、不再重画树
    if (id === detailId) {
      toggleExpand(id);
      return;
    }
    // 以依赖树顶部那条（.tree-bar）为准判断是不是树视图：树视图下有两种呈现
    // （焦点剪枝的缩进树 / 全景依赖网络），缩进树容器被藏起来不代表不在树视图
    const treeBar = $('[data-role="treeBar"]');
    const inTree = Boolean(treeBar && !treeBar.hidden);
    // 依赖树默认只看焦点节点：点了谁就把谁当新焦点。全景模式下也记一笔，
    // 取消勾选时就能直接落在这个节点周围。
    // 必须等 openDetail 改完 detailId 再重画，否则剪枝用的还是上一个焦点
    if (inTree) treeFocusId = id;
    openDetail(id);
    if (inTree) {
      writeStore(TREE_FOCUS_KEY, treeFocusId);
      if (treeFull) syncTreeBar();
      else rerenderTree();
    }
    return;
  }
  // 点辖区（接口登记卡组成的那组框）→ 把它上方的 owner pin 起来做高亮，
  // 不挪位、不打开详情。双击则是展开辖区（见下面的 dblclick）。
  // 必须排在 [data-service] 之后：辖区里的卡片也在这个框内，先到先得。
  const domain = event.target.closest('[data-domain]');
  if (domain) {
    const id = domain.dataset.domain;
    if (domainClickTimer) return;   // 这一下是多击里的后一下，交给 dblclick 定性
    domainClickTimer = setTimeout(() => {
      domainClickTimer = null;
      pinDomain(id);
    }, 240);
    return;
  }
  if (event.target.closest('[data-close]') || event.target === $('#configModal')) {
    closeConfig();
  }
  if (!event.target.closest('#ctxmenu')) closeCtx();
  // 点空白处（背景、层框、间隙、提示语…）就关掉详情：抽屉一收，右栏自动回到
  // 默认的 CPU / 显卡面板，不用非得去点「关闭」。抽屉本身、顶栏、浮窗、弹窗都不算空白。
  if (!$('#detail').hidden && !event.target.closest('#detail, .hud, .topbar, #configModal, #ctxmenu')) {
    closeDetail();
  }
});

// 双击辖区：展开成华容道（选中的居中最大化、左右邻压成竖排条），再双击收起。
// 挂 click 上的那份延迟会被这里撤掉，所以双击不会顺带触发置顶。
document.addEventListener('dblclick', (event) => {
  const domain = event.target.closest('[data-domain]');
  if (!domain) return;
  clearTimeout(domainClickTimer);
  domainClickTimer = null;
  toggleDomainFocus(domain.dataset.domain);
});

// 详情信息块：长按满 0.5 秒才进入拖动排序；普通点击/划词不受影响
document.addEventListener('pointerdown', (event) => {
  const cell = event.target.closest('.detail-grid .dcell[data-field]');
  if (!cell || event.button !== 0) return;
  const startX = event.clientX;
  const startY = event.clientY;
  let dragging = false;
  fieldHold = true;
  cell.classList.add('is-holding');   // 按住期间给个进度提示，进度环 0.5 秒走满
  const hold = setTimeout(() => {
    dragging = true;
    cell.classList.remove('is-holding');
    startFieldDrag(cell);
  }, FIELD_HOLD_MS);
  const bail = (ev) => {
    // 没到时间就移开 = 这是一次普通操作，取消拖动
    if (ev.type === 'pointermove' && Math.hypot(ev.clientX - startX, ev.clientY - startY) <= 6) return;
    clearTimeout(hold);
    fieldHold = false;
    if (!dragging) cell.classList.remove('is-holding');
    window.removeEventListener('pointermove', bail);
    window.removeEventListener('pointerup', bail);
  };
  window.addEventListener('pointermove', bail);
  window.addEventListener('pointerup', bail);
});

// 多选下拉的勾选状态：只存 id，渲染时按 picked 回填，避免 DOM 重建丢状态
document.addEventListener('change', (event) => {
  // 顶部「显示规划图」：默认关（规划节点不画、图例里也不出现"规划中"）
  const plannedBox = event.target.closest('[data-role="showPlanned"]');
  if (plannedBox) {
    showPlanned = plannedBox.checked;
    writeStore(SHOW_PLANNED_KEY, showPlanned ? '1' : '0');
    syncPlannedLegend();
    // 规划服务里有十几个是各自独立的根（云盘、影院、书架、百科…），
    // 依赖树默认只画焦点节点的上下游，勾了也还是看不见它们——勾上时顺手切全景，
    // 否则"勾选后没有全部出现"会一直被当成漏配。
    if (showPlanned && !treeFull) {
      treeFull = true;
      writeStore(TREE_FULL_KEY, '1');
      const fullBox = $('[data-role="treeFull"]');
      if (fullBox) fullBox.checked = true;
    }
    // 结构变了（服务清单/分层分组都不同），强制重建而不是只刷状态
    lastStructure = '';
    if (rawState) render(rawState);
    return;
  }
  // 依赖树的「展示全景」：勾上摊开整棵树，取消回到单节点上下游
  const full = event.target.closest('[data-role="treeFull"]');
  if (full) {
    treeFull = full.checked;
    writeStore(TREE_FULL_KEY, treeFull ? '1' : '0');
    rerenderTree();
    return;
  }
  const box = event.target.closest('[data-pick]');
  if (!box) return;
  const id = box.dataset.pick;
  if (box.checked) picked.add(id);
  else picked.delete(id);
  box.closest('.picker-row')?.classList.toggle('is-checked', box.checked);
  if (modelsCache) syncPickerFoot(modelsCache);
});

// 在服务编排的背景大方框上右键切换视图风格
const stage = $('#stage');
if (stage) {
  stage.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openCtx(event.clientX, event.clientY);
  });
}

document.addEventListener('keydown', (event) => {
  // 卡片里的快捷开关/MCP 角标都是 span+tabindex，键盘要能当按钮用
  if (event.key === 'Enter' || event.key === ' ') {
    const hit = event.target.closest('[data-quick], [data-open], [data-mcp]');
    if (hit) {
      event.preventDefault();
      hit.click();
      return;
    }
  }
  if (event.key !== 'Escape') return;
  closeCtx();
  const packageModal = $('#packageModal');
  if (packageModal && !packageModal.hidden) {
    closePackage();
    return;
  }
  const picker = $('#modelPicker');
  if (picker && !picker.hidden) {
    closePicker();
    return;
  }
  if (!$('#detail').hidden) closeDetail();
  else closeConfig();
});

// MCP 说明浮层：默认落在卡片下方。节点已「就地展开」时，下面挂着简略信息块，
// 浮层得挪开，否则刚展开的内容会被整块盖住。用 pointerover 委托：卡片每轮状态刷新
// 可能被重建，监听不能挂在具体节点上；relatedTarget 在卡内就跳过，只在"重新进入"时算一次。
document.addEventListener('pointerover', (event) => {
  const card = event.target.closest('.arch-card.has-mcp, .svc.has-mcp');
  if (!card || (event.relatedTarget && card.contains(event.relatedTarget))) return;
  const tip = card.querySelector('.mcp-tip');
  if (!tip) return;
  tip.classList.remove('mcp-tip--above', 'mcp-tip--side');
  const node = card.closest('.arch-node, .org-node');
  const box = card.closest('.arch, .org');
  if (!node || !box || !node.querySelector(':scope > .card-more')) return;
  const cb = card.getBoundingClientRect();
  const bb = box.getBoundingClientRect();
  // 上方够高就往上浮，其次往右；都不够才维持默认（浮层 pointer-events:none，不挡点击）
  if (cb.top - bb.top >= tip.offsetHeight + 12) tip.classList.add('mcp-tip--above');
  else if (bb.right - cb.right >= tip.offsetWidth + 12) tip.classList.add('mcp-tip--side');
});

const refreshBtn = $('#refreshBtn');
if (refreshBtn) refreshBtn.addEventListener('click', () => { tick(true); tickHost(); });

const cfgForm = $('#cfgForm');
if (cfgForm) cfgForm.addEventListener('submit', submitConfig);
// ui-button 不转发原生 type/form（内部固定 type=button），「保存」靠这里手动触发校验提交
document.addEventListener('click', (event) => {
  if (!event.target.closest('[data-role="cfgSave"]')) return;
  if (!cfgForm) return;
  if (cfgForm.requestSubmit) cfgForm.requestSubmit();
  else cfgForm.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { tick(true); tickHost(); }
});

// 「显示规划图」的首屏回填：SSR 默认按"不显示"渲染（服务端读不到 localStorage），
// 这里把勾选状态、图例里的「规划中」对齐到本地存的偏好
const plannedToggle = $('[data-role="showPlanned"]');
if (plannedToggle) plannedToggle.checked = showPlanned;
syncPlannedLegend();

let savedView = VIEWS[0];
try {
  savedView = localStorage.getItem(VIEW_KEY) || VIEWS[0];
} catch {
  /* 忽略 */
}
// 支持 ?view=tree 直接进指定视图（方便分享/调试）
const urlView = new URLSearchParams(window.location.search).get('view');
if (VIEWS.includes(urlView)) savedView = urlView;
applyView(savedView);

// 详情抽屉要贴住顶栏下沿：顶栏高度会随按钮换行变化，量出来喂给 CSS 变量
const topbar = $('.topbar');
if (topbar) {
  const syncTopbar = () => {
    document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`);
    syncFunnels();   // 窗口变化后卡片/辖区尺寸都变了，展开态的通道要重量
    clearTimeout(archResizeTimer);
    archResizeTimer = setTimeout(() => {
      const archEl = $('[data-role="arch"]');
      // 折行位置变了，辖区可能该换到另一组前面：按新宽度重新排一次
      if (archEl && !archEl.hidden) rerenderArch();
    }, 120);
  };
  syncTopbar();
  window.addEventListener('resize', syncTopbar);
}

// UIKit 就绪后把顶部视图切换（ui-segmented）接上：注入选项、对齐当前视图、
// ui-change → applyView。经典脚本先于 module 执行，初始化元素时尚未升级，故挂这里。
document.addEventListener('uikit-ready', () => {
  const seg = $('ui-segmented[data-role="viewSwitch"]');
  if (!seg || !window.UIKIT_VIEW_OPTIONS) return;
  seg.options = window.UIKIT_VIEW_OPTIONS;
  seg.setAttribute('value', currentView);
  seg.addEventListener('ui-change', (event) => applyView((event.detail || {}).value));
});

tick(true);
tickHost();
hostTimer = setInterval(tickHost, HOST_REFRESH_MS);
window.addEventListener('beforeunload', () => clearInterval(hostTimer));
