/**
 * 翻译面板在网页里的“外壳”：固定的浮层、拖动、位置记忆、截图时临时收起。面板里的内容在 panel.js。
 */

import { ensureMounted, createShadowHost } from '../ui.js';
import { PANEL_CSS, createWorkbenchPanel } from './panel.js';

const POSITION_KEY = 'ui:panel';
const SIZE_KEY = 'ui:panel-size';
const RESIZE_CSS = `
.lt-resize {
  all: initial; position: absolute; right: 2px; bottom: 2px; width: 19px; height: 19px;
  cursor: nwse-resize; touch-action: none; user-select: none;
  background: repeating-linear-gradient(135deg, transparent 0 3px, #8591ab 3px 5px);
  clip-path: polygon(100% 10%, 100% 100%, 10% 100%);
}
.lt-resize:hover { background-color: #4f6bf5; }
`;

/**
 * @param {{ getSettings: () => any, ocr: (image: string, options?: { signal?: AbortSignal }) => Promise<string>, speak: (text: string, lang: string) => unknown, stopSpeaking: () => void }} params
 */
export function createWorkbenchHost({ getSettings, ocr, speak, stopSpeaking }) {
  const { host, shadow } = createShadowHost('div', { position: 'fixed', zIndex: '2147483646', display: 'none', boxSizing: 'border-box' }, PANEL_CSS + RESIZE_CSS);
  const panel = createWorkbenchPanel(shadow, { getSettings, ocr, speak, stopSpeaking, onClose: () => hide(), draggable: true });
  document.documentElement.appendChild(host);

  let openState = false;
  /** 截图期间临时收起：收起前是开着的，截完再放出来 */
  let suspended = false;
  /** @type {{ left: number, top: number } | null} */
  let pos = null;
  /** @type {{ left: number, top: number } | null} */
  let savedPos = null;

  /** @type {{ width: number, height: number } | null} */
  let preferred = null;
  chrome.storage.local.get([POSITION_KEY, SIZE_KEY]).then((data) => {
    if (data[SIZE_KEY]) preferred = /** @type {any} */ (data[SIZE_KEY]);
    if (data[POSITION_KEY]) savedPos = /** @type {any} */ (data[POSITION_KEY]);
  });

  /** 面板大小：随窗口大小，不超过窗口。 */
  function size() {
    return {
      width: Math.max(1, Math.min(window.innerWidth - 16, preferred?.width ?? Math.min(900, Math.max(760, Math.round(window.innerWidth * 0.65))))),
      height: Math.max(1, Math.min(window.innerHeight - 16, preferred?.height ?? Math.min(540, Math.max(360, Math.round(window.innerHeight * 0.52))))),
    };
  }

  function place(p) {
    const { width, height } = size();
    pos = {
      left: Math.min(Math.max(8, p.left), Math.max(8, window.innerWidth - width - 8)),
      top: Math.min(Math.max(8, p.top), Math.max(8, window.innerHeight - height - 8)),
    };
    Object.assign(host.style, { left: `${pos.left}px`, top: `${pos.top}px`, width: `${width}px`, height: `${height}px` });
  }

  function show() {
    ensureMounted(host);
    const { width, height } = size();
    host.style.display = 'block';
    place(savedPos || { left: (window.innerWidth - width) / 2, top: (window.innerHeight - height) / 2 });
    openState = true;
    suspended = false;
  }

  function hide() {
    panel.close();
    host.style.display = 'none';
    openState = false;
    suspended = false;
  }

  /** @param {{ text?: string, image?: string, sourceTab?: any }} [draft] */
  function open(draft = {}) {
    show();
    panel.open(draft);
  }

  // ---------- 拖动（按住标题栏） ----------

  let drag = null;
  panel.head.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button, select, input, a')) return;
    const box = host.getBoundingClientRect();
    drag = { x: event.clientX - box.left, y: event.clientY - box.top, moved: false, startX: event.clientX, startY: event.clientY };
    panel.head.setPointerCapture?.(event.pointerId);
  });
  panel.head.addEventListener('pointermove', (event) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return;
    drag.moved = true;
    place({ left: event.clientX - drag.x, top: event.clientY - drag.y });
  });
  const endDrag = () => {
    if (drag?.moved && pos) {
      savedPos = pos;
      chrome.storage.local.set({ [POSITION_KEY]: pos }).catch(() => {});
    }
    drag = null;
  };
  panel.head.addEventListener('pointerup', endDrag);
  panel.head.addEventListener('pointercancel', endDrag);
  // 手柄独立于滚动内容，窄屏和截图模式下也始终位于右下角。
  const grip = document.createElement('div');
  grip.className = 'lt-resize';
  grip.title = '拖动调整大小，双击恢复默认';
  shadow.appendChild(grip);
  let resizing = null;
  grip.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !pos) return;
    event.preventDefault();
    const { width, height } = host.getBoundingClientRect();
    resizing = { ...pos, width, height, x: event.clientX, y: event.clientY };
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener('pointermove', (event) => {
    if (!resizing) return;
    const { left, top, width, height, x, y } = resizing;
    preferred = {
      width: Math.min(window.innerWidth - left - 8, Math.max(450, width + event.clientX - x)),
      height: Math.min(window.innerHeight - top - 8, Math.max(320, height + event.clientY - y)),
    };
    place({ left, top });
  });
  grip.addEventListener('lostpointercapture', () => {
    if (!resizing) return;
    resizing = null;
    savedPos = pos;
    chrome.storage.local.set({ [POSITION_KEY]: pos, [SIZE_KEY]: preferred }).catch(() => {});
  });
  grip.addEventListener('dblclick', () => {
    preferred = savedPos = null;
    chrome.storage.local.remove([POSITION_KEY, SIZE_KEY]).catch(() => {});
    show();
  });
  window.addEventListener('resize', () => {
    if (openState && !suspended) show();
  });
  // Esc 关闭面板；用捕获阶段，焦点落在页面别处（比如点了网页）时也生效。
  // 截图框选期间面板只是临时收起，这时的 Esc 是给框选界面取消用的，不关面板。
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && openState && !suspended) hide();
    },
    true,
  );

  return {
    open,
    hide,
    panel,
    isOpen: () => openState && host.isConnected,
    /** 焦点是否在面板里（闭合 Shadow DOM 里获得焦点时，document.activeElement 就是宿主元素）。 */
    hasFocus: () => document.activeElement === host,
    /** 截图前临时收起，免得被截进图里。 */
    suspend() {
      if (!openState || suspended) return;
      suspended = true;
      host.style.display = 'none';
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      if (openState) host.style.display = 'block';
    },
  };
}
