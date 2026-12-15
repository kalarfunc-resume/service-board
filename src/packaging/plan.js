'use strict';

/**
 * 「打包为应用」计划（plan）：把一张服务卡 + 它的依赖闭包，翻译成一份可迁移的安装清单。
 *
 * 这里只做**判定与改写**，不碰文件复制（`files.js`）、不生成安装包（`build.js`）。
 * 三件事必须在这里一次说清，后面所有步骤都照这份计划执行：
 *
 *  1. **谁能被打包**：模型卡（网关裁决）、运行环境（WSL / Node / ADB）、
 *     工程目录在 `{{PROJECTS_ROOT}}` 之外的二进制（MySQL / Redis / Nginx）都不打包。
 *     判定失败的服务不静默丢弃，进 `excluded` 并注明理由与"谁依赖它"。
 *  2. **端口怎么迁移**：`.env` 里的端口是契约（各工程都这么写），安装时按它重新分配；
 *     写死的 `port.value` 只能保留并在冲突时告警。
 *  3. **卡片怎么改写**：安装后服务在 `services/<id>`，所有路径改成相对工程根的形式，
 *     依赖只留被打包的服务（外部依赖在说明里如实列出，不假装它还在）。
 *
 * 计划对象只在服务端流转（含原始卡片），接口预览会经 `previewOf()` 去掉卡片正文。
 */

const fs = require('node:fs');
const path = require('node:path');

const catalog = require('../services/catalog');
const paths = require('../services/paths');
const files = require('./files');
const modelEngines = require('./engines');

const MODEL_KINDS = new Set(['llm', 'worker', 'model', 'image']);
const RUNTIME_KINDS = new Set(['env', 'node']);
const RUNTIME_PROBES = new Set(['wsl', 'node', 'adb']);

/** 网关类服务不进包：它的能力由包内模型引擎 + 本地路由替代 */
function isGatewayService(service) {
  return Boolean(service) && (service.kind === 'gateway' || service.id === 'ModelGateWay');
}

/** 把请求里的 models 收拾成 { serviceId: [modelId] }；非法键留给 engines.collect 报 */
function normalizeSelection(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [serviceId, value] of Object.entries(raw)) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const ids = [...new Set(list.map((item) => String(item || '').trim()).filter(Boolean))];
    if (ids.length) out[serviceId] = ids;
  }
  return out;
}

/** 实际勾选结果（按服务汇总）：预览与安装脚本都读这一份，避免前端自己再算一次 */
function selectedByServiceOf(enginePlan) {
  const out = {};
  for (const engine of enginePlan.engines) {
    for (const consumer of engine.consumers) {
      if (!out[consumer.service]) out[consumer.service] = [];
      for (const modelId of consumer.models || []) {
        if (!out[consumer.service].includes(modelId)) out[consumer.service].push(modelId);
      }
    }
  }
  return out;
}

class PackError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function isInside(target, root) {
  if (!target || !root) return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 绝对路径 → 相对 root 的 `./` 形式；不在 root 内返回 null */
function relInside(target, root) {
  if (!paths.isAbsoluteLike(target)) return target;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return `./${rel.replace(/\\/g, '/')}`;
}

function sanitizeVersion(value) {
  const text = String(value || '').trim();
  if (!text) return '1.0.0';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(text)) {
    throw new PackError('版本号只能包含字母、数字、点、下划线和短横线（1~32 个字符）');
  }
  return text;
}

function sanitizeAppName(value, fallback) {
  const text = String(value || '').trim() || String(fallback || '').trim();
  // 桌面快捷方式名就是文件名：Windows 不允许 \ / : * ? " < > |
  return text.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '应用';
}

/** 文件名用：只留安全字符，保证 zip 与桌面快捷方式不会因特殊字符失败 */
function slugOf(id, version) {
  const safe = String(id).replace(/[^A-Za-z0-9._-]/g, '-');
  return `${safe}-${version}`;
}

