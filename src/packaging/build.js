'use strict';

/**
 * 应用包构建：把一份 plan 落成可拷贝的目录，再压成 zip。
 *
 * 包内结构（解压后）：
 *   <slug>/
 *     app.json              安装清单：应用名 / 版本 / 服务 / 端口契约 / 外部依赖
 *     install.ps1           一键安装：分配端口、写 .env、装依赖、建桌面快捷方式
 *     run.ps1               一键运行：拉起阉割版面板 + 启动迁移过来的服务
 *     uninstall.ps1         卸载：停服务、删目录、删快捷方式
 *     安装说明.txt
 *     board/                阉割版运维面板（ServiceBoard 运行副本，data/services 只有迁移的卡）
 *     services/<id>/        各工程文件（日志 / 缓存 / node_modules 默认不进包）
 *
 * 面板的 `data/services/_meta.json` 里 projectsRoot 写成 `..\services`：
 * 安装脚本会改写成绝对路径；即使不改，从 board/ 目录启动也能正确解析，包因此可平移。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = require('../core/root');
const localpath = require('../core/localpath');
const catalog = require('../services/catalog');
const files = require('./files');
const modelEngines = require('./engines');

const PACKAGES_DIR = path.join(ROOT, 'data', 'packages');
const TEMPLATES_DIR = path.join(__dirname, 'templates');
const BOARD_MAX_FILE_MB = 512;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function copyFileSafe(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

/**
 * PowerShell 5.1 只把带 BOM 的 .ps1 当 UTF-8；没有 BOM 就按系统 ANSI 读，
 * 中文注释会变乱码，严重时连引号都跟着坏掉（脚本直接语法错误）。
 * 仓库里的模板可以不写 BOM，但打包时一律补上。
 */
function copyPsTemplate(from, to) {
  if (!fs.existsSync(from)) throw new Error(`打包模板缺失：${from}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const text = fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, '');
  fs.writeFileSync(to, `\uFEFF${text}`, 'utf8');
}

function quotePs(text) {
  return `'${String(text).replace(/'/g, "''")}'`;
}

/** 用 PowerShell 的 Compress-Archive 打 zip：不引第三方依赖，Win10 自带 */
function zipDirectory(stageDir, zipPath) {
  return new Promise((resolve, reject) => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      // 报错文本是中文；不固定 UTF-8 的话 stderr 按控制台代码页（cp936）写出来，
      // Node 按 utf8 解码就成乱码，压缩失败时根本看不出是哪条路径出的问题
      'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
      `Compress-Archive -Path ${quotePs(stageDir)} -DestinationPath ${quotePs(zipPath)} -CompressionLevel Optimal -Force`,
    ].join('; ');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`压缩失败（exit=${code}）：${stderr.trim().slice(-800) || '无输出'}`
        + '（常见原因：包内路径过长超过 MAX_PATH、文件被其他进程占用；'
        + 'Android / Gradle 工程的 build/ 目录属于构建产物，打包规则会自动排除）'));
    });
  });
}

/**
 * 含 WSL 镜像的包用 bsdtar（Win10 自带 tar.exe）打包：支持 >4GB 单文件，
 * 不压缩（rootfs.tar 本身已是大头，再压一遍要十几分钟，得不偿失）。
 */
