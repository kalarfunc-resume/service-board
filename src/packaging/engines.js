'use strict';

/**
 * 「打包为应用」的模型引擎闭包。
 *
 * 背景：服务卡的 `needs` 指向的是 ModelGateWay 的模型，网关本身不进包，
 * 所以安装包必须把**能力本体**带走：worker 代码 + 运行时 + 权重。按运行方式分三类：
 *
 *   win-worker  gateway-worker 切片，Windows 侧 `python -m <module>`，自带 /health
 *   wsl-vllm    wsl-systemd 单元（vLLM），在随包的 WSL 发行版里由 systemd 拉起
 *   wsl-comfyui wsl-systemd 共享引擎（ComfyUI），一套进程承载图象 / 视频 / 换脸 / 超分
 *
 * 包内**不含** ModelGateWay：模型注册、显存准入、控制台都不迁移。消费者原本连
 * 127.0.0.1:8765，安装后由包内的 `runtime/router.js` 承担同一个监听，按路径把请求
 * 分发给对应引擎（见 `routesOf`）。这样消费者的 .env 几乎不用改，包也能独立跑。
 *
 * 本文件只做**判定与清单**，不复制文件、不生成脚本（那是 build.js / install.ps1）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const paths = require('../services/paths');

const ENGINE_KIND = {
  WIN: 'win-worker',
  VLLM: 'wsl-vllm',
  COMFY: 'wsl-comfyui',
};

const ENGINE_KIND_LABEL = {
  'win-worker': 'Windows 独立进程',
  'wsl-vllm': 'WSL · vLLM 单元',
  'wsl-comfyui': 'WSL · ComfyUI 共享引擎',
};

/** WSL 侧运行时目录（模型与 venv 的固定落点，与 ModelGateWay 的约定一致） */
const WSL_PATHS = {
  venv: '/opt/venv',
  venvImg: '/opt/venv-img',
  comfy: '/opt/src/ComfyUI',
  models: '/opt/models',
};

/**
 * 预览用的运行时体积（GiB）。不扫 WSL 目录：UNC 递归 11G / 数万文件会把预览拖到分钟级，
 * 而且 WSL 没启动时还会唤醒发行版。数值来自本机实测：
 * vLLM venv 11G、ComfyUI venv 7.8G + 引擎本体 7.9G（约 16G）。
 */
const WSL_RUNTIME_GIB = { 'wsl-vllm': 11, 'wsl-comfyui': 16 };

/** 能力域 → 路由前缀（包内 router 按最长前缀优先匹配） */
const CAPABILITY_ROUTES = {
  ocr: ['/v1/ocr', '/ocr'],
  asr: ['/v1/audio', '/v1/asr', '/asr'],
  embedding: ['/v1/embeddings', '/v1/embed'],
  reranker: ['/v1/rerank', '/v1/reranking'],
  image: ['/v1/images'],
  video: ['/v1/videos'],
  vision: ['/v1/vision'],
  llm: ['/v1/chat', '/v1/completions', '/v1/models', '/v1/responses'],
};

/** OpenAI 风格的端点要带 /v1；worker 自带路径的自己处理 */
const CAPABILITY_SERVER = { llm: 'v1', embedding: 'v1', reranker: 'v1', vision: 'v1', image: 'v1', video: 'v1' };

/**
 * model.json 的 capabilities 是各写各的（vLLM 写 chat、bge 写 embedding/reranker），
 * 路由表按统一能力域索引；这里先把别名收口，否则 chat 引擎不会生成 /v1/chat 路由，
 * 消费者打 8765 会拿到 404。
 */
const CAPABILITY_ALIAS = {
  chat: 'llm',
  completion: 'llm',
  'text-generation': 'llm',
  embed: 'embedding',
  'text-embedding': 'embedding',
  rerank: 'reranker',
  reranking: 'reranker',
  vlm: 'vision',
  'image-text': 'vision',
  'image-tag': 'vision',
  'image-embedding': 'vision',
  'face-detect': 'vision',
  'face-embedding': 'vision',
  face: 'vision',
  clip: 'vision',
};

