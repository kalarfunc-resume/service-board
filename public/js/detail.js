/* ===== detail —— 右侧抽屉：信息块顺序、单元格、详情渲染与选中态 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// ------------------------------------------------------------ 详情面板
let closeTimer = null;

// 选区保护：2s 的宿主采样与 3s 的状态轮询都会重绘详情，而 renderDetail 是整块
// 替换 innerHTML——锚点文本节点被摘掉后浏览器会重新定位选区，划一行突然变成
// 选中前面所有行。只要还有非折叠选区落在面板里，就一律不碰 DOM；选区清空或
// 移走后由下面的 selectionchange 补一次刷新。全程不主动改 selection。
let detailRedrawPending = false;

function selectionWithin(el) {
  if (!el) return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
  return Boolean(
    (sel.anchorNode && el.contains(sel.anchorNode))
    || (sel.focusNode && el.contains(sel.focusNode))
  );
}

/** 关闭抽屉：先播滑出动画（与打开互为反向），动画结束再 hidden，别一闪就消失。 */
function closeDetail(immediate = false) {
  const panel = $('#detail');
  if (!panel || panel.hidden) return;
  const had = detailId !== null;
  detailId = null;
  detailRedrawPending = false;
  document.body.classList.remove('detail-open');
  // 关掉详情 = 取消选中的调度者：辖区回到原位，脊线跟着消失
  const hadPin = Boolean(pinnedParent);
  pinnedParent = null;
  if (hadPin || had) rerenderArch();

  clearTimeout(closeTimer);
  const finish = () => {
    panel.classList.remove('is-closing');
    panel.hidden = true;
  };
  if (immediate) {
    finish();
    return;
  }
  panel.classList.add('is-closing');
  closeTimer = setTimeout(finish, 200);
}

/**
 * 选中态：点调度者（模型网关 / 数据调度）→ 它的辖区置顶并画出脊线；
 * 点在辖区内部（模型卡）→ 保持选中，方便顺着链路继续看；
 * 点别处 → 取消选中，层序和脊线一起还原。常态不画脊线。
 * 返回 true 表示选中态变了，调用方需要重绘编排图。
 */
function computePin(id) {
  const domainIds = new Set(pinnedParent ? [pinnedParent] : []);
  for (const layer of (state && state.arch) || []) {
    for (const group of layer.groups || []) {
      if (group.parentId === pinnedParent) {
        (group.items || []).forEach((item) => domainIds.add(item.id));
      }
    }
  }
  const ownsSink = Boolean(state && (state.arch || []).some(
    (layer) => (layer.groups || []).some((group) => group.parentId === id)
  ));
  const next = ownsSink ? id : (domainIds.has(id) ? pinnedParent : null);
  if (next === pinnedParent) return false;
  pinnedParent = next;
  return true;
}

function openDetail(id) {
  if (!byId[id]) return;
  const panel = $('#detail');
  const switched = detailId !== id;
  detailId = id;
  // 反向动画还没播完就又点开：收掉滑出状态，改回滑入
  clearTimeout(closeTimer);
  panel.classList.remove('is-closing');
  renderDetail(id);
  panel.hidden = false;
  document.body.classList.add('detail-open');
  const pinChanged = computePin(id);
  // 选中的卡片要跟着描边，所以换卡/换辖区都得重绘一次
  if (switched || pinChanged) rerenderArch();
}

// ------------------------------------------------------------ 详情信息块：可排序 + 驱动简略信息
// 每个信息块有稳定 key。用户长按拖动排序，**前两项**就是卡片简略展开的内容。
// 顺序按"节点"存：每个节点、每个服务各调各的（不会因为调了网关就把数据调度一起改掉），
// 没调过的节点回落到所在层的默认关注点。
const FIELD_ORDER_KEY = 'board.detail.fields';
const FIELD_KEYS = ['addr', 'latency', 'proc', 'mem', 'vram', 'launch', 'path', 'startHint', 'distro', 'kernel', 'vmMem', 'vmLimit', 'guestMem', 'guestAvail', 'unit', 'device', 'version', 'pkg'];
const FIELD_DEFAULT = ['addr', 'latency', 'proc', 'mem', 'vram', 'launch', 'path', 'startHint', 'distro', 'kernel', 'vmMem', 'vmLimit', 'guestMem', 'guestAvail', 'unit', 'device', 'version', 'pkg'];
// 默认关注点按"这节点是什么角色"给，**不认层名**——层名在 `_meta.json` 的 layerLabels 里
// 随时能改、能删，写死层名会在改完 Json 后失效（以前这里的「运行环境」和 layerLabels 的
// 「运行环境层」就对不上）。模型先看显存与"谁把它拉起来的"，运行环境先看发行版与内存口径。
const MODEL_KINDS = new Set(['llm', 'worker', 'model', 'image']);
const ROLE_DEFAULT = {
  model: ['vram', 'launch', 'addr', 'latency', 'proc', 'mem', 'path', 'startHint'],
  runtime: ['distro', 'kernel', 'vmMem', 'vmLimit', 'guestMem', 'guestAvail', 'unit', 'path', 'startHint'],
  // 手机端应用先看"手机在不在、装着哪一版"，端口与本机进程对它没有意义
  client: ['device', 'version', 'pkg', 'path', 'startHint'],
};

