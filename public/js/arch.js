/* ===== arch —— 分层图：辖区置顶、脊线、展开态、卡片 HTML =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';
//111
// ------------------------------------------------------------ 卡片就地展开
// 可以多张同时展开：只有再点同一个 ▸ 才收起，点别的节点不会把已展开的顶掉。
const expandedIds = new Set();
// 当前选中的调度者（模型网关 / 数据调度）：只做高亮，不再把辖区挪位
let pinnedParent = null;
// 双击展开的辖区（记它归属的调度者 id）：展开的居中最大化，左右邻压成竖排条
let focusedDomain = null;
// 每层的组显示顺序（layerIdx → Map<groupKey, 序号>）：由实测尺寸算出来，
// 目的是让登记辖区尽量落在 owner 卡片正下方，喇叭线不横穿整层。
let groupOrder = new Map();

/** 这片辖区里有没有卡片（没有就是"暂无已加载模型"那种空框） */
function domainHasItems(id) {
  for (const layer of (state && state.arch) || []) {
    for (const group of layer.groups || []) {
      if (group.bridge && group.parentId === id) return (group.items || []).length > 0;
    }
  }
  return false;
}

/** 双击辖区：展开它 / 再双击收起 */
function toggleDomainFocus(id) {
  // 空辖区没什么可展开的：展开只会得到一条 46px 的竖排条，里面的"暂无节点"还被裁掉
  if (focusedDomain !== id && !domainHasItems(id)) return;
  focusedDomain = focusedDomain === id ? null : id;
  // 展开是"整套视图"，别再和单击的选中高亮叠在一起
  pinnedParent = null;
  rerenderArch();
  // 画布比一屏高时，双击的很可能是下面那几层：展开后把它带进视野，
  // 否则重绘保住了滚动位置，展开的辖区却还在可视区外
  const el = $('[data-role="arch"]');
  const expanded = el && el.querySelector('.arch-group--expanded');
  if (expanded) expanded.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/**
 * 组的稳定标识：后端给的顺序会变（下面会按实测位置重排），但同一片辖区/同一个域
 * 必须有同一个 key，否则上一轮算出来的顺序在下一轮就对不上号。
 */
function groupKey(group) {
  if (group.bridge && group.parentId) return `bridge:${group.parentId}`;
  if (group.domain) return `domain:${group.domain}`;
  return `group:${group.parentId || ''}:${(group.items || []).map((item) => item.id).join('+')}`;
}

/**
 * 按实测位置排组：登记辖区不是固定排末尾，而是尽量挪到 owner 卡片正下方。
 *
 * 为什么不在后端排：后端只知道服务声明顺序，不知道「运行环境」这种会占半行的宽组
 * 实际有多宽，也不知道窄屏折行后的落点。这里量的是上次渲染的真实宽度，
 * 所以宽屏/窄屏、多一个少一个模型卡，都会各自算出最合适的插入位置。
 *
 * 单击高亮不参与：那只是描边，挪位会让整行卡片跳一下；双击的华容道有自己的
 * order 规则，保持当时的顺序即可。
 */
function orderedGroups(layer, layerIdx = -1) {
  const groups = layer.groups || [];
  const order = groupOrder.get(layerIdx);
  if (!order || focusedDomain) return groups;
  return groups.slice().sort((a, b) => {
    const ai = order.get(groupKey(a));
    const bi = order.get(groupKey(b));
    if (ai === undefined && bi === undefined) return 0;
    if (ai === undefined) return 1;
    if (bi === undefined) return -1;
    return ai - bi;
  });
}

/** 模拟 flex-wrap：把宽为 width 的组插到 index 处时，它中心相对票面内容左缘的 x */
function insertedCenterX(widths, insertAt, width, innerWidth, gap) {
  let x = 0;
  for (let i = 0; i <= widths.length; i += 1) {
    const w = i === insertAt ? width : widths[i];
    if (i > 0 && x + w > innerWidth && x > 0) x = 0; // 折行：回到新行行首
    if (i === insertAt) return x + w / 2;
    x += w + gap;
  }
  return 0;
}

/** DOM 还没渲染出某个组时（新加的登记卡），按卡片数估一个宽度，避免整层排不出来 */
function estimateGroupWidth(group) {
  const count = Math.max(1, (group.items || []).length);
  return 132 * count + 8 * (count - 1) + 22;
}

/**
 * 量上次渲染的卡片/组位置，给下一轮 HTML 算出每组的新前后顺序。
 * 只改顺序，不改卡片内容；量不到（视图隐藏、华容道展开）就沿用上一轮结果。
 */
function computeGroupOrder(el, next) {
  if (!el || el.hidden || focusedDomain) return groupOrder;
  const layerEls = [...el.querySelectorAll(':scope > .arch-layer')];
  const result = new Map();
  (next.arch || []).forEach((layer, layerIdx) => {
    const body = layerEls[layerIdx] && layerEls[layerIdx].querySelector('.arch-body');
    if (!body || !body.clientWidth) return;
    const groups = orderedGroups(layer, layerIdx);
    if (!groups.length) return;
    const nodes = [...body.querySelectorAll(':scope > .arch-group')];
    const nodeByKey = new Map(nodes.filter((node) => node.dataset.groupId)
      .map((node) => [node.dataset.groupId, node]));
    const style = getComputedStyle(body);
    const gap = parseFloat(style.columnGap || style.gap) || 0;
    const padL = parseFloat(style.paddingLeft) || 0;
    const padR = parseFloat(style.paddingRight) || 0;
    const innerWidth = Math.max(1, body.clientWidth - padL - padR);
    const bodyLeft = body.getBoundingClientRect().left + padL;
    const widthOf = (group) => {
      const node = nodeByKey.get(groupKey(group));
      return node ? node.getBoundingClientRect().width : estimateGroupWidth(group);
    };
    const arranged = groups.slice();
    for (const bridge of groups.filter((group) => group.bridge && group.parentId)) {
      const card = el.querySelector(`.arch-card[data-service="${bridge.parentId}"]`);
      if (!card) continue;
      const cb = card.getBoundingClientRect();
      const targetX = cb.left + cb.width / 2 - bodyLeft;
      const others = arranged.filter((group) => group !== bridge);
      const widths = others.map(widthOf);
      const bridgeWidth = widthOf(bridge);
      let bestAt = arranged.indexOf(bridge);
      let bestDist = Infinity;
      for (let at = 0; at <= others.length; at += 1) {
        const dist = Math.abs(insertedCenterX(widths, at, bridgeWidth, innerWidth, gap) - targetX);
        if (dist < bestDist) { bestDist = dist; bestAt = at; }
      }
      others.splice(bestAt, 0, bridge);
      arranged.splice(0, arranged.length, ...others);
    }
    result.set(layerIdx, new Map(arranged.map((group, index) => [groupKey(group), index])));
  });
  return result;
}

/**
 * 重画分层图 DOM。
 * .arch 自己是滚动容器（max-height:74vh）：innerHTML 一换 scrollTop 就归零，
 * 点一下网关卡片（会触发重绘）、或者后台看到结构变更，都会把正在看的下半截甩回顶部。
 * 这里存/还一次滚动位置，高度变矮时浏览器会自己按新内容夹紧。
 */
function paintArch(el, next) {
  const keepTop = el.scrollTop;
  // 先量旧布局、算出新顺序，再整块重建。量的是卡片/组的真实宽度，
  // 所以宽屏把辖区挪到网关正下方、窄屏折行后也不会拖出一条横跨半屏的喇叭线。
  groupOrder = computeGroupOrder(el, next);
  el.innerHTML = archHtml(next);
  for (const id of expandedIds) if (byId[id]) insertMore(id);
  el.scrollTop = keepTop;
  // 重建后尺寸要重量，通道/连线按新的滚动位置对齐
  syncFunnels();
}

function rerenderArch() {
  const el = $('[data-role="arch"]');
  if (!el || !state) return;
  paintArch(el, state);
}

// 快捷开关图标：统一走 UIKit 图标注册表（<svg ui-name> 由 uikit-bridge 的 installIcons() 填充），
// 与 views/partials/{quick,dot,mcp}.ejs 的首屏标记共用同一套视觉语言。
const ICON_OPEN = '<svg ui-name="external-link" size="13" aria-hidden="true"></svg>';
const ICON_START = '<svg ui-name="play" size="10" aria-hidden="true"></svg>';
const ICON_STOP = '<svg ui-name="square" size="10" aria-hidden="true"></svg>';

/**
 * 左侧状态灯：静止时是状态点；卡片 hover 时，灯的位置就地变成启停按钮（覆盖在灯上）。
 * 这样启动 / 停止不再占右侧操作区的宽度——右侧只剩「↗ 打开」和 MCP 角标，节点能更窄。
 * 与 views/partials/dot.ejs 结构一致：首屏走 ejs，之后由前端重建。
 */
function dotHtml(item) {
  let act = '';
  if (item.canStart && !item.online && !item.planned) {
    act = `<span class="dot-act" role="button" tabindex="0" data-quick="start" data-id="${esc(item.id)}" data-name="${esc(item.name)}" title="启动 ${esc(item.name)}">${ICON_START}</span>`;
  } else if (item.canStop && item.online && !item.planned) {
    act = `<span class="dot-act quick-stop" role="button" tabindex="0" data-quick="stop" data-id="${esc(item.id)}" data-name="${esc(item.name)}" title="停止 ${esc(item.name)}">${ICON_STOP}</span>`;
  }
  return `<span class="dot-wrap"><span class="dot status-${item.status}" data-role="dot"></span>${act}</span>`;
}

function quickHtml(item) {
  // 右侧操作区只放「↗ 打开」：启停已搬到左侧状态灯（见 dotHtml）。
  // 只在在线时给开口：没起的服务点进去只有一条 ERR_CONNECTION_REFUSED，
  // 与其让人怀疑"是不是我点错了"，不如让这个入口跟着服务一起消失。
  return (item.webUrl && item.online)
    ? `<span class="quick quick-open" role="link" tabindex="0" data-open="${esc(item.webUrl)}" title="在浏览器打开 ${esc(item.name)}（${esc(item.webUrl)}）">${ICON_OPEN}</span>`
    : '';
}

/**
 * MCP 角标：操作区里一枚扳手 —— 这服务把能力暴露成了 MCP 工具，AI 客户端能直接用自然语言调。
 * 悬停分两步（全在 mcp.css 里，不发请求、不占布局）：
 *  1. 鼠标一进节点，扳手隐去，蓝色胶囊从右往左展开把文本圈住并轻轻膨胀收缩；
 *     扳手一消失，右缘那根「就地展开」竖条就不再和它挤同一个槽位。
 *  2. 停留约 0.45s，才浮出这个服务的 MCP 说明（接入方式 / 工具清单 / 怎么用 / 前置）。
 * 完整的接入信息仍在详情抽屉里，卡片上只列要点。
 * 结构与 views/partials/mcp.ejs 一致：首屏走 ejs，之后由前端重建。
 */
function mcpHtml(item) {
  const mcp = item.mcp;
  if (!mcp) return '';
  const label = mcp.title || mcp.brief || 'MCP';
  return `<span class="mcp" role="note" tabindex="0" data-mcp="${esc(item.id)}" aria-label="${esc(label)}" title="${esc(label)}">`
    + '<svg class="mcp-icon" ui-name="tool" size="13" aria-hidden="true"></svg>'
    + '</span>';
}

/**
 * MCP 动效层：一圈胶囊（.mcp-ring）+ 停留后浮出的说明（.mcp-tip）。
 * 两者都是卡片的直接子节点、绝对定位：胶囊要横跨文字区，说明要锚在卡片左下，
 * 塞进 22px 的角标里都会被裁/被挤到屏幕外。
 * 结构与 views/partials/mcp-fx.ejs 一致：首屏走 ejs，之后由前端重建。
 */
function mcpFxHtml(item) {
  const mcp = item.mcp;
  if (!mcp) return '';
  const tools = mcp.tools || [];
  const chips = tools.slice(0, 8).map((tool) => `<code class="mcp-tip-tool">${esc(tool)}</code>`).join('');
  const more = tools.length > 8 ? `<span class="mcp-tip-more">+${tools.length - 8}</span>` : '';
  const mode = `${esc(mcp.transport || 'stdio')}${mcp.server ? ` · ${esc(mcp.server)}` : ''}`;
  const rows = [
    `<span class="mcp-tip-row"><i>接入</i><code>${esc(mcp.endpoint || '—')}</code></span>`,
    `<span class="mcp-tip-row"><i>工具 ${tools.length}</i><span class="mcp-tip-tools">${chips || '未登记工具清单'}${more}</span></span>`,
  ];
  if (mcp.hint) rows.push(`<span class="mcp-tip-row"><i>怎么用</i><span>${esc(mcp.hint)}</span></span>`);
  if (mcp.note) rows.push(`<span class="mcp-tip-row"><i>前置</i><span>${esc(mcp.note)}</span></span>`);
  return '<span class="mcp-ring" aria-hidden="true"></span>'
    + '<span class="mcp-tip" aria-hidden="true">'
    + `<span class="mcp-tip-head"><b>MCP 能力</b><em>${mode}</em></span>`
    + rows.join('')
    + '<span class="mcp-tip-foot">点卡片看完整接入信息</span>'
    + '</span>';
}

/**
 * 选中某个登记者（单击卡片或辖区）时，只给它名下那片登记辖区描边提亮：
 * 不挪位、不画线——层间通道（喇叭口）只在辖区被双击展开时出现，见 syncFunnels()。
 */
function spineClass(group) {
  if (!pinnedParent) return '';
  return group.bridge && group.parentId === pinnedParent ? ' arch-group--linked' : '';
}

/** 压缩态只留登记者名字：完整标题「模型网关 · 登记辖区」竖排有十来字，会被裁掉半截 */
function shortDomainName(group) {
  const parent = group.parentId ? byId[group.parentId] : null;
  return (parent && parent.name) || group.title || '';
}

/** 辖区通道的 SVG 壳子：path 的 d 由 syncFunnels() 按实测尺寸填 */
function funnelSvg(group) {
  if (!group.bridge) return '';
  return '<svg class="domain-funnel" aria-hidden="true" preserveAspectRatio="none">'
    + '<path class="domain-funnel-fill"></path><path class="domain-funnel-line"></path></svg>';
}

function archHtml(next) {
  return next.arch.map((layer, layerIdx) => {
    const groups = orderedGroups(layer, layerIdx);
    const focusIndex = focusedDomain
      ? groups.findIndex((group) => group.parentId === focusedDomain)
      : -1;
    const focusing = focusIndex >= 0 && groups.length > 1;
    return `
    <div class="arch-layer" data-tone="${layer.tone}">
      <div class="arch-label" data-tone="${layer.tone}"><span>${esc(layer.label)}</span></div>
      <div class="arch-body${focusing ? ' arch-body--focus' : ''}" data-tone="${layer.tone}">
        ${groups.map((group, index) => {
    // 华容道：选中的居中最大化，只有紧邻的左右两个压成竖条，更远的一律收起
    const slot = !focusing ? ''
      : index === focusIndex ? 'center'
        : index === focusIndex - 1 ? 'left'
          : index === focusIndex + 1 ? 'right'
            : 'gone';
    const cls = `arch-group${group.bridge ? ' arch-group--domain' : ''}${spineClass(group)}`
      + (slot === 'center' ? ' arch-group--expanded' : '')
      + (slot === 'left' || slot === 'right' ? ' arch-group--collapsed' : '')
      + (slot === 'gone' ? ' arch-group--squeezed' : '');
    const attrs = group.bridge && group.parentId
      ? ` data-domain="${esc(group.parentId)}"${slot && slot !== 'center' ? ` data-slot="${slot}"` : ''} title="单击高亮归属，双击展开这个辖区"`
      : '';
    return `
          <div class="${cls}" data-group-id="${esc(groupKey(group))}"${attrs}>
            ${funnelSvg(group)}
            ${group.title ? `<span class="arch-group-title">${esc(slot === 'left' || slot === 'right' ? shortDomainName(group) : group.title)}</span>` : ''}
            <div class="arch-items">
              ${group.items.length
        ? group.items.map((item) => `
                <div class="arch-node">
                  <button class="arch-card status-${item.status}${item.mcp ? ' has-mcp' : ''}${item.guarded ? ' is-guarded' : ''}${item.id === pinnedParent ? ' arch-card--pinned' : ''}${detailId === item.id ? ' arch-card--selected' : ''}${expandedIds.has(item.id) ? ' arch-card--active' : ''}${isRestarting(item.id) ? ' is-restarting' : ''}" data-service="${esc(item.id)}" title="${esc(item.name)} · ${esc(item.statusText)}">
                    ${mcpFxHtml(item)}
                    ${dotHtml(item)}
                    <span class="arch-card-text">
                      <span class="arch-card-name">${esc(item.name)}</span>
                      <span class="arch-card-sub" data-role="sub">${esc(item.subtitle || '')}</span>
                    </span>
                    <span class="card-actions">${quickHtml(item)}${mcpHtml(item)}</span>
                  </button>
                </div>`).join('')
        : `<span class="arch-empty">${esc(group.hint || layer.emptyHint || '暂无节点')}</span>`}
            </div>
          </div>`;
  }).join('')}
      </div>
    </div>`;
  }).join('');
}

/**
 * 量出每片**接口登记辖区**与它上面那个 owner 卡片的位置，把"喇叭口"形状写进 SVG：
 * 从卡片左下/右下引曲线张开到辖区左右上角，中间填一层淡色。
 * 纯 CSS 画不了这种跨层的梯形（起点在上一层、终点在本层，宽度还随内容变），
 * 所以每次重绘、展开折叠、窗口变化后都重量一次。
 * 前提：后端 buildArch() 只给"含接口登记卡、且 parentId = 登记 owner"的组发 bridge=true。
 */
function syncFunnels() {
  const el = $('[data-role="arch"]');
  if (!el) return;
  // 每片辖区都画通道（常态很淡，展开态亮起来）：压缩成竖排条的辖区宽度不够，
  // 下面按实测尺寸判断会自己跳过，这里不用预先筛。
  for (const group of el.querySelectorAll('.arch-group--domain')) {
    const svg = group.querySelector('.domain-funnel');
    if (!svg) continue;
    const card = el.querySelector(`.arch-card[data-service="${group.dataset.domain}"]`);
    if (!card) { svg.style.display = 'none'; continue; }
    const gb = group.getBoundingClientRect();
    const cb = card.getBoundingClientRect();
    const h = Math.round(gb.top - cb.bottom);
    // 卡片被收起/辖区只剩一条竖排条时量不出合理形状，直接藏起来
    if (h < 6 || gb.width < 48) { svg.style.display = 'none'; continue; }
    svg.style.display = '';
    // 画布不再贴着辖区本身，而是覆盖"卡片 ↔ 辖区"的水平并集：
    // 宽屏下中间件卡片在左、登记辖区在右（中间隔着基础设施存储域），
    // 旧实现把画布锁在辖区宽度里、再把卡片坐标硬夹回来，曲线会收成一小段
    // 悬在半空的短线——看着就像喇叭线和卡片/辖区都断了。
    // 让画布从卡片左缘一直铺到辖区右缘，路径全部落在画布内，
    // 无论横向差多少，喇叭线都是一条从卡片下缘长到辖区上缘的连续曲线。
    const left0 = Math.min(cb.left, gb.left);
    const right0 = Math.max(cb.right, gb.right);
    const w = Math.max(1, Math.round(right0 - left0));
    svg.style.left = `${Math.round(left0 - gb.left)}px`;
    svg.style.width = `${w}px`;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
    const cardL = Math.round(cb.left - left0);
    const cardR = Math.round(cb.right - left0);
    const grpL = Math.round(gb.left - left0);
    const grpR = Math.round(gb.right - left0);
    const neck = Math.round(h * 0.62);
    const foot = Math.round(h * 0.4);
    const fill = svg.querySelector('.domain-funnel-fill');
    const line = svg.querySelector('.domain-funnel-line');
    if (fill) {
      fill.setAttribute('d', `M${cardL},0 C${cardL},${neck} ${grpL},${foot} ${grpL},${h}`
        + ` L${grpR},${h} C${grpR},${foot} ${cardR},${neck} ${cardR},0 Z`);
    }
    if (line) {
      line.setAttribute('d', `M${cardL},0 C${cardL},${neck} ${grpL},${foot} ${grpL},${h}`
        + ` M${cardR},0 C${cardR},${neck} ${grpR},${foot} ${grpR},${h}`);
    }
  }
  // 辖区通道画完再画"选中节点的上下游"：两者共用同一套实测尺寸，
  // 分开量会让卡片在展开/收起动画中途对不上位置
  syncArchLinks();
}

/**
 * 选中节点（正在看详情的那一张）的依赖连线——用**曲线**画依赖关系：
 * 弱依赖（dependsOn）蓝，强依赖（requires 闭包）橙虚线。
 *
 * 和"喇叭口"是两码事：喇叭口（syncFunnels）只给**接口登记卡**组成的 owner 辖区用，
 * 那种是"登记者把下一层收进自己辖区"的脊线，语义是管控、不是依赖，形状才做成张开的梯形。
 * 这里画的是"谁依赖谁"，纯曲线即可，避免和管控脊线撞脸。
 * 唯一例外：登记卡 ↔ 它的 owner 这条边，归属已经被喇叭口框住，不再叠一条蓝/青曲线
 * （catalog 自动补的 dependsOn:[owner] 只留给依赖树用）。
 *
 * 分层图默认**不画依赖**：一屏几十上百根线，读出来全是噪声，层和域已经把结构说清楚了。
 * 点了某个节点才画：**下游按 deps 闭包穿透到底**（后端 graph.downstreamClosure() 算好），
 * 上游仍只画直接上游；`needs` 是穿透声明不是边，这里不画。关掉详情连线一起消失。
 */
function syncArchLinks() {
  const el = $('[data-role="arch"]');
  if (!el) return;
  // 覆盖层按需创建：默认不选中任何节点时它连 DOM 都不存在。
  // 分两层：喇叭口（大块淡色填充）垫在卡片下面，同排依赖线单独走一层浮在上面——
  // 一行里两张卡中间只隔 8px，线垫在底下会被途经的卡片整段盖住，看着像"线断了"。
  const ensureSvg = (cls) => {
    let node = el.querySelector(`:scope > .arch-links.${cls}`);
    if (!node) {
      node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      node.setAttribute('class', `arch-links ${cls}`);
      node.setAttribute('aria-hidden', 'true');
      el.append(node);
    }
    return node;
  };
  const svg = ensureSvg('arch-links--base');
  const svgTop = ensureSvg('arch-links--top');
  const clear = () => {
    for (const layer of [svg, svgTop]) {
      layer.style.display = 'none';
      layer.innerHTML = '';
    }
    for (const card of el.querySelectorAll('.arch-card--linked')) card.classList.remove('arch-card--linked');
  };
  clear();

  // 依赖树视图下这张图是 hidden 的，量出来全是 0，直接跳过
  const node = detailId ? nodeById[detailId] : null;
  if (!node || el.hidden) return;

  const base = el.getBoundingClientRect();
  // .arch 自己会竖滚（max-height:74vh）：减去 scrollTop/scrollLeft 把坐标换算到
  // **内容坐标系**。覆盖层是绝对定位在 .arch 里、跟着内容一起滚的，用可视坐标算，
  // 滚过一段后线和卡片就会差开整整一个 scrollTop。
  const originX = base.left + el.clientLeft - el.scrollLeft;
  const originY = base.top + el.clientTop - el.scrollTop;
  const width = el.clientWidth;
  // 画布要盖住整段内容而不是可视高度：滚到下半段时线也得画得出来
  const height = el.scrollHeight;
  if (!width || !height) return;

  const rectOf = (id) => {
    const card = el.querySelector(`.arch-card[data-service="${id}"]`);
    if (!card) return null;
    const box = card.getBoundingClientRect();
    // 辖区被双击压成竖排条、或这一层被挤掉时量不出形状，这种不画
    if (box.width < 8 || box.height < 8) return null;
    return { x: box.left - originX, y: box.top - originY, w: box.width, h: box.height };
  };

  const self = rectOf(node.id);
  if (!self) return;

  // 登记卡与它的 owner 之间已有喇叭口表达归属：这条自动补出来的 dependsOn:[owner]
  // 只用于依赖树，分层图不再叠一条蓝/青曲线，否则喇叭线和曲线会画在同一段上。
  const coveredByFunnel = (a, b) => {
    const x = byId[a], y = byId[b];
    return Boolean(x && y
      && ((x.dynamic && x.owner === b) || (y.dynamic && y.owner === a)));
  };

  const depPaths = [];   // 依赖连线（曲线）：弱依赖蓝、强依赖橙虚线，统一浮在卡片上方
  const paths = [];      // 基座层仅留给"孤点描边"，依赖线不再落这里
  const links = [];
  const verticalLinks = []; // 先收集，统一用选中卡的同一个锚点生成
  let funnelCovered = 0; // 被喇叭口接管、因此没画曲线的边数（不能再按孤点处理）
  /**
   * 多依赖共用同一个出/入点，线本身仍是平滑曲线。
   *
   * 端口沿卡片边排开会让多根线从一排点分别出发，像一把散开的扇子；
   * 这里所有下游线都从选中卡底边中点出发、所有上游线都落到顶边中点，
   * 再用两端带竖直切线的三次贝塞尔连接。曲线从同一点发散，中段不会
   * 像旧公式那样先向外甩再拐回来，视觉上是一束有方向的线而不是乱麻。
   */
  const curveLink = (sx, sy, tx, ty) => {
    const dy = ty - sy;
    const lead = dy * 0.35;
    return `M${sx},${sy} C${sx},${sy + lead} ${tx},${ty - lead} ${tx},${ty}`;
  };
  const addLink = (id, dir, strong) => {
    if (coveredByFunnel(node.id, id)) { funnelCovered += 1; return; }
    const other = rectOf(id);
    if (!other) return;
    // "同一水平面"= 两张卡的纵向范围有交集。**不能**只按重叠比例判：
    // 卡片高度不一样（点云建模 50px、成员信息卡 38px）、组的高度也不同，顶部一错开
    // 就只剩十几像素的重叠，按"重叠过半"的阈值会判成"上下相邻"，于是在两张并排的卡
    // 之间画一条竖线——从卡片内部反向穿出来，看着就是一根天线；而本该有的那条
    // 横向依赖线反倒没了（"同一水平面上连线断掉"）。
    const overlap = Math.min(self.y + self.h, other.y + other.h) - Math.max(self.y, other.y);
    const sameRow = overlap > 0;
    if (sameRow) {
      // 左右并排：降维成一条横向依赖曲线
      const rightward = self.x <= other.x;
      const x1 = rightward ? self.x + self.w : self.x;
      const x2 = rightward ? other.x : other.x + other.w;
      depPaths.push(`<path class="arch-link-line arch-link--${dir}${strong ? ' arch-link--strong' : ''}" d="${siblingLink(x1, self.y + self.h / 2, x2, other.y + other.h / 2)}"></path>`);
      links.push(id);
      return;
    }
    // 上下关系（依赖/被依赖）走单点锚位曲线；喇叭口专留给接口登记辖区（syncFunnels），
    // 登记卡 ↔ owner 那条已在 addLink 开头跳过，不会走到这里。
    const above = other.y + other.h <= self.y + 6;
    const src = above ? other : self;
    const dst = above ? self : other;
    // 先只记关系；所有上下线统一从选中卡的单点锚位生成，见下面
    verticalLinks.push({ id, dir, strong, src, dst });
    links.push(id);
  };

  // 下游按 deps 闭包穿透到底（后端 graph.downstreamClosure() 已算好，含层深）；
  // needs 是穿透声明不是边，这里不画，避免和喇叭口/真实依赖混在一起。
  // 强依赖 = startChain（requires 闭包）里的成员，与详情抽屉的「强依赖」同源。
  const selfDecl = byId[node.id] || {};
  const strictIds = new Set((selfDecl.startChain || []).map((step) => step.id));
  const closure = (Array.isArray(selfDecl.deps) ? selfDecl.deps : []).filter((dep) => !dep.need);
  // 上游仍只画直接上游：穿透是"我依赖谁"的语义，反方向不外推。
  const upstreamOf = (from, out = new Set(), guard = 0) => {
    for (const id of upstreamIds(from)) {
      if (id === from.id || id === node.id || out.has(id) || guard > 8) continue;
      const up = nodeById[id];
      if (!up) continue;
      if (up.hidden) upstreamOf(up, out, guard + 1);
      else out.add(id);
    }
    return out;
  };

  const linkedSet = new Set();
  const tryLink = (id, dir, strong) => {
    if (!id || linkedSet.has(id)) return;
    linkedSet.add(id);
    addLink(id, dir, strong);
  };
  const strongUp = (id) => Boolean(byId[id] && Array.isArray(byId[id].requires) && byId[id].requires.includes(node.id));
  for (const id of upstreamOf(node)) tryLink(id, 'up', strongUp(id));
  for (const dep of closure) tryLink(dep.id, 'down', strictIds.has(dep.id));

  // 单点锚位：下游全部从选中卡底边中点出，上游全部落到顶边中点。
  // 不再沿卡片边分端口——多根线从一个点发散虽然也是扇形，但至少不会
  // 出现"一排出点"那种刷子状的散乱感。曲线两端竖切，从同一点出发后
  // 不会像旧公式那样各自向外甩再拐回来。
  const centerX = (rect) => rect.x + rect.w / 2;
  const outX = centerX(self);
  const outY = self.y + self.h;
  const inX = centerX(self);
  const inY = self.y;
  for (const edge of verticalLinks) {
    const id = edge.src === self ? edge.dst : edge.src;
    const tail = edge.src === self
      ? [outX, outY, centerX(id), id.y]
      : [centerX(id), id.y + id.h, inX, inY];
    depPaths.push(`<path class="arch-link-line arch-link--${edge.dir}${edge.strong ? ' arch-link--strong' : ''}" d="${curveLink(...tail)}"></path>`);
  }

  // 连上的卡片一起提亮：光有线、卡片还是暗的，视线落不下来。
  // 没有线的那些（上下游都隔得太远）也靠这层描边表示"跟它有关"。
  for (const id of links) {
    const card = el.querySelector(`.arch-card[data-service="${id}"]`);
    if (card) card.classList.add('arch-card--linked');
  }

  // 两层各自按需显示：画布尺寸必须一样（同一套内容坐标），内容分开填
  const paint = (layer, list) => {
    if (!list.length) return;
    layer.setAttribute('width', String(width));
    layer.setAttribute('height', String(height));
    layer.setAttribute('viewBox', `0 0 ${width} ${height}`);
    layer.innerHTML = list.join('');
    layer.style.display = '';
  };

  if (!depPaths.length) {
    // 有上下游但都隔着好几层，或唯一的关系已被喇叭口接管：线不画了，静默返回。
    // 后者不能落到下面的"孤点描边"——登记卡明明有 owner，画个虚线圈会读成"它没关系"。
    if (links.length || funnelCovered) return;
    // 孤点：登记里既没有上下游，也没有别人把它当上游。静默不画，点的人会以为线没渲染出来，
    // 所以给卡片自己描一圈虚线——"确实是它没关系"，而不是"坏了"（虚线只是提示，不表示依赖）
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.innerHTML = `<rect class="arch-link-solo" x="${Math.round(self.x - 4)}" y="${Math.round(self.y - 4)}"`
      + ` width="${Math.round(self.w + 8)}" height="${Math.round(self.h + 8)}" rx="10"></rect>`;
    svg.style.display = '';
    return;
  }

  paint(svg, paths);
  paint(svgTop, depPaths);
}
