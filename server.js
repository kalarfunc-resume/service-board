'use strict';

// 必须在任何模块打日志之前接管 console：平台自己的日志落结构化 JSON 到 board.out/err.log
require('./src/core/boardlog');

/**
 * 启动装配（唯一入口）：建 Express、挂静态资源与三组路由、统一错误处理、预热后监听。
 *
 * 业务逻辑按能力切成子包（均在 src/ 下）：
 *   core/        平台自身基础设施（appinfo / boardlog / selfrestart）
 *   services/    服务注册与定义（catalog / registry / servicedefs / mcp / envfile）
 *   collect/     采集（winproc / probe / processes / host / wsl / adb / tasks / staleness）
 *   observe/     观测（state / graph / present / metrics 状态历史采样）
 *   control/     服务生命周期控制（control / cascade / actions）
 *   clients/     各注册服务的看板客户端（gatewaymodels：ModelGateWay）
 *   logs/        日志采集与解析（logs / loglevel / jsonlog / logrules / regexprobe）
 *   audit/       审计（deps 依赖清单 / actions 看板操作留痕 → logs/audit.log）
 *   routes/      HTTP 接口（pages / observe / act / bus / registrations / wrap）
 *
 * 改端口只动 `config/board.json`；服务清单只动 `data/services/<id>.json`。
 */
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

const { HOST, PORT } = require('./src/core/appinfo');
const { guard, securityHeaders } = require('./src/core/guard');
const { getState } = require('./src/observe/state');
const host = require('./src/collect/host');
const metrics = require('./src/observe/metrics');
const servicekeys = require('./src/services/servicekeys');

const app = express();
app.disable('x-powered-by');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// 先验连接与 Host，再解析 body：DNS rebinding / 跨站表单在进入业务前就挡掉
app.use(securityHeaders);
app.use(guard);
app.use(express.json({ limit: '256kb' }));
// 静态资源走 ETag 协商，不留强缓存：改样式后刷新即生效，不用 Ctrl+F5
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true }));

// UIKit 组件库同源代理：前端改造统一使用 UIKit 的原生 Web Components（零构建、ES Modules）。
// 只读转发 {{ASSETS_ROOT}}\UIKit\components\ 下的 .js/.css：目录限 ui/core/icons/styles，
// 外加根目录两个入口文件（index.js 统一注册、theme.css 设计令牌）。
// UIKit 源码已作为开发资产迁到 {{ASSETS_ROOT}}（独立 git 仓库），9140 demo 站仍由看板纳管；
// 路径真源取 _meta.json 的 assetsRoot，不再写死"看板同级 UIKit"。
// UIKit 没启动时页面退回看板自带样式（uikit-fallback.css 兜底），不影响任何功能。
const UIKIT_SITE_DIR = path.join(
  require('./src/services/catalog').services().config.assetsRoot,
  'UIKit',
);
const UIKIT_SRC = path.join(UIKIT_SITE_DIR, 'components');
const UIKIT_DIRS = ['ui/', 'core/', 'icons/', 'styles/'];
const UIKIT_ROOT = ['index.js', 'theme.css'];
// 版本真源：UIKit/package.json 在 components 的上一级。只对外暴露 name/version，
// 让页面能回答"这页是哪个版本渲染的"（scripts/依赖排查时省一次翻目录）
const UIKIT_PKG = path.resolve(UIKIT_SRC, '..', 'package.json');
app.use('/uikit', (req, res, next) => {
  const rel = decodeURIComponent(req.path.replace(/^\/+/, ''));
  if (rel === 'package.json') {
    try {
      const pkg = JSON.parse(fs.readFileSync(UIKIT_PKG, 'utf8').replace(/^\uFEFF/, ''));
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ name: pkg.name || 'uikit', version: pkg.version || '' });
    } catch {
      return res.status(404).end('Not Found');
    }
  }
  const allowed = UIKIT_ROOT.includes(rel) || UIKIT_DIRS.some((p) => rel.startsWith(p));
  if (!allowed || !/\.(js|css|json)$/.test(rel)) {
    return res.status(404).end('Not Found');
  }
  const abs = path.resolve(UIKIT_SRC, rel);
  if (!abs.startsWith(UIKIT_SRC + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return res.status(404).end('Not Found');
  }
  res.type(path.extname(abs));
  res.setHeader('Cache-Control', 'no-store');
  return fs.createReadStream(abs).pipe(res);
});

