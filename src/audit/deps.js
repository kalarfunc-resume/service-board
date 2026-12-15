'use strict';

/**
 * 依赖清单聚合（漏洞审计的第一层）。
 *
 * 每个被纳管服务在 `data/services/<id>.json` 的 `dependencyFiles` 里声明自己的清单文件，
 * 这里把它们读出来、归一成"生态 + 库名 + 版本 + 哪些服务声明了它"，再按生态分组。
 *
 *   "dependencyFiles": [
 *     { "ecosystem": "pypi", "file": "{{PROJECTS_ROOT}}\\Demo\\requirements.txt" },
 *     { "ecosystem": "pypi", "file": "...\\requirements-dev.txt", "scope": "dev", "label": "开发依赖" },
 *     { "ecosystem": "npm",  "file": "...\\package.json" },
 *     { "ecosystem": "maven","file": "...\\pom.xml" },
 *     { "ecosystem": "go",   "file": "...\\go.mod" }
 *   ]
 *
 * 边界（别把这里做成依赖解析器）：
 *  - 只读**清单本身**，不联网、不查 CVE、不展开 lock 里的整棵依赖树
 *    （真实树动辄上千条，得靠 npm/pip 的解析器；接 OSV 时再加一层）；
 *  - 结果缓存 60s：清单文件不会秒级变动，审计页刷新不受影响；
 *  - 文件缺失/格式错误一律进 `issues`，审计页要能看见"谁根本没登记清单"；
 *  - 同一份数据有两个视角：**按生态**（库 → 依赖它的服务，看公共底座）与
 *    **按服务**（服务 → 读出来的库，看某个项目到底依赖什么，零依赖也看得见）；
 *  - 没有清单可登记的服务不属于"漏登记"：`planned`（还没写代码）与
 *    `dependencyMode: "binary"`（MySQL / Redis / Kafka / adb 这类二进制，按安装版本审计）。
 */
const fs = require('node:fs');
const path = require('node:path');

const registry = require('../services/registry');
const { localStamp } = require('../observe/present');

const TTL_MS = 60000;

/** 支持的生态：id → 展示名 + 典型清单文件 */
const ECOSYSTEMS = {
  pypi: { label: 'Python · PyPI', manifest: 'requirements.txt / pyproject.toml' },
  npm: { label: 'Node · npm', manifest: 'package.json' },
  maven: { label: 'Java · Maven', manifest: 'pom.xml' },
  // Android 工程没有 package.json/pom：依赖写在 build.gradle(.kts) 的 dependencies 里
  gradle: { label: 'Android · Gradle', manifest: 'build.gradle(.kts)' },
  go: { label: 'Go · modules', manifest: 'go.mod' },
};

const SCOPES = new Set(['runtime', 'dev', 'peer', 'optional', 'indirect']);

// ---------------------------------------------------------------- 各生态的清单解析

/** requirements.txt：名字 + 版本约束，支持 `-r other.txt` 递归一层 */
function parsePypi(text, baseDir, depth = 0) {
  const out = [];
  if (depth > 2) return out;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const include = line.match(/^(?:-r|--requirement)\s+(.+)$/);
    if (include) {
      const target = path.resolve(baseDir, include[1].trim());
      try {
        out.push(...parsePypi(fs.readFileSync(target, 'utf8'), path.dirname(target), depth + 1));
      } catch {
        /* 被包含的文件读不到就算了，主清单照常出结果 */
      }
      continue;
    }
    if (line.startsWith('-')) continue;                       // --index-url 之类
    const clean = line.split(/\s+#/)[0].split(';')[0].trim(); // 去行尾注释与环境标记
    const match = clean.match(/^([A-Za-z0-9._-]+)\s*(\[[^\]]*\])?\s*(.*)$/);
    if (!match) continue;
    // fromInclude：由 `-r` 拉进来的条目不算本文件自己的作用域
    out.push({ name: match[1], spec: (match[3] || '').trim(), fromInclude: depth > 0 });
  }
  return out;
}

/** package.json：dependencies / devDependencies / peer / optional */
function parseNpm(text) {
  const pkg = JSON.parse(text);
  const out = [];
  const sections = [
    ['dependencies', 'runtime'],
    ['devDependencies', 'dev'],
    ['peerDependencies', 'peer'],
    ['optionalDependencies', 'optional'],
  ];
  for (const [key, scope] of sections) {
    for (const [name, spec] of Object.entries(pkg[key] || {})) {
      out.push({ name, spec: String(spec), scope });
    }
  }
  return out;
}

