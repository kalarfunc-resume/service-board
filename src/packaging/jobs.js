'use strict';

/**
 * 打包任务队列（内存态，进程重启即失）。
 *
 * 为什么不用同步请求：复制一个工程 + 压缩可能要几十秒到几分钟，Express 的请求
 * 会一直挂着，前端也拿不到进度。改成"建任务 → 轮询进度 → 完成后下载"。
 * 并发固定为 1：两个大工程同时复制会互相拖慢，还容易撞上文件占用。
 */

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const { buildPlan, previewOf, PackError } = require('./plan');
const { buildPackage, PACKAGES_DIR } = require('./build');

const jobs = new Map();
const queue = [];
let running = false;
let seq = 0;

const KEEP_JOBS = 30;

// 任务队列是内存态：进程刚起来时不可能有 job 在跑，`data/packages/.tmp/*` 全是
// 上次被 kill / 断电留下的半成品（动辄几 GB）。启动即清扫，别等它堆满磁盘。
try {
  const staleRoot = path.join(PACKAGES_DIR, '.tmp');
  for (const name of fs.readdirSync(staleRoot)) {
    fs.rmSync(path.join(staleRoot, name), { recursive: true, force: true });
  }
} catch {
  /* 目录不存在就是本来就干净 */
}

function newId() {
  seq += 1;
  return `pk${Date.now().toString(36)}${seq.toString(36)}${crypto.randomBytes(2).toString('hex')}`;
}

function jobView(job) {
  return {
    ok: job.status !== 'failed',
    id: job.id,
    serviceId: job.serviceId,
    app: job.app,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    message: job.message,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    fileName: job.fileName || '',
    format: job.format || '',
    size: job.size || 0,
    downloadUrl: job.fileName ? `/api/packages/download/${encodeURIComponent(job.fileName)}` : '',
    skippedCount: job.skippedCount || 0,
    error: job.error || '',
  };
}

function trimJobs() {
  if (jobs.size <= KEEP_JOBS) return;
  const finished = [...jobs.values()]
    .filter((job) => job.status === 'done' || job.status === 'failed')
    .sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));
  while (jobs.size > KEEP_JOBS && finished.length) {
    const job = finished.shift();
    jobs.delete(job.id);
  }
}

function pump() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  running = true;
  job.status = 'running';
  job.startedAt = Date.now();
  job.stage = '准备打包…';
  job.progress = 0;

  const report = (percent, stage) => {
    job.progress = Math.max(job.progress, Math.min(100, Math.round(percent)));
    if (stage) job.stage = stage;
  };

  buildPackage(job.plan, { jobStamp: job.stamp }, report)
    .then((result) => {
      job.status = 'done';
      job.progress = 100;
      job.stage = '打包完成';
      job.message = '安装包已生成，可下载后拷到目标 Windows 机器';
      job.file = result.file;
      job.fileName = result.fileName;
      job.format = result.format || 'zip';
      job.size = result.size;
      job.skippedCount = result.skipped.length;
      job.finishedAt = Date.now();
    })
    .catch((error) => {
      job.status = 'failed';
      job.stage = '打包失败';
      job.error = error.message;
      job.message = error.message;
      job.finishedAt = Date.now();
    })
    .finally(() => {
      job.plan = null; // 释放卡片与路径，别在内存里留整份工程清单
      running = false;
      trimJobs();
      pump();
    });
}

/**
 * 建任务。计划在这里重新算一遍（不信任前端传来的 services 列表），
 * 这样下载安装包与预览看到的永远是同一套规则。
 */
async function createJob(input) {
  const plan = await buildPlan(input || {});
  const id = newId();
  const job = {
    id,
    serviceId: plan.app.id,
    app: plan.app,
    plan,
    // 时间戳 + 短随机：同一秒连打两个包也不会互相覆盖
    stamp: `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(2).toString('hex')}`,
    status: 'queued',
    progress: 0,
    stage: '排队中…',
    message: '',
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  queue.push(job);
  trimJobs();
  pump();
  return jobView(job);
}

function getJob(id) {
  const job = jobs.get(String(id || ''));
  return job ? jobView(job) : null;
}

function activeJobs() {
  return [...jobs.values()]
    .filter((job) => job.status === 'queued' || job.status === 'running')
    .map(jobView);
}

function safePackageFile(name) {
  const base = path.basename(String(name || ''));
  // 含 WSL 引擎的包是 .tar（Compress-Archive 撑不住 GB 级单文件）
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.(zip|tar)$/.test(base)) return null;
  const file = path.join(PACKAGES_DIR, base);
  if (path.dirname(file) !== path.resolve(PACKAGES_DIR)) return null;
  try {
    if (!fs.statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  return file;
}

function listPackages() {
  let names = [];
  try {
    names = fs.readdirSync(PACKAGES_DIR).filter((name) => /\.(zip|tar)$/i.test(name));
  } catch {
    return [];
  }
  return names.map((name) => {
    const file = path.join(PACKAGES_DIR, name);
    let stat = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    return {
      name,
      size: stat ? stat.size : 0,
      mtime: stat ? stat.mtimeMs : 0,
      downloadUrl: `/api/packages/download/${encodeURIComponent(name)}`,
    };
  }).sort((a, b) => b.mtime - a.mtime);
}

function removePackage(name) {
  const file = safePackageFile(name);
  if (!file) return false;
  fs.rmSync(file, { force: true });
  return true;
}

module.exports = {
  PackError,
  previewOf,
  createJob,
  getJob,
  activeJobs,
  safePackageFile,
  listPackages,
  removePackage,
  jobView,
};
