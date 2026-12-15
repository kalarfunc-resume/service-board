'use strict';

/**
 * 服务注册密钥库：**每个本机服务一把对称密钥**，密钥只存在看板这一侧。
 *
 * 定位（像 OAuth 2.0 的 client 注册，但比它少一半东西）：
 *  - 每个 `data/services/<id>.json` 都是一个 client，client_id = 服务 id；
 *  - client_secret 由看板生成并保管（`sbk_` + 32 字节随机，base64url）；
 *  - 服务拿 client_id + client_secret 去 `POST /api/oauth/token` 换 access_token，
 *    之后调用看板接口带 `Authorization: Bearer <access_token>`；
 *  - access_token 由本模块的 secret 做 HMAC-SHA256 签名（见 src/core/serviceauth.js），
 *    所以**密钥就是签名密钥**：rotate 一次，旧 token 立即失效，不需要任何撤销列表。
 *
 * 为什么明文存盘而不是哈希：
 *  这些密钥要能"取回来写给服务"（网关的 config/service-board.json 就是一例），
 *  哈希存法只能验证、不能交付，每次生成都得人工复制一遍，反而更容易散落在各处。
 *  所以这里按"平台自己的机密"处理：放 `data/secrets/`（已 gitignore）、写盘时顺手
 *  chmod 0600、接口只在本机管理面露出，且列表接口默认只给掩码。
 *
 * 与 livecards 一样不 require catalog：catalog.load() 会反过来依赖服务清单，
 * 这里只需要 `data/services/` 的文件名，循环依赖必须避开。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ROOT = require('../core/root');
const localpath = require('../core/localpath');

const SECRET_DIR = path.join(ROOT, 'data', 'secrets');
const STORE_PATH = path.join(SECRET_DIR, 'service-keys.json');
const SERVICES_DIR = localpath.resolveDir('data/services');
/** 硬化标记：只在首次（或手动 force）时跑 icacls，别每次启动都拖几十毫秒 */
const HARDEN_MARKER = path.join(SECRET_DIR, '.acl-hardened');

const SECRET_PREFIX = 'sbk_';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
/** 默认授予登记卡写权限：这是服务与看板之间目前唯一的调用方向 */
const DEFAULT_SCOPES = ['registry:write'];
const KNOWN_SCOPES = new Set(['registry:write', 'registry:read']);

/**
 * 未落盘的计数增量：`{ [clientId]: { token, use, lastTokenAt, lastUseAt } }`。
 *
 * 原先每次 `touch` 都整份 read-modify-write 那个 17KB JSON，而网关心跳 15s 一次 ——
 * 一小时 240 次全量重写，并发时还会互相覆盖丢计数，mtime 也一直变。
 * 现在只在内存累加，60s 落一次盘；读接口（list / reveal）会把增量合并进视图，
 * 所以"刚换的令牌"不会因为还没落盘而显示成 0 次。
 */
let pending = new Map();
const FLUSH_MS = 60_000;
let flushTimer = null;

function nowIso() {
  return new Date().toISOString();
}

/** 密钥库里只允许出现现有静态服务：`_meta.json` 这类下划线开头的不参与 */
function staticServiceIds() {
  try {
    return fs.readdirSync(SERVICES_DIR)
      .filter((name) => name.toLowerCase().endsWith('.json') && !name.startsWith('_'))
      .map((name) => name.replace(/\.json$/i, ''))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function readStore() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    raw = null;
  }
  const clients = raw && raw.clients && typeof raw.clients === 'object' && !Array.isArray(raw.clients)
    ? raw.clients
    : {};
  return { version: 1, algorithm: 'HMAC-SHA256', clients };
}

function writeStore(store) {
  fs.mkdirSync(SECRET_DIR, { recursive: true });
  const body = `${JSON.stringify({ ...store, updatedAt: nowIso() }, null, 2)}\n`;
  const temp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(temp, body, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, STORE_PATH);
  // Windows 上 mode 不生效，POSIX 上再显式收一次；失败不影响功能
  try { fs.chmodSync(STORE_PATH, 0o600); } catch { /* 平台不支持就跳过 */ }
}

