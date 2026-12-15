#!/usr/bin/env node
'use strict';

/**
 * 跨工程目录契约体检（docs/project-layout.md）—— **CLI 外壳**。
 *
 * 判定规则全部在 src/services/layout.js（/registry 页也用同一份，禁止在这里再写一套）。
 * 本文件只做三件事：解析参数、打印结果、-Fix 补骨架（写文件是 CLI 职责，不进 Web 进程）。
 *
 * 用法：
 *   node scripts/tools/check-layout.js            # 全量，人读
 *   node scripts/tools/check-layout.js --json     # 机器读
 *   node scripts/tools/check-layout.js Stock      # 单个工程（服务卡 id 或目录名）
 *   node scripts/tools/check-layout.js -Fix       # 只补骨架
 *
 * 退出码：有 error → 1，否则 0。
 */

const fs = require('node:fs');
const path = require('node:path');
const layout = require('../../src/services/layout');
const paths = require('../../src/services/paths');
const localpath = require('../../src/core/localpath');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVICES_DIR = localpath.resolveDir('data/services');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const doFix = args.includes('-Fix') || args.includes('--fix');
const only = args.find((a) => !a.startsWith('-') && !/^fix$/i.test(a)) || '';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function loadCards() {
  let names = [];
  try {
    names = fs.readdirSync(SERVICES_DIR)
      .filter((n) => n.toLowerCase().endsWith('.json') && !n.startsWith('_'));
  } catch (error) {
    console.error(`读不到 data/services/：${error.message}`);
    process.exit(2);
  }
  const cards = [];
  for (const name of names) {
    const raw = readJson(path.join(SERVICES_DIR, name));
    if (!raw || typeof raw !== 'object') continue;
    if (!raw.id) raw.id = name.replace(/\.json$/i, '');
    cards.push(raw);
  }
  return cards;
}

function envKeys(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return new Set([...text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]));
  } catch {
    return null;
  }
}

/** -Fix：补骨架 + 追加 board 段；不覆盖已有键、不改 .env、不进入前端资源根（public/ 或 web/） */
function fixProject(project) {
  const { dir, name, card } = project;
  const actions = [];
  const appFile = path.join(dir, 'config', 'app.json');
  const app = readJson(appFile);
  const profile = (app && app.board && app.board.profile) || layout.inferProfile(dir);
  const board = layout.inferBoard(card, dir, profile);

  if (!app) {
    const payload = {
      name,
      title: String(card.name || name).includes(' · ') ? card.name : `${card.name || name} · ${name}`,
    };
    if (Object.keys(board).length) payload.board = board;
    fs.mkdirSync(path.dirname(appFile), { recursive: true });
    fs.writeFileSync(appFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    actions.push('生成 config/app.json');
  } else if (Object.keys(board).length) {
    const current = app.board && typeof app.board === 'object' ? app.board : null;
    if (current) {
      const missingKeys = Object.keys(board).filter((key) => !(key in current));
      if (missingKeys.length) {
        actions.push(`board 已存在，缺 ${missingKeys.join('/')}（请手工补，避免重排整份文件）`);
      }
    } else {
      const text = layout.insertBoardText(fs.readFileSync(appFile, 'utf8'), board);
      if (text) {
        fs.copyFileSync(appFile, `${appFile}.bak`);
        fs.writeFileSync(appFile, text, 'utf8');
        actions.push('追加 board 段（原文件已备份 .bak）');
      }
    }
  }

  const envRel = (board && board.env) || '.env';
  const envFile = path.join(dir, envRel);
  const exampleFile = `${envFile}.example`;
  if (fs.existsSync(envFile) && !fs.existsSync(exampleFile)) {
    const keys = envKeys(envFile);
    if (keys && keys.size) {
      const body = `# ${name} 环境变量模板（值留空，按需填写）\n${[...keys].map((k) => `${k}=`).join('\n')}\n`;
      fs.writeFileSync(exampleFile, body, 'utf8');
      actions.push('生成 .env.example（仅键名）');
    }
  }

  const logsDir = path.join(dir, 'logs');
  if (!fs.existsSync(logsDir)) {
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, '.gitkeep'), '', 'utf8');
    actions.push('创建 logs/');
  }
  return actions;
}

function main() {
  const cards = loadCards();
  // CLI 不吃缓存：每次都要看磁盘当前状态
  const result = layout.scan(cards, { only, ttl: 0 });
  if (only && !result.checked) {
    console.error(`没有匹配的工程：${only}`);
    process.exit(2);
  }

  const fixed = [];
  if (doFix) {
    // 必须与 scan 同口径：先归一化 workDir，否则 './NotifyService' 会被按 cwd 解析
    const normalized = cards.map((card) => paths.normalizeRaw(card, result.projectsRoot));
    const projects = layout.groupProjects(normalized, result.projectsRoot, []);
    for (const project of projects.values()) {
      if (only && project.name.toLowerCase() !== only.toLowerCase()
        && String(project.card.id).toLowerCase() !== only.toLowerCase()) continue;
      const actions = fixProject(project);
      if (actions.length) fixed.push({ project: project.name, actions });
    }
  }

  const summary = {
    projectsRoot: result.projectsRoot,
    checked: result.checked,
    skipped: result.skipped.length,
    error: result.findings.filter((f) => f.level === 'error').length,
    warn: result.findings.filter((f) => f.level === 'warn').length,
    info: result.findings.filter((f) => f.level === 'info').length,
    fixed,
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      generatedAt: new Date().toISOString(),
      summary,
      skipped: result.skipped,
      findings: result.findings,
    }, null, 2)}\n`);
    process.exit(summary.error > 0 ? 1 : 0);
  }

  console.log(`跨工程目录体检 · projectsRoot=${summary.projectsRoot}`);
  console.log(`工程 ${summary.checked} 个 · 跳过 ${summary.skipped} · error ${summary.error} · warn ${summary.warn} · info ${summary.info}`);
  if (result.skipped.length) {
    console.log('\n跳过：');
    for (const s of result.skipped) console.log(`  - ${s.id}：${s.reason}`);
  }

  const byProject = new Map();
  for (const f of result.findings) {
    if (!byProject.has(f.project)) byProject.set(f.project, []);
    byProject.get(f.project).push(f);
  }
  const rank = { error: 0, warn: 1, info: 2 };
  const order = [...byProject.entries()].sort((a, b) => {
    const ea = a[1].filter((f) => f.level === 'error').length;
    const eb = b[1].filter((f) => f.level === 'error').length;
    return eb - ea || a[0].localeCompare(b[0]);
  });
  for (const [name, list] of order) {
    list.sort((a, b) => rank[a.level] - rank[b.level]);
    const mark = list.some((f) => f.level === 'error') ? '✗' : '!';
    console.log(`\n${mark} ${name}`);
    for (const f of list) {
      const sign = f.level === 'error' ? '✗' : f.level === 'warn' ? '!' : '·';
      console.log(`   ${sign} ${f.code.padEnd(30)} ${f.message}`);
    }
  }
  if (fixed.length) {
    console.log('\n-Fix 已补：');
    for (const item of fixed) console.log(`  - ${item.project}：${item.actions.join('、')}`);
  }
  console.log('');

  process.exit(summary.error > 0 ? 1 : 0);
}

main();
