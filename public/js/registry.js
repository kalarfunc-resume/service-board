/* ===== registry —— 服务注册页：搜索过滤 + 新增/编辑弹窗 + 删除 =====
 * 只服务 /registry 这一页（日志页、依赖页同款：自我封闭的 IIFE，不与主页面共享全局量）。
 * 数据是服务端直出的：`#regPayload` 里放"可编辑子集"，提交后整页 reload ——
 * 配置以文件为准，前端不留第二份状态，省得"页面显示改了、文件没改"。
 */
(function () {
  'use strict';

  const payloadEl = document.getElementById('regPayload');
  if (!payloadEl) return;

  let data = {};
  try {
    data = JSON.parse(payloadEl.textContent || '{}');
  } catch {
    return;
  }
  const services = Array.isArray(data.services) ? data.services : [];
  const options = data.options || {};
  const byId = new Map(services.map((service) => [service.id, service]));
  /** id 规则由后端下发（src/services/servicedefs.js 的 ID_RE），前端只做"边输边提示"，不另立一套 */
  const ID_RE = new RegExp(options.idPattern || '^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$');

  // 依赖树的候选节点：层 / 域 / 类型文案都随 options 下来，顺序也按 options.layers、
  // options.domains 排（层名与层序的唯一真源在 _meta.json）
  const depNodes = (Array.isArray(options.services) ? options.services : []).map((item) => ({
    id: item.id,
    name: item.name,
    kindLabel: item.kindLabel || item.kind || '',
    layer: item.layer || '',
    domain: item.domain || '',
    planned: Boolean(item.planned),
  }));
  const depNodeById = new Map(depNodes.map((node) => [node.id, node]));
  /** 已登记服务的顺序（后端按 id 排好）：已选条目的显示顺序、提交顺序都跟它走 */
  const depRank = new Map(depNodes.map((node, index) => [node.id, index]));
  const layerRank = new Map((options.layers || []).map((name, index) => [name, index]));
  const domainRank = new Map((options.domains || []).map((name, index) => [name, index]));
  const rankOf = (rank, name) => (rank.has(name) ? rank.get(name) : rank.size + 1);

  // 本页只加载桥接 + registry.js（不共享主页面 core.js），所以就地自带
  // UIKit 优先、原生兜底的确认 / 提示框：删除 / 回滚 / 轮换 / 吊销等破坏性动作统一走 ui-modal。
  function confirmBox(message, opts = {}) {
    const api = window.UIKIT && window.UIKIT.confirmDialog;
    if (api) {
      return api({
        title: opts.title || '请确认',
        message,
        confirmText: opts.confirmText || '确定',
        cancelText: opts.cancelText || '取消',
        danger: Boolean(opts.danger),
      });
    }
    return Promise.resolve(window.confirm(message));
  }
  function alertBox(message, opts = {}) {
    const api = window.UIKIT && window.UIKIT.confirmDialog;
    if (api) return api({ title: opts.title || '提示', message, confirmText: '知道了', cancelText: '关闭' });
    window.alert(message);
    return Promise.resolve();
  }

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  /** 焦点在输入控件里时不抢快捷键（比如在依赖搜索框里打 "/"） */
  const isTyping = (el) => Boolean(el && /^(input|textarea|select)$/i.test(el.tagName));

  const search = $('#regSearch');
  const onlyGap = $('#onlyGap');
  const counter = $('[data-role="count"]');
  const rows = $$('.reg-table tbody tr');
  const modal = $('#regModal');
  const form = $('#regForm');
  const errorBox = $('[data-role="errors"]', form);
  const logRows = $('[data-role="logRows"]', form);
  const state = { editing: null, busy: false };

  // ---------------------------------------------------------------- 列表过滤
  function applyFilter() {
    const keyword = (search && search.value ? search.value : '').trim().toLowerCase();
    const gapOnly = Boolean(onlyGap && onlyGap.checked);
    let visible = 0;
    for (const row of rows) {
      const haystack = row.dataset.search || '';
      const gap = row.dataset.gap === '1';
      const show = (!keyword || haystack.includes(keyword)) && (!gapOnly || gap);
      row.hidden = !show;
      if (show) visible += 1;
    }
    if (counter) counter.textContent = `显示 ${visible} / ${rows.length} 个服务`;
  }

  if (search) {
    search.addEventListener('input', applyFilter);
    search.addEventListener('search', applyFilter);
  }
  if (onlyGap) onlyGap.addEventListener('change', applyFilter);

  // ---------------------------------------------------------------- 表单工具
  const field = (name) => $(`[data-field="${name}"]`, form);

  function setField(name, value) {
    const el = field(name);
    if (!el) return;
    el.value = value == null ? '' : String(value);
  }

  function valueOfField(name) {
    const el = field(name);
    return el ? String(el.value || '') : '';
  }

  function pickPortMode(mode) {
    const el = field('portMode');
    if (el) el.value = mode || 'value';
    syncPortFields();
  }

  /** 端口三选一：只显示当前模式用得上的输入，别的置灰隐藏，避免"填了但不生效" */
  function syncPortFields() {
    const mode = field('portMode') ? field('portMode').value : 'value';
    for (const el of $$('[data-role="portValueField"]', form)) el.hidden = mode !== 'value';
    for (const el of $$('[data-role="portEnvField"]', form)) el.hidden = mode !== 'env';
  }

  /**
   * 停止方式三态：只有"优雅停机脚本"才需要脚本路径；"禁止从看板停止"时提示也没意义
   * （control.stop 是 false，挂不上 note）。隐藏而不是置灰，和端口那组保持一致。
   */
  function syncStopFields() {
    const el = field('stopMode');
    const mode = el ? el.value : 'auto';
    for (const row of $$('[data-role="stopScriptField"]', form)) row.hidden = mode !== 'script';
    for (const row of $$('[data-role="stopNoteField"]', form)) row.hidden = mode === 'off';
  }

  // ---------------------------------------------------------------- 类型 → 默认层 + 可用探活
  // kind 只回答两件事：默认落在哪一层、探活协议只能从哪几个里选。
  // 层可以在高级配置里覆盖；端口 / 路径是"当前选中的协议"的属性，不再跟 kind 绑死。
  const probeCatalog = Array.isArray(options.probes) ? options.probes : [];
  const kindById = new Map((options.kinds || []).map((kind) => [kind.id, kind]));
  // 被"不探端口"的协议收起之前的取值：切回需要端口的协议时还给用户
  let forcedPortMode = null;

  function kindMetaOf(id) {
    return kindById.get(id)
      || { id, label: id, defaultLayer: '', layer: '', probes: ['http', 'tcp'], probe: 'http' };
  }

  function probeMetaOf(id) {
    return probeCatalog.find((probe) => probe.id === id) || {
      id,
      label: id || 'HTTP 探活',
      template: id === 'http' ? 'HTTP {path}' : (id || 'HTTP 探活'),
      hint: '',
      needsPath: id === 'http',
      port: id !== 'wsl' && id !== 'node' && id !== 'adb',
    };
  }

  /** 统一展示格式：HTTP /health、Redis · RESP PING……协议与参数一条写完 */
  function probeFormatOf(id, path) {
    const probe = probeMetaOf(id);
    const template = probe.template
      || (probe.needsPath ? 'HTTP {path}' : (probe.label || probe.id || 'HTTP 探活'));
    if (probe.needsPath && template.includes('{path}')) {
      return template.replace('{path}', String(path || '').trim() || '/health');
    }
    return template || probe.label || probe.id || 'HTTP 探活';
  }

  /** 探活下拉按类型重建：原来选的协议这个类型也有就留着，没有就落到该类型的默认项 */
  function syncProbeOptions(kindId, preferred) {
    const meta = kindMetaOf(kindId);
    const select = field('probeType');
    if (!select) return meta;
    const allowed = meta.probes && meta.probes.length ? meta.probes : ['http'];
    const current = preferred || select.value;
    select.textContent = '';
    for (const id of allowed) {
      const probe = probeMetaOf(id);
      const option = document.createElement('option');
      option.value = id;
      option.textContent = probe.label;
      option.title = probe.hint || '';
      select.appendChild(option);
    }
    select.value = allowed.includes(current) ? current : (meta.probe || allowed[0]);
    return meta;
  }

  /** 自采样协议（WSL 采样 / Node 自检 / ADB）不探端口：收起端口来源，别让人填了又不生效 */
  function syncPortForProbe(probeId) {
    const mode = field('portMode');
    const hint = $('[data-role="portHint"]', form);
    if (!mode) return;
    const probe = probeMetaOf(probeId);
    const needsPort = probe.port !== false;
    if (!needsPort) {
      if (forcedPortMode === null) forcedPortMode = mode.value || 'value';
      mode.value = 'none';
      mode.disabled = true;
    } else {
      mode.disabled = false;
      if (forcedPortMode !== null) { mode.value = forcedPortMode; forcedPortMode = null; }
    }
    syncPortFields();
    if (hint) {
      hint.textContent = needsPort ? '' : `${probe.label}不探端口，端口来源已收起`;
      hint.hidden = needsPort;
    }
  }

  /** 路径项 / 判活说明 / 当前探活预览 / 端口项，都跟着"选中的协议"走 */
  function syncProbeFields() {
    const select = field('probeType');
    const pathField = $('[data-role="healthPathField"]', form);
    const hint = $('[data-role="probeHint"]', form);
    const preview = $('[data-role="probePreview"]', form);
    const probeId = select ? select.value : 'http';
    const probe = probeMetaOf(probeId);
    const path = probe.needsPath ? valueOfField('healthPath') : '';
    const format = probeFormatOf(probeId, path);
    if (pathField) pathField.hidden = !probe.needsPath;
    if (preview) preview.textContent = format;
    if (hint) {
      hint.textContent = `判活方式：${format}${probe.hint ? ` · ${probe.hint}` : ''}`;
      hint.hidden = false;
    }
    syncPortForProbe(probeId);
  }

  /** 一次把类型带来的变化都同步掉：可用探活、类型说明；具体协议字段交给 syncProbeFields */
  function syncKind(kindId, preferredProbe) {
    const meta = syncProbeOptions(kindId, preferredProbe);
    syncProbeFields();
    const hint = $('[data-role="kindHint"]', form);
    if (hint) {
      const probes = (meta.probes || []).map((id) => probeMetaOf(id).label).join(' / ');
      const needsPort = (meta.probes || []).some((id) => probeMetaOf(id).port !== false);
      hint.textContent = `${meta.label} · 默认层 ${meta.defaultLayer || meta.layer || '按依赖深度'}`
        + ` · 可用探活 ${probes || '—'} · ${needsPort ? '需要端口' : '不探端口'}`;
    }
    return meta;
  }

  // ---------------------------------------------------------------- id 唯一性
  /**
   * id 就是文件名（data/services/<id>.json），撞了只能在落盘时才失败。
   * 这里边输边校验：格式（后端下发的 ID_RE）+ 是否已被别的服务占用。
   * 返回 false 时提交会被前端直接拦下，省一次往返。
   */
  function syncIdState() {
    const input = field('id');
    const hint = $('[data-role="idHint"]', form);
    if (!input || !hint) return true;
    const id = input.value.trim();
    hint.className = 'reg-field-note';
    hint.textContent = '';
    input.classList.remove('is-bad', 'is-ok');
    if (!id) return false;

    if (!ID_RE.test(id)) {
      hint.textContent = '只能用 a-z 0-9 . _ -，不能以 _ 开头（1~48 字符）';
      hint.classList.add('is-bad');
      input.classList.add('is-bad');
      return false;
    }
    if (state.editing) {
      hint.textContent = 'id = 文件名，编辑时不可修改';
      return true;
    }
    if (byId.has(id)) {
      hint.textContent = `id 已被占用：data/services/${id}.json 已存在，必须唯一`;
      hint.classList.add('is-bad');
      input.classList.add('is-bad');
      return false;
    }
    hint.textContent = 'id 可用';
    hint.classList.add('is-ok');
    input.classList.add('is-ok');
    return true;
  }

  // ---------------------------------------------------------------- 日志行
  function serviceOptions(selected) {
    const select = document.createElement('select');
    select.dataset.role = 'logService';
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = '选择被引用的服务…';
    select.appendChild(blank);
    for (const item of options.services || []) {
      if (state.editing && item.id === state.editing) continue;
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = `${item.name}（${item.id}）`;
      if (item.id === selected) opt.selected = true;
      select.appendChild(opt);
    }
    return select;
  }

  function addLogRow(source) {
    const spec = source || {};
    const row = document.createElement('div');
    row.className = 'reg-log-row';

    const mode = document.createElement('select');
    mode.dataset.role = 'logMode';
    for (const [value, text] of [['own', '自有日志'], ['ref', '引用服务']]) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      mode.appendChild(opt);
    }
    mode.value = spec.mode === 'ref' ? 'ref' : 'own';

    const label = document.createElement('input');
    label.dataset.role = 'logLabel';
    label.placeholder = '标签（可选）';
    label.value = spec.label || '';

    const filePath = document.createElement('input');
    filePath.dataset.role = 'logPath';
    filePath.placeholder = '{{PROJECTS_ROOT}}\\Demo\\logs\\app.log';
    filePath.value = spec.path || '';

    const refSelect = serviceOptions(spec.service);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'reg-log-remove';
    remove.dataset.role = 'logRemove';
    remove.title = '删掉这一条';
    remove.textContent = '×';

    row.append(mode, label, filePath, refSelect, remove);
    logRows.appendChild(row);

    const sync = () => {
      const isRef = mode.value === 'ref';
      label.hidden = isRef;
      filePath.hidden = isRef;
      refSelect.hidden = !isRef;
    };
    mode.addEventListener('change', sync);
    remove.addEventListener('click', () => row.remove());
    sync();
  }

  function collectLogs() {
    const out = [];
    for (const row of $$('.reg-log-row', logRows)) {
      const mode = $('[data-role="logMode"]', row).value;
      if (mode === 'ref') {
        const service = $('[data-role="logService"]', row).value.trim();
        if (service) out.push({ mode: 'ref', service });
        continue;
      }
      const path = $('[data-role="logPath"]', row).value.trim();
      if (!path) continue;
      out.push({ mode: 'own', label: $('[data-role="logLabel"]', row).value.trim(), path });
    }
    return out;
  }

  // ---------------------------------------------------------------- 依赖挑选（层 → 域 → 服务）
  /**
   * 两个依赖字段共用一套实现：dependsOn（画树）与 requires（启停连带）。
   * 交互是"已选区 + 添加按钮展开树"，不是把 40 多个服务摊成一片复选框：
   * 面板里只列**还没加进来**的服务，可以按名字 / id / 层 / 域搜，点一下就加进去。
   * 提交时仍然只是 id 字符串数组，接口那侧不用知道"树"这回事。
   */
  // dependsOn = 弱依赖（只画拓扑，不代为启动），requires = 强依赖（一键启动先拉、失败即中止）
  const picked = { dependsOn: new Set(), requires: new Set() };
  const pickers = new Map();

  function pickerOf(name) {
    if (pickers.has(name)) return pickers.get(name);
    const root = $(`[data-role="depPicker"][data-name="${name}"]`, form);
    if (!root) return null;
    const picker = {
      name,
      root,
      list: $('[data-role="depList"]', root),
      empty: $('[data-role="depEmpty"]', root),
      pop: $('[data-role="depPop"]', root),
      search: $('[data-role="depSearch"]', root),
      tree: $('[data-role="depTree"]', root),
      count: $('[data-role="depCount"]', root),
    };
    picker.search.addEventListener('input', () => renderDepTree(name));
    picker.search.addEventListener('keydown', (event) => {
      // 回车 = 加第一个匹配项：手敲完 id 不必再去点一下
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const first = $('[data-role="depItem"]', picker.tree);
      if (first) addDep(name, first.dataset.id);
    });
    pickers.set(name, picker);
    return picker;
  }

  /** 已选项按"服务清单顺序"排：提交给后端的数组也就稳定，文件 diff 不抖 */
  function sortedPicked(name) {
    const unknown = depRank.size + 1;
    return [...picked[name]].sort((a, b) => {
      const ra = depRank.has(a) ? depRank.get(a) : unknown;
      const rb = depRank.has(b) ? depRank.get(b) : unknown;
      return ra - rb || a.localeCompare(b);
    });
  }

  function renderDepList(name) {
    const picker = pickerOf(name);
    if (!picker) return;
    const ids = sortedPicked(name);
    picker.list.textContent = '';
    for (const id of ids) {
      const node = depNodeById.get(id) || { name: id };
      const chip = document.createElement('span');
      chip.className = 'reg-dep-chip';

      const text = document.createElement('span');
      text.className = 'reg-dep-chip-text';
      const label = document.createElement('b');
      label.textContent = node.name;
      const idEl = document.createElement('i');
      idEl.className = 'mono';
      idEl.textContent = id;
      text.append(label, idEl);

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'reg-dep-remove';
      remove.dataset.depRemove = id;
      remove.title = `从已选里移除「${node.name}」`;
      remove.textContent = '×';

      chip.append(text, remove);
      picker.list.appendChild(chip);
    }
    picker.list.hidden = ids.length === 0;
    picker.empty.hidden = ids.length > 0;
  }

  /** 候选按层 → 域分组；层序/域序都取 options（= _meta.json 的 layerLabels / domainLabels） */
  function depGroups(candidates) {
    const byRank = (a, b, rank) => rankOf(rank, a) - rankOf(rank, b) || a.localeCompare(b);
    const layers = new Map();
    for (const node of candidates) {
      const layer = node.layer || '未分层';
      if (!layers.has(layer)) layers.set(layer, new Map());
      const domains = layers.get(layer);
      const domain = node.domain || '未分组';
      if (!domains.has(domain)) domains.set(domain, []);
      domains.get(domain).push(node);
    }
    return [...layers.keys()].sort((a, b) => byRank(a, b, layerRank)).map((layer) => {
      const domains = layers.get(layer);
      return {
        layer,
        count: [...domains.values()].reduce((sum, items) => sum + items.length, 0),
        domains: [...domains.keys()].sort((a, b) => byRank(a, b, domainRank)).map((domain) => ({
          domain,
          items: domains.get(domain).slice().sort((a, b) => byRank(a.id, b.id, depRank)),
        })),
      };
    });
  }

  function renderDepTree(name) {
    const picker = pickerOf(name);
    if (!picker) return;
    const keyword = (picker.search.value || '').trim().toLowerCase();
    const other = picked[name === 'dependsOn' ? 'requires' : 'dependsOn'];
    const otherLabel = name === 'dependsOn' ? '强依赖' : '下游';

    // 只列"还没加进这一项"的服务；自己不能依赖自己
    const candidates = depNodes.filter((node) => {
      if (node.id === state.editing) return false;
      if (picked[name].has(node.id)) return false;
      if (!keyword) return true;
      return [node.id, node.name, node.layer, node.domain, node.kindLabel]
        .join(' ').toLowerCase().includes(keyword);
    });

    picker.count.textContent = candidates.length ? `${candidates.length} 个可选` : '无可选';
    // 加一项就要重画（那一项得从树里消失），顺手把滚动位置留住，别每次都弹回顶部
    const scrollTop = picker.tree.scrollTop;
    picker.tree.textContent = '';

    if (!candidates.length) {
      const note = document.createElement('p');
      note.className = 'reg-dep-tree-empty';
      note.textContent = keyword
        ? `没有匹配「${picker.search.value.trim()}」且未加入的服务`
        : '可用的服务都已加入';
      picker.tree.appendChild(note);
      return;
    }

    for (const layer of depGroups(candidates)) {
      const layerBox = document.createElement('details');
      layerBox.className = 'reg-tree-layer';
      layerBox.open = true;
      const layerHead = document.createElement('summary');
      layerHead.append(layer.layer);
      const layerCount = document.createElement('i');
      layerCount.textContent = `${layer.count}`;
      layerHead.appendChild(layerCount);
      layerBox.appendChild(layerHead);

      for (const group of layer.domains) {
        const domainBox = document.createElement('details');
        domainBox.className = 'reg-tree-domain';
        domainBox.open = true;
        const domainHead = document.createElement('summary');
        domainHead.textContent = group.domain;
        domainBox.appendChild(domainHead);

        for (const node of group.items) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'reg-tree-item';
          item.dataset.role = 'depItem';
          item.dataset.id = node.id;
          item.title = `加入${name === 'dependsOn' ? '下游' : '强依赖'}：${node.name}（${node.id}）`;

          const label = document.createElement('span');
          label.className = 'reg-tree-name';
          label.textContent = node.name;
          const idEl = document.createElement('span');
          idEl.className = 'mono reg-tree-id';
          idEl.textContent = node.id;
          const meta = document.createElement('span');
          meta.className = 'reg-tree-meta';
          meta.textContent = node.kindLabel + (node.planned ? ' · 规划中' : '');
          item.append(label, idEl, meta);

          // 另一项里已有它：只提示，不禁用（下游和强依赖本来就是两回事）
          if (other.has(node.id)) {
            const flag = document.createElement('span');
            flag.className = 'reg-tree-flag';
            flag.textContent = `已在${otherLabel}`;
            item.appendChild(flag);
          }
          domainBox.appendChild(item);
        }
        layerBox.appendChild(domainBox);
      }
      picker.tree.appendChild(layerBox);
    }
    picker.tree.scrollTop = scrollTop;
  }

  function closeDepPop(name) {
    const picker = pickerOf(name);
    if (picker) picker.pop.hidden = true;
  }

  function toggleDepPop(name) {
    const picker = pickerOf(name);
    if (!picker) return;
    const willOpen = picker.pop.hidden;
    // 同时只开一个：两个面板都摊开时，弹窗里要多滚一屏才知道自己在配哪一项
    for (const key of ['dependsOn', 'requires']) {
      if (key !== name) closeDepPop(key);
    }
    picker.pop.hidden = !willOpen;
    if (!willOpen) return;
    picker.search.value = '';
    renderDepTree(name);
    picker.search.focus();
  }

  function addDep(name, id) {
    if (!id || id === state.editing) return;
    picked[name].add(id);
    renderDepList(name);
    renderDepTree(name);
    const picker = pickerOf(name);
    // 加完把焦点留在搜索框：同一个域下连点几个不用重新点开
    if (picker && !picker.pop.hidden) picker.search.focus();
  }

  function removeDep(name, id) {
    picked[name].delete(id);
    renderDepList(name);
    const picker = pickerOf(name);
    if (picker && !picker.pop.hidden) renderDepTree(name);
  }

  /** 打开表单时按服务定义回填；回填值只认 id，名字/层/域都从 options 里现取 */
  function resetDeps(service) {
    picked.dependsOn.clear();
    picked.requires.clear();
    if (service) {
      for (const id of service.dependsOn || []) picked.dependsOn.add(id);
      for (const id of service.requires || []) picked.requires.add(id);
    }
    for (const name of ['dependsOn', 'requires']) {
      renderDepList(name);
      closeDepPop(name);
      const picker = pickerOf(name);
      if (picker) {
        picker.search.value = '';
        picker.tree.textContent = '';
        picker.count.textContent = '';
      }
    }
  }

  // ---------------------------------------------------------------- 弹窗
  function showErrors(errors) {
    if (!errorBox) return;
    const list = (errors || []).filter(Boolean);
    errorBox.textContent = list.length ? list.join('；') : '';
    errorBox.hidden = !list.length;
  }

  const valueOfItem = (item) => (typeof item === 'string'
    ? item
    : (item && (item.id || item.dir || item.name)) || '');

  /** 第 6 组（能力卡）回填；MCP / Skill 已迁到公共资产层，这里只读展示 */
  function fillCapabilityFields(service) {
    const models = (service && service.models) || {};
    setField('modelsRequired', (models.required || []).map(valueOfItem).join(', '));
    setField('modelsOptional', (models.optional || []).map(valueOfItem).join(', '));
    setField('modelsNote', models.note || '');
    const mcp = (service && service.mcp) || null;
    const skills = (service && service.skills) || [];
    const mcpEl = document.querySelector('[data-cap-mcp]');
    const skillsEl = document.querySelector('[data-cap-skills]');
    if (mcpEl) {
      mcpEl.textContent = mcp
        ? `MCP · ${mcp.transport || 'stdio'} · ${(mcp.tools || []).length} 个工具` : '未登记 MCP';
    }
    if (skillsEl) skillsEl.textContent = skills.length ? `${skills.length} 个 Skill` : '未登记 Skill';
  }

  /**
   * 把 /api/services/infer 的只读结果填进表单。
   * 只覆盖空字段：用户已经手写的值优先，探测结果不能悄悄改掉。
   */
  function applyInference(result) {
    const filled = [];
    const put = (name, value, label) => {
      const el = field(name);
      if (!value || !el || String(el.value || '').trim()) return;
      el.value = value;
      filled.push(label);
    };
    put('workDir', result.dir, '工程目录');
    const script = (result.startScripts || []).find((item) => item.script);
    put('startScript', script && script.script, '启动脚本');

    const port = (result.ports || [])[0];
    if (port && field('portMode')) {
      if (port.mode === 'env') {
        field('portMode').value = 'env';
        put('portFile', port.file, '.env 路径');
        put('portKey', port.key, '端口键名');
        put('portFallback', port.fallback, '端口兜底');
      } else {
        field('portMode').value = 'value';
        put('portValue', port.value, '端口');
      }
      syncPortFields();
    }

    for (const item of result.logs || []) {
      addLogRow({ mode: 'own', label: item.label, path: item.path });
      filled.push(item.label || '日志');
    }
    // MCP / Skills 不再由推断回填到注册表单：它们归公共资产层管理
    return filled;
  }

  function openForm(id) {
    state.editing = id || null;
    form.reset();
    showErrors([]);
    logRows.textContent = '';

    const service = id ? byId.get(id) : null;
    $('[data-role="formTitle"]', form).textContent = service ? `编辑「${service.name}」` : '新增服务';

    const idInput = field('id');
    idInput.readOnly = Boolean(service);
    idInput.classList.toggle('is-readonly', Boolean(service));

    if (service) {
      setField('id', service.id);
      setField('name', service.name);
      setField('kind', service.kind);
      setField('layer', service.layer);
      setField('domain', service.domain || '');
      // 注册分类：asset=true 的公共库 demo 站是"资产展示窗口"，其余是运行时服务
      setField('regClass', service.asset ? 'asset-demo' : 'service');
      setField('order', service.order);
      setField('host', service.host);
      setField('desc', service.desc);
      pickPortMode(service.port && service.port.mode ? service.port.mode : 'none');
      if (service.port) {
        setField('portValue', service.port.value || '');
        setField('portLabel', service.port.label || '');
        setField('portFile', service.port.file || '');
        setField('portKey', service.port.key || '');
        setField('portFallback', service.port.fallback || '');
      }
      setField('healthPath', service.healthPath);
      setField('probeType', service.probeType || 'http');
      setField('webPath', service.webPath);
      setField('logsNav', service.logsNav);
      setField('startScript', service.startScript);
      setField('stopMode', service.stopMode || 'auto');
      setField('stopScript', service.stopScript);
      setField('stopNote', service.stopNote);
      setField('workDir', service.workDir);
      setField('startHint', service.startHint);
      setField('needs', (service.needs || []).join(', '));
      fillCapabilityFields(service);
      for (const source of service.logs || []) addLogRow(source);
      if (!(service.logs || []).length) addLogRow({ mode: 'own' });
    } else {
      setField('id', '');
      setField('name', '');
      setField('kind', (options.kinds && options.kinds[0] ? options.kinds[0].id : 'web'));
      setField('layer', '');
      setField('domain', '');
      setField('regClass', 'service');
      setField('order', '');
      setField('host', '127.0.0.1');
      setField('desc', '');
      pickPortMode('value');
      setField('portValue', options.suggestPort || '');
      setField('portLabel', '');
      setField('portFile', '');
      setField('portKey', '');
      setField('portFallback', '');
      setField('healthPath', '/health');
      setField('probeType', 'http');
      setField('webPath', '');
      setField('logsNav', '');
      setField('startScript', '');
      setField('stopMode', 'auto');
      setField('stopScript', '');
      setField('stopNote', '');
      setField('workDir', '');
      setField('startHint', '');
      setField('needs', '');
      fillCapabilityFields(null);
      // 空的日志区看着像"没做完"，新增时先给一行空的自有日志
      addLogRow({ mode: 'own' });
    }

    // 依赖：按已登记的 id 回填已选区；候选树在点「添加」时才现算（并滤掉已选的与自己）
    resetDeps(service);
    syncIdState();

    // 类型是第一步：探活可选项、端口项都得按它重建，不能沿用上一份表单的样子
    forcedPortMode = null;
    syncKind(field('kind').value, field('probeType').value);
    syncStopFields();

    modal.hidden = false;
    if (!service) idInput.focus();
  }

  function closeForm() {
    modal.hidden = true;
    state.editing = null;
    closeDepPop('dependsOn');
    closeDepPop('requires');
    showErrors([]);
  }

  function collect() {
    const portMode = field('portMode').value;
    const port = { mode: portMode };
    if (portMode === 'value') {
      port.value = field('portValue').value;
      port.label = field('portLabel').value;
    } else if (portMode === 'env') {
      port.file = field('portFile').value;
      port.key = field('portKey').value;
      port.fallback = field('portFallback').value;
      port.label = field('portLabel').value;
    }
    // 依赖只提交 id 字符串数组：树、搜索、去重都在前端消化掉了，接口那边保持简单。
    // dependsOn 是弱依赖（只画拓扑），requires 是强依赖（一键启动先拉），没有第三种标记
    const pickedIds = (name) => sortedPicked(name);
    // 非路径型协议不提交 healthPath：后端也会兜底删掉，双保险避免两套探活声明并存
    const probeId = field('probeType').value;
    const healthPath = probeMetaOf(probeId).needsPath ? field('healthPath').value.trim() : '';
    return {
      id: field('id').value.trim(),
      name: field('name').value.trim(),
      kind: field('kind').value,
      layer: field('layer').value,
      domain: field('domain').value,
      // 注册分类 → asset 标记：资产展示窗口写 asset=true，运行时服务不写
      asset: field('regClass') ? field('regClass').value === 'asset-demo' : false,
      order: field('order').value,
      host: field('host').value.trim(),
      desc: field('desc').value.trim(),
      port,
      healthPath,
      probeType: probeId,
      webPath: field('webPath').value.trim(),
      logs: collectLogs(),
      logsNav: field('logsNav').value,
      startScript: field('startScript').value.trim(),
      // 停止方式三态一起提交：后端按它重建 control.stop（'auto' = 删掉 stop，走默认强杀）
      stopMode: field('stopMode').value,
      stopScript: field('stopScript').value.trim(),
      stopNote: field('stopNote').value.trim(),
      workDir: field('workDir').value.trim(),
      startHint: field('startHint').value.trim(),
      dependsOn: pickedIds('dependsOn'),
      requires: pickedIds('requires'),
      // 逗号 / 中文顿号 / 空白都当分隔符：模型 id 里不含这些字符
      needs: field('needs').value.split(/[,，\s]+/).map((id) => id.trim()).filter(Boolean),
      // 能力卡声明：打包勾选列表的唯一真源（required 必带、optional 可勾）
      models: {
        required: valueOfField('modelsRequired'),
        optional: valueOfField('modelsOptional'),
        note: valueOfField('modelsNote').trim(),
      },
      // MCP / Skill 已迁到 data/assets/ 能力资产配置，注册表单不再提交这类字段
    };
  }

  async function post(url, method, body) {
    const response = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      // GET 不带 body：fetch 对 GET + body 会直接 TypeError
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      payload = { ok: false, errors: [`HTTP ${response.status}`] };
    }
    return { status: response.status, payload };
  }

  async function submit() {
    if (state.busy) return;
    const body = collect();
    if (!body.id) return showErrors(['服务 id 不能为空']);
    // id = 文件名，必须唯一：格式与占用在前端先拦一道，后端 servicedefs.create 还会再校验
    if (!syncIdState()) {
      return showErrors([
        state.editing ? `服务 id「${body.id}」格式不合法` : `服务 id「${body.id}」不可用（格式不合规或已被占用）`,
      ]);
    }
    if (!body.name) return showErrors(['显示名称不能为空']);

    const editing = state.editing;
    const url = editing ? `/api/services/${encodeURIComponent(editing)}` : '/api/services';
    const button = $('[data-role="submit"]', form);
    state.busy = true;
    if (button) button.disabled = true;
    try {
      const { payload } = await post(url, editing ? 'PUT' : 'POST', body);
      if (payload.ok) {
        window.location.reload();
        return;
      }
      showErrors(payload.errors || [payload.error || '保存失败']);
    } catch (error) {
      showErrors([`保存失败：${error.message}`]);
    } finally {
      state.busy = false;
      if (button) button.disabled = false;
    }
  }

  async function removeService(id, force) {
    try {
      const { payload } = await post(`/api/services/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
        'DELETE');
      if (payload.ok) {
        window.location.reload();
        return;
      }
      const refs = Array.isArray(payload.refs) ? payload.refs : [];
      if (!force && refs.length) {
        const sure = await confirmBox(
          `「${id}」还被 ${refs.length} 处引用：\n\n${refs.join('\n')}\n\n`
          + '强制删除会让这些引用变成悬空（之后会在配置问题里报出来）。确定删除？',
          { danger: true, title: '强制删除', confirmText: '仍然删除' }
        );
        if (sure) await removeService(id, true);
        return;
      }
      showErrors(payload.errors || [payload.error || '删除失败']);
      if (modal.hidden) await alertBox((payload.errors || ['删除失败']).join('；'), { title: '删除失败' });
    } catch (error) {
      await alertBox(`删除失败：${error.message}`, { title: '删除失败' });
    }
  }

  // ---------------------------------------------------------------- 变更历史
  // 快照在 servicedefs 写盘前生成（src/services/defhistory.js），这里只做查看与回滚；
  // 回滚走 POST /api/services/:id/restore，服务端会先把当前内容再存一份（可撤销）
  const histModal = $('#histModal');
  const histIdEl = histModal ? $('[data-role="histId"]', histModal) : null;
  const histEmpty = histModal ? $('[data-role="histEmpty"]', histModal) : null;
  const histRows = histModal ? $('[data-role="histRows"]', histModal) : null;
  const histView = histModal ? $('[data-role="histView"]', histModal) : null;
  let histId = null;
  const ACTION_TEXT = { update: '保存前', remove: '删除前', restore: '回滚前' };

  function closeHistory() {
    if (!histModal) return;
    histModal.hidden = true;
    histId = null;
    if (histView) histView.hidden = true;
  }

  function histButton(text, cls) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn ghost ${cls}`;
    btn.textContent = text;
    return btn;
  }

  function renderHistory(versions) {
    histRows.textContent = '';
    histEmpty.hidden = versions.length > 0;
    histView.hidden = true;
    for (const item of versions) {
      const row = document.createElement('div');
      row.className = 'reg-hist-row';
      const time = document.createElement('span');
      time.className = 'reg-hist-time';
      time.textContent = item.version;
      const action = document.createElement('span');
      action.className = `reg-hist-action${item.action === 'remove' ? ' reg-hist-action--remove' : item.action === 'restore' ? ' reg-hist-action--restore' : ''}`;
      action.textContent = ACTION_TEXT[item.action] || item.action || '快照';
      const size = document.createElement('span');
      size.className = 'reg-hist-size';
      size.textContent = `${Math.max(0.1, Math.round((item.bytes / 1024) * 10) / 10)} KB`;
      const btns = document.createElement('div');
      btns.className = 'reg-hist-btns';
      const viewBtn = histButton('查看', '');
      viewBtn.dataset.histView = item.version;
      const restoreBtn = histButton('回滚', 'is-danger');
      restoreBtn.dataset.histRestore = item.version;
      btns.append(viewBtn, restoreBtn);
      row.append(time, action, size, btns);
      histRows.append(row);
    }
  }

  async function openHistory(id) {
    if (!histModal) return;
    histId = id;
    if (histIdEl) histIdEl.textContent = id;
    histModal.hidden = false;
    if (histRows) histRows.textContent = '';
    if (histEmpty) histEmpty.hidden = true;
    if (histView) histView.hidden = true;
    try {
      const { payload } = await post(`/api/services/${encodeURIComponent(id)}/history`, 'GET');
      if (payload.ok) renderHistory(Array.isArray(payload.versions) ? payload.versions : []);
      else if (histRows) histRows.textContent = '';
    } catch (error) {
      if (histEmpty) {
        histEmpty.textContent = `读取历史失败：${error.message}`;
        histEmpty.hidden = false;
      }
    }
  }

  async function viewVersion(version) {
    if (!histId || !histView) return;
    histView.textContent = '读取中…';
    histView.hidden = false;
    try {
      const { payload } = await post(
        `/api/services/${encodeURIComponent(histId)}/history/${encodeURIComponent(version)}`, 'GET');
      if (!payload.ok) {
        histView.textContent = payload.error || '读取失败';
        return;
      }
      let text = payload.content;
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 坏 JSON 原样展示 */ }
      histView.textContent = text;
    } catch (error) {
      histView.textContent = `读取失败：${error.message}`;
    }
  }

  async function restoreVersion(version) {
    if (!histId) return;
    const service = byId.get(histId);
    const label = service ? service.name : histId;
    if (!(await confirmBox(`把「${label}」回滚到 ${version}？\n当前内容会先存一份快照（历史里标「回滚前」，可再滚回去）。`, { title: '回滚版本' }))) return;
    try {
      const { payload } = await post(
        `/api/services/${encodeURIComponent(histId)}/restore`, 'POST', { version });
      if (payload.ok) {
        window.location.reload();
        return;
      }
      await alertBox((payload.errors || [payload.error || '回滚失败']).join('；'), { title: '回滚失败' });
    } catch (error) {
      await alertBox(`回滚失败：${error.message}`, { title: '回滚失败' });
    }
  }

  // ---------------------------------------------------------------- 注册密钥
  // 每个服务一把对称密钥（OAuth 2.0 client_credentials 的 client_secret）：
  // 列表接口只给掩码，明文点开弹窗现取（GET /api/keys/:id），不在前端留副本。
  const keyModal = $('#keyModal');
  const keyIdEl = keyModal ? $('[data-role="keyId"]', keyModal) : null;
  const keyRows = keyModal ? $('[data-role="keyRows"]', keyModal) : null;
  const keyExample = keyModal ? $('[data-role="keyExample"]', keyModal) : null;
  const keyError = keyModal ? $('[data-role="keyError"]', keyModal) : null;
  const KEY_STATUS = { active: '已启用', revoked: '已吊销', missing: '未生成' };
  let keyState = { id: null, revealed: false, data: null };

  const fmtTime = (iso) => {
    if (!iso) return '—';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString('zh-CN', { hour12: false });
  };
  const maskOf = (secret) => {
    const text = String(secret || '');
    if (!text) return '—';
    return text.length <= 16 ? `${text.slice(0, 4)}…` : `${text.slice(0, 8)}…${text.slice(-4)}`;
  };

  function showKeyError(message) {
    if (!keyError) return;
    keyError.textContent = message || '';
    keyError.hidden = !message;
  }

  function setKeyButton(role, show) {
    const btn = keyModal ? $(`[data-role="${role}"]`, keyModal) : null;
    if (btn) btn.hidden = !show;
  }

  function keyRow(label, value, extra) {
    const row = document.createElement('div');
    row.className = 'reg-key-row';
    const name = document.createElement('span');
    name.className = 'reg-key-label';
    name.textContent = label;
    const val = document.createElement('code');
    val.textContent = value;
    row.append(name, val);
    if (extra) row.append(extra);
    return row;
  }

  function copyButton(text) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn ghost reg-key-copy';
    btn.textContent = '复制';
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1200);
      } catch {
        window.prompt('手动复制：', text);
      }
    });
    return btn;
  }

  function renderKeys() {
    if (!keyRows) return;
    const data = keyState.data || {};
    const id = keyState.id;
    const status = data.status || 'missing';
    const secret = data.secret || '';
    const shown = keyState.revealed && secret;
    keyRows.textContent = '';
    keyRows.append(keyRow('服务 id / client_id', id));
    keyRows.append(keyRow('client_secret', shown ? secret : (secret ? maskOf(secret) : '—（还没有密钥）'),
      shown ? copyButton(secret) : null));
    keyRows.append(keyRow('状态', KEY_STATUS[status] || status));
    keyRows.append(keyRow('最近换取令牌', fmtTime(data.lastTokenAt)));
    keyRows.append(keyRow('最近被调用', fmtTime(data.lastUseAt)));
    keyRows.append(keyRow('上次轮换', fmtTime(data.rotatedAt)));
    keyRows.append(keyRow('计数', `换令牌 ${data.tokenCount || 0} 次 · 调用 ${data.useCount || 0} 次`));
    if (keyExample) {
      const example = shown && data.examples ? data.examples.curl : '';
      keyExample.textContent = example;
      keyExample.hidden = !example;
    }
    setKeyButton('keyReveal', Boolean(secret));
    setKeyButton('keyEnsure', !secret || status !== 'active');
    setKeyButton('keyRotate', Boolean(secret));
    setKeyButton('keyRevoke', Boolean(secret) && status === 'active');
    // 同一个按钮两种语义：没生成过 = 生成；被吊销过 = 重新启用（换一把新的）
    const ensureBtn = keyModal ? $('[data-role="keyEnsure"]', keyModal) : null;
    if (ensureBtn) ensureBtn.textContent = status === 'revoked' ? '重新启用' : '生成密钥';
  }

  /** 拉的永远是"明文"接口：404 = 还没有密钥，按 missing 渲染，不给服务端造成写副作用 */
  async function loadKeys() {
    const id = keyState.id;
    if (!id) return;
    showKeyError('');
    const { status, payload } = await post(`/api/keys/${encodeURIComponent(id)}`, 'GET');
    if (status === 404) {
      keyState.data = { status: 'missing', tokenCount: 0, useCount: 0 };
      keyState.revealed = false;
      renderKeys();
      return;
    }
    if (!payload.ok) {
      showKeyError(payload.error || `读取失败：HTTP ${status}`);
      return;
    }
    keyState.data = payload;
    keyState.revealed = false;
    renderKeys();
  }

  async function openKeys(id) {
    if (!keyModal) return;
    keyState = { id, revealed: false, data: null };
    if (keyIdEl) keyIdEl.textContent = id;
    keyModal.hidden = false;
    if (keyExample) { keyExample.hidden = true; keyExample.textContent = ''; }
    renderKeys();
    await loadKeys();
  }

  function closeKeys() {
    if (!keyModal) return;
    keyModal.hidden = true;
    keyState = { id: null, revealed: false, data: null };
    if (keyRows) keyRows.textContent = '';
    if (keyExample) { keyExample.hidden = true; keyExample.textContent = ''; }
    showKeyError('');
  }

  /** 生成 / 轮换 / 吊销：都是"改文件"的动作，成功后重拉一次，失败把后端原话摆出来 */
  async function keyAction(kind) {
    const id = keyState.id;
    if (!id) return;
    const label = { ensure: '生成密钥', rotate: '轮换密钥', revoke: '吊销密钥' }[kind] || kind;
    if (kind !== 'ensure' && !(await confirmBox(`${label}：${id}？\n旧令牌会立即失效，服务下次调用前要重新换一张。`, { danger: true, title: label }))) return;
    showKeyError('');
    // 已经吊销过的服务，"生成密钥"要走 activate：ensure 是幂等的（有记录就什么都不做），
    // 从吊销状态点它不会有任何反应 —— 这正是之前点完还是"已吊销"的原因
    const revokedBefore = keyState.data && keyState.data.status === 'revoked';
    const url = kind === 'ensure'
      ? (revokedBefore ? `/api/keys/${encodeURIComponent(id)}/activate` : '/api/keys/ensure')
      : `/api/keys/${encodeURIComponent(id)}/${kind}`;
    const body = kind === 'ensure' && !revokedBefore ? { id } : undefined;
    const { status, payload } = await post(url, 'POST', body);
    if (!payload.ok) {
      showKeyError([].concat(payload.error || payload.errors || `HTTP ${status}`).join('；'));
      return;
    }
    await loadKeys();
    // 轮换 / 新生成后直接把密钥亮出来：这一步本来就该配到服务那边去
    if (kind === 'rotate' || kind === 'ensure') {
      keyState.revealed = true;
      renderKeys();
    }
  }

  /** 顶部「补齐注册密钥」：给所有还没有密钥的服务各生成一把，已有的一律不动 */
  async function keyActionEnsureAll() {
    const { status, payload } = await post('/api/keys/ensure', 'POST', {});
    if (!payload.ok) {
      await alertBox([].concat(payload.error || payload.errors || `HTTP ${status}`).join('；'), { title: '补齐密钥失败' });
      return;
    }
    const created = Array.isArray(payload.created) ? payload.created : [];
    await alertBox(created.length ? `已生成 ${created.length} 把：${created.join('、')}` : '所有服务都已有注册密钥', { title: '补齐注册密钥' });
    window.location.reload();
  }

  // ---------------------------------------------------------------- 事件
  document.addEventListener('click', async (event) => {
    const keyBtn = event.target.closest('[data-act="keys"]');
    if (keyBtn) {
      openKeys(keyBtn.dataset.id);
      return;
    }
    if (event.target.closest('[data-role="ensureKeys"]')) {
      keyActionEnsureAll();
      return;
    }
    if (keyModal && !keyModal.hidden) {
      if (event.target.closest('[data-role="keyClose"]')) { closeKeys(); return; }
      if (event.target.closest('[data-role="keyReveal"]')) {
        keyState.revealed = !keyState.revealed;
        renderKeys();
        return;
      }
      if (event.target.closest('[data-role="keyEnsure"]')) { keyAction('ensure'); return; }
      if (event.target.closest('[data-role="keyRotate"]')) { keyAction('rotate'); return; }
      if (event.target.closest('[data-role="keyRevoke"]')) { keyAction('revoke'); return; }
      if (event.target === keyModal) closeKeys();
      return;
    }
    const hist = event.target.closest('[data-act="history"]');
    if (hist) {
      openHistory(hist.dataset.id);
      return;
    }
    if (histModal && !histModal.hidden) {
      if (event.target.closest('[data-role="histClose"]')) { closeHistory(); return; }
      const viewBtn = event.target.closest('[data-hist-view]');
      if (viewBtn) { viewVersion(viewBtn.dataset.histView); return; }
      const restoreBtn = event.target.closest('[data-hist-restore]');
      if (restoreBtn) { restoreVersion(restoreBtn.dataset.histRestore); return; }
      // 点遮罩（不是弹窗本体）关闭
      if (event.target === histModal) closeHistory();
      return;
    }
    if (event.target.closest('[data-role="newService"]')) {
      openForm(null);
      return;
    }
    const edit = event.target.closest('[data-act="edit"]');
    if (edit) {
      openForm(edit.dataset.id);
      return;
    }
    const del = event.target.closest('[data-act="delete"]');
    if (del) {
      const service = byId.get(del.dataset.id);
      const label = service ? service.name : del.dataset.id;
      if (await confirmBox(`删除服务「${label}」（data/services/${del.dataset.id}.json）？文件会被直接删掉。`, { danger: true, title: '删除服务', confirmText: '删除' })) {
        removeService(del.dataset.id, false);
      }
      return;
    }
    if (event.target.closest('[data-role="closeForm"]')) {
      closeForm();
      return;
    }
    if (event.target.closest('[data-role="addLog"]')) {
      addLogRow({ mode: 'own' });
      return;
    }
    if (event.target.closest('[data-role="addLogRef"]')) {
      addLogRow({ mode: 'ref' });
      return;
    }
    if (event.target.closest('[data-role="inferBtn"]')) {
      const input = $('[data-role="inferDir"]', form);
      const out = $('[data-role="inferResult"]', form);
      const button = $('[data-role="inferBtn"]', form);
      const dir = input ? input.value.trim() : '';
      if (!dir) {
        if (out) { out.hidden = false; out.textContent = '先填工程目录（必须是本机已有工程）'; }
        return;
      }
      if (button) button.disabled = true;
      if (out) { out.hidden = false; out.textContent = '探测中…'; }
      fetch(`/api/services/infer?dir=${encodeURIComponent(dir)}`, { headers: { accept: 'application/json' } })
        .then(async (response) => {
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || !payload.ok) throw new Error(payload.error || `HTTP ${response.status}`);
          return payload;
        })
        .then((payload) => {
          const filled = applyInference(payload);
          if (out) {
            out.textContent = filled.length
              ? `已填入：${filled.join('、')}。请逐项核对；依赖与模型仍需人工填写。`
              : '探测完成，没有找到可自动填入的候选。';
          }
        })
        .catch((error) => {
          if (out) out.textContent = `探测失败：${error.message}`;
        })
        .finally(() => {
          if (button) button.disabled = false;
        });
      return;
    }
    // ---- 依赖挑选：展开候选树、点一项加进去、点 × 摘掉 ----
    const depPicker = event.target.closest('[data-role="depPicker"]');
    if (depPicker) {
      const name = depPicker.dataset.name;
      if (event.target.closest('[data-role="depAdd"]')) {
        toggleDepPop(name);
        return;
      }
      if (event.target.closest('[data-role="depPopClose"]')) {
        closeDepPop(name);
        const addBtn = $('[data-role="depAdd"]', depPicker);
        if (addBtn) addBtn.focus();
        return;
      }
      const depItem = event.target.closest('[data-role="depItem"]');
      if (depItem) {
        addDep(name, depItem.dataset.id);
        return;
      }
      const depRemove = event.target.closest('[data-dep-remove]');
      if (depRemove) {
        removeDep(name, depRemove.dataset.depRemove);
        return;
      }
    }
    // 点遮罩（不是表单本体）关闭
    if (event.target === modal) closeForm();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      // 一次 Esc 只退一层：先收依赖面板，再关弹窗
      const openDep = ['dependsOn', 'requires'].find((name) => {
        const picker = pickerOf(name);
        return picker && !picker.pop.hidden;
      });
      if (openDep) {
        closeDepPop(openDep);
        return;
      }
      if (keyModal && !keyModal.hidden) {
        closeKeys();
        return;
      }
      if (histModal && !histModal.hidden) {
        closeHistory();
        return;
      }
      if (modal && !modal.hidden) {
        closeForm();
        return;
      }
    }
    // 列表上按 / 直接搜，跟依赖清单页一致；在输入框里打 / 不该抢焦点
    if (event.key === '/' && !isTyping(document.activeElement)) {
      event.preventDefault();
      if (search) search.focus();
    }
  });

  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit();
    });
  }
  const portMode = field('portMode');
  if (portMode) portMode.addEventListener('change', syncPortFields);
  const stopMode = field('stopMode');
  if (stopMode) stopMode.addEventListener('change', syncStopFields);
  // 先定类型，后续信息跟着变：换类型时探活下拉当场重建成这个类型允许的那几项
  const kindSelect = field('kind');
  if (kindSelect) kindSelect.addEventListener('change', () => syncKind(kindSelect.value));
  const probeSelect = field('probeType');
  if (probeSelect) probeSelect.addEventListener('change', syncProbeFields);
  // 路径一改就刷新预览，用户看到的就是最终落盘并显示在列表里的那一条
  const healthPathField = field('healthPath');
  if (healthPathField) healthPathField.addEventListener('input', syncProbeFields);
  // id 边输边校验：格式 + 是否已被占用（唯一性）
  const idField = field('id');
  if (idField) idField.addEventListener('input', syncIdState);

  applyFilter();
})();