/** 取 `DOMAIN\user` 全名：icacls 只认这个，裸用户名在某些机器上解析不到 SID */
function currentAccount() {
  try {
    const out = execFileSync('whoami', { timeout: 3000, windowsHide: true }).toString('utf8').trim();
    if (out) return out;
  } catch {
    /* whoami 不可用就落回环境变量 */
  }
  const domain = String(process.env.USERDOMAIN || '').trim();
  const user = String(process.env.USERNAME || '').trim() || os.userInfo().username;
  return domain ? `${domain}\\${user}` : user;
}

/**
 * 收紧密钥目录的访问控制：**这才是本机真正的边界**。
 *
 * OAuth 只回答"调用方有没有密钥"，不回答"谁能读这个文件"。同机同用户的进程本来就能
 * 打开任何文件，唯一的硬隔离是 ACL —— 而 `fs.chmodSync(0600)` 在 Windows 上是空操作，
 * 所以这里走 icacls：去掉继承的 ACE，只留当前用户 / Administrators / SYSTEM。
 *
 * 只在首次执行（标记文件 `data/secrets/.acl-hardened`），失败不阻断启动：
 * 非管理员、账户名映射不到 SID（微软账户）都可能失败，记下来用
 * `scripts/harden-secrets.ps1` 手动重跑即可。
 */
function harden(options = {}) {
  const result = { ok: true, platform: process.platform, action: '', skipped: false };
  try {
    fs.mkdirSync(SECRET_DIR, { recursive: true });
  } catch (error) {
    return { ok: false, platform: process.platform, action: '', error: error.message };
  }

  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(SECRET_DIR, 0o700);
      if (fs.existsSync(STORE_PATH)) fs.chmodSync(STORE_PATH, 0o600);
      result.action = 'chmod 0700 目录 / 0600 文件';
    } catch (error) {
      result.ok = false;
      result.error = error.message;
    }
    return result;
  }

  if (!options.force && fs.existsSync(HARDEN_MARKER)) {
    return { ...result, skipped: true };
  }
  const account = currentAccount();
  // 三条铁律（2026-11-16 两次把自己锁在门外换来的）：
  //  1. **只对目录设 `(OI)(CI)F`，绝不能带 `/T`**。带上 `/T` 会把 `(OI)(CI)` 显式写到每个
  //     文件上，而 OI/CI 在文件上是"仅继承(inherit-only)"标志 → 文件自身一条有效 ACE 都没有
  //     → 连创建者都 EPERM。文件应当**继承**目录的 ACE（带 (I) 标志），不是被显式写一遍。
  //  2. 每条 ACE 各自带一个 `/grant:r`；`/grant:r a b c` 会把 b、c 当路径，grant 静默落空。
  //  3. 账户必须是 `DOMAIN\user` 全名，裸用户名在部分机器上解析不到 SID。
  try {
    execFileSync('icacls', [
      SECRET_DIR,
      '/grant:r', `${account}:(OI)(CI)F`,
      '/grant:r', '*S-1-5-32-544:(OI)(CI)F', // BUILTIN\Administrators：用 SID，避开系统语言差异
      '/grant:r', '*S-1-5-18:(OI)(CI)F', // NT AUTHORITY\SYSTEM
      '/inheritance:r',
      '/Q',
    ], { timeout: 10_000, windowsHide: true });

    // 已有文件可能被历史操作加过显式 ACE（比如手工 /grant 救过场）：/reset 让它们回到纯继承，
    // 否则"只留三条"就不成立
    for (const name of fs.readdirSync(SECRET_DIR)) {
      try {
        execFileSync('icacls', [path.join(SECRET_DIR, name), '/reset', '/Q'], {
          timeout: 5000, windowsHide: true,
        });
      } catch { /* 单个文件重置失败不影响整体 */ }
    }

    // 自检必须直接读：`existsSync` 在 EPERM 时同样返回 false，拿它当门会把失败当成"文件不存在"跳过
    let probe = null;
    try {
      fs.readFileSync(STORE_PATH);
    } catch (error) {
      if (error.code !== 'ENOENT') probe = error;
    }
    if (probe) throw probe;

    fs.writeFileSync(HARDEN_MARKER, `${new Date().toISOString()} ${account}\n`, 'utf8');
    result.action = `icacls：目录只留 ${account} / Administrators / SYSTEM，文件走继承`;
  } catch (error) {
    result.ok = false;
    try {
      execFileSync('icacls', [SECRET_DIR, '/inheritance:e', '/T', '/Q'], { timeout: 10_000, windowsHide: true });
      result.rolledBack = true;
    } catch { /* 回滚也失败：后面由 scripts/harden-secrets.ps1 手动救 */ }
    const stderr = error && error.stderr ? Buffer.from(error.stderr).toString('utf8').trim() : '';
    result.error = stderr || (error && error.message) || String(error);
  }
  return result;
}