/** model.json 里既有 ['chat']，也有 ['embedding/rerank'] 这种复合写法，先拆再归一 */
function normalizeCapabilities(model) {
  const out = new Set();
  for (const value of model.capabilities || [model.kind]) {
    for (const piece of String(value || '').split(/[\/,|]/)) {
      const key = piece.toLowerCase().trim();
      if (!key) continue;
      const canonical = CAPABILITY_ALIAS[key] || key;
      // 只收路由表认识的能力域；未知写法进预览会误导"这个能力随包了"
      if (CAPABILITY_ROUTES[canonical]) out.add(canonical);
    }
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** ModelGateWay 的 workers 根目录；网关卡不在闭包里时按 projectsRoot 约定兜底 */
function workersRoot(all) {
  const candidates = [];
  const gateway = (all || []).find((service) => service.kind === 'gateway' || service.id === 'ModelGateWay');
  if (gateway && gateway.workDir) candidates.push(path.join(gateway.workDir, 'workers'));
  candidates.push(path.join(paths.projectsRoot(), 'ModelGateWay', 'workers'));
  for (const root of candidates) {
    if (isDir(root)) return root;
  }
  return '';
}

/**
 * 建立模型索引：model id → { sliceDir, sliceId, model }。
 * 一个切片可声明多个模型（bge 两个、image 六个），这里逐个摊平。
 */
function indexModels(root) {
  const index = new Map();
  if (!root) return index;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return index;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('__')) continue;
    const sliceDir = path.join(root, entry.name);
    const raw = readJson(path.join(sliceDir, 'model.json'));
    if (!raw) continue;
    for (const model of (Array.isArray(raw) ? raw : [raw])) {
      if (!model || !model.id) continue;
      if (!index.has(model.id)) index.set(model.id, { sliceDir, sliceId: entry.name, model });
    }
  }
  return index;
}

/** 由 runtime 判定引擎类别；不认识的一律返回 ''（不随包） */
function engineKindOf(model) {
  const runtime = (model && model.runtime) || {};
  if (runtime.type === 'gateway-worker') return ENGINE_KIND.WIN;
  if (runtime.type === 'wsl-systemd') {
    return runtime.unit === 'comfyui' ? ENGINE_KIND.COMFY : ENGINE_KIND.VLLM;
  }
  return '';
}

/**
 * 单张服务卡的候选模型。
 * 声明了 models 就只认声明（required 强制、optional 可选）；没声明退回 needs 全集。
 */
function candidatesOf(service) {
  const declared = service.models;
  if (declared && (declared.required.length || declared.optional.length)) {
    const required = declared.required.map((item) => ({ ...item, required: true }));
    const optional = declared.optional.map((item) => ({ ...item, required: false }));
    return { required, optional, note: declared.note || '', declared: true };
  }
  const needs = Array.isArray(service.needs) ? service.needs : [];
  return {
    required: needs.map((id) => ({ id, required: true, role: 'required' })),
    optional: [],
    note: '',
    declared: false,
  };
}

function defaultSelection(candidates) {
  const picked = [];
  for (const item of candidates.required) picked.push(item.id);
  for (const item of candidates.optional) {
    if (item.recommended) picked.push(item.id);
  }
  return [...new Set(picked)];
}

/**
 * 权重目录里不该进包也不要进估算的东西：
 * venv / site-packages 是可重建的运行时（几 GB、数万文件），日志与缓存索引同理。
 * PADDLEOCR_HOME 这种"运行时目录 + 模型目录"混在一起的路径必须靠这条规则瘦身。
 */
const HEAVY_DIRS = new Set([
  'node_modules', '.venv', 'venv', 'site-packages', '__pycache__',
  '.git', 'logs', '.cache', 'temp', 'tmp',
]);

function skipHeavyDir(name) {
  return HEAVY_DIRS.has(String(name || '').toLowerCase());
}

/**
 * 去掉被其它路径包含的子路径：ASR 的 weight_dir 是 {{MODELS_ROOT}}\asr，
 * runtime.env 里又分别指向它下面的 paraformer-large-zh / fsmn-vad-zh / ct-punc-zh。
 * 不去重会把这些目录各复制一遍（实测包体积翻倍）。
 */
function pruneNested(list) {
  const unique = [...new Set(list.map((item) => path.resolve(String(item))))];
  return unique.filter((item) => !unique.some((other) => (
    other !== item && item.toLowerCase().startsWith(`${other.toLowerCase()}${path.sep}`)
  )));
}

function sizeOfDir(target) {
  if (!target) return 0;
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && skipHeavyDir(entry.name)) continue;
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) total += sizeOfDir(full);
    else if (entry.isFile()) {
      try { total += fs.statSync(full).size; } catch { /* 读不到按 0 */ }
    }
  }
  return total;
}

