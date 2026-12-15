'use strict';

/**
 * 跨工程目录契约检查（docs/project-layout.md）。
 *
 * 单一规则来源：CLI（scripts/tools/check-layout.js）与 /registry 页都调这里，
 * 不要在别处再写一份判定，否则两边口径漂移（本项目最反对的那种事）。
 *
 * 输入是 **原始服务卡**（catalog.readServiceFiles() 的返回），不是归一化后的 service：
 * 体检要看磁盘原样，且 CLI 与 Web 用同一份输入就不会出现"脚本没报、页面报了"。
 *
 * 只读：本模块不写任何文件。-Fix 在脚本层，用这里导出的 inferBoard / insertBoardText。
 *
 * 性能：public/ 会递归扫（Bookshelf 的 pdfjs 有几千文件），所以默认 30s 缓存；
 * /registry 每次刷新都调，但没有 IO 放大。
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./paths');
const localpath = require('../core/localpath');

const META_FILE = localpath.resolve('data/services/_meta.json');
const DEFAULT_ROOT = '{{PROJECTS_ROOT}}';
const TTL_MS = 30_000;

/** public/ 允许的扩展名（embed.go 单独放行，见 scanPublic） */
const PUBLIC_EXT = new Set([
  '.html', '.js', '.mjs', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif',
  '.webp', '.ico', '.woff', '.woff2', '.ttf', '.eot', '.pfb', '.bcmap',
  '.wasm', '.cur', '.json', '.map', '.txt', '.md',
]);

/** public/ 里出现即 error 的文件名/扩展名 */
const FORBIDDEN = [
  /^\.env/i, /secret|credential|private/i,
  /\.(key|pem|p12|pfx)$/i, /\.(bak|tmp|log)$/i, /\.(db|sqlite3?|sqlite-journal)$/i,
];

/** public/ 里出现即 error 的目录（零构建前提） */
const FORBIDDEN_DIRS = new Set(['node_modules', 'dist', 'build', '.vite', 'coverage']);

// scan() 是同步的（Node 单线程），用一个模块级 sink 收集，省得给每个内部函数加参数
let sink = null;