function readRawCard(id) {
  try {
    const file = path.join(catalog.SERVICES_DIR, `${id}.json`);
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function hasFile(dir, name) {
  try {
    return fs.statSync(path.join(dir, name)).isFile();
  } catch {
    return false;
  }
}

/** 运行形态：决定安装脚本装什么依赖 */
function runtimeOf(workDir) {
  const has = (name) => hasFile(workDir, name);
  if (has('package.json')) {
    return { runtime: 'node', nodeRoot: '', packageJson: true };
  }
  if (has('requirements.txt') || has('pyproject.toml')) {
    return {
      runtime: 'python',
      requirements: has('requirements.txt') ? 'requirements.txt' : '',
      pyproject: has('pyproject.toml'),
    };
  }
  if (has('go.mod')) {
    return { runtime: 'go', goMod: true };
  }
  // android-subservice（ScanVault）：Web 端在 web/ 下
  const web = path.join(workDir, 'web');
  if (hasFile(web, 'package.json')) {
    return { runtime: 'node', nodeRoot: 'web', packageJson: true };
  }
  return { runtime: 'script' };
}

/** 端口契约：只认服务卡自己的 port（指向别的服务的 extraFields 不代分配） */
function portSpecOf(service, workDir, warnings) {
  const envPorts = [];
  const fixedPorts = [];
  const spec = service.portSpec || {};

  if (Number.isInteger(spec.value)) {
    fixedPorts.push({ label: spec.label || '端口', value: spec.value });
  } else if (spec.file && spec.key) {
    const rel = relInside(spec.file, workDir);
    if (!rel || rel === '.') {
      warnings.push(`端口文件 ${spec.file} 不在工程目录内，安装时无法自动分配（会沿用原端口）`);
    } else {
      envPorts.push({
        envFile: rel.replace(/^\.\//, ''),
        key: String(spec.key),
        label: spec.label || String(spec.key),
        preferred: service.port || (Number.isInteger(spec.fallback) ? spec.fallback : 0),
      });
    }
  }
  return { envPorts, fixedPorts };
}

function envExampleOf(workDir, envPorts, runtime) {
  const dirs = new Set();
  for (const port of envPorts) {
    dirs.add(path.dirname(path.join(workDir, port.envFile)));
  }
  if (runtime.nodeRoot) dirs.add(path.join(workDir, runtime.nodeRoot));
  dirs.add(workDir);
  for (const dir of dirs) {
    const file = path.join(dir, '.env.example');
    if (fs.existsSync(file)) {
      return path.relative(workDir, file).replace(/\\/g, '/');
    }
  }
  return '';
}

/**
 * 单张卡能不能迁移。返回 null = 可以；否则返回给人看的理由。
 * 判定要早、要具体：一个依赖被排除，用户需要知道是"模型""运行环境"还是"路径在工程外"。
 */
function reasonUnpackable(service, projectsRoot) {
  if (service.dynamic) return '运行期登记卡（模型 / 外部引擎）不可迁移';
  if (service.model || MODEL_KINDS.has(service.kind)) return '模型卡由模型网关裁决，不可作为独立应用打包';
  if (RUNTIME_KINDS.has(service.kind) || RUNTIME_PROBES.has(service.probeType)) {
    return '运行环境 / 外设卡（WSL / Node / ADB）不可迁移';
  }
  if (service.planned) return '规划中的服务没有可运行的工程';
  if (!service.workDir) return '服务卡没有登记 workDir';
  if (!isInside(service.workDir, projectsRoot)) {
    return `工程目录在 ${projectsRoot} 之外（环境类二进制），不做应用打包`;
  }
  if (!fs.existsSync(service.workDir)) return '工程目录不存在';
  const start = service.control && service.control.start && service.control.start.script;
  if (!start) return '没有 control.start.script，迁移后无法一键运行';
  if (!isInside(start, service.workDir)) return '启动脚本不在工程目录内，复制后会指向旧机器';
  return null;
}

/** 依赖闭包：强依赖总是带上；弱依赖（dependsOn）按 includeWeak 决定 */
function closureOf(list, targetId, includeWeak) {
  const byId = new Map(list.map((service) => [service.id, service]));
  const out = new Map();
  const stack = [targetId];
  while (stack.length) {
    const id = stack.pop();
    if (!id || out.has(id)) continue;
    const service = byId.get(id);
    if (!service) continue;
    out.set(id, service);
    for (const dep of service.requires || []) stack.push(dep);
    if (includeWeak) {
      for (const dep of service.dependsOn || []) stack.push(dep);
    }
  }
  return out;
}

/** 只保留打包进来的边；被排除的外部依赖如实记账 */
function edgeIds(raw, included, excludedNotes, ownerId) {
  const keep = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = typeof item === 'string' ? item.trim() : (item && typeof item.id === 'string' ? item.id.trim() : '');
    if (!id) continue;
    if (included.has(id)) keep.push(item);
    else if (!excludedNotes.some((note) => note.id === id)) {
      excludedNotes.push({ id, from: ownerId });
    }
  }
  return keep;
}

function rewriteControl(rawControl, workDir, id, warnings) {
  if (!rawControl || typeof rawControl !== 'object' || Array.isArray(rawControl)) return rawControl;
  const control = JSON.parse(JSON.stringify(rawControl));
  for (const action of ['start', 'stop', 'restart']) {
    const spec = control[action];
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) continue;
    if (typeof spec.script === 'string' && spec.script.trim()) {
      const rel = relInside(spec.script, workDir);
      if (!rel) {
        warnings.push(`control.${action}.script 指向工程外（${spec.script}），已从迁移卡片中移除`);
        delete control[action];
        continue;
      }
      spec.script = rel;
    }
    if (typeof spec.cwd === 'string' && spec.cwd.trim()) {
      const rel = relInside(spec.cwd, workDir);
      if (rel) spec.cwd = rel;
      else {
        delete spec.cwd;
        warnings.push(`control.${action}.cwd 指向工程外，已移除（安装后用服务目录作工作目录）`);
      }
    }
    if (Array.isArray(spec.args)) {
      spec.args = spec.args.map((arg) => {
        if (typeof arg !== 'string' || !paths.isAbsoluteLike(arg)) return arg;
        return relInside(arg, workDir) || arg;
      });
    }
  }
  return Object.keys(control).length ? control : undefined;
}

function rewriteLogs(rawLogs, workDir, included, id, warnings) {
  const out = [];
  for (const item of Array.isArray(rawLogs) ? rawLogs : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.service) {
      if (included.has(item.service)) {
        out.push(item.label ? { service: item.service, label: item.label } : { service: item.service });
      } else {
        warnings.push(`日志引用了未打包的服务「${item.service}」，已移除`);
      }
      continue;
    }
    if (typeof item.path !== 'string' || !item.path.trim()) continue;
    if (!paths.isAbsoluteLike(item.path)) {
      out.push({ ...item });
      continue;
    }
    const rel = relInside(item.path, workDir);
    if (rel) out.push({ ...item, path: rel });
    else warnings.push(`日志路径在工程外（${item.path}），已移除`);
  }
  return out;
}

