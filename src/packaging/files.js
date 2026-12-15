'use strict';

/**
 * 应用打包的文件遍历 / 估算 / 复制（零依赖，只用 node:fs）。
 *
 * 打包一条硬规则：**生成物不迁移**。日志、缓存、node_modules（除非显式勾选离线打包）、
 * 虚拟环境、`.git`、压缩包都不该进安装包——它们要么能重建，要么只对这台机器有意义。
 * 判定集中在本文件，估算（预览里的体积）与真正复制必须用同一套规则，否则"预览说 20MB、
 * 打包出 2GB"会变成常规现象。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_FILE_MB = 256;

// 目录级排除：名字命中即整棵跳过（大小写不敏感）
const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg',
  'logs',
  'node_modules', // bundleDeps=true 时由 options 放行
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.venv', 'venv', 'env.bak',
  '.gradle', '.idea', '.vscode', '.cache',
  'coverage',
]);

// `build/` 这类目录名不能一刀切：有的工程把它当源码目录用。
// 只有在能确认它是构建输出时才跳过——判据是父目录有 Gradle / Maven 工程文件，
// 或目录里有 intermediates / outputs / generated 这类构建中间产物子目录。
//
// 必须是「确认才跳过」而不是「名字命中就跳过」：Android 工程的
// app/build/intermediates/desugar_graph/.../jar_<hash>_bucket_10/graph.bin
// 单是相对路径就超过 200 字符，进了包之后 Compress-Archive 直接 MAX_PATH 失败，
// 整个包打不出来（ScanVault 就是这么挂的）。
const BUILD_DIR_NAMES = new Set(['build']);
const BUILD_MARKER_FILES = [
  'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'pom.xml', 'gradlew', 'gradlew.bat',
];
const BUILD_MARKER_SUBDIRS = new Set(['intermediates', 'outputs', 'generated', 'kotlin']);

// 文件级排除：这些文件要么是生成物，要么是压缩产物，迁移时没有价值
const SKIP_FILE_RE = [
  /\.log$/i,
  /\.ndjson$/i,
  /\.(zip|7z|rar|tar|gz)$/i,
  /\.(pyc|pyo)$/i,
  /\.(pdb|tmp|bak|swp)$/i,
  /^thumbs\.db$/i,
  /^\.ds_store$/i,
];

function skipDir(name, options) {
  const lower = name.toLowerCase();
  if (lower === 'node_modules') return !options.bundleDeps;
  // keepDirs：少数目录名与生成物同名但其实是源码（ServiceBoard 的 src/logs 就是日志采集模块）。
  // 只在明确的调用点放行，不能全局放开——被迁移工程的 logs/ 仍然必须是生成物。
  if (Array.isArray(options.keepDirs) && options.keepDirs.includes(lower)) return false;
  return SKIP_DIRS.has(lower);
}

/** `build/` 是不是构建输出：父目录有 Gradle/Maven 工程文件，或自身含构建中间产物 */
function isBuildOutputDir(abs, parentDir) {
  if (!BUILD_DIR_NAMES.has(path.basename(abs).toLowerCase())) return false;
  for (const marker of BUILD_MARKER_FILES) {
    try {
      if (fs.existsSync(path.join(parentDir, marker))) return true;
    } catch {
      /* 读不到就当没有 */
    }
  }
  try {
    return fs.readdirSync(abs).some((name) => BUILD_MARKER_SUBDIRS.has(name.toLowerCase()));
  } catch {
    return false;
  }
}

// 安装包自身的产物特征：buildPackage 会往包根写 app.json + install.ps1 + run.ps1，
// 三件套齐了才是"解开/安装过的应用副本"，少一个都当普通目录照常收。
// 为什么专门认它：这种东西被解进某个工程里（调试残留、二次分发目录）再打包，就是包中包，
// 每套一层路径就长一截，最后 Compress-Archive 撞 MAX_PATH，整包打不出来。
const INSTALL_MARK_FILES = ['app.json', 'install.ps1', 'run.ps1'];
function isInstalledAppCopyDir(abs) {
  try {
    return INSTALL_MARK_FILES.every((name) => fs.existsSync(path.join(abs, name)));
  } catch {
    return false;
  }
}

function skipFile(name, options) {
  if (name === '.env' || /^\.env\..+/.test(name)) {
    // `.env` 含密钥，默认不带；`.env.example` 是模板，必须带
    if (name === '.env') return !options.includeEnv;
    if (name === '.env.example') return false;
    // `.env.local` / `.env.production` 与 `.env` 同级对待
    return !options.includeEnv;
  }
  return SKIP_FILE_RE.some((re) => re.test(name));
}

function shouldSkip(entry, rel, options, abs, parentDir) {
  if (entry.isDirectory()) {
    if (skipDir(entry.name, options)) return true;
    // 整个运行期数据树按开关跳过；消费方（如票据 web）每个写入点都有
    // MkdirAll / 建库兜底，目标机首启会自动长出干净的 data/runtime。
    if (!options.includeData && rel.replace(/\\/g, '/') === 'data/runtime') return true;
    // 构建产物目录：确认了才跳过（`build/` 也可能放源码）
    // 包中包：解开/安装过的应用副本不再二次进包（确认三件套齐全才算）
    if (abs && isInstalledAppCopyDir(abs)) return true;
    return Boolean(abs && parentDir && isBuildOutputDir(abs, parentDir));
  }
  if (entry.isFile()) return skipFile(entry.name, options);
  return false;
}

