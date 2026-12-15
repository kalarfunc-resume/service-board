'use strict';

/* ===== 服务卡校验（Model 的"规则"层） =====
 * 归一化之后跑：字段是否自洽、依赖是否悬空、日志引用是否可解析、层是否过期。
 * 只往 issues 里追加，**从不抛异常**——配置问题要能被看见，但不该让看板起不来。
 */
const path = require('node:path');
const graph = require('../graph');

/** 跨服务的校验：id 唯一、依赖必须存在、层标签有效、探活与类型对得上、不能成环。 */
function validate(list, issues, knownLayers = new Set(), logNav = {}, layerLabels = [], dictionary = {}) {
  // 层名可能有多个服务一起"过期"（改了 _meta.json 的 layerLabels 名字之后）。
  // 逐条报会把 warnings 刷屏，所以汇总成一条：层名、涉及的服务一起列出来。
  // 注意：层的实际归属由**依赖树深度**决定，图上的层名永远取自 layerLabels，
  // 这个字段只影响"按类型默认层"与详情里的默认关注点，写旧了不会让图多出一层。
  const strayLayers = new Map();
  for (const service of list) {
    if (service.logsNav && !logNav[service.logsNav]) {
      issues.push({
        level: 'warn',
        code: 'unknown-logs-nav',
        service: service.id,
        text: `服务「${service.id}」的 logsNav=${service.logsNav} 没在 _meta.json 的 logNav 里定义`
          + `（已定义：${Object.keys(logNav).join(' / ') || '无'}）。该字段只做兼容保留，`
          + `日志页的一级分类已改成按架构健康图的层走`,
      });
    }
    if (service.layer && knownLayers.size && !knownLayers.has(service.layer)) {
      if (!strayLayers.has(service.layer)) strayLayers.set(service.layer, []);
      strayLayers.get(service.layer).push(service.id);
    }
  }
  if (strayLayers.size) {
    const detail = [...strayLayers.entries()]
      .map(([layer, ids]) => `${layer}（${ids.join('、')}）`)
      .join('；');
    const order = layerLabels.length ? layerLabels.join(' → ') : '（未配置）';
    issues.push({
      level: 'warn',
      code: 'unknown-layer',
      service: null,
      text: `这些服务的 layer 既不在 layerLabels 也不在 dictionary.kinds 里：${detail}。`
        + `层名与层序只认 _meta.json 的 layerLabels（${order}）：`
        + '声明层找不到的服务会退回按依赖深度落层，把这个字段改成某一层即可归层',
    });
  }

  const ids = new Set();
  const kindById = new Map(list.map((service) => [service.id, service.kind || '']));
  for (const service of list) {
    if (ids.has(service.id)) {
      issues.push({
        level: 'error',
        code: 'duplicate-id',
        service: service.id,
        text: `服务 id「${service.id}」重复，后一个会被依赖解析覆盖`,
      });
    }
    ids.add(service.id);
  }

  for (const service of list) {
    for (const [field, label] of [['dependsOn', '下游'], ['requires', '强依赖']]) {
      for (const depId of service[field] || []) {
        if (depId === service.id) {
          issues.push({
            level: 'warn',
            code: 'self-dependency',
            service: service.id,
            text: `服务「${service.id}」的 ${field} 里写了自己`,
          });
        } else if (!ids.has(depId)) {
          issues.push({
            level: 'warn',
            code: 'dangling-dependency',
            service: service.id,
            text: `服务「${service.id}」的${label} ${depId} 不存在，这条边会被忽略`,
          });
        } else if (kindById.get(depId) === 'node') {
          // 运行环境卡（Node 服务器）只被各服务**复用**来承载进程，不是业务依赖：
          // 写进 dependsOn 会在分层图上画出一堆没有业务语义的蓝线（2026-11 清理过一轮）
          issues.push({
            level: 'warn',
            code: 'runtime-as-dependency',
            service: service.id,
            text: `服务「${service.id}」的${label} ${depId} 是运行环境卡（Node 服务器）：各服务只是复用它承载进程，`
              + `不是业务依赖；要表达"跑在哪个运行时"用卡片自己的 probeType / kind，别把它写进 ${field}`,
          });
        }
      }
    }
    // 关联服务（related）只展示、不进拓扑：指向不存在的 id 不影响采集，但必须能看见，
    // 否则详情面板会静默少一个 chip——"登记了却没出现"正是最难查的那种
    for (const relId of service.related || []) {
      if (!ids.has(relId)) {
        issues.push({
          level: 'warn',
          code: 'dangling-related',
          service: service.id,
          text: `服务「${service.id}」的关联服务 ${relId} 不存在，这条关联不会显示（related 只做展示，不影响图上连线）`,
        });
      }
    }
    // 探活方式先算出来：要不要端口、类型允不允许，后面都看它
    const probeType = service.probeType || 'http';
    // 自采样型探活（wsl / node / adb）不需要端口：判据放在 dictionary.probes[x].port，
    // 别在这里写死探活方式的名字——新加一种自采样不用再改这个 if
    const probeMeta = (dictionary.probes || {})[probeType] || {};
    // 网关托管 / 接口登记的模型卡（model:true）平台侧不探活：/admin/models 已经给出运行态，
    // 这里再要求端口只会生出假告警（"端口未配置"），和 observe/state.js 的 probed 过滤保持一致。
    const gatewayModel = Boolean(service.model);
    // 研发资产可由平台自身静态托管：webPath 是完整 URL、没有独立端口，不该报 missing-port。
    const hostedAsset = Boolean(service.asset) && Boolean(service.webUrl) && !service.port;
    if (!service.planned && !gatewayModel && !hostedAsset && probeMeta.port !== false && !service.port) {
      issues.push({
        level: 'warn',
        code: 'missing-port',
        service: service.id,
        text: `服务「${service.id}」没有任何端口来源，探活会一直报"端口未配置"`,
      });
    }
    // 探活方式必须属于这个类型（dictionary.json 的 kinds[].probes）：
    // 手改 json 也能绕过注册表单，所以加载时再对一次账，别让"大模型 + MySQL 握手"这种组合静默生效
    const kindProbes = (dictionary.kinds && dictionary.kinds[service.kind]
      && dictionary.kinds[service.kind].probes) || [];
    if (kindProbes.length && !kindProbes.includes(probeType)) {
      issues.push({
        level: 'warn',
        code: 'probe-kind-mismatch',
        service: service.id,
        text: `服务「${service.id}」类型是 ${service.kind}，却配了 ${probeType} 探活`
          + `（该类型可选：${kindProbes.join(' / ')}），探活结果不可信，去 /registry 改掉`,
      });
    }
  }

  // needs 是"声明"而不是"边"：只校验声明本身合不合理，不要求目标卡此刻存在。
  // 网关类服务 = kind=gateway（词表里的能力网关），或当下有运行期登记卡挂在它名下（owner）。
  const byId = new Map(list.map((service) => [service.id, service]));
  const gatewayIds = new Set(list.filter((service) => (
    service.kind === 'gateway'
    || list.some((card) => card.dynamic && card.owner === service.id)
  )).map((service) => service.id));
  const topo = graph.topology(list);
  for (const service of list) {
    const needs = service.needs || [];
    if (!needs.length) continue;
    if (service.dynamic) {
      issues.push({
        level: 'warn',
        code: 'needs-on-live-card',
        service: service.id,
        text: `运行期登记卡「${service.id}」不该写 needs：穿透声明只属于 data/services/ 里的静态服务卡`,
      });
      continue;
    }
    const reachesGateway = graph.downstreamClosure(topo, service.id)
      .some((dep) => gatewayIds.has(dep.id));
    if (!reachesGateway) {
      issues.push({
        level: 'warn',
        code: 'needs-no-gateway',
        service: service.id,
        text: `服务「${service.id}」声明了 needs，但依赖穿透不到任何网关类服务；`
          + '先在 dependsOn / requires 里声明网关，needs 才会挂到网关下一层',
      });
    }
    for (const needId of needs) {
      if (needId === service.id) {
        issues.push({
          level: 'warn',
          code: 'needs-self',
          service: service.id,
          text: `服务「${service.id}」的 needs 里写了自己`,
        });
        continue;
      }
      const target = byId.get(needId);
      if (target && !target.dynamic) {
        issues.push({
          level: 'warn',
          code: 'needs-static-service',
          service: service.id,
          text: `服务「${service.id}」的 needs 里的「${needId}」是静态服务卡；`
            + '静态服务请用 dependsOn / requires 声明，needs 专供网关运行期登记的模型卡',
        });
      }
    }
  }

  for (const cycle of graph.findCycles(list)) {
    issues.push({
      level: 'error',
      code: 'dependency-cycle',
      service: cycle[0],
      text: `必选依赖成环（启动死锁）：${cycle.join(' → ')}——requires 互相指认，谁都起不来`,
    });
  }
}

