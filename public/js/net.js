/* ===== net —— 依赖网络：全景模式下的"谁复用谁" =====
 * 依赖树勾「展示全景」时不再画缩进树，改成网络图：
 * 缩进树里同一片底座（data / rdb / mq / wsl）被十几处引用，只有第一处能展开，
 * 其余全折叠成"共享"卡片，看不出到底被谁复用、复用了几次；
 * 网络图按依赖边连起来，汇聚方向一眼能读出来。
 * 布点：行 = 服务所在的层（跟分层图吃同一份 arch 数据），列 = 上下游重心（迭代重心法）。
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// 卡片与布点尺寸：必须和 net.css 的 .net-node 宽高对上，否则曲线端点会错位
const NET_W = 144;
const NET_H = 34;
const NET_GAP = 20;     // 同一行两张卡之间的净空
const NET_ROW_H = 84;   // 行高：卡片 34 + 上下连线空间
const NET_PAD = 22;

// id → 相关 id（无向：谁复用我、我复用谁）。渲染时按当前图重建，悬停高亮直接用
let netAdjacency = new Map();
// 布点结果缓存：结构没变就别重算（3s 一轮的状态刷新不碰这里）
let netCache = { key: '', layout: null };

/**
 * 网络图的节点与边。
 * 节点口径跟分层图一致：隐藏节点（未加载的模型）不画，规划节点已被 withoutPlanned 剔掉。
 */
function netModel(next) {
  const rowOf = new Map();
  for (const layer of next.arch || []) {
    for (const group of layer.groups || []) {
      for (const item of group.items || []) if (!rowOf.has(item.id)) rowOf.set(item.id, layer.depth);
    }
  }
  const lastRow = Math.max(0, (next.arch || []).length - 1);

  const nodes = [];
  const ids = new Set();
  for (const service of next.services || []) {
    if (service.hidden) continue;
    ids.add(service.id);
    nodes.push({
      id: service.id,
      name: service.name,
      status: service.status,
      statusText: service.statusText,
      // 不在分层图里的（极少见）落到最后一层，至少不会跑到画布外
      row: rowOf.has(service.id) ? rowOf.get(service.id) : lastRow,
    });
  }

  const adjacency = new Map(nodes.map((node) => [node.id, new Set()]));
  const inDegree = new Map();
  const edges = [];
  for (const edge of (next.graph && next.graph.edges) || []) {
    // depends（可选依赖）+ requires（必选依赖）都画：requires 也是依赖，只是"离了它起不来"。
    // 树 / 分层图已同口径，全景不能漏——否则全景里 ScanVault 到 adb 那条依赖关系就看不见了。
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue;
    edges.push({ from: edge.from, to: edge.to, strong: edge.type === 'requires' });
    adjacency.get(edge.from).add(edge.to);
    adjacency.get(edge.to).add(edge.from);
    inDegree.set(edge.to, (inDegree.get(edge.to) || 0) + 1);
  }

  netAdjacency = adjacency;
  return { nodes, edges, inDegree };
}

/**
 * 布点：行固定（层序），列用重心法迭代。
 * 每轮先把节点拉到"相关节点的平均水平位置"，再按新位置重排行内次序——
 * 被十几处复用的底座会被反复拉向同一列，最后收成一条纵向主干，
 * 比"按清单顺序铺开再拉线"更能看出复用关系。
 */