/**
 * 是否允许把 .env 复制进安装包。默认永不。
 *
 * HTTP 层（routes/packaging.js）早就不接受 includeEnv 了，但库层还能被传 true——
 * 将来新增一个调用方（脚本、job、别的 route）就是一条静默的密钥外泄通道。
 * 所以这里加第二道闸：确需迁移密钥时，由本机操作者显式设 BOARD_PACKAGE_INCLUDE_ENV=1。
 */
function envInPackageAllowed() {
  return process.env.BOARD_PACKAGE_INCLUDE_ENV === '1';
}

function normalizeOptions(input) {
  return {
    bundleDeps: Boolean(input && input.bundleDeps),
    // 业务数据（v1.3 规约的 data/runtime：上传、SQLite、APK、密钥…）默认不进包。
    // 分发安装包的常态是「部署空环境」；整环境搬迁才显式勾选 includeData。
    includeData: Boolean(input && input.includeData),
    includeEnv: Boolean(input && input.includeEnv) && envInPackageAllowed(),
    maxFileMB: Number(input && input.maxFileMB) || MAX_FILE_MB,
    keepDirs: Array.isArray(input && input.keepDirs) ? input.keepDirs : [],
  };
}

/**
 * 递归遍历。`visit.file(abs, rel, stat)` 处理文件，`visit.skip(rel, reason)` 记录跳过项。
 * 每 40 个文件让一次事件循环，避免大工程把看板的 3s 轮询卡住。
 */
async function walkTree(root, options, visit) {
  const opts = normalizeOptions(options);
  const maxBytes = opts.maxFileMB * 1024 * 1024;
  let count = 0;

  async function rec(dir, rel) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      visit.skip && visit.skip(rel || '.', `目录读不到：${error.message}`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        visit.skip && visit.skip(childRel, '符号链接（不跟随，避免递归）');
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (shouldSkip(entry, childRel, opts, abs, dir)) {
        visit.skip && visit.skip(childRel, entry.isDirectory()
          ? (childRel === 'data/runtime' ? '业务数据（勾选「随包携带」可带上）' : '生成物目录')
          : '生成物/密钥');
        continue;
      }
      if (entry.isDirectory()) {
        // 空目录也要保留（上传目录 / 缓存目录常是空的，缺了应用可能直接报错）
        if (visit.dir) await visit.dir(abs, childRel);
        await rec(abs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat = null;
      try {
        stat = await fsp.stat(abs);
      } catch (error) {
        visit.skip && visit.skip(childRel, `读不到：${error.message}`);
        continue;
      }
      if (stat.size > maxBytes) {
        visit.skip && visit.skip(childRel, `超过单文件上限 ${opts.maxFileMB}MB`);
        continue;
      }
      await visit.file(abs, childRel, stat);
      count += 1;
      if (count % 40 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  await rec(root, '');
}

/** 估算：与 copyTree 同一套排除规则，预览里的体积因此可信 */
async function estimateTree(root, options, limits) {
  const out = { files: 0, bytes: 0, skipped: 0, truncated: false };
  const maxFiles = (limits && limits.maxFiles) || 300000;
  await walkTree(root, options, {
    file: (abs, rel, stat) => {
      out.files += 1;
      out.bytes += stat.size;
      if (out.files >= maxFiles) {
        out.truncated = true;
        throw new Error('__ESTIMATE_LIMIT__');
      }
    },
    skip: () => { out.skipped += 1; },
  }).catch((error) => {
    if (error.message !== '__ESTIMATE_LIMIT__') throw error;
  });
  return out;
}

/**
 * 复制。返回 { files, bytes, skipped[] }，目录结构原样保留。
 * 只复制常规文件；符号链接一律跳过（Windows junction 跟进去就是死循环）。
 */
async function copyTree(src, dest, options, onProgress) {
  const out = { files: 0, bytes: 0, skipped: [] };
  if (!fs.existsSync(src)) {
    throw new Error(`源目录不存在：${src}`);
  }
  await fsp.mkdir(dest, { recursive: true });

  await walkTree(src, options, {
    dir: async (abs, rel) => {
      await fsp.mkdir(path.join(dest, ...rel.split('/')), { recursive: true });
    },
    file: async (abs, rel, stat) => {
      const target = path.join(dest, ...rel.split('/'));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      try {
        await fsp.copyFile(abs, target);
      } catch (error) {
        // 被占用 / 权限不足：如实记账，别让整包失败
        out.skipped.push({ path: rel, reason: error.message });
        return;
      }
      out.files += 1;
      out.bytes += stat.size;
      if (onProgress && out.files % 20 === 0) onProgress(out.files, out.bytes, rel);
    },
    skip: (rel, reason) => { out.skipped.push({ path: rel, reason }); },
  });

  if (onProgress) onProgress(out.files, out.bytes, '');
  return out;
}

module.exports = {
  MAX_FILE_MB,
  normalizeOptions,
  envInPackageAllowed,
  shouldSkip,
  walkTree,
  estimateTree,
  copyTree,
};
