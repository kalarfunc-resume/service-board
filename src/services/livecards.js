'use strict';

/**
 * 运行期登记的服务卡片（live cards）。
 *
 * 职责边界（这次收敛的核心）：
 *  - `data/services/<id>.json`：静态服务卡，文件即事实。只放平台自己纳管的工程 / 环境 / 网关卡，
 *    **不放任何模型卡**；`/registry` 页与 `servicedefs` 只认这里。
 *  - `data/run/registered-cards.json`：别的服务通过 `/api/registry/cards*` 登记的运行期卡片，
 *    带 owner（登记者）、layer（落到哪一层）与 TTL（到期自动消失）。
 *    它在 `/data/run/` 下（已 gitignore），不入库、不进注册表单、不覆盖静态文件。
 *
 * 为什么要有 TTL：登记者可能 crash / 被 taskkill，来不及注销。看板按 expiresAt 过滤，
 * 心跳断了自己就消失，不会留下一排"其实早就不在跑"的幽灵卡片。
 *
 * 本模块只读 `data/services/` 的**文件名**与 `_meta.json` / `dictionary.json` 做校验，
 * 不 require catalog：`catalog.load()` 会反过来 require 本模块，循环依赖必须避开。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');
const localpath = require('../core/localpath');
const pathguard = require('./pathguard');

const DATA_DIR = path.join(ROOT, 'data');
const RUN_DIR = path.join(DATA_DIR, 'run');
const STORE_PATH = path.join(RUN_DIR, 'registered-cards.json');
const SERVICES_DIR = localpath.resolveDir('data/services');
const META_PATH = localpath.resolve('data/services/_meta.json');
const DICTIONARY_PATH = localpath.resolve('data/dictionary.json');

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const DEFAULT_TTL_SECONDS = 90;
const MIN_TTL_SECONDS = 15;
const MAX_TTL_SECONDS = 3600;

/** 动态登记卡允许的字段：多一个都当场报 400，避免"写了却不生效"的静默失效。 */
const CARD_FIELDS = new Set([
  'id', 'owner', 'layer', 'name', 'kind', 'host', 'port', 'healthPath', 'webPath',
  'model', 'gpu', 'modelId', 'dependsOn', 'desc', 'logs', 'startHint', 'subtitle',
  'metrics', 'control', 'ttlSeconds',
]);

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function staticIds() {
  try {
    return new Set(
      fs.readdirSync(SERVICES_DIR)
        .filter((name) => name.toLowerCase().endsWith('.json') && !name.startsWith('_'))
        .map((name) => name.replace(/\.json$/i, ''))
    );
  } catch {
    return new Set();
  }
}

function layerLabels() {
  const meta = readJson(META_PATH, {});
  return (Array.isArray(meta.layerLabels) ? meta.layerLabels : [])
    .map((label) => cleanText(label)).filter(Boolean);
}

function kindIds() {
  const dictionary = readJson(DICTIONARY_PATH, {});
  return Object.keys(dictionary.kinds || {});
}