function netLayout(model, avail) {
  const pitch = NET_W + NET_GAP;
  const rows = new Map();
  for (const node of model.nodes) {
    if (!rows.has(node.row)) rows.set(node.row, []);
    rows.get(node.row).push(node);
  }
  const rowKeys = [...rows.keys()].sort((a, b) => a - b);
  // 一行放几张按容器宽度算：层里节点多就折行，宁可纵向变长也不横向滚——
  // 全景图横向拖动最容易丢上下文（拖到右边就不知道自己在看哪一层了）
  const cols = Math.max(3, Math.floor((avail - NET_PAD * 2 + NET_GAP) / pitch));

  const pos = new Map();
  rowKeys.forEach((key) => {
    rows.get(key).forEach((node, index) => {
      pos.set(node.id, { x: index * pitch, y: 0 });
    });
  });

  for (let iter = 0; iter < 10; iter += 1) {
    const want = new Map();
    for (const node of model.nodes) {
      const around = netAdjacency.get(node.id);
      const self = pos.get(node.id);
      if (!around || !around.size) { want.set(node.id, self.x); continue; }
      let sum = 0;
      let count = 0;
      for (const id of around) {
        const other = pos.get(id);
        if (!other) continue;
        sum += other.x;
        count += 1;
      }
      want.set(node.id, count ? sum / count : self.x);
    }
    // 行内按重心重排后等距铺开：等高线一样的槽位，避免算出一堆重叠的坐标
    for (const key of rowKeys) {
      rows.get(key).slice()
        .sort((a, b) => want.get(a.id) - want.get(b.id))
        .forEach((node, index) => { pos.get(node.id).x = index * pitch; });
    }
  }

  // 同层按重心排好后按列数切段：第 1 段在最上面一行，依次往下
  const width = NET_PAD * 2 + cols * pitch - NET_GAP;
  const placed = new Map();
  let line = 0;
  for (const key of rowKeys) {
    const list = rows.get(key).slice().sort((a, b) => pos.get(a.id).x - pos.get(b.id).x);
    for (let start = 0; start < list.length; start += cols) {
      const chunk = list.slice(start, start + cols);
      // 不满一行时居中：左边留白比贴边好看，也不会让人以为那里缺了节点
      const span = (chunk.length - 1) * pitch + NET_W;
      const offset = NET_PAD + Math.max(0, (cols * pitch - NET_GAP - span) / 2);
      chunk.forEach((node, index) => {
        placed.set(node.id, {
          ...node,
          left: Math.round(offset + index * pitch),
          top: NET_PAD + line * NET_ROW_H,
        });
      });
      line += 1;
    }
  }

  const height = Math.max(1, line - 1) * NET_ROW_H + NET_PAD * 2 + NET_H;
  const edges = [];
  for (const edge of model.edges) {
    const from = placed.get(edge.from);
    const to = placed.get(edge.to);
    if (!from || !to) continue;
    edges.push({ from: edge.from, to: edge.to, d: netEdgePath(from, to), strong: edge.strong });
  }

  return {
    width,
    height: Math.max(height, NET_H + NET_PAD * 2),
    nodes: [...placed.values()],
    edges,
    inDegree: model.inDegree,
  };
}

/** 边：上一层的父从底边中点连到子顶边中点；同一行的互相依赖从侧面绕一段弧 */
function netEdgePath(from, to) {
  const fx = from.left + NET_W / 2;
  const tx = to.left + NET_W / 2;
  const down = to.top - from.top;
  if (down > NET_H) {
    const sy = from.top + NET_H;
    const ty = to.top;
    const bend = Math.max(16, (ty - sy) * 0.5);
    return `M${fx},${sy} C${fx},${sy + bend} ${tx},${ty - bend} ${tx},${ty}`;
  }
  if (down < -NET_H) {
    const sy = from.top;
    const ty = to.top + NET_H;
    const bend = Math.max(16, (sy - ty) * 0.5);
    return `M${fx},${sy} C${fx},${sy - bend} ${tx},${ty + bend} ${tx},${ty}`;
  }
  // 同一行的互相依赖：从侧面出、侧面进。相邻两张卡的空隙只有 NET_GAP，
  // 弧线必须交给 siblingLink 收着画，否则控制点甩出卡片外就成了一个圈
  const rightward = from.left <= to.left;
  const sx = rightward ? from.left + NET_W : from.left;
  const ex = rightward ? to.left : to.left + NET_W;
  return siblingLink(sx, from.top + NET_H / 2, ex, to.top + NET_H / 2);
}