function push(level, code, project, message) {
  sink.push({ level, code, project, message });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function projectsRootOf() {
  const meta = readJson(META_FILE) || {};
  return typeof meta.projectsRoot === 'string' && meta.projectsRoot.trim()
    ? meta.projectsRoot.trim()
    : DEFAULT_ROOT;
}

/**
 * 一个工程一张代表卡：优先 id === 目录名，其次非模型卡。
 * 环境类（workDir 在 projectsRoot 外，如 {{ENV_ROOT}}\*）不丢弃，标记 envHosted 后走轻量检查。
 */
function groupProjects(cards, projectsRoot, skipped) {
  const byDir = new Map();
  const rootAbs = path.resolve(projectsRoot);
  const modelCards = [];
  const dynamicCards = [];

  for (const card of cards) {
    // 模型卡生命周期由网关裁决，目录约定在 ModelGateWay 的 workers/<切片>/model.json
    if (card.model === true) { modelCards.push(card.id); continue; }
    // 运行期登记卡是别人自报的，看板不管它的目录结构
    if (card.dynamic === true) { dynamicCards.push(card.id); continue; }
    if (!card.workDir || typeof card.workDir !== 'string' || !card.workDir.trim()) {
      skipped.push({ id: card.id, reason: '未登记 workDir（不检查路径）' });
      continue;
    }
    const dir = path.resolve(card.workDir);
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(card);
  }

  const projects = new Map();
  for (const [dir, list] of byDir) {
    const base = path.basename(dir);
    const rep = list.find((c) => c.id === base) || list.find((c) => !c.model) || list[0];
    if ((rep.id === 'node' || rep.id === 'ServiceBoard') && fs.existsSync(path.join(dir, 'config', 'board.json'))) {
      skipped.push({ id: rep.id, reason: '平台自身（真源是 config/board.json）' });
      continue;
    }
    const envHosted = dir !== rootAbs && !isInside(dir, rootAbs);
    projects.set(dir, { dir, name: base, card: rep, cards: list, envHosted });
  }

  if (modelCards.length) {
    skipped.push({
      id: `model×${modelCards.length}`,
      reason: '模型卡（网关托管，目录约定见 ModelGateWay 的 workers/<切片>）',
    });
  }
  if (dynamicCards.length) {
    skipped.push({
      id: `dynamic×${dynamicCards.length}`,
      reason: '运行期登记卡（别人自报，不参与布局检查）',
    });
  }
  return projects;
}

function inferProfile(dir) {
  const has = (p) => fs.existsSync(path.join(dir, p));
  if (has('build.gradle.kts') || has('app/build.gradle.kts')) return 'android-subservice';
  if (has('go.mod')) return 'go-embed';
  if (has('package.json')) return 'node-no-build';
  if (has('requirements.txt') || has('pyproject.toml')) return 'python';
  if (has('sdk')) return 'sdk-only';
  return 'unknown';
}

/**
 * 前端资源根的默认候选（按顺序取第一个存在的目录）：
 *  - `public/`  存量命名，本文件与 §1/§2 长期按它写；
 *  - `web/`     MetaProject `docs/01-structure` §5 把原 `public` 统一改名成它，
 *               Bookshelf / AiButler / Stock / Events / Appliance / AgentBPM 六个 Node 工程按此命名。
 * 两个候选都算"标准位置"，不再要求每个工程去 board.public 里登记一次偏离——
 * 只有两个都不叫（UIKit 的 `demo/`、ScanVault 的 `web/public`）才需要显式声明。
 */
const PUBLIC_CANDIDATES = {
  'node-no-build': ['public', 'web'],
  'go-embed': ['public', 'web'],
  'android-subservice': ['web/public'],
};

function publicCandidatesOf(profile) {
  return PUBLIC_CANDIDATES[profile] || [];
}

/**
 * 解析前端资源根。`dir` 给了就按候选顺序找实际存在的那个；没给（或都不存在）退回第一个候选，
 * 由调用方按"该路径不存在"报错，报错信息里也会把全部候选列出来。
 */
function expectedPublic(profile, board, dir) {
  if (board && board.public === null) return null;
  if (board && typeof board.public === 'string' && board.public.trim()) return board.public.trim();
  const candidates = publicCandidatesOf(profile);
  if (!candidates.length) return null;
  if (dir) {
    const found = candidates.find((rel) => fs.existsSync(path.join(dir, rel)));
    if (found) return found;
  }
  return candidates[0];
}

/**
 * 后端源码根。node-no-build 默认 `src/`；只有根 `server.js` 的工程（UIKit 这类前端件库）
 * 以工程根为源码根，不再需要 `board.src: "."` 这种等价于默认值的声明。
 */
function expectedSrc(profile, board, dir) {
  if (board && typeof board.src === 'string' && board.src.trim()) return board.src.trim();
  if (profile === 'node-no-build') {
    if (dir && !fs.existsSync(path.join(dir, 'src')) && fs.existsSync(path.join(dir, 'server.js'))) return null;
    return 'src';
  }
  if (profile === 'go-embed') return 'internal';
  return null;
}

function scanPublic(publicDir, relBase, profile, project) {
  const stack = [{ abs: publicDir, rel: '' }];
  while (stack.length) {
    const { abs, rel } = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      push('warn', 'layout-public-unreadable', project, `${relBase}/${rel || ''} 读不到：${error.message}`);
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      const relPath = rel ? `${rel}/${name}` : name;
      if (entry.isDirectory()) {
        if (FORBIDDEN_DIRS.has(name.toLowerCase())) {
          push('error', 'layout-public-forbidden-dir', project,
            `${relBase}/${relPath} 是构建产物或依赖目录（零构建前提不允许进 public/）`);
          continue;
        }
        if (rel.split('/').length >= 8) continue;
        stack.push({ abs: path.join(abs, name), rel: relPath });
        continue;
      }
      if (name.toLowerCase() === 'embed.go') {
        if (profile !== 'go-embed') {
          push('warn', 'layout-embed-orphan', project, `${relBase}/${relPath} 存在但 profile 不是 go-embed`);
        }
        continue;
      }
      const ext = path.extname(name).toLowerCase();
      if (FORBIDDEN.some((re) => re.test(name))) {
        push('error', 'layout-public-forbidden-file', project,
          `${relBase}/${relPath} 属于密钥/备份/日志/库文件，不能出现在暴露目录`);
        continue;
      }
      if (!ext) {
        // LICENSE / NOTICE / README 这类纯文本无扩展名，pdfjs 的 standard_fonts 与 cmaps 里就有
        if (/^(license|licence|notice|authors|readme|copying)([._-].*)?$/i.test(name)) continue;
        push('warn', 'layout-public-unknown-ext', project, `${relBase}/${relPath} 无扩展名，请确认可公开`);
        continue;
      }
      if (!PUBLIC_EXT.has(ext)) {
        push(ext === '.go' ? 'error' : 'warn', 'layout-public-ext', project,
          `${relBase}/${relPath} 扩展名 ${ext} 不在白名单（只允许静态资源与 embed.go）`);
      }
    }
  }
}

