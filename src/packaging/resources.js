'use strict';

/**
 * 「打包为应用」的资源切片（软依赖资源）。
 *
 * 服务卡里的 `needs` 写的是"还需要哪些模型"（如 InvoiceRecognition 的 paddleocr）。
 * 这些模型不在拓扑里、也没有独立服务卡，但其中一部分（目前是 OCR / ASR）
 * 本身就是 ModelGateWay 的 `workers/<切片>`：一个只依赖 Python 的可独立进程，
 * 自带 `/health`、`--host/--port` 与 `python -m <module>` 入口。
 *
 * 所以打包迁移时把它们当作"资源"而不是"服务"：
 *  - 代码随包走（workers/<切片> + workers/workerlog.py）；
 *  - 目标机器按空闲端口拉起（不经过网关）；
 *  - 把消费者的 `<KIND>_*` 连接配置改写到这个独立进程。
 *
 * 不能独立打包的 `needs`（vLLM / 图像 / 视觉大模型等需要 GPU 与权重的切片）不在这里处理，
 * 仍按原来的口径"模型由网关裁决、不随包"。
 *
 * 约定（新增 worker 时照抄即可）：
 *  - `workers/<切片>/model.json` 的 `runtime.type = gateway-worker`；
 *  - `runtime.module` 是 `python -m <module>` 的模块名；
 *  - worker 实现 `GET /health`、`--host`、`--port`；
 *  - 消费者 `.env` 用 `<KIND>_BASE_URL` / `<KIND>_SERVICE_HOST|PORT` 指向它。
 */

const fs = require('node:fs');
const path = require('node:path');

const paths = require('../services/paths');
const catalog = require('../services/catalog');

/**
 * 可以脱离网关、以 `python -m <module>` 独立拉起的能力域。
 * 目前只放开 OCR / ASR：这两类有明确的依赖探测（paddleocr / funasr）与已验证的独立启动方式；
 * embedding / reranker / vision 的权重与运行时差异较大，等按同一约定补 probe 后再加入。
 */
const BUNDLEABLE_KINDS = new Set(['ocr', 'asr']);

/** 个别消费者需要顺手关掉的旧机器专用开关 */
const KIND_ENV_EXTRAS = {
  asr: [
    // ASR 早期跑在 WSL 前端，会把本地路径重写成 /mnt/...；迁移到 Windows 独立 worker 后必须关掉
    { key: 'ASR_PATH_REWRITE', value: '', onlyIfPresent: true },
  ],
};

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function relInside(target, root) {
  if (!target || !root) return '';
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.replace(/\\/g, '/');
}

function envFileOf(service) {
  const spec = service.portSpec;
  if (spec && spec.file && paths.isAbsoluteLike(spec.file)) {
    const rel = relInside(spec.file, service.workDir);
    if (rel) return rel;
  }
  return '.env';
}

function readEnvKeys(file) {
  const keys = new Set();
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=/);
      if (match) keys.add(match[1].toUpperCase());
    }
  } catch {
    /* 没有 .env / .env.example 时按空处理 */
  }
  return keys;
}

function rawCardOf(service) {
  return readJson(path.join(catalog.SERVICES_DIR, `${service.id}.json`));
}

/** 消费者是不是用 `<KIND>_` 前缀连这个能力（OCR→OCR_*、ASR→ASR_*） */
function consumerUsesKind(service, keys, prefix) {
  if ([...keys].some((key) => key.startsWith(`${prefix}_`))) return true;
  const raw = rawCardOf(service) || {};
  const refs = [...(raw.extraFields || []), ...(raw.linked || [])];
  return refs.some((item) => String((item && item.key) || '').toUpperCase().startsWith(`${prefix}_`));
}

function bindingsFor(service, kind) {
  const prefix = String(kind || '').toUpperCase();
  if (!prefix) return null;
  const envFile = envFileOf(service);
  const dir = service.workDir;
  const keys = new Set([
    ...readEnvKeys(path.join(dir, envFile)),
    ...readEnvKeys(path.join(dir, `${envFile}.example`)),
  ]);
  if (!consumerUsesKind(service, keys, prefix)) return null;

  const bindings = [
    // 显式写 BASE_URL：目标机器上若残留旧网关地址，这一行会覆盖它
    { key: `${prefix}_BASE_URL`, value: 'http://127.0.0.1:{port}' },
  ];
  if (keys.has(`${prefix}_SERVICE_HOST`)) {
    bindings.push({ key: `${prefix}_SERVICE_HOST`, value: '127.0.0.1' });
  }
  if (keys.has(`${prefix}_SERVICE_PORT`)) {
    bindings.push({ key: `${prefix}_SERVICE_PORT`, value: '{port}' });
  }
  for (const extra of KIND_ENV_EXTRAS[kind] || []) {
    if (!extra.onlyIfPresent || keys.has(extra.key)) {
      bindings.push({ key: extra.key, value: extra.value });
    }
  }

  return { service: service.id, name: service.name, envFile, bindings };
}

