/* ===== package —— 「打包为应用」弹窗：预览依赖闭包 → 生成安装包 → 下载 =====
 * 说明：所有模块共用一个全局作用域，函数声明跨文件可直接调用。
 *
 * 这一页只做交互；判定（哪些服务能打包、端口怎么迁移、卡片怎么改写）全在
 * src/packaging/plan.js，前端不复制任何一条规则。
 */
'use strict';

let pkgState = null;
let pkgPreviewTimer = null;
let pkgPollTimer = null;

function fmtPkgSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

function pkgPortText(service) {
  const ports = (service.ports || []).map((port) => `${port.key}=${port.preferred || '自动'}`);
  if (ports.length) return ports.join('、');
  if ((service.fixedPorts || []).length) return `固定 ${service.fixedPorts[0].value}`;
  return '无端口';
}

function pkgRuntimeText(runtime) {
  return {
    node: 'Node',
    python: 'Python',
    go: 'Go',
    script: '自定义脚本',
  }[runtime] || runtime;
}

function closePackage() {
  const modal = $('#packageModal');
  if (!modal || modal.hidden) return;
  clearTimeout(pkgPreviewTimer);
  clearInterval(pkgPollTimer);
  pkgPreviewTimer = null;
  pkgPollTimer = null;
  pkgState = null;
  modal.hidden = true;
}

/** 打开弹窗：默认关闭弱依赖、不带 .env、不打包 node_modules */
function openPackage(id) {
  if (window.__LITE__) {
    toast('阉割版面板不提供打包入口', 'err');
    return;
  }
  const service = state && state.services.find((item) => item.id === id);
  if (!service) return;
  pkgState = {
    id,
    name: service.name,
    appName: service.name,
    version: '1.0.0',
    boardPort: 0,
    includeWeak: false,
    bundleDeps: false,
    includeData: false,
    // 能力卡勾选：null = 还没动过，用服务端给的默认选择；动过之后按这里的值预览与打包
    selectedModels: null,
    modelsTouched: false,
    preview: null,
    loading: false,
    error: '',
    job: null,
    recent: [],
    packagesDir: '',
  };
  const modal = $('#packageModal');
  modal.hidden = false;
  renderPackage();
  loadPackagePreview();
  loadPackageList();
}

/** 已生成的安装包：关掉弹窗后仍然要能找到上一次的产物 */
async function loadPackageList() {
  try {
    const response = await fetch('/api/packages', { headers: { accept: 'application/json' } });
    const data = await response.json();
    if (!data.ok || !pkgState) return;
    pkgState.recent = data.packages || [];
    pkgState.packagesDir = data.dir || '';
    renderPackage();
  } catch {
    /* 列表失败不影响打包本身 */
  }
}

function packageRecentHtml() {
  const items = pkgState.recent || [];
  if (!items.length) return '';
  return `
    <section class="pkg-block pkg-block--muted">
      <h4>最近生成的安装包（${items.length}）</h4>
      <ul class="pkg-recent">
        ${items.slice(0, 6).map((item) => `
          <li>
            <span class="pkg-recent-name">${esc(item.name)}</span>
            <span class="pkg-recent-size">${fmtPkgSize(item.size)}</span>
            <a class="pkg-recent-link" href="${esc(item.downloadUrl)}" download>下载</a>
            <ui-button variant="ghost" size="sm" data-pkg-delete="${esc(item.name)}" title="删除这个安装包">删除</ui-button>
          </li>`).join('')}
      </ul>
      ${pkgState.packagesDir ? `<p class="pkg-hint">产物目录：<code>${esc(pkgState.packagesDir)}</code></p>` : ''}
    </section>`;
}

function packageBodyEl() {
  return $('[data-role="packageBody"]');
}