/** pom.xml：正则取 <dependency> 块（不做完整 XML 解析，够用且不需要依赖） */
function parseMaven(text) {
  const out = [];
  const blocks = String(text).match(/<dependency>[\s\S]*?<\/dependency>/g) || [];
  for (const block of blocks) {
    const pick = (tag) => {
      const match = block.match(new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`));
      return match ? match[1] : '';
    };
    const groupId = pick('groupId');
    const artifactId = pick('artifactId');
    if (!artifactId) continue;
    out.push({
      name: groupId ? `${groupId}:${artifactId}` : artifactId,
      spec: pick('version'),
      scope: pick('scope') === 'test' ? 'dev' : 'runtime',
    });
  }
  return out;
}

/**
 * build.gradle / build.gradle.kts：只认 dependencies 块里的字符串坐标
 *   implementation("androidx.core:core-ktx:1.13.1")
 *   api 'com.google.ar:core:1.45.0'
 *   implementation(platform("androidx.compose:compose-bom:2024.06.00"))
 * 版本目录（`libs.androidx.core.ktx`）与 `project(":app")` 不展开：前者是别名、后者是工程内模块，
 * 都不是第三方库。也不做 Groovy/Kotlin DSL 解析——按行扫足够，且不需要依赖。
 */
function parseGradle(text) {
  const out = [];
  const re = /^\s*(implementation|api|compileOnly|runtimeOnly|kapt|ksp|annotationProcessor|testImplementation|debugImplementation|releaseImplementation|androidTestImplementation)\s*\(?\s*(?:platform\s*\(\s*)?["']([\w.\-]+):([\w.\-]+)(?::([^"']*))?["']/;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const match = rawLine.split('//')[0].match(re);
    if (!match) continue;
    const [, config, groupId, artifactId, version] = match;
    out.push({
      name: `${groupId}:${artifactId}`,
      spec: (version || '').trim(),
      // test / androidTest / debug 都是开发期依赖，不进运行时口径
      scope: /^(?:test|androidTest|debug)/.test(config) ? 'dev' : 'runtime',
    });
  }
  return out;
}

/** go.mod：require 块与单行 require */
function parseGo(text) {
  const out = [];
  let inBlock = false;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    if (inBlock && line === ')') { inBlock = false; continue; }
    const match = inBlock
      ? rawLine.match(/^\s*([^\s]+)\s+(v[^\s]+)/)
      : line.match(/^require\s+([^\s]+)\s+(v[^\s]+)/);
    if (!match) continue;
    out.push({
      name: match[1],
      spec: match[2],
      scope: /\/\/\s*indirect/.test(rawLine) ? 'indirect' : 'runtime',
    });
  }
  return out;
}

const PARSERS = { pypi: parsePypi, npm: parseNpm, maven: parseMaven, gradle: parseGradle, go: parseGo };

/** 读一个清单文件 → [{ name, spec, scope }] */
function readManifest(manifest) {
  const text = fs.readFileSync(manifest.file, 'utf8');
  if (manifest.ecosystem === 'pypi') {
    return parsePypi(text, path.dirname(manifest.file)).map((entry) => ({
      name: entry.name,
      spec: entry.spec,
      // dev 文件里 `-r requirements.txt` 拉进来的仍是运行时依赖，别把 fastapi 标成 dev
      scope: manifest.scope === 'dev' && !entry.fromInclude ? 'dev' : 'runtime',
    }));
  }
  const entries = PARSERS[manifest.ecosystem](text);
  return entries.map((entry) => ({
    ...entry,
    scope: manifest.scope === 'dev' ? 'dev' : (entry.scope || 'runtime'),
  }));
}

// ---------------------------------------------------------------- 聚合

function aggregate(services) {
  const libs = new Map();
  const perService = [];
  const issues = [];

  for (const service of services) {
    const manifests = Array.isArray(service.dependencyFiles) ? service.dependencyFiles : [];
    // `planned` 是"还没写代码"：没有清单可登记，不属于审计盲区。
    // 两者混在同一张"未登记"表里，看的人会以为规划中的服务是忘了填。
    const record = {
      id: service.id,
      name: service.name,
      kind: service.kind || '',
      planned: Boolean(service.planned),
      // 二进制/宿主环境（dependencyMode: "binary"）没有清单，按安装版本审计，不算漏登记
      binary: service.dependencyMode === 'binary',
      manifests: [],
      // 这个服务实际读出来的库（按服务看依赖用，下面按生态聚合是另一个视角）
      libs: [],
      missing: manifests.length === 0 && !service.planned && service.dependencyMode !== 'binary',
    };
    if (!manifests.length) {
      perService.push(record);
      continue;
    }

    for (const manifest of manifests) {
      const item = {
        ecosystem: manifest.ecosystem,
        file: manifest.file,
        label: manifest.label || '',
        ok: false,
        count: 0,
        error: null,
      };
      record.manifests.push(item);
      let entries = [];
      try {
        entries = readManifest(manifest);
        item.ok = true;
        item.count = entries.length;
      } catch (error) {
        item.error = error && error.code === 'ENOENT' ? '文件不存在' : (error.message || '解析失败');
        issues.push({
          level: 'warn',
          service: service.id,
          text: `服务「${service.id}」的 ${manifest.ecosystem} 清单读不出来：${manifest.file}（${item.error}）`,
        });
        continue;
      }

      for (const entry of entries) {
        const name = String(entry.name || '').trim();
        if (!name) continue;
        const key = `${manifest.ecosystem}:${name.toLowerCase()}`;
        let lib = libs.get(key);
        if (!lib) {
          lib = {
            key,
            name,
            ecosystem: manifest.ecosystem,
            services: new Set(),
            scopes: new Set(),
            versions: new Map(),
            files: new Set(),
          };
          libs.set(key, lib);
        }
        lib.services.add(service.id);
        if (SCOPES.has(entry.scope)) lib.scopes.add(entry.scope);
        const spec = String(entry.spec || '').trim() || '未锁定';
        // 一个（库, 版本）一条记录：版本维度单独记 scope，才能回答"这个版本被谁依赖、
        // 是运行时还是开发依赖"。版本聚合会让"某版本被谁用"无法区分，视图层不再合并。
        if (!lib.versions.has(spec)) lib.versions.set(spec, { services: new Set(), scopes: new Set() });
        const perVersion = lib.versions.get(spec);
        perVersion.services.add(service.id);
        if (SCOPES.has(entry.scope)) perVersion.scopes.add(entry.scope);
        lib.files.add(manifest.file);
        record.libs.push({ name, ecosystem: manifest.ecosystem, spec, scope: entry.scope || 'runtime' });
      }
    }

    // 同一服务可能登记多份清单（crawler 的 requirements + requirements-browser）：
    // 按"生态 + 库名"去重，只留第一次出现的版本，"按服务"视图里才不会同一行出现两次
    const seen = new Set();
    record.libs = record.libs
      .filter((lib) => {
        const key = `${lib.ecosystem}:${lib.name.toLowerCase()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name));

    perService.push(record);
  }

  const ecosystems = Object.entries(ECOSYSTEMS).map(([id, meta]) => {
    const rows = [...libs.values()].filter((lib) => lib.ecosystem === id);
    const list = rows
      .map((lib) => ({
        name: lib.name,
        ecosystem: id,
        count: lib.services.size,
        services: [...lib.services].sort(),
        scopes: [...lib.scopes].sort(),
        versions: [...lib.versions.entries()]
          .map(([spec, info]) => ({
            spec,
            services: [...info.services].sort(),
            scopes: [...info.scopes].sort(),
          }))
          .sort((a, b) => b.services.length - a.services.length || a.spec.localeCompare(b.spec)),
        fileCount: lib.files.size,
      }))
      // 被越多服务依赖越靠前：审计先看公共底座
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return {
      id,
      label: meta.label,
      manifest: meta.manifest,
      libCount: list.length,
      entryCount: list.reduce((sum, lib) => sum + lib.versions.length, 0),
      libs: list,
    };
  });

  const covered = perService.filter((item) => !item.missing && item.manifests.some((m) => m.ok));
  // 盲区 = 有代码（非规划中、非二进制）却没登记清单，或登记了但一份都读不出来
  const blind = perService.filter((item) => !item.planned && !item.binary
    && (item.missing || !item.manifests.some((m) => m.ok)));
  return {
    generatedAt: new Date().toISOString(),
    generatedText: localStamp(new Date()),
    // 口径（写进响应，前端直接显示）：这一页是"依赖清单"，不是"漏洞报告"。
    // 不联网、不查 CVE、不展开 lock 里的整棵树；漏洞判定请对具体工程跑
    // npm audit / pip-audit / OSV-Scanner，别把覆盖率当成安全结论。
    scope: {
      kind: 'inventory',
      cve: false,
      online: false,
      note: '只做依赖清单聚合（哪个服务依赖哪个库的哪个版本），不查 CVE、不联网。'
        + '漏洞判定请用 npm audit / pip-audit / OSV-Scanner 对具体工程单独跑。',
    },
    ecosystems: ecosystems.filter((eco) => eco.libCount > 0),
    services: perService,
    missing: blind.map((item) => item.id),
    planned: perService.filter((item) => item.planned).map((item) => item.id),
    binaries: perService.filter((item) => item.binary).map((item) => item.id),
    issues,
    totals: {
      libs: libs.size,
      ecosystems: ecosystems.filter((eco) => eco.libCount > 0).length,
      services: perService.length,
      // 可审计 = 扣掉"还没写代码"的服务，覆盖率的分母用这个，别用含规划中服务的总数
      auditable: perService.filter((item) => !item.planned).length,
      covered: covered.length,
      planned: perService.filter((item) => item.planned).length,
      entries: [...libs.values()].reduce((sum, lib) => sum + lib.versions.size, 0),
    },
  };
}

let cache = { at: 0, value: null };

/** 聚合快照（60s 缓存）。`force: true` 用于审计页的手动刷新。 */
async function snapshot({ force = false } = {}) {
  if (!force && cache.value && Date.now() - cache.at < TTL_MS) return cache.value;
  const { list } = registry.services();
  const value = aggregate(list);
  cache = { at: Date.now(), value };
  return value;
}

module.exports = {
  ECOSYSTEMS,
  snapshot,
  aggregate,
  parsePypi,
  parseNpm,
  parseMaven,
  parseGradle,
  parseGo,
};
