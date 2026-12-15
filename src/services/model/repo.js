'use strict';

/* ===== 服务卡的数据来源（Model 的"仓储"层） =====
 * 路径真源（data/services、_meta.json、dictionary.json）与读盘逻辑都在这里。
 * 从 catalog.js 拆出：编排放 catalog，读盘归 repo——想单独验"文件读坏了怎么报"，不必拉起整个归一化。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../../core/root');
const localpath = require('../../core/localpath');

const DATA_DIR = path.join(ROOT, 'data');

// 真机服务卡 / 元信息从 data/ 读；data-simple/ 是脱敏模板，只在本机没有真值时兜底。
const SERVICES_DIR = localpath.resolveDir('data/services');

const SERVICES_META = localpath.resolve('data/services/_meta.json');

const DICTIONARY_PATH = localpath.resolve('data/dictionary.json');

/**
 * 服务定义的字段白名单：type 用于校验，未列出的字段一律报"未知字段"。
 * 新增字段先加到这里，否则页面不报错但字段永远不生效——这是最容易踩的坑。
 */

function readJson(file, issues, label) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch (error) {
    issues.push({
      level: 'error',
      code: 'config-unreadable',
      service: null,
      text: `${label} 无法读取或不是合法 JSON：${error.message}`,
    });
    return null;
  }
}

/**
 * 读一个服务一个文件：`data/services/<id>.json`（`_` 开头的是元信息，不是服务）。
 * 文件名就是登记口——id 写错或忘了改文件名会当场报出来，不再靠记忆对齐两处。
 */
function readServiceFiles(issues) {
  let names = [];
  try {
    names = fs.readdirSync(SERVICES_DIR)
      .filter((name) => name.toLowerCase().endsWith('.json') && !name.startsWith('_'));
  } catch (error) {
    issues.push({
      level: 'error',
      code: 'config-unreadable',
      service: null,
      text: `data/services/ 目录读不到：${error.message}`,
    });
    return [];
  }

  const entries = [];
  for (const name of names.sort()) {
    const raw = readJson(path.join(SERVICES_DIR, name), issues, `data/services/${name}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push({
        level: 'error',
        code: 'service-not-object',
        service: null,
        text: `data/services/${name} 应该是一个服务对象（字段直接写在顶层），已跳过`,
      });
      continue;
    }
    const expect = name.replace(/\.json$/i, '');
    if (!raw.id) raw.id = expect;
    else if (raw.id !== expect) {
      issues.push({
        level: 'warn',
        code: 'file-id-mismatch',
        service: raw.id,
        text: `data/services/${name} 里的 id 写成了「${raw.id}」，与文件名不一致（文件名是登记口，两处必须同名）`,
      });
    }
    entries.push(raw);
  }

  // order 决定兄弟节点的先后：依赖树同级、分层图同层、日志标签栏都按它排
  entries.sort((a, b) => {
    const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : 1000;
    const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : 1000;
    return ao - bo || String(a.id).localeCompare(String(b.id));
  });
  return entries;
}

/**
 * 日志源支持两种写法：
 *   { "label": "应用日志", "path": "E:\\…\\app.log" }   —— 自己的日志，自己登记
 *   { "service": "qwen3-8b-awq" }                        —— 引用别的服务的日志（名字和路径都从那边取）
 * 展开后统一成 { label, path, owner }：owner 是这条日志的归属服务，
 * 聚合视图据此把"引用"让位给"主人"，标签就不会显示成「模型网关·xxx」。
 */

module.exports = { DATA_DIR, SERVICES_DIR, SERVICES_META, DICTIONARY_PATH, readJson, readServiceFiles };