// 不能打包成独立应用的类型：模型由网关裁决，运行环境 / 外设没有可迁移的工程
const PACK_UNSUPPORTED_KINDS = new Set(['env', 'node', 'llm', 'worker', 'model', 'image']);
const PACK_UNSUPPORTED_PROBES = new Set(['wsl', 'node', 'adb']);

/** 是否显示「打包为应用」入口。真正的判定在后端；这里只挡掉明显不可能的卡 */
function packageable(service) {
  if (!service || window.__LITE__) return false;
  if (service.dynamic || service.model || service.planned) return false;
  if (PACK_UNSUPPORTED_KINDS.has(service.kind)) return false;
  if (PACK_UNSUPPORTED_PROBES.has(service.probeType)) return false;
  if (!service.workDir) return false;
  return Boolean(service.control && service.control.canStart);
}

/** 节点角色：决定信息块的默认顺序（与层名解耦，层改名不影响它） */
function roleOf(service) {
  if (!service) return '';
  if (service.probeType === 'adb') return 'client';
  if (service.probeType === 'wsl' || service.kind === 'env' || service.kind === 'node') return 'runtime';
  if (service.model || MODEL_KINDS.has(service.kind)) return 'model';
  return '';
}
let fieldOrders = loadFieldOrders();   // { 'node:<id>': [...], 'layer:<层名>': [...] }

/** 读本地配置：兼容早期"一条全局顺序"的数组格式与"只有层名"的对象格式 */
function loadFieldOrders() {
  try {
    const raw = JSON.parse(localStorage.getItem(FIELD_ORDER_KEY) || 'null');
    if (Array.isArray(raw) && raw.length) return { 'layer:*': sanitize(raw) };
    if (raw && typeof raw === 'object') {
      const out = {};
      for (const [key, list] of Object.entries(raw)) {
        if (!Array.isArray(list) || !list.length) continue;
        // 早期版本只存层名（无前缀），当成层配置迁移
        out[key.includes(':') ? key : `layer:${key}`] = sanitize(list);
      }
      return out;
    }
  } catch {
    /* 隐私模式 / 脏数据：回默认顺序 */
  }
  return {};
}

/** 丢掉不认识的 key，把新版本才有的字段补到末尾 */
function sanitize(list) {
  const known = list.filter((key) => FIELD_KEYS.includes(key));
  return [...new Set([...known, ...FIELD_KEYS.filter((key) => !known.includes(key))])];
}

function saveFieldOrders() {
  try {
    localStorage.setItem(FIELD_ORDER_KEY, JSON.stringify(fieldOrders));
  } catch {
    /* 忽略 */
  }
}

/** 顺序优先级：这个节点自己调的 > 所在层（用户拖过的）> 早期全局 > 角色默认 > 总默认 */
function orderFor(service) {
  if (!service) return FIELD_DEFAULT;
  const layer = service.layer || layerOf(service.id);
  return fieldOrders[`node:${service.id}`]
    || fieldOrders[`layer:${layer}`]
    || fieldOrders['layer:*']
    || ROLE_DEFAULT[roleOf(service)]
    || FIELD_DEFAULT;
}

/** .wslconfig 里的配额写法是 "12GB"，只在数值和单位之间补个空格，别改动原值 */
function fmtQuota(text) {
  return String(text || '').replace(/(\d)\s*(GB|MB|TB)/i, '$1 $2');
}

/** VM 配额：内存上限 + swap + 核数，回答"这台 VM 最多能占多少" */
function limitsText(limits) {
  if (!limits) return '—';
  const bits = [];
  if (limits.memory) bits.push(`内存 ${fmtQuota(limits.memory)}`);
  if (limits.swap) bits.push(`swap ${fmtQuota(limits.swap)}`);
  if (limits.processors) bits.push(`${limits.processors} 核`);
  return bits.length ? bits.join(' · ') : '—';
}