function envKeys(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return new Set([...text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]));
  } catch {
    return null;
  }
}

function checkProject(project) {
  const { dir, name, card } = project;
  const appFile = path.join(dir, 'config', 'app.json');
  const app = readJson(appFile);
  const board = app && typeof app.board === 'object' && app.board ? app.board : null;
  const profile = (board && board.profile) || inferProfile(dir);

  // 1. 工程自述
  if (!app) {
    push('warn', 'layout-app-json-missing', name, '缺 config/app.json（工程自述：name / title / board）');
  } else {
    if (typeof app.name !== 'string' || !app.name.trim()) {
      push('warn', 'layout-app-name-missing', name, 'config/app.json 缺 name（应等于目录名）');
    } else if (app.name.trim() !== name) {
      push('warn', 'layout-app-name-mismatch', name, `config/app.json 的 name=${app.name}，与目录名 ${name} 不一致`);
    }
    if (typeof app.title !== 'string' || !app.title.trim()) {
      push('warn', 'layout-app-title-missing', name, 'config/app.json 缺 title（浏览器标签真源）');
    }
    if (!board) {
      push('warn', 'layout-board-missing', name, '未声明 board 段（portKey / start / logs 无法与卡片对账）');
    }
    // 1b. 能力清单对账：board.capabilities 声明的路径必须真实存在（发现侧按它读，指空即断供）
    if (board && board.capabilities && typeof board.capabilities === 'object') {
      const capPaths = [];
      const collect = (value) => {
        if (typeof value === 'string' && value.trim()) capPaths.push(value.trim());
        else if (value && typeof value === 'object') Object.values(value).forEach(collect);
      };
      collect(board.capabilities);
      for (const rel of capPaths) {
        if (!fs.existsSync(path.join(dir, rel))) {
          push('warn', 'layout-capabilities-path-missing', name, `board.capabilities 声明的路径不存在：${rel}`);
        }
      }
    }
  }

  // 2. 前端资源根 + 安全断言
  const pubRel = expectedPublic(profile, board, dir);
  if (pubRel) {
    const pubDir = path.join(dir, pubRel);
    if (!fs.existsSync(pubDir)) {
      const candidates = publicCandidatesOf(profile);
      const hint = candidates.length > 1 ? `：${candidates.map((rel) => `${rel}/`).join(' 或 ')}` : '';
      push('error', 'layout-public-missing', name, `${pubRel}/ 不存在（profile=${profile} 要求有前端资源根${hint}）`);
    } else {
      scanPublic(pubDir, pubRel, profile, name);
    }
  } else if ((profile === 'python' || profile === 'sdk-only') && !board) {
    push('warn', 'layout-public-undeclared', name, `${profile} 工程应显式声明 board.public: null（表示无前端资源）`);
  }

  // 3. 后端源码根 + 互斥目录
  const srcRel = expectedSrc(profile, board, dir);
  if (srcRel && !fs.existsSync(path.join(dir, srcRel))) {
    push('warn', 'layout-src-missing', name, `${srcRel}/ 不存在（profile=${profile} 的后端源码根）`);
  }
  if (fs.existsSync(path.join(dir, 'src')) && fs.existsSync(path.join(dir, 'server'))) {
    push('error', 'layout-src-server-conflict', name, 'src/ 与 server/ 并存（契约不引入 server/）');
  }
  const staticAndFront = ['public', 'web'].filter((rel) => fs.existsSync(path.join(dir, rel)));
  if (fs.existsSync(path.join(dir, 'static')) && staticAndFront.length) {
    push('error', 'layout-public-static-conflict', name, `static/ 与 ${staticAndFront.join(' / ')}/ 并存（static 只用于 URL 前缀）`);
  }

  // 4. 端口与 .env
  const spec = card.port || {};
  const envRel = (board && board.env) || '.env';
  const envFile = path.join(dir, envRel);
  const hasEnv = fs.existsSync(envFile);
  if (spec.file) {
    const portFile = path.resolve(spec.file);
    if (!fs.existsSync(portFile)) {
      push('error', 'layout-port-file-missing', name, `服务卡登记的 port.file 不存在：${spec.file}`);
    } else if (!isInside(portFile, dir)) {
      push('info', 'layout-port-file-external', name, `port.file 指向工程外：${spec.file}`);
    }
  } else if (!hasEnv && !(board && board.portSource)) {
    // 没有 .env 本身不是问题：Mq / DingTalkService 这类端口真源在卡片 port.value，
    // 只要 board.portSource 写明了出处就不该再提示"缺说明"
    push('info', 'layout-env-absent', name, `无 ${envRel}，也没写 board.portSource（端口真源应在 .env 或显式说明）`);
  }
  if (hasEnv && !fs.existsSync(`${envFile}.example`)) {
    push('warn', 'layout-env-example-missing', name, `缺 ${envRel}.example（键与 .env 对齐，值留空）`);
  }
  const portKey = (board && board.portKey) || spec.key || '';
  const portSource = board && board.portSource;
  if (!portKey && !portSource) {
    push('warn', 'layout-port-source-missing', name,
      '没有端口真源声明（board.portKey / board.portSource / 卡片 port.key 至少一处）');
  } else if (portKey && hasEnv) {
    const keys = envKeys(envFile);
    if (keys && !keys.has(portKey)) {
      push('warn', 'layout-port-key-absent', name, `${envRel} 里没有 ${portKey}`);
    }
  }

  // 5. 启动脚本
  const startScript = card.control && card.control.start && card.control.start.script;
  if (startScript) {
    const startAbs = path.resolve(startScript);
    if (!fs.existsSync(startAbs)) {
      push('error', 'layout-start-missing', name, `服务卡登记的启动脚本不存在：${startScript}`);
    } else if (board && board.start) {
      const rel = path.relative(dir, startAbs).replace(/\\/g, '/');
      const expect = rel && !rel.startsWith('..') ? rel : path.basename(startScript);
      if (expect !== board.start) {
        push('warn', 'layout-start-mismatch', name, `卡片启动脚本 ${expect} 与 board.start=${board.start} 不一致`);
      }
    } else if (!board) {
      push('info', 'layout-start-unregistered', name, `启动脚本 ${path.basename(startScript)} 未登记进 board.start`);
    }
  }

  // 6. 日志：**目录**是真源，级别文件按需生成
  // 三档分级（access / info / error）里 error.log 没有错误就不会被创建，这类"还没写出来"
  // 不是配置问题（以前记 info，逼得人去造 0 字节占位文件）。真正要抓的是**声明指到了错的目录**：
  // 目录在 = 声明可信、只是这一级还没触发；目录都不在 = 声明的落点和工程实际写入位置不符。
  const logs = Array.isArray(card.logs) ? card.logs : [];
  const logPaths = [];
  for (const item of logs) {
    if (!item || typeof item !== 'object' || !item.path) continue;
    const logAbs = path.resolve(item.path);
    logPaths.push(path.basename(logAbs));
    if (fs.existsSync(logAbs)) continue;
    const logDir = path.dirname(logAbs);
    if (!fs.existsSync(logDir)) {
      push('warn', 'layout-log-dir-missing', name,
        `日志目录不存在：${logDir}（${path.basename(logAbs)} 的声明落点与工程实际写入目录不符？）`);
    }
  }
  if (board && Array.isArray(board.logs)) {
    const declared = new Set(board.logs.map((p) => path.basename(String(p))));
    for (const p of logPaths) {
      if (!declared.has(p)) push('info', 'layout-log-undeclared', name, `日志 ${p} 未登记进 board.logs`);
    }
  }

  // 7. 依赖清单
  for (const item of Array.isArray(card.dependencyFiles) ? card.dependencyFiles : []) {
    if (item && item.file && !fs.existsSync(path.resolve(item.file))) {
      push('warn', 'layout-manifest-missing', name, `依赖清单不存在：${item.file}`);
    }
  }

  // 8. MCP 外壳
  const mcpArgs = card.mcp && Array.isArray(card.mcp.args) ? card.mcp.args : [];
  for (const arg of mcpArgs) {
    if (typeof arg !== 'string' || !arg) continue;
    if (/\.(js|mjs|cjs|py|exe)$/i.test(arg) && !fs.existsSync(path.resolve(arg))) {
      push('warn', 'layout-mcp-missing', name, `MCP 入口不存在：${arg}`);
    }
  }

  // 9. board 与卡片对账（P2 才强制；这里只提示）
  if (board) {
    if (board.id && board.id !== card.id) {
      push('warn', 'layout-id-mismatch', name, `board.id=${board.id} 与服务卡 id=${card.id} 不一致`);
    }
    if (board.portKey && spec.key && board.portKey !== spec.key) {
      push('warn', 'layout-portkey-mismatch', name, `board.portKey=${board.portKey} 与卡片 port.key=${spec.key} 不一致`);
    }
  }
}

