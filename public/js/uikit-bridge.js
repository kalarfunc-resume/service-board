/* ===== uikit-bridge —— UIKit 组件库接入桥 + 项目侧补丁层 =====
 *
 * 唯一以 ES module 加载的前端脚本。除了注册组件，这里还承担四处在**本项目侧**完成的
 * UIKit 修补（[PATCH 1..4]，对应本地 docs-local/uikit-componentization.md §9.2，不入库）：
 *   这些都属于组件库的对外契约，本应在库内改；放在这里是为了避免为了改一行
 *   在 ServiceBoard 与 UIKit 两个工程之间来回切换。代价：UIKit 升级后要复查本文件。
 *
 * 按需注册，不 import '/uikit/index.js'：
 *   全量入口会一次性注册 192 个自定义元素（每个组件一个模块 = 一次 HTTP 请求，
 *   且每个组件都会往 <head> 追加一份 CSS），而看板一屏只用到七种。
 *   新增组件用法时在这里补一行 import；漏了的表现是元素停在未升级状态
 *   （页面退回 uikit-fallback 外观、不报错），很容易发现。
 *
 * 宿主契约（改造的硬约束，新增用法请遵守）：
 *   · ui-* 宿主只当布局容器，**不要给宿主加视觉类**（.btn / .pinbar …），
 *     外观一律走组件属性（ui-variant / ui-size）或 --ui-* 变量。宿主与内层各画一层
 *     边框，就是 2026-11-24 那批"框里套框"的来源；
 *   · UIKit 是 Light DOM：类选择器 / data-* / closest / 事件委托照常工作；
 *   · ui-switch 不发原生 change，桥接层补发冒泡 change，既有 document 级委托零改动；
 *   · 未升级（UIKit 未启动）时页面退回 uikit-fallback.css，经典脚本用 window.UIKIT.*
 *     均有本地兜底，不报错。
 */
import '/uikit/ui/button/ui-button.js';
import '/uikit/ui/tag/ui-tag.js';
import '/uikit/ui/alert/ui-alert.js';
import '/uikit/ui/switch/ui-switch.js';
import '/uikit/ui/segmented/ui-segmented.js';
import '/uikit/ui/status-dot/ui-status-dot.js';
import { UIModal } from '/uikit/ui/modal/ui-modal.js';
import { confirmDialog } from '/uikit/ui/modal/confirm.js';
import { toast } from '/uikit/ui/toast/ui-toast.js';
import { installIcons, upgradeIcons } from '/uikit/ui/icon/icon.js';

const scope = window;

// index.js 会顺带调 installIcons()，按需引入必须自己补：<svg ui-name> 靠注册表填充
installIcons();

/* ---------------------------------------------------------------- [PATCH 1]
 * 属性别名豁免：open / hidden 落回原生属性。
 * UIKit 的别名层会把 observedAttributes 里的裸名统一改写成 ui- 前缀，于是
 * setAttribute('open') 变成 ui-open —— 外部按 CSS 直觉写 [open] 永远选不中，
 * 排查时也看不出"是谁把属性名改了"。这两个是 HTML 原生同名属性，豁免更可预期。
 * 别名层是运行时方法（每次 get/set 都走），晚改照样生效，只需迁移已写进去的属性。
 */
const UIElementProto = Object.getPrototypeOf(UIModal.prototype);
const baseAliasOf = UIElementProto._uiAliasOf;
const NATIVE_PASSTHROUGH = new Set(['open', 'hidden']);
if (typeof baseAliasOf === 'function') {
  UIElementProto._uiAliasOf = function uiAliasOf(name) {
    if (NATIVE_PASSTHROUGH.has(name)) return null;
    return baseAliasOf.call(this, name);
  };
}
// 迁移：已经写成 ui-open / ui-hidden 的改回原生（正常首屏不会有，防的是旧页面残留）
for (const el of document.querySelectorAll('ui-modal')) {
  for (const [legacy, native] of [['ui-open', 'open'], ['ui-hidden', 'hidden']]) {
    if (!Element.prototype.hasAttribute.call(el, legacy)) continue;
    Element.prototype.removeAttribute.call(el, legacy);
    if (!Element.prototype.hasAttribute.call(el, native)) {
      Element.prototype.setAttribute.call(el, native, '');
    }
  }
}