/** Guest 可用：可用量已含缓存，两者一起给才看得出"能马上用多少、多少是缓存" */
function guestAvailText(guest) {
  if (!guest) return '—';
  const bits = [];
  if (guest.availableMB !== null && guest.availableMB !== undefined) bits.push(fmtGB(guest.availableMB));
  if (guest.cacheMB !== null && guest.cacheMB !== undefined) bits.push(`缓存 ${fmtGB(guest.cacheMB)}`);
  return bits.length ? bits.join(' · ') : '—';
}

/** 承载单元：三个 vLLM 单元互斥，把"谁在跑、剩几个没跑"一次说清 */
function unitText(env) {
  if (!env.running) return 'VM 未运行';
  const units = Array.isArray(env.units) ? env.units : [];
  const states = env.states || {};
  const active = Array.isArray(env.activeUnits) ? env.activeUnits : [];
  if (!units.length) return '—';
  if (!active.length) return `${units.join(' / ')} 均 ${states[units[0]] || 'inactive'}`;
  const rest = units.filter((name) => !active.includes(name));
  return `${active.join(' + ')}（active）${rest.length ? ` · 其余 ${rest.length} 个未激活` : ''}`;
}

/** Node 服务器：端口 + 归属。被别的进程顶着时要说清楚是谁，不然只看到"异常"没法排查 */
function nodeAddrText(service, nodeRun) {
  if (!nodeRun) return `${service.host}:—`;
  const where = `${service.host}:${nodeRun.port}`;
  if (nodeRun.stolen) {
    return `${where} · 被 ${nodeRun.ownerName || '其他进程'}(PID ${nodeRun.ownerPid}) 占用`;
  }
  return `${where} · ${nodeRun.listening ? '本进程监听中' : '未监听'}`;
}

/** 手机端应用：设备与装机情况。没有端口，"地址"那一格换成"设备" */
function adbDeviceText(sample) {
  if (!sample) return '—';
  if (!sample.supported) return 'adb 不可用';
  const target = sample.target;
  if (!target) {
    return sample.devices && sample.devices.length
      ? `已连接 ${sample.devices.length} 台（不可用${sample.error ? `：${sample.error}` : ''}）`
      : '未连接';
  }
  return `${target.model || 'Android'}（${target.serial}）`;
}

/** 装机版本：没装 / 装了哪一版要分开说，别把"未安装"显示成"—" */
function adbVersionText(sample) {
  if (!sample || !sample.target) return '—';
  if (sample.installed === false) return '未安装';
  if (sample.installed === null) return '—';
  return `${sample.versionName || '未知'}${sample.versionCode ? ` · ${sample.versionCode}` : ''}`;
}

/** 按用户排好的顺序给出该服务的信息块；没排到的排后面，同序保持原顺序（sort 稳定） */
function orderedCells(service) {
  const proc = service.process;
  const env = service.env || {};
  const nodeRun = service.node || null;
  const gpu = lastHost && (lastHost.gpus || [])[0];
  // 运行环境按探活方式分口径（别按 kind 猜）：WSL 看发行版/内核/VM 内存/承载单元，
  // Node 服务器看平台端口归属与自身进程 — 两者同在运行环境层，但关心的不是一回事
  const list = service.probeType === 'wsl'
    ? [
      { key: 'distro', label: '发行版', value: env.distro ? `WSL2 ${env.distro}` : '—' },
      { key: 'kernel', label: '内核', value: env.kernel || '—' },
      { key: 'vmMem', label: 'VM 占用', value: env.running ? fmtGB(env.memoryMB) : '未运行' },
      { key: 'vmLimit', label: 'VM 配额', value: limitsText(env.limits) },
      {
        key: 'guestMem',
        label: 'Guest 内存',
        value: env.guest ? `${fmtGB(env.guest.usedMB)} / ${fmtGB(env.guest.totalMB)}（${env.guest.percent}%）` : '—',
      },
      { key: 'guestAvail', label: 'Guest 可用', value: guestAvailText(env.guest) },
      { key: 'unit', label: '承载单元', value: unitText(env) },
    ]
    : service.probeType === 'adb'
      ? [
        { key: 'device', label: '设备', value: adbDeviceText(service.adb) },
        { key: 'version', label: '已装版本', value: adbVersionText(service.adb) },
        {
          key: 'pkg',
          label: '包名',
          value: (service.adb && service.adb.packageName) || service.androidPackage || '—',
        },
        { key: 'latency', label: '延迟', value: service.latencyMs === null ? '—' : `${service.latencyMs} ms` },
      ]
      : nodeRun
      ? [
        { key: 'addr', label: '平台地址', value: nodeAddrText(service, nodeRun) },
        { key: 'proc', label: '进程', value: `node (PID ${nodeRun.pid})` },
        { key: 'mem', label: '内存', value: `${nodeRun.memoryMB} MB（驻留）` },
      ]
      : [
        { key: 'addr', label: '地址', value: `${service.host}:${service.port}` },
        { key: 'latency', label: '延迟', value: service.latencyMs === null ? '—' : `${service.latencyMs} ms` },
        {
          key: 'proc',
          label: '进程',
          value: proc
            ? `${proc.name || '进程'} (PID ${proc.pid})${service.kind === 'llm' ? ' · WSL 端口转发，真实进程在 WSL 内' : ''}`
            : '未运行',
        },
        { key: 'mem', label: '内存', value: proc ? `${proc.memoryMB} MB` : '—' },
      ];
  if (service.gpu) {
    list.push({
      key: 'vram',
      label: '显存',
      value: gpu ? `${fmtGB(gpu.usedMB)} / ${fmtGB(gpu.totalMB)}（整卡，WDDM 无法按进程拆）` : '—',
    });
  }
  // 网关托管模型：先说清它是"网关按需拉起的 worker"还是"systemd 托管的常驻单元"，
  // 这两种的冷启动、回收、排查路径完全不同（看 worker 日志 vs 进 WSL systemctl）
  if (service.launch) list.push({ key: 'launch', label: '启动方式', value: service.launch });
  // 安装位置：本机服务就是工程目录（workDir）；WSL 里的模型/环境用 installPath 单独登记
  list.push({
    key: 'path',
    label: '安装位置',
    value: service.installPath || service.workDir || '—',
  });
  // 手动怎么起（脚本/命令行）——上面那块是网关给的托管方式，别都叫"启动方式"
  if (service.startHint) list.push({ key: 'startHint', label: '启动命令', value: service.startHint });

  const order = orderFor(service);
  const rank = (key) => {
    const index = order.indexOf(key);
    return index < 0 ? FIELD_KEYS.length + list.length : index;
  };
  return list.slice().sort((a, b) => rank(a.key) - rank(b.key));
}

