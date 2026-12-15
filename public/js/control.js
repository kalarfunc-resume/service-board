/* ===== control —— 启停/重启/批量操作、连带预览、端口配置弹窗 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

/** 查强依赖连带：后端返回"这次操作会顺带动到谁"，只读不执行 */
async function fetchImpact(id, action) {
  try {
    const response = await fetch(`/api/impact/${encodeURIComponent(id)}?action=${action}`);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * 确认框里的连带说明。启动只会动强依赖，且任一失败就中止整条链路：
 * 把话说死，省得有人以为"点下去后面那些总会起来"。
 */
function impactLines(impact) {
  if (!impact || !impact.items || !impact.items.length) return '';
  const names = (list) => list.map((item) => item.name).join('、');
  if (impact.action === 'start') {
    return `\n\n强依赖（起不来就中止）：${names(impact.items)}`;
  }
  const verb = { stop: '连带停止', restart: '连带重启' }[impact.action] || '连带';
  return `\n\n${verb}：${names(impact.items)}`;
}

function summarizeCascade(cascade) {
  if (!cascade) return '';
  const pick = (list) => (list || []).filter((item) => item.ok !== false).map((item) => item.name);
  const parts = [];
  const started = pick(cascade.started);
  const stopped = pick(cascade.stopped);
  const restored = pick(cascade.restored);
  if (started.length) parts.push(`连带启动：${started.join('、')}`);
  if (stopped.length) parts.push(`连带停止：${stopped.join('、')}`);
  if (restored.length) parts.push(`已恢复：${restored.join('、')}`);
  // 一键启动里的失败项不挡住主服务，但必须让人看见"哪一段没起来、为什么"
  const failed = (cascade.failed || []).map((item) => `${item.name}（${item.message || '未起'}）`);
  if (failed.length) parts.push(`未拉起：${failed.join('、')}`);
  return parts.length ? `\n${parts.join('\n')}` : '';
}

async function callControl(button, action) {
  const id = button.dataset.id;
  const name = button.dataset.name || id;
  // 卡片上的快捷开关是 <span>（父级已是 <button>，不能嵌套），没有 disabled 属性
  // 注：这里的按钮均为原生 <button>（启停会原地改写 textContent，不能换成 ui-button——
  //     host.textContent 会连带替掉组件内注入的 <button>，把组件拆掉）。
  const isButton = button.tagName === 'BUTTON';
  const original = button.textContent.trim();

  // 连带关系先摆出来再动手：运维最忌"点了一个按钮，连带停了一片还不知道"
  const impact = await fetchImpact(id, action);
  const cascadeHint = impactLines(impact);
  if (action === 'stop') {
    const note = button.dataset.note || '';
    const question = `确认停止「${name}」？` + (note ? `\n\n${note}` : '') + cascadeHint;
    if (!(await confirmBox(question))) return;
  } else if (cascadeHint && !(await confirmBox(`确认启动「${name}」？${cascadeHint}`))) {
    return;
  }
  if (isButton) {
    button.disabled = true;
    button.textContent = action === 'start' ? '启动中…' : '停止中…';
  } else {
    button.classList.add('busy');
  }
  if (action === 'start') toast(`正在启动「${name}」，首次启动可能需要几十秒…`);
  try {
    const response = await fetch(`/api/control/${id}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    if (data.ok) {
      toast(`${name}：${data.message}${summarizeCascade(data.cascade)}`, 'ok');
    } else {
      const tail = (data.tail || []).filter(Boolean).slice(-4).join('\n');
      toast(`${name}：${data.message || data.error}${tail ? '\n' + tail : ''}`, 'err');
    }
  } catch (error) {
    toast(`${name} 操作失败：${error.message}`, 'err');
  } finally {
    if (isButton) {
      button.disabled = false;
      button.textContent = original;
    } else {
      button.classList.remove('busy');
    }
    tick(true);
    tickHost();
  }
}

/**
 * 详情抽屉里的守护开关。开 = 注册计划任务并立即接管；关 = 注销任务（当前进程不受影响）。
 * 卡片上不放开关（会让简略节点变臃肿），只靠 .is-guarded 光晕表达状态。
 */
async function toggleGuard(button) {
  const id = button.dataset.id;
  const name = button.dataset.name || (byId[id] && byId[id].name) || id;
  const on = button.classList.contains('is-on');
  const action = on ? 'disable' : 'enable';
  const question = on
    ? `确认关闭「${name}」的守护？\n关闭后不再崩溃自动拉起，当前运行中的进程不受影响。`
    : `确认开启「${name}」的守护？\n开启后会立即接管：服务掉线时自动用看板的启动脚本拉起。`;
  if (!(await confirmBox(question))) return;
  button.classList.add('busy');
  const originalText = button.textContent;
  button.textContent = on ? '关闭中…' : '开启中…';
  try {
    const response = await fetch(`/api/daemon/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '操作失败');
    const guarded = Boolean(data.guarded);
    if (byId[id]) byId[id].guarded = guarded;
    // 先落这一张卡的光晕，不等待下一轮 state；tick 会再按后端口径校准一次
    for (const el of $$(`[data-service="${id}"]`)) el.classList.toggle('is-guarded', guarded);
    button.classList.toggle('is-on', guarded);
    button.setAttribute('aria-pressed', guarded ? 'true' : 'false');
    button.textContent = guarded ? '守护中 · 点击关闭' : '开启守护';
    toast(`${name}：${data.message || (guarded ? '已开启守护' : '已关闭守护')}`, 'ok');
  } catch (error) {
    button.textContent = originalText;
    toast(`${name} 守护开关失败：${error.message}`, 'err');
  } finally {
    button.classList.remove('busy');
    tick(true);
  }
}

// 正在重启的服务 id。请求没回来之前谁都别再发一次：后端一次重启最长 90s（stop → start），
// 期间卡片会变成离线、抽屉按钮会跟着状态重画——不挡住就会叠第二条命令（两个进程 / 两次 wsl --shutdown）。
const restartingIds = new Set();

function isRestarting(id) {
  return restartingIds.has(id);
}

/** 把"重启中"标到所有同 id 的卡片上（分层图 / 依赖树 / 依赖网络都吃这一份） */
function syncRestarting() {
  for (const el of $$('[data-service]')) {
    el.classList.toggle('is-restarting', restartingIds.has(el.dataset.service));
  }
}

/** 点了重启之后立刻给按钮换装：转圈 + 重启中…（不等下一轮 tick） */
function paintRestarting(button) {
  if (!button || !button.isConnected) return;
  button.disabled = true;
  button.classList.add('is-busy');
  button.innerHTML = '<span class="spinner" aria-hidden="true"></span>重启中…';
}

/** 重启单个节点：运行环境走 wsl --shutdown，其余走 stop → start。 */
async function restartNode(button) {
  const id = button.dataset.id;
  const name = button.dataset.name || id;
  if (restartingIds.has(id)) {
    toast(`「${name}」正在重启中，等它返回再操作`, 'err');
    return;
  }
  const impact = await fetchImpact(id, 'restart');
  const hint = impactLines(impact) + (impact && impact.note ? `\n\n${impact.note}` : '');
  const question = (button.dataset.kind === 'env'
    ? `确认重启「${name}」？\n\n`
      + '将执行 wsl --shutdown：WSL 内所有服务（含 vLLM）会停止，内存立即释放。\n'
      + '重启后模型不会自动恢复，请到「模型网关」用 /admin/models/start 或页面启动。'
    : `确认重启「${name}」？\n\n`
      + '会先停下游、再重启自身、然后按顺序恢复下游，期间相关节点不可用。') + hint;
  if (!(await confirmBox(question))) return;
  restartingIds.add(id);
  syncRestarting();
  paintRestarting(button);
  try {
    const response = await fetch(`/api/control/${id}/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    const extra = summarizeCascade(data.cascade) + (data.note ? `\n${data.note}` : '');
    toast(`${name}：${data.message || data.error}${extra}`, data.ok ? 'ok' : 'err');
  } catch (error) {
    toast(`${name} 重启失败：${error.message}`, 'err');
  } finally {
    restartingIds.delete(id);
    syncRestarting();
    // 整页重绘一次：抽屉里的「重启中…」由 renderDetail 按 isRestarting() 还原成真按钮
    tick(true);
    tickHost();
  }
}

/** 一键全启/全停：串行执行，启动可能耗时几分钟。 */
async function bulkControl(button) {
  const action = button.dataset.bulk;
  const label = { start: '全部启动', stop: '全部停止', restart: '全部重启' }[action];
  const question = {
    start: '按依赖顺序启动所有可启动的节点？\n\n模型冷启动可能需要 1~2 分钟。',
    stop: '按依赖倒序停止所有可停止的节点？',
    restart: '按依赖顺序重启所有可重启的节点？\n\n'
      + '逐个「停止 → 启动」，全程串行；上游会等下游就绪后再重启。',
  }[action];
  if (!(await confirmBox(question))) return;
  const original = button.textContent.trim();
  button.disabled = true;
  button.textContent = { start: '启动中…', stop: '停止中…', restart: '重启中…' }[action];
  toast(`${label}：已发起，串行执行，请稍候…`);
  try {
    const response = await fetch(`/api/control/all/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    const failed = (data.results || []).filter((item) => !item.ok);
    const detail = failed.map((item) => `${item.name}：${item.message}`).join('\n');
    toast(`${label}：${data.message || data.error}${detail ? '\n' + detail : ''}`,
      data.ok ? 'ok' : 'err');
  } catch (error) {
    toast(`${label} 失败：${error.message}`, 'err');
  } finally {
    button.disabled = false;
    button.textContent = original;
    tick(true);
    tickHost();
  }
}

/**
 * 等新进程接管：只有 PID 变了才算重启成功（同 PID = 还是老进程，等于没重启）。
 * 重启期间 /api/state 会连续失败，这属正常——连接被拒绝就是"旧的已退、新的还没起"。
 */
async function waitBoardBack(oldPid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      const response = await fetch('/api/board', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      if (!response.ok) continue;
      const data = await response.json();
      // 拿不到旧 PID（理论上不会发生）时退化成"能连上就算回来"，总比一直干等强
      if (data && data.ok && data.pid && (!oldPid || data.pid !== oldPid)) return data;
    } catch {
      /* 还没起来，继续等 */
    }
  }
  return null;
}

/** 重启本服务：只在「代码在进程启动后被改过」的告警条上出现 */
async function restartBoard(button) {
  const board = (state && state.board) || {};
  const question = `重启本服务（PID ${board.pid || '?'}）？\n\n`
    + '本进程会退出，重启助手随即在新窗口里执行 start.ps1（端口固定 9000）。\n'
    + '页面会断开几秒，新进程接管后自动刷新；\n'
    + '由本平台启动的服务不会被连带杀掉（重启只结束本进程，不用 taskkill /T）。';
  if (!(await confirmBox(question))) return;

  const original = button.textContent.trim();
  button.disabled = true;
  button.textContent = '重启中…';
  try {
    const response = await fetch('/api/board/restart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json().catch(() => ({}));
    if (!data.ok) {
      toast(`重启失败：${data.error || response.status}`, 'err');
      return;
    }
    toast('正在重启本服务：页面会断开几秒，新进程起来后自动刷新…');
    const oldPid = Number(data.pid || board.pid || 0);
    const back = await waitBoardBack(oldPid, 120000);
    if (back) {
      // 静态资源版本号随进程变，整页 reload 才拿得到新代码
      location.reload();
      return;
    }
    toast(`重启后 2 分钟仍未就绪：请看新开的控制台窗口或 ${data.log || 'logs\\board-restart.log'}`, 'err');
  } catch (error) {
    // 旧进程可能已经退了（fetch 直接报错）：这不算失败，交给轮询定性
    if (await waitBoardBack(board.pid, 120000)) {
      location.reload();
      return;
    }
    toast(`重启请求没有送达：${error.message}`, 'err');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function closeConfig() {
  $('#configModal').hidden = true;
  cfgService = null;
}

function openConfig(id) {
  if (!state) return;
  const service = state.services.find((item) => item.id === id);
  if (!service) return;
  cfgService = service;
  $('#cfgName').textContent = service.name;
  $('#cfgForm').innerHTML = (service.editable || [])
    .map(
      (field) => `
      <div class="cfg-field">
        <label>${esc(field.label)}</label>
        <input type="number" min="1" max="65535" step="1" required
               name="${esc(field.field)}" value="${field.value ?? ''}" />
        <small>${esc(field.key)} · ${esc(field.file)}</small>
      </div>`
    )
    .join('');
  $('#configModal').hidden = false;
}

async function submitConfig(event) {
  event.preventDefault();
  if (!cfgService) return;
  const data = new FormData(event.target);
  const changes = [];
  for (const field of cfgService.editable || []) {
    const raw = data.get(field.field);
    const value = Number.parseInt(raw, 10);
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      toast(`「${field.label}」必须是 1~65535 的整数`, 'err');
      return;
    }
    if (value !== field.value) changes.push({ field: field.field, value });
  }
  if (!changes.length) {
    toast('没有改动');
    closeConfig();
    return;
  }
  const button = event.target.querySelector('button[type="submit"]')
    || document.querySelector('button[form="cfgForm"]')
    || document.querySelector('[data-role="cfgSave"]');
  if (button) button.disabled = true;
  try {
    for (const change of changes) {
      const response = await fetch(`/api/ports/${cfgService.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(change),
      });
      const result = await response.json();
      if (!result.ok) {
        toast(`保存失败：${result.error}`, 'err');
        return;
      }
      const extra = (result.warnings || []).join('；');
      toast(`${result.message}${extra ? '　⚠ ' + extra : ''}`, extra ? 'err' : 'ok');
    }
    closeConfig();
    tick(true);
  } catch (error) {
    toast(`保存失败：${error.message}`, 'err');
  } finally {
    if (button) button.disabled = false;
  }
}
