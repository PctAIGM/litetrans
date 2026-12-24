/**
 * 整页翻译的悬浮球：翻译中显示进度，完成后收成小按钮；点开可切换显示方式、引擎，或还原原文。
 */

import { aiModels, BUILTIN_ENGINE, ONLINE_ENGINE } from '../../shared/settings.js';
import { languageEnglishName } from '../../shared/languages.js';
import { h } from '../../pages/common/ui.js';
import { ensureMounted, createShadowHost } from '../ui.js';

const SIZE = 34;
const POSITION_KEY = 'ui:ball';

const BALL_CSS = `
:host { all: initial; }
.ball {
  position: fixed;
  width: ${SIZE}px;
  height: ${SIZE}px;
  border-radius: 50%;
  background: #4f6bf5;
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(20, 30, 60, 0.3);
  opacity: 0.55;
  transition: opacity 0.15s;
  user-select: none;
  touch-action: none;
}
.ball:hover, .ball.dragging { opacity: 1; }
.ball svg { width: 18px; height: 18px; display: block; pointer-events: none; }
.pill {
  position: fixed;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  background: #1f2430;
  color: #fff;
  font: 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  box-shadow: 0 4px 14px rgba(20, 30, 60, 0.3);
  cursor: default;
  user-select: none;
  touch-action: none;
  max-width: 90vw;
  white-space: nowrap;
}
.pill button {
  all: unset;
  cursor: pointer;
  padding: 2px 8px;
  border-radius: 999px;
  background: #4f6bf5;
  color: #fff;
  margin-left: 4px;
}
.spin {
  width: 12px;
  height: 12px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  border-radius: 50%;
  animation: lt-spin 0.8s linear infinite;
  flex: none;
}
@keyframes lt-spin { to { transform: rotate(360deg); } }
.menu {
  position: fixed;
  width: min(320px, 90vw);
  max-height: calc(100vh - 28px);
  overflow-y: auto;
  overflow-wrap: anywhere;
  background: #ffffff;
  color: #1d2230;
  border-radius: 12px;
  box-shadow: 0 10px 40px rgba(10, 20, 50, 0.28), 0 0 0 1px rgba(0, 0, 0, 0.06);
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  padding: 6px;
  user-select: none;
}
.menu .group + .group { border-top: 1px solid #e2e5ee; margin-top: 4px; padding-top: 4px; }
.menu .label { font-size: 11px; color: #9aa1b1; padding: 4px 10px 2px; }
.menu button {
  all: unset;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  border-radius: 8px;
  cursor: pointer;
  color: inherit;
}
.menu button:hover { background: #f0f2f8; }
.menu button[aria-checked="true"] { color: #4f6bf5; font-weight: 600; }
.menu button .check { width: 14px; text-align: center; }
@media (prefers-color-scheme: dark) {
  .menu { background: #232733; color: #e6e8ef; }
  .menu .group + .group { border-top-color: #3a4154; }
  .menu button:hover { background: #2f3546; }
}
`;

const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M4 5h8M8 3v2M11 5c-1 4-4 7-7 8.5M5.5 8.5c1.5 3 4 5 6.5 6"/>
  <path d="M13 21l4-9 4 9M14.2 18h5.6"/>