/**
 * 工作区外目录（{{ENV_ROOT}}\* 第三方软件、{{ASSETS_ROOT}}\* 研发资产）的轻量契约。
 * 只校看板真的会用到的东西：端口真源、启停脚本、日志目录。
 * 由平台自身静态托管的资产卡（asset=true + 完整 webPath）没有独立端口，不要求端口真源。
 * 不要求 config/app.json / public/ / README——往 MySQL 的 bin 目录塞这些既不合理也没人维护。
 */
function checkEnvProject(project) {
  const { name, card } = project;
  const spec = card.port || {};
  const hasPort = Number.isInteger(spec.value) || (spec.file && spec.key);
  const hostedAsset = Boolean(card.asset) && /^https?:\/\//i.test(String(card.webPath || '').trim());
  if (!hasPort && !hostedAsset) {
    push('error', 'layout-env-port-missing', name, '环境卡没有端口真源（port.value 或 port.file + port.key）');
  }
  if (spec.file && !fs.existsSync(path.resolve(spec.file))) {
    push('error', 'layout-env-port-file-missing', name, `port.file 不存在：${spec.file}`);
  }
  for (const action of ['start', 'stop', 'restart']) {
    const step = card.control && card.control[action];
    if (!step || typeof step !== 'object' || !step.script) continue;
    if (!fs.existsSync(path.resolve(step.script))) {
      push('error', 'layout-env-script-missing', name, `control.${action}.script 不存在：${step.script}`);
    }
  }
  for (const item of Array.isArray(card.logs) ? card.logs : []) {
    if (!item || !item.path) continue;
    const parent = path.dirname(path.resolve(item.path));
    if (!fs.existsSync(parent)) {
      push('warn', 'layout-env-log-dir-missing', name, `日志目录不存在：${parent}`);
    }
  }
}