/**
 * 读一个服务一个文件：`data/services/<id>.json`（`_` 开头的是元信息，不是服务）。
 * 文件名就是登记口——id 写错或忘了改文件名会当场报出来，不再靠记忆对齐两处。
 */

/**
 * 日志源支持两种写法：
 *   { "label": "应用日志", "path": "E:\\…\\app.log" }   —— 自己的日志，自己登记
 *   { "service": "qwen3-8b-awq" }                        —— 引用别的服务的日志（名字和路径都从那边取）
 * 展开后统一成 { label, path, owner }：owner 是这条日志的归属服务，
 * 聚合视图据此把"引用"让位给"主人"，标签就不会显示成「模型网关·xxx」。
 */
function expandLogRefs(list, byId, issues) {
  for (const service of list) {
    const out = [];
    for (const item of service.logs || []) {
      if (!item || typeof item !== 'object') continue;
      if (item.service) {
        const target = byId.get(String(item.service));
        if (!target) {
          issues.push({
            level: 'warn',
            code: 'log-ref-missing',
            service: service.id,
            text: `服务「${service.id}」的日志源引用了不存在的服务「${item.service}」，已忽略`,
          });
          continue;
        }
        const first = (target.logs || []).find((source) => source && source.path);
        if (!first) {
          issues.push({
            level: 'warn',
            code: 'log-ref-empty',
            service: service.id,
            text: `服务「${service.id}」引用了「${target.id}」的日志，但那个服务没有登记任何日志源`,
          });
          continue;
        }
        out.push({ label: item.label || target.name, path: first.path, owner: target.id });
        continue;
      }
      const file = typeof item.path === 'string' ? item.path.trim() : '';
      if (!file) continue;
      out.push({ label: item.label || '', path: file, owner: service.id });
    }
    service.logs = out;
  }
}