async function loadPackagePreview() {
  if (!pkgState) return;
  pkgState.loading = true;
  pkgState.error = '';
  renderPackage();
  const query = new URLSearchParams({
    id: pkgState.id,
    includeWeak: pkgState.includeWeak ? '1' : '0',
    bundleDeps: pkgState.bundleDeps ? '1' : '0',
    includeData: pkgState.includeData ? '1' : '0',
    appName: pkgState.appName || '',
    version: pkgState.version || '',
  });
  if (pkgState.selectedModels) query.set('models', JSON.stringify(pkgState.selectedModels));
  try {
    const response = await fetch(`/api/packages/preview?${query}`, {
      headers: { accept: 'application/json' },
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || `预览失败（HTTP ${response.status}）`);
    pkgState.preview = data;
    // 首次预览把服务端的默认选择（required + recommended）接过来，作为后续勾选的基线
    if (!pkgState.selectedModels) pkgState.selectedModels = data.selectedModels || {};
  } catch (error) {
    pkgState.error = error.message;
  } finally {
    pkgState.loading = false;
    renderPackage();
  }
}

function schedulePackagePreview() {
  clearTimeout(pkgPreviewTimer);
  pkgPreviewTimer = setTimeout(() => {
    pkgPreviewTimer = null;
    loadPackagePreview();
  }, 260);
}

function packageServiceRows(preview) {
  return (preview.services || []).map((service) => `
    <tr>
      <td><b>${esc(service.name)}</b><small>${esc(service.id)}</small></td>
      <td>${esc(pkgRuntimeText(service.runtime))}${service.bundledNodeModules ? '<small>含 node_modules</small>' : ''}</td>
      <td>${esc(pkgPortText(service))}</td>
      <td class="pkg-num">${fmtPkgSize(service.estimate && service.estimate.bytes)}</td>
    </tr>`).join('');
}

/**
 * 能力卡声明：只列服务卡 models 里声明过的模型。
 * required 勾死不可取消；optional 按 recommended 预勾。勾选直接决定随包哪些引擎与权重。
 */
function packageModelOptionsHtml(preview) {
  const options = preview.modelOptions || {};
  const entries = Object.entries(options).filter(([, group]) => (
    (group.required || []).length || (group.optional || []).length
  ));
  if (!entries.length) return '';
  const selected = pkgState.selectedModels || preview.selectedModels || {};
  const groups = entries.map(([serviceId, group]) => {
    const svc = (preview.services || []).find((item) => item.id === serviceId);
    const name = (svc && svc.name) || serviceId;
    const chosen = new Set(selected[serviceId] || []);
    const rows = [];
    for (const item of group.required || []) {
      rows.push(`<label class="pkg-model is-locked">
        <input type="checkbox" checked disabled data-pkg-model="${esc(serviceId)}|${esc(item.id)}">
        <span>${esc(item.label || item.id)}</span><small>必需 · ${esc(item.id)}</small>
      </label>`);
    }
    for (const item of group.optional || []) {
      const on = chosen.has(item.id) || item.recommended;
      rows.push(`<label class="pkg-model">
        <input type="checkbox" ${on ? 'checked' : ''} data-pkg-model="${esc(serviceId)}|${esc(item.id)}">
        <span>${esc(item.label || item.id)}</span>
        <small>${esc(item.id)}${item.why ? ` · ${esc(item.why)}` : ''}</small>
      </label>`);
    }
    return `<div class="pkg-model-group">
      <h5>${esc(name)}<small>${esc(serviceId)}</small></h5>
      ${group.note ? `<p class="pkg-model-note">${esc(group.note)}</p>` : ''}
      <div class="pkg-model-list">${rows.join('')}</div>
    </div>`;
  }).join('');
  return `<section class="pkg-block pkg-block--models">
    <h4>包内模型引擎 · 能力卡声明</h4>
    <p class="pkg-hint">只列出服务卡声明过的模型；选中的模型会连同 worker 代码、运行时与权重一起进包，
      安装后由包内路由统一对外，<b>不迁移 ModelGateWay</b>。</p>
    ${groups}
  </section>`;
}

/** 引擎清单：按运行方式展示，WSL 引擎会额外说明安装包形态 */
function packageEnginesHtml(preview) {
  const engines = preview.engines || [];
  if (!engines.length) return '';
  return `<section class="pkg-block pkg-block--engines">
    <h4>随包引擎（${engines.length}）</h4>
    <ul>${engines.map((engine) => `<li>
      <b>${esc(engine.label)}</b>
      <small>${esc(engine.kindLabel)} · ${esc((engine.models || []).join('、'))}</small>
      → ${esc((engine.consumers || []).join('、'))}
      （端口 ${engine.port || '自动'}，约 ${fmtPkgSize(engine.sizeBytes)}）
    </li>`).join('')}</ul>
    ${preview.needsWsl
      ? '<p class="pkg-hint">包含 WSL 运行时：安装包会打成 .tar（zip 装不下 GB 级镜像），'
        + '安装时用 <code>wsl --import</code> 导入私有发行版，不碰目标机器已有的 Ubuntu。</p>'
      : '<p class="pkg-hint">Windows worker 的 venv 在安装时按 requirements.txt 重建，权重随包。</p>'}
  </section>`;
}

function packagePreviewHtml() {
  const preview = pkgState.preview;
  const excluded = preview.excluded || [];
  const warnings = preview.warnings || [];
  return `
    <div class="pkg-grid">
      <label class="pkg-field">应用名
        <ui-input type="text" maxlength="60" data-pkg-field="appName" value="${esc(pkgState.appName)}"></ui-input>
      </label>
      <label class="pkg-field">版本
        <ui-input type="text" maxlength="32" data-pkg-field="version" value="${esc(pkgState.version)}"></ui-input>
      </label>
      <label class="pkg-field">面板端口（目标机器）
        <ui-input type="number" min="1" max="65535" data-pkg-field="boardPort" value="${pkgState.boardPort || ''}" placeholder="0 = 安装时自动分配"></ui-input>
      </label>
    </div>
    <div class="pkg-options">
      <label class="pkg-check">
        <ui-switch data-pkg-option="includeWeak" ${pkgState.includeWeak ? 'checked' : ''}></ui-switch>
        <span>包含弱依赖（dependsOn）</span>
      </label>
      <span class="pkg-check pkg-check--note">安装包默认不含 .env（密钥请安装后手工补）</span>
      <label class="pkg-check">
        <ui-switch data-pkg-option="bundleDeps" ${pkgState.bundleDeps ? 'checked' : ''}></ui-switch>
        <span>打包 node_modules（离线）</span>
      </label>
      <label class="pkg-check">
        <ui-switch data-pkg-option="includeData" ${pkgState.includeData ? 'checked' : ''}></ui-switch>
        <span>随包携带业务数据（data/runtime：上传、数据库、APK）</span>
      </label>
    </div>

    <div class="pkg-stat">
      <span>迁移服务 <b>${(preview.services || []).length}</b> 个</span>
      <span>文件 <b>${preview.totalFiles}</b> 个</span>
      <span>估算体积 <b>${fmtPkgSize(preview.totalBytes)}</b></span>
      <span>默认安装到 <code>${esc(preview.defaultInstallDir || '')}</code></span>
    </div>

    <table class="pkg-table">
      <thead><tr><th>服务</th><th>运行形态</th><th>端口（原值）</th><th class="pkg-num">体积</th></tr></thead>
      <tbody>${packageServiceRows(preview)}</tbody>
    </table>

    ${packageModelOptionsHtml(preview)}
    ${packageEnginesHtml(preview)}

    ${(preview.replaced || []).length ? `
      <section class="pkg-block pkg-block--muted">
        <h4>不随包（由包内引擎替代）</h4>
        <ul>${preview.replaced.map((item) => `<li><b>${esc(item.name)}</b><small>${esc(item.id)}</small>：${esc(item.reason)}</li>`).join('')}</ul>
      </section>` : ''}

    ${excluded.length ? `
      <section class="pkg-block pkg-block--muted">
        <h4>未随包迁移的依赖（${excluded.length}）</h4>
        <ul>${excluded.map((item) => `<li><b>${esc(item.name)}</b><small>${esc(item.id)}</small>：${esc(item.reason)}${item.requiredBy && item.requiredBy.length ? `（被 ${esc(item.requiredBy.join('、'))} 依赖）` : ''}</li>`).join('')}</ul>
        <p class="pkg-hint">这些是环境类二进制，安装包不会带上；目标机器需要自行提供，否则相关服务可能启动失败。</p>
      </section>` : ''}

    ${warnings.length ? `
      <section class="pkg-block pkg-block--warn">
        <h4>注意事项（${warnings.length}）</h4>
        <ul>${warnings.map((text) => `<li>${esc(text)}</li>`).join('')}</ul>
      </section>` : ''}

    ${packageRecentHtml()}

    <p class="pkg-hint">安装包会包含一份阉割版运维面板（只显示本包服务），安装后在桌面生成「${esc(pkgState.appName)} · 运维平台」入口。</p>
  `;
}

function packageJobHtml() {
  const job = pkgState.job;
  if (!job) return '';
  const done = job.status === 'done';
  const failed = job.status === 'failed';
  return `
    <div class="pkg-job">
      <div class="pkg-job-head">
        <b>${done ? '安装包已生成' : failed ? '打包失败' : '正在打包…'}</b>
        <span>${job.status === 'queued' ? '排队中' : `${job.progress || 0}%`}</span>
      </div>
      <div class="pkg-bar"><i style="width:${Math.max(0, Math.min(100, job.progress || 0))}%"></i></div>
      <p class="pkg-job-stage">${esc(job.stage || '')}</p>
      ${done ? `
        <p class="pkg-job-file">${esc(job.fileName)} · ${fmtPkgSize(job.size)}</p>
        <p class="pkg-hint">下载后拷到目标 Windows 机器，解压并运行 install.ps1；安装时会自动避开被占用端口。</p>
      ` : ''}
      ${failed ? `<p class="pkg-error">${esc(job.error || job.message || '未知错误')}</p>` : ''}
    </div>`;
}

function renderPackage() {
  const body = packageBodyEl();
  if (!body || !pkgState) return;
  const preview = pkgState.preview;
  const busy = Boolean(pkgState.job && (pkgState.job.status === 'queued' || pkgState.job.status === 'running'));
  const done = Boolean(pkgState.job && pkgState.job.status === 'done');
  const failed = Boolean(pkgState.job && pkgState.job.status === 'failed');

  body.innerHTML = `
    <header class="pkg-head">
      <div>
        <h3>打包为应用 · ${esc(pkgState.name)}</h3>
        <p>把这张卡与它的依赖打成一个可迁移安装包；目标机器一键安装、一键运行，并在桌面生成只显示这些服务的运维入口。</p>
      </div>
      <ui-button variant="ghost" ui-size="sm" ui-height="26px" ui-radius="8px" data-package-close title="关闭">×</ui-button>
    </header>

    ${pkgState.job ? packageJobHtml() : ''}
    ${pkgState.error ? `<p class="pkg-error">${esc(pkgState.error)}</p>` : ''}

    ${!busy && !done ? (pkgState.loading && !preview
      ? '<p class="pkg-loading">正在计算依赖闭包与体积…</p>'
      : (preview ? packagePreviewHtml() : '')) : ''}

    <footer class="pkg-actions">
      <ui-button variant="secondary" data-package-close>${busy ? '关闭（后台继续）' : '取消'}</ui-button>
      ${done ? `<a class="btn" href="${esc(pkgState.job.downloadUrl)}" download>下载安装包</a>` : ''}
      ${!busy && !done ? `<ui-button variant="primary" data-pkg-start ${preview ? '' : 'disabled'}>${failed ? '重新生成' : '生成安装包'}</ui-button>` : ''}
    </footer>
  `;
  // ui-input 升级时不自动套用初始 value 属性，重渲染后把值补推进内部输入框，避免输入框变空
  for (const el of $$('ui-input[data-pkg-field]', body)) {
    const v = el.getAttribute('value');
    if (v !== null) el.value = v;
  }
}

function readPackageForm() {
  const body = packageBodyEl();
  if (!body || !pkgState) return;
  for (const input of $$('[data-pkg-field]', body)) {
    const field = input.dataset.pkgField;
    if (field === 'boardPort') pkgState.boardPort = Math.max(0, Number.parseInt(input.value, 10) || 0);
    else pkgState[field] = input.value.trim();
  }
}

async function startPack() {
  if (!pkgState) return;
  pkgState.error = '';
  readPackageForm();
  if (!pkgState.appName) {
    toast('应用名不能为空', 'err');
    return;
  }
  const body = packageBodyEl();
  const button = body && body.querySelector('[data-pkg-start]');
  if (button) button.disabled = true;
  try {
    const response = await fetch('/api/packages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: pkgState.id,
        includeWeak: pkgState.includeWeak,
        bundleDeps: pkgState.bundleDeps,
        includeData: pkgState.includeData,
        appName: pkgState.appName,
        version: pkgState.version,
        boardPort: pkgState.boardPort,
        models: pkgState.selectedModels || {},
      }),
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || `打包请求失败（HTTP ${response.status}）`);
    pkgState.job = data.job;
    renderPackage();
    pollPackJob(data.job.id);
  } catch (error) {
    pkgState.error = error.message;
    renderPackage();
  }
}