/**
 * 自由文本字段（desc / startHint）里的旧机器绝对路径。
 * 这类文字经常写成「通知服务（8780，{{PROJECTS_ROOT}}\NotifyService）」或
 * 「cd {{PROJECTS_ROOT}}\HomeScan\web; .\run-homescan-web.ps1」，
 * 装了包之后那个目录在新机器上并不存在，换成本包内的相对路径才说得通。
 */
function scrubWorkDirText(text, workDir, replacement) {
  if (typeof text !== 'string' || !text || !workDir) return text;
  const variants = new Set([workDir, workDir.replace(/\\/g, '/')]);
  let out = text;
  for (const variant of variants) {
    if (variant) out = out.split(variant).join(replacement);
  }
  return out;
}

/**
 * 产出安装后供阉割版看板读取的服务卡。
 * 路径一律相对：`workDir` 相对 projectsRoot，其余字段相对 workDir（与 `paths.js` 的解析口径一致）。
 */
function rewriteCard(raw, service, included, ports, notes, engineKinds, replaced) {
  const card = JSON.parse(JSON.stringify(raw || {}));
  const id = service.id;
  const workDir = service.workDir;
  delete card.dynamic;
  delete card.owner;
  delete card.extraFields;
  delete card.linked;
  delete card.androidPackage;
  delete card.adbSerial;
  delete card.planned;

  card.id = id;
  card.workDir = `./${id}`;

  if (ports.envPorts.length) {
    const port = ports.envPorts[0];
    card.port = {
      file: `./${port.envFile}`,
      key: port.key,
      label: port.label,
    };
    if (Number.isInteger(port.preferred) && port.preferred > 0) card.port.fallback = port.preferred;
  } else if (ports.fixedPorts.length) {
    card.port = { value: ports.fixedPorts[0].value, label: ports.fixedPorts[0].label };
  } else {
    delete card.port;
  }

  const logs = rewriteLogs(raw.logs, workDir, included, id, notes);
  if (logs.length) card.logs = logs;
  else delete card.logs;

  const control = rewriteControl(raw.control, workDir, id, notes);
  if (control) card.control = control;
  else delete card.control;

  if (Array.isArray(raw.dependencyFiles)) {
    const kept = [];
    for (const item of raw.dependencyFiles) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.file !== 'string' || !item.file.trim()) continue;
      if (!paths.isAbsoluteLike(item.file)) { kept.push(item); continue; }
      const rel = relInside(item.file, workDir);
      if (rel) kept.push({ ...item, file: rel });
      else notes.push(`依赖清单 ${item.file} 在工程外，已从迁移卡片中移除`);
    }
    if (kept.length) card.dependencyFiles = kept;
    else delete card.dependencyFiles;
  }

  // 被包内引擎替代的网关不是"缺失的外部依赖"：从边里直接删掉，不进 notes.external
  const replacedIds = new Set((replaced || []).map((item) => item.id));
  for (const field of ['dependsOn', 'requires', 'related']) {
    if (!Array.isArray(raw[field])) continue;
    const kept = edgeIds(raw[field], included, notes.external, id)
      .filter((item) => {
        const edgeId = typeof item === 'string' ? item.trim() : (item && item.id);
        return !replacedIds.has(edgeId);
      });
    if (kept.length) card[field] = kept;
    else delete card[field];
  }

  // 模型穿透：网关不进包，needs 里的能力改由包内引擎提供
  if (raw.needs && raw.needs.length) {
    notes.push('needs：模型网关不随包；已按能力卡声明把选中的模型打成包内引擎（Windows worker / WSL 单元），'
      + '消费者仍连本机路由，不再经过 ModelGateWay');
  }
  if (engineKinds && engineKinds.size) {
    const kinds = [...engineKinds].join(' / ');
    const suffix = `（迁移版：${kinds} 由包内模型引擎提供，安装时自动拉起，不依赖 ModelGateWay）`;
    card.desc = `${String(raw.desc || '').trim()}${suffix}`;
  }
  // 描述里常写着源机器的工程绝对路径，装的机器上那是别人的目录
  if (typeof card.desc === 'string') card.desc = scrubWorkDirText(card.desc, workDir, `./${id}`);
  if (raw.mcp) notes.push('MCP 声明未迁移：命令与参数指向旧机器路径，安装后可手工补');
  if (raw.tasks && raw.tasks.length) notes.push('计划任务未迁移：请在新机器的任务计划程序中重新注册');
  if (raw.warmup) notes.push('预热配置未迁移：它依赖旧机器的网关或模型');
  for (const field of ['needs', 'mcp', 'tasks', 'warmup']) delete card[field];

  if (card.installPath) card.installPath = `services/${id}`;
  if (typeof card.startHint === 'string' && card.startHint) {
    if (paths.isAbsoluteLike(card.startHint)) {
      // 纯路径：按卡片口径改成相对 workDir；指向工程外（外部工具）就原样留着
      const rel = relInside(card.startHint, workDir);
      if (rel) card.startHint = rel;
    } else {
      // 命令行 / 说明文字：只把本工程的旧绝对路径换成包内相对路径
      card.startHint = scrubWorkDirText(card.startHint, workDir, `./${id}`);
    }
  }
  return card;
}

