/* ===== expand —— 卡片就地展开：简略块、拖动排序（FLIP）、收起 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

/** 简略信息 = 详情里拖到最前面的两项；上下游交给连线表达，不在这里重复 */
function moreHtml(id) {
  const service = byId[id];
  if (!service) return '';
  const fields = orderedCells(service).slice(0, 2);
  return `<div class="more-grid">${fields.map((item) => `<span><i>${esc(item.label)}</i><em class="more-val">${esc(item.value)}</em></span>`).join('')}</div>`;
}

/** 顺序变了：把已经展开的简略块一起刷新，不用收起再点开 */
function refreshOpenMores() {
  for (const block of document.querySelectorAll('[data-more]')) {
    const id = block.dataset.more;
    if (byId[id]) block.innerHTML = moreHtml(id);
  }
  syncFunnels();
}

/** 落盘：只记这个节点自己的顺序（拖动看到什么就是什么），本节点没有的字段排在后面 */
function applyGridOrder(serviceId, visibleKeys) {
  if (!serviceId || !visibleKeys.length) return;
  const rest = orderFor(byId[serviceId] || { id: serviceId }).filter((key) => !visibleKeys.includes(key));
  fieldOrders[`node:${serviceId}`] = [...new Set([...visibleKeys, ...rest])];
  saveFieldOrders();
}

/** FLIP：先记旧位置 → 改 DOM → 用反向位移+过渡滑到新位置，别"闪"一下 */
function flipMove(grid, mutate) {
  const cells = [...grid.querySelectorAll('[data-field]')];
  const before = new Map(cells.map((el) => [el, el.getBoundingClientRect()]));
  mutate();
  for (const el of cells) {
    const from = before.get(el);
    const to = el.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (!dx && !dy) continue;
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px)`;
    void el.offsetWidth;   // 强制回流，让上面的反向位移生效
    el.style.transition = 'transform 0.18s cubic-bezier(0.2, 0.7, 0.3, 1)';
    el.style.transform = '';
  }
}

// 长按 0.5 秒进入拖动：移动超过 6px 就当划词取消（见 main.js 的 bail），
// 只有真正进入拖动才禁选区（body.is-field-dragging），否则没法选中复制文字
const FIELD_HOLD_MS = 500;
let fieldDrag = null;
let fieldHold = false;   // 手指/鼠标已经按下、还在等长按生效

function startFieldDrag(cell) {
  const grid = cell.closest('.detail-grid');
  if (!grid) return;
  fieldDrag = { cell };
  cell.classList.add('is-dragging');
  document.body.classList.add('is-field-dragging');

  const move = (event) => {
    // 必须以"指针压在某一块上"为准：用最近距离判定的话，松手前的几像素抖动
    // 会把刚排好的位置又推走
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    const target = hit && hit.closest('.detail-grid .dcell[data-field]');
    if (!target || target === cell || !grid.contains(target)) return;
    const rect = target.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    // 纵向偏离超过两成高度就以位置为准；只有在同一"高度带"里才看左右
    const band = rect.height * 0.2;
    const before = event.clientY < midY - band
      ? true
      : event.clientY > midY + band
        ? false
        : event.clientX < rect.left + rect.width / 2;
    const next = before ? target : target.nextElementSibling;
    if (next === cell || (!before && cell.nextElementSibling === target)) return;
    flipMove(grid, () => grid.insertBefore(cell, next));
  };

  const finish = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    cell.classList.remove('is-dragging');
    document.body.classList.remove('is-field-dragging');
    fieldDrag = null;
    fieldHold = false;
    // 落盘后清掉 FLIP 留下的内联样式，重绘时不留残余
    for (const el of grid.querySelectorAll('[data-field]')) {
      el.style.transition = '';
      el.style.transform = '';
    }
    applyGridOrder(detailId, [...grid.querySelectorAll('[data-field]')].map((el) => el.dataset.field));
    if (detailId) renderDetail(detailId);
    refreshOpenMores();
  };

  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}

function insertMore(id) {
  // 两种视图各有一张同名卡，取当前可见的那张（隐藏视图里的 offsetParent 为 null）
  const cards = Array.from(document.querySelectorAll(`.arch-card[data-service="${id}"], .svc[data-service="${id}"]`));
  const card = cards.find((el) => el.offsetParent !== null) || cards[0];
  if (!card || document.querySelector(`[data-more="${id}"]`)) return;
  const block = document.createElement('div');
  block.className = 'card-more';
  block.dataset.more = id;
  block.innerHTML = moreHtml(id);
  // 分层架构图里卡片被 .arch-node 包着，展开条塞进同一个 node 才能和卡片等宽；
  // 依赖树的 li 里还有子树，按卡片实测宽度定宽，才不会被子树撑成一大条
  const host = card.closest('.arch-node');
  if (host) {
    host.append(block);
  } else {
    block.style.width = `${Math.round(card.getBoundingClientRect().width)}px`;
    card.insertAdjacentElement('afterend', block);
  }
  // 展开的那张卡跟着变色，和展开块的 accent 边框连成一组，像按下的 tab。
  // 只认卡片本体：详情里的 chip 也带 data-service，不能一起高亮。
  for (const el of document.querySelectorAll(`.arch-card[data-service="${id}"], .svc[data-service="${id}"]`)) {
    el.classList.add('arch-card--active');
  }
}

function collapse(id) {
  const block = document.querySelector(`[data-more="${id}"]`);
  if (block) block.remove();
  for (const el of document.querySelectorAll(`.arch-card[data-service="${id}"], .svc[data-service="${id}"]`)) {
    el.classList.remove('arch-card--active');
  }
}

function toggleExpand(id) {
  // 再点同一个 ▸ 才收起；点别的节点各展各的，互不影响
  if (expandedIds.has(id)) {
    collapse(id);
    expandedIds.delete(id);
    return;
  }
  expandedIds.add(id);
  insertMore(id);
}
