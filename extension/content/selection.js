/**
 * 划词监听：选中文本后显示小按钮；设置里也可以改成“选中即弹出”“双击单词”“关闭”。
 */

import { isSingleWord } from '../shared/text.js';
import { siteInList } from '../shared/settings.js';
import { ensureMounted, createShadowHost, isOurUi, readSelection } from './ui.js';

const SIZE = 30;
const WIDTH = 48;

const BUTTON_CSS = `
:host { all: initial; }
button {
  all: initial;
  box-sizing: border-box;
  width: ${WIDTH}px;
  height: ${SIZE}px;
  border-radius: 15px;
  font: 600 13px/1.2 system-ui, sans-serif;
  border: 1px solid rgba(0, 0, 0, 0.08);
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(20, 30, 60, 0.25);
  display: grid;
  place-items: center;
  cursor: pointer;
  color: #4f6bf5;
  transition: transform 0.12s, background 0.12s;
}
button:hover { transform: scale(1.08); background: #f2f4ff; }
button:active { transform: scale(0.96); }
@media (prefers-color-scheme: dark) {
  button { background: #2b3040; color: #8fa2ff; border-color: rgba(255, 255, 255, 0.1); }
  button:hover { background: #343b50; }
}
`;

/**
 * @param {{ getSettings: () => any, onTrigger: (params: { text: string, rect: DOMRect }) => void }} params
 */
export function initSelection({ getSettings, onTrigger }) {
  const { host, shadow } = createShadowHost(
    'div',
    { position: 'fixed', zIndex: '2147483646', width: `${WIDTH}px`, height: `${SIZE}px`, display: 'none' },
    BUTTON_CSS,
  );
  const button = document.createElement('button');
  button.type = 'button';
  shadow.appendChild(button);
  document.documentElement.appendChild(host);

  /** @type {{ text: string, rect: DOMRect } | null} */
  let current = null;
  let lastFired = '';
  let timer = 0;

  const mode = () => getSettings().selection.trigger;
  const enabled = () => mode() !== 'off' && !siteInList(getSettings().selection.disabledSites, location.href);

  function hide() {
    clearTimeout(timer);
    host.style.display = 'none';
    current = null;
  }

  function fire() {
    if (!current) return;
    const { text, rect } = current;
    hide();
    lastFired = text;
    onTrigger({ text, rect });
  }

  function refresh(delay = 0) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!enabled()) return hide();
      const selection = readSelection();
      if (!selection) return hide();
      if (selection.text === lastFired) return hide();
      current = selection;
      if (mode() === 'auto') return fire();
      if (mode() === 'dblclick') return hide();
      button.textContent = isSingleWord(selection.text) ? '查词' : '翻译';
      const left = Math.max(4, Math.min(selection.rect.right + 4, window.innerWidth - WIDTH - 4));
      const top = Math.max(4, Math.min(selection.rect.bottom + 4, window.innerHeight - SIZE - 4));
      ensureMounted(host);
      Object.assign(host.style, { left: `${left}px`, top: `${top}px`, display: 'block' });
    }, delay);
  }

  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    fire();
  });

  document.addEventListener(
    'mouseup',
    (event) => {
      if (event.button !== 0 || isOurUi(event.target)) return;
      refresh(10);
    },
    true,
  );
  document.addEventListener('selectionchange', () => {
    if (!readSelection()) {
      hide();
      lastFired = '';
    }
  });
  document.addEventListener(
    'dblclick',
    (event) => {
      if (mode() !== 'dblclick' || isOurUi(event.target)) return;
      setTimeout(() => {
        if (!enabled()) return;
        const selection = readSelection();
        if (!selection) return;
        current = selection;
        fire();
      }, 20);
    },
    true,
  );
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', (event) => event.key === 'Escape' && hide());
  document.addEventListener(
    'mousedown',
    (event) => {
      if (isOurUi(event.target)) return;
      hide();
    },
    true,
  );

  return { hide, refresh, isVisible: () => host.style.display !== 'none' };
}
