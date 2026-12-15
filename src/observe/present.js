'use strict';

const graph = require('../services/graph');

/* ===== 视图投影（present） =====
 * 把状态快照投影成页面/接口要的形状：依赖树、分层图、文案与单位换算。
 * 全部是**纯函数**（入参出参、不碰缓存、不 IO），所以改排版/文案不会碰到采集逻辑，
 * 也方便单测。采集与快照在 src/observe/state.js。
 *
 * 契约派生口径（层名词表 layerLabelsOf / 打开地址 webUrlOf / 网关 id modelIdOf）已移到
 * src/services/labels.js——它们由服务卡契约决定，留在投影层会让契约层反过来依赖观测层。
 */

/**
 * 依赖关系是树而不是一条链：`dependsOn` 里列的是下游（被依赖方）。
 * 返回嵌套树 + 拍平顺序，拍平部分供前端按 id 就地刷新状态。
 * 同一节点被多个上游引用时，只在首次出现处展开，其余标记 shared。
 */
function buildTree(services) {
  const byId = new Map(services.map((service) => [service.id, service]));
  // 邻接关系只在 src/services/graph.js 算一次：树、分层图、/api/graph 共用同一份口径。
  // 一个节点可能被多个上游引用（wsl 被 3 个 vLLM 模型同时依赖），树里只能挂在一处，
  // 所以 parentsOf 单独保留全部上游 id，给详情面板用。
  const { childrenOf, parentsOf, roots } = graph.topology(services);

  const visited = new Set();
  // 兄弟节点的先后按清单顺序（也就是 order），不按 dependsOn 里手写的先后：
  // 一张卡在树里排第几，应该由它自己的 order 决定，否则每调一次依赖就得重排一遍
  const rankOf = new Map(services.map((service, index) => [service.id, index]));
  const makeNode = (id, depth, parentId = null) => {
    const service = byId.get(id);
    if (!service) return null;
    const shared = visited.has(id);
    visited.add(id);
    const childIds = shared ? [] : (childrenOf[id] || []).slice()
      .sort((a, b) => (rankOf.get(a) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(b) ?? Number.MAX_SAFE_INTEGER));
    return {
      id,
      name: service.name,
      kind: service.kind,
      // 运行期接口登记卡：分层图据此把组收敛到 owner 名下，并且只有这类组画喇叭线
      registered: Boolean(service.dynamic),
      owner: service.owner || '',
      layer: service.layer || '',
      // 域要一路带到分层图：层定行、域定簇，少传一层就会退回"按上游辖区"的老分组
      domain: service.domain || '',
      status: service.status,
      statusText: service.statusText,
      subtitle: service.subtitle || '',
      online: service.online,
      planned: Boolean(service.planned),
      // 卡片上的「↗ 打开」：只有声明了 webPath 的服务才有值
      webUrl: service.webUrl || '',
      // 卡片右下角的 🔧 角标：声明了 mcp 的服务才有（brief/title 在 src/services/mcp.js 里算好）
      mcp: service.mcp || null,
      // 卡片上的守护复选框：必须在投影里带上，否则前端三视图都拿不到
      guardable: Boolean(service.guardable),
      guarded: Boolean(service.guarded),
      // 卡片上的快捷开关：状态与权限直接下发给前端，避免二次请求
      canStart: Boolean(service.control && service.control.canStart),
      canStop: Boolean(service.control && service.control.canStop),
      canRestart: Boolean(service.control && service.control.canRestart),
      // 未加载的模型：保留在树里撑住层级，但卡片不渲染
      hidden: Boolean(service.hidden),
      depth,
      parent: parentId,
      // 全部上游 id（含 shared 的那几个）；parent 只是首次展开的那一个
      parents: (parentsOf[id] || []).slice(),
      shared,
      children: childIds.map((childId) => makeNode(childId, depth + 1, id)).filter(Boolean),
    };
  };

  const tree = roots.map((id) => makeNode(id, 0)).filter(Boolean);
  // 成环等异常情况下没有根，兜底把漏掉的节点补在末尾
  for (const service of services) {
    if (!visited.has(service.id)) tree.push(makeNode(service.id, 0));
  }
  return tree.filter(Boolean);
}

function flattenTree(tree, out = []) {
  for (const node of tree) {
    // shared 是同一个服务在树里的重复引用（wsl 被 3 个模型共享）：
    // 拍平链只留首次出现，否则批量顺序与"运行中"计数都会重复
    if (node.shared) continue;
    out.push({
      id: node.id,
      name: node.name,
      status: node.status,
      statusText: node.statusText,
      online: node.online,
      planned: node.planned,
    });
    flattenTree(node.children, out);
  }
  return out;
}

