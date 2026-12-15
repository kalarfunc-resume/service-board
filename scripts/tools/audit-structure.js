#!/usr/bin/env node
'use strict';

/**
 * 代码结构审计（判据见 docs/architecture.md 的取数脚本）—— 只读，不改任何文件。
 *
 * 审的就是两件事：
 *   1. **按领域切分**：目录到底是"领域（名词）"还是"动作（动词）"，跨域依赖占比多少，有没有循环；
 *   2. **领域内 MVC**：控制器有没有落盘/起进程、模板有没有算数据、前端有没有共享全局。
 *
 * 用法：
 *   node scripts/tools/audit-structure.js           # 人读
 *   node scripts/tools/audit-structure.js --json    # 机器读
 *   node scripts/tools/audit-structure.js --top 15  # 只列前 15 个大文件
 *
 * 退出码：审计不是门禁，恒为 0（脚本自身读盘失败才是 1）。
 * 判据写在 docs/architecture.md，本文件只产数字，不含观点。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
// 只跳真正的非源码目录：`src/logs` 是日志领域的代码，不能按名字跳
const SKIP_DIRS = new Set(['node_modules', '.git']);

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const topIndex = args.indexOf('--top');
const topN = topIndex >= 0 ? Math.max(1, Number(args[topIndex + 1]) || 12) : 12;

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/');
const lineCount = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).length;

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

/** src/<domain>/… → domain；src 顶层文件与 server.js 各归一档 */
function domainOf(file) {
  const r = rel(file);
  const m = r.match(/^src\/([^/]+)\//);
  if (m) return m[1];
  if (r.startsWith('src/')) return '(src 顶层)';
  if (r === 'server.js') return '(装配根)';
  return '(外部)';
}

/* ---------------- 1. 规模 ---------------- */

function sizeAudit() {
  const files = {
    backend: walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js')).concat([path.join(ROOT, 'server.js')]),
    views: walk(path.join(ROOT, 'views')),
    scripts: walk(path.join(ROOT, 'public', 'js')).filter((f) => f.endsWith('.js')),
    css: walk(path.join(ROOT, 'public', 'css')).filter((f) => f.endsWith('.css')),
  };

  const dirs = new Map();
  for (const file of files.backend) {
    const key = domainOf(file);
    const row = dirs.get(key) || { domain: key, files: 0, lines: 0 };
    row.files += 1;
    row.lines += lineCount(file);
    dirs.set(key, row);
  }

  const largest = files.backend
    .map((file) => ({ file: rel(file), lines: lineCount(file) }))
    .sort((a, b) => b.lines - a.lines)
    .slice(0, topN);

  const sum = (list) => list.reduce((acc, file) => acc + lineCount(file), 0);
  return {
    backend: {
      files: files.backend.length,
      lines: sum(files.backend),
      domains: [...dirs.values()].sort((a, b) => b.lines - a.lines),
      largest,
    },
    views: { files: files.views.length, lines: sum(files.views) },
    publicJs: { files: files.scripts.length, lines: sum(files.scripts) },
    publicCss: { files: files.css.length, lines: sum(files.css) },
  };
}

/* ---------------- 2. 依赖图：跨域占比 + 循环 ---------------- */

function dependencyAudit(backendFiles) {
  const edges = [];
  for (const file of backendFiles) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      let target = path.resolve(path.dirname(file), match[1]);
      if (!target.endsWith('.js')) target += '.js';
      if (!fs.existsSync(target)) continue;
      edges.push({
        from: rel(file),
        to: rel(target),
        fromDomain: domainOf(file),
        toDomain: domainOf(target),
      });
    }
  }

  const cross = edges.filter((edge) => edge.fromDomain !== edge.toDomain);
  const pairs = new Map();
  for (const edge of cross) {
    const key = `${edge.fromDomain} -> ${edge.toDomain}`;
    pairs.set(key, (pairs.get(key) || 0) + 1);
  }

  // 循环检测（DFS 三色），只报环路径
  const adj = new Map();
  for (const edge of edges) {
    if (!adj.has(edge.from)) adj.set(edge.from, []);
    adj.get(edge.from).push(edge.to);
  }
  const color = new Map();
  const cycles = [];
  const visit = (node, stack) => {
    color.set(node, 1);
    stack.push(node);
    for (const next of adj.get(node) || []) {
      const state = color.get(next) || 0;
      if (state === 1) cycles.push(stack.slice(stack.indexOf(next)).concat(next).join(' -> '));
      else if (state === 0) visit(next, stack);
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const file of backendFiles.map(rel)) if (!color.get(file)) visit(file, []);

  return {
    edges: edges.length,
    crossEdges: cross.length,
    crossRatio: edges.length ? Number((cross.length / edges.length).toFixed(3)) : 0,
    pairs: [...pairs.entries()].map(([pair, count]) => ({ pair, count })).sort((a, b) => b.count - a.count),
    cycles,
  };
}

