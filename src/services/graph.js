'use strict';

/**
 * 拓扑层：把服务清单算成"图"，树视图 / 分层视图 / 将来的力导向图都从这里投影。
 *
 * 为什么不各算各的：`dependsOn` 的解析以前散在 `buildTree`（childrenOf/parentsOf）、
 * `buildArch`（byDepth/groups）、`closure`（consumers）里，三份遍历三种口径，
 * 加一个视图就要再写一遍。这里只算一次，输出：
 *  - `childrenOf` / `parentsOf`：邻接表（dependsOn 可选 + requires 必选，树的方向是"谁调我"）
 *  - `requiresOf`：仅必选依赖的邻接表，给环校验用（只有它才构成真死锁）
 *  - `edges`：带类型的边，`depends` / `requires` 画图与穿透都吃
 *  - `depth`：从根出发的最短层级，给分层视图与未来的自动布局用
 *  - `downstreamClosure()`：某个节点的**下游闭包**（穿透到底），详情抽屉与一键启动共用
 *
 * 注意：`requires` 是"必选依赖"，和 `dependsOn`（可选依赖）同属依赖关系，已一并并入
 * `childrenOf` / `parentsOf`（树 / 分层 / 穿透都画它）。它与 `dependsOn` 的唯一区别在启停连带：
 * 只有 `requires` 会触发级联启动（见 control/cascade.js），`dependsOn` 只是"业务上会被唤到"、
 * 自己就能独立起，所以不代为启动。因此**环校验只认 `requires`**——
 * ModelGateWay dependsOn 模型、模型 requires ModelGateWay 看似环，但 ModelGateWay 可独立起，不是真死锁；
 * 合并进 childrenOf 后由 buildTree 的 visited 环保护兜成 shared，不会死循环也不会改可见结构。
 */

const DEPENDS = 'depends';
const REQUIRES = 'requires';

/** 邻接表 + 边表 + 深度。纯函数，入参只需带 id / dependsOn / requires。 */
function topology(services) {
  const list = Array.isArray(services) ? services : [];
  const ids = new Set(list.map((service) => service.id));
  const childrenOf = Object.create(null);
  const parentsOf = Object.create(null);
  const requiresOf = Object.create(null);
  const ownerEdgeOf = Object.create(null);
  const edges = [];
  for (const service of list) {
    childrenOf[service.id] = [];
    parentsOf[service.id] = [];
    requiresOf[service.id] = [];
  }

  for (const service of list) {
    for (const depId of service.dependsOn || []) {
      // 自依赖与悬空 id 直接忽略：悬空由 catalog 报 issues，这里不做二次告警
      if (depId === service.id || !ids.has(depId)) continue;
      // 登记卡 → 登记者（owner）这条边是**归属**，不是运行依赖：z-image 不需要网关就能跑
      // （gen.py 直连也行），反而是网关的 image 能力需要它在线。运行依赖方向是 owner → 卡片，
      // 写成 dependsOn 会正好读反（"z-image 依赖模型网关"）。边照建——拓扑分层把模型卡挂在
      // 网关下一层、架构图的喇叭口都靠它——但 downstreamClosure 会跳过（见下）。
      if (service.dynamic && service.owner === depId) ownerEdgeOf[service.id] = depId;
      childrenOf[service.id].push(depId);
      parentsOf[depId].push(service.id);
      edges.push({ from: service.id, to: depId, type: DEPENDS });
    }
  }
  for (const service of list) {
    for (const depId of service.requires || []) {
      if (depId === service.id || !ids.has(depId)) continue;
      // requires 是"必选依赖"：和 dependsOn（可选依赖）同属依赖，树 / 分层 / 穿透都按依赖画；
      // 区别只在启停连带——只有 requires 会触发级联启动（见 control/cascade.js），
      // 所以环校验只认 requires（见 findCycles）。
      childrenOf[service.id].push(depId);
      parentsOf[depId].push(service.id);
      requiresOf[service.id].push(depId);
      edges.push({ from: service.id, to: depId, type: REQUIRES });
    }
  }

  // 同一服务可能既 dependsOn 又 requires 同一个依赖（如 stock 的 rdb）：
  // 邻接表去重，避免依赖树里重复挂卡；边表只留更强的 REQUIRES，免得网络图叠两根线。
  for (const id of Object.keys(childrenOf)) {
    childrenOf[id] = [...new Set(childrenOf[id])];
    parentsOf[id] = [...new Set(parentsOf[id])];
    requiresOf[id] = [...new Set(requiresOf[id])];
  }
  const edgeMap = new Map();
  for (const e of edges) {
    const key = `${e.from} ${e.to}`;
    const prev = edgeMap.get(key);
    if (!prev || (prev.type === DEPENDS && e.type === REQUIRES)) edgeMap.set(key, e);
  }
  const dedupedEdges = [...edgeMap.values()];

  const roots = list.filter((service) => !parentsOf[service.id].length).map((service) => service.id);

  // 从根出发的 BFS：同一节点被多条路径引用时取最短层级（与"首次展开"的树一致）
  const depth = Object.create(null);
  const queue = roots.map((id) => [id, 0]);
  while (queue.length) {
    const [id, level] = queue.shift();
    if (depth[id] !== undefined) continue;
    depth[id] = level;
    for (const childId of childrenOf[id] || []) {
      if (depth[childId] === undefined) queue.push([childId, level + 1]);
    }
  }
  // 环或自成孤岛：兜底给 0，别让分层视图整层消失
  for (const service of list) {
    if (depth[service.id] === undefined) depth[service.id] = 0;
  }

  return { childrenOf, parentsOf, requiresOf, roots, edges: dedupedEdges, depth, ownerEdgeOf };
}

