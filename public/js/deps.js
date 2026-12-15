(function () {
  'use strict';

  /* 依赖清单页的纯前端筛选：视角切换（按依赖 / 按服务）+ 搜索 + 生态 chips + 只看共享库。
     数据是服务端直出的，这里不请求接口，只做行的显隐与计数。 */

  const search = document.getElementById('depSearch');
  const chips = document.querySelector('[data-role="ecoFilter"]');
  const viewSwitch = document.querySelector('[data-role="viewSwitch"]');
  const sharedWrap = document.getElementById('sharedWrap');
  const onlyShared = document.getElementById('onlyShared');
  const counter = document.querySelector('[data-role="count"]');
  if (!search || !chips) return;

  const groups = Array.from(document.querySelectorAll('[data-role="group"]'));
  // 「按服务」表只跟搜索词与生态走：视角切换由 data-view 控制，不参与行内筛选
  const svcGroup = document.querySelector('[data-role="svcgroup"]');
  const svcRows = svcGroup ? Array.from(svcGroup.querySelectorAll('tbody tr')) : [];
  let view = 'libs';
  let eco = 'all';

  const PLACEHOLDER = {
    libs: '搜索库名或服务…',
    svcs: '搜索服务名或依赖…',
  };

  function rowsOf(group) {
    return Array.from(group.querySelectorAll('tbody tr'));
  }

  function apply() {
    const keyword = search.value.trim().toLowerCase();
    let libVisible = 0;

    // ---- 按依赖：按生态分组的「库 → 服务」表 ----
    for (const group of groups) {
      const groupEco = group.dataset.eco || '';
      const ecoOk = eco === 'all' || !groupEco || groupEco === eco;
      let groupVisible = 0;

      for (const row of rowsOf(group)) {
        const name = row.dataset.lib || '';
        const services = row.dataset.svc || '';
        const count = Number(row.dataset.count || '0');
        const hitKeyword = !keyword || name.includes(keyword) || services.includes(keyword);
        const hitShared = !onlyShared || !onlyShared.checked || count > 1;
        const show = ecoOk && hitKeyword && hitShared;
        row.hidden = !show;
        if (show) groupVisible += 1;
      }

      // 表里一行都不剩就整组收起；未登记/问题清单（没有表格）按生态过滤走。
      // 视角不在「按依赖」时整个生态组隐藏。
      const hasTable = Boolean(group.querySelector('tbody'));
      group.hidden = (hasTable ? groupVisible === 0 : !ecoOk) || (hasTable && view !== 'libs');
      if (hasTable) libVisible += groupVisible;
    }

    // ---- 按服务：搜索跟视角走（搜服务名/依赖），生态 chips 同样生效 ----
    let svcVisible = 0;
    if (svcGroup) {
      for (const row of svcRows) {
        const ecoOkSvc = eco === 'all' || (row.dataset.eco || '').split(/\s+/).includes(eco);
        const hit = ecoOkSvc
          && (!keyword
            || (row.dataset.svc || '').includes(keyword)
            || (row.dataset.lib || '').includes(keyword));
        row.hidden = !hit;
        if (hit) svcVisible += 1;
      }
      svcGroup.hidden = view !== 'svcs' || svcVisible === 0;
    }

    if (counter) {
      // 按依赖视图一行 = 一个（库, 版本）记录，不再合并版本，所以计"条"
      counter.textContent = view === 'svcs'
        ? `显示 ${svcVisible} 个服务`
        : `显示 ${libVisible} 条`;
    }
  }

  function setView(next) {
    view = next;
    // 视角切换现在是 ui-segmented：选中项由 value 属性驱动（内部自管 active）
    if (viewSwitch) viewSwitch.setAttribute('value', view);
    // 「只看共享库」是库视角的筛选，服务视角没有"共享"概念
    if (sharedWrap) sharedWrap.hidden = view !== 'libs';
    search.placeholder = PLACEHOLDER[view] || PLACEHOLDER.libs;
    apply();
  }

  search.addEventListener('input', apply);
  search.addEventListener('search', apply);

  chips.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    eco = chip.dataset.eco || 'all';
    for (const item of chips.querySelectorAll('.chip')) item.classList.toggle('is-active', item === chip);
    apply();
  });

  if (onlyShared) onlyShared.addEventListener('change', apply);
  // label 里只剩文字时，ui-switch 无原生 label 关联：点空白/文字也翻转开关
  if (sharedWrap && onlyShared) {
    sharedWrap.addEventListener('click', (event) => {
      if (event.target.closest('ui-switch')) return;   // 落在开关上时交给开关自己处理
      if (typeof onlyShared.toggle === 'function') onlyShared.toggle();   // UIKit 未就绪时不报错
    });
  }

  // ui-segmented 需等组件升级后才能接 options（经典脚本比 module 桥接早执行）
  function wireSegmented() {
    if (!viewSwitch || !viewSwitch.options) return;   // 未升级成 ui-segmented 则跳过
    viewSwitch.options = [
      { label: '按依赖', value: 'libs' },
      { label: '按服务', value: 'svcs' },
    ];
    viewSwitch.setAttribute('value', view);
    viewSwitch.addEventListener('ui-change', (event) => setView((event.detail || {}).value));
  }
  if (window.UIKIT) wireSegmented();
  else document.addEventListener('uikit-ready', wireSegmented);

  // ---------------------------------------------------------------- 列头排序
  // 点击列头三态切换：升 → 降 → 恢复默认顺序。数字列（data-type="num"）按数值大小排，
  // 不是字典序（"2" > "10" 的坑）；文本列按字典序。
  // 排序键优先取行上的 data-<key>（模板里已备好机器可读的值），没有就取该列单元格文本。
  // 排序只重排 DOM，不动 hidden —— 与上面的筛选完全正交，先筛后排 / 先排后筛都成立。
  const DIRECTIONS = ['', 'asc', 'desc'];
  for (const table of document.querySelectorAll('.dep-table')) {
    const tbody = table.querySelector('tbody');
    if (!tbody) continue;
    const initialRows = Array.from(tbody.rows);
    const sortable = Array.from(table.querySelectorAll('th[data-sort]'));
    for (const th of sortable) {
      th.addEventListener('click', () => {
        const next = DIRECTIONS[(DIRECTIONS.indexOf(th.dataset.dir || '') + 1) % DIRECTIONS.length];
        // 单列排序：换列时清掉别的列的指示
        for (const other of sortable) {
          if (other === th) continue;
          other.dataset.dir = '';
          other.classList.remove('is-asc', 'is-desc');
        }
        th.dataset.dir = next;
        th.classList.toggle('is-asc', next === 'asc');
        th.classList.toggle('is-desc', next === 'desc');

        if (!next) {
          // 第三次点击：恢复页面加载时的默认顺序（服务端排好的）
          for (const row of initialRows) tbody.append(row);
          return;
        }

        const type = th.dataset.type || 'text';
        const cellIndex = th.cellIndex;
        const valueOf = (row) => {
          const raw = row.dataset[th.dataset.sort] !== undefined
            ? row.dataset[th.dataset.sort]
            : (row.cells[cellIndex] ? row.cells[cellIndex].textContent : '');
          const text = String(raw).trim().toLowerCase();
          if (type !== 'num') return text;
          const n = Number.parseFloat(text.replace(/[^0-9.-]/g, ''));
          return Number.isFinite(n) ? n : null;
        };
        const rows = Array.from(tbody.rows).sort((a, b) => {
          const va = valueOf(a);
          const vb = valueOf(b);
          // 无值（空 / 解析不出数字）无论升降都排最后，不冒充最小值
          if (va === null && vb === null) return 0;
          if (va === null) return 1;
          if (vb === null) return -1;
          const cmp = va < vb ? -1 : va > vb ? 1 : 0;
          return next === 'asc' ? cmp : -cmp;
        });
        for (const row of rows) tbody.append(row);
      });
    }
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== search) {
      event.preventDefault();
      search.focus();
    }
    if (event.key === 'Escape' && document.activeElement === search) {
      search.value = '';
      apply();
      search.blur();
    }
  });

  setView('libs');
})();