/**
 * 层配置体检：`_meta.json` 的 `layerLabels` 是层名与层序的**唯一真源**
 * （`labels.layerLabelsOf` 不再把 dictionary 里声明的层追加进去）。
 * 这里的目的是"改 json 改错了要看得见"，而不是阻断页面：
 *  - 没配 / 不是数组 / 有空项 → 层名会退化成按 kind 声明的层兜底，报一条；
 *  - 有重复项 → 去重后层数少一行，报一条；
 *  - kind 声明的层不在 layerLabels 里 → 只是"默认归属过期"，汇总成一条，不刷屏。
 */

/**
 * 层配置体检：`_meta.json` 的 `layerLabels` 是层名与层序的**唯一真源**
 * （`labels.layerLabelsOf` 不再把 dictionary 里声明的层追加进去）。
 * 这里的目的是"改 json 改错了要看得见"，而不是阻断页面：
 *  - 没配 / 不是数组 / 有空项 → 层名会退化成按 kind 声明的层兜底，报一条；
 *  - 有重复项 → 去重后层数少一行，报一条；
 *  - kind 声明的层不在 layerLabels 里 → 只是"默认归属过期"，汇总成一条，不刷屏。
 */
function checkLayers(config, dictionary, issues) {
  const raw = config.layerLabels;
  const explicit = Array.isArray(raw)
    ? raw.map((label) => (typeof label === 'string' ? label.trim() : '')).filter(Boolean)
    : [];
  if (!explicit.length) {
    issues.push({
      level: 'warn',
      code: 'layer-labels-missing',
      service: null,
      text: 'data/services/_meta.json 没配 layerLabels（层名与层序的唯一真源）：'
        + '现在按 dictionary.kinds 里声明的层兜底，请显式写成数组，'
        + '如 ["接入层","服务层","资源层","运行环境层"]',
    });
    return;
  }
  if (raw.length !== explicit.length) {
    issues.push({
      level: 'warn',
      code: 'layer-labels-entry',
      service: null,
      text: `_meta.json 的 layerLabels 里有 ${raw.length - explicit.length} 项是空值或非字符串（已忽略）：${JSON.stringify(raw)}`,
    });
  }
  const unique = [...new Set(explicit)];
  if (unique.length !== explicit.length) {
    issues.push({
      level: 'warn',
      code: 'layer-labels-duplicate',
      service: null,
      text: `_meta.json 的 layerLabels 有重复项，去重后只剩 ${unique.length} 层：${unique.join(' / ')}`,
    });
  }
  const stray = [];
  for (const [kind, meta] of Object.entries(dictionary.kinds || {})) {
    const declared = meta && (meta.defaultLayer || meta.layer);
    const layer = typeof declared === 'string' ? declared.trim() : '';
    if (layer && !unique.includes(layer)) stray.push(`kind「${kind}」→「${layer}」`);
  }
  if (stray.length) {
    issues.push({
      level: 'warn',
      code: 'kind-layer-stale',
      service: null,
      text: `${stray.join('、')} 不在 layerLabels 里（层改名/删层后留下的旧值）：`
        + '没写 layer 的服务会退回按依赖深度落层；建议同步 data/dictionary.json 的 kinds[*].layer',
    });
  }
}

/**
 * 把运行期登记卡变成 normalizeService 认识的 raw：
 *  - 端口整数换成 `{ value }`，沿用静态卡的端口写法；
 *  - `dependsOn` 前置 owner：拓扑把登记卡挂到登记者名下，喇叭线的 parentId 就是它。
 *    注意这条边是**归属**不是运行依赖——z-image 独立运行、不需要网关就能跑，反而是网关的
 *    image 能力需要它在线。拓扑分层与架构图喇叭口用这条边表达"挂在谁名下"；
 *    依赖穿透与一键启动链（graph.downstreamClosure）会跳过它，不然详情里会读出
 *    "z-image 依赖模型网关"这种反了方向的句子，一键启动也会先去拉一个它根本不需要的网关。
 *  - 剥掉 `expiresAt`（TTL 是登记机制的内部元数据，不进服务定义）。
 */

module.exports = { validate, expandLogRefs, checkLayers };
