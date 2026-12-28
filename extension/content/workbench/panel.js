/**
 * 翻译工作台的面板：引擎 / 目标语言、原文、译文、截图识别、结果操作。
 *
 * 在网页里弹出的翻译窗口（内容脚本）和独立标签页版的工作台用的是这一份——面板只管里面的内容，
 * 放进哪个 Shadow DOM、怎么定位和拖动由调用方决定。样式自带（PANEL_CSS），不受页面样式影响。
 */

import { aiModels, resolveEngine, updateSettings } from '../../shared/settings.js';
import { createTranslator, isBuiltinSupported } from '../../shared/translate.js';
import { languageLabel } from '../../shared/languages.js';
import { MSG, send } from '../../shared/messages.js';
import { copyText, debounce, fillSelect, h } from '../../pages/common/ui.js';
import { engineOptions, languageOptions, ocrOptions } from '../../pages/common/engines.js';

const ICONS = {
  external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4 10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>',
  settings:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  speaker:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
};

/** @param {keyof typeof ICONS} name @returns {Element} */
function icon(name) {
  const template = document.createElement('template');
  template.innerHTML = ICONS[name].trim();
  return /** @type {Element} */ (template.content.firstChild);
}

export const PANEL_CSS = `
.wb {
  /* 页面样式碰不到 Shadow DOM 内部，但字体 / 颜色这类可继承属性会传进来，这里整个重置掉 */
  all: initial;
  --bg: #ffffff;
  --bg-soft: #f5f6fa;
  --bg-hover: #edf0f7;
  --border: #e2e5ee;
  --border-strong: #cfd4e1;
  --text: #1d2230;
  --muted: #69707f;
  --faint: #9aa1b1;
  --primary: #4f6bf5;
  --primary-soft: #ebeffe;
  --danger: #d64545;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  border-radius: 12px;
  border: 1px solid var(--border-strong);
  container-type: inline-size;
  overflow: auto;
  font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
  text-align: left;
}
.wb:has(.wb-head.draggable) { box-shadow: 0 14px 44px rgba(12, 19, 38, .26), 0 2px 8px rgba(12, 19, 38, .14); }
.wb *, .wb *::before, .wb *::after { box-sizing: border-box; }
@media (prefers-color-scheme: dark) {
  .wb {
    --bg: #1c1f27;
    --bg-soft: #232733;
    --bg-hover: #2b3040;
    --border: #343a4a;
    --border-strong: #454c60;
    --text: #e6e8ef;
    --muted: #a3a9b8;
    --faint: #767d8f;
    --primary: #6b84ff;
    --primary-soft: #2a3355;
    --danger: #ff6b6b;
  }
}
.wb-head { display: flex; align-items: center; gap: 8px; padding: 6px 6px 6px 14px; background: var(--bg-soft); border-bottom: 1px solid var(--border); flex: none; }
.wb-head.draggable { cursor: grab; user-select: none; }
.wb-head.draggable:active { cursor: grabbing; }
.wb-title { font-weight: 700; flex: none; }
.wb-status { flex: 1; min-width: 0; display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wb-status.ok { color: var(--success, var(--muted)); }
.wb-status.err { color: var(--danger); }
.wb-icon { all: unset; box-sizing: border-box; cursor: pointer; width: 26px; height: 26px; border-radius: 6px; display: grid; place-items: center; color: var(--muted); flex: none; }
.wb-icon:hover { background: var(--bg-hover); color: var(--text); }
.wb-icon svg { width: 15px; height: 15px; display: block; }
.wb-tools { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; flex: none; }
.wb-field { min-width: 0; max-width: 100%; white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
.wb-spacer { flex: 1; }
.wb select { min-width: 0; max-inline-size: 220px; background: var(--bg); color: var(--text); border: 1px solid var(--border-strong); border-radius: 6px; padding: 4px 6px; font: inherit; font-size: 12px; max-width: 100%; }
.wb select:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.wb-btn { all: unset; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border-strong); background: var(--bg); color: var(--text); font: inherit; font-size: 12px; white-space: nowrap; flex: none; }
.wb-btn:hover { background: var(--bg-hover); }
.wb-btn:disabled { opacity: 0.55; cursor: default; }
.wb-btn[hidden], .wb-icon[hidden] { display: none; }
.wb-btn:focus-visible { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
.wb-btn-primary { background: var(--primary); border-color: var(--primary); color: #fff; font-weight: 600; }
.wb-btn-primary:hover { background: var(--primary); filter: brightness(1.08); }
.wb-btn-attention { background: var(--primary-soft); border-color: var(--primary); color: var(--primary); font-weight: 600; }
.wb-btn-ghost { border-color: transparent; background: transparent; }
.wb-btn svg { width: 14px; height: 14px; display: block; }
.wb-shot { display: flex; align-items: center; gap: 10px; padding: 8px 12px; background: var(--bg-soft); border-bottom: 1px solid var(--border); flex: none; flex-wrap: wrap; }
.wb-shot img { max-height: 64px; max-width: 180px; border-radius: 6px; border: 1px solid var(--border); object-fit: contain; background: #fff; }
.wb-shot .faint { color: var(--faint); font-size: 12px; }
.wb-body { flex: 1; display: grid; grid-template-columns: 1fr 1fr; min-height: 150px; }
.wb-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.wb-pane + .wb-pane { border-left: 1px solid var(--border); }
.wb-pane-head { display: flex; align-items: center; gap: 8px; padding: 5px 12px; border-bottom: 1px solid var(--border); color: var(--muted); font-size: 12px; flex: none; flex-wrap: wrap; }
.wb-pane-head b { color: var(--text); }
.wb-origin { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted); }
.wb-origin.ai { color: var(--primary); font-weight: 600; }
@container (min-width: 661px) and (max-width: 900px) {
  .wb-tools { gap: 6px; padding-inline: 10px; }
  .wb-tools .wb-btn { padding-inline: 7px; }
  .wb-tools select { max-inline-size: 172px; }
  .wb-tools:has(.wb-btn-primary:disabled) .wb-field:first-child select { max-inline-size: 145px; }
}
.wb textarea { flex: 1; min-height: 0; resize: none; border: none; outline: none; padding: 10px 14px; background: var(--bg); color: var(--text); font: inherit; font-size: 14px; line-height: 1.7; }
.wb textarea { min-width: 0; overflow: auto; overscroll-behavior: contain; scrollbar-gutter: stable; white-space: pre-wrap; overflow-wrap: anywhere; }
.wb textarea:focus-visible { box-shadow: inset 0 0 0 1px var(--primary); }
.wb textarea::placeholder { color: var(--faint); }
.wb-sync { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; white-space: nowrap; }
.wb-sync input { margin: 0; accent-color: var(--primary); }
.wb-head .wb-tab { padding: 2px 6px; color: var(--primary); }
@container (max-width: 660px) {
  .wb-body { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; min-height: 260px; }
  .wb-pane + .wb-pane { border-left: none; border-top: 1px solid var(--border-strong); }
  .wb-tools { gap: 6px; padding: 6px 8px; }
  .wb-tools .wb-spacer { display: none; }
}
.wb-result.error { color: var(--danger); }
.wb-faint { color: var(--faint); font-size: 12px; }
.wb-spin { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--border-strong); border-top-color: var(--primary); border-radius: 50%; animation: lt-wb-spin 0.8s linear infinite; flex: none; }
@keyframes lt-wb-spin { to { transform: rotate(360deg); } }
.wb-drop { outline: 2px dashed var(--primary); outline-offset: -6px; }
`;