/**
 * 依赖穿透：把这张卡片的下游**一直走到没有下游为止**（后端 graph.downstreamClosure 算好的
 * `service.deps`，深度从 1 起）。每一行标出"点一键启动会不会先把它拉起来"：
 *  - 强依赖（requires）：起不来就中止整条链路
 *  - 仅依赖 / 规划中 / 网关按需：不代为启动，只说明"它在这条链上"
 *  - needs 穿透声明：静态卡透过网关要的模型，挂在网关下一层；没登记卡时照常显示 id
 * 这是"想用某服务时不必自己去翻依赖"的入口：穿透到底 + 一键启动计划同源。
 */
function depChainHtml(service) {
  const deps = Array.isArray(service.deps) ? service.deps : [];
  if (!deps.length) {
    // 声明了 needs 却挂不上：多半是依赖链里根本没写网关，见 catalog 的 needs-no-gateway 告警
    if (Array.isArray(service.needs) && service.needs.length) {
      return '<p class="rel-none">— 声明了 needs，但依赖穿透不到网关类服务（见「配置问题」）：'
        + '先在 dependsOn / requires 里声明网关，穿透声明才会挂到它下一层</p>';
    }
    // 没有下游有两种，别混成一句：叶子（有上游、自己是最底层）与孤点（连上游也没有）。
    // 孤点在图上一根线都不画，如果这里还写"叶子节点"，人会以为还有线没渲染出来。
    const node = nodeById[service.id];
    const upstream = node ? upstreamIds(node) : [];
    if (!upstream.length) {
      return '<p class="rel-none">— 既没有上游也没有下游：登记里没写 dependsOn / requires，'
        + '也没有任何服务把它当上游（图上因此不画线，不是渲染丢了）</p>';
    }
    return '<p class="rel-none">— 无下游（叶子节点，自己就是最底层）</p>';
  }
  const wake = new Map((service.startChain || []).map((step) => [step.id, step]));
  const rows = deps.map((dep) => {
    const item = byId[dep.id];
    if (!item && !dep.need) return '';
    const step = wake.get(dep.id);
    const declaredBy = esc(dep.declaredBy || service.id);
    const via = esc(dep.via || '网关');
    const chip = item
      ? `<button class="chip status-${esc(item.status)}" data-service="${esc(item.id)}" title="${esc(item.name)} · ${esc(item.statusText)}">${esc(item.name)}</button>`
      : `<span class="chip is-ghost" title="「${esc(dep.id)}」由 ${declaredBy} 穿透声明，当前还没有运行期登记卡">${esc(dep.id)}</span>`;
    let flag = '';
    if (dep.need) {
      const hint = item
        ? `由 ${declaredBy} 穿透声明：经 ${via} 运行期登记，网关按需加载`
        : `由 ${declaredBy} 穿透声明：经 ${via} 登记；当前未加载或网关未起`;
      flag = `<span class="chain-flag is-need" title="${hint}">所需模型${item ? '' : ' · 未登记'}</span>`;
    } else if (step) {
      flag = '<span class="chain-flag is-strict" title="强依赖：它起不来就中止，不留半条链路">强依赖</span>';
    } else if (item.planned) {
      flag = '<span class="chain-flag is-mute" title="规划中，暂时没有可启动的进程">规划中</span>';
    } else if (item.model) {
      flag = '<span class="chain-flag is-mute" title="不代为加载：网关收到请求时按显存预算拉起">网关按需</span>';
    } else {
      flag = '<span class="chain-flag is-mute" title="只登记了依赖关系，不代为启动">仅依赖</span>';
    }
    return `<li class="chain-row" data-depth="${dep.depth}">
        <i class="chain-depth" title="第 ${dep.depth} 层">${dep.depth}</i>
        ${chip}
        ${flag}
      </li>`;
  }).join('');
  const deepest = deps.reduce((max, dep) => Math.max(max, dep.depth), 1);
  const wakeCount = (service.startChain || []).length;
  const needCount = deps.filter((dep) => dep.need).length;
  const sum = (wakeCount ? `一键启动会先拉起 ${wakeCount} 个` : '没有可代拉的依赖')
    + (needCount ? ` · 穿透声明 ${needCount} 个` : '');
  return `
    <div class="chain-head">
      <span class="rel-label">依赖穿透（我依赖谁 · ${deps.length} 个 / ${deepest} 层）</span>
      <span class="chain-sum">${sum}</span>
    </div>
    <ul class="chain-list">${rows}</ul>`;
}