/**
 * 下游闭包：从 id 出发沿着 dependsOn 一直走到没有下游为止（"穿透到无法穿透"）。
 *
 * 返回 `[{ id, depth }]`，depth 从 1 起（1 = 直连、2 = 依赖的依赖…），BFS 顺序即由近到远。
 * 传入 topo 而不是重新算一次邻接表：state 要对每个节点各算一份，重算会变成 O(n²)。
 * 成环由 catalog 报错，这里看到环就停（`depth` 只记首次、更短的那条）。
 * 登记卡 → 登记者的归属边在这里跳过：详情"下游"与一键启动链都按**运行依赖**算——
 * 启动 z-image 不该连带先起网关（它独立运行），详情里也不该读出"z-image 依赖模型网关"。
 */
function downstreamClosure(topo, id) {
  if (!topo || !topo.childrenOf) return [];
  const depth = new Map();
  const isOwnerEdge = (from, to) => !!(topo.ownerEdgeOf && topo.ownerEdgeOf[from] === to);
  const queue = (topo.childrenOf[id] || [])
    .filter((childId) => !isOwnerEdge(id, childId))
    .map((childId) => [childId, 1]);
  while (queue.length) {
    const [current, level] = queue.shift();
    if (current === id || depth.has(current)) continue;
    depth.set(current, level);
    for (const childId of topo.childrenOf[current] || []) {
      if (childId === id || depth.has(childId) || isOwnerEdge(current, childId)) continue;
      queue.push([childId, level + 1]);
    }
  }
  return [...depth.entries()].map(([depId, level]) => ({ id: depId, depth: level }));
}

/**
 * 找出**必选依赖（requires）**里的环，返回 [[id, id, …]]，供 catalog 报警。
 * 只认 requires：dependsOn（可选依赖）不构成启动阻塞，混进环里是假阳性——
 * 例如 ModelGateWay dependsOn 模型、模型 requires ModelGateWay 看似环，实则 ModelGateWay 可独立起，不是真死锁。
 */
function findCycles(services) {
  const { requiresOf } = topology(services);
  const state = Object.create(null); // 0/undefined=未访问 1=在栈上 2=已完成
  const stack = [];
  const cycles = [];

  const visit = (id) => {
    if (state[id] === 2) return;
    if (state[id] === 1) {
      const start = stack.indexOf(id);
      if (start >= 0) cycles.push(stack.slice(start).concat(id));
      return;
    }
    state[id] = 1;
    stack.push(id);
    for (const childId of requiresOf[id] || []) visit(childId);
    stack.pop();
    state[id] = 2;
  };

  for (const id of Object.keys(requiresOf)) visit(id);
  return cycles;
}

/**
 * 图视图：节点带上下游与层级，边带类型。
 * 既服务 `/api/graph`，也给未来的可视化直接消费——不要在渲染层再算一遍邻接关系。
 */
function toGraph(services) {
  const list = Array.isArray(services) ? services : [];
  const topo = topology(list);
  const nodes = list.map((service) => ({
    id: service.id,
    name: service.name,
    kind: service.kind,
    layer: service.layer || '',
    planned: Boolean(service.planned),
    hidden: Boolean(service.hidden),
    depth: topo.depth[service.id] || 0,
    upstreams: topo.parentsOf[service.id] || [],
    downstreams: topo.childrenOf[service.id] || [],
    // 穿透声明：透过网关需要的运行期登记卡 id。不是边，不给可视化凭空造节点
    needs: Array.isArray(service.needs) ? service.needs : [],
    // 运行态字段：纯配置视图（/api/catalog）没有这些，JSON 里自然缺失
    online: service.online,
    status: service.status,
    statusText: service.statusText,
    statusMeta: service.statusMeta,
  }));
  return { nodes, edges: topo.edges };
}

// ---------------------------------------------------------------- 启停连带（纯拓扑）
// 这三个函数原先住在 control/cascade.js，但它们只读 dependsOn / requires，不启动任何东西，
// 是契约的派生物 → 归 D1。放控制层会让"状态/观测"为了算启动链而反过来依赖控制层（见架构审计 V4）。
/**
 * 依赖只有一个口径：**只有 `requires` 参与启停连带**。
 * 它是强依赖——X 不在线，Y 起了也是废的，所以起不来就中止整条链路。
 *
 * `dependsOn` 一律是弱依赖，只作拓扑（画图 / 穿透 / 批量顺序），**不代为启动**：
 * 那些对象自己就能独立启动，只是业务上会被唤到（web→data、ModelGateWay→各模型、
 * knowledge-search→ModelGateWay）。顺手拉起两头都亏：起 ModelGateWay 会连带把 10GB 的大模型
 * 塞进显存，既绕开网关自己的预算校验，又让"我只想开个页面"变成一次冷启动。
 */