/* ---------------- 3. MVC 越界扫描 ---------------- */

function scanLines(files, pattern) {
  const hits = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (pattern.test(line)) hits.push({ file: rel(file), line: index + 1, text: line.trim().slice(0, 120) });
    });
  }
  return hits;
}

function mvcAudit(files) {
  const controllers = files.backend.filter((file) => /\/routes\//.test(rel(file).replace(/\\/g, '/')));

  // C 层越界：控制器自己落盘 / 起进程
  const controllerIo = scanLines(controllers, /\b(writeFileSync|writeFile|mkdirSync|rmSync|spawn|execFile|execSync)\s*\(/);

  // V 层越界：模板里算数据
  const viewLogic = scanLines(files.views.filter((f) => f.endsWith('.ejs')), /\.(sort|filter|map|reduce|find)\s*\(/);

  // 前端：共享全局作用域（无模块化的信号）
  const globalFiles = [];
  for (const file of files.scripts.filter((f) => f.endsWith('.js'))) {
    const hits = scanLines([file], /^(window\.[A-Za-z_$]|(async\s+)?function\s+[A-Za-z_$])/);
    if (hits.length) globalFiles.push({ file: rel(file), globals: hits.length });
  }

  // 持久化落点：Model 层是否只有一个入口
  const persistence = scanLines(
    files.backend,
    /path\.join\(\s*ROOT,\s*'(data|config)'|DATA_DIR|SERVICES_META/,
  );

  return {
    controllers: controllers.map(rel),
    controllerIo,
    viewLogic,
    globals: globalFiles.sort((a, b) => b.globals - a.globals),
    persistence,
  };
}

/* ---------------- 输出 ---------------- */

function main() {
  const sizes = sizeAudit();
  const backendFiles = walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.js')).concat([path.join(ROOT, 'server.js')]);
  const deps = dependencyAudit(backendFiles);
  const mvc = mvcAudit({
    backend: backendFiles,
    views: walk(path.join(ROOT, 'views')),
    scripts: walk(path.join(ROOT, 'public', 'js')),
  });

  const report = { generatedAt: new Date().toISOString(), sizes, deps, mvc };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const pad = (text, width) => String(text).padEnd(width);
  console.log('\n=== 规模 ===');
  console.log(`后端  ${sizes.backend.files} js / ${sizes.backend.lines} 行   模板 ${sizes.views.files} / ${sizes.views.lines} 行   `
    + `前端 ${sizes.publicJs.files} / ${sizes.publicJs.lines} 行   CSS ${sizes.publicCss.files} / ${sizes.publicCss.lines} 行`);
  console.log('\n按目录（领域判据：名词=领域，动词=动作）：');
  for (const row of sizes.backend.domains) console.log(`  ${pad(row.domain, 14)} ${String(row.files).padStart(3)} 文件 ${String(row.lines).padStart(6)} 行`);

  console.log(`\n最大的 ${sizes.backend.largest.length} 个文件：`);
  for (const row of sizes.backend.largest) console.log(`  ${pad(row.file, 34)} ${String(row.lines).padStart(5)} 行`);

  console.log('\n=== 依赖方向 ===');
  console.log(`内部 require 边 ${deps.edges}   跨领域 ${deps.crossEdges}（${(deps.crossRatio * 100).toFixed(1)}%）   循环 ${deps.cycles.length}`);
  for (const item of deps.pairs.slice(0, 10)) console.log(`  ${String(item.count).padStart(3)}  ${item.pair}`);
  if (deps.cycles.length) {
    console.log('  循环依赖：');
    for (const cycle of deps.cycles) console.log(`    ${cycle}`);
  }

  console.log('\n=== MVC 越界 ===');
  console.log(`控制器自己落盘/起进程：${mvc.controllerIo.length} 处`);
  for (const hit of mvc.controllerIo) console.log(`  ${pad(`${hit.file}:${hit.line}`, 34)} ${hit.text}`);
  console.log(`模板里算数据：${mvc.viewLogic.length} 处`);
  for (const hit of mvc.viewLogic.slice(0, 8)) console.log(`  ${pad(`${hit.file}:${hit.line}`, 34)} ${hit.text}`);
  console.log(`前端共享全局的文件：${mvc.globals.length} 个（顶层符号合计 ${mvc.globals.reduce((sum, item) => sum + item.globals, 0)}）`);
  for (const hit of mvc.globals) console.log(`  ${pad(hit.file, 34)} ${hit.globals}`);
  console.log(`持久化落点：${mvc.persistence.length} 处，分布在 ${new Set(mvc.persistence.map((hit) => hit.file.split('/')[1] || 'root')).size} 个目录`);

  console.log('\n判据：docs/architecture.md');
}

try {
  main();
} catch (error) {
  console.error('[audit-structure] 失败：', error && error.message ? error.message : error);
  process.exit(1);
}