/**
 * MCP 接入块：卡片的 🔧 角标只给"有 MCP"这一条事实，**凭什么这么说**在这里交代——
 * 传输方式、启动它就是的那条命令、可调用的工具清单、以及前置条件。
 * 数据全部来自 `data/services/<id>.json` 的 `mcp`（归一化在 src/services/mcp.js），前端不拼文案。
 */
function mcpBlockHtml(mcp) {
  if (!mcp) return '';
  const tools = (mcp.tools || [])
    .map((tool) => `<code class="mcp-tool">${esc(tool)}</code>`)
    .join('');
  const cells = [
    {
      wide: false,
      label: mcp.transport === 'stdio' ? '拉起命令' : '服务地址',
      value: `<code>${esc(mcp.endpoint || '—')}</code>`,
    },
    { wide: true, label: `工具（${(mcp.tools || []).length} 个）`, value: tools || '未登记工具清单' },
  ];
  if (mcp.hint) cells.push({ wide: true, label: '怎么用', value: esc(mcp.hint) });
  if (mcp.note) cells.push({ wide: true, label: '前置条件', value: esc(mcp.note) });
  return `
    <section class="detail-mcp">
      <div class="mcp-head">
        <span class="rel-label">🔧 具备 MCP · 可被自然语言直接调用</span>
        <span class="mcp-mode" title="MCP 传输方式">${esc(mcp.transport)}${mcp.server ? ` · ${esc(mcp.server)}` : ''}</span>
      </div>
      <dl class="mcp-grid">
        ${cells.map((cell) => `<div class="mcell${cell.wide ? ' mcell--wide' : ''}">
          <dt>${esc(cell.label)}</dt><dd>${cell.value}</dd>
        </div>`).join('')}
      </dl>
    </section>`;
}

/**
 * 计划任务块：这张卡片背后有没有"系统定时驱动"。
 *
 * 为什么要有这块：定时任务在服务之外（Windows 任务计划程序里），看板不管它的话，
 * "归档每天跑没跑、上次成没成功"就只能去翻任务计划程序。声明了但没注册也要显示
 * ——那正是最该被看见的状态，藏起来等于假装它不存在。
 * 数据来自 data/services/<id>.json 的 tasks + src/collect/tasks.js 的实时快照（30s 缓存）。
 */