/** @typedef {{ getSettings: () => any, ocr: (image: string, options?: { signal?: AbortSignal }) => Promise<string>, speak?: (text: string, lang: string) => unknown, stopSpeaking?: () => void, onClose?: (() => void) | null, draggable?: boolean, openSettings?: boolean }} PanelOptions */

/**
 * @param {ShadowRoot | Element} root 面板挂在这里
 * @param {PanelOptions} options
 *   - ocr：本地离线识别（经后台转给 offscreen 文档）
 *   - onClose：关闭按钮 / Esc 时调用（不给就不显示关闭按钮，标签页版用）
 */
export function createWorkbenchPanel(root, { getSettings, ocr, speak, stopSpeaking = () => {}, onClose = null, draggable = false, openSettings = true }) {
  let engineId = '';
  let targetId = '';
  let lastResult = '';
  let lastSource = '';
  // 非空时正在翻译；只有 current 时正在识别图片，切换翻译引擎不能打断 OCR。
  let translatingEngine = '';
  let statusTimer = 0;
  /** @type {AbortController | null} */
  let current = null;
  let token = 0;
  /** @type {{ image: string, sourceTab: { id?: number, url: string } | null } | null} */
  let shot = null;

  // ---------- 各部件 ----------
  const statusEl = h('span', { class: 'wb-status', role: 'status' });
  const originEl = h('span', { class: 'wb-origin' });
  const engineSelect = /** @type {HTMLSelectElement} */ (h('select', { 'aria-label': '翻译引擎' }));
  const targetSelect = /** @type {HTMLSelectElement} */ (h('select', { 'aria-label': '目标语言' }));
  const ocrSelect = /** @type {HTMLSelectElement} */ (h('select', { 'aria-label': '识别文字的方式' }));
  const sourceEl = /** @type {HTMLTextAreaElement} */ (h('textarea', { class: 'wb-source', 'aria-label': '原文', spellcheck: 'false', placeholder: '输入或粘贴要翻译的文字；Ctrl+Enter 翻译；也可以直接 Ctrl+V 粘贴截图' }));
  const resultEl = h('textarea', { class: 'wb-result', readonly: true, 'aria-label': '译文', placeholder: '译文会显示在这里' });
  const sync = h('input', { type: 'checkbox', checked: true });
  const tabButton = h('button', { type: 'button', class: 'wb-btn wb-tab', title: '在新标签页打开当前内容', onclick: openInTab }, icon('external'), '新标签页');
  const langEl = h('span', { class: 'wb-faint' });
  const translateButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn wb-btn-primary', onclick: () => void translate() }, '翻译'));
  const stopButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: abort }, '停止'));
  const swapButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: swap }, '互换'));
  const speakButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: () => void readAloud() }, icon('speaker'), '朗读'));
  const copyButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: () => copyResult(false) }, '复制译文'));
  const copyBothButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: () => copyResult(true) }, '复制原文+译文'));
  const shotImage = /** @type {HTMLImageElement} */ (h('img', { alt: '待识别图片' }));
  const shotSection = h('div', { class: 'wb-shot', style: { display: 'none' } });

  const head = h(
    'div',
    { class: 'wb-head' + (draggable ? ' draggable' : '') },
    h('span', { class: 'wb-title' }, '翻译'),
    statusEl,
    draggable ? tabButton : null,
    openSettings
      ? h('button', { type: 'button', class: 'wb-icon', title: '设置', 'aria-label': '设置', onclick: () => chrome.runtime.openOptionsPage() }, icon('settings'))
      : null,
    onClose
      ? h('button', { type: 'button', class: 'wb-icon', title: '关闭（Esc）', 'aria-label': '关闭', onclick: () => onClose() }, icon('close'))
      : null,
  );
  const el = h(
    'div',
    { class: 'wb' },
    head,
    h(
      'div',
      { class: 'wb-tools' },
      h('label', { class: 'wb-field' }, '引擎', engineSelect),
      h('label', { class: 'wb-field' }, '译成', targetSelect),
      h('span', { class: 'wb-spacer' }),
      translateButton,
      stopButton,
      h('span', { class: 'wb-spacer' }),
      speakButton,
      swapButton,
      copyBothButton,
      copyButton,
    ),
    shotSection,
    h(
      'div',
      { class: 'wb-body' },
      h('section', { class: 'wb-pane' }, h('div', { class: 'wb-pane-head' }, h('b', {}, '原文'), langEl, h('span', { class: 'wb-spacer' }), h('span', { class: 'wb-faint' }, 'Ctrl+Enter 翻译')), sourceEl),
      h('section', { class: 'wb-pane' }, h('div', { class: 'wb-pane-head' }, h('b', {}, '译文'), originEl, h('label', { class: 'wb-sync', title: '按阅读进度联动两栏' }, sync, '同步滚动')), resultEl),
    ),
  );
  root.appendChild(el);

  // 在闭合 Shadow DOM 中也只全选当前文本框，避免网页快捷键接管。
  for (const field of [sourceEl, resultEl]) {
    field.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
      event.stopPropagation();
      event.preventDefault();
      field.select();
    });
  }

  const progress = field => field.scrollTop / Math.max(1, field.scrollHeight - field.clientHeight);
  const expectedScroll = new WeakMap();
  function align(from, to) {
    const top = progress(from) * (to.scrollHeight - to.clientHeight);
    if (Math.abs(to.scrollTop - top) < 1) return;
    to.scrollTop = top;
    expectedScroll.set(to, to.scrollTop);
  }
  for (const [from, to] of [[sourceEl, resultEl], [resultEl, sourceEl]]) {
    from.addEventListener('scroll', () => {
      const expected = expectedScroll.get(from);
      expectedScroll.delete(from);
      if (sync.checked && lastResult && from.scrollTop !== expected && from.scrollHeight > from.clientHeight) align(from, to);
    });
  }
  sync.addEventListener('change', () => {
    if (sync.checked && lastResult) align(sourceEl, resultEl);
  });

  async function openInTab() {
    if (current || tabButton.disabled) return;
    tabButton.disabled = true;
    const revision = token;
    try {
      await send(MSG.WORKBENCH_OPEN, { snapshot: {
        text: sourceEl.value, lastSource, result: lastResult, engineId, targetId, shot,
        origin: originEl.textContent, ai: originEl.classList.contains('ai'), lang: langEl.textContent,
        sync: sync.checked, sourceProgress: progress(sourceEl), resultProgress: progress(resultEl),
      } });
      if (revision === token) onClose?.();
    } catch (err) {
      setStatus(`无法打开新标签页：${err.message}`, 'err');
    } finally {
      tabButton.disabled = Boolean(current);
    }
  }

  // ---------- 状态 ----------

  function setStatus(text = '', kind = '') {
    clearTimeout(statusTimer);
    statusEl.title = text;
    statusEl.className = `wb-status${kind ? ` ${kind}` : ''}`;
    statusEl.replaceChildren(...(text && kind !== 'ok' && kind !== 'err' ? [h('span', { class: 'wb-spin' })] : []), text);
  }

  function setBusy(busy, text = '') {
    stopButton.hidden = !busy;
    translateButton.disabled = busy;
    tabButton.disabled = busy;
    tabButton.title = busy ? '识别或翻译完成后可在新标签页查看' : '在新标签页打开当前内容';
    if (busy) setStatus(text);
    else if (statusEl.classList.contains('wb-status') && !statusEl.classList.contains('ok') && !statusEl.classList.contains('err')) setStatus('');
  }

  function showResult(text, isError = false) {
    resultEl.classList.toggle('error', isError);
    const previous = resultEl.scrollTop;
    resultEl.value = text;
    resultEl.scrollTop = previous;
  }

  function clearResult() {
    lastResult = '';
    lastSource = '';
    langEl.textContent = '';
    originEl.textContent = originEl.title = '';
    showResult('');
    paintResultButtons();
  }

  function abort() {
    stopSpeaking();
    if (translatingEngine) {
      setStatus(`已停止 · ${translatingEngine}`, 'ok');
      translatingEngine = '';
      clearResult();
    }
    current?.abort();
    current = null;
    token += 1;
    setBusy(false);
  }

  /** 原文与上次完成翻译时相同，允许手动重译。 */
  function paintTranslateButton() {
    const again = Boolean(lastSource && sourceEl.value.trim() === lastSource);
    translateButton.textContent = again ? '重新翻译' : '翻译';
    translateButton.className = `wb-btn ${again ? 'wb-btn-attention' : 'wb-btn-primary'}`;
  }

  function paintSelects() {
    const settings = getSettings();
    const engines = engineOptions(settings, { builtinSupported: isBuiltinSupported() });
    if (!engines.some(option => option.value === engineId)) engineId = settings.workbench.engine;
    targetId ||= settings.targetLanguage;
    fillSelect(engineSelect, engines, engineId, async (value) => {
      if (value === engineId) return;
      engineId = value;
      // 切换立即生效，不等待设置写入，也不拿尚未识别完的图片文字翻译。
      if (!current || translatingEngine) {
        if (sourceEl.value.trim()) void translate();
        else {
          abort();
          clearResult();
          setStatus();
          paintTranslateButton();
        }
      }
      await updateSettings({ workbench: { engine: value } });
    });
    fillSelect(targetSelect, languageOptions(), targetId, async (value) => {
      targetId = value;
      await updateSettings({ targetLanguage: value });
      paintTranslateButton();
    });
    const vision = ocrOptions(settings);
    const ocrValue = settings.ocr.engine === 'local' ? 'local' : settings.ocr.profileId;
    fillSelect(ocrSelect, vision, vision.some((o) => o.value === ocrValue) ? ocrValue : 'local', async (next) => {
      await updateSettings({ ocr: next === 'local' ? { engine: 'local' } : { engine: 'ai', profileId: next } });
    });
  }

  // ---------- 翻译 ----------

  /** 原文是什么语言：Chrome 的语种识别（最多等 0.4 秒）没有结果就按字符集粗判。 */
  async function detect(text) {
    const service = createTranslator(getSettings(), engineId, { target: targetId });
    const { source } = await service.direction(text);
    return source;
  }

  // 翻译进行中页面进了往返缓存（点链接跳走）：流会被掐断。后退回来（pageshow）时自动重跑
  let retryOnPageshow = false;
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && retryOnPageshow) translate();
  });

  async function translate() {
    retryOnPageshow = false;
    const text = sourceEl.value.trim();
    if (!text) {
      setStatus('请先输入要翻译的文字', 'err');
      return;
    }
    abort();
    current = new AbortController();
    const { signal } = current;
    const myToken = token;
    const settings = getSettings();
    const engine = resolveEngine(settings, engineId);
    const label = engine?.kind === 'ai' ? `AI · ${engine.profile.name}（${engine.profile.model || '未设置模型'}）`
      : engine?.kind === 'bing' ? '必应在线翻译' : engine?.kind === 'builtin' ? 'Chrome 内置翻译' : '引擎不可用';
    clearResult();
    translatingEngine = label;
    paintTranslateButton();
    originEl.textContent = originEl.title = label;
    originEl.classList.toggle('ai', engine?.kind === 'ai');
    setBusy(true, `翻译中 · ${label}`);
    try {
      const service = createTranslator(settings, engineId, { target: targetId });
      let out = '';
      for await (const delta of service.translateText(text, {
        signal,
        onMeta: ({ source, target }) => {
          if (myToken !== token) return;
          // 原文和目标语言相同（比如中文遇上“译成中文”）时自动改译成第二目标语言，这里说清楚
          langEl.textContent = source ? `${languageLabel(source)} → ${languageLabel(target)}` : `→ ${languageLabel(target)}`;
        },
      })) {
        if (myToken !== token) return;
        out += delta;
        showResult(out);
      }
      if (myToken !== token) return;
      if (out.trim()) {
        lastResult = out.trim();
        lastSource = text;
        if (sync.checked) align(sourceEl, resultEl);
        setStatus(`已完成 · ${label}`, 'ok');
      } else {
        setStatus(`未返回译文 · ${label}`, 'err');
        showResult('没有拿到译文，请重试或换一个引擎', true);
      }
    } catch (err) {
      if (myToken !== token) return;
      retryOnPageshow = err.code === 'BFCACHE';
      showResult(`翻译失败：${err.message}`, true);
      setStatus(`翻译失败 · ${label}`, 'err');
    } finally {
      if (myToken === token) {
        current = null;
        translatingEngine = '';
        setBusy(false);
        paintTranslateButton();
        paintResultButtons();
      }
    }
  }

  function paintResultButtons() {
    const has = Boolean(lastResult);
    for (const button of [speakButton, swapButton, copyButton, copyBothButton]) button.disabled = !has;
  }

  async function readAloud() {
    const text = lastResult;
    if (!text) return;
    if (speak) await speak(text, targetId);
  }

  function swap() {
    abort();
    if (!lastResult) return;
    sourceEl.value = lastResult;
    clearResult();
    setStatus();
    paintTranslateButton();
    paintResultButtons();
    sourceEl.focus();
  }

  async function copyResult(both) {
    if (!lastResult) return;
    const myToken = token;
    const ok = await copyText(both ? `${lastSource}\n\n${lastResult}` : lastResult);
    if (myToken !== token) return;
    setStatus(ok ? (both ? '已复制原文和译文' : '已复制译文') : '复制失败：请先点一下面板再试', ok ? 'ok' : 'err');
    statusTimer = setTimeout(() => {
      setStatus(lastResult ? `已完成 · ${originEl.textContent}` : '', 'ok');
    }, 2000);
  }

  // ---------- 截图 ----------

  /** AI 识别用的模型：下拉框选中的（或设置里指定的），否则第一个支持图片的。 */
  function pickOcrProfile(preferred = '') {
    const settings = getSettings();
    const { ocr } = settings;
    const wanted = preferred || (ocr.engine === 'ai' ? ocr.profileId : '');
    const models = aiModels(settings);
    return models.find((p) => p.id === wanted && p.supportsVision) || models.find((p) => p.supportsVision) || null;
  }

  function showShot(image, sourceTab) {
    shot = { image, sourceTab };
    reselectButton.hidden = !sourceTab?.id;
    shotImage.src = image;
    shotSection.style.display = '';
  }

  function hideShot() {
    shot = null;
    shotSection.style.display = 'none';
    shotImage.removeAttribute('src');
  }

  async function runOcr() {
    if (!shot) return;
    // 以识别方式下拉框当前的选项为准：刚改完选项立刻点“重新识别”时，设置可能还没写完
    const chosen = ocrSelect.value || 'local';
    const profile = chosen !== 'local' ? pickOcrProfile(chosen) : null;
    if (chosen !== 'local' && !profile) {
      setStatus('没有支持图片输入的 AI 模型：已改用本地离线识别', 'err');
      await updateSettings({ ocr: { engine: 'local' } });
      paintSelects();
    }
    abort();
    current = new AbortController();
    const { signal } = current;
    const myToken = token;
    sourceEl.value = '';
    clearResult();
    try {
      let out;
      if (profile) {
        setBusy(true, 'AI 识别文字中…');
        let text = '';
        const service = createTranslator(getSettings(), profile.id, {});
        for await (const delta of service.ocr(shot.image, { signal })) {
          if (myToken !== token) return;
          text += delta;
          sourceEl.value = text;
        }
        out = text.trim();
      } else {
        setBusy(true, '本地识别文字中…');
        out = await ocr(shot.image, { signal });
      }
      if (myToken !== token) return;
      sourceEl.value = out;
    } catch (err) {
      if (myToken !== token) return;
      current = null;
      setBusy(false);
      setStatus(`识别失败：${err.message}`, 'err');
      return;
    }
    if (myToken !== token) return;
    current = null;
    setBusy(false);
    paintTranslateButton();
    if (!sourceEl.value.trim()) {
      setStatus('没有识别到文字，请换一张更清晰的图片或切换识别方式', 'err');
      return;
    }
    await translate();
  }

  const reselectButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: reselect }, '重新框选'));
  const reocrButton = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'wb-btn', onclick: () => void runOcr() }, '重新识别'));
  shotSection.append(
    shotImage,
    h('label', { class: 'wb-field' }, '识别', ocrSelect),
    h('span', { class: 'faint' }, '本地识别免费、离线可用；AI 更准但消耗额度。识别结果可以在左侧修改后重新翻译'),
    h('span', { class: 'wb-spacer' }),
    reselectButton,
    reocrButton,
    h('button', { type: 'button', class: 'wb-btn wb-btn-ghost', onclick: removeShot }, '移除图片'),
  );

  async function reselect() {
    const tab = shot?.sourceTab;
    if (!tab?.id) {
      setStatus('不知道从哪个页面截的图：请回到那个页面右键「截图翻译」', 'err');
      return;
    }
    try {
      await send(MSG.SCREENSHOT_START, { tab });
    } catch (err) {
      setStatus(err.message, 'err');
    }
  }

  function removeShot() {
    abort();
    hideShot();
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  /** 粘贴 / 拖入图片（File）：识别后自动翻译。失败只在状态栏说一声，不打断手头的内容。 */
  async function takeImageFile(file) {
    let dataUrl;
    try {
      dataUrl = await readFileAsDataUrl(file);
    } catch (err) {
      setStatus(`读取图片失败：${err.message}`, 'err');
      return;
    }
    showShot(dataUrl, null);
    await runOcr();
  }

  el.addEventListener('paste', (event) => {
    const item = [...(event.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void takeImageFile(file);
  });
  el.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types || [])].includes('Files')) {
      event.preventDefault();
      el.classList.add('wb-drop');
    }
  });
  el.addEventListener('dragleave', () => el.classList.remove('wb-drop'));
  el.addEventListener('drop', (event) => {
    el.classList.remove('wb-drop');
    const file = [...(event.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/'));
    if (!file) return;
    event.preventDefault();
    event.stopPropagation();
    void takeImageFile(file);
  });

  // ---------- 原文变化 ----------

  sourceEl.addEventListener('input', () => paintTranslateButton());
  sourceEl.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void translate();
    }
  });
  // 输入停顿后标出识别到的语种
  sourceEl.addEventListener(
    'input',
    debounce(async () => {
      const text = sourceEl.value.trim();
      const myToken = token;
      langEl.textContent = '';
      if (!text || lastResult) return;
      const guess = await detect(text);
      if (myToken !== token || sourceEl.value.trim() !== text) return;
      langEl.textContent = guess ? `识别为 ${languageLabel(guess)}` : '';
    }, 500),
  );
  // Esc 关闭（焦点在面板里时）
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && onClose) {
      event.stopPropagation();
      onClose();
    }
  });

  // ---------- 打开 / 关闭 ----------

  function open(draft = {}) {
    const settings = getSettings();
    const view = draft.snapshot;
    engineId = view?.engineId || engineId || settings.workbench.engine;
    targetId = view?.targetId || targetId || settings.targetLanguage;
    paintSelects();
    // 上次用的模型已经被删掉时，下拉会退回第一项，以它为准
    engineId = engineSelect.value;
    targetId = targetSelect.value;
    paintResultButtons();
    paintTranslateButton();
    // 光标放进原文框：打开就能接着改、按 Ctrl+Enter 重翻
    sourceEl.focus();
    if (view) {
      sourceEl.value = view.text;
      lastSource = view.lastSource;
      lastResult = view.result;
      sync.checked = view.sync;
      if (view.shot) showShot(view.shot.image, view.shot.sourceTab);
      originEl.textContent = originEl.title = view.origin;
      originEl.classList.toggle('ai', view.ai);
      langEl.textContent = view.lang;
      showResult(lastResult);
      if (lastResult) setStatus(`已完成 · ${view.origin}`, 'ok');
      paintTranslateButton();
      paintResultButtons();
      sourceEl.scrollTop = view.sourceProgress * (sourceEl.scrollHeight - sourceEl.clientHeight);
      resultEl.scrollTop = view.resultProgress * (resultEl.scrollHeight - resultEl.clientHeight);
    } else if (draft.image) {
      showShot(draft.image, draft.sourceTab || null);
      void runOcr();
    } else if (draft.text) {
      hideShot();
      sourceEl.value = draft.text;
      void translate();
    } else if (!shot) {
      // 只是打开面板：保留上次的内容；什么都没有时显示占位
      if (!sourceEl.value.trim()) showResult('');
    }
  }

  function close() {
    abort();
    stopSpeaking();
  }

  paintResultButtons();
  showResult('');

  // ---------- 测试 / 排错用的入口（面板在闭合 Shadow DOM 里，自动化点不到） ----------

  /**
   * 直接改面板里的下拉框并触发 change。
   * @param {'engine' | 'target' | 'ocr'} name
   * @param {string} value
   */
  function setSelect(name, value) {
    const el = { engine: engineSelect, target: targetSelect, ocr: ocrSelect }[name];
    if (!el || ![...el.options].some((o) => o.value === value)) throw new Error(`下拉框 ${name} 里没有「${value}」`);
    el.value = value;
    el.dispatchEvent(new Event('change'));
  }

  /** 点面板上的按钮。@param {'reocr' | 'reselect' | 'retranslate' | 'stop' | 'swap' | 'remove-shot' | 'speak' | 'copy' | 'copy-both'} action */
  async function act(action) {
    switch (action) {
      case 'reocr':
        return runOcr();
      case 'reselect':
        return reselect();
      case 'retranslate':
        return translate();
      case 'stop':
        return abort();
      case 'swap':
        return swap();
      case 'remove-shot':
        return removeShot();
      case 'speak':
        return readAloud();
      case 'copy':
        return copyResult(false);
      case 'copy-both':
        return copyResult(true);
      default:
        throw new Error(`没有这个操作：${action}`);
    }
  }

  return {
    el,
    head,
    open,
    close,
    abort,
    translate,
    setText(text) {
      sourceEl.value = text;
      paintTranslateButton();
    },
    repaint: paintSelects,
    /** 直接给一张图片文件（粘贴自面板外部时用） */
    takeImage: takeImageFile,
    setSelect,
    act,
    /** 给测试和排错看的状态。 */
    state: () => ({
      engine: engineId,
      target: targetId,
      source: sourceEl.value,
      result: lastResult,
      resultShown: resultEl.value,
      selectedResult: resultEl.selectionEnd - resultEl.selectionStart,
      lang: langEl.textContent,
      busy: Boolean(current),
      hasShot: Boolean(shot),
      translateLabel: translateButton.textContent,
      stopHidden: stopButton.hidden,
      status: statusEl.textContent,
      origin: originEl.textContent,
    }),
  };
}