/**
 * Python 工程是否依赖工程内的虚拟环境。
 * 打包按惯例排除 `.venv`（不可跨机复制），安装时要在同一路径重建，
 * 所以这里从启动脚本里认出它到底用 `.venv` 还是 `venv`。
 */
function venvDirOf(service) {
  const script = service.control && service.control.start && service.control.start.script;
  if (!script) return '';
  let text = '';
  try {
    text = fs.readFileSync(script, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
  const match = text.match(/(?:^|[\\/"'\s])(\.?venv)[\\/]+Scripts[\\/]+python/i);
  return match ? match[1] : '';
}

/** 估算体积（预览与进度分母共用） */
async function estimateService(service, options) {
  try {
    return await files.estimateTree(service.workDir, options);
  } catch (error) {
    return { files: 0, bytes: 0, skipped: 0, truncated: false, error: error.message };
  }
}

/**
 * 主入口。
 * @param {{id:string, includeWeak?:boolean, includeEnv?:boolean, bundleDeps?:boolean, includeData?:boolean,
 *          appName?:string, version?:string, boardPort?:number}} input
 */
async function buildPlan(input) {
  const id = String((input && input.id) || '').trim();
  if (!id) throw new PackError('缺少服务 id');
  const all = catalog.services();
  const bucket = all.list.find((service) => service.id === id);
  if (!bucket) throw new PackError(`未知服务「${id}」`, 404);

  const includeWeak = Boolean(input.includeWeak);
  // includeEnv 必须同时满足「调用方要」+「本机显式放行」：.env 里是网关 Token / 数据库口令，
  // 打包结果是一个能下载的 zip，默认口径只能是"永不包含"。
  const includeEnv = Boolean(input.includeEnv) && files.envInPackageAllowed();
  const bundleDeps = Boolean(input.bundleDeps);
  const includeData = Boolean(input.includeData);
  const version = sanitizeVersion(input.version);
  const appName = sanitizeAppName(input.appName, bucket.name);
  const boardPort = Number.parseInt(input.boardPort, 10);
  const projectsRoot = paths.projectsRoot();

  const targetReason = reasonUnpackable(bucket, projectsRoot);
  if (targetReason) throw new PackError(`「${bucket.name}」不能打包为应用：${targetReason}`);

  if (isGatewayService(bucket)) {
    throw new PackError('模型网关本身不打包为应用：网关的能力由包内 worker / WSL 引擎替代，'
      + '请对具体业务服务（如票据台账、知识库）打包');
  }

  const candidates = closureOf(all.list, id, includeWeak);
  const included = new Map();
  const excluded = [];
  // 网关类服务不进 included：它的能力由包内引擎 + router 替代（不是"缺失的外部依赖"）
  const replaced = [];
  const warnings = [];

  for (const service of candidates.values()) {
    if (isGatewayService(service)) {
      replaced.push({
        id: service.id,
        name: service.name,
        reason: '模型网关不随包：能力由包内 worker / WSL 引擎与本地路由替代',
        requiredBy: [...candidates.values()]
          .filter((other) => [...(other.requires || []), ...(other.dependsOn || [])].includes(service.id))
          .map((other) => other.id),
      });
      continue;
    }
    const reason = reasonUnpackable(service, projectsRoot);
    if (reason) {
      excluded.push({
        id: service.id,
        name: service.name,
        kind: service.kind,
        reason,
        requiredBy: [...candidates.values()]
          .filter((other) => [...(other.requires || []), ...(other.dependsOn || [])].includes(service.id))
          .map((other) => other.id),
      });
      continue;
    }
    included.set(service.id, service);
  }

  if (!included.has(id)) throw new PackError(`「${bucket.name}」自身不满足打包条件`);

  // 模型引擎闭包：按各服务的能力卡声明 + 勾选，收集 worker 代码、WSL 单元与权重。
  // 这是"不打包网关、只打包引擎"的落点——CPU/GPU 计算都在包里，安装后不依赖 ModelGateWay。
  let enginePlan;
  try {
    enginePlan = modelEngines.collect({
      services: [...included.values()],
      all: all.list,
      selected: normalizeSelection(input.models),
      distro: String(input.distro || 'Ubuntu'),
    });
  } catch (error) {
    throw new PackError(error.message);
  }

  const engineKindsByService = new Map();
  for (const engine of enginePlan.engines) {
    for (const consumer of engine.consumers) {
      if (!engineKindsByService.has(consumer.service)) engineKindsByService.set(consumer.service, new Set());
      for (const capability of engine.capabilities) {
        engineKindsByService.get(consumer.service).add(String(capability).toUpperCase());
      }
    }
  }

  const infos = [];
  const cards = {};
  let totalFiles = 0;
  let totalBytes = 0;

  for (const service of included.values()) {
    // notes 是数组，external 额外挂一份"被丢掉的依赖边"，两种情况都要在预览里说清楚
    const notes = [];
    notes.external = [];
    const serviceWarnings = [];
    const ports = portSpecOf(service, service.workDir, serviceWarnings);
    const runtime = runtimeOf(service.workDir);
    const venv = runtime.runtime === 'python' ? venvDirOf(service) : '';
    const raw = readRawCard(service.id);
    if (!raw) {
      throw new PackError(`读不到服务卡文件：data/services/${service.id}.json`, 500);
    }
    const card = rewriteCard(raw, service, included, ports, notes, engineKindsByService.get(service.id), replaced);
    cards[service.id] = card;
    serviceWarnings.push(...notes);

    const startScript = service.control.start.script;
    const startRel = relInside(startScript, service.workDir) || startScript;
    const envExample = envExampleOf(service.workDir, ports.envPorts, runtime);
    if (!envExample && ports.envPorts.length && !includeEnv) {
      serviceWarnings.push('没有 .env.example：安装时会新建只含端口键的 .env，其余密钥需要手工补');
    }
    if (ports.envPorts.length === 0 && ports.fixedPorts.length === 0) {
      serviceWarnings.push('没有登记端口来源，安装后不会分配端口');
    }
    // 外部依赖统一在 plan.excluded 里交代（含 requiredBy），这里不再逐条重复
    if (runtime.runtime === 'python') {
      serviceWarnings.push(venv
        ? `Python 依赖在目标机器上安装（需要 python 与网络）；${venv} 不随包，安装时会在工程目录重建并 pip install`
        : 'Python 依赖在目标机器上安装（需要 python 与网络）；虚拟环境不随包复制');
    }
    if (runtime.runtime === 'go') {
      serviceWarnings.push('Go 工程不随包构建：请确认工程目录内有可执行文件，否则需在目标机器上 go build');
    }
    if (runtime.runtime === 'script' || runtime.runtime === 'go') {
      serviceWarnings.push('未识别运行形态：安装脚本不会自动装依赖，请确认启动脚本能在新机器上直接运行');
    }

    const estimate = await estimateService(service, {
      includeEnv,
      bundleDeps,
      includeData,
      maxFileMB: files.MAX_FILE_MB,
    });
    totalFiles += estimate.files;
    totalBytes += estimate.bytes;

    infos.push({
      id: service.id,
      name: service.name,
      kind: service.kind,
      layer: service.layer || '',
      runtime: runtime.runtime,
      nodeRoot: runtime.nodeRoot || '',
      packageJson: Boolean(runtime.packageJson),
      requirements: runtime.requirements || '',
      venv,
      pyproject: Boolean(runtime.pyproject),
      goMod: Boolean(runtime.goMod),
      workDir: service.workDir,
      startScript: startRel,
      healthPath: service.healthPath || '',
      webPath: service.webPath || '',
      envExample,
      ports: ports.envPorts,
      fixedPorts: ports.fixedPorts,
      estimate,
      warnings: serviceWarnings,
      bundledNodeModules: bundleDeps && runtime.runtime === 'node' && fs.existsSync(path.join(service.workDir, 'node_modules')),
    });
  }

  // 被排除的依赖去重（同一个 id 可能被多张卡引用）
  const excludedMap = new Map();
  for (const item of excluded) {
    const prev = excludedMap.get(item.id);
    if (!prev) excludedMap.set(item.id, item);
    else prev.requiredBy = [...new Set([...prev.requiredBy, ...item.requiredBy])];
  }

  for (const info of infos) {
    warnings.push(...info.warnings.map((text) => `${info.name}：${text}`));
  }
  for (const item of excludedMap.values()) {
    warnings.push(`未打包「${item.name}」（${item.id}）：${item.reason}`);
  }
  warnings.push(...enginePlan.warnings);
  if (enginePlan.engines.length) {
    const kinds = enginePlan.engines.map((engine) => engine.label).join('、');
    warnings.push(`包内模型引擎：${kinds}；安装后由包内路由统一对外，不再经过 ModelGateWay`);
  }
  if (!includeData) {
    warnings.push('未随包携带业务数据（data/runtime：上传票据、数据库、APK、令牌密钥）；目标机首启自动建空库，'
      + 'OAuth2 客户端需重新创建，APK 需重新发布。整环境搬迁请勾选「随包携带业务数据」');
  }

  return {
    app: {
      id,
      name: appName,
      serviceName: bucket.name,
      title: `${appName} · 运维平台`,
      version,
      slug: slugOf(id, version),
      boardPort: Number.isInteger(boardPort) && boardPort > 0 ? boardPort : 9000,
      projectsRoot,
      distro: enginePlan.distro,
    },
    options: { includeWeak, includeEnv, bundleDeps, includeData },
    services: infos,
    excluded: [...excludedMap.values()],
    replaced,
    engines: enginePlan.engines,
    engineRoutes: enginePlan.routes,
    modelOptions: enginePlan.candidatesByService,
    selectedModels: selectedByServiceOf(enginePlan),
    needsWsl: enginePlan.needsWsl,
    engineBytes: enginePlan.sizeBytes,
    warnings,
    totalFiles,
    totalBytes: totalBytes + enginePlan.sizeBytes,
    cards,
  };
}

/** 预览响应：去掉卡片正文（含路径/脚本内容），只留人需要核对的信息 */
function previewOf(plan) {
  return {
    ok: true,
    app: plan.app,
    options: plan.options,
    services: plan.services,
    excluded: plan.excluded,
    // 被包内引擎替代的网关（不再需要外部提供）
    replaced: plan.replaced || [],
    // 能力卡声明：每张服务卡可勾选的模型（required 不可取消）
    modelOptions: plan.modelOptions || {},
    selectedModels: plan.selectedModels || {},
    // 包内模型引擎：代码 / 运行时 / 权重都随包，安装后由本地路由对外
    engines: (plan.engines || []).map((engine) => ({
      key: engine.key,
      kind: engine.kind,
      kindLabel: modelEngines.ENGINE_KIND_LABEL[engine.kind] || engine.kind,
      label: engine.label,
      models: engine.models,
      capabilities: engine.capabilities,
      port: engine.port,
      unit: engine.unit || '',
      sizeBytes: engine.sizeBytes,
      consumers: engine.consumers.map((item) => item.name || item.service),
      warnings: engine.warnings || [],
    })),
    engineRoutes: plan.engineRoutes || {},
    needsWsl: Boolean(plan.needsWsl),
    engineBytes: plan.engineBytes || 0,
    warnings: plan.warnings,
    totalFiles: plan.totalFiles,
    totalBytes: plan.totalBytes,
    defaultInstallDir: `%LOCALAPPDATA%\\ServiceBoardApps\\${plan.app.id}`,
  };
}

module.exports = {
  PackError,
  buildPlan,
  previewOf,
  reasonUnpackable,
  runtimeOf,
  isInside,
  relInside,
  sanitizeVersion,
  sanitizeAppName,
  slugOf,
};