function fmtWhen(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function tasksBlockHtml(tasks) {
  if (!tasks || !tasks.length) return '';
  const items = tasks.map((task) => {
    const title = task.label
      ? `<span class="task-label">${esc(task.label)}</span><code class="task-id">${esc(task.name)}</code>`
      : `<code class="task-id">${esc(task.name)}</code>`;
    const meta = [];
    if (task.schedule) meta.push(`<span>${esc(task.schedule)}</span>`);
    if (task.exists === true) {
      meta.push(`<span>上次 ${fmtWhen(task.lastRun)} · ${esc(task.lastResultText || '—')}</span>`);
      meta.push(`<span>下次 ${fmtWhen(task.nextRun)}</span>`);
    } else if (task.exists === false) {
      meta.push('<span>本机没有这个任务</span>');
    } else {
      meta.push('<span>正在查询计划任务状态</span>');
    }
    const tone = task.tone || 'unknown';
    return `<div class="task-item tone-${esc(tone)}">
      <div class="task-row">
        <span class="task-title">${title}</span>
        <span class="task-state tone-${esc(tone)}">${esc(task.stateText)}</span>
      </div>
      <div class="task-meta">${meta.join('')}</div>
    </div>`;
  }).join('');

  return `
    <section class="detail-tasks">
      <div class="tasks-head">
        <span class="rel-label">⏱ 计划任务 · 系统定时驱动</span>
        <span class="tasks-count">${tasks.length} 个</span>
      </div>
      <div class="task-list">${items}</div>
      <p class="task-hint">状态来自本机计划任务，30 秒刷新一次；注册与卸载见工程里的 scripts/register-schedule.ps1。</p>
    </section>`;
}

/** 前两项 = 简略信息；序号由用户拖出来的顺序决定 */
function cellHtml(item, index) {
  const brief = index < 2;
  return `<div class="dcell${brief ? ' is-brief' : ''}" data-field="${esc(item.key)}" title="${brief ? '简略信息：长按 0.5 秒拖动可调整顺序' : '长按 0.5 秒拖动可换到简略信息里'}">
    <dt>${esc(item.label)}</dt><dd>${esc(item.value)}</dd>
  </div>`;
}

/**
 * 被「显示规划图」藏起来的调用者：它们不在 byId 里（byId 只装当前可见的服务），
 * 但 `graph.nodes[].upstreams` 是照全量清单算的——只画可见的那些，
 * 就会出现「复用 4」和「上游：无（入口）」同时挂在一张卡上，看着像依赖根本没登记。
 * 这里把它们单独摘出来，用一行淡色文字说明"还有谁在调我、只是被藏起来了"。
 */
function plannedUpstreams(ids) {
  const all = (rawState && rawState.services) || [];
  return ids
    .map((pid) => all.find((service) => service.id === pid))
    .filter((item) => Boolean(item) && item.planned);
}

function renderDetail(id) {
  const service = byId[id];
  const body = $('[data-role="detailBody"]');
  if (!service || !body) return;
  // 按住等拖动 / 正在拖动：别让轮询重绘把 DOM 换掉（换掉后拖动就落在旧节点上）
  if (fieldDrag || fieldHold) return;
  // 正在选中文字：innerHTML 替换会打断选区，让浏览器把选区重定位到面板开头。
  // 记下欠一次刷新，等选区走了再补——绝不在划词期间改动 DOM 或选区。
  if (selectionWithin(body)) {
    detailRedrawPending = true;
    return;
  }
  const node = nodeById[id] || { children: [], parent: null, parents: [] };
  // 上游可能不止一个：WSL 被三个 vLLM 模型同时依赖，只显示首次展开的那个等于登记不全。
  // 树里没有这个节点（极少见：不在任何分支上）时退回 graph 的全量上游——「复用 N」
  // 这个角标本来就是按 graph 算的，两处口径必须同源，否则又会自相矛盾。
  const graphNode = ((state && state.graph && state.graph.nodes) || [])
    .find((item) => item.id === id);
  const treeUpstreams = upstreamIds(node);
  const upstreamAll = treeUpstreams.length ? treeUpstreams : ((graphNode && graphNode.upstreams) || []);
  const parents = upstreamAll.map((pid) => byId[pid]).filter(Boolean);
  const plannedUp = plannedUpstreams(upstreamAll.filter((pid) => !byId[pid]));
  // 业务关联（related）：双向、不进拓扑，所以既不是上游也不是下游。
  // 单独一列摆出来，别混进上面两处——混进去就等于在说"它们在依赖我"，
  // 而这条关系恰恰是 dependsOn 画不出来（会成环）的那一类
  const related = (service.related || []).map((pid) => byId[pid]).filter(Boolean);
  const cells = orderedCells(service);
  // 复用度与中台判据都算出来：谁被多少服务依赖是图上的事实，不靠名字里带"中心"两个字
  const reuse = reuseOf(id);
  const center = isBizCenter(service, reuse);

  // 左侧：所有服务通用的运维操作；右侧：该服务专有的动作（预热、加载模型）
  const common = [];
  // 重启请求还在路上：启停类按钮一律锁住（同一时刻只该有一条命令在跑）
  const restarting = isRestarting(id);
  const busyAttr = restarting ? ' disabled title="正在重启，等它返回再操作"' : '';
  // 服务自己声明的页面（_meta 的 webPath → 归一化时的 webUrl）：开口放在最前面，
  // 它是"看这个服务"最直接的动作，和启停不是一类事。
  // 未在线时不给这个入口——点进去只有一条连接被拒，和卡片上的口径保持一致
  if (service.webUrl && service.online) {
    common.push(`<a class="btn" href="${esc(service.webUrl)}" target="_blank" rel="noopener" title="在浏览器打开 ${esc(service.webUrl)}">打开页面 ↗</a>`);
  }
  if (service.control.canStart && !service.online) {
    // 一键启动：按钮上直接写"会先拉起几个依赖"，省得为了点一下去翻依赖清单
    const wakeCount = (service.startChain || []).length;
    const startLabel = wakeCount ? `一键启动（含 ${wakeCount} 个依赖）` : '启动';
    const startTitle = wakeCount
      ? `按依赖优先启动：${(service.startChain || []).map((step) => step.name).join('、')}`
      : '启动该服务';
    common.push(`<button class="btn" data-action="start" data-id="${esc(id)}" data-name="${esc(service.name)}" title="${esc(startTitle)}"${busyAttr}>${esc(startLabel)}</button>`);
  }
  if (service.control.canStop && service.online) {
    common.push(`<button class="btn ghost" data-action="stop" data-id="${esc(id)}" data-name="${esc(service.name)}" data-note="${esc(service.control.stopNote)}"${busyAttr}>${service.model ? '卸载' : '停止'}</button>`);
  }
  // 重启进行中：按钮留在原位、显示转圈，别跟着 online 一起消失——
  // 消失了会让人以为"没点上"，于是反复点，后端就叠出第二条 stop→start。
  if (restarting) {
    common.push('<button class="btn ghost is-busy" disabled title="正在重启，等它返回再操作">'
      + '<span class="spinner" aria-hidden="true"></span>重启中…</button>');
  } else if (service.control.canRestart && service.online) {
    const label = service.kind === 'env' ? '重启运行环境' : '重启';
    common.push(`<button class="btn ghost" data-action="restart" data-id="${esc(id)}" data-name="${esc(service.name)}" data-kind="${esc(service.kind)}">${label}</button>`);
  }
  if (service.editable && service.editable.length) {
    common.push(`<button class="btn ghost" data-action="config" data-id="${esc(id)}">端口</button>`);
  }
  // 守护开关放在详情里，不占简略卡片的宽度；卡片只留淡蓝光晕表示"已守护"
  if (service.guardable) {
    const guarded = Boolean(service.guarded);
    const guardTitle = guarded
      ? '已开启守护：服务掉线时自动用看板的启动脚本拉起，点击关闭'
      : '未开启守护：开启后服务掉线时自动拉起';
    common.push(`<button class="btn ghost guard-btn${guarded ? ' is-on' : ''}" data-action="guard" data-id="${esc(id)}"`
      + ` data-name="${esc(service.name)}" aria-pressed="${guarded ? 'true' : 'false'}" title="${esc(guardTitle)}">`
      + `${guarded ? '守护中 · 点击关闭' : '开启守护'}</button>`);
  }
  // 「打包为应用」：把这张卡 + 依赖闭包打成可迁移安装包（判定在后端，见 src/packaging/plan.js）
  // 阉割版面板里不出这个入口：目标机器没有平台配置，也不该把包再套一层
  if (packageable(service)) {
    common.push(`<button class="btn ghost" data-action="package" data-id="${esc(id)}" data-name="${esc(service.name)}"
      title="生成可迁移的安装包：依赖闭包 + 阉割版运维面板 + 一键安装脚本（自动分配目标机器端口）">打包为应用</button>`);
  }

  const own = [];
  // 模型网关只留一个加载入口：多选面板已覆盖 paddleocr（gateway-worker）与各 LLM，
  // 还能预演预算/互斥；再叠一个 /warmup 单模型预热就变成两个「加载模型」了。
  if (service.warmup && service.kind !== 'gateway') {
    own.push(`<button class="btn" data-action="warmup" data-id="${esc(id)}" data-label="${esc(service.warmup.label)}">${esc(service.warmup.label)}</button>`);
  }
  if (service.kind === 'gateway') {
    // 右侧小三角 = 下拉触发器，和弹出的多选面板在视觉上是一体
    const pickerOpen = !($('#modelPicker') || {}).hidden;
    own.push(`<button class="btn btn-picker" data-action="models" data-id="${esc(id)}" aria-haspopup="true" aria-expanded="${pickerOpen}">加载模型<span class="caret" aria-hidden="true"></span></button>`);
  }

  const metrics = (service.metrics || [])
    .map((m) => `<div class="metric"><dt>${esc(m.label)}</dt><dd>${esc(m.value)}</dd></div>`)
    .join('');

  body.innerHTML = `
    <header class="detail-head">
      <span class="dot status-${esc(service.status)}"></span>
      <div class="detail-title">
        <h3>${esc(service.name)}</h3>
        <span class="status-text">${esc(service.statusText)}</span>
      </div>
      ${nodeTag(service) ? `<span class="tag tag-layer">${esc(nodeTag(service))}</span>` : ''}
      ${center
        ? `<span class="tag tag-center" title="业务中台：被 ${reuse.count} 个服务依赖 · ${esc(reuse.upstreams.join('、'))}">业务中台 · 复用 ${reuse.count}</span>`
        : (reuse.count >= 2
          ? `<span class="tag tag-reuse" title="${esc(reuse.upstreams.join('、'))}">复用 ${reuse.count}</span>`
          : '')}
      ${service.planned ? '<span class="tag tag-planned">规划中</span>' : ''}
      ${service.mcp
        ? `<span class="tag tag-mcp" title="${esc(service.mcp.title || service.mcp.brief)}">🔧 具备 MCP</span>`
        : ''}
      ${(service.logs || []).length
        ? `<a class="btn ghost" href="/logs/${esc(id)}" title="查看 ${esc(service.name)} 的日志">日志</a>`
        : ''}
    </header>

    <dl class="detail-grid">${cells.map(cellHtml).join('')}</dl>
    <p class="detail-hint">长按信息块 0.5 秒可拖动排序 · 前两项就是这张卡片上的简略信息</p>

    ${mcpBlockHtml(service.mcp)}
    ${tasksBlockHtml(service.tasks)}

    <div class="detail-rel">
      <div class="rel-col">
        <span class="rel-label">上游（谁会调我）</span>
        ${parents.length
          ? parents.map((item) => `<button class="chip status-${esc(item.status)}" data-service="${esc(item.id)}" title="${esc(item.name)}">${esc(item.name)}</button>`).join('')
          : (plannedUp.length
            ? '<span class="rel-none">— 没有在跑的调用方</span>'
            : '<span class="rel-none">— 无（入口）</span>')}
        ${plannedUp.length
          ? `<span class="rel-planned" title="这些调用方只是登记在册 / 还没落地的前端，勾选顶部「显示规划图」可见">`
            + `另有 ${plannedUp.length} 个规划中的调用方：${plannedUp.map((item) => esc(item.name)).join('、')}</span>`
          : ''}
      </div>
      ${related.length
        ? `<div class="rel-col">
        <span class="rel-label">关联（业务协作）</span>
        ${related.map((item) => `<button class="chip status-${esc(item.status)}" data-service="${esc(item.id)}" title="业务上配套使用：${esc(item.name)}（related 只做展示：不画线、不计复用度、不代为启停）">${esc(item.name)}</button>`).join('')}
      </div>`
        : ''}
    </div>
    <section class="dep-chain" data-role="depChain">${depChainHtml(service)}</section>

    ${metrics ? `<dl class="detail-metrics">${metrics}</dl>` : ''}
    ${service.desc ? `<p class="detail-desc">${esc(service.desc)}</p>` : ''}
    ${service.error ? `<p class="detail-error">${esc(service.error)}</p>` : ''}
    ${(common.length || own.length) ? `
      <div class="detail-actions">
        <div class="actions-main">${common.join('')}</div>
        <div class="actions-own">${own.join('')}</div>
      </div>` : ''}
  `;

  // 定时轮询会整块重绘，按钮节点会被换掉：面板开着时把锚点重新指向新按钮，
  // 否则三角折向状态丢失、再点一次也关不掉面板。
  const pickerEl = $('#modelPicker');
  if (pickerEl && !pickerEl.hidden) {
    const trigger = body.querySelector('[data-action="models"]');
    if (trigger) {
      pickerAnchor = trigger;
      trigger.setAttribute('aria-expanded', 'true');
    }
  }
  detailRedrawPending = false;
}

// 选区离开详情（复制完、点别处、清空选区）后，补上划词期间欠的那次刷新。
// 只在选区确实不在面板里时才动 DOM，不主动 clear/addRange，全程不碰鼠标选区。
document.addEventListener('selectionchange', () => {
  if (!detailRedrawPending || !detailId) return;
  const body = $('[data-role="detailBody"]');
  if (!selectionWithin(body)) {
    detailRedrawPending = false;
    renderDetail(detailId);
  }
});
