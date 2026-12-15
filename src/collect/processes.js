'use strict';

/**
 * 端口占用表：把「谁在监听哪个端口」和「那个进程叫什么、占多少内存」拼成一张表。
 *
 * 数据来自 `src/collect/winproc.js` 的原生快照（`netstat` + `tasklist`，两者都带缓存），
 * 以前这里是一段 PowerShell 脚本（Get-NetTCPConnection + Get-Process），
 * 每次都要冷启动一个 PowerShell 宿主，700~900ms；现在单次采集只多一次 ~220ms 的
 * tasklist，且 15s 内复用。
 *
 * 返回 [{ port, pid, name, memoryMB, path }]。
 * `path` 是历史字段：原实现取自 `Process.Path`，原生命令拿不到，前端也没有用它，
 * 保留空串只为 `/api/ports` 的形状不变。
 */
const winproc = require('./winproc');

const NAME_NOISE = /\.exe$/i;

/** 返回 [{ port, pid, name, memoryMB, path }]，按端口升序；失败时退回上一次快照。 */
async function listListeners({ force = false } = {}) {
  const [ports, procs] = await Promise.all([
    winproc.listeners({ force }),
    winproc.procs({ force }),
  ]);
  return ports.map((row) => {
    const info = procs.get(row.pid) || null;
    return {
      port: row.port,
      pid: row.pid,
      name: info ? info.name.replace(NAME_NOISE, '') : '',
      memoryMB: info ? info.memoryMB : 0,
      path: '',
    };
  });
}

function byPort(listeners) {
  const map = new Map();
  for (const row of listeners) map.set(row.port, row);
  return map;
}

/**
 * 单个端口此刻的占用者 { port, pid, name, memoryMB }；没有监听者时返回 null。
 * 给"启停前判占用""改端口前判占用"这类必须准的路径用——它只花 netstat(23ms) +
 * 单个 PID 的 tasklist(64ms)，不像全量表那样要 255ms。
 */
const portOwner = (port) => winproc.portOwner(port);

module.exports = { listListeners, byPort, portOwner };
