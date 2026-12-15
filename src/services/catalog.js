'use strict';

/**
 * 配置目录（catalog）：把 `data/` 读成"归一化后的服务清单"。
 *
 * 职责边界（别再混在一个文件里）：
 *  - `data/services/*.json`  **静态服务卡，一个服务一个文件**：谁存在、依赖谁、怎么启动、端口从哪来、
 *                            日志在哪、叫什么名字 —— 加服务 = 加文件；**不放模型卡**
 *  - `data/run/registered-cards.json` 运行期登记卡：别的服务经 `/api/registry/cards*` 登记，
 *                            带 owner / layer / TTL，不入库、不进 /registry 表单（见 livecards.js）
 *  - `data/services/_meta.json` 清单本身的元信息（title / layerLabels / 探活超时），不是服务
 *  - `data/dictionary.json`  状态语义与类型词表 —— 纯数据，前后端共用
 *  - 本模块                  加载两路卡片 + 补默认值 + 校验 —— 代码，改这里要过测试
 *
 * 两条硬约束（以前是散在文档里的口头约定，现在是代码保证的）：
 *  1. **文件名 = 服务 id**，名字只在它自己的文件里登记一次；别的服务要展示它的日志，
 *     写 `{ "service": "<id>" }` 去引用，不再抄一份标签（抄了就会两边不一致）。
 *  2. 日志源只能挂在服务上，所以"日志里出现的服务"必然在健康图里有卡片。
 *
 * 校验刻意不阻断页面：问题收进 `issues`，由 server 并进 warnings 展示。
 * 拼错字段名、依赖指向不存在的 id 这类错误以前是静默失效的，现在必须能被看见。
 */
const fs = require('node:fs');
const path = require('node:path');
const envfile = require('./envfile');
const paths = require('./paths');
const graph = require('./graph');
// MCP 能力登记（`mcp` 字段）：归一化成卡片角标与详情抽屉要的那一份口径
const mcpMeta = require('./mcp');
// 层名/层序的唯一真源在 labels.layerLabelsOf（_meta.json 的 layerLabels），
// 校验时要拿它和 service.layer / dictionary.kinds[].layer 对账；
// webUrlOf 同理：归一化时把「打开页面」的地址算好，卡片/详情/注册页共用一份口径
//
// 拆分后的三块 Model（本文件只做编排与对外门面）：
//   读盘            → ./model/repo.js      （路径真源 / readJson / readServiceFiles）
//   字段契约与归一化 → ./model/contract.js  （FIELDS / normalize* / capabilities*）
//   校验            → ./model/validate.js  （validate / checkLayers / expandLogRefs）
const repo = require('./model/repo');
const contract = require('./model/contract');
const validateModel = require('./model/validate');
const { layerLabelsOf } = require('./labels');
const livecards = require('./livecards');

const { SERVICES_META, DICTIONARY_PATH, readJson, readServiceFiles } = repo;
const {
  FIELDS, EMPTY_DICTIONARY, resolvePort, capabilitiesOf,
  validateControl, inferEcosystem, normalizeDependencyFiles, normalizeDependsOn,
  normalizeRelated, expandRelated, normalizeService,
} = contract;
const { validate, expandLogRefs, checkLayers } = validateModel;

function liveRawOf(entry) {
  const deps = Array.isArray(entry.dependsOn) ? entry.dependsOn : [];
  const raw = {
    ...entry,
    dynamic: true,
    owner: entry.owner,
    dependsOn: [entry.owner, ...deps.filter((id) => id !== entry.owner)],
  };
  if (Number.isInteger(raw.port)) raw.port = { value: raw.port };
  delete raw.expiresAt;
  return raw;
}

function load() {
  const issues = [];
  const config = readJson(SERVICES_META, issues, 'data/services/_meta.json') || {};
  const dictionary = readJson(DICTIONARY_PATH, issues, 'data/dictionary.json') || EMPTY_DICTIONARY;
  const merged = {
    statuses: dictionary.statuses || {},
    kinds: dictionary.kinds || {},
    tones: dictionary.tones || {},
    // 探活方式词表：kinds[].probes 指向这里的 key，注册页的探活下拉与校验都读它
    probes: dictionary.probes || {},
    version: dictionary.version || 0,
  };

  // 静态卡 + 运行期登记卡：两路都走同一份 normalizeService / validate，
  // 于是依赖树、探活、详情、日志分类不必为"动态卡"再写一套分支。
  const rawServices = [
    ...readServiceFiles(issues),
    ...livecards.list().map(liveRawOf),
  ];
  const list = rawServices
    .map((raw) => normalizeService(raw, merged, issues))
    .filter(Boolean);
  expandLogRefs(list, new Map(list.map((service) => [service.id, service])), issues);
  // 关联双向补全要在 validate 之前：悬空 id 由 validate 统一报，这里只补对端
  expandRelated(list);

  // 合法层标签 = layerLabels ∪ 词表里 kind 声明的层
  // （后者只用来"容忍旧值"、避免删层后每个服务都刷一条 unknown-layer，不是层列表的一部分）
  const knownLayers = new Set([
    ...(Array.isArray(config.layerLabels) ? config.layerLabels : []),
    ...Object.values(merged.kinds).map((meta) => meta && meta.layer).filter(Boolean),
  ]);
  checkLayers(config, merged, issues);
  validate(list, issues, knownLayers, config.logNav || {}, layerLabelsOf(config, merged), merged);

  return { config, dictionary: merged, list, issues };
}

/** 供调用方直接拿：{ config, dictionary, list, issues } */

/** 供调用方直接拿：{ config, dictionary, list, issues } */
function services() {
  return load();
}

function find(id) {
  return services().list.find((service) => service.id === id) || null;
}

module.exports = {
  // 路径真源（打包 / 脚本 / 测试都直接读它）
  DATA_DIR: repo.DATA_DIR,
  SERVICES_DIR: repo.SERVICES_DIR,
  SERVICES_META: repo.SERVICES_META,
  DICTIONARY_PATH: repo.DICTIONARY_PATH,
  FIELDS,
  load,
  services,
  find,
  readServiceFiles,
  expandLogRefs,
  resolvePort,
  capabilitiesOf,
  // 导出给 scripts / 测试单点验证用（正常链路走 load() 就够）
  validateControl,
  inferEcosystem,
  normalizeDependencyFiles,
  normalizeDependsOn,
  normalizeRelated,
  expandRelated,
};