/** 找到 ModelGateWay 的 workers 根目录（不要求网关在闭包里） */
function workersRoot(all) {
  const candidates = [];
  const gateway = (all || []).find((service) => service.kind === 'gateway' || service.id === 'ModelGateWay');
  if (gateway && gateway.workDir) candidates.push(path.join(gateway.workDir, 'workers'));
  // 网关卡可能没进闭包（例如只声明 needs 的迁移场景）：按 projectsRoot 约定再找一个
  candidates.push(path.join(paths.projectsRoot(), 'ModelGateWay', 'workers'));
  for (const root of candidates) {
    try {
      if (fs.statSync(root).isDirectory()) return root;
    } catch {
      /* 试下一个 */
    }
  }
  return '';
}

/** needId 可能和目录名大小写不同（paddleocr / paddleOCR），按 model.id 或目录名匹配 */
function findSlice(needId, root) {
  if (!root) return null;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const model = readJson(path.join(dir, 'model.json'));
    if (!model) continue;
    if (model.id === needId || entry.name.toLowerCase() === String(needId).toLowerCase()) {
      return { dir, model };
    }
  }
  return null;
}

/**
 * 收集资源切片。
 * @param {Array} services 闭包里的服务（归一化后的卡片）
 * @param {Array} all 全部服务卡
 * @returns {{resources:Array, warnings:string[]}}
 */
function collect(services, all) {
  const root = workersRoot(all);
  const warnings = [];
  const resources = new Map();

  for (const service of services) {
    for (const needId of service.needs || []) {
      const slice = findSlice(needId, root);
      if (!slice) {
        // vLLM 这类大模型切片本来就不随包，不在这里重复告警；只对"看起来能独立跑"的缺失提示
        warnings.push(`「${service.name}」的 needs「${needId}」没有找到可独立运行的 worker 切片，安装后需要外部提供`);
        continue;
      }
      const model = slice.model;
      const runtime = model.runtime || {};
      if (!BUNDLEABLE_KINDS.has(model.kind) || runtime.type !== 'gateway-worker' || !runtime.module) {
        // 模型类（vllm / image / vision 大模型）仍由网关裁决，不随包；保持静默，避免刷屏
        continue;
      }

      let resource = resources.get(model.id);
      if (!resource) {
        resource = {
          id: model.id,
          kind: model.kind,
          label: model.label || model.id,
          dir: `resources/${path.basename(slice.dir)}`,
          sourceDir: slice.dir,
          module: String(runtime.module),
          preferredPort: Number(runtime.port) || 0,
          healthPath: '/health',
          bootTimeoutMs: (Number(runtime.boot_timeout) || 180) * 1000,
          probe: model.kind === 'ocr' ? 'import paddleocr' : (model.kind === 'asr' ? 'import funasr' : ''),
          homeEnv: model.kind === 'ocr' ? 'PADDLEOCR_HOME' : '',
          cacheEnv: model.kind === 'ocr' ? 'PADDLE_PDX_CACHE_HOME' : '',
          cacheSubdir: model.kind === 'ocr' ? 'cache' : '',
          requirements: 'requirements.txt',
          env: runtime.env || {},
          consumers: [],
          warnings: [],
        };
        resources.set(model.id, resource);
      }

      const binding = bindingsFor(service, model.kind);
      if (!binding) {
        resource.warnings.push(`「${service.name}」没有 ${String(model.kind).toUpperCase()}_ 前缀的连接配置，资源端口写不进去`);
        continue;
      }
      if (!resource.consumers.some((item) => item.service === binding.service)) {
        resource.consumers.push(binding);
      }
    }
  }

  // 没有消费者的资源不打包（否则等于顺手塞一个用不上的进程）
  const list = [];
  for (const resource of resources.values()) {
    if (!resource.consumers.length) {
      warnings.push(`资源「${resource.id}」找不到会使用它的消费者，已跳过`);
      continue;
    }
    if (!isFile(path.join(resource.sourceDir, 'requirements.txt'))) {
      resource.warnings.push('切片目录没有 requirements.txt，安装脚本无法校验/安装 Python 依赖');
    }
    warnings.push(...resource.warnings.map((text) => `资源「${resource.id}」：${text}`));
    list.push(resource);
  }

  return { resources: list, warnings };
}

module.exports = {
  BUNDLEABLE_KINDS,
  collect,
  bindingsFor,
  workersRoot,
  findSlice,
};