/** 从服务卡推断 board 段（P1 用；生成后仍需人工校对例外工程） */
function inferBoard(input, dir, profile) {
  const card = paths.normalizeRaw(input);
  const board = {};
  const spec = card.port || {};
  if (spec.file) {
    const rel = path.relative(dir, path.resolve(spec.file)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && rel !== '.env') board.env = rel;
  }
  if (spec.key) board.portKey = spec.key;
  if (!spec.file && !spec.key && Number.isInteger(spec.value)) {
    board.portSource = `固定 ${spec.value}（服务卡 port.value）`;
  }
  const start = card.control && card.control.start && card.control.start.script;
  if (start) {
    const rel = path.relative(dir, path.resolve(start)).replace(/\\/g, '/');
    board.start = rel && !rel.startsWith('..') ? rel : path.basename(start);
  }
  const logs = (Array.isArray(card.logs) ? card.logs : [])
    .filter((l) => l && l.path)
    .map((l) => {
      const rel = path.relative(dir, path.resolve(l.path)).replace(/\\/g, '/');
      return rel.startsWith('..') ? null : rel;
    })
    .filter(Boolean);
  if (logs.length) board.logs = logs;

  // 前端根是 public/ 或 web/ 都算标准位置，不用登记；都没有才给"无前端资源"的工程写 null
  const hasPublic = publicCandidatesOf(profile).some((rel) => fs.existsSync(path.join(dir, rel)));
  if (!hasPublic && ['python', 'sdk-only', 'node-no-build'].includes(profile)) board.public = null;
  return board;
}

