/* ===== tree —— 依赖树：焦点剪枝、全景开关、树 HTML 与重绘 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

/** 焦点节点：详情里点开谁就聚焦谁，其次沿用上次选的，最后落到第一个根 */
function focusIdFor(next) {
  const known = (id) => Boolean(id && nodeById[id]);
  if (known(detailId)) return detailId;
  if (known(treeFocusId)) return treeFocusId;
  const roots = next.tree || [];
  const root = roots.find((node) => !node.hidden) || roots[0];
  return root ? root.id : null;
}

/** 剪枝后深度从 0 起，卡片尺寸和缩进才跟着重排；未加载的模型不占层，子节点顶到它的位置 */
function reindex(node, depth = 0) {
  const children = (node.children || []).map((child) => reindex(child, child.hidden ? depth : depth + 1));
  return { ...node, depth, children };
}

/**
 * 下游穿透：从焦点节点出发一直画到没有下游为止（"它到底靠谁撑着"）。
 * 未加载的模型（hidden）本身不画，把它的下游顶上来；shared 是同一服务在树里的重复引用
 * （buildTree 里它的 children 已经是空的），所以不会无限展开，也不会把底座复制成一屏。
 */
function downstreamBranch(node) {
  const out = [];
  const walk = (children) => {
    for (const child of children || []) {
      if (child.hidden) walk(child.children);
      else out.push(child);   // 自带 children：一路穿透到底
    }
  };
  walk(node.children);
  return out;
}

/**
 * 只看一个节点：上游沿 parent 收成单链（谁调我），下游**穿透到底**（我调谁、它又调谁…）。
 * 选中一张高层卡片就等于说"我要看它靠什么撑着"，所以不再只画一层；要看全站的复用关系
 * 就勾「展示全景」。
 */
function prunedTree(next) {
  const node = nodeById[focusIdFor(next)];
  if (!node) return next.tree || [];
  let built = { ...node, children: downstreamBranch(node) };
  // 多上游时优先挑"已加载"的那个接链条：WSL 挂在未加载的 8B 下面时，
  // 剪枝视图会跳过它，看起来像是凭空接在网关上。
  const pickUpstream = (item) => {
    const candidates = upstreamIds(item).map((pid) => nodeById[pid]).filter(Boolean);
    return candidates.find((candidate) => !candidate.hidden) || candidates[0] || null;
  };
  let parent = pickUpstream(node);
  while (parent) {
    built = { ...parent, children: [built] };
    parent = pickUpstream(parent);
  }
  return [reindex(built)];
}

function treeHtml(next) {
  // 剪枝模式下高亮焦点节点，让人一眼看出"这是中心，上下是它的上下游"
  const focus = treeFull ? null : focusIdFor(next);
  // depth 按**实际画出来的层**算，不用后端给的层级：未加载的模型被跳过，
  // 它的子节点顶上来，data-depth 会跳号（3 层却挂在第 1 层下面），卡片尺寸跟着错。
  const renderNode = (node, depth = 0) => {
    // 未加载的模型不画，但子节点顶上来（WSL 挂在 llm 下面）。
    // 顶上来时跳过 shared：6 个模型各带一个 wsl，全顶就是 6 张一样的「WSL 运行环境」
    if (node.hidden) {
      return (node.children || [])
        .filter((child) => !child.shared)
        .map((child) => renderNode(child, depth))
        .join('');
    }
    // shared 是同一服务在树里的重复引用（data / rdb / mq / ModelGateWay 被十几处依赖）。
    // 照画卡片、但不展开它的子节点：以前直接跳过，导致父节点下的下游凭空消失，
    // 整棵树只剩几个光秃秃的根，看着像"依赖没生效"；全展开又会宽到没法看。
    const children = node.shared ? [] : (node.children || [])
      .map((child) => renderNode(child, depth + 1))
      .filter(Boolean);
    return `
    <li class="org-node">
      <button class="svc status-${node.status}${node.mcp ? ' has-mcp' : ''}${node.guarded ? ' is-guarded' : ''}${expandedIds.has(node.id) ? ' arch-card--active' : ''}${node.id === focus ? ' svc--focus' : ''}${isRestarting(node.id) ? ' is-restarting' : ''}" data-service="${esc(node.id)}" data-depth="${depth}" title="${esc(node.name)} · ${esc(node.statusText)}">
        ${mcpFxHtml(node)}
        ${dotHtml(node)}
        <span class="svc-text">
          <span class="svc-name">${esc(node.name)}</span>
          <span class="svc-sub" data-role="sub">${esc(node.subtitle || '')}</span>
        </span>
        <span class="card-actions">${quickHtml(node)}${mcpHtml(node)}</span>
      </button>
      ${children.length ? `<ul class="org-children">${children.join('')}</ul>` : ''}
    </li>`;
  };
  const roots = treeFull ? next.tree : prunedTree(next);
  return `<ul class="org-root">${roots.map((node) => renderNode(node, 0)).join('')}</ul>`;
}

/** 树顶部那条：焦点名 + 全景开关的当前口径 */
function syncTreeBar() {
  const box = $('[data-role="treeFull"]');
  if (box) box.checked = treeFull;
  const label = $('[data-role="treeFocus"]');
  if (label) {
    const id = state ? focusIdFor(state) : null;
    const node = id ? nodeById[id] : null;
    label.textContent = treeFull ? '依赖网络' : (node ? node.name : '—');
  }
  const tip = $('[data-role="treeTip"]');
  if (tip) {
    tip.textContent = treeFull
      ? '全景：悬停节点看它复用谁 / 被谁复用，点卡片看详情'
      : '点任意节点切换焦点（上下游一直穿透到底）';
  }
}

/**
 * 焦点或全景开关变了：只重画这一块，别整页重建。
 * 两种模式：默认是焦点剪枝的缩进树；勾「展示全景」换成依赖网络——
 * 全景要回答的是"谁复用谁"，缩进树把重复引用折叠成"共享"卡片，恰恰看不出这件事。
 */
function rerenderTree() {
  const org = $('[data-role="org"]');
  const net = $('[data-role="net"]');
  const bar = $('[data-role="treeBar"]');
  if (!org || !state) return;
  // 「当前是不是树视图」由顶部那条（.treeBar）判断，这里只决定树视图内部哪一块可见。
  // 不能自己把容器 unhide：结构变化时 rebuildViews 也会走到这里，
  // 而那时可能正停在分层图上——硬开就会在分层图下面凭空多出一块网络图。
  const treeActive = Boolean(bar && !bar.hidden);
  if (treeFull) {
    org.hidden = true;
    if (net) {
      net.hidden = !treeActive;
      net.innerHTML = treeActive ? netHtml(state) : '';
    }
  } else {
    if (net) {
      net.hidden = true;
      net.innerHTML = '';
    }
    org.hidden = !treeActive;
    org.innerHTML = treeHtml(state);
    // 展开条只属于缩进树：网络图里的卡片是绝对定位的，塞一条展开块会压住别的节点
    for (const id of expandedIds) if (byId[id]) insertMore(id);
  }
  syncTreeBar();
}
