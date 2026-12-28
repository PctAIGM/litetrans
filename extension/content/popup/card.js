/**
 * 划词卡片：单词显示词典释义、音标、真人发音；句子 / 段落显示快速译文。
 * 整个卡片在 closed Shadow DOM 里，页面样式碰不到。条目的内容和弹窗共用 shared/dict/render.js。
 */

import { createLookupCache, dictionaryLabel, lookupWordCached } from '../../shared/dict/index.js';
import { ENTRY_CSS, renderEntry, renderHead } from '../../shared/dict/render.js';
import { YOUDAO } from '../../shared/dict/youdao.js';
import { proxyFetchText } from '../../shared/fetch.js';
import { dictionaryTerm, isSingleWord } from '../../shared/text.js';
import { languageLabel } from '../../shared/languages.js';
import { BuiltinError, createTranslator, isBuiltinSupported } from '../../shared/translate.js';
import { BUILTIN_ENGINE } from '../../shared/settings.js';
import { MSG, send } from '../../shared/messages.js';
import { recordLookup } from '../../shared/vocab.js';
import { copyText, h } from '../../pages/common/ui.js';
import { addStyles, ensureMounted, createShadowHost, placeNear } from '../ui.js';

const CARD_CSS = `
:host {
  all: initial;
  --bg: #ffffff;
  --bg-soft: #f5f6fa;
  --text: #1d2230;
  --muted: #69707f;
  --faint: #9aa1b1;
  --border: #e2e5ee;
  --primary: #4f6bf5;
  --primary-soft: #ebeffe;
  --danger: #d64545;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #232733;
    --bg-soft: #2b3040;
    --text: #e6e8ef;
    --muted: #a3a9b8;
    --faint: #767d8f;
    --border: #3a4154;
    --primary: #8fa2ff;
    --primary-soft: #2f3a66;
    --danger: #ff7b7b;
  }
}
* { box-sizing: border-box; }
.card {
  width: 360px;
  max-width: calc(100vw - 16px);
  max-height: min(72vh, 560px);
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  border-radius: 12px;
  box-shadow: 0 10px 40px rgba(10, 20, 50, 0.28), 0 0 0 1px rgba(0, 0, 0, 0.06);
  font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
  overflow: hidden;
  user-select: text;
  text-align: left;
}
.head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 10px 6px 14px;
  background: var(--bg-soft);
  border-bottom: 1px solid var(--border);
  cursor: grab;
}
.head:active { cursor: grabbing; }
.title { flex: 1; min-width: 0; }
.title .lt-head { margin-bottom: 0; }
.orig { max-height: 40px; overflow: hidden; color: var(--muted); font-size: 12px; white-space: pre-wrap; cursor: pointer; padding: 4px 0; }
.orig.open { max-height: none; }
.tools { display: flex; gap: 2px; align-items: center; align-self: center; }
.tools button { all: unset; cursor: pointer; width: 26px; height: 26px; border-radius: 6px; display: grid; place-items: center; color: var(--muted); }
.tools button:hover { background: rgba(127, 127, 127, 0.15); color: var(--text); }
.tools button[aria-pressed="true"] { color: var(--primary); background: var(--primary-soft); }
.tools svg { width: 15px; height: 15px; display: block; }
.body { overflow: auto; padding: 6px 14px 10px; }
.result { white-space: pre-wrap; word-break: break-word; line-height: 1.7; }
.meta { color: var(--faint); font-size: 12px; margin-bottom: 2px; }
.note { color: var(--muted); }
.error { color: var(--danger); }
.faint { color: var(--faint); font-size: 12px; }
.foot { display: flex; gap: 6px; padding: 8px 10px; border-top: 1px solid var(--border); background: var(--bg-soft); flex-wrap: wrap; }
.foot button { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 6px; font-size: 12px; color: var(--text); }
.foot button:hover { background: rgba(127, 127, 127, 0.15); }
.foot button.primary { color: var(--primary); }
.foot .grow { flex: 1; }
.spin {
  width: 14px; height: 14px; display: inline-block; vertical-align: -2px; margin-right: 6px;
  border: 2px solid var(--border); border-top-color: var(--primary); border-radius: 50%;
  animation: lt-spin 0.8s linear infinite;
}
@keyframes lt-spin { to { transform: rotate(360deg); } }
`;

