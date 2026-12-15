#!/usr/bin/env node
'use strict';

/**
 * 把服务卡里落在本工程内的绝对路径改成相对工程根的 `./` 形式（docs/project-layout.md §3）。
 *
 * 只动这几处：workDir / port.file / logs[].path / control.{start,stop,restart}.script / dependencyFiles[].file。
 * 工程外的路径（{{ENV_ROOT}}\*、跨工程日志引用、指向别的工程的清单）保持绝对——相对化只对"自己的东西"有意义。
 *
 * 默认 dry-run，只打印；`--write` 才落盘（改写前生成 .bak）。
 *
 * 用法：
 *   node scripts/tools/relativize-cards.js                 # 全量 dry-run
 *   node scripts/tools/relativize-cards.js --only Stock,CloudDrive
 *   node scripts/tools/relativize-cards.js --write --only Stock
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../../src/services/paths');
const localpath = require('../../src/core/localpath');

const SERVICES_DIR = localpath.resolveDir('data/services');
const CONTROL_ACTIONS = ['start', 'stop', 'restart'];

const args = process.argv.slice(2);
const write = args.includes('--write');
const onlyArg = args.find((a) => a.startsWith('--only='));
const only = onlyArg
  ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  : null;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** 把 base 内的绝对路径改成 ./ 形式；工程外返回 null（调用方保留原值） */
function toRel(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const abs = paths.resolve(value, base);
  return paths.relativize(abs, base);
}

function relativizeCard(card, root) {
  const changes = [];
  const absWorkDir = card.workDir ? paths.resolve(card.workDir, root) : null;
  const base = absWorkDir || root;

  if (card.workDir) {
    const rel = toRel(card.workDir, root);
    if (rel && rel !== card.workDir) {
      changes.push(`workDir: ${card.workDir} -> ${rel}`);
      card.workDir = rel;
    }
  }

  if (card.port && typeof card.port === 'object' && card.port.file) {
    const rel = toRel(card.port.file, base);
    if (rel && rel !== card.port.file) {
      changes.push(`port.file: ${card.port.file} -> ${rel}`);
      card.port.file = rel;
    }
  }

  for (const item of Array.isArray(card.logs) ? card.logs : []) {
    if (!item || !item.path) continue;
    const rel = toRel(item.path, base);
    if (rel && rel !== item.path) {
      changes.push(`logs.path: ${item.path} -> ${rel}`);
      item.path = rel;
    }
  }

  if (card.control && typeof card.control === 'object') {
    for (const action of CONTROL_ACTIONS) {
      const spec = card.control[action];
      if (!spec || typeof spec !== 'object' || !spec.script) continue;
      const rel = toRel(spec.script, base);
      if (rel && rel !== spec.script) {
        changes.push(`control.${action}.script: ${spec.script} -> ${rel}`);
        spec.script = rel;
      }
    }
  }

  for (const item of Array.isArray(card.dependencyFiles) ? card.dependencyFiles : []) {
    if (!item || !item.file) continue;
    const rel = toRel(item.file, base);
    if (rel && rel !== item.file) {
      changes.push(`dependencyFiles.file: ${item.file} -> ${rel}`);
      item.file = rel;
    }
  }

  return changes;
}

function main() {
  const root = paths.projectsRoot();
  console.log(`projectsRoot=${root} mode=${write ? 'write' : 'dry-run'}`);
  let touched = 0;
  let total = 0;

  for (const name of fs.readdirSync(SERVICES_DIR).sort()) {
    if (!name.toLowerCase().endsWith('.json') || name.startsWith('_')) continue;
    const file = path.join(SERVICES_DIR, name);
    const card = readJson(file);
    if (!card || typeof card !== 'object' || Array.isArray(card)) continue;
    const id = String(card.id || path.basename(name, '.json'));
    if (only && !only.has(id.toLowerCase()) && !only.has(path.basename(name, '.json').toLowerCase())) continue;

    const changes = relativizeCard(card, root);
    total += changes.length;
    if (!changes.length) continue;
    touched += 1;
    console.log(`\n${id}（${changes.length} 处）`);
    for (const change of changes) console.log(`  - ${change}`);

    if (write) {
      const text = `${JSON.stringify(card, null, 2)}\n`;
      fs.copyFileSync(file, `${file}.bak`);
      fs.writeFileSync(file, text, 'utf8');
    }
  }

  console.log(`\n${write ? '已写入' : '待改'}：${touched} 张卡 / ${total} 处`);
  if (!write && total) console.log('确认后加 --write 落盘（每张卡会生成 .bak）');
}

main();
