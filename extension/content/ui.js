/**
 * 内容脚本里页面内 UI 的基础：Shadow DOM 隔离（closed 模式，页面脚本碰不到内部），
 * 样式用 constructed stylesheet 注入，不受页面样式和 CSP 影响。
 */

/** @type {WeakSet<ShadowRoot>} */
export const ourRoots = new WeakSet();
/** @type {WeakSet<Element>} */
export const ourHosts = new WeakSet();

const sheetCache = new Map();

function sheetFor(css) {
  let sheet = sheetCache.get(css);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    sheetCache.set(css, sheet);
  }
  return sheet;
}

/**
 * 创建一个带 Shadow DOM 的宿主元素。
 * @param {string} [tag]
 * @param {Partial<CSSStyleDeclaration>} [style]
 * @param {string} [css]
 */
export function createShadowHost(tag = 'div', style = {}, css = '') {
  const host = document.createElement(tag);
  Object.assign(host.style, style);
  host.setAttribute('data-lt', '');
  const shadow = host.attachShadow({ mode: 'closed' });
  ourRoots.add(shadow);
  ourHosts.add(host);
  if (css) shadow.adoptedStyleSheets = [sheetFor(css)];
  return { host, shadow };
}

/** X 等网站初始化时会移除 html 下的扩展节点。显示前重新挂载，保留原有事件和状态。 */
export function ensureMounted(host) {
  if (!host.isConnected) document.documentElement.appendChild(host);
}

/** 给 Shadow DOM 追加样式。 */
export function addStyles(shadow, css) {
  shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheetFor(css)];
}

/** 事件目标是否落在我们自己的界面里（包括 Shadow DOM 内部的元素）。 */
export function isOurUi(target) {
  if (!target || !(target instanceof Element)) return false;
  if (ourHosts.has(target)) return true;
  const root = target.getRootNode?.();
  if (root && ourRoots.has(/** @type {ShadowRoot} */ (root))) return true;
  return Boolean(target.closest?.('[data-lt]'));
}

/** 页面里是否已经插入了我们的某个元素（给外部判断用）。 */
export function isOurHost(el) {
  return el instanceof Element && ourHosts.has(el);
}

/** 取当前选区和它的位置。 */
export function readSelection({ preserveLines = false } = {}) {
  const field = document.activeElement;
  if (field instanceof HTMLInputElement && field.type === 'password') return null;
  if (preserveLines && (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) {
    const { selectionStart, selectionEnd } = field;
    if (selectionStart == null || selectionEnd == null) return null;
    const text = field.value.slice(selectionStart, selectionEnd).trim();
    return text ? { text, rect: field.getBoundingClientRect(), selection: null } : null;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const raw = selection.toString().trim();
  const text = preserveLines ? raw : raw.replace(/\s+/g, ' ');
  if (!text) return null;
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  return { text, rect, selection };
}

/** 把一个固定定位的盒子尽量放在锚点附近且不出视口。 */
export function placeNear(anchor, width, height, gap = 8) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = anchor.left;
  let top = anchor.bottom + gap;
  if (left + width > vw - 8) left = vw - width - 8;
  if (top + height > vh - 8) top = anchor.top - height - gap;
  if (top < 8) top = Math.max(8, Math.min(anchor.bottom + gap, vh - height - 8));
  left = Math.max(8, left);
  return { left, top };
}
