/* ===== models —— 预热与模型加载：多选下拉、显存预算、装卸 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用；
 *       共享状态（state/byId/expandedIds/pinnedParent…）见 docs/guide.md 的 §4.3「全局状态」表。
 */
'use strict';

// ------------------------------------------------------------ 操作
async function warmup(button) {
  const id = button.dataset.id;
  const original = button.textContent.trim();
  button.disabled = true;
  button.textContent = '加载中…';
  toast(`${original}：已发起，模型加载通常需要 10~60 秒，请稍候…`);
  try {
    const response = await fetch(`/api/warmup/${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    if (data.ok) {
      toast(`${original}完成，用时 ${(data.elapsedMs / 1000).toFixed(1)} 秒`, 'ok');
    } else {
      toast(`${original}失败：${data.error || 'HTTP ' + data.httpStatus}`, 'err');
    }
  } catch (error) {
    toast(`${original}失败：${error.message}`, 'err');
  } finally {
    button.disabled = false;
    button.textContent = original;
    tick(true);
  }
}

// ------------------------------------------------------------ 加载模型
let modelsCache = null;
const KIND_TEXT = { llm: 'LLM', ocr: 'OCR', worker: 'worker', reranker: '重排', embedding: '向量化', asr: '语音' };

/** 多选下拉：勾若干模型一次性提交，避免"点一次只加载一个"的来回操作。 */
const picked = new Set();
let pickerAnchor = null;

function closePicker() {
  const el = $('#modelPicker');
  if (el) el.hidden = true;
  if (pickerAnchor) pickerAnchor.setAttribute('aria-expanded', 'false');
  pickerAnchor = null;
  picked.clear();
}

/** 贴着按钮弹出，下方放不下就翻到上方；左右夹在视口内，顶部不压住顶栏。 */
function placePicker(anchor) {
  const el = $('#modelPicker');
  if (!el || !anchor) return;
  const rect = anchor.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const topbarH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 0;
  const minTop = topbarH + 8;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8));
  let top = rect.bottom + 8;
  if (top + box.height > window.innerHeight - 8) {
    top = Math.max(minTop, rect.top - box.height - 8);
  }
  el.style.left = `${left}px`;
  el.style.top = `${Math.max(minTop, top)}px`;
}

async function openPicker(anchor) {
  const el = $('#modelPicker');
  if (!el) return;
  // 再点同一个按钮等于收起
  if (pickerAnchor === anchor && !el.hidden) {
    closePicker();
    return;
  }
  pickerAnchor = anchor;
  picked.clear();
  el.hidden = false;
  anchor.setAttribute('aria-expanded', 'true');
  // 网关 /admin/models 要并行探 4 个端点，实测 ~2s。
  // 有上一次的快照就先画出来（秒开），再在后台刷新，避免点开是一片空白。
  if (modelsCache) renderPicker(modelsCache);
  else $('[data-role="pickerList"]').innerHTML = '';
  placePicker(anchor);
  await refreshModels();
}

async function refreshModels() {
  const budgetEl = $('[data-role="pickerBudget"]');
  const listEl = $('[data-role="pickerList"]');
  if (!budgetEl || !listEl) return;
  try {
    const response = await fetch('/api/models', { headers: { accept: 'application/json' } });
    const data = await response.json();
    if (!response.ok || !data.ok) {
      budgetEl.textContent = data.error || '模型网关不可用';
      listEl.innerHTML = '';
      return;
    }
    modelsCache = data;
    // 已卸载/已不可选的 id 从勾选里剔掉，避免提交一个必然失败的请求
    for (const id of [...picked]) {
      const model = (data.models || []).find((item) => item.id === id);
      if (!model || model.running || !model.enabled) picked.delete(id);
    }
    renderPicker(data);
    // 列表画出来后面板会变高：贴近底边时得重新翻到按钮上方，否则被视口切掉
    if (pickerAnchor) placePicker(pickerAnchor);
  } catch (error) {
    budgetEl.textContent = `读取失败：${error.message}`;
    listEl.innerHTML = '';
  }
}

/**
 * 多选预演网关的预算校验：勾中的模型合计显存是否会超预算、是否撞互斥组。
 * 真裁决仍在网关（409 会带回缺口），这里只是让用户点"加载所选"之前就看到后果。
 */
function pickedSummary(data) {
  const chosen = (data.models || []).filter((item) => picked.has(item.id));
  const need = chosen.reduce((sum, item) => sum + Number(item.vramMiB || 0), 0);
  const used = Number(data.modeledUsedMiB || 0);
  const budget = Number(data.budgetMiB || 0);
  const gap = used + need - budget;

  // 互斥组内多选必然失败（网关只允许留一个），提前拦住
  const byGroup = new Map();
  for (const model of chosen) {
    if (!model.exclusiveGroup) continue;
    if (!byGroup.has(model.exclusiveGroup)) byGroup.set(model.exclusiveGroup, []);
    byGroup.get(model.exclusiveGroup).push(model);
  }
  const conflicts = [...byGroup.values()].filter((group) => group.length > 1);

  return { chosen, need, used, budget, gap, conflicts };
}

function syncPickerFoot(data) {
  const sumEl = $('[data-role="pickerSum"]');
  const applyBtn = $('[data-role="pickerApply"]');
  if (!sumEl || !applyBtn) return;
  const { chosen, need, gap, conflicts } = pickedSummary(data);
  let text = `已选 ${chosen.length} 个 · 需 ${fmtGB(need)}`;
  let blocked = !chosen.length;
  if (conflicts.length) {
    text += ` · 「${conflicts[0].map((item) => item.label || item.id).join('、')}」互斥，只能选一个`;
    blocked = true;
  } else if (gap > 0) {
    text += ` · 超出预算 ${fmtGB(gap)}`;
    blocked = true;
  }
  sumEl.textContent = text;
  sumEl.dataset.warn = blocked && chosen.length ? '1' : '0';
  applyBtn.disabled = blocked;
}

function renderPicker(data) {
  const budgetEl = $('[data-role="pickerBudget"]');
  const listEl = $('[data-role="pickerList"]');
  const used = Number(data.modeledUsedMiB || 0);
  const total = Number(data.budgetMiB || 0);
  const percent = total ? Math.min(100, Math.round((used / total) * 100)) : 0;
  budgetEl.innerHTML = `预算 <b>${fmtGB(used)}</b> / ${fmtGB(total)}（${percent}%）`
    + ` · 余量 <b>${fmtGB(Math.max(0, total - used))}</b>`
    + (data.llmBound ? ` · /v1 绑定 <b>${esc(data.llmBound)}</b>` : '');

  listEl.innerHTML = (data.models || []).map((model) => {
    const kind = KIND_TEXT[model.kind] || esc(model.kind);
    const meta = `${kind} · ${model.deviceLabel || '—'} · ${model.vramMiB ? fmtGB(model.vramMiB) : '—'}`;
    if (model.running) {
      return `<div class="picker-row is-running">
        <span class="picker-box" aria-hidden="true">●</span>
        <span class="picker-main"><b>${esc(model.label || model.id)}</b>
          <span class="picker-meta">${meta} · 运行中</span></span>
        <button type="button" class="btn ghost" data-model-unload="${esc(model.id)}">卸载</button>
      </div>`;
    }
    if (!model.enabled) {
      return `<div class="picker-row is-disabled">
        <span class="picker-box" aria-hidden="true">—</span>
        <span class="picker-main"><b>${esc(model.label || model.id)}</b>
          <span class="picker-meta">${meta} · 未部署</span></span>
        <span class="picker-tag">不可用</span>
      </div>`;
    }
    const checked = picked.has(model.id);
    return `<label class="picker-row${checked ? ' is-checked' : ''}">
      <input type="checkbox" data-pick="${esc(model.id)}"${checked ? ' checked' : ''} />
      <span class="picker-main"><b>${esc(model.label || model.id)}</b>
        <span class="picker-meta">${meta} · 冷启动约 ${model.coldStartS || '?'}s</span></span>
    </label>`;
  }).join('') || '<p class="hint">没有可用的模型</p>';

  syncPickerFoot(data);
}

async function postModel(path, id) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  return { status: response.status, data: await response.json() };
}

/** 串行加载：vLLM 冷启动串行更稳，也避免网关互斥校验被并发请求打穿。 */
async function applyPicked(button) {
  const ids = [...picked];
  if (!ids.length) return;
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '加载中…';
  const done = [];
  const failed = [];
  for (const id of ids) {
    button.textContent = `加载中 ${done.length + failed.length + 1}/${ids.length}…`;
    toast(`正在加载 ${id}，LLM 冷启动可能需要 1~2 分钟…`);
    try {
      const { status, data } = await postModel('/api/models/load', id);
      if (data.ok) {
        done.push(id);
        picked.delete(id);
      } else {
        failed.push(`${id}：${data.reason || data.error || data.message || `HTTP ${status}`}`);
        break; // 后面的多半也会失败（互斥/超预算），先停下来让用户处理
      }
    } catch (error) {
      failed.push(`${id}：${error.message}`);
      break;
    }
  }
  button.textContent = original;
  if (done.length) toast(`已加载：${done.join('、')}`, 'ok');
  if (failed.length) toast(`加载失败：${failed.join('；')}`, 'err');
  await refreshModels();
  tick(true);
}

async function unloadModel(button, id) {
  button.disabled = true;
  button.textContent = '卸载中…';
  try {
    const { data } = await postModel('/api/models/unload', id);
    toast(
      data.ok ? `${id}：已卸载` : `${id} 卸载失败：${data.error || data.message || ''}`,
      data.ok ? 'ok' : 'err'
    );
  } catch (error) {
    toast(`${id} 卸载失败：${error.message}`, 'err');
  } finally {
    await refreshModels();
    tick(true);
  }
}
