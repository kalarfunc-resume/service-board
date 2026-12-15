'use strict';

/** 运维动作：目前只有"预热/加载模型"，后续可扩展重启、停止。 */
const { describeError } = require('../collect/probe');

async function warmup(service) {
  const spec = service.warmup;
  if (!spec) throw new Error('该服务不支持预热');
  if (!service.baseUrl) throw new Error('服务端口未配置');
  const url = `${service.baseUrl}${spec.path}`;
  const timeoutMs = spec.timeoutMs || 600000;
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: spec.method || 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text ? text.slice(0, 500) : null;
    }
    return {
      ok: response.ok,
      httpStatus: response.status,
      elapsedMs: Date.now() - started,
      body,
      error: response.ok ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    const timedOut = error.name === 'TimeoutError';
    return {
      ok: false,
      httpStatus: 0,
      elapsedMs: Date.now() - started,
      body: null,
      error: timedOut ? `超时（>${Math.round(timeoutMs / 1000)}s）` : describeError(error),
    };
  }
}

module.exports = { warmup };