const ICONS = {
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6l-1 7 3 3H7l3-3z"/><path d="M12 13v8"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>',
};

/** @param {'pin' | 'close'} name @returns {Element} */
function icon(name) {
  const template = document.createElement('template');
  template.innerHTML = ICONS[name].trim();
  return /** @type {Element} */ (template.content.firstChild);
}

/**
 * @param {{ getSettings: () => any, tts: { speak: (params: { text: string, lang?: string, audio?: string | null }) => Promise<unknown>, stop: () => void } }} params
 */
export function createCard({ getSettings, tts }) {
  const { host, shadow } = createShadowHost('div', { position: 'fixed', zIndex: '2147483647', display: 'none' }, CARD_CSS);
  addStyles(shadow, ENTRY_CSS);
  const card = h('div', { class: 'card' });
  shadow.appendChild(card);
  document.documentElement.appendChild(host);
  /** 查过的词存在浏览器里，短期内再查不重复请求（词典接口都有调用限额） */
  const cache = createLookupCache({ storage: chrome.storage.local });

  let open = false;
  let pinned = false;
  let mode = 'word';
  let text = '';
  let translation = '';
  let token = 0;
  /** @type {AbortController | null} */
  let aborter = null;

  const hide = () => {
    open = false;
    aborter?.abort();
    tts.stop();
    host.style.display = 'none';
    card.replaceChildren();
  };

  function position(anchor) {
    ensureMounted(host);
    host.style.visibility = 'hidden';
    host.style.display = 'block';
    const { left, top } = placeNear(anchor, host.offsetWidth, host.offsetHeight);
    Object.assign(host.style, { left: `${left}px`, top: `${top}px`, visibility: 'visible' });
  }

  /** 内容变多后如果超出视口，再摆一次。 */
  function reposition() {
    if (!open) return;
    const box = host.getBoundingClientRect();
    if (box.bottom > window.innerHeight - 8 && box.top > box.height) position(box);
  }

  function toolButton(name, label, onClick) {
    return h('button', { type: 'button', title: label, 'aria-label': label, onclick: onClick }, icon(name));
  }

  function buildHead() {
    const pin = toolButton('pin', '固定（点击页面其他地方不关闭）', () => {
      pinned = !pinned;
      pin.setAttribute('aria-pressed', String(pinned));
    });
    const title = h('div', { class: 'title' });
    const head = h('div', { class: 'head' }, title, h('div', { class: 'tools' }, pin, toolButton('close', '关闭（Esc）', hide)));
    let drag = null;
    head.addEventListener('pointerdown', (event) => {
      if (event.target instanceof Element && event.target.closest('button')) return;
      const box = host.getBoundingClientRect();
      drag = { x: event.clientX - box.left, y: event.clientY - box.top };
      head.setPointerCapture?.(event.pointerId);
    });
    head.addEventListener('pointermove', (event) => {
      if (!drag) return;
      host.style.left = `${Math.max(0, event.clientX - drag.x)}px`;
      host.style.top = `${Math.max(0, event.clientY - drag.y)}px`;
    });
    head.addEventListener('pointerup', () => {
      drag = null;
    });
    return { head, title };
  }

  function buildFoot(buttons) {
    return h('div', { class: 'foot' }, buttons.filter(Boolean));
  }

  const workbenchButton = () =>
    h(
      'button',
      {
        type: 'button',
        onclick: () => {
          // 由后台打开或复用独立标签页
          send(MSG.WORKBENCH_OPEN, { text }).catch(() => {});
          hide();
        },
      },
      '在翻译面板打开',
    );

  // ---------- 单词 ----------

  async function runWordLookup(word) {
    const { head, title } = buildHead();
    const body = h('div', { class: 'body' }, h('div', { class: 'faint' }, h('span', { class: 'spin' }), '查询中…'));
    card.replaceChildren(head, body, buildFoot([workbenchButton()]));
    title.replaceChildren(renderHead(word, [], tts));

    const myToken = ++token;
    /** @type {Map<string, any>} 每个词典一条，查到就立刻画出来 */
    const entries = new Map();
    const paint = () => {
      if (!open || myToken !== token) return;
      const found = [...entries.values()].filter((e) => e.found).sort((a, b) => order(a.source) - order(b.source));
      if (!found.length) return;
      // 按用户排的顺序：第一个查到的展开，其余折叠成一行词典名
      body.replaceChildren(...found.map((entry, i) => renderEntry(entry, { collapsed: i > 0, tts })).filter(Boolean));
      title.replaceChildren(renderHead(word, found, tts));
      card.replaceChildren(head, body, buildFoot([speakButton(found[0]), copyButton(), workbenchButton()]));
      reposition();
    };
    const merged = await lookupWordCached(word, {
      sources: getSettings().dictionary.sources,
      cache,
      fetchText: (url, options) => proxyFetchText(url, { timeoutMs: options.timeoutMs }),
      onResult: (entry) => {
        entries.set(entry.source, entry);
        if (entry.found) paint();
      },
    });
    if (!open || myToken !== token) return;
    // 结果显示出来了才算查过一次：记进生词本（没查到的不记）
    if (merged.found) void recordLookup(merged);
    if (!merged.found) {
      paintEmpty(body, merged);
      card.replaceChildren(head, body, buildFoot([aiButton(), workbenchButton()]));
    } else {
      paint();
    }
    reposition();
  }

  function order(sourceId) {
    return Math.max(0, getSettings().dictionary.sources.indexOf(sourceId));
  }

  function paintEmpty(body, merged) {
    const errors = Object.entries(merged.errors || {});
    const sources = getSettings().dictionary.sources;
    const allFailed = sources.length > 0 && errors.length >= sources.length;
    body.replaceChildren(
      h('div', { class: 'note' }, allFailed ? '词典源暂时不可用，请检查网络或稍后再试。' : `词典里没有找到「${text}」。`),
      errors.length && !allFailed ? h('div', { class: 'faint' }, errors.map(([id, message]) => `${dictionaryLabel(id)}：${message}`).join('；')) : null,
    );
  }

  function aiButton() {
    const profile = getSettings().ai.profiles[0];
    if (!profile) return null;
    return h(
      'button',
      {
        type: 'button',
        class: 'primary',
        onclick: () => {
          mode = 'text';
          openText(text, profile.id);
        },
      },
      '用 AI 翻译',
    );
  }

  function speakButton(primary) {
    const spoken = primary?.word || text;
    return h(
      'button',
      {
        type: 'button',
        onclick: () => tts.speak({ text: spoken, lang: 'en', audio: primary?.audio?.us || YOUDAO.audioUrl(spoken, 'us') }),
      },
      '朗读',
    );
  }

  function copyButton() {
    return h(
      'button',
      {
        type: 'button',
        onclick: async () => {
          const lines = [];
          for (const block of card.querySelectorAll('.lt-src')) {
            if (block.tagName === 'DETAILS' && !(/** @type {HTMLDetailsElement} */ (block)).open) continue;
            for (const def of block.querySelectorAll('.lt-def')) {
              lines.push(`${def.querySelector('.lt-pos')?.textContent || ''} ${def.querySelector('.lt-mean')?.textContent || ''}`.trim());
            }
          }
          await copyText(lines.join('\n') || text);
        },
      },
      '复制释义',
    );
  }

  // ---------- 句子 / 段落 ----------

  /** 内置翻译在这个页面不可用（比如 http 页面）时，改用第一个 AI 模型。 */
  function pickEngine(engineId) {
    if (engineId === BUILTIN_ENGINE && !isBuiltinSupported()) return getSettings().ai.profiles[0]?.id || engineId;
    return engineId;
  }

  function openText(source, engineId) {
    mode = 'text';
    translation = '';
    const { head, title } = buildHead();
    const snippet = h('div', { class: 'orig' + (source.length > 80 ? '' : ' open'), title: '点击展开 / 收起原文', onclick: () => snippet.classList.toggle('open') }, source);
    title.replaceChildren(snippet);
    const meta = h('div', { class: 'meta' });
    const result = h('div', { class: 'result' }, h('span', { class: 'spin' }), '翻译中…');
    const body = h('div', { class: 'body' }, meta, result);
    card.replaceChildren(head, body, buildFoot([aiRetryButton(engineId), speakTextButton(source), h('span', { class: 'grow' }), copyTranslationButton(), workbenchButton()]));
    reposition();
    runTextTranslate(source, engineId, result, meta);
  }

  function aiRetryButton(engineId) {
    const profile = getSettings().ai.profiles[0];
    if (!profile || profile.id === engineId) return null;
    return h('button', { type: 'button', class: 'primary', onclick: () => openText(text, profile.id) }, '用 AI 重译');
  }

  function speakTextButton(source) {
    return h(
      'button',
      {
        type: 'button',
        onclick: () => {
          const settings = getSettings();
          if (translation) return tts.speak({ text: translation, lang: settings.targetLanguage });
          tts.speak({ text: source, lang: 'en' });
        },
      },
      '朗读',
    );
  }

  function copyTranslationButton() {
    return h(
      'button',
      {
        type: 'button',
        onclick: async () => {
          await copyText(translation || text);
        },
      },
      '复制',
    );
  }

  async function runTextTranslate(source, engineId, result, meta) {
    aborter?.abort();
    aborter = new AbortController();
    const { signal } = aborter;
    const myToken = ++token;
    const settings = getSettings();
    try {
      const service = createTranslator(settings, pickEngine(engineId), { target: settings.targetLanguage });
      let out = '';
      for await (const delta of service.translateText(source, {
        signal,
        onMeta: ({ source: from, target }) => {
          if (myToken !== token || !from) return;
          meta.textContent = `${languageLabel(from)} → ${languageLabel(target)}`;
        },
      })) {
        if (myToken !== token) return;
        out += delta;
        result.textContent = out;
      }
      translation = out.trim();
      if (!translation) result.textContent = '没有拿到译文，请重试或换一个引擎';
      result.classList.remove('error');
    } catch (err) {
      if (signal.aborted || myToken !== token) return;
      result.classList.add('error');
      result.textContent = `翻译失败：${err.message}`;
      if (err instanceof BuiltinError && err.code === 'NEEDS_ACTIVATION') {
        toastHint('语言包还没下载：右键扩展图标 → 选项 →「Chrome 内置翻译」里点“下载语言包”，或把快速翻译引擎改成必应在线翻译');
      }
    }
  }

  function toastHint(message) {
    const note = h('div', { class: 'faint', style: { marginTop: '6px' } }, message);
    card.querySelector('.body')?.appendChild(note);
  }

  // ---------- 打开 ----------

  function show({ text: selected, rect, action = 'auto' }) {
    hide();
    const settings = getSettings();
    if (action !== 'lookup' && selected.length > settings.selection.maxChars) {
      send(MSG.WORKBENCH_OPEN, { text: selected }).catch(() => {});
      return;
    }
    open = true;
    pinned = false;
    text = selected;
    card.replaceChildren();
    position(rect);
    if (action === 'lookup' || (action === 'auto' && isSingleWord(text))) {
      mode = 'word';
      runWordLookup(dictionaryTerm(text) || text);
    } else {
      openText(text, settings.quick.engine);
    }
  }

  document.addEventListener(
    'mousedown',
    (event) => {
      if (!open || pinned) return;
      if (event.target === host) return;
      hide();
    },
    true,
  );
  document.addEventListener('keydown', (event) => event.key === 'Escape' && open && hide());
  window.addEventListener('scroll', () => open && !pinned && hide(), true);

  return {
    show,
    hide,
    isOpen: () => open && host.isConnected,
    mode: () => mode,
    text: () => (open ? card.textContent.replace(/\s+/g, ' ').trim() : ''),
  };
}