function pollPackJob(jobId) {
  clearInterval(pkgPollTimer);
  pkgPollTimer = setInterval(async () => {
    if (!pkgState) {
      clearInterval(pkgPollTimer);
      return;
    }
    try {
      const response = await fetch(`/api/packages/jobs/${encodeURIComponent(jobId)}`, {
        headers: { accept: 'application/json' },
      });
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || '任务不存在');
      pkgState.job = data.job;
      renderPackage();
      if (data.job.status === 'done' || data.job.status === 'failed') {
        clearInterval(pkgPollTimer);
        pkgPollTimer = null;
        if (data.job.status === 'done') toast('安装包已生成，可下载后拷到目标机器', 'ok');
      }
    } catch (error) {
      clearInterval(pkgPollTimer);
      pkgPollTimer = null;
      if (pkgState) {
        pkgState.error = error.message;
        renderPackage();
      }
    }
  }, 1200);
}

// ------------------------------------------------------------ 事件（委托到弹窗）
document.addEventListener('change', (event) => {
  const modal = $('#packageModal');
  if (!modal || modal.hidden || !pkgState) return;
  const modelPick = event.target.closest('[data-pkg-model]');
  if (modelPick) {
    const [serviceId, modelId] = String(modelPick.dataset.pkgModel || '').split('|');
    if (serviceId && modelId) {
      const next = { ...(pkgState.selectedModels || {}) };
      const list = new Set(next[serviceId] || []);
      if (modelPick.checked) list.add(modelId);
      else list.delete(modelId);
      next[serviceId] = [...list];
      pkgState.selectedModels = next;
      pkgState.modelsTouched = true;
      // 引擎闭包与体积都变了，必须让后端重算
      schedulePackagePreview();
    }
    return;
  }
  const option = event.target.closest('[data-pkg-option]');
  if (option) {
    pkgState[option.dataset.pkgOption] = option.checked;
    // 体积与闭包都变了，重新预览；弱依赖开关影响服务清单，必须再问一次后端
    schedulePackagePreview();
  }
});

document.addEventListener('input', (event) => {
  const modal = $('#packageModal');
  if (!modal || modal.hidden || !pkgState) return;
  if (event.target.closest('[data-pkg-field]')) readPackageForm();
});

document.addEventListener('click', async (event) => {
  const modal = $('#packageModal');
  if (!modal || modal.hidden) return;
  if (event.target.closest('[data-package-close]')) {
    closePackage();
    return;
  }
  const remove = event.target.closest('[data-pkg-delete]');
  if (remove) {
    const name = remove.dataset.pkgDelete;
    if (!(await confirmBox(`删除安装包 ${name}？`, { danger: true, title: '删除安装包' }))) return;
    fetch(`/api/packages/${encodeURIComponent(name)}`, { method: 'DELETE' })
      .then((response) => response.json())
      .then((data) => {
        if (!data.ok) toast(data.error || '删除失败', 'err');
        else toast('已删除安装包', 'ok');
        loadPackageList();
      })
      .catch((error) => toast(`删除失败：${error.message}`, 'err'));
    return;
  }
  if (event.target.closest('[data-pkg-start]')) {
    startPack();
  }
});