function clampTtl(value) {
  const parsed = Number.parseInt(String(value == null ? DEFAULT_TTL_SECONDS : value), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_TTL_SECONDS;
  return Math.max(MIN_TTL_SECONDS, Math.min(MAX_TTL_SECONDS, parsed));
}

function readStore() {
  const raw = readJson(STORE_PATH, {});
  const cards = raw.cards && typeof raw.cards === 'object' && !Array.isArray(raw.cards) ? raw.cards : {};
  return cards;
}

/** 过滤掉过期卡；读路径不写盘（状态快照每 3s 一次，不能每轮都落文件）。 */
function activeCards(cards, now = Date.now()) {
  const out = {};
  for (const [id, entry] of Object.entries(cards)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const expiresAt = Number(entry.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= now) continue;
    out[id] = entry;
  }
  return out;
}

function writeStore(cards) {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const body = `${JSON.stringify({ version: 1, cards }, null, 2)}\n`;
  const temp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(temp, body, 'utf8');
  fs.renameSync(temp, STORE_PATH);
}

function publicCard(id, entry) {
  const { expiresAt, ...card } = entry;
  return { ...card, id: cleanText(card.id) || id, expiresAt };
}

/**
 * 校验并归一化一张登记卡。
 * ctx.owner / ctx.layer / ctx.ttl 由接口层统一给出（sync 时按 owner 批量给），
 * 卡片自己带的同名字段不生效，避免"整体登记到 A 层、某张卡偷偷写 B 层"。
 */
function validateCard(input, ctx = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['卡片必须是 JSON 对象'] };
  }
  const errors = [];
  for (const key of Object.keys(input)) {
    if (!CARD_FIELDS.has(key)) errors.push(`未知字段 ${key}`);
  }

  const known = staticIds();
  const id = cleanText(ctx.id || input.id);
  if (!ID_RE.test(id)) errors.push(`卡片 id「${id}」非法（同静态卡的 ID_RE）`);
  else if (known.has(id)) errors.push(`卡片 id「${id}」与静态服务重名，不能覆盖 data/services/${id}.json`);

  const owner = cleanText(ctx.owner || input.owner);
  if (!owner) errors.push('缺少 owner：登记者必须是 data/services/ 里已存在的静态服务 id');
  else if (!known.has(owner)) errors.push(`owner「${owner}」不是静态服务卡（喇叭线要连回它的卡片）`);

  const layer = cleanText(ctx.layer || input.layer);
  if (!layer) errors.push('缺少 layer：必须显式登记到 _meta.json 的某一层');
  else if (!layerLabels().includes(layer)) errors.push(`layer「${layer}」不在 layerLabels 里`);

  const name = cleanText(input.name);
  if (!name) errors.push('缺少 name');
  const kind = cleanText(input.kind);
  if (!kind) errors.push('缺少 kind');
  else if (!kindIds().includes(kind)) errors.push(`kind「${kind}」不在 dictionary.json 的 kinds 里`);

  if (input.port !== undefined
    && (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)) {
    errors.push('port 必须是 1~65535 的整数');
  }
  for (const [key, type] of Object.entries({
    host: 'string', healthPath: 'string', webPath: 'string', modelId: 'string',
    desc: 'string', startHint: 'string', subtitle: 'string',
  })) {
    if (input[key] !== undefined && typeof input[key] !== type) errors.push(`${key} 必须是 ${type}`);
  }
  if (input.host !== undefined) {
    const host = cleanText(input.host).toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      errors.push('运行期登记卡的 host 必须是本机回环地址（127.0.0.1 / localhost / ::1）');
    }
  }
  // 运行期卡只描述“此刻在跑什么”，不承担启停。允许它带 control 等于给
  // /api/registry/cards 开了一条绕过服务卡审核的脚本执行通道。
  if (input.control !== undefined) {
    errors.push('运行期登记卡不允许携带 control：启停脚本只能由静态服务卡声明');
  }
  for (const key of ['model', 'gpu']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') errors.push(`${key} 必须是 boolean`);
  }
  if (input.dependsOn !== undefined) {
    if (!Array.isArray(input.dependsOn)) errors.push('dependsOn 必须是字符串数组');
    else if (input.dependsOn.some((item) => typeof item !== 'string')) {
      errors.push('dependsOn 的元素必须是字符串');
    }
  }
  if (input.metrics !== undefined) {
    if (!Array.isArray(input.metrics)) errors.push('metrics 必须是数组');
    else if (input.metrics.some((item) => !item || typeof item !== 'object'
      || typeof item.label !== 'string' || typeof item.value !== 'string')) {
      errors.push('metrics 的元素必须是 { label: string, value: string }');
    }
  }
  if (input.logs !== undefined) {
    if (!Array.isArray(input.logs)) errors.push('logs 必须是数组');
    else if (input.logs.some((item) => !item || typeof item !== 'object'
      || typeof item.path !== 'string'
      || (item.label !== undefined && typeof item.label !== 'string'))) {
      errors.push('logs 的元素必须是 { label?: string, path: string }');
    } else {
      for (const item of input.logs) {
        const error = pathguard.checkPath(item.path, 'logs[].path');
        if (error) errors.push(error);
      }
    }
  }
  if (input.control !== undefined) {
    if (!input.control || typeof input.control !== 'object' || Array.isArray(input.control)) {
      errors.push('control 必须是对象');
    } else {
      for (const key of Object.keys(input.control)) {
        if (!['start', 'stop', 'restart'].includes(key)) errors.push(`control.${key} 不是合法动作`);
      }
    }
  }

  if (errors.length) return { ok: false, errors };

  const model = input.model === true;
  const card = { id, owner, layer, name, kind, model, gpu: input.gpu === true };
  if (model) card.modelId = cleanText(input.modelId) || id;
  else if (input.modelId) card.modelId = cleanText(input.modelId);
  for (const key of ['host', 'port', 'healthPath', 'webPath']) {
    if (input[key] !== undefined) card[key] = input[key];
  }
  if (Array.isArray(input.dependsOn)) {
    card.dependsOn = [...new Set(input.dependsOn.map(cleanText).filter(Boolean))];
  }
  for (const key of ['desc', 'logs', 'startHint', 'subtitle', 'metrics', 'control']) {
    if (input[key] !== undefined) card[key] = input[key];
  }
  return { ok: true, card, ttl: clampTtl(ctx.ttl !== undefined ? ctx.ttl : input.ttlSeconds) };
}