function strongRequires(service) {
  return Array.isArray(service.requires) ? service.requires : [];
}

/**
 * 求 X 的强依赖闭包。
 * @param {boolean} reverse true 取反向（谁依赖 X），用于停止/重启的下游
 *
 * 返回按层级降序：depth 越大越靠近叶子。
 * 启动时先起最底层（依赖优先），停止时先停最远的消费者，两者刚好都是降序。
 */
function closure(list, id, reverse) {
  const byId = new Map(list.map((item) => [item.id, item]));
  if (!byId.has(id)) return [];

  const consumers = new Map();
  for (const item of list) {
    for (const dep of strongRequires(item)) {
      if (!byId.has(dep)) continue;
      if (!consumers.has(dep)) consumers.set(dep, []);
      consumers.get(dep).push(item.id);
    }
  }

  const depth = new Map();
  const seen = new Set([id]);
  const queue = [[id, 0]];
  while (queue.length) {
    const [current, level] = queue.shift();
    const next = reverse
      ? consumers.get(current) || []
      : strongRequires(byId.get(current) || {});
    for (const dep of next) {
      if (!byId.has(dep) || seen.has(dep)) continue;
      seen.add(dep);
      depth.set(dep, level + 1);
      queue.push([dep, level + 1]);
    }
  }

  return [...depth.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([depId]) => byId.get(depId));
}

/**
 * 一键启动计划：把"起这个服务要先起谁"算成一张**有序清单**。
 *
 * 只展开 `requires` 的传递闭包：任一失败即中止，不留半条链路。
 * `dependsOn` 里的下游（哪怕标了 `start: true`）一概不代为拉起——它们能独立启动，
 * 只是业务上会被唤到，属于弱依赖，见上方 strongRequires 的注释。
 *
 * 排序按"依赖优先"（被依赖的先起），同层按清单顺序；网关托管的模型排在网关之后——
 * 它只能由网关加载，先于网关起必然失败。成环时剩下的按清单顺序补在末尾，不丢节点。
 */
function startPlan(services, service) {
  const list = Array.isArray(services) ? services : [];
  const byId = new Map(list.map((item) => [item.id, item]));
  const inPlan = new Set();

  const walk = (id, guard = 0) => {
    if (guard > 12 || !id || id === service.id) return;
    const node = byId.get(id);
    if (!node || inPlan.has(id)) return;
    inPlan.add(id);
    for (const depId of strongRequires(node)) walk(depId, guard + 1);
  };

  for (const depId of strongRequires(service)) walk(depId);

  if (!inPlan.size) return [];

  // 网关是模型的唯一启动入口（预算/互斥都在那侧裁决），模型必须排在它后面。
  // 认 id 而不是 kind：同层的 nginx（kind=proxy，反向代理）不是模型的管理者；
  // gatewaymodels.baseUrl() 同样按 id 取，两处口径保持一致。
  const managerId = (list.find((item) => item.id === 'ModelGateWay') || {}).id || '';
  const rank = new Map(list.map((item, index) => [item.id, index]));
  const depsOf = (id) => {
    const node = byId.get(id) || {};
    const out = new Set();
    for (const depId of strongRequires(node)) {
      if (depId === id || !inPlan.has(depId)) continue;
      // 网关托管的模型只能由网关加载：这条边的方向是"模型等网关"。
      // 按声明原样排（网关等模型）会跟下面的隐式边凑成一个环，两边都排不出来。
      if ((byId.get(depId) || {}).model && managerId && id === managerId) continue;
      out.add(depId);
    }
    if (node.model && managerId && managerId !== id && inPlan.has(managerId)) out.add(managerId);
    return out;
  };
  const byRank = (a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER);

  const done = new Set();
  const plan = [];
  while (done.size < inPlan.size) {
    const ready = [...inPlan]
      .filter((id) => !done.has(id) && [...depsOf(id)].every((depId) => done.has(depId)))
      .sort(byRank);
    // 成环：已经没有"前置都完成"的节点了，剩下的按清单顺序补末尾（环本身由 catalog 报错）
    const batch = ready.length ? ready : [...inPlan].filter((id) => !done.has(id)).sort(byRank);
    for (const id of batch) {
      done.add(id);
      // 计划里的每一项都是 `requires` 闭包成员，失败一律中止（strict 恒为 true，
      // 字段保留是为了前端不用区分"还有没有另一档"）
      plan.push({ id, name: (byId.get(id) || {}).name || id, strict: true });
    }
  }
  return plan;
}

module.exports = {
  DEPENDS, REQUIRES, topology, downstreamClosure, findCycles, toGraph,
  strongRequires, closure, startPlan,
};
