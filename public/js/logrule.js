(function () {
  'use strict';

  /* ===== 日志解析与分类面板（右键日志源 / 点行数左侧的齿轮打开） =====
   * 每行日志的等级是这么定的（服务端 src/logs/loglevel.js + src/logs/jsonlog.js）：
   *   1) 结构化日志先读字段：level / severity / levelname / lvl / log.level（数值等级也认）
   *   2) 字段没有或认不出，才走 mode=auto 的内置识别（INFO/WARN/ERROR、python 的 - INFO -）
   *      或 mode=custom 的规则：命中的取**最严重**的一档
   *   3) 都没有就是 INFO
   *
   * 分组（页签）规则管的是"这一行属于哪一类"：一个日志源内部按标识拆开看。
   * 两种写法：JSON 字段（`model`，结构化日志首选，字段顺序变了也不失效）与正则
   * （`模型\s+(\w+)` + 页签名 `模型 $1`，纯文本用）。按顺序取第一条命中，可混配。
   * 与等级规则互相独立：等级全自动也能分组，分组配错也不影响等级。
   *
   * 两种匹配都只在"有界输入"上跑：
   *   字符串  起点 + 长度固定，只在那一小段里做包含匹配（用户控制不了扫描范围）
   *   正则    服务端先静态体检（拒量词套量词/断言/反向引用），再丢子进程沙箱跑恶意样例
   * 前端只负责收参数、把服务端的报错原样显示出来，不做任何"替用户试跑"的事。
   */
  const LEVELS = ['fatal', 'error', 'warn', 'info', 'debug'];

  const state = {
    meta: null,       // /api/logrules 的快照
    sources: [],
    index: 0,
    draft: null,
    onSaved: null,
    title: '',
    allowGroups: true,
    busy: false,
  };

  let panel = null;

  /* ---------- DOM ---------- */
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    for (const child of children || []) {
      if (child) node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function ensurePanel() {
    if (panel) return panel;
    panel = el('div', { class: 'logrule-mask', hidden: 'hidden' }, [
      el('section', { class: 'logrule', role: 'dialog', 'aria-modal': 'true' }, [
        el('header', { class: 'logrule-head' }, [
          el('div', {}, [
            el('h2', { text: '日志等级解析' }),
            el('p', { class: 'logrule-sub', 'data-role': 'title', text: '' }),
          ]),
          el('button', { class: 'logrule-x', type: 'button', 'data-act': 'close', 'aria-label': '关闭', text: '✕' }),
        ]),
        el('div', { class: 'logrule-body', 'data-role': 'body' }),
        el('div', { class: 'logrule-msg', 'data-role': 'msg', hidden: 'hidden' }),
        el('footer', { class: 'logrule-foot' }, [
          el('button', { class: 'btn ghost', type: 'button', 'data-act': 'preview', text: '试算' }),
          el('button', { class: 'btn ghost', type: 'button', 'data-act': 'close', text: '取消' }),
          el('button', { class: 'btn', type: 'button', 'data-act': 'save', text: '保存' }),
        ]),
      ]),
    ]);
    document.body.appendChild(panel);

    panel.addEventListener('click', (event) => {
      if (event.target === panel) return close();
      const action = event.target.closest('[data-act]');
      if (!action) return;
      if (action.dataset.act === 'close') close();
      if (action.dataset.act === 'save') save();
      if (action.dataset.act === 'preview') preview();
      if (action.dataset.act === 'group-add') addGroup();
      if (action.dataset.act === 'group-del') removeGroup(Number(action.dataset.index));
    });
    panel.addEventListener('change', onEdit);
    panel.addEventListener('input', onEdit);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && panel && !panel.hidden) close();
    });
    return panel;
  }

  /* ---------- 草稿 ---------- */
  function emptyDraft(path) {
    const rules = {};
    for (const level of LEVELS) {
      rules[level] = { mode: 'none', start: 0, len: '', value: '', pattern: '', flags: 'i' };
    }
    return { path, mode: 'auto', window: 200, rules, groups: [] };
  }

  function draftFrom(entry) {
    const draft = emptyDraft(entry.path);
    draft.mode = entry.mode === 'custom' ? 'custom' : 'auto';
    draft.window = entry.window || 200;
    draft.groups = (entry.groups || []).map((group) => ({
      name: group.name || '', pattern: group.pattern || '', flags: group.flags || '', field: group.field || '',
    }));
    for (const rule of entry.rules || []) {
      const slot = draft.rules[rule.level];
      if (!slot) continue;
      if (rule.mode === 'regex') {
        slot.mode = 'regex';
        slot.pattern = rule.pattern || '';
        slot.flags = rule.flags || '';
      } else {
        slot.mode = 'string';
        slot.start = rule.start || 0;
        slot.len = rule.len || rule.value.length;
        slot.value = rule.value || '';
      }
    }
    return draft;
  }

  function entryOf(path) {
    const entries = (state.meta && state.meta.entries) || [];
    const found = entries.find((item) => item.path === path);
    return found || { path, mode: 'auto', window: 200, rules: [] };
  }

  function payload() {
    const rules = [];
    if (state.draft.mode === 'custom') {
      for (const level of LEVELS) {
        const slot = state.draft.rules[level];
        if (slot.mode === 'string' && slot.value) {
          rules.push({
            level,
            mode: 'string',
            start: Number(slot.start) || 0,
            // 长度留空 = 整个窗口都算（"任意位置包含"）；填了数字才是"固定起始位置的定长片段"
            len: slot.len === '' ? Number(state.draft.window) || 200 : Number(slot.len),
            value: slot.value,
          });
        } else if (slot.mode === 'regex' && slot.pattern) {
          rules.push({ level, mode: 'regex', pattern: slot.pattern, flags: slot.flags || '' });
        }
      }
    }
    return {
      path: state.draft.path,
      mode: state.draft.mode,
      window: Number(state.draft.window) || 200,
      rules,
      // 分组规则原样带上：换个来源再切回来时不能把已有分组弄丢
      groups: (state.draft.groups || [])
        .filter((group) => group && (group.field || group.pattern || group.name))
        .map((group) => (group.field
          // 字段型与正则型互斥：同时带上服务端会按字段优先，正则就成了永远不生效的噪音
          ? { name: group.name || '', field: group.field }
          : { name: group.name || '', pattern: group.pattern || '', flags: group.flags || '' })),
    };
  }

  /* ---------- 渲染 ---------- */
  function render() {
    const body = panel.querySelector('[data-role="body"]');
    const title = panel.querySelector('[data-role="title"]');
    body.innerHTML = '';
    title.textContent = state.title || '';
    // 带分组规则时这张面板管两件事，标题得跟着改，否则会以为齿轮只能配等级
    const heading = panel.querySelector('h2');
    if (heading) heading.textContent = state.allowGroups ? '日志解析与分类' : '日志等级解析';
    setMsg('');

    if (state.sources.length > 1) {
      const select = el('select', { 'data-role': 'source' });
      state.sources.forEach((source, index) => {
        select.appendChild(el('option', { value: String(index), text: `${source.label || '日志'} — ${source.path}` }));
      });
      select.value = String(state.index);
      body.appendChild(el('label', { class: 'logrule-field logrule-field--wide' }, [el('span', { text: '日志文件' }), select]));
    } else if (state.draft) {
      body.appendChild(el('p', { class: 'logrule-path', text: state.draft.path }));
    }

    const modeSelect = el('select', { 'data-role': 'mode' }, [
      el('option', { value: 'auto', text: '自动识别（内置规则）' }),
      el('option', { value: 'custom', text: '自定义规则' }),
    ]);
    modeSelect.value = state.draft.mode;

    const windowInput = el('input', { type: 'number', 'data-role': 'window', min: '40', max: '400', step: '10' });
    windowInput.value = String(state.draft.window);

    body.appendChild(el('div', { class: 'logrule-grid' }, [
      el('label', { class: 'logrule-field' }, [el('span', { text: '解析方式' }), modeSelect]),
      el('label', { class: 'logrule-field' }, [el('span', { text: '匹配窗口（字符）' }), windowInput]),
    ]));

    const list = el('div', { class: 'logrule-rules' });
    for (const level of LEVELS) {
      const slot = state.draft.rules[level];
      const row = el('div', { class: 'logrule-row', 'data-level': level }, [
        el('span', { class: `logrule-lv lvl-${level}`, text: level.toUpperCase() }),
        el('select', { 'data-field': 'mode' }, [
          el('option', { value: 'none', text: '不解析' }),
          el('option', { value: 'string', text: '字符串' }),
          el('option', { value: 'regex', text: '正则' }),
        ]),
        el('span', { class: 'logrule-fields', 'data-box': 'string' }, [
          el('span', { text: '起始' }),
          el('input', { type: 'number', min: '0', step: '1', 'data-field': 'start' }),
          el('span', { text: '长度' }),
          el('input', {
            type: 'number', min: '1', step: '1', 'data-field': 'len',
            placeholder: '=窗口', title: '留空 = 在整个匹配窗口里任意位置包含；填数字 = 只在"起始→起始+长度"这一段里找',
          }),
          el('span', { text: '子串' }),
          el('input', { type: 'text', 'data-field': 'value', spellcheck: 'false' }),
        ]),
        el('span', { class: 'logrule-fields', 'data-box': 'regex' }, [
          el('span', { text: '/' }),
          el('input', { type: 'text', class: 'logrule-wide', 'data-field': 'pattern', spellcheck: 'false' }),
          el('span', { text: '/' }),
          el('input', { type: 'text', class: 'logrule-flags', 'data-field': 'flags', spellcheck: 'false' }),
        ]),
      ]);
      row.querySelector('[data-field="mode"]').value = slot.mode;
      row.querySelector('[data-field="start"]').value = String(slot.start);
      row.querySelector('[data-field="len"]').value = slot.len === '' ? '' : String(slot.len);
      row.querySelector('[data-field="value"]').value = slot.value;
      row.querySelector('[data-field="pattern"]').value = slot.pattern;
      row.querySelector('[data-field="flags"]').value = slot.flags;
      list.appendChild(row);
    }
    body.appendChild(list);

    if (state.allowGroups) body.appendChild(groupsBox());

    body.appendChild(el('p', { class: 'logrule-note', text:
      '结构化日志（一行一个 JSON）的 level/severity/levelname/time/message 字段优先，这里配的规则只是兜底；'
      + '纯文本才全靠规则。字符串：在"起始→起始+长度"这一小段里做包含匹配（长度留空 = 整个窗口）；'
      + '正则只接受 i m s u 标志，拒断言 / 反向引用 / 量词套量词，保存前会先在沙箱里试跑。'
      + '命中的规则取最严重的一档，一条都不命中就是 INFO。' }));

    const preview = el('div', { class: 'logrule-preview', 'data-role': 'preview', hidden: 'hidden' });
    body.appendChild(preview);

    if (state.meta && state.meta.disabled && state.meta.disabled.length) {
      body.appendChild(el('p', { class: 'logrule-warn', text:
        `有 ${state.meta.disabled.length} 条正则规则运行时超预算已被跳过：` + state.meta.disabled.map((item) => item.key).join('，') }));
    }

    syncRows();
  }

  /**
   * 分组（页签）规则区：名称模板 + 正则，**顺序即优先级**（第一条命中的说了算）。
   * 与等级那组行分开画：同一行日志可以"等级=warn、页签=模型 X"，两件事互不干扰。
   */
  function groupsBox() {
    const max = (state.meta && state.meta.maxGroups) || 8;
    const groups = state.draft.groups || [];
    const box = el('div', { class: 'logrule-groups', 'data-role': 'groups' }, [
      el('div', { class: 'logrule-sec' }, [
        el('h3', { text: '分类页签（分组规则）' }),
        el('span', { class: 'logrule-sec-tip', text:
          `按顺序取第一条命中的；页签名里的 $1..$9 用捕获组替换（按字段分组时 $1 = 字段值）；最多 ${max} 条` }),
      ]),
    ]);

    groups.forEach((group, index) => {
      const useField = Boolean(group.field);
      const row = el('div', { class: 'logrule-group', 'data-group': String(index) }, [
        el('input', {
          type: 'text', class: 'logrule-group-name', 'data-group-field': 'name',
          placeholder: useField ? '$1（= 字段值）' : '模型 $1', spellcheck: 'false',
          title: '页签名；$1 表示第一个捕获组（按字段分组时 = 字段值）',
        }),
        el('select', { 'data-group-kind': 'kind', title: '按结构化字段取值，还是用正则从行里捞' }, [
          el('option', { value: 'pattern', text: '正则' }),
          el('option', { value: 'field', text: 'JSON 字段' }),
        ]),
        el('span', { class: 'logrule-fields', 'data-group-box': 'pattern' }, [
          el('span', { text: '/' }),
          el('input', {
            type: 'text', class: 'logrule-wide', 'data-group-field': 'pattern',
            placeholder: '模型\\s+([\\w.-]+)', spellcheck: 'false',
          }),
          el('span', { text: '/' }),
          el('input', {
            type: 'text', class: 'logrule-flags', 'data-group-field': 'flags',
            placeholder: 'i', spellcheck: 'false',
          }),
        ]),
        el('span', { class: 'logrule-fields', 'data-group-box': 'field' }, [
          el('span', { text: '字段' }),
          el('input', {
            type: 'text', class: 'logrule-wide', 'data-group-field': 'field',
            placeholder: 'model 或 meta.room', spellcheck: 'false',
            title: 'JSON 日志的字段名（大小写不敏感，可写嵌套路径）；取到值就归这一页签',
          }),
        ]),
        el('button', {
          class: 'logrule-x', type: 'button', 'data-act': 'group-del', 'data-index': String(index),
          'aria-label': '删除这条分组', text: '✕',
        }),
      ]);
      row.querySelector('[data-group-field="name"]').value = group.name || '';
      row.querySelector('.logrule-fields[data-group-box="pattern"] [data-group-field="pattern"]').value = group.pattern || '';
      row.querySelector('.logrule-fields[data-group-box="pattern"] [data-group-field="flags"]').value = group.flags || '';
      row.querySelector('[data-group-field="field"]').value = group.field || '';
      row.querySelector('[data-group-kind="kind"]').value = useField ? 'field' : 'pattern';
      // 只留当前形态那一组输入框：两个都显示会让人以为要同时填
      row.querySelector('[data-group-box="pattern"]').hidden = useField;
      row.querySelector('[data-group-box="field"]').hidden = !useField;
      box.appendChild(row);
    });

    if (!groups.length) {
      box.appendChild(el('p', { class: 'logrule-note', text:
        '还没配分组：整份日志就是一个页签。结构化日志填字段名（如 model），纯文本用正则。' }));
    }
    if (groups.length < max) {
      box.appendChild(el('button', {
        class: 'btn ghost logrule-add', type: 'button', 'data-act': 'group-add', text: '+ 添加分组',
      }));
    }
    return box;
  }

  function addGroup() {
    const max = (state.meta && state.meta.maxGroups) || 8;
    if (!state.draft.groups) state.draft.groups = [];
    if (state.draft.groups.length >= max) return;
    state.draft.groups.push({ name: '', pattern: '', flags: '', field: '' });
    render();
  }

  function removeGroup(index) {
    if (!state.draft.groups || !Number.isInteger(index) || index < 0) return;
    state.draft.groups.splice(index, 1);
    render();
  }

  function syncRows() {
    const custom = state.draft.mode === 'custom';
    for (const row of panel.querySelectorAll('.logrule-row')) {
      const level = row.dataset.level;
      const slot = state.draft.rules[level];
      const modeSelect = row.querySelector('[data-field="mode"]');
      modeSelect.disabled = !custom;
      modeSelect.value = slot.mode;
      for (const box of row.querySelectorAll('[data-box]')) {
        box.hidden = !custom || box.dataset.box !== slot.mode;
      }
      for (const input of row.querySelectorAll('input')) {
        input.disabled = !custom || input.closest('[data-box]').dataset.box !== slot.mode;
      }
      row.classList.toggle('is-off', !custom || slot.mode === 'none');
    }
  }

  function onEdit(event) {
    const target = event.target;
    if (!target || !panel.contains(target)) return;
    if (target.matches('[data-role="mode"]')) {
      state.draft.mode = target.value;
      syncRows();
      return;
    }
    if (target.matches('[data-role="window"]')) {
      state.draft.window = Number(target.value) || 200;
      return;
    }
    if (target.matches('[data-role="source"]')) {
      state.index = Number(target.value) || 0;
      state.draft = draftFrom(entryOf(state.sources[state.index].path));
      render();
      return;
    }
    // 分组的"按字段 / 按正则"切换：两种形态的输入框不一样，换完要重画这一行
    if (target.dataset.groupKind) {
      const box = target.closest('[data-group]');
      const group = box ? state.draft.groups[Number(box.dataset.group)] : null;
      if (!group) return;
      if (target.value !== 'field') group.field = '';
      render();
      return;
    }
    if (target.dataset.groupField) {
      const box = target.closest('[data-group]');
      const group = box ? state.draft.groups[Number(box.dataset.group)] : null;
      if (group) group[target.dataset.groupField] = target.value;
      return;
    }
    const row = target.closest('.logrule-row');
    const field = target.dataset.field;
    if (!row || !field) return;
    const slot = state.draft.rules[row.dataset.level];
    if (!slot) return;
    if (field === 'mode') {
      slot.mode = target.value;
      // 切换方式时补一个顺手默认值：否则新填的那一栏是空的，保存会报"缺少子串"
      // 注意 JS 正则不支持内联 (?i)，大小写不敏感要走 flags
      if (slot.mode === 'regex' && !slot.pattern) {
        slot.pattern = `\\b${row.dataset.level}\\b`;
        slot.flags = slot.flags || 'i';
      }
      syncRows();
      if (slot.mode === 'regex') {
        row.querySelector('[data-field="pattern"]').value = slot.pattern;
        row.querySelector('[data-field="flags"]').value = slot.flags;
      }
      return;
    }
    slot[field] = target.value;
  }

  function setMsg(text, tone) {
    const node = panel.querySelector('[data-role="msg"]');
    node.hidden = !text;
    node.textContent = text || '';
    node.dataset.tone = tone || '';
  }

  function showPreview(data) {
    const box = panel.querySelector('[data-role="preview"]');
    box.hidden = false;
    box.innerHTML = '';
    const structured = (data.stats && data.stats.structured) || 0;
    const head = el('p', { class: 'logrule-preview-head', text:
      `试算 ${data.stats.lines} 行，命中规则 ${data.stats.matched} 行`
      + (structured ? `，结构化 ${structured} 行（等级取字段，不看规则）` : ', 没有结构化行（纯文本，按规则判）')
      + (data.exists ? '' : '（文件不存在）') });
    box.appendChild(head);
    for (const item of data.sample) {
      const flag = item.level === 'warn' ? ' is-warn' : item.level === 'error' ? ' is-error' : item.level === 'fatal' ? ' is-fatal' : '';
      // 正文用"摘掉时间/等级后"的形态，跟日志页看到的完全一致；原始行放 title
      const row = el('div', { class: `logrule-hit lvl-${item.level}${flag}`, title: item.text }, [
        el('b', { text: item.levelText }),
        // 结构化行的等级来自字段，规则序号对它没有意义 —— 直接标 JSON，别让人以为规则没生效
        el('i', { text: item.hit ? '#' + item.hit : (item.from === 'json' ? 'JSON' : '默认') }),
        // 这条会落到哪个页签：改分组规则时最想确认的就是这件事
        el('em', { class: 'logrule-group-tag', text: item.group || '未分组' }),
        el('span', { text: item.message != null ? item.message : item.text }),
      ]);
      box.appendChild(row);
    }
  }

  /* ---------- 请求 ---------- */
  async function loadMeta() {
    const response = await fetch('/api/logrules', { headers: { accept: 'application/json' } });
    const data = await response.json();
    if (!data.ok) throw new Error(data.error || '读取规则失败');
    state.meta = data;
    return data;
  }

  async function post(url, body) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({ ok: false, errors: ['服务端返回无法解析'] }));
    return data;
  }

  async function save() {
    if (state.busy) return;
    state.busy = true;
    setMsg('保存中…（正则会先在沙箱里试跑）');
    try {
      const data = await post('/api/logrules', payload());
      if (!data.ok) {
        setMsg((data.errors || [data.error || '保存失败']).join('；'), 'bad');
        return;
      }
      if (state.onSaved) state.onSaved();
      close();
    } catch (error) {
      setMsg('保存失败：' + error.message, 'bad');
    } finally {
      state.busy = false;
    }
  }

  async function preview() {
    if (state.busy) return;
    state.busy = true;
    setMsg('试算中…');
    try {
      const data = await post('/api/logrules/preview', { ...payload(), lines: 60 });
      if (!data.ok) {
        setMsg((data.errors || [data.error || '试算失败']).join('；'), 'bad');
        return;
      }
      setMsg('');
      showPreview(data);
    } catch (error) {
      setMsg('试算失败：' + error.message, 'bad');
    } finally {
      state.busy = false;
    }
  }

  /* ---------- 开关 ---------- */
  function close() {
    if (!panel) return;
    panel.hidden = true;
    state.busy = false;
  }

  async function open({
    title, sources, onSaved, allowGroups,
  }) {
    state.sources = (sources || []).filter((item) => item && item.path);
    if (!state.sources.length) return;
    state.index = 0;
    state.title = title || '';
    state.onSaved = onSaved || null;
    state.allowGroups = allowGroups !== false;
    ensurePanel();
    try {
      await loadMeta();
    } catch (error) {
      return;
    }
    state.draft = draftFrom(entryOf(state.sources[0].path));
    render();
    panel.hidden = false;
  }

  window.LogRule = { open };
})();