/** Windows 侧权重：递归列出文件，返回 {from, to, bytes} */
function walkWindowsWeights(source, destRoot, out, seen) {
  if (!source || seen.has(source)) return;
  seen.add(source);
  let stat = null;
  try { stat = fs.statSync(source); } catch { return; }
  if (stat.isFile()) {
    out.push({ from: source, to: `${destRoot}/${path.basename(source)}`, bytes: stat.size });
    return;
  }
  if (!stat.isDirectory()) return;
  let entries = [];
  try { entries = fs.readdirSync(source, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.isDirectory() && skipHeavyDir(entry.name)) continue;
    if (entry.isFile() && /\.(log|pyc|tmp|bak)$/i.test(entry.name)) continue;
    walkWindowsWeights(path.join(source, entry.name), `${destRoot}/${entry.name}`, out, seen);
  }
}

/**
 * runtime.env 里指向本机磁盘的值（权重 / 词表 / 配置），都是要随包带走的。
 * 例外：*_IMAGE_ROOTS 这类是「消费者的运行数据目录白名单」（如票据 uploads），
 * 不是模型权重——随包带走会把用户数据打进分发包，且安装后重写指向的是快照副本，
 * 目标机新写入的文件反而不在白名单内（识别 403）。安装脚本会按消费者服务重指。
 */
const NOT_WEIGHT_ENV_KEY = /(?:^|_)(?:IMAGE_)?ROOTS$/i;
function windowsEnvPaths(model) {
  const env = (model.runtime && model.runtime.env) || {};
  const out = [];
  for (const [key, value] of Object.entries(env)) {
    if (NOT_WEIGHT_ENV_KEY.test(key)) continue;
    const text = String(value || '').trim();
    if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\')) out.push(text);
  }
  if (model.weight_dir && /^[A-Za-z]:[\\/]/.test(String(model.weight_dir))) out.push(String(model.weight_dir));
  return [...new Set(out)];
}

/**
 * 从 runtime.python 反推"运行时家目录"（{{MODELS_ROOT}}\ocr\PaddleOCR\venv\Scripts\python.exe
 * → {{MODELS_ROOT}}\ocr\PaddleOCR）。PaddleOCR 这类把模型缓存放在家目录下的切片靠它找权重；
 * venv 本身不进包（可重建），由 walk 的 HEAVY_DIRS 跳过。
 */
function pythonHomeOf(runtime) {
  const python = String((runtime || {}).python || '');
  const match = python.match(/^(.*?)[\\/](?:\.?venv|env)[\\/]Scripts[\\/]python(?:\.exe)?$/i);
  return match ? match[1] : '';
}

/**
 * WSL 侧权重：按 workflow 声明的文件名精确定位。
 * 不整目录搬 /opt/models/image（本机 50G，大部分是别的模型的冗余权重）。
 */
function comfyWeightPaths(model) {
  const workflow = (model.runtime && model.runtime.workflow) || {};
  const out = [];
  const push = (dir, name) => {
    if (typeof name === 'string' && name.trim()) out.push(`${dir}/${name.trim()}`);
  };
  push(`${WSL_PATHS.models}/image/diffusion_models`, workflow.unet);
  push(`${WSL_PATHS.models}/image/diffusion_models`, workflow.checkpoint);
  push(`${WSL_PATHS.models}/image/text_encoders`, workflow.clip);
  push(`${WSL_PATHS.models}/image/vae`, workflow.vae);
  push(`${WSL_PATHS.models}/image/upscale_models`, workflow.upscale_model);
  if (workflow.swap_model) {
    // 换脸不只一个文件：inswapper 在根、buffalo_l 在 models/ 下，还有修复与解析权重，
    // 按目录整体带（合计约 1.8G）比逐个文件名推导可靠
    out.push(`${WSL_PATHS.comfy}/models/insightface`);
    out.push(`${WSL_PATHS.comfy}/models/facerestore_models`);
    out.push(`${WSL_PATHS.comfy}/models/nsfw_detector`);
  }
  return [...new Set(out)];
}

/** 统一切片 → WSL 侧需要进镜像的路径 */
function wslWeightPaths(model) {
  if (engineKindOf(model) === ENGINE_KIND.COMFY) return comfyWeightPaths(model);
  const dir = String(model.weight_dir || '').trim();
  return dir.startsWith('/') ? [dir] : [];
}

/**
 * WSL 路径 → UNC（\\wsl.localhost\<distro>\opt\...）。
 * 预览只估算体积，不走文件系统；构建时才枚举。
 */
