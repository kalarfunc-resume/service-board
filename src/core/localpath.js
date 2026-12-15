'use strict';

/* ===== 配置 / 数据的本地真值与入库模板分离 =====
 *
 * 目录约定（2026-12 改版后）：
 *  - `data/`          ：本机真实数据（服务卡、能力、词表、logrules），整目录已 gitignore，不入库。
 *                        页面 / API 的编辑也写这里。
 *  - `data-simple/`   ：入库的数据模板，GitHub 上看到的就是它。
 *  - `config/`        ：本机真实平台配置（board.json / daemon.json / local.json），整目录已 gitignore。
 *  - `config-simple/` ：入库的配置模板。
 *
 * 逻辑路径沿用原来的写法（`data/services/<id>.json`、`config/board.json`），
 * 由本模块决定真值在哪、模板在哪：
 *  - data/*   → 真值 <ROOT>/data/*，模板 <ROOT>/data-simple/*
 *  - config/* → 真值 <ROOT>/config/*，模板 <ROOT>/config-simple/*
 *
 * 不做"占位符展开"：服务卡的 workDir / logs[].path / control.*.script / port.file
 * 都是会被真正执行的路径，占位符会让字段在落盘前就参与路径校验，出错点分散；
 * 整份真值 / 模板分离让两边完全解耦——模板随便改，真值永不出仓库。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('./root');

const DATA_SIMPLE = path.join(ROOT, 'data-simple');
const CONFIG_SIMPLE = path.join(ROOT, 'config-simple');

/** 逻辑路径 → 本机真值路径 */
function localOf(rel) {
  return path.join(ROOT, rel);
}

/** 逻辑路径 → 入库模板路径 */
function templateOf(rel) {
  if (rel === 'data') return DATA_SIMPLE;
  if (rel.startsWith('data/')) return path.join(DATA_SIMPLE, rel.slice('data/'.length));
  if (rel === 'config') return CONFIG_SIMPLE;
  if (rel.startsWith('config/')) return path.join(CONFIG_SIMPLE, rel.slice('config/'.length));
  return path.join(ROOT, rel);
}

/** 读：真值存在就用它，否则回落入库模板（新 clone 只有模板，照样起得来）。 */
function resolve(rel) {
  const local = localOf(rel);
  try {
    if (fs.existsSync(local)) return local;
  } catch {
    // 文件系统异常（权限 / 断链）按没有真值处理，回落模板，不让平台起不来
  }
  return templateOf(rel);
}

/**
 * 读目录：本机 <rel> 是目录时用它，否则回落对应的 *-simple 模板目录。
 * 服务卡、能力文件这类"整个目录都是真数据"的场景用它，避免逐个文件判存在。
 */
function resolveDir(rel) {
  const local = localOf(rel);
  try {
    if (fs.statSync(local).isDirectory()) return local;
  } catch {
    // 不存在或不可读 → 回落模板
  }
  return templateOf(rel);
}

/** 写：只落本机真值区，顺带建父目录；绝不回写会被 git 跟踪的模板。 */
function writable(rel) {
  const local = localOf(rel);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  return local;
}

module.exports = { DATA_SIMPLE, CONFIG_SIMPLE, localOf, templateOf, resolve, resolveDir, writable };
