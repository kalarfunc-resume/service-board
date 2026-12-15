'use strict';

/**
 * 平台自身的信息：监听地址 + 静态资源版本号。
 *
 * 监听地址唯一来源是 `config/board.json`，端口固定 9000（书签 / 桌面快捷方式 / 启动器全指向它）。
 * **不再接受 BOARD_HOST / BOARD_PORT 环境变量覆盖**：以前 env 的优先级高于文件，
 * 于是"改了 board.json 却没生效""同一台机器起出两个地址"都会发生——看板自己不该是可搬家的。
 * 文件缺失或写坏时回落 127.0.0.1:9000，不让平台起不来。
 * 被纳管服务的清单/词表在 `data/`，两者别混。
 */
const fs = require('node:fs');

const ROOT = require('./root');
const localpath = require('./localpath');
// 真机配置在 config/board.json（不入库）；仓库里的 config-simple/board.json 只是脱敏模板。
const BOARD_PATH = localpath.resolve('config/board.json');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 9000;
const DEFAULT_BUS_HOST = '127.0.0.1';
const DEFAULT_BUS_PORT = 6380;

function readBoard() {
  try {
    return JSON.parse(fs.readFileSync(BOARD_PATH, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    return {};
  }
}

const board = readBoard();
const HOST = board.host || DEFAULT_HOST;
const PORT = Number.parseInt(board.port || String(DEFAULT_PORT), 10);
const busConfig = board.bus && typeof board.bus === 'object' ? board.bus : {};
const BUS_HOST = busConfig.host || DEFAULT_BUS_HOST;
const BUS_PORT = Number.parseInt(busConfig.port || String(DEFAULT_BUS_PORT), 10);
// 每次重启换一个静态资源版本号：前端改了不用手动清浏览器缓存
const ASSET_VERSION = Date.now().toString(36);

module.exports = { BOARD_PATH, readBoard, board, HOST, PORT, BUS_HOST, BUS_PORT, ASSET_VERSION };