</svg>`;

/**
 * @param {{ getSettings: () => any, onAction: (action: 'mode' | 'engine' | 'restore' | 'settings', value: string) => void }} params
 */
export function createIndicator({ getSettings, onAction }) {
  const { host, shadow } = createShadowHost('div', { display: 'none' }, BALL_CSS);
  document.documentElement.appendChild(host);

  /** @type {HTMLElement | null} */
  let el = null;
  /** @type {{ left: number, top: number } | null} */
  let pos = null;
  /** @type {{ left: number, top: number } | null} */
  let savedPos = null;
  let drag = null;
  let suppressClick = false;
  /** @type {HTMLElement | null} */
  let menu = null;

  chrome.storage.local.get(POSITION_KEY).then((data) => {
    if (data[POSITION_KEY]) savedPos = /** @type {any} */ (data[POSITION_KEY]);
  });

  const defaultPos = () => ({ left: window.innerWidth - SIZE - 20, top: window.innerHeight - SIZE - 20 });

  function place(p) {
    const w = el?.offsetWidth || SIZE;
    const h = el?.offsetHeight || SIZE;
    pos = {
      left: Math.min(Math.max(8, p.left), window.innerWidth - w - 8),
      top: Math.min(Math.max(8, p.top), window.innerHeight - h - 8),
    };
    if (el) Object.assign(el.style, { left: `${pos.left}px`, top: `${pos.top}px` });
  }

  function mount(node) {
    if (el) el.removeEventListener('pointerdown', onPointerDown);
    el?.remove();
    el = node;
    el.addEventListener('pointerdown', onPointerDown);
    shadow.replaceChildren(el);
    ensureMounted(host);
    host.style.display = 'block';
    place(pos || savedPos || defaultPos());
  }

  function onPointerDown(event) {
    if (event.button !== 0 || !el) return;
    // 按在提示条里的按钮上时不抓指针：抓了的话 click 会发给提示条本身，按钮就收不到
    const button = /** @type {Element | null} */ (/** @type {Element} */ (event.target)?.closest?.('button'));
    if (button && button !== el) return;
    const box = el.getBoundingClientRect();
    drag = { x: event.clientX - box.left, y: event.clientY - box.top, moved: false, startX: event.clientX, startY: event.clientY };
    el.setPointerCapture?.(event.pointerId);
  }

  document.addEventListener('pointermove', (event) => {
    if (!drag || !el) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) return;
    drag.moved = true;
    suppressClick = true;
    el.classList.add('dragging');
    place({ left: event.clientX - drag.x, top: event.clientY - drag.y });
  });
  document.addEventListener('pointerup', () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    if (!moved) return;
    el?.classList.remove('dragging');
    if (pos) chrome.storage.local.set({ [POSITION_KEY]: pos }).catch(() => {});
    setTimeout(() => {
      suppressClick = false;
    }, 0);
  });

  // ---------- 各种形态 ----------

  function details(stats) {
    return stats ? '\nAI 请求 ' + stats.requests + ' 次（含重试 ' + stats.retries + ' 次），进行中 ' + stats.active +
      '\n原文 ' + stats.chars + ' 字符，缓存复用 ' + stats.cached + ' 段，失败保留原文 ' + stats.failed + ' 段' + (stats.fallback ? '\n无法对齐，转为逐条补译 ' + stats.fallback + ' 条' : '') + (stats.reason ? '\n' + stats.reason : '') : '';
  }

  function showProgress(done, total, stats) {
    const label = stats ? 'AI · ' + done + '/' + total + ' 段 · ' + stats.requests + ' 次请求'
      : total ? done + ' / ' + total : '准备中…';
    const title = '点击切换翻译引擎或还原原文' + details(stats);
    if (el?.querySelector('.spin')) {
      el.lastChild.textContent = label;
      el.title = title;
      return;
    }
    closeMenu();
    mount(h('button', {
      type: 'button', class: 'pill', title, 'aria-haspopup': 'menu',
      style: { cursor: 'pointer', border: 'none', minWidth: stats ? '185px' : '' },
      onclick: () => !suppressClick && openMenu(),
    }, h('span', { class: 'spin' }), label));
  }

  function showIdle(done, stats) {
    closeMenu();
    const ball = h('div', { class: 'ball', title: '轻译已处理 ' + done + ' 段。点击切换显示方式或还原原文' + details(stats) });
    ball.innerHTML = ICON;
    ball.addEventListener('click', () => !suppressClick && openMenu());
    mount(ball);
  }

  function showError(message, actions = []) {
    closeMenu();
    const pill = h('div', { class: 'pill', title: '轻译' }, h('span', {}, message));
    for (const action of actions) {
      pill.appendChild(
        h('button', {
          type: 'button',
          onclick: (event) => {
            event.stopPropagation();
            action.run();
          },
        }, action.label),
      );
    }
    mount(pill);
  }

  function hide() {
    closeMenu();
    host.style.display = 'none';
    el?.remove();
    el = null;
  }

  // ---------- 菜单 ----------

  function closeMenu() {
    if (!menu) return;
    menu.remove();
    menu = null;
    document.removeEventListener('mousedown', onOutside);
  }

  function option(label, checked, onClick) {
    return h(
      'button',
      {
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': String(Boolean(checked)),
        onclick: () => {
          closeMenu();
          onClick();
        },
      },
      h('span', { class: 'check' }, checked ? '✓' : ''),
      label,
    );
  }

  function openMenu() {
    closeMenu();
    const settings = getSettings();
    const target = languageEnglishName(settings.targetLanguage);
    menu = h(
      'div',
      { class: 'menu', role: 'menu' },
      h(
        'div',
        { class: 'group' },
        h('div', { class: 'label' }, '显示方式'),
        option('仅显示译文', settings.page.mode === 'replace', () => onAction('mode', 'replace')),
        option('原文在上', settings.page.mode === 'bilingual-below', () => onAction('mode', 'bilingual-below')),
        option(`译文在上（${target}）`, settings.page.mode === 'bilingual-above', () => onAction('mode', 'bilingual-above')),
      ),
      h(
        'div',
        { class: 'group' },
        h('div', { class: 'label' }, '翻译引擎'),
        option('必应在线翻译（免费）', settings.page.engine === ONLINE_ENGINE, () => onAction('engine', ONLINE_ENGINE)),
        option('Chrome 内置翻译', settings.page.engine === BUILTIN_ENGINE, () => onAction('engine', BUILTIN_ENGINE)),
        ...aiModels(settings).map((p) => option(`AI · ${p.name}（${p.model}）`, settings.page.engine === p.id, () => onAction('engine', p.id))),
      ),
      h('div', { class: 'group' }, option('显示原文（还原）', false, () => onAction('restore', '')), option('设置…', false, () => onAction('settings', ''))),
    );
    shadow.appendChild(menu);
    const box = menu.getBoundingClientRect();
    const left = Math.max(8, Math.min(pos?.left ?? 0, window.innerWidth - box.width - 8));
    const top = Math.max(8, (pos?.top ?? 0) - box.height - 8);
    Object.assign(menu.style, { left: `${left}px`, top: `${top}px` });
    setTimeout(() => document.addEventListener('mousedown', onOutside), 0);
  }

  function onOutside(event) {
    if (event.target === host) return;
    closeMenu();
  }

  return {
    showProgress,
    showIdle,
    showError,
    hide,
    closeMenu,
    isVisible: () => host.style.display !== 'none',
    text: () => (el ? el.textContent.replace(/\s+/g, ' ').trim() : ''),
  };
}