/**
 * 分层架构视图数据：按深度分层，层内按上游分组。
 * 只有一个组时省掉组标题，避免「接入层」里再套一个同名小框。
 *
 * 层数**完全由 layerLabels 的长度决定**：多配一层就多出一行（没有节点时显示空层提示），
 * 少配一层就把多出来的深度压到最后那层。层名同理，只认 layerLabels 这一份。
 */
function buildArch(services, tree, layerLabels, domainLabels = []) {
  const byId = new Map(services.map((service) => [service.id, service]));
  // 域的先后就是 _meta.json 的 domainLabels：同一层里按它排簇
  const domainRank = new Map((domainLabels || []).map((name, index) => [name, index]));
  // 辖区内组的先后：跟服务清单里的声明顺序走（web→ModelGateWay→data…），
  // 这样上下两层的同一归属能对齐成一列，登记辖区也不会排到最后。
  const rankOf = new Map(services.map((service, index) => [service.id, index]));
  const nodeById = new Map();
  const layerIdxOf = new Map();          // 服务 id → 落层下标
  const byLayer = new Map();             // 层下标 → 节点[]

  const LAST = Math.max(0, layerLabels.length - 1);
  const layerIndexByName = new Map(layerLabels.map((label, index) => [String(label).trim(), index]));
  const isEnvKind = (kind) => kind === 'env' || kind === 'node';

  /**
   * 节点落在哪一层：**先看它声明的层**——`data/services/<id>.json` 的 `layer`，
   * 缺省取 `dictionary.kinds[<kind>].layer`——再到 layerLabels 里换下标。
   * 于是「给某个服务换层」只改那个服务文件，「层改名 / 加层 / 删层 / 调顺序」只改
   * `_meta.json`，都不必碰代码。
   * 声明层查不到（层被删了，或还写着改名前的旧名）时退回按依赖深度；
   * 运行环境节点（WSL / Node 服务器）常是孤立根、没有深度可用，兜底落最后一层。
   */
  const layerIndexOf = (node) => {
    const declared = layerIndexByName.get(String(node.layer || '').trim());
    if (declared !== undefined) return declared;
    if (isEnvKind(node.kind)) return LAST;
    return Math.min(node.depth, LAST);
  };

  const walk = (nodes) => {
    for (const node of nodes) {
      // shared 是同一服务在树里的重复引用（wsl 被 3 个 vLLM 模型共享）：它已经在
      // 首次出现处分过层了，再入层就会在运行环境层叠出三张同样的卡。只登记不重复入层。
      if (!node.shared) {
        // 编译期资产不是运行时服务：不进任何层，也不再单列旁路带。
        // 它只在 /assets 登记，架构健康图里完全不出现。
        if (!(byId.get(node.id) && byId.get(node.id).asset)) {
          nodeById.set(node.id, node);
          const idx = layerIndexOf(node);
          layerIdxOf.set(node.id, idx);
          if (!byLayer.has(idx)) byLayer.set(idx, []);
          byLayer.get(idx).push(node);
        }
      }
      walk(node.children);
    }
  };
  walk(tree);
  const layerIndexForId = (id) => (id && layerIdxOf.has(id) ? layerIdxOf.get(id) : null);

  // 有非环境子节点的节点标成"调度者"（卡片角标 / 详情展示用）。
  // 注意：它**不再**决定喇叭线——喇叭线已经收敛到"接口登记卡 + owner 辖区"这一条判据。
  // 只养运行环境的节点不算调度者，否则运行环境层会凭空长出一个辖区。
  const schedulerIds = new Set();
  for (const [id, node] of nodeById) {
    if ((node.children || []).some((child) => !isEnvKind(child.kind))) schedulerIds.add(id);
  }

  // 空层/空辖区的提示按**层里有什么**判断，不认层名（层名随时会改）：
  // 这一层原本是模型层（有隐藏的模型节点）就提示"暂无已加载模型"，其余一律"暂无节点"。
  const MODEL_KINDS = new Set(['llm', 'worker', 'model']);
  const emptyHintFor = (nodes, hiddenCount, isLast) => {
    if (hiddenCount > 0 || nodes.some((node) => MODEL_KINDS.has(node.kind))) return '暂无已加载模型';
    // 最后一层最容易出现"加了层却没人落进去"：把口径写在这里，省得当成 bug
    if (isLast && layerLabels.length > 1) return '暂无节点 · 服务靠 layer 字段落层（缺省取 kind 的层）';
    return '暂无节点';
  };

  const layers = [];
  // 遍历 layerLabels 的**全部下标**，而不是只看有节点的层：加一层只改 json 就见得到
  for (let layerIdx = 0; layerIdx < layerLabels.length; layerIdx += 1) {
    const nodes = byLayer.get(layerIdx) || [];
    const hiddenCount = nodes.filter((node) => node.hidden).length;
    const label = layerLabels[layerIdx] || `第 ${layerIdx + 1} 层`;
    const emptyHint = emptyHintFor(nodes, hiddenCount, layerIdx === layerLabels.length - 1);
    const groups = new Map();
    for (const node of nodes) {
      // 隐藏节点只用来占住层，不出卡片
      if (node.hidden) continue;
      // 运行期登记卡一律归 owner 的辖区：不按 domain 分簇，也不参与"多上游共享底座"
      // 的改写，否则喇叭线的 parentId 会漂到别的服务上。
      const registeredOwner = node.registered && node.owner ? node.owner : null;
      // 静态卡的企业架构口径：层回答"这是什么东西"，域回答"属于哪块业务"。
      // 声明了 domain 的服务按域聚簇（同一层里一个域一簇，标题就是域名），
      // 没声明才退回原来的"上游辖区"逻辑。
      let key = registeredOwner || (node.domain ? `domain:${node.domain}` : (node.parent || '__root'));
      if (!registeredOwner) {
        // 多上游共享的底座不归"第一个引用它的应用"管——那只是树遍历顺序的副产品，
        // 会让图上读成"私有云盘归电子相册管""关系库归发票平台管"。优先归真正的调度者
        // （gateway / data 这类），没有调度者就在本层平铺。
        const upIds = node.parents || [];
        if (!node.domain && upIds.length > 1) {
          key = upIds.find((pid) => {
            const up = byId.get(pid);
            return up && (up.kind === 'gateway' || up.kind === 'data');
          }) || '__root';
        }
        for (let guard = 0; key !== '__root' && !key.startsWith('domain:') && guard < 16; guard += 1) {
          const parentNode = nodeById.get(key);
          if (!parentNode || !parentNode.hidden) break;
          key = parentNode.parent || '__root';
        }
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({
        id: node.id,
        name: node.name,
        status: node.status,
        statusText: node.statusText,
        subtitle: node.subtitle,
        planned: node.planned,
        layer: node.layer,
        online: node.online,
        webUrl: node.webUrl || '',
        // 具备 MCP 的卡片要在右下角挂角标：分层图条目与树节点用同一份口径
        mcp: node.mcp || null,
        guardable: Boolean(node.guardable),
        guarded: Boolean(node.guarded),
        canStart: node.canStart,
        canStop: node.canStop,
        canRestart: node.canRestart,
        registered: Boolean(node.registered),
        owner: node.owner || '',
        scheduler: schedulerIds.has(node.id),
      });
    }
    // 不再给"调度者"补空辖区占位：喇叭线只框接口登记出来的真实卡片，
    // 一张登记卡都没有就不画框（模型全停 = 这一层本来就没有该辖区）。

    // 域簇按 domainLabels 的顺序排；没有域的组退回"上游在清单里的位置"
    function rankOfGroup(entry) {
      if (entry.domain) return domainRank.has(entry.domain) ? domainRank.get(entry.domain) : 900;
      return rankOf.get(entry.parentId) ?? Number.MAX_SAFE_INTEGER;
    }

    const entries = [...groups.entries()].map(([parentId, rawItems]) => {
      // 喇叭线（bridge）只框"由别的服务通过接口登记"的卡片：
      // 组内必须有登记卡、登记的 owner 必须正好是这个组的 parent、且 owner 在它上面某一层。
      // 静态调度者（数据服务 / 网关自己的静态子节点）、域簇、空框一律不再画喇叭线。
      const registeredOwners = new Set(
        rawItems.filter((item) => item.registered && item.owner).map((item) => item.owner)
      );
      // 组内按清单顺序排（也就是 order），不要跟着树的 DFS 顺序走：
      // 同一个域里 home-hub 会因为"在树里被别处共享展开过"跑到 appliance 后面，看着像乱序
      const items = rawItems.slice().sort((a, b) => (rankOf.get(a.id) ?? Number.MAX_SAFE_INTEGER)
        - (rankOf.get(b.id) ?? Number.MAX_SAFE_INTEGER));
      // domain:xxx 是"业务域"分组，不是上游辖区：它没有 parent，也不画调度框
      const isDomain = String(parentId).startsWith('domain:');
      const domainName = isDomain ? String(parentId).slice('domain:'.length) : '';
      const parent = isDomain || parentId === '__root' ? null : byId.get(parentId);
      const parentNode = parent ? nodeById.get(parent.id) : null;
      const parentIdx = parent ? layerIndexForId(parent.id) : null;
      const bridge = Boolean(
        parentNode
        && parentIdx !== null
        && layerIdx > parentIdx
        && parentId
        && registeredOwners.has(parentId)
      );
      return {
        parentId: isDomain || parentId === '__root' ? null : parentId,
        // 域簇的标题就是域名；登记辖区点明归属：卡片是被 owner"圈"进来而不是独立成层
        domain: domainName,
        title: isDomain
          ? domainName
          : (parent ? (bridge ? `${parent.name} · 登记辖区` : parent.name) : null),
        bridge,
        items,
        hint: items.length ? null : emptyHint,
      };
    });

    // 某个域在本层只剩隐藏节点（模型都没加载）时补一个空簇：
    // 否则「模型服务」整块从图上消失，基础设施只剩运行环境一组，看着像少了一层东西
    const shownDomains = new Set(entries.map((entry) => entry.domain).filter(Boolean));
    for (const name of domainLabels) {
      if (!name || shownDomains.has(name)) continue;
      if (!nodes.some((node) => node.hidden && String(node.domain || '') === name)) continue;
      entries.push({
        parentId: null, domain: name, title: name, bridge: false, items: [], hint: emptyHint,
      });
    }

    entries.sort((a, b) => rankOfGroup(a) - rankOfGroup(b));
    const only = entries[0];
    layers.push({
      depth: layerIdx,
      label,
      // 配色按层序循环（CSS 只定义了 4 套 --tone）：层数随意加，颜色自动重复不报错
      tone: layerIdx % 4,
      emptyHint,
      // 单组且不是辖区时省掉标题；辖区的标题必须留着，否则看不出归谁调度
      groups: entries.length <= 1 && !(only && only.bridge)
        ? [{ ...(only || { parentId: null, items: [], hint: emptyHint }), title: null }]
        : entries,
    });
  }

  // 脊线不再由后端常驻标记：只有用户选中某个登记者 owner、它的登记辖区被置顶时才在前端画一段，
  // 常态下保持干净的层线（见 public/js/arch.js 的 pinnedParent）。
  return layers;
}

/**
 * 网关托管模型的启动方式：网关注册表（`workers/<切片>/model.json`）的 `runtime.type` 决定它怎么被拉起来。
 * 详情里要一眼分清"网关按需拉起的 worker"和"交给 systemd 托管的常驻单元"——
 * 这两种的冷启动、空闲回收、排查路径完全不同（一个看 worker 日志，一个进 WSL systemctl）。
 */
function launchOf(modelInfo) {
  if (!modelInfo) return null;
  const runtime = modelInfo.runtime || {};
  const type = String(runtime.type || '');
  if (type === 'gateway-worker') {
    const bits = [runtime.port ? `端口 ${runtime.port}` : '', runtime.device || ''].filter(Boolean);
    return `worker · 网关按需拉起子进程${bits.length ? `（${bits.join(' · ')}）` : ''}，空闲自动回收`;
  }
  if (type === 'wsl-systemd') {
    return `非 worker · ${runtime.distro || 'WSL'} 里的 systemd 单元 ${runtime.unit || 'vllm'}（网关只负责 start/stop）`;
  }
  if (type === 'local-systemd') {
    return `非 worker · 本机 systemd 单元 ${runtime.unit || 'vllm'}`;
  }
  if (type === 'llama-cpp') {
    return `非 worker · systemd-run 临时单元 ${runtime.unit || 'llama-cpp'}（停止即回收）`;
  }
  return type ? `未知托管类型 · ${type}` : null;
}

/** 模型跑在 GPU 还是 CPU：worker 读 runtime.device，vLLM 恒为 GPU。 */
function deviceLabel(model) {
  if (!model) return '';
  const device = String(model.device || '').toLowerCase();
  if (device.startsWith('cpu')) return 'CPU';
  if (device) return 'GPU';
  return model.kind === 'llm' ? 'GPU' : '';
}

function fmtGiB(mib) {
  const value = Number(mib);
  return Number.isFinite(value) ? `${(value / 1024).toFixed(1)} GB` : '—';
}

/** 本地时间串（yyyy-mm-dd HH:mm:ss）：页面显示用，别把 UTC 直接截断见人 */
function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

module.exports = {
  buildTree,
  flattenTree,
  buildArch,
  launchOf,
  deviceLabel,
  fmtGiB,
  localStamp,
};
