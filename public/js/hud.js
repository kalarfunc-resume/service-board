/* ===== hud —— 右侧浮窗：CPU/内存/显存、WSL 内存、运行中列表 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// ------------------------------------------------------------ 右侧浮窗
function setBar(key, percent) {
  const bar = document.querySelector(`[data-bar="${key}"]`);
  if (!bar) return;
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  bar.style.width = value + '%';
  bar.dataset.level = value >= 90 ? 'high' : value >= 70 ? 'mid' : 'low';
}

function renderHost(host) {
  lastHost = host;
  const cpu = host.cpu || {};
  $('[data-hw="cpu"]').textContent = `${cpu.percent ?? 0}%`;
  setBar('cpu', cpu.percent);
  $('[data-hw="cpu-sub"]').textContent = `${cpu.cores || 0} 核 · ${cpu.model || '未知型号'}`;

  const mem = host.memory || {};
  $('[data-hw="mem"]').textContent = `${mem.percent ?? 0}%`;
  setBar('mem', mem.percent);
  $('[data-hw="mem-sub"]').textContent = `${fmtGB(mem.usedMB)} / ${fmtGB(mem.totalMB)} 已用`;

  const gpu = (host.gpus || [])[0];
  if (gpu) {
    $('[data-hw="gpu"]').textContent = `${gpu.percent}%`;
    setBar('gpu', gpu.percent);
    // 型号太长会顶掉用量，单独占一行；title 里放全名，窄屏截断也能悬停看全
    $('[data-hw="gpu-sub"]').innerHTML = `${fmtGB(gpu.usedMB)} / ${fmtGB(gpu.totalMB)} · 负载 ${gpu.utilPercent}%`
      + `<span class="hw-sub-line" title="${esc(gpu.name || '')}">${esc(gpu.name || '')}</span>`;
  } else {
    $('[data-hw="gpu"]').textContent = '—';
    setBar('gpu', 0);
    $('[data-hw="gpu-sub"]').textContent = host.gpuError || '未检测到 GPU';
  }
  if (detailId) renderDetail(detailId);
}

/** 运行环境（WSL）内存块：HUD 里单独一格，跟 CPU/内存/显存并列。 */
function renderEnv(env) {
  const value = $('[data-env="mem"]');
  const sub = $('[data-env="sub"]');
  if (!value || !sub) return;
  if (!env || !env.running) {
    value.textContent = '未运行';
    setBar('wsl', 0);
    sub.textContent = 'WSL2 已关机（发起 wsl 命令会冷启动）';
    return;
  }
  const guest = env.guest || {};
  value.textContent = guest.percent === null || guest.percent === undefined
    ? fmtGB(env.memoryMB)
    : `${guest.percent}%`;
  setBar('wsl', guest.percent || 0);
  // 承载模型的单元可能有多个（8B/4B/0.6B 互斥，但同时只会有一个 active）
  const active = Array.isArray(env.activeUnits) ? env.activeUnits : [];
  const unit = active.length ? `模型 ${active.join(' + ')}` : '模型未加载';
  const usage = guest.totalMB
    ? `vmmem ${fmtGB(env.memoryMB)} · guest ${fmtGB(guest.usedMB)}/${fmtGB(guest.totalMB)}`
    : `vmmem ${fmtGB(env.memoryMB)}`;
  sub.innerHTML = `${usage}<span class="hw-sub-line">${esc(unit)}</span>`;
}

/**
 * 「内存」卡右下角的「释放 WSL」：先让网关卸权重，再清 WSL 页缓存（soft，不关机）。
 * 结果用 toast 报账：卸了哪些模型、vmmem 前后各多少。
 */
async function releaseWsl(button) {
  // 危险动作要明确肯定：确定=关机（立刻归还全部内存），取消=只卸权重（不中断服务）
  const hard = await confirmBox(
    '释放 WSL 内存：\n\n'
    + '「确定」= 连虚拟机一起关（wsl --shutdown）：内存立刻全部归还，\n'
    + '   WSL 里的 ComfyUI / vLLM 全部中断，模型要重新加载。\n\n'
    + '「取消」= 只卸模型权重 + 清页缓存：服务不停，\n'
    + '   内存会在空闲几分钟内逐步还给 Windows。'
  );
  const label = button.textContent;
  button.disabled = true;
  button.textContent = hard ? '关机释放中…' : '释放中…';
  try {
    const response = await fetch('/api/host/wsl/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ hard }),
    });
    const result = await response.json();
    if (!response.ok || result.ok === false) {
      throw new Error(result.message || result.error || ('HTTP ' + response.status));
    }
    const parts = [result.message || '已释放'];
    const unload = result.unload || {};
    if (Array.isArray(unload.unloaded) && unload.unloaded.length) {
      parts.push(`卸掉 ${unload.unloaded.join('、')} 的权重`);
    } else if (unload.ok === false) {
      parts.push(`网关未响应，只清了页缓存（${unload.error}）`);
    }
    if (result.freedMB) {
      parts.push(`vmmem ${fmtGB(result.beforeMB)} → ${fmtGB(result.afterMB)}`);
    }
    toast(parts.join('；'), 'ok');
    tickHost();
  } catch (error) {
    toast('释放 WSL 失败：' + error.message, 'err');
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

function renderRunList(next) {
  const list = $('[data-role="runlist"]');
  const count = $('[data-role="runCount"]');
  if (!list) return;
  const running = (next.chain || []).filter((node) => node.online);
  if (count) count.textContent = String(running.length);
  if (!running.length) {
    list.innerHTML = '<li class="run-empty">没有在线服务</li>';
    return;
  }
  list.innerHTML = running
    .map((node) => {
      const service = byId[node.id] || {};
      const proc = service.process;
      return `
        <li class="run-item" data-service="${esc(node.id)}" title="${esc(node.name)}${proc ? ' · PID ' + proc.pid + ' · ' + proc.memoryMB + ' MB' : ''}">
          <span class="dot status-${esc(node.status)}"></span>
          <span class="run-name">${esc(node.name)}</span>
          <span class="run-pid">${proc ? 'PID ' + proc.pid : '—'}</span>
          <span class="run-mem">${proc ? proc.memoryMB + ' MB' : ''}</span>
        </li>`;
    })
    .join('');
}