/* ---------------------------------------------------------------- [PATCH 2]
 * 组件 CSS 排序：让业务样式能够覆盖组件样式。
 * UIKit 用 appendChild 把 ui-*.css 挂到 <head> 末尾，组件样式永远压过业务样式，
 * 想覆盖只能 !important（上一轮的宿主复位就是这么被逼出来的）。这里把组件 <link>
 * 挪到业务样式（/css/*.css）之前，恢复"后写即覆盖"的常规层叠语义。
 * 组件之间互不依赖顺序（都是类作用域），所以统一插在业务样式前即可。
 */
const businessStyleAnchor = () => document.querySelector('link[rel="stylesheet"][href*="/css/"]');
function placeComponentStyle(link) {
  const anchor = businessStyleAnchor();
  if (!anchor || !anchor.parentNode || anchor === link) return; // 没有业务样式就保持 UIKit 默认位置
  // 判断"已经在锚点之前"，不能判断"紧邻锚点"：多份组件 CSS 会互相把对方挤开，
  // 每次 insertBefore 又触发 MutationObserver，来回倒腾直到首屏卡死（2026-11-24 实测）。
  // DOCUMENT_POSITION_FOLLOWING 表示 anchor 排在 link 后面，即 link 已在业务样式之前。
  if (link.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING) return;
  anchor.parentNode.insertBefore(link, anchor);
}
const styleWatcher = new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      // 组件 CSS 用 data-ui-global-style，图标 CSS 走另一条注入路径（data-ui-icon-style）
      if (node.nodeType === 1 && node.tagName === 'LINK'
          && (node.hasAttribute('data-ui-global-style') || node.hasAttribute('data-ui-icon-style'))) {
        placeComponentStyle(node);
      }
    }
  }
});
styleWatcher.observe(document.head, { childList: true });
document.querySelectorAll('link[data-ui-global-style], link[data-ui-icon-style]').forEach(placeComponentStyle);

/* ---------------------------------------------------------------- [PATCH 3]
 * 命令式 API 双形态：UIKit 的 toast 是对象（toast.success()），confirmDialog 是函数。
 * 同属命令式 API 却形态不同，接入方写 UIKIT.toast('x') 会直接报 is not a function。
 * 这里让 toast 既能当函数调用（默认 info），又保留 .success / .error / .warning / .show。
 */
const toastFn = (message, options) => toast.show(message, options);
Object.assign(toastFn, toast);

scope.UIKIT = {
  UIModal,
  confirmDialog,
  toast: toastFn,
  installIcons,
  upgradeIcons,
  version: '',
};

/* ---------------------------------------------------------------- [PATCH 4]
 * 版本可见：UIKit 没有对外版本号，出问题时无法回答"这页是哪个版本渲染的"。
 * 版本真源仍是 UIKit/package.json（看板只读转发 name/version 两个字段）。
 */
fetch('/uikit/package.json', { cache: 'no-store' })
  .then((res) => (res.ok ? res.json() : null))
  .then((pkg) => {
    if (!pkg || !pkg.version) return;
    scope.UIKIT.version = `${pkg.name}@${pkg.version}`;
    document.documentElement.dataset.uikitVersion = scope.UIKIT.version;
  })
  .catch(() => { /* 版本只用于排查，取不到就算了 */ });

// 原生 change 委托兼容：ui-switch 的翻转统一补发一个冒泡的 change
document.addEventListener('ui-change', (event) => {
  const el = event.target;
  if (el && el.tagName === 'UI-SWITCH') {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
});

// ui-modal 显隐兼容：看板既有代码（control.js / package.js / registry.js）一律用
// el.hidden = true/false 控制弹窗，而 UIKit ui-modal 靠 open 属性驱动 sync()。
// 这里把 hidden 读写代理到 open 上，旧代码零改动即可驱动 UIKit 弹窗。
// 只在 UIModal 自己没定义 hidden 时才补——将来库若自带该属性，这段自动让位，不会打架。
if (UIModal && !Object.getOwnPropertyDescriptor(UIModal.prototype, 'hidden')) {
  Object.defineProperty(UIModal.prototype, 'hidden', {
    configurable: true,
    get() { return !this.hasAttribute('open'); },
    set(value) {
      if (value) {
        this.removeAttribute('open');
        this.setAttribute('hidden', '');
      } else {
        this.removeAttribute('hidden');
        this.setAttribute('open', '');
      }
    },
  });
}

// 顶部视图切换（分层图 / 依赖树）换成 ui-segmented：选项是静态文案，在这里登记
scope.UIKIT_VIEW_OPTIONS = [
  { label: '分层图', value: 'arch' },
  { label: '依赖树', value: 'tree' },
];

// 就绪信号：经典脚本（同步执行）里需要立刻用到 UIKit API 的都在此之后补发
document.dispatchEvent(new CustomEvent('uikit-ready'));