function uncOf(distro, posix) {
  const tail = String(posix || '').replace(/^\/+/, '').replace(/\//g, '\\');
  return `\\\\wsl.localhost\\${distro}\\${tail}`;
}

/** 构建期枚举 WSL 路径下的文件；`find` 比逐个 UNC stat 快得多 */
function enumerateWsl(distro, posix, timeoutMs = 120000) {
  try {
    const out = execFileSync('wsl.exe', [
      '-d', distro, '-u', 'root', '--', 'find', posix, '-type', 'f', '-printf', '%s|%p\n',
    ], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    const files = [];
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const idx = line.indexOf('|');
      if (idx < 0) continue;
      files.push({ bytes: Number(line.slice(0, idx)) || 0, posix: line.slice(idx + 1) });
    }
    return files;
  } catch {
    return [];
  }
}

/** 把能力域映射到引擎（同一引擎可承载多个模型） */
function engineKeyOf(kind, sliceId, model) {
  if (kind === ENGINE_KIND.COMFY) return `wsl:${(model.runtime && model.runtime.unit) || 'comfyui'}`;
  if (kind === ENGINE_KIND.VLLM) return `wsl:${(model.runtime && model.runtime.unit) || sliceId}`;
  return `win:${sliceId}`;
}

/**
 * 收集引擎闭包。
 * @param {{services:Array, all:Array, selected?:Object, distro?:string, root?:string}} input
 *   selected: { [serviceId]: [modelId] }；缺省用每张卡的默认选择（required + recommended）
 */
function collect(input) {
  const services = (input && input.services) || [];
  const all = (input && input.all) || [];
  const selected = (input && input.selected) || {};
  const distro = String((input && input.distro) || 'Ubuntu');
  const root = (input && input.root) || workersRoot(all);
  const index = indexModels(root);
  const warnings = [];
  const engines = new Map();
  const byModel = new Map();

  for (const service of services) {
    const candidates = candidatesOf(service);
    const picks = selected[service.id] !== undefined ? selected[service.id] : defaultSelection(candidates);
    const pickSet = new Set(picks);
    for (const item of candidates.required) {
      if (!pickSet.has(item.id)) {
        throw new Error(`「${service.name}」的必需模型「${item.id}」不能取消（能力卡声明为 required）`);
      }
    }
    for (const id of picks) {
      const allowed = new Set([...candidates.required, ...candidates.optional].map((item) => item.id));
      if (candidates.declared && !allowed.has(id)) {
        // 声明即上限：API 也不接受未声明的模型，避免"界面看不到但请求能塞进来"
        throw new Error(`「${service.name}」的勾选「${id}」超出能力卡声明范围`
          + `（可选：${[...allowed].join('、')}）`);
      }
      const found = index.get(id);
      if (!found) {
        warnings.push(`「${service.name}」需要的「${id}」在 ModelGateWay/workers 里找不到切片，安装后该能力不可用`);
        continue;
      }
      const kind = engineKindOf(found.model);
      if (!kind) {
        warnings.push(`「${service.name}」需要的「${id}」运行方式（${(found.model.runtime || {}).type || '未声明'}）不支持随包，安装后需要外部提供`);
        continue;
      }
      const key = engineKeyOf(kind, found.sliceId, found.model);
      let engine = engines.get(key);
      if (!engine) {
        const runtime = found.model.runtime || {};
        const port = Number(runtime.port) || Number(String(found.model.endpoint || '').split(':').pop()) || 0;
        engine = {
          key,
          kind,
          sliceId: found.sliceId,
          codeDir: found.sliceDir,
          label: found.model.label || found.sliceId,
          models: [],
          capabilities: new Set(),
          module: String(runtime.module || ''),
          unit: String(runtime.unit || ''),
          distro,
          port,
          healthPath: '/health',
          bootTimeoutMs: (Number(runtime.boot_timeout) || 180) * 1000,
          requirements: '',
          pythonHint: String(runtime.python || ''),
          env: runtime.env || {},
          consumers: [],
          warnings: [],
        };
        if (kind === ENGINE_KIND.COMFY) {
          // ComfyUI 没有 OpenAI 的 /v1/models，探活打 /system_stats
          engine.port = port || 8188;
          engine.healthPath = String(runtime.probe_path || '/system_stats');
          engine.bootTimeoutMs = 300000;
        }
        if (kind === ENGINE_KIND.WIN) {
          engine.requirements = fs.existsSync(path.join(found.sliceDir, 'requirements.txt')) ? 'requirements.txt' : '';
        }
        engines.set(key, engine);
      }
      if (!engine.models.includes(id)) engine.models.push(id);
      for (const cap of normalizeCapabilities(found.model)) engine.capabilities.add(cap);
      byModel.set(id, { engineKey: key, kind, port: engine.port, model: found.model });
    }

    // 消费者 → 引擎：连"这张卡选了哪几个模型"一起记（同一引擎可能被多张卡共享，
    // 例如两个服务都选 comfyui 的不同卡，安装时要按各自选择写 .env）
    for (const id of picks) {
      const entry = byModel.get(id);
      if (!entry) continue;
      const engine = engines.get(entry.engineKey);
      let consumer = engine.consumers.find((item) => item.service === service.id);
      if (!consumer) {
        consumer = { service: service.id, name: service.name, models: [] };
        engine.consumers.push(consumer);
      }
      if (!consumer.models.includes(id)) consumer.models.push(id);
    }
  }

  // 权重与代码清单在构建期才枚举；预览用型号自带的 weights_gib 估算
  const list = [];
  let needsWsl = false;
  let sizeBytes = 0;
  for (const engine of engines.values()) {
    const models = engine.models.map((id) => byModel.get(id)).filter(Boolean);
    const weightsGib = models.reduce((sum, item) => sum + (Number(item.model.weights_gib) || 0), 0);
    engine.weightsGib = weightsGib;
    engine.capabilities = [...engine.capabilities];
    if (engine.kind === ENGINE_KIND.WIN) {
      const weightDirs = [];
      for (const id of engine.models) {
        const model = byModel.get(id).model;
        weightDirs.push(...windowsEnvPaths(model));
        // PaddleOCR：模型缓存在家目录的 models / cache / official_models 下，venv 由安装脚本重建
        const home = pythonHomeOf(model.runtime);
        // 三个候选布局位按存在取：PaddleOCR 3.x 实测只有 cache 命中（模型在 cache/official_models 下），
        // models 与根级 official_models 是其它切片的布局，扫不到自然跳过，不算缺失。
        for (const sub of ['models', 'cache', 'official_models']) {
          const dir = home ? path.join(home, sub) : '';
          if (dir && isDir(dir)) weightDirs.push(dir);
        }
      }
      engine.windowsWeights = pruneNested(weightDirs);
      // 目录扫描是精确值；扫不到（或只有 venv）时退回型号自带的 weights_gib
      const scanned = engine.windowsWeights.reduce((sum, item) => sum + sizeOfDir(item), 0);
      engine.sizeBytes = Math.max(scanned, Math.round(weightsGib * 1024 ** 3 * 0.8));
    } else {
      needsWsl = true;
      engine.wslWeights = [...new Set(engine.models.flatMap((id) => wslWeightPaths(byModel.get(id).model)))];
      // 运行时用实测常量估算；构建阶段由 build.js 按真实目录统计
      const runtimeBytes = (WSL_RUNTIME_GIB[engine.kind] || 0) * 1024 ** 3;
      engine.sizeBytes = Math.round(weightsGib * 1024 ** 3) + runtimeBytes;
    }
    sizeBytes += engine.sizeBytes;
    list.push(engine);
  }

  // 路由：能力域 → 引擎端口。同一能力有多个引擎时，按请求里的 model 字段再选
  const routes = {};
  for (const engine of list) {
    for (const cap of engine.capabilities) {
      const prefixes = CAPABILITY_ROUTES[cap];
      if (!prefixes) continue;
      if (!routes[cap]) routes[cap] = { capability: cap, engines: [], prefixes, server: CAPABILITY_SERVER[cap] || '' };
      routes[cap].engines.push({ key: engine.key, port: engine.port, models: engine.models });
    }
  }

  return {
    distro,
    workersRoot: root,
    engines: list,
    byModel: Object.fromEntries([...byModel.entries()].map(([id, item]) => [id, {
      engineKey: item.engineKey, kind: item.kind, port: item.port,
    }])),
    routes,
    needsWsl,
    sizeBytes,
    warnings,
    candidatesByService: Object.fromEntries(services.map((service) => [service.id, candidatesOf(service)])),
    defaultSelection: Object.fromEntries(services.map((service) => [service.id, defaultSelection(candidatesOf(service))])),
  };
}

module.exports = {
  ENGINE_KIND,
  ENGINE_KIND_LABEL,
  WSL_PATHS,
  CAPABILITY_ROUTES,
  workersRoot,
  indexModels,
  engineKindOf,
  candidatesOf,
  defaultSelection,
  collect,
  uncOf,
  enumerateWsl,
  walkWindowsWeights,
  pythonHomeOf,
  wslWeightPaths,
};