// UIKit 静态站由本服务直接托管，不再另起 9140 进程。
// demo 内部引用 /components、/demo、/docs 三个绝对路径，这里按原路径静态挂载，
// 保证 UIKit 仓库只保留浏览器可直接消费的静态文件。
const UIKIT_STATIC = { maxAge: 0, etag: true };
app.use('/components', express.static(path.join(UIKIT_SITE_DIR, 'components'), UIKIT_STATIC));
app.use('/demo', express.static(path.join(UIKIT_SITE_DIR, 'demo'), UIKIT_STATIC));
app.use('/docs', express.static(path.join(UIKIT_SITE_DIR, 'docs'), UIKIT_STATIC));
app.use('/uikit-site', (req, res) => {
  if (req.path === '/' || req.path === '/index.html') {
    return res.sendFile(path.join(UIKIT_SITE_DIR, 'demo', 'index.html'));
  }
  if (req.path === '/help' || req.path === '/help.html') {
    return res.sendFile(path.join(UIKIT_SITE_DIR, 'demo', 'help.html'));
  }
  if (req.path === '/health') {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ ok: true, status: 'ok', service: 'UIKit', hostedBy: 'ServiceBoard' });
  }
  return res.status(404).end('Not Found');
});

app.use(require('./src/routes/pages'));
// 只读接口按领域分家：状态 / 服务清单 / 日志 / 审计（原先挤在 routes/observe.js 一个文件里）
app.use(require('./src/observe/controller'));
app.use(require('./src/services/controller'));
app.use(require('./src/logs/controller'));
app.use(require('./src/audit/controller'));
app.use(require('./src/assets/controller'));
app.use(require('./src/routes/act'));
app.use(require('./src/eventbus/controller'));
// 服务侧鉴权：服务用注册密钥换短期 access_token（OAuth 2.0 client_credentials）
app.use(require('./src/routes/oauth'));
// 运行期登记卡：别的服务把"此刻在跑的模型"登记到指定层级，不落 data/services/
app.use(require('./src/routes/registrations'));
// 「打包为应用」：预览依赖闭包、异步生成可迁移安装包、下载 / 删除产物
app.use(require('./src/packaging/controller'));

// 统一错误出口：async 路由靠 src/routes/wrap.js 把 reject 转到这里
app.use((err, req, res, next) => {
  console.error('[board]', err && err.stack ? err.stack : err);
  if (res.headersSent) return next(err);
  res.status(500).json({ ok: false, error: (err && err.message) || '服务器内部错误' });
});

// 每个被纳管服务一把注册密钥：只补缺失的，已有的一律不动（重复启动不会让线上服务突然失效）
try {
  const { created } = servicekeys.ensureAll();
  if (created.length) {
    console.log(`[board] 已为 ${created.length} 个服务生成注册密钥 → data/secrets/service-keys.json`);
  }
  // 密钥目录的 ACL 收紧（Windows 走 icacls、POSIX 走 chmod）：本机唯一的硬边界就是它，
  // 首次启动跑一次，标记文件存在就跳过；失败只告警，由 scripts/harden-secrets.ps1 兜底
  const hardened = servicekeys.harden();
  if (!hardened.ok) {
    console.warn(`[board] 密钥目录 ACL 收紧失败（可手动跑 scripts/harden-secrets.ps1）：${hardened.error}`);
  } else if (hardened.action) {
    console.log(`[board] 注册密钥目录已收紧：${hardened.action}`);
  }
} catch (error) {
  console.error('[board] 生成注册密钥失败（不影响平台启动）：', (error && error.message) || error);
}

// 先预热再开门：启动期把 tasklist(~255ms)/nvidia-smi(~50ms)/网关注册表这几笔外部采样跑掉，
// 浏览器落地时缓存已经是热的（失败无所谓，第一个真实请求会重试）。
getState(true).catch(() => { /* 预热失败不影响服务 */ });
host.sample().catch(() => { /* 硬件采样失败时页面显示 — */ });
// 状态历史采样：每分钟一份落 data/metrics/，24h 可用率色条与 /api/metrics/uptime 都吃它
metrics.start();

const server = app.listen(PORT, HOST, () => {
  console.log(`[board] 智能服务集群运维平台已启动 http://${HOST}:${PORT}`);
});
// boardlog 的 uncaughtException 处理器只记日志、不退出进程：EADDRINUSE 若不显式处理，
// 进程会变成"活着但没监听"的僵尸，既占着控制台窗口，又让下一次启动的报错更难读。
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`[board] 端口 ${HOST}:${PORT} 已被占用，启动失败。端口固定 9000，请先腾退占用进程。`);
  } else {
    console.error('[board] 监听失败：', (err && (err.stack || err.message)) || err);
  }
  process.exit(1);
});
