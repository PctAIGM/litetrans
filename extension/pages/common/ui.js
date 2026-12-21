/**
 * 扩展页面共用的小工具：DOM 构建、表单控件、提示条。
 */

/**
 * 构建元素。props 里的 `class`/`text`/`style`/`on*`/`dataset`/`value`/`checked`/`disabled` 有特殊处理，
 * 其余字符串属性用 setAttribute。
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag
 * @param {Record<string, any>} [props]
 * @param {any[]} children
 * @returns {HTMLElementTagNameMap[T]}
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (FORM_PROPS.has(key)) el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  append(el, children);
  return el;
}

/** 这些要用属性赋值，否则 textarea / checkbox 拿不到值。 */
const FORM_PROPS = new Set(['value', 'checked', 'disabled', 'selected', 'readOnly']);

/** 防抖。@param {Function} fn @param {number} ms */
export function debounce(fn, ms = 300) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.flush = (...args) => {
    clearTimeout(timer);
    fn(...args);
  };
  return wrapped;
}

/** @param {Element} el @param {any[]} children */
export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** 标签 + 控件 + 说明。 */
export function field(label, control, hint) {
  return h('div', { class: 'field' }, h('label', {}, label), control, hint ? h('div', { class: 'faint' }, hint) : null);
}

/** 开关按钮。@param {boolean} checked @param {(next: boolean) => void} onChange */
export function switchButton(checked, onChange) {
  const el = h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-checked': String(Boolean(checked)) });
  el.addEventListener('click', () => {
    const next = el.getAttribute('aria-checked') !== 'true';
    el.setAttribute('aria-checked', String(next));
    onChange(next);
  });
  return el;
}

/**
 * 分段选择。
 * @param {Array<{ value: string, label: string }>} options
 * @param {string} value
 * @param {(value: string) => void} onChange
 */
export function segmented(options, value, onChange) {
  const root = h('div', { class: 'segmented', role: 'group' });
  const paint = () => {
    for (const btn of root.children) (/** @type {HTMLElement} */ (btn)).setAttribute('aria-pressed', String(/** @type {HTMLElement} */ (btn).dataset.value === value));
  };
  for (const option of options) {
    root.appendChild(
      h('button', {
        type: 'button',
        dataset: { value: option.value },
        onclick: () => {
          value = option.value;
          paint();
          onChange(option.value);
        },
      }, option.label),
    );
  }
  paint();
  return root;
}

/**
 * 给已有的 <select> 填选项。当前值不在选项里时退回第一项。
 * @param {HTMLSelectElement} el
 * @param {Array<{ value: string, label: string, disabled?: boolean }>} options
 * @param {string} value
 * @param {(value: string) => void} [onChange]
 */
/** 每个 select 只保留一个 change 监听（重填选项时不叠加）。@type {WeakMap<HTMLSelectElement, () => void>} */
const selectHandlers = new WeakMap();

export function fillSelect(el, options, value, onChange) {
  el.replaceChildren(...options.map((o) => h('option', { value: o.value, disabled: o.disabled || undefined }, o.label)));
  el.value = options.some((o) => o.value === value) ? value : (options[0]?.value ?? '');
  if (onChange) {
    const previous = selectHandlers.get(el);
    if (previous) el.removeEventListener('change', previous);
    const handler = () => onChange(el.value);
    selectHandlers.set(el, handler);
    el.addEventListener('change', handler);
  }
  return el;
}

/**
 * 新建一个下拉选择。
 * @param {Array<{ value: string, label: string, disabled?: boolean }>} options
 * @param {string} value
 * @param {(value: string) => void} [onChange]
 */
export function select(options, value, onChange) {
  return fillSelect(h('select'), options, value, onChange);
}

let toastHost = null;

/** 顶部/底部浮出的提示。@param {string} message @param {'ok' | 'err' | ''} [type] */
export function toast(message, type = '') {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h('div', { class: 'toast-host' });
    document.body.appendChild(toastHost);
  }
  const el = h('div', { class: type ? `toast ${type}` : 'toast' }, message);
  toastHost.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .3s';
    setTimeout(() => el.remove(), 320);
  }, type === 'err' ? 5200 : 2400);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(String(text ?? ''));
    return true;
  } catch {
    // 页面没有焦点时剪贴板 API 会失败，退回到老办法
    const area = h('textarea', { style: { position: 'fixed', opacity: '0' } });
    area.value = String(text ?? '');
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

/** 想让设置页打开后滚到哪一段的记号（openOptionsPage 不能带地址参数，只能借 storage 传） */
const OPTIONS_SECTION_KEY = 'options:section';

/**
 * 打开设置页，可选滚到某一段（段落的 id 见设置页的菜单）。
 * @param {string} [section]
 */
export async function openOptions(section = '') {
  if (section) await chrome.storage.local.set({ [OPTIONS_SECTION_KEY]: section });
  await chrome.runtime.openOptionsPage();
}

/** 设置页启动时取出要滚到的段落（取过就清掉）。 */
export async function takeOptionsSection() {
  const data = await chrome.storage.local.get(OPTIONS_SECTION_KEY);
  if (data[OPTIONS_SECTION_KEY]) await chrome.storage.local.remove(OPTIONS_SECTION_KEY);
  return String(data[OPTIONS_SECTION_KEY] || '');
}
