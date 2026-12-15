/* ===== assets —— 研发资产页的纯前端交互 =====
 * 自我封闭的 IIFE：每页只渲染一张表（路由传 kind），这里做关键字筛选；
 * MCP 页额外把服务行做成可展开列表，点开看该服务注册的 MCP 与工具清单，
 * 并在展开区读写能力登记（ignore / additional）；顶部「发现并注册」触发项目侧扫描。
 * 三个类目已是二级菜单、各自独立路由，页面之间靠链接跳转，没有页内切换状态。
 */
(function () {
  'use strict';

  var input = document.querySelector('[data-filter]');
  // 展开详情行不参与筛选，否则服务被筛掉后详情还留着、看着像漏筛
  var rows = Array.prototype.slice.call(document.querySelectorAll('[data-rows] tr:not(.mcp-detail-row)'));

  if (input) {
    input.addEventListener('input', function () {
      var query = input.value.trim().toLowerCase();
      rows.forEach(function (row) {
        var text = row.getAttribute('data-search') || row.textContent.toLowerCase();
        var hidden = Boolean(query) && text.indexOf(query) < 0;
        row.hidden = hidden;
        // 服务被筛掉时收起它的展开行，避免下次取消筛选又冒出来
        if (hidden) setExpanded(row, false);
      });
    });
  }

  function detailOf(row) {
    var key = row.getAttribute('data-mcp-row');
    return key === null ? null : document.querySelector('[data-mcp-detail="' + key + '"]');
  }

  function setExpanded(row, open) {
    var detail = detailOf(row);
    if (detail) detail.hidden = !open;
    row.setAttribute('aria-expanded', open ? 'true' : 'false');
    // 箭头是 UIKit 的 <svg ui-name="chevron-right">，展开态由 assets.css 旋转 90°，
    // 不能再用 textContent 写字符（会把 SVG 整个替换掉）。
  }

  var mcpRows = Array.prototype.slice.call(document.querySelectorAll('[data-mcp-row]'));
  mcpRows.forEach(function (row) {
    row.addEventListener('click', function () {
      var open = row.getAttribute('aria-expanded') !== 'true';
      setExpanded(row, open);
      if (open) loadCapability(row);
    });
    row.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        var open = row.getAttribute('aria-expanded') !== 'true';
        setExpanded(row, open);
        if (open) loadCapability(row);
      }
    });
  });

  // ---------- 能力发现与登记（非侵入式） ----------
  function capEditorOf(row) {
    var id = row.getAttribute('data-cap-id');
    return id ? document.querySelector('[data-cap-editor="' + id + '"]') : null;
  }

  function loadCapability(row) {
    var id = row.getAttribute('data-cap-id');
    var editor = capEditorOf(row);
    if (!id || !editor) return;
    var state = editor.querySelector('[data-cap-state]');
    var body = editor.querySelector('[data-cap-body]');
    fetch('/api/assets/capabilities/' + encodeURIComponent(id), { headers: { accept: 'application/json' } })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
      .then(function (res) {
        if (!res.body.ok) {
          state.textContent = '未登记（点上方「发现并注册」）';
          return;
        }
        var rec = res.body;
        state.textContent = (rec.discoveredAt ? '发现于 ' + rec.discoveredAt.slice(0, 16).replace('T', ' ') : '已登记')
          + ((rec.ignore && rec.ignore.mcp) || (rec.additional && rec.additional.mcp) ? ' · 已覆盖' : '');
        editor.querySelector('[data-cap-ignore-mcp]').checked = Boolean(rec.ignore && rec.ignore.mcp);
        editor.querySelector('[data-cap-additional]').value = rec.additional && rec.additional.mcp
          ? JSON.stringify(rec.additional.mcp, null, 2) : '';
        body.hidden = false;
        editor.setAttribute('data-cap-loaded', '1');
      })
      .catch(function () { state.textContent = '读取失败'; });
  }

  document.querySelectorAll('[data-cap-save]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var editor = btn.closest('[data-cap-editor]');
      var id = editor.getAttribute('data-cap-editor');
      var msg = editor.querySelector('[data-cap-msg]');
      var text = editor.querySelector('[data-cap-additional]').value.trim();
      var additional = null;
      if (text) {
        try {
          additional = JSON.parse(text);
        } catch (error) {
          msg.textContent = '附加声明不是合法 JSON：' + error.message;
          return;
        }
      }
      var payload = {
        ignore: { mcp: editor.querySelector('[data-cap-ignore-mcp]').checked, skills: [] },
        additional: { mcp: additional, skills: [] },
      };
      btn.disabled = true;
      msg.textContent = '保存中…';
      fetch('/api/assets/capabilities/' + encodeURIComponent(id), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      }).then(function (r) { return r.json(); }).then(function (j) {
        btn.disabled = false;
        msg.textContent = j.ok ? '已保存' : ('失败：' + (j.error || '未知错误'));
      }).catch(function (error) {
        btn.disabled = false;
        msg.textContent = '失败：' + error.message;
      });
    });
  });

  var discoverBtn = document.querySelector('[data-caps-discover]');
  if (discoverBtn) {
    discoverBtn.addEventListener('click', function () {
      discoverBtn.disabled = true;
      discoverBtn.textContent = '发现中…';
      fetch('/api/assets/capabilities/discover', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      }).then(function (r) { return r.json(); }).then(function (j) {
        discoverBtn.disabled = false;
        discoverBtn.textContent = '发现并注册';
        if (j.ok) {
          var count = document.querySelector('[data-caps-count]');
          if (count) count.textContent = j.discovered.length + ' 个服务已登记';
          // 能力数据已变，刷新页面让表格与生效值同步
          window.location.reload();
        } else {
          alert('发现失败：' + (j.error || '未知错误'));
        }
      }).catch(function (error) {
        discoverBtn.disabled = false;
        discoverBtn.textContent = '发现并注册';
        alert('发现失败：' + error.message);
      });
    });
  }
})();