/** 登记 / 续约单张卡。owner 不能半路改：一个 id 只归一个登记者，避免互相顶掉。 */
function upsert(id, body) {
  const input = body || {};
  const checked = validateCard(input, {
    id,
    owner: input.owner,
    layer: input.layer,
    ttl: input.ttlSeconds,
  });
  if (!checked.ok) return checked;
  const cards = activeCards(readStore());
  const before = cards[checked.card.id];
  if (before && cleanText(before.owner) !== checked.card.owner) {
    return {
      ok: false,
      errors: [`卡片「${checked.card.id}」已由 ${cleanText(before.owner)} 登记，不能改归属；先 DELETE 再登记`],
    };
  }
  cards[checked.card.id] = { ...checked.card, expiresAt: Date.now() + checked.ttl * 1000 };
  writeStore(cards);
  return { ok: true, id: checked.card.id, ttlSeconds: checked.ttl, expiresAt: cards[checked.card.id].expiresAt };
}

/** 这张卡归谁登记：注销时用来判断"是不是你自己的卡"（不是的话不给删） */
function ownerOf(id) {
  const entry = activeCards(readStore())[id];
  return entry ? cleanText(entry.owner) : '';
}

function remove(id) {
  const cards = activeCards(readStore());
  if (!cards[id]) return { ok: false, error: `运行期卡片「${id}」不存在或已过期` };
  delete cards[id];
  writeStore(cards);
  return { ok: true, id };
}

function removeOwner(owner) {
  const want = cleanText(owner);
  if (!want) return { ok: false, errors: ['缺少 owner'] };
  const cards = activeCards(readStore());
  let count = 0;
  for (const [id, entry] of Object.entries(cards)) {
    if (cleanText(entry.owner) === want) {
      delete cards[id];
      count += 1;
    }
  }
  writeStore(cards);
  return { ok: true, owner: want, count };
}

/**
 * 按 owner 全量替换（网关用这一条做心跳）：先摘掉该 owner 的全部旧卡，再写入本次快照。
 * 任何一张卡校验失败都不写盘——避免同步半途失败留下一半旧卡一半新卡。
 */
function sync(body) {
  const input = body || {};
  const errors = [];
  for (const key of Object.keys(input)) {
    if (!['owner', 'layer', 'ttlSeconds', 'cards'].includes(key)) errors.push(`未知字段 ${key}`);
  }
  const owner = cleanText(input.owner);
  if (!owner || !staticIds().has(owner)) errors.push('owner 必须是已存在的静态服务 id');
  if (!Array.isArray(input.cards)) errors.push('cards 必须是数组');
  const layer = cleanText(input.layer);
  if (input.cards && input.cards.length && !layer) errors.push('登记卡片时必须给 layer');
  if (layer && !layerLabels().includes(layer)) errors.push(`layer「${layer}」不在 layerLabels 里`);
  if (errors.length) return { ok: false, errors };

  const ttl = clampTtl(input.ttlSeconds);
  const checkedCards = [];
  const seen = new Set();
  for (const raw of input.cards) {
    const checked = validateCard(raw, { owner, layer, ttl });
    if (!checked.ok) {
      errors.push(`卡片「${cleanText(raw && raw.id) || '?'}」：${checked.errors.join('；')}`);
      continue;
    }
    if (seen.has(checked.card.id)) errors.push(`cards 里 id「${checked.card.id}」重复`);
    seen.add(checked.card.id);
    checkedCards.push(checked.card);
  }
  if (errors.length) return { ok: false, errors };

  const cards = activeCards(readStore());
  for (const [id, entry] of Object.entries(cards)) {
    if (cleanText(entry.owner) === owner) delete cards[id];
  }
  const expiresAt = Date.now() + ttl * 1000;
  for (const card of checkedCards) cards[card.id] = { ...card, expiresAt };
  writeStore(cards);
  return { ok: true, owner, count: checkedCards.length, ttlSeconds: ttl, expiresAt };
}

/** 供 catalog.load() 合并：已过滤过期，附带 expiresAt（catalog 会剥掉）。 */
function list() {
  const cards = activeCards(readStore());
  return Object.entries(cards)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, entry]) => publicCard(id, entry));
}

/** 供 GET 接口：顺手把过期条目从运行期文件里清掉。 */
function snapshot() {
  const before = readStore();
  const cards = activeCards(before);
  if (Object.keys(cards).length !== Object.keys(before).length) writeStore(cards);
  const items = Object.entries(cards)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, entry]) => publicCard(id, entry));
  return { ok: true, count: items.length, cards: items };
}

module.exports = {
  STORE_PATH,
  DEFAULT_TTL_SECONDS,
  list,
  snapshot,
  upsert,
  ownerOf,
  remove,
  removeOwner,
  sync,
};