function tarDirectory(stageDir, tarPath) {
  return new Promise((resolve, reject) => {
    const parent = path.dirname(stageDir);
    const name = path.basename(stageDir);
    const child = spawn('tar.exe', ['-cf', tarPath, '-C', parent, name], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar 打包失败（exit=${code}）：${stderr.trim().slice(-600) || '无输出'}`));
    });
  });
}

function timestamp() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** 阉割版面板的 data/services/_meta.json：只改标题与工程根，层/域词表照抄 */
function boardMetaOf(plan) {
  const source = path.join(catalog.SERVICES_META);
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    meta = {};
  }
  const out = {
    title: plan.app.title,
    refreshMs: meta.refreshMs || 3000,
    probeTimeoutMs: meta.probeTimeoutMs || 6000,
    // 安装脚本会改成 <installDir>\services；不改也能从 board/ 目录启动（相对 CWD）
    projectsRoot: '..\\services',
    envRoots: Array.isArray(meta.envRoots) ? meta.envRoots : [],
    layerLabels: Array.isArray(meta.layerLabels) ? meta.layerLabels : [],
    domainLabels: Array.isArray(meta.domainLabels) ? meta.domainLabels : [],
  };
  return out;
}

function boardConfigOf(plan) {
  return {
    $doc: '由 ServiceBoard「打包为应用」生成的阉割版面板地址。安装脚本会按目标机器空闲端口改写 port；'
      + '面板只服务本安装包迁移过来的服务，不是平台自身（平台自身固定 9000）。',
    host: '127.0.0.1',
    port: plan.app.boardPort,
    lite: {
      appId: plan.app.id,
      appName: plan.app.name,
      version: plan.app.version,
    },
  };
}

function appManifestOf(plan) {
  return {
    schema: 1,
    appId: plan.app.id,
    appName: plan.app.name,
    title: plan.app.title,
    version: plan.app.version,
    slug: plan.app.slug,
    builtAt: new Date().toISOString(),
    builtFrom: plan.app.projectsRoot,
    board: {
      dir: 'board',
      preferredPort: plan.app.boardPort,
    },
    install: {
      dirName: plan.app.id,
      defaultDir: `%LOCALAPPDATA%\\ServiceBoardApps\\${plan.app.id}`,
      shortcutName: `${plan.app.name} · 运维平台`,
    },
    options: plan.options,
    services: plan.services.map((info) => ({
      id: info.id,
      name: info.name,
      dir: info.id,
      kind: info.kind,
      runtime: info.runtime,
      nodeRoot: info.nodeRoot,
      packageJson: info.packageJson,
      requirements: info.requirements,
      venv: info.venv,
      pyproject: info.pyproject,
      goMod: info.goMod,
      startScript: info.startScript,
      healthPath: info.healthPath,
      webPath: info.webPath,
      envExample: info.envExample,
      ports: info.ports,
      fixedPorts: info.fixedPorts,
      bundledNodeModules: info.bundledNodeModules,
    })),
    // 包内模型引擎：三类运行方式，安装脚本按 kind 分别处理（Windows 进程 / WSL 单元 / 共享引擎）
    distro: plan.app.distro,
    needsWsl: Boolean(plan.needsWsl),
    selectedModels: plan.selectedModels || {},
    replaced: plan.replaced || [],
    engines: (plan.engines || []).map((engine) => ({
      key: engine.key,
      kind: engine.kind,
      sliceId: engine.sliceId,
      label: engine.label,
      models: engine.models,
      capabilities: engine.capabilities,
      module: engine.module,
      unit: engine.unit,
      distro: engine.distro,
      preferredPort: engine.port,
      healthPath: engine.healthPath,
      bootTimeoutMs: engine.bootTimeoutMs,
      requirements: engine.requirements,
      pythonHint: engine.pythonHint,
      dir: engine.kind === 'win-worker' ? `resources/engines/${engine.sliceId}` : '',
      weightMap: engine.weightMap || [],
      sliceId: engine.sliceId || '',
      wslWeights: engine.wslWeights || [],
      env: engine.env || {},
      consumers: engine.consumers || [],
    })),
    router: {
      dir: 'runtime',
      file: 'router.js',
      config: 'runtime/router.json',
      preferredPort: 8765,
      // 能力域 → 路径前缀；安装时按引擎真实端口重建 runtime/router.json
      routes: plan.engineRoutes || {},
    },
    // 旧版安装脚本读 resources：保留空数组，避免老包/新脚本互相踩
    resources: [],
    excluded: plan.excluded,
    warnings: plan.warnings,
    totalFiles: plan.totalFiles,
    totalBytes: plan.totalBytes,
  };
}

function readmeOf(plan) {
  const lines = [
    `${plan.app.name} v${plan.app.version} · 迁移安装说明`,
    ''.padEnd(60, '='),
    '',
    '这个包由 ServiceBoard「打包为应用」生成：面板只显示本包迁移的服务，不包含平台自身。',
    '模型能力以"包内引擎"的形式随包（worker 代码 + 运行时 + 权重），**不包含 ModelGateWay**：',
    '安装后由包内 runtime\\router.js 在 127.0.0.1:{{PORT}} 对外，消费者配置无需改动。',
    '',
    '一、安装（Windows，PowerShell 5.1+）',
    '  1. 解压包文件到任意目录（.zip 或 .tar；含 WSL 镜像的包是 .tar，Windows 10+ 可用 tar -xf 解）；',
    '  2. 右键 install.ps1 →「使用 PowerShell 运行」，或：',
    '       powershell -ExecutionPolicy Bypass -File .\\install.ps1',
    '  3. 指定安装位置与面板端口（都可省略，省略时自动选空闲端口）：',
    '       .\\install.ps1 -InstallDir "D:\\Apps\\' + plan.app.id + '" -BoardPort 9000',
    '  4. 装完桌面会出现「' + plan.app.name + ' · 运维平台」快捷方式。',
    plan.needsWsl
      ? '  注意：本包含 WSL 运行时，目标机器需启用 WSL2（wsl --install 或"启用或关闭 Windows 功能"里的'
        + '「适用于 Linux 的 Windows 子系统」+「虚拟机平台」），首次安装会导入私有发行版（约数分钟）。'
      : '',
    '',
    '二、安装参数',
    '  -InstallDir <路径>  安装目录，默认 %LOCALAPPDATA%\\ServiceBoardApps\\' + plan.app.id,
    '  -BoardPort <端口>   运维面板端口；被占用时安装会失败（请换一个）',
    '  -BasePort <端口>    服务端口分配起点；省略则优先沿用各服务原端口，冲突时向后顺延',
    '  -Force              覆盖已有安装（会删掉目标目录）',
    '  -SkipDeps           跳过 npm / pip 依赖安装',
    '  -NoShortcut         不创建桌面快捷方式',
    '  -StartNow           安装完成后立即启动',
    '  -SkipEngines        不建 Windows worker 的 venv、不导入 WSL（只落地文件，运行时手工补）',
    '  -WslDistro <名字>   包内 WSL 发行版名，默认 ' + plan.app.id + '-runtime（与机器上已有发行版互不影响）',
    '  -RouterPort <端口>  能力路由端口；默认优先 8765，被占用时顺延并改写消费者 .env',
    '',
    '三、一键运行',
    '  双击桌面快捷方式，或运行安装目录下的 run.ps1：',
    '    -BoardOnly   只开面板，不自动启动服务',
    '    -NoBrowser   不自动打开浏览器',
    '  run.ps1 会先拉起包内引擎（Windows worker / WSL 单元）与能力路由，探活通过后再开面板，',
    '  最后调用 /api/control/all/start；也可以在面板上单独启动 / 停止 / 重启业务服务。',
    '',
    '四、迁移过来的服务与端口（安装时会自动检测冲突并重新分配）',
  ];
  for (const info of plan.services) {
    const ports = info.ports.length
      ? info.ports.map((port) => `${port.key}=${port.preferred || '自动'}`).join('、')
      : (info.fixedPorts.length ? `固定 ${info.fixedPorts[0].value}` : '无端口');
    // 源机器的绝对路径对新机器没意义，写成包内相对目录
    lines.push(`  - ${info.name}（${info.id}）  ${ports}  ·  services/${info.id}`);
  }
  if (plan.engines && plan.engines.length) {
    lines.push('', '包内模型引擎（不经过 ModelGateWay，安装时分配/确认端口，run.ps1 自动拉起）');
    for (const engine of plan.engines) {
      const users = engine.consumers.map((item) => item.name || item.service).join('、');
      const kindLabel = { 'win-worker': 'Windows worker', 'wsl-vllm': 'WSL vLLM', 'wsl-comfyui': 'WSL ComfyUI' }[engine.kind] || engine.kind;
      lines.push(`  - ${engine.label}（${kindLabel}）  模型 ${engine.models.join('、')}  `
        + `端口 ${engine.port || '自动'}  约 ${Math.round(engine.sizeBytes / 1024 ** 2)} MB  → ${users}`);
    }
    lines.push(
      '  说明：Windows worker 的 venv 在安装时按 requirements.txt 重建（需 Python 3.10+）；',
      '        WSL 单元与权重在 runtime\\wsl\\rootfs.tar 里，安装时导入为私有发行版，系统里已有的 Ubuntu 不受影响。',
    );
  }
  if (plan.excluded.length) {
    lines.push('', '五、本包未包含的外部依赖（需要在目标机器上自行提供）');
    for (const item of plan.excluded) {
      lines.push(`  - ${item.name}（${item.id}）：${item.reason}`);
    }
  }
  if (plan.warnings.length) {
    lines.push('', '六、注意事项');
    for (const text of plan.warnings) lines.push(`  - ${text}`);
  }
  lines.push(
    '',
    '七、密钥与 .env',
    plan.options.includeEnv
      ? '  本包已包含各服务的 .env（含密钥）：请妥善保管这个包文件，安装脚本只会改写端口键。'
      : '  本包默认不带 .env（避免泄漏密钥）：安装时从 .env.example 生成 .env 并写入端口；'
        + '数据库口令、Token 等请安装后手工补全，否则服务可能启动失败。',
    '',
    '八、卸载',
    '  运行安装目录下的 uninstall.ps1；加 -KeepData 可保留 data/ 与日志。',
    '',
  );
  return lines.join('\r\n');
}

/** 面板代码副本：只带运行需要的目录，不带 data/packages、logs、data/run 等生成物 */
async function copyBoard(plan, stage, onProgress) {
  const boardDir = path.join(stage, 'board');
  fs.mkdirSync(boardDir, { recursive: true });

  for (const name of ['server.js', 'package.json', 'package-lock.json', 'start.ps1']) {
    copyFileSafe(path.join(ROOT, name), path.join(boardDir, name));
  }
  // 面板自身的「重启」按钮依赖这个助手（src/core/selfrestart.js 里写死了 scripts/restart-board.ps1）
  copyFileSafe(path.join(ROOT, 'scripts', 'restart-board.ps1'), path.join(boardDir, 'scripts', 'restart-board.ps1'));

  // src/logs 是日志采集模块（不是生成物目录）；服务工程的 logs/ 仍然照常排除
  const opts = { includeEnv: true, bundleDeps: true, maxFileMB: BOARD_MAX_FILE_MB, keepDirs: ['logs'] };
  for (const [index, dir] of ['src', 'views', 'public', 'node_modules'].entries()) {
    const from = path.join(ROOT, dir);
    if (!fs.existsSync(from)) continue;
    await files.copyTree(from, path.join(boardDir, dir), opts, (count, bytes, rel) => {
      if (rel) onProgress(5 + index * 2, `复制面板 ${dir}/…`);
    });
  }

  writeJson(path.join(boardDir, 'config', 'board.json'), boardConfigOf(plan));
  writeJson(path.join(boardDir, 'data', 'services', '_meta.json'), boardMetaOf(plan));

  // 词表是面板渲染状态/图标的真源，必须随包走
  copyFileSafe(localpath.resolve('data/dictionary.json'), path.join(boardDir, 'data', 'dictionary.json'));
  // data/logrules.json 不随包：它是按源机器日志**绝对路径**登记的解析调参数据，
  // 路径到新机器上必然对不上（而且会把旧机器的 {{PROJECTS_ROOT}} 路径带进包）。
  // 缺这个文件时 logrules 按「全部自动识别」处理，日志页照常可用。

  for (const [id, card] of Object.entries(plan.cards)) {
    writeJson(path.join(boardDir, 'data', 'services', `${id}.json`), card);
  }
  onProgress(13, '面板就绪');
}

/**
 * pip 在 Windows 上按系统 locale（中文是 cp936）猜测 requirements.txt 编码；
 * 工程里的文件通常是无 BOM 的 UTF-8，中文注释会让 pip 直接 UnicodeDecodeError。
 * 复制到包里后统一补一行 PEP 263 编码声明（已在源码里声明的保持原样）。
 */
function normalizeRequirements(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      normalizeRequirements(full);
      continue;
    }
    if (!entry.isFile() || !/^requirements.*\.txt$/i.test(entry.name)) continue;
    try {
      const raw = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
      const head = raw.split(/\r?\n/, 2).join('\n');
      if (/coding[:=]\s*utf-?8/i.test(head)) continue;
      fs.writeFileSync(full, `# -*- coding: utf-8 -*-\n${raw}`, 'utf8');
    } catch {
      /* 单个文件失败不阻塞打包；pip 阶段还会报出来 */
    }
  }
}

/** Windows 绝对路径 → WSL 内 /mnt/<盘>/... （给 rootfs 构建脚本用） */
function toWslPath(winPath) {
  const abs = path.resolve(winPath);
  const drive = abs.slice(0, 2).toLowerCase().replace(':', '');
  return `/mnt/${drive}/${abs.slice(3).replace(/\\/g, '/')}`;
}

/**
 * Windows 侧引擎：复制 worker 代码与权重。
 * venv 不进包（不可跨机复制），安装时按 requirements.txt 在 runtime\<id> 下重建。
 */
async function copyEngines(plan, stage, onProgress) {
  const list = (plan.engines || []).filter((engine) => engine.kind === 'win-worker');
  if (!list.length) return;

  // workers 根目录下的共享 Python 模块（workerlog.py / visionlib.py …）是切片 import 的依赖
  const workersRootDir = plan.engines[0].codeDir ? path.dirname(plan.engines[0].codeDir) : '';
  if (workersRootDir) {
    try {
      for (const entry of fs.readdirSync(workersRootDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.py$/i.test(entry.name)) {
          copyFileSafe(path.join(workersRootDir, entry.name), path.join(stage, 'resources', entry.name));
        }
      }
    } catch {
      /* 复制切片时还会再检查 */
    }
  }

  for (const [index, engine] of list.entries()) {
    const dest = path.join(stage, 'resources', 'engines', engine.sliceId);
    onProgress(81, `复制引擎 ${engine.label}（Windows worker）…`);
    await files.copyTree(engine.codeDir, dest, {
      includeEnv: false,
      bundleDeps: false,
      maxFileMB: files.MAX_FILE_MB,
    }, () => {});
    normalizeRequirements(dest);

    // 权重：runtime.env 里登记的磁盘路径 + 型号家目录下的 models/cache
    const weightMap = [];
    for (const source of engine.windowsWeights || []) {
      const base = path.basename(source);
      const entries = [];
      modelEngines.walkWindowsWeights(source, `weights/${base}`, entries, new Set());
      for (const item of entries) {
        const target = path.join(dest, item.to);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try { fs.copyFileSync(item.from, target); } catch { /* 单个文件失败不阻塞整包 */ }
      }
      weightMap.push({
        from: source,
        to: `resources/engines/${engine.sliceId}/weights/${base}`,
        files: entries.length,
      });
    }
    engine.weightMap = weightMap;
    onProgress(83, `引擎 ${engine.label} 就绪（${weightMap.reduce((sum, item) => sum + item.files, 0)} 个权重文件）`);
  }
}

/** WSL 镜像要带进 rootfs 的路径：基础系统 + venv + 引擎本体 + 选中模型的权重 */
function rootfsIncludesOf(plan) {
  const includes = new Set();
  for (const engine of plan.engines || []) {
    if (engine.kind === 'wsl-vllm') includes.add(modelEngines.WSL_PATHS.venv);
    if (engine.kind === 'wsl-comfyui') {
      includes.add(modelEngines.WSL_PATHS.venvImg);
      includes.add(modelEngines.WSL_PATHS.comfy);
    }
    for (const posix of engine.wslWeights || []) includes.add(posix);
  }
  return [...includes].sort();
}

/**
 * 生成并执行 rootfs 构建脚本（在 WSL 内跑）。
 *
 * 只导出基础系统与勾选引擎的目录：/opt/models 有 70G，整盘导出既没意义也没法分发。
 * 排除 /mnt /proc /sys /dev /run /home 与各种缓存，导入后由 WSL 自己重建。
 */
async function buildWslRootfs(plan, stage, onProgress) {
  if (!plan.needsWsl) return null;
  const dir = path.join(stage, 'runtime', 'wsl');
  fs.mkdirSync(dir, { recursive: true });
  const tarPath = path.join(dir, 'rootfs.tar');
  const includes = rootfsIncludesOf(plan);
  if (!includes.length) throw new Error('需要 WSL 引擎，但没有可导出的运行时目录');

  const scriptPath = path.join(dir, 'build-rootfs.sh');
  const lines = [
    '#!/usr/bin/env bash',
    '# 由 ServiceBoard 打包生成：按勾选的引擎裁剪 WSL 根文件系统，供目标机器 wsl --import。',
    'set -euo pipefail',
    `OUT='${toWslPath(tarPath)}'`,
    'TMP="${OUT}.part"',
    'rm -f "$TMP"',
    'BASE="./bin ./etc ./lib ./lib64 ./sbin ./usr ./var"',
    'for p in ' + includes.map((item) => `'${item}'`).join(' ') + '; do',
    '  [ -e "/$p" ] || { echo "缺少路径：/$p" >&2; exit 2; }',
    'done',
    'tar -C / -cf "$TMP" \\',
    "  --exclude='./var/cache/*' --exclude='./var/lib/docker/*' --exclude='./var/log/*' \\",
    "  --exclude='./mnt/*' --exclude='./proc/*' --exclude='./sys/*' --exclude='./dev/*' \\",
    "  --exclude='./run/*' --exclude='./tmp/*' --exclude='./home/*' --exclude='./root/*' \\",
    "  --exclude='./opt/models/*' --exclude='./opt/src/*' \\",
    '  ./bin ./etc ./lib ./lib64 ./sbin ./usr ./var ' + includes.map((item) => `'./${item.replace(/^\/+/, '')}'`).join(' '),
    'tar -C / -rf "$TMP" ' + includes
      .filter((item) => item.startsWith('/opt/models') || item.startsWith('/opt/src'))
      .map((item) => `'./${item.replace(/^\/+/, '')}'`).join(' '),
    'mv "$TMP" "$OUT"',
    'echo "rootfs 完成：$OUT"',
    '',
  ];
  fs.writeFileSync(scriptPath, lines.join('\n'), 'utf8');

  onProgress(84, `导出 WSL 运行时镜像（${includes.length} 个路径，可能耗时十几分钟）…`);
  const { execFileSync } = require('node:child_process');
  try {
    execFileSync('wsl.exe', [
      '-d', plan.app.distro || 'Ubuntu', '-u', 'root', '--', 'bash', toWslPath(scriptPath),
    ], { timeout: 60 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    throw new Error(`导出 WSL 运行时失败：${String(error.stderr || error.message).slice(-600)}`
      + '（确认 WSL 发行版可用、目标盘剩余空间足够）');
  }
  const size = fs.existsSync(tarPath) ? fs.statSync(tarPath).size : 0;
  if (!size) throw new Error('导出 WSL 运行时时没有生成 rootfs.tar');
  onProgress(90, `WSL 运行时镜像就绪（${(size / 1024 ** 3).toFixed(1)} GB）`);
  fs.rmSync(scriptPath, { force: true });
  return { file: tarPath, size };
}

/** 包内路由：router.js 是固定模板，router.json 由安装脚本写入真实端口 */
function writeRouter(plan, stage) {
  if (!plan.engines || !plan.engines.length) return null;
  const runtimeDir = path.join(stage, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  copyFileSafe(path.join(TEMPLATES_DIR, 'router.js'), path.join(runtimeDir, 'router.js'));
  writeJson(path.join(runtimeDir, 'router.json'), {
    $doc: '安装时由 install.ps1 改写 port 与 engines[].port；router.js 只做路径分流，不是模型网关。',
    port: 0,
    routes: plan.engineRoutes || {},
  });
  return { file: 'runtime/router.js' };
}

async function buildPackage(plan, options, onProgress) {
  const report = typeof onProgress === 'function' ? onProgress : () => {};
  const jobStamp = options.jobStamp || timestamp();
  const tmpRoot = path.join(PACKAGES_DIR, '.tmp', jobStamp);
  const stage = path.join(tmpRoot, plan.app.slug);
  const skipped = [];

  await fsp.rm(tmpRoot, { recursive: true, force: true });
  await fsp.mkdir(stage, { recursive: true });

  report(2, '准备面板…');
  await copyBoard(plan, stage, report);

  const copyOpts = {
    includeEnv: plan.options.includeEnv,
    bundleDeps: plan.options.bundleDeps,
    includeData: plan.options.includeData,
    maxFileMB: files.MAX_FILE_MB,
  };
  const total = plan.services.length || 1;
  for (const [index, info] of plan.services.entries()) {
    const from = info.workDir;
    const to = path.join(stage, 'services', info.id);
    const base = 14 + (index / total) * 66;
    const span = 66 / total;
    report(base, `复制 ${info.name}（${info.id}）…`);
    const result = await files.copyTree(from, to, copyOpts, (count, bytes, rel) => {
      const frac = info.estimate && info.estimate.bytes
        ? Math.min(0.98, bytes / info.estimate.bytes)
        : 0.5;
      report(Math.min(80, base + span * frac), `复制 ${info.name}…`);
    });
    if (result.skipped.length) {
      skipped.push(...result.skipped.map((item) => ({ service: info.id, ...item })));
    }
    normalizeRequirements(to);
    report(base + span, `${info.name} 复制完成（${result.files} 个文件）`);
  }

  await copyEngines(plan, stage, report);
  writeRouter(plan, stage);
  await buildWslRootfs(plan, stage, report);

  for (const name of ['install.ps1', 'run.ps1', 'uninstall.ps1']) {
    copyPsTemplate(path.join(TEMPLATES_DIR, name), path.join(stage, name));
  }
  writeJson(path.join(stage, 'app.json'), appManifestOf(plan));
  fs.writeFileSync(path.join(stage, '安装说明.txt'), `\uFEFF${readmeOf(plan)}`, 'utf8');

  // 把复制阶段被跳过的文件写进包内诊断文件：出问题时不用回来问"为什么少文件"
  if (skipped.length) {
    writeJson(path.join(stage, 'skipped-files.json'), {
      note: '这些文件按打包规则被跳过（生成物 / 密钥 / 超过单文件上限 / 被占用）',
      skipped,
    });
  }

  // 压缩前先把超长路径点名：Compress-Archive 走 WinPS 的老式目录枚举，任意一条路径
  // 总长超过 MAX_PATH 就整包失败，且只报最后一条，前面几分钟的复制全白花。
  // 按暂存目录的**实际**长度算（换个安装根目录结果就不同），所以只能在这里查。
  const pathBudget = 255;
  const offenders = [];
  async function scanLong(dir) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (child.length > pathBudget) offenders.push(path.relative(stage, child));
      if (entry.isDirectory()) await scanLong(child);
    }
  }
  await scanLong(stage);
  if (offenders.length) {
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw new Error(`包内路径过长（MAX_PATH），已列出 ${offenders.length} 条，前 3 条：`
      + `
${offenders.slice(0, 3).join('\n')}`
      + '\n通常是把上一版安装包或安装目录解进了工程里；把它们移出工程或删掉再打。');
  }

  // 含 WSL 引擎时 zip 不可用（Compress-Archive 对单文件 >2GB / 总量都有上限），
  // 改用 Windows 自带 bsdtar 打成 .tar；没有引擎的包仍走 zip。
  await fsp.mkdir(PACKAGES_DIR, { recursive: true });
  const format = plan.needsWsl ? 'tar' : 'zip';
  const fileName = `${plan.app.slug}-${jobStamp}.${format}`;
  const outPath = path.join(PACKAGES_DIR, fileName);
  report(91, format === 'tar' ? '打包成 tar（含 WSL 镜像，体积较大）…' : '压缩安装包…');
  try {
    if (format === 'tar') await tarDirectory(stage, outPath);
    else await zipDirectory(stage, outPath);
  } catch (error) {
    // 压缩失败也把暂存目录收掉，否则 .tmp 会越积越大
    await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  report(97, '清理临时目录…');
  await fsp.rm(tmpRoot, { recursive: true, force: true });

  const stat = await fsp.stat(outPath);
  report(100, '打包完成');
  return {
    file: outPath,
    fileName,
    format,
    size: stat.size,
    skipped,
  };
}

module.exports = {
  PACKAGES_DIR,
  TEMPLATES_DIR,
  buildPackage,
  timestamp,
};
