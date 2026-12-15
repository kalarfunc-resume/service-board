(function () {
  'use strict';

  /* ===== 聚合日志页 =====
   * 三层：一级「分类」= 架构健康图的层（所有日志 = 全部归并）、
   * 二级「条目」= 该层下有日志的服务、三级「源」= 同一服务的多个文件，
   * 以及「分组」= 一个源按规则再拆出来的页签（网关日志 → 每个模型一个）。
   * 一级跟着层走：日志回答"谁在说话"，层就是它在架构图上的位置，两边不该各说各话。
   *
   * 「解析」开 = 等级/时间/正文按服务端规则取（结构化 JSON 优先读字段，读不出来才用规则与内置正则）；
   * 关 = 原始行。规则本身出问题时，原始行是唯一能对照的东西，所以这个开关必须就手。
   *
   * 暂停只停**前端拉取**：日志文件照旧写入，恢复时一次拉最新的尾巴。
   * 不暂停时是瀑布流（每 2s 追加最新尾巴），但只有"原本就贴着底部"才自动滚到底，
   * 用户往上翻的时候不会被拽回去。
   */
  const page = window.__LOG_PAGE__;
  if (!page) return;

  const $ = (selector) => document.querySelector(selector);
  const POLL_MS = 2000;
  const PARSE_KEY = 'sb.logs.parsed';   // 记住"要不要解析"，刷新后别又跳回解析态

  const view = document.getElementById('logView');
  const tabsEl = $('[data-role="categories"]');
  const itemsEl = $('[data-role="items"]');
  const srcEl = $('[data-role="sources"]');
  const groupEl = $('[data-role="groups"]');
  const noticeEl = $('[data-role="notice"]');
  const noticeTextEl = $('[data-role="notice-text"]');
  const noticeCloseEl = $('[data-role="notice-close"]');
  const pathEl = $('[data-role="path"]');
  const metaEl = $('[data-role="meta"]');
  const levelEl = $('#logLevel');
  const linesEl = $('#lineCount');
  const pauseEl = $('#pauseBtn');
  const reloadEl = $('#reloadBtn');
  const parseEl = $('[data-role="parseToggle"]');
  const configEl = $('[data-role="ruleConfig"]');

  // 深链要能复现当时看到的样子：`?raw=1` 优先于本机记住的偏好，`?group=` 直接选中页签
  const query = new URLSearchParams(window.location.search);
  const state = {
    category: page.category || 'all',
    item: page.item || '',
    service: page.serviceId || 'all',   // 实际去请求哪个服务的日志
    source: Number(page.source) || 0,
    level: page.level || '',
    group: query.get('group') || '',    // 分组页签：''=全部
    lines: 200,
    parsed: query.get('raw') === '1' ? false : readParsed(),   // 解析：关掉就是原始行
    paused: false,
    loading: false,
  };

  function readParsed() {
    try {
      return window.localStorage.getItem(PARSE_KEY) !== '0';
    } catch (error) {
      return true;                      // 隐私模式下 localStorage 会抛，按默认开
    }
  }

  function saveParsed(value) {
    try {
      window.localStorage.setItem(PARSE_KEY, value ? '1' : '0');
    } catch (error) {
      /* 存不下就算了，不挡功能 */
    }
  }

  let timer = null;
  let lastHtml = null;
  let noticeKind = '';   // 'pause' 是持续状态，'hint' 是一条可关掉的提示

  /* ---------- 小工具 ---------- */
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtSize(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  /* 时间一律给全：yyyy-MM-dd HH:mm:ss,SSS。
     之前"今天只显示时分秒"看着省地方，实际跨天聚合后同一列里两种长度混排，
     既看不出哪行是昨天的，也丢掉了日志里本来就有的毫秒精度。 */
  function fmtTime(ms) {
    if (!ms) return '—';
    const time = new Date(ms);
    return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`
      + ` ${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}`
      + `,${String(time.getMilliseconds()).padStart(3, '0')}`;
  }

  function categoryOf(id) {
    return (page.categories || []).find((group) => group.id === id) || null;
  }

  /** 当前分类下的条目；分类是「所有日志」时没有二级 */
  function itemsOf(categoryId) {
    const category = categoryOf(categoryId);
    return category ? category.items : [];
  }

  function itemOf(categoryId, key) {
    const list = itemsOf(categoryId);
    return list.find((entry) => entry.key === key)
      || list.find((entry) => entry.serviceId === key)
      || list[0]
      || null;
  }

  function hasView() {
    return Boolean(view);
  }

  function atBottom() {
    if (!view) return true;
    return view.scrollHeight - view.scrollTop - view.clientHeight < 40;
  }

  /* ---------- 地址栏：换分类/条目/等级都能直接分享 ---------- */
  function syncUrl() {
    const base = state.category === 'all' ? '/logs' : '/logs/' + encodeURIComponent(state.category);
    const query = [];
    const category = categoryOf(state.category);
    // 二级只有"分类下还有别的条目"时才写进 URL，单独一条时省掉更短
    if (category && category.items.length > 1 && state.item) {
      query.push('item=' + encodeURIComponent(state.item));
    }
    if (state.category !== 'all' && state.source) query.push('source=' + state.source);
    if (state.category !== 'all' && state.parsed && state.group) query.push('group=' + encodeURIComponent(state.group));
    if (!state.parsed) query.push('raw=1');
    if (state.level) query.push('level=' + encodeURIComponent(state.level));
    const url = base + (query.length ? '?' + query.join('&') : '');
    if (window.location.pathname + window.location.search !== url) {
      window.history.replaceState(null, '', url);
    }
  }

  function endpoint() {
    const query = new URLSearchParams();
    query.set('lines', String(state.lines));
    if (state.level) query.set('level', state.level);
    const api = page.apiBase || '/api/logs';
    if (state.service === 'all') return api + '?' + query.toString();
    query.set('source', String(state.source));
    // 关掉解析 = 原样给我：不归类（分组页签本来也就藏起来了）、不摘前缀
    if (!state.parsed) query.set('raw', '1');
    else if (state.group) query.set('group', state.group);
    return api + '/' + encodeURIComponent(state.service) + '?' + query.toString();
  }

  /* ---------- 渲染 ---------- */
  function hint(text) {
    if (!view) return;
    lastHtml = null;
    view.innerHTML = '<p class="log-hint"></p>';
    view.querySelector('.log-hint').textContent = text;
  }

  function renderEntries(entries, showTag) {
    // 原始模式：一列到底，不画等级徽标和时间列，也不做任何替换——要的就是没被动过的原文
    if (!state.parsed) {
      return entries.map((entry) => {
        const tag = showTag
          ? `<span class="log-tag" title="${esc(entry.path)}">${esc(entry.tag || '—')}</span>`
          : '';
        return `<div class="log-row log-row--raw">${tag}`
          + `<span class="log-text">${esc(entry.text) || ' '}</span></div>`;
      }).join('');
    }
    const rows = entries.map((entry) => {
      const flag = entry.level === 'warn' ? ' is-warn' : entry.level === 'error' ? ' is-error' : entry.level === 'fatal' ? ' is-fatal' : '';
      const tag = showTag
        ? `<span class="log-tag" title="${esc(entry.path)}">${esc(entry.tag || '—')}</span>`
        : '';
      // message 已经摘掉时间和等级；text 留在 title 里，需要看原始行时悬停即可
      const body = esc(entry.message != null ? entry.message : entry.text) || ' ';
      return `<div class="log-row lvl-${esc(entry.level)}${flag}">${tag}`
        + `<span class="log-lv">${esc(entry.levelText)}</span>`
        + `<span class="log-time">${esc(fmtTime(entry.time))}</span>`
        + `<span class="log-text" title="${esc(entry.text)}">${body}</span></div>`;
    });
    return rows.join('');
  }

  function renderMeta(data) {
    const sources = data.sources || [];
    const missing = sources.filter((item) => !item.exists);
    if (pathEl) {
      if (state.service === 'all') {
        const names = sources.map((item) => item.tag || item.path).join(' · ');
        pathEl.textContent = `${sources.length} 个日志源：${names}`
          + (missing.length ? `（其中 ${missing.length} 个暂无可读文件）` : '');
      } else {
        const first = sources[0];
        pathEl.textContent = first ? `${first.path}${first.size ? '（' + fmtSize(first.size) + '）' : ''}` : '';
      }
    }
    if (metaEl) {
      const stamp = sources.reduce((latest, item) => (item.mtime && item.mtime > latest ? item.mtime : latest), '');
      const clock = stamp ? stamp.slice(11, 19) : '—';
      const levelText = state.level && state.parsed ? ` · ${state.level} 及以上` : '';
      const modeText = state.parsed ? '' : ' · 原始行';
      // 结构化行数：结构化日志的等级读的是字段，纯文本才靠正则猜。
      // "等级不对"和"字段没读出来"是两种病，先让人一眼看出这批行属于哪一类。
      const formats = sources.reduce((acc, item) => {
        const counts = item.formats || {};
        acc.json += Number(counts.json) || 0;
        acc.text += Number(counts.text) || 0;
        return acc;
      }, { json: 0, text: 0 });
      const structured = state.parsed && formats.json
        ? ` · 结构化 ${formats.json}/${formats.json + formats.text}`
        : '';
      metaEl.textContent = `更新于 ${clock} · ${(data.entries || []).length} 行${structured}${levelText}${modeText}`;
    }
  }

  /**
   * 分组页签：一个日志源按规则拆出来的分类（网关日志 → 每个模型一个）。
   * 名单来自接口（名称可能是正则捕获组拼出来的，静态配不出完整清单），
   * 「解析」关掉时不显示——那时不做归类，留着只会点出矛盾。
   */
  function renderGroups(data) {
    if (!groupEl) return;
    const groups = state.category === 'all' || !state.parsed ? [] : (data.groups || []);
    if (!groups.length) {
      groupEl.hidden = true;
      groupEl.innerHTML = '';
      if (state.group) state.group = '';
      return;
    }
    // 选中某个分组时接口只回那一组，这时候"全部"的条数算不出来，就别瞎写
    const all = state.group ? '全部' : `全部 · ${(data.entries || []).length}`;
    groupEl.hidden = false;
    groupEl.innerHTML = [
      `<button type="button" class="src-chip${state.group ? '' : ' is-active'}" data-group="" `
      + `title="不按模型拆，整份日志按时间看">${all}</button>`,
      ...groups.map((item) => `<button type="button" class="src-chip${state.group === item.name ? ' is-active' : ''}" `
        + `data-group="${esc(item.name)}" title="${esc(item.name)} · ${item.count} 行">`
        + `${esc(item.name)} · ${item.count}</button>`),
    ].join('');
  }

  /** 提示条：文字写在内层 span，外层那个 × 才不会被 textContent 抹掉 */
  function note(text, kind) {
    if (!noticeEl) return;
    noticeKind = text ? (kind || 'hint') : '';
    noticeEl.hidden = !text;
    if (noticeTextEl) noticeTextEl.textContent = text || '';
  }

  /** 换分类/条目/源：关掉一次性提示；暂停提示是持续状态，留着 */
  function clearHint() {
    if (noticeKind === 'hint') note('');
  }

  if (noticeCloseEl) {
    noticeCloseEl.addEventListener('click', () => note(''));
  }

  /* ---------- 拉取 ---------- */
  async function load() {
    if (!hasView() || state.loading) return;
    const entry = state.category === 'all' ? null : itemOf(state.category, state.item);
    if (state.category !== 'all' && (!entry || !entry.sources.length)) {
      hint('该服务没有配置日志源：在 data/services/<id>.json 里补 logs 字段后这里会出现内容。');
      if (metaEl) metaEl.textContent = '—';
      if (pathEl) pathEl.textContent = '';
      return;
    }

    state.loading = true;
    const stick = atBottom();
    const keep = view.scrollTop;
    try {
      const response = await fetch(endpoint(), { headers: { accept: 'application/json' } });
      const data = await response.json();
      if (!data.ok) {
        hint(data.error || '读取失败');
        return;
      }
      // 文件读不到（WSL 没跑、路径没了）时直接把原因写在日志区里，
      // 别只给一句"暂无日志"——分不清是空文件还是读不了。
      if (data.exists === false && data.error) {
        hint(data.error);
        renderMeta(data);
        return;
      }
      const html = renderEntries(data.entries || [], state.service === 'all');
      if (html !== lastHtml) {
        lastHtml = html;
        view.innerHTML = html || '<p class="log-hint">（暂无日志）</p>';
        view.scrollTop = stick ? view.scrollHeight : keep;
      }
      renderGroups(data);
      renderMeta(data);
    } catch (error) {
      hint('读取失败：' + error.message);
    } finally {
      state.loading = false;
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (state.paused) return;
    timer = setTimeout(() => { refresh(); }, POLL_MS);
  }

  async function refresh() {
    await load();
    schedule();
  }

  /* ---------- 暂停 / 继续 ---------- */
  function setPaused(paused) {
    state.paused = paused;
    if (pauseEl) {
      pauseEl.textContent = paused ? '继续' : '暂停';
      pauseEl.setAttribute('aria-pressed', paused ? 'true' : 'false');
      pauseEl.title = paused
        ? '继续拉取：会跳到最新一行'
        : '暂停后不再拉新日志，可以随意上下翻；文件仍在写入';
    }
    if (paused) {
      clearTimeout(timer);
      timer = null;
      note('已暂停：新日志仍写入文件，只是不再刷新这一屏。可以随意上下翻，点「继续」回到最新。', 'pause');
    } else {
      note('');
      refresh();
    }
  }

  if (pauseEl) {
    pauseEl.addEventListener('click', () => setPaused(!state.paused));
  }

  /* ---------- 一级：分类 / 二级：条目 ---------- */
  function subtitleOf() {
    if (state.category === 'all') return page.allText || '';
    const entry = itemOf(state.category, state.item);
    if (!entry) return '';
    return entry.host ? `${entry.label}　${entry.host}:${entry.port}` : entry.label;
  }

  function markActive(container, selector, attr, value) {
    if (!container) return;
    for (const node of container.querySelectorAll(selector)) {
      node.classList.toggle('active', node.getAttribute(attr) === value);
    }
  }

  /** 二级条目条：分类下只有一个条目时不占一行（接入层只有一套平台时就省掉） */
  function renderItems() {
    if (!itemsEl) return;
    const items = state.category === 'all' ? [] : itemsOf(state.category);
    itemsEl.hidden = items.length < 2;
    if (items.length < 2) {
      itemsEl.innerHTML = '';
      return;
    }
    itemsEl.innerHTML = items.map((item) => (
      `<button type="button" class="tab${item.key === state.item ? ' active' : ''}" `
      + `data-item="${esc(item.key)}" data-service="${esc(item.serviceId)}" `
      + `title="${esc(item.label)} · 右键配置日志等级解析">${esc(item.label)}</button>`
    )).join('');
  }

  function activate(categoryId, itemKey) {
    const category = categoryId === 'all' ? null : categoryOf(categoryId);
    if (categoryId !== 'all' && !category) return;
    state.category = categoryId;
    state.item = '';
    state.source = 0;
    state.group = '';               // 换服务就别带着上一个模型的分组页签
    if (groupEl) {
      groupEl.hidden = true;
      groupEl.innerHTML = '';
    }
    if (category) {
      const entry = itemOf(categoryId, itemKey) || null;
      if (!entry) return;
      state.item = entry.key;
      state.service = entry.serviceId;
      state.source = Number(entry.source) || 0;
    } else {
      state.service = 'all';
    }
    clearHint();                    // 例如「所有日志」那条提示，切到具体分类就该消失
    lastHtml = null;
    markActive(tabsEl, '.tab[data-category]', 'data-category', categoryId);
    const sub = $('[data-role="sub"]');
    if (sub) sub.textContent = subtitleOf();
    renderItems();
    renderSources();
    syncUrl();
    // 暂停只停"自动轮询"：用户自己点分类/条目是该看新内容的，照拉一次
    refresh();
  }

  /* ---------- 三级：同一服务下的多个文件 ---------- */
  function renderSources() {
    if (!srcEl) return;
    const entry = state.category === 'all' ? null : itemOf(state.category, state.item);
    const sources = entry ? entry.sources : [];
    if (sources.length < 2) {
      srcEl.hidden = true;
      srcEl.innerHTML = '';
      return;
    }
    srcEl.hidden = false;
    srcEl.innerHTML = sources.map((source, index) => (
      `<button type="button" class="src-chip${index === state.source ? ' is-active' : ''}" `
      + `data-index="${index}" title="${esc(source.path)}（右键配置等级解析）">${esc(source.label)}</button>`
    )).join('');
  }

  if (tabsEl) {
    tabsEl.addEventListener('click', (event) => {
      const tab = event.target.closest('.tab[data-category]');
      if (!tab) return;
      activate(tab.dataset.category);
    });
  }

  if (itemsEl) {
    itemsEl.addEventListener('click', (event) => {
      const tab = event.target.closest('.tab[data-item]');
      if (!tab) return;
      activate(state.category, tab.dataset.item);
    });
    // 右键二级条目 = 配置这个服务日志的等级解析
    itemsEl.addEventListener('contextmenu', (event) => {
      const tab = event.target.closest('.tab[data-item]');
      if (!tab) return;
      const entry = itemOf(state.category, tab.dataset.item);
      if (!entry || !entry.sources.length) return;
      event.preventDefault();
      openRules({ name: entry.label, sources: entry.sources });
    });
  }

  if (srcEl) {
    srcEl.addEventListener('click', (event) => {
      const chip = event.target.closest('.src-chip');
      if (!chip) return;
      state.source = Number(chip.dataset.index) || 0;
      for (const item of srcEl.querySelectorAll('.src-chip')) {
        item.classList.toggle('is-active', item === chip);
      }
      clearHint();
      lastHtml = null;
      syncUrl();
      refresh();
    });
    srcEl.addEventListener('contextmenu', (event) => {
      const chip = event.target.closest('.src-chip');
      if (!chip) return;
      const entry = itemOf(state.category, state.item);
      if (!entry) return;
      const source = entry.sources[Number(chip.dataset.index)];
      if (!source) return;
      event.preventDefault();
      openRules({ name: entry.label, sources: [source] });
    });
  }

  /** 分组页签：只在解析开着时有意义 */
  if (groupEl) {
    groupEl.addEventListener('click', (event) => {
      const chip = event.target.closest('.src-chip');
      if (!chip) return;
      const next = chip.dataset.group || '';
      if (next === state.group) return;
      state.group = next;
      clearHint();
      lastHtml = null;
      markActive(groupEl, '.src-chip', 'data-group', next);
      syncUrl();
      refresh();
    });
    // 右键分组页签 = 立刻去配这套分类规则（分组是正则拆出来的，配错时第一反应就是改它）
    groupEl.addEventListener('contextmenu', (event) => {
      const chip = event.target.closest('.src-chip');
      if (!chip) return;
      event.preventDefault();
      openRulesForCurrent();
    });
  }

  function openRules(service) {
    if (!window.LogRule) return;
    window.LogRule.open({
      title: service.name,
      sources: service.sources,
      allowGroups: true,            // 分类页签（分组规则）和等级解析在同一张面板里配
      onSaved: () => { lastHtml = null; refresh(); },
    });
  }

  /** 齿轮：配置当前条目下所有日志源（分组 + 等级） */
  function openRulesForCurrent() {
    if (state.category === 'all') {
      note('「所有日志」是全部服务的归并视图，没有单一日志源可配；先选一个分类下的服务。');
      return;
    }
    const entry = itemOf(state.category, state.item);
    if (!entry || !entry.sources.length) {
      note('这个服务还没登记日志源，先到 data/services/' + state.service + '.json 里补 logs 字段。');
      return;
    }
    openRules({ name: entry.label, sources: entry.sources });
  }

  /* ---------- 工具栏：解析开关 + 规则配置 ---------- */
  if (parseEl) {
    parseEl.checked = state.parsed;
    // 原始行没有等级可筛，下拉留着会让人以为"选了 warn 却啥都没变"
    if (levelEl) levelEl.disabled = !state.parsed;
    // 整行 label 包的是 ui-switch（无原生 label 关联）：点文字“解析”也要能翻转
    const switchLabel = parseEl.closest('label');
    if (switchLabel) {
      switchLabel.addEventListener('click', (event) => {
        if (event.target.closest('ui-switch')) return;   // 落在开关上时交给开关自己处理
        if (typeof parseEl.toggle === 'function') parseEl.toggle();   // UIKit 未就绪时不报错
      });
    }
    parseEl.addEventListener('change', () => {
      state.parsed = parseEl.checked;
      saveParsed(state.parsed);
      if (levelEl) levelEl.disabled = !state.parsed;
      state.group = '';
      if (groupEl) {
        groupEl.hidden = true;
        groupEl.innerHTML = '';
      }
      lastHtml = null;
      syncUrl();
      refresh();
    });
  }

  if (configEl) {
    configEl.addEventListener('click', openRulesForCurrent);
  }

  if (levelEl) {
    levelEl.value = state.level;
    levelEl.addEventListener('change', () => {
      state.level = levelEl.value;
      lastHtml = null;
      syncUrl();
      refresh();
    });
  }

  if (linesEl) {
    linesEl.addEventListener('change', () => {
      state.lines = Number(linesEl.value) || 200;
      lastHtml = null;
      refresh();
    });
  }

  if (reloadEl) {
    // 手动刷新在暂停状态下也生效：这是用户明确要看的动作
    reloadEl.addEventListener('click', () => { lastHtml = null; refresh(); });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(timer);
    else if (!state.paused) refresh();
  });

  /* ---------- 首屏 ---------- */
  markActive(tabsEl, '.tab[data-category]', 'data-category', state.category);
  if (state.category !== 'all') {
    const entry = itemOf(state.category, state.item);
    if (entry) {
      state.item = entry.key;
      state.service = entry.serviceId;
    }
  }
  renderItems();
  renderSources();
  syncUrl();
  refresh();
})();
