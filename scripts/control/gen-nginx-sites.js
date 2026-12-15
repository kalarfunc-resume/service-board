'use strict';

/**
 * 从平台清单生成 Nginx 站点配置：**一个服务一个子域名**。
 *
 * 数据源只有两处，别在 nginx 侧再抄一份端口：
 *   - `data/services/*.json`：声明了 `webPath` 且非 planned 的服务 → `<id>.<suffix>`
 *   - `config/board.json`：平台自身 → `board.<suffix>`
 *
 * 为什么用子域名而不是路径前缀：跨服务挂前缀会让每个应用的静态资源、cookie path、
 * 重定向都要迁就前缀，改一次路径等于把应用改一遍；子域名让每个应用仍以为自己在根路径上，
 * 改动为零，而且同站不同源，cookie 能按域隔离。
 *
 * 用法：
 *   node scripts\control\gen-nginx-sites.js
 *   node scripts\control\gen-nginx-sites.js --out={{ENV_ROOT}}\nginx\conf\sites\services.conf --suffix=lan
 *
 * 证书：`conf\certs\lan.pem` + `lan-key.pem` 同时存在时才生成 443（80 一律 301 跳转），
 * 否则只开 80。证书用 mkcert 签一张 *.lan 通配符，签完重跑本脚本即可。
 */
const fs = require('node:fs');
const path = require('node:path');

// 本机 nginx 配置输出路径真源在 config/local.json（整目录 gitignore），模板里不写绝对路径。
function localConfig() {
  const file = path.join(__dirname, '..', '..', 'config', 'local.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return {};
  }
}
const LOCAL_PATHS = localConfig().paths || {};
const DEFAULT_OUT = LOCAL_PATHS.nginxSitesOut || 'conf/sites/services.conf';
const DEFAULT_SUFFIX = 'lan';

function argValue(argv, name, fallback) {
  const prefix = `--${name}=`;
  const inline = argv.find((item) => item.startsWith(prefix));
  if (inline) return inline.slice(prefix.length) || fallback;
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  return fallback;
}

/** 业务端口只监听回环；登记了 0.0.0.0 时按 127.0.0.1 连，nginx 与业务在同一台机器上。 */
function upstreamHost(service) {
  const host = String(service.host || '127.0.0.1').trim();
  return host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
}

function collect() {
  const { list } = require('../../src/services/catalog').load();
  const appinfo = require('../../src/core/appinfo');
  const entries = [];
  const skipped = [];
  const seen = new Set();

  const push = (entry) => {
    const sub = String(entry.id).toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(sub)) {
      skipped.push(`${entry.id}（id 不能直接做子域名）`);
      return;
    }
    if (seen.has(sub)) {
      skipped.push(`${entry.id}（子域名 ${sub} 重复）`);
      return;
    }
    seen.add(sub);
    entries.push({ ...entry, sub });
  };

  // 平台自身不在 data/services 里（端口真源是 config/board.json），单独补一条；
  // 域名只是多一条进来的路，书签 / 快捷方式仍走 127.0.0.1:9000。
  push({
    id: 'board',
    name: '服务看板',
    port: appinfo.PORT,
    host: '127.0.0.1',
    source: 'config/board.json',
    note: '平台自身',
  });

  for (const service of list) {
    if (service.planned) continue;
    // webPath 的语义就是"有可打开的页面"（/registry 的「↗ 打开」同一口径），
    // 只有 API 没有页面的服务不该占一个域名。
    if (!service.webPath) continue;
    if (!Number.isInteger(service.port) || service.port <= 0) continue;
    // 入口不能代理自己；80 上再套一层只会绕成环
    if (service.port === 80) continue;
    if (service.id === 'board') continue;
    push({
      id: service.id,
      name: service.name,
      port: service.port,
      host: upstreamHost(service),
      source: `data/services/${service.id}.json`,
      note: service.webPath,
    });
  }

  return { entries, skipped };
}

function toForwardSlashes(file) {
  return file.replace(/\\/g, '/');
}

function render(entries, suffix, tls, out) {
  const lines = [];
  lines.push('# 由 scripts/control/gen-nginx-sites.js 生成 —— 不要手改这一份。');
  lines.push('# 数据源：data/services/*.json 中声明了 webPath 的服务 + config/board.json');
  lines.push(`# 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  lines.push(`# 域名规则：<服务 id>.${suffix} → 该服务登记的回环端口（一个服务一个域名，不跨服务挂路径前缀）`);
  lines.push(tls
    ? '# TLS：检测到 conf/certs 下的 lan.pem + lan-key.pem，站点同时监听 443，80 一律 301'
    : '# TLS：未检测到 conf/certs 下的 lan.pem + lan-key.pem，只开 80（mkcert 签好 *.lan 证书后重跑即生效）');
  lines.push('');

  for (const entry of entries) {
    const name = `${entry.sub}.${suffix}`;
    const target = `http://${entry.host}:${entry.port}`;
    const comment = `    # ${entry.name} · ${entry.source} · ${entry.note}`;

    if (tls) {
      lines.push('server {');
      lines.push('    listen       80;');
      lines.push(`    server_name  ${name};`);
      lines.push('');
      lines.push('    location / {');
      lines.push('        return 301 https://$host$request_uri;');
      lines.push('    }');
      lines.push('}');
      lines.push('');
    }

    lines.push('server {');
    lines.push(`    listen       ${tls ? '443 ssl' : '80'};`);
    if (tls) lines.push('    http2        on;');
    lines.push(`    server_name  ${name};`);
    lines.push('');
    lines.push(comment);
    if (tls) {
      const certDir = path.join(path.dirname(out), '..', 'certs');
      lines.push(`    ssl_certificate      ${toForwardSlashes(path.join(certDir, 'lan.pem'))};`);
      lines.push(`    ssl_certificate_key  ${toForwardSlashes(path.join(certDir, 'lan-key.pem'))};`);
      lines.push('');
    }
    lines.push('    location / {');
    lines.push(`        proxy_pass ${target};`);
    lines.push('    }');
    lines.push('}');
    lines.push('');
  }

  return lines.join('\n');
}

function main() {
  const argv = process.argv.slice(2);
  const out = argValue(argv, 'out', DEFAULT_OUT);
  const suffix = String(argValue(argv, 'suffix', DEFAULT_SUFFIX)).replace(/^\.+/, '') || DEFAULT_SUFFIX;
  const { entries, skipped } = collect();

  // 证书目录相对站点文件：conf/sites/services.conf → conf/certs/
  const certDir = path.join(path.dirname(out), '..', 'certs');
  const cert = path.join(certDir, 'lan.pem');
  const key = path.join(certDir, 'lan-key.pem');
  const tls = fs.existsSync(cert) && fs.existsSync(key);

  const text = render(entries, suffix, tls, out);

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${text}\n`, 'utf8');

  const names = entries.map((entry) => `${entry.sub}.${suffix}`).join(' ');
  console.log(`[nginx] ${entries.length} 个站点 → ${out}${tls ? '（含 TLS）' : '（仅 HTTP）'}`);
  console.log(`[nginx] ${names}`);
  if (skipped.length) console.warn(`[nginx] 跳过 ${skipped.length} 项：${skipped.join('、')}`);
}

main();
