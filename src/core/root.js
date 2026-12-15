'use strict';

// 工程根目录（含 server.js 的那一层），统一从这里取。
// 模块被移进子包后 __dirname 变深，不能再用 `path.join(__dirname, '..')` 反推根
// （那会落到 src/，导致 data/、config/、logs/ 全指错），所以向上找到 server.js 所在目录。
const fs = require('node:fs');
const path = require('node:path');

function findRoot(dir) {
  let d = dir;
  for (;;) {
    if (fs.existsSync(path.join(d, 'server.js'))) return d;
    const parent = path.dirname(d);
    if (parent === d) return d;
    d = parent;
  }
}

module.exports = findRoot(__dirname);