/** 在 JSON 文本末尾插入 board 段，其余内容保持原样（避免整份文件被重排） */
function insertBoardText(text, board) {
  const idx = text.lastIndexOf('}');
  if (idx < 0) return null;
  const body = JSON.stringify(board, null, 2)
    .split('\n')
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join('\n');
  const head = text.slice(0, idx).replace(/\s*$/, '');
  const tail = text.slice(idx);
  return `${head},\n  "board": ${body}\n${tail}`;
}

const cache = { key: '', at: 0, value: null };

/**
 * 扫全部（或指定）工程。
 * @param {Array<object>} cards 原始服务卡
 * @param {{projectsRoot?: string, only?: string, ttl?: number}} options
 * @returns {{projectsRoot: string, checked: number, skipped: Array, findings: Array}}
 */
function scan(cards, options = {}) {
  const projectsRoot = options.projectsRoot || projectsRootOf();
  const only = (options.only || '').toLowerCase();
  const ttl = Number.isFinite(options.ttl) ? options.ttl : TTL_MS;
  const key = `${projectsRoot}|${only}|${cards.map((c) => `${c.id}:${c.workDir || ''}:${c.model ? 1 : 0}`).join(',')}`;
  const now = Date.now();
  if (ttl > 0 && cache.key === key && now - cache.at < ttl) return cache.value;

  const findings = [];
  const skipped = [];
  sink = findings;
  let checked = 0;
  try {
    // 与 catalog 同口径：服务卡可以是相对路径，先归一化成绝对再检查
    const normalized = (Array.isArray(cards) ? cards : [])
      .map((card) => paths.normalizeRaw(card, projectsRoot));
    const projects = groupProjects(normalized, projectsRoot, skipped);
    for (const project of projects.values()) {
      if (only && project.name.toLowerCase() !== only && String(project.card.id).toLowerCase() !== only) continue;
      if (project.envHosted) checkEnvProject(project);
      else checkProject(project);
      checked += 1;
    }
  } finally {
    sink = null;
  }

  const value = { projectsRoot, checked, skipped, findings };
  if (ttl > 0) {
    cache.key = key;
    cache.at = now;
    cache.value = value;
  }
  return value;
}

module.exports = {
  scan,
  groupProjects,
  inferProfile,
  inferBoard,
  insertBoardText,
  expectedPublic,
  expectedSrc,
  PUBLIC_EXT,
  FORBIDDEN,
  FORBIDDEN_DIRS,
  DEFAULT_ROOT,
  TTL_MS,
};
