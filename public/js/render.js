/* ===== render —— 结构指纹、整体重绘、轮询调度 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

/** 结构指纹：只有节点增删/换层才重建 DOM，状态刷新仍走 updateNode，避免抖动 */
function structureKey(next) {
  return next.services.map((service) => service.id).join(',')
    + '||'
    + next.arch.map((layer) => `${layer.depth}:${layer.label}:`
      + layer.groups.map((group) => `${group.title}=${group.items.map((item) => item.id).join('+')}`).join(';')).join('||');
}

function rebuildViews(next) {
  // 分层图的重建统一走 arch.js 的 paintArch：它会保住 .arch 自己的滚动位置
  const archEl = $('[data-role="arch"]');
  if (archEl) paintArch(archEl, next);
  // 依赖树两种模式（缩进树 / 全景依赖网络）由 rerenderTree 自己选，这里不写死
  rerenderTree();
  // 重建后把还存在的展开条补回来（节点消失的顺手清掉）
  for (const id of [...expandedIds]) {
    if (byId[id]) insertMore(id);
    else expandedIds.delete(id);
  }
  // 结构变了会整块重建 DOM，展开态辖区的通道要按新尺寸重画
  syncFunnels();
}

// ------------------------------------------------------------ 主循环
let lastStructure = '';
let rawState = null;   // 过滤前的快照：切换「显示规划图」时不必再等一次请求

/**
 * 规划中的节点默认不出现（顶部勾「显示规划图」才放出来）。
 * 在渲染入口统一剔掉，编排图 / 依赖树 / 详情上下游 / 运行列表 / 图例都吃这一份，
 * 别在各处各写一遍 `if (planned)`——那样迟早有地方漏。
 */
function withoutPlanned(next) {
  if (showPlanned) return next;
  const drop = new Set((next.services || []).filter((service) => service.planned).map((service) => service.id));
  if (!drop.size) return next;
  // 树直接换用后端算好的 treeVisible（`buildTree` 在"剔掉规划服务"的清单上重算了一遍）。
  // 以前前端自己从全量树上剔节点：剔掉父节点就得把子树提上来，提上来又会出现同一服务
  // 两份（第一份带 children，第二份是 shared 空壳），而 indexNodes 按 id 覆盖——最后落表
  // 的常是空壳，于是 knowledge-search / vectordb / rdb / mq / doc-library / transcribe / crawler
  // 这些**在跑**的服务在依赖树里要么找不到，要么只剩一个光秃秃的节点，
  // 卡片详情看着像"依赖根本没声明"。重算一次比在外科手术里补丁更可靠。
  return {
    ...next,
    services: (next.services || []).filter((service) => !drop.has(service.id)),
    // 老接口没有 treeVisible 时退回全量树（宁可多画几张规划卡，也别让整棵树消失）
    tree: next.treeVisible || next.tree,
    arch: (next.arch || []).map((layer) => {
      const groups = (layer.groups || [])
        .map((group) => {
          const before = group.items || [];
          const items = before.filter((item) => !drop.has(item.id));
          return {
            ...group,
            items,
            // 整组都是规划服务被藏掉：说清楚是"藏起来了"而不是"本来就没有"
            hint: !items.length && before.length ? '暂无节点 · 勾选「显示规划图」可见' : group.hint,
          };
        })
        // 空辖区留着（它表达"归谁管"），普通空组直接删：规划节点被藏掉不该剩个空框
        .filter((group) => group.items.length || group.bridge);
      return {
        ...layer,
        groups: groups.length
          ? groups
          : [{ parentId: null, title: null, items: [], hint: layer.emptyHint }],
      };
    }),
  };
}

function render(next) {
  rawState = next;
  next = withoutPlanned(next);
  state = next;
  byId = Object.fromEntries((next.services || []).map((service) => [service.id, service]));
  nodeById = {};
  indexNodes(next.tree);
  const key = structureKey(next);
  if (key !== lastStructure) {
    lastStructure = key;
    rebuildViews(next);
  }
  const generated = $('[data-role="generated"]');
  if (generated) generated.textContent = next.generatedText || fmtTime(next.generatedAt);
  for (const service of next.services) updateNode(service);
  // 重启中的标记就地补一遍：卡片重建走模板里的 class，没重建的靠这里对账
  syncRestarting();
  applyWarnings(next.warnings);
  applyPinbar(next.board);
  renderEnv((next.services.find((item) => item.kind === 'env') || {}).env || null);
  renderRunList(next);
  // 详情开着、但它是个被藏起来的规划服务：关掉，别留一份点不动的旧内容
  if (detailId && !byId[detailId]) closeDetail();
  else if (detailId) renderDetail(detailId);
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => tick(false), REFRESH_MS);
}

async function tick(force) {
  clearTimeout(timer);
  if (document.hidden && !force) {
    schedule();
    return;
  }
  try {
    render(await loadState(force));
  } catch {
    /* 平台自身或网络抖动：保留上一次状态，下个周期再试 */
  } finally {
    schedule();
  }
}

async function tickHost() {
  if (document.hidden) return;
  try {
    const response = await fetch('/api/host', { headers: { accept: 'application/json' } });
    if (response.ok) renderHost(await response.json());
  } catch {
    /* 硬件采样失败不影响服务状态 */
  }
}