function netNodeHtml(node, inDegree) {
  // 被复用的次数直接写在卡上：这是网络图要回答的核心问题，不该让人去数线
  const badge = inDegree > 1
    ? `<span class="net-in" title="被 ${inDegree} 个上游复用">${inDegree}</span>`
    : '';
  const suffix = inDegree > 1 ? ` · 被 ${inDegree} 个上游复用` : '';
  return `<button class="net-node status-${node.status}${inDegree > 2 ? ' net-node--hub' : ''}${node.guarded ? ' is-guarded' : ''}${isRestarting(node.id) ? ' is-restarting' : ''}"`
    + ` data-service="${esc(node.id)}" style="left:${node.left}px;top:${node.top}px"`
    + ` title="${esc(node.name)} · ${esc(node.statusText)}${esc(suffix)}">`
    + `<span class="dot status-${node.status}" data-role="dot"></span>`
    + `<span class="svc-text"><span class="svc-name">${esc(node.name)}</span></span>`
    + badge
    + '</button>';
}

/** 全景模式的整块内容：一张 SVG 画边 + 一堆绝对定位的卡片 */
function netHtml(next) {
  const model = netModel(next);
  // 布点要按容器实际宽度决定折几列：容器还没显示（clientWidth=0）时先按 900 算，
  // 下次可见时会因为 key 变了重算
  const box = $('[data-role="net"]');
  const inner = box ? box.clientWidth - 32 : 0;
  const avail = inner > 200 ? inner : 900;
  const key = `${structureKey(next)}||${avail}`
    + `||${next.services.map((service) => `${service.id}:${service.hidden ? 1 : 0}`).join(',')}`;
  const layout = netCache.layout && netCache.key === key ? netCache.layout : netLayout(model, avail);
  netCache = { key, layout };

  return `<div class="net-canvas" style="width:${layout.width}px;height:${layout.height}px">`
    + `<svg class="net-edges" width="${layout.width}" height="${layout.height}"`
    + ` viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true">`
    + '<defs><marker id="netArrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">'
    + '<path d="M0,0 L8,4 L0,8 Z" fill="rgba(88,166,255,0.55)"></path></marker></defs>'
    + layout.edges.map((edge) => `<path class="net-edge${edge.strong ? ' net-edge--strong' : ''}" data-from="${esc(edge.from)}" data-to="${esc(edge.to)}"`
      + ` d="${edge.d}" marker-end="url(#netArrow)"></path>`).join('')
    + '</svg>'
    + layout.nodes.map((node) => netNodeHtml(node, layout.inDegree.get(node.id) || 0)).join('')
    + '</div>';
}

/**
 * 悬停高亮：只留这张卡和它的直接上下游亮着，其余压暗。
 * 全景图线多，不压暗的话"这根线连的是谁"根本追不住。
 */
function netHighlight(id) {
  const canvas = $('[data-role="net"] .net-canvas');
  if (!canvas) return;
  const linked = id ? (netAdjacency.get(id) || new Set()) : new Set();
  for (const node of canvas.querySelectorAll('.net-node')) {
    const own = node.dataset.service === id;
    node.classList.toggle('is-focus', Boolean(id) && own);
    node.classList.toggle('is-linked', !own && linked.has(node.dataset.service));
    node.classList.toggle('is-dim', Boolean(id) && !own && !linked.has(node.dataset.service));
  }
  for (const edge of canvas.querySelectorAll('.net-edge')) {
    const on = Boolean(id) && (edge.dataset.from === id || edge.dataset.to === id);
    edge.classList.toggle('is-on', on);
    edge.classList.toggle('is-dim', Boolean(id) && !on);
  }
}

// 指针进出卡片：在卡片内部换到另一个子元素时 relatedTarget 仍在卡内，别重算（会闪）
document.addEventListener('pointerover', (event) => {
  const node = event.target.closest && event.target.closest('.net-node');
  if (!node || node.contains(event.relatedTarget)) return;
  netHighlight(node.dataset.service);
});

document.addEventListener('pointerout', (event) => {
  const node = event.target.closest && event.target.closest('.net-node');
  if (!node || node.contains(event.relatedTarget)) return;
  netHighlight(null);
});

// 窗口变宽变窄：列数要跟着重算（布点按容器宽度折行），否则边上会留一大片或者挤成一团
let netResizeTimer = null;
window.addEventListener('resize', () => {
  if (!treeFull) return;
  clearTimeout(netResizeTimer);
  netResizeTimer = setTimeout(() => {
    netCache = { key: '', layout: null };
    rerenderTree();
  }, 180);
});
