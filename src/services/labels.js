'use strict';

/**
 * 卡片契约的**派生口径**：层名词表、打开地址、网关注册 id。
 *
 * 为什么单独一个文件（而不是留在 observe/present.js）：
 * 这三件事都是"由服务卡契约决定"的，属于服务清单领域（D1）的 Model；
 * 放在观测/投影层会让契约层反过来 require 观测层（架构倒置，见 docs/architecture.md）。
 * 现在方向是：observe/present、routes、control 都可以依赖本文件。
 *
 * 全部是**纯函数**：入参出参、不 IO、不缓存，改文案与归一化口径不会碰到采集逻辑。
 */

/** 没配 layerLabels 时的最后兜底（正常情况不会走到：_meta.json 里必须显式列出层） */
const DEFAULT_LAYER_LABELS = ['接入层', '服务层', '平台层', '存储层', '算力层', '运行环境层'];

/**
 * 层名与层序的**唯一真源**是 `_meta.json` 的 `layerLabels` 数组：
 * 改名、加层、删层、调顺序都只动这一个数组，代码不再往里追加。
 * （老实现会把 dictionary.kinds 里声明过的 layer 补到末尾：删掉一层，只要某个 kind
 *   还写着旧名，那一层就"又长回来"；改名则多出一层空行——所以"只改 json"做不到。）
 * 只有**完全没配** layerLabels 时才兜底：先按 kind 声明的层，再退回内置三层。
 */
function layerLabelsOf(config, dictionary) {
  const explicit = (Array.isArray(config && config.layerLabels) ? config.layerLabels : [])
    .map((label) => (typeof label === 'string' ? label.trim() : ''))
    .filter(Boolean);
  const unique = [...new Set(explicit)];
  if (unique.length) return unique;
  const fromKinds = [...new Set(Object.values((dictionary && dictionary.kinds) || {})
    .map((meta) => {
      const value = meta && (meta.defaultLayer || meta.layer);
      return typeof value === 'string' ? value.trim() : '';
    })
    .filter(Boolean))];
  return fromKinds.length ? fromKinds : [...DEFAULT_LAYER_LABELS];
}

/** 浏览器里 0.0.0.0 / :: 打不开，统一换回环地址 */
function browserHostOf(host) {
  const value = typeof host === 'string' ? host.trim() : '';
  if (!value) return '127.0.0.1';
  if (value === '0.0.0.0' || value === '::' || value === '[::]') return '127.0.0.1';
  return value;
}

/**
 * 「打开页面」的地址：**必须显式声明 `webPath`**（服务定义里的"我有页面"），
 * 因为"端口能连"不等于"有页面可看"——vLLM 的 8000、PaddleOCR 的 8766 都能连，
 * 但浏览器打开只有 API 响应，给个「↗ 打开」纯属误导。
 * `webPath` 可以是路径（拼到 host:port 后面），也可以是完整的 http(s) 地址。
 * 归一化时算一次（catalog），状态快照、卡片、详情抽屉都直接用它。
 */
function webUrlOf(service) {
  if (!service) return '';
  const declared = typeof service.webPath === 'string' ? service.webPath.trim() : '';
  if (!declared) return '';
  if (/^https?:\/\//i.test(declared)) return declared;
  if (!Number.isInteger(service.port)) return '';
  const suffix = declared.startsWith('/') ? declared : `/${declared}`;
  return `http://${browserHostOf(service.host)}:${service.port}${suffix}`;
}

/**
 * 模型卡对应的网关注册表 id。
 * **服务 id 就是网关注册表 id**（qwen3-8b-awq / paddleocr / paraformer-asr …），
 * 名字只在自己的 `data/services/<id>.json` 里登记一次——不再有"看板叫 llm、网关叫 qwen3-8b-awq"
 * 这种两套命名要靠 `modelId` 字段翻译的情况；那个字段已经删掉，留着只是兼容旧配置。
 */
function modelIdOf(service) {
  if (!service || !service.model) return null;
  return service.modelId || service.id;
}

module.exports = {
  DEFAULT_LAYER_LABELS,
  layerLabelsOf,
  browserHostOf,
  webUrlOf,
  modelIdOf,
};