function newSecret() {
  return `${SECRET_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

/** 掩码：只露头尾，够人工核对"是不是同一把"，不足以重建 */
function maskSecret(secret) {
  const text = String(secret || '');
  if (!text) return '';
  if (text.length <= 16) return `${text.slice(0, 4)}…`;
  return `${text.slice(0, 8)}…${text.slice(-4)}`;
}

function normalizeScopes(input) {
  const list = Array.isArray(input) ? input : [];
  const scopes = list.map((item) => String(item).trim()).filter((item) => KNOWN_SCOPES.has(item));
  return scopes.length ? [...new Set(scopes)] : [...DEFAULT_SCOPES];
}

function buildClient(id, secret) {
  return {
    clientId: id,
    secret,
    status: 'active',
    scopes: [...DEFAULT_SCOPES],
    // 签发代次：rotate / 吊销后自增，令牌里带着它，旧令牌自然对不上
    tokenVersion: 1,
    createdAt: nowIso(),
    rotatedAt: null,
    revokedAt: null,
    lastTokenAt: null,
    lastUseAt: null,
    tokenCount: 0,
    useCount: 0,
  };
}

/** 明文记录：只给鉴权、签名与"取回密钥"用，不要直接丢给接口层 */
function raw(id) {
  const client = readStore().clients[id];
  return client && typeof client === 'object' ? client : null;
}

function known(id) {
  return staticServiceIds().includes(String(id || ''));
}

/**
 * 确保某个服务有密钥。已存在就不动（幂等）：重复调用不会让线上服务突然失效。
 * 返回 `{ ok, id, created }`。
 */
function ensure(id) {
  const serviceId = String(id || '').trim();
  if (!ID_RE.test(serviceId)) return { ok: false, error: `服务 id「${serviceId}」非法` };
  if (!known(serviceId)) return { ok: false, error: `「${serviceId}」不是 data/services/ 里的静态服务` };
  const store = readStore();
  if (store.clients[serviceId]) return { ok: true, id: serviceId, created: false };
  store.clients[serviceId] = buildClient(serviceId, newSecret());
  writeStore(store);
  return { ok: true, id: serviceId, created: true };
}

/** 给所有还没有密钥的静态服务补齐（首次启用 / 新加服务后的一次点击） */
function ensureAll() {
  const store = readStore();
  const created = [];
  for (const id of staticServiceIds()) {
    if (store.clients[id]) continue;
    store.clients[id] = buildClient(id, newSecret());
    created.push(id);
  }
  if (created.length) writeStore(store);
  return { ok: true, created, count: created.length };
}

/** 换一把新密钥：旧密钥签名出来的 token 立刻失效（签名对不上），tokenVersion 再加一道 */
function rotate(id) {
  const serviceId = String(id || '').trim();
  if (!known(serviceId)) return { ok: false, error: `「${serviceId}」不是 data/services/ 里的静态服务` };
  const store = readStore();
  const before = store.clients[serviceId];
  const next = buildClient(serviceId, newSecret());
  if (before) {
    next.createdAt = before.createdAt || next.createdAt;
    next.tokenCount = Number(before.tokenCount) || 0;
    next.useCount = Number(before.useCount) || 0;
    next.tokenVersion = (Number(before.tokenVersion) || 1) + 1;
    next.scopes = normalizeScopes(before.scopes);
  }
  next.rotatedAt = nowIso();
  store.clients[serviceId] = next;
  writeStore(store);
  return { ok: true, id: serviceId, client: publicView(serviceId, next) };
}

/** 吊销：此后这个 client 换不到 token，已发的 token 也一并作废（tokenVersion 自增） */
function revoke(id) {
  const serviceId = String(id || '').trim();
  const store = readStore();
  const client = store.clients[serviceId];
  if (!client) return { ok: false, error: `「${serviceId}」还没有注册密钥` };
  client.status = 'revoked';
  client.revokedAt = nowIso();
  client.tokenVersion = (Number(client.tokenVersion) || 1) + 1;
  writeStore(store);
  return { ok: true, id: serviceId, client: publicView(serviceId, client) };
}

/** 吊销后重新启用：等同于换一把新密钥（旧密钥已经被吊销过，不该复活） */
function activate(id) {
  const serviceId = String(id || '').trim();
  const store = readStore();
  const client = store.clients[serviceId];
  if (!client) return ensure(id);
  if (client.status === 'active') return { ok: true, id: serviceId, created: false };
  return rotate(serviceId);
}

/** 导入外部已有的密钥（密钥文件丢了、或者服务侧已经配好了同一把） */
function setSecret(id, secret) {
  const serviceId = String(id || '').trim();
  const text = String(secret || '').trim();
  if (!known(serviceId)) return { ok: false, error: `「${serviceId}」不是 data/services/ 里的静态服务` };
  if (text.length < 16) return { ok: false, error: '密钥至少 16 个字符' };
  const store = readStore();
  const before = store.clients[serviceId];
  const next = buildClient(serviceId, text);
  if (before) {
    next.createdAt = before.createdAt || next.createdAt;
    next.tokenCount = Number(before.tokenCount) || 0;
    next.useCount = Number(before.useCount) || 0;
    next.tokenVersion = (Number(before.tokenVersion) || 1) + 1;
    next.scopes = normalizeScopes(before.scopes);
    next.rotatedAt = nowIso();
  }
  store.clients[serviceId] = next;
  writeStore(store);
  return { ok: true, id: serviceId, client: publicView(serviceId, next) };
}

/** 交付给服务侧的完整凭据（本机管理面专用，列表接口不会带出 secret） */
function reveal(id) {
  const client = raw(id);
  if (!client) return { ok: false, error: `「${id}」还没有注册密钥` };
  return {
    ok: true,
    ...publicView(id, client),
    // publicView 给的是掩码，这里换成明文：调用方（密钥弹窗）就是来取明文配到服务侧的
    secret: client.secret,
  };
}

/** 两个 ISO 时间取较晚的那个（ISO 8601 的字典序就是时间序）；null 视为缺失 */
function laterIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return String(b) > String(a) ? b : a;
}

function mergeDelta(target, delta) {
  const base = target || { token: 0, use: 0, lastTokenAt: null, lastUseAt: null };
  return {
    token: base.token + (delta.token || 0),
    use: base.use + (delta.use || 0),
    lastTokenAt: laterIso(base.lastTokenAt, delta.lastTokenAt),
    lastUseAt: laterIso(base.lastUseAt, delta.lastUseAt),
  };
}

/**
 * 把内存里的增量合并写盘。
 * 先整体摘走 pending 再写：写盘期间新来的 touch 落在新的 map 上，不会被这次写盘吞掉；
 * 写失败则并回去等下一轮 —— 计数只会迟到，不会丢。
 */
function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pending.size) return { ok: true, clients: 0 };
  const batch = pending;
  pending = new Map();
  try {
    const store = readStore();
    let clients = 0;
    for (const [id, delta] of batch) {
      const client = store.clients[id];
      // 记录已经不存在（被删或改名）：这条增量没有归宿，直接丢弃
      if (!client) continue;
      if (delta.token) {
        client.tokenCount = (Number(client.tokenCount) || 0) + delta.token;
        client.lastTokenAt = laterIso(client.lastTokenAt, delta.lastTokenAt);
      }
      if (delta.use) {
        client.useCount = (Number(client.useCount) || 0) + delta.use;
        client.lastUseAt = laterIso(client.lastUseAt, delta.lastUseAt);
      }
      clients += 1;
    }
    if (clients) writeStore(store);
    return { ok: true, clients };
  } catch (error) {
    for (const [id, delta] of batch) pending.set(id, mergeDelta(pending.get(id), delta));
    return { ok: false, error: error.message };
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_MS);
  // 统计用的定时器不该拖住进程退出
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function publicView(id, client) {
  const scopes = normalizeScopes(client.scopes);
  // 未落盘的增量也要算进来，否则"刚换的令牌"要等 60s 才显示
  const delta = pending.get(id);
  return {
    id,
    clientId: client.clientId || id,
    status: client.status === 'revoked' ? 'revoked' : 'active',
    scopes,
    secretPreview: maskSecret(client.secret),
    hasSecret: Boolean(client.secret),
    createdAt: client.createdAt || null,
    rotatedAt: client.rotatedAt || null,
    revokedAt: client.revokedAt || null,
    lastTokenAt: laterIso(client.lastTokenAt, delta && delta.lastTokenAt),
    lastUseAt: laterIso(client.lastUseAt, delta && delta.lastUseAt),
    tokenCount: (Number(client.tokenCount) || 0) + (delta ? delta.token : 0),
    useCount: (Number(client.useCount) || 0) + (delta ? delta.use : 0),
    tokenVersion: Number(client.tokenVersion) || 1,
  };
}

/**
 * 列表：静态服务全量（缺密钥的也列出来，页面上要能看出"这个服务还没配"）。
 * 不返回 secret 明文。
 */
function list() {
  const store = readStore();
  const items = staticServiceIds().map((id) => {
    const client = store.clients[id];
    if (!client) {
      return {
        id,
        clientId: id,
        status: 'missing',
        scopes: [],
        secretPreview: '',
        hasSecret: false,
        createdAt: null,
        rotatedAt: null,
        revokedAt: null,
        lastTokenAt: null,
        lastUseAt: null,
        tokenCount: 0,
        useCount: 0,
        tokenVersion: 0,
      };
    }
    return publicView(id, client);
  });
  const stale = Object.keys(store.clients).filter((id) => !items.some((item) => item.id === id));
  return {
    ok: true,
    store: STORE_PATH,
    count: items.length,
    missing: items.filter((item) => item.status === 'missing').length,
    revoked: items.filter((item) => item.status === 'revoked').length,
    active: items.filter((item) => item.status === 'active').length,
    items,
    stale,
  };
}

/**
 * 校验 client 凭据（token 端点的第一步）。
 * 先 sha256 再 timingSafeEqual：长度不参与计时，也不会因提前 return 泄露前缀。
 */
function verifyCredentials(clientId, secret) {
  const client = raw(String(clientId || '').trim());
  if (!client || !client.secret) return { ok: false, error: 'invalid_client' };
  const supplied = String(secret || '');
  if (!supplied) return { ok: false, error: 'invalid_client' };
  const a = crypto.createHash('sha256').update(supplied).digest();
  const b = crypto.createHash('sha256').update(String(client.secret)).digest();
  if (!crypto.timingSafeEqual(a, b)) return { ok: false, error: 'invalid_client' };
  if (client.status !== 'active') return { ok: false, error: 'invalid_client', detail: '该服务的注册密钥已被吊销' };
  return { ok: true, client };
}

/**
 * 签发 / 使用统计：**只在内存累加**，60s 落一次盘（见文件头 pending 的说明）。
 * 调用点在每个请求的鉴权路径上，这里绝不能碰磁盘。
 */
function touch(clientId, field) {
  const id = String(clientId || '').trim();
  if (!id) return;
  const delta = pending.get(id) || { token: 0, use: 0, lastTokenAt: null, lastUseAt: null };
  const at = nowIso();
  if (field === 'token') {
    delta.token += 1;
    delta.lastTokenAt = at;
  } else {
    delta.use += 1;
    delta.lastUseAt = at;
  }
  pending.set(id, delta);
  scheduleFlush();
}

// 退出前把没落盘的计数补上：'exit' 钩子里只能同步操作，而 flush 全程同步。
// 收不到这个钩子（被强杀）也最多丢最后 60s 的计数，本来就是统计用途。
process.once('exit', () => {
  try {
    flush();
  } catch {
    /* 退出路径不抛 */
  }
});

module.exports = {
  STORE_PATH,
  SECRET_DIR,
  HARDEN_MARKER,
  DEFAULT_SCOPES,
  KNOWN_SCOPES,
  staticServiceIds,
  maskSecret,
  harden,
  flush,
  ensure,
  ensureAll,
  rotate,
  revoke,
  activate,
  setSecret,
  reveal,
  list,
  raw,
  known,
  verifyCredentials,
  touch,
};
