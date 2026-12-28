/**
 * 快速查词窗口：输入框查词（单词查词典：释义、音标、点击发音；句子直接给译文），
 * 输入框为空时显示生词本（查过的单词，查得多的在前）；另有「翻译面板」入口（在独立标签页打开，
 * 翻译长文本 / 截图）和设置入口。其余设置都在设置页。
 */

import { BUILTIN_ENGINE, getSettings, onSettingsChange } from '../../shared/settings.js';
import { createLookupCache, dictionaryLabel, lookupWordCached } from '../../shared/dict/index.js';
import { ENTRY_CSS, renderEntry, renderHead } from '../../shared/dict/render.js';
import { proxyFetchText } from '../../shared/fetch.js';
import { dictionaryTerm, isSingleWord } from '../../shared/text.js';
import { languageLabel } from '../../shared/languages.js';
import { BuiltinError, createTranslator, isBuiltinSupported } from '../../shared/translate.js';
import { MSG, isTranslatableUrl, send, sendToTab } from '../../shared/messages.js';
import { VOCAB_KEY, createVocabBook, recordLookup } from '../../shared/vocab.js';
import { debounce, h } from '../common/ui.js';
import { createTts } from '../../content/tts.js';

const SEARCH_DELAY = 350;
/** 从页面选区带进输入框的文字上限：弹窗查的是词和短句，更长的选区点「翻译面板」时整体带过去 */
const PREFILL_MAX_CHARS = 100;
/** 打开弹窗时网页上选中的文字（完整保留，给翻译面板用） */
let pageSelection = '';

let settings = await getSettings();
// 弹窗开着的时候在别处改了设置（比如设置页换了引擎）：跟着变
onSettingsChange((next) => {
  settings = next;
});
const tts = createTts({ preferHumanAudio: () => settings.dictionary.preferHumanAudio });
/** 查过的词短期内不重复请求 */
const cache = createLookupCache({ storage: chrome.storage.local });
/** 查过的单词和次数，输入框为空时列出来 */
const vocab = createVocabBook({ storage: chrome.storage.local });

const input = /** @type {HTMLInputElement} */ (document.getElementById('query'));
const clearButton = /** @type {HTMLButtonElement} */ (document.getElementById('clear'));
const result = /** @type {HTMLElement} */ (document.getElementById('result'));

// 词典条目的样式和页面内卡片共用一份
document.head.appendChild(h('style', {}, ENTRY_CSS));

/** 每次查询递增；异步结果回来时对不上就丢弃 */
let token = 0;
let searched = false;
/** 结果区现在是不是生词本清单（是的话重画时保留滚动位置） */
let showingVocab = false;
/** @type {AbortController | null} */
let aborter = null;

function showLoading() {
  result.replaceChildren(h('div', { class: 'state' }, h('span', { class: 'spin' }), '查询中…'));
}

// ---------- 单词 ----------

async function lookup(word, my) {
  showLoading();
  /** @type {Map<string, any>} 每个词典一条，查到就立刻画出来 */
  const entries = new Map();
  const paint = () => {
    if (my !== token) return;
    const found = [...entries.values()].filter((e) => e.found).sort((a, b) => order(a.source) - order(b.source));
    if (!found.length) return;
    // 按设置里的词典顺序：第一个展开，其余折叠成一行词典名，点开对比
    result.replaceChildren(renderHead(word, found, tts), ...found.map((entry, i) => renderEntry(entry, { collapsed: i > 0, tts })).filter(Boolean));
  };
  const merged = await lookupWordCached(word, {
    sources: settings.dictionary.sources,
    cache,
    fetchText: (url, options) => proxyFetchText(url, { timeoutMs: options.timeoutMs }),
    onResult: (entry) => {
      entries.set(entry.source, entry);
      if (entry.found) paint();
    },
  });
  if (my !== token) return;
  // 结果显示出来了才算查过一次：记进生词本（没查到的不记）
  if (merged.found) void recordLookup(merged);
  if (!merged.found) result.replaceChildren(renderEmpty(merged));
}

function order(sourceId) {
  return Math.max(0, settings.dictionary.sources.indexOf(sourceId));
}

function renderEmpty(merged) {
  const errors = Object.entries(merged.errors || {});
  const sources = settings.dictionary.sources;
  const allFailed = sources.length > 0 && errors.length >= sources.length;
  const profile = settings.ai.profiles[0];
  return h(
    'div',
    { class: 'note' },
    h('div', {}, allFailed ? '词典源暂时不可用：请检查网络，或到设置页测试词典来源。' : `词典里没有找到「${merged.lookupWord}」。`),
    errors.length && !allFailed ? h('div', { class: 'faint' }, errors.map(([id, message]) => `${dictionaryLabel(id)}：${message}`).join('；')) : null,
    profile
      ? h('button', { class: 'btn btn-sm', type: 'button', style: { marginTop: '8px' }, onclick: () => search(merged.lookupWord, { engineId: profile.id }) }, '用 AI 翻译')
      : null,
  );
}

// ---------- 句子 / 短语 ----------

/** 快速翻译用的引擎：这个环境用不了内置翻译时，改用第一个 AI 模型。 */
function pickEngine(engineId) {
  const chosen = engineId || settings.quick.engine;
  if (chosen === BUILTIN_ENGINE && !isBuiltinSupported()) return settings.ai.profiles[0]?.id || BUILTIN_ENGINE;
  return chosen;
}

async function translate(text, my, engineId) {
  aborter = new AbortController();
  const { signal } = aborter;
  const meta = h('span', { class: 'faint' });
  const out = h('div', { class: 'translation' }, h('span', { class: 'spin' }));
  result.replaceChildren(h('div', { class: 'source-head' }, '译文 ', meta), out);
  let value = '';
  try {
    const service = createTranslator(settings, pickEngine(engineId), { target: settings.targetLanguage });
    for await (const delta of service.translateText(text, {
      signal,
      onMeta: ({ source, target }) => {
        if (my !== token || !source) return;
        meta.textContent = `· ${languageLabel(source)} → ${languageLabel(target)}`;
      },
    })) {
      if (my !== token) return;
      value += delta;
      out.textContent = value;
    }
    if (my !== token) return;
    if (!value.trim()) out.textContent = '没有拿到译文：请重试，或到设置页换一个快速翻译引擎';
  } catch (err) {
    if (signal.aborted || my !== token) return;
    out.classList.add('error');
    out.textContent = `翻译失败：${err.message}`;
    if (err instanceof BuiltinError && err.code === 'NEEDS_ACTIVATION') {
      result.append(h('div', { class: 'faint', style: { marginTop: '6px' } }, '语言包还没下载：设置 →「Chrome 内置翻译」里下载，或把快速翻译引擎改成必应在线翻译'));
    }
  }
}

// ---------- 查询 ----------

/**
 * @param {string} raw
 * @param {{ forceTranslate?: boolean, engineId?: string }} [options] forceTranslate：即使是单词也走翻译（词典查不到时用）；
 *   engineId：指定翻译引擎（默认用设置里的快速翻译引擎）
 */
async function search(raw, { forceTranslate = false, engineId = '' } = {}) {
  const text = raw.trim();
  const my = ++token;
  aborter?.abort();
  aborter = null;
  tts.stop();
  result.replaceChildren();
  showingVocab = false;
  if (!text) return renderVocab(my);
  searched = true;
  if (isSingleWord(text) && !forceTranslate && !engineId) await lookup(dictionaryTerm(text), my);
  else await translate(text, my, engineId);
}

function paintClear() {
  clearButton.hidden = !input.value;
}

function clear() {
  input.value = '';
  paintClear();
  void search('');
  input.focus();
}

// ---------- 生词本 ----------

/** 输入框为空时显示生词本：查得多的在前，点单词再查一次。 */
async function renderVocab(my = token) {
  const items = await vocab.list();
  // 读清单期间用户已经开始输入、或有了结果：不盖掉
  if (my !== token || input.value.trim()) return;
  const scrollTop = showingVocab ? result.querySelector('.vocab-list')?.scrollTop || 0 : 0;
  showingVocab = true;
  if (!items.length) {
    result.replaceChildren(h('div', { class: 'vocab-empty faint' }, '词典查到的单词会自动记进生词本，查得多的排在前面'));
    return;
  }
  const list = h('ol', { class: 'vocab-list', 'aria-label': '生词本' });
  for (const [word, item] of items) {
    list.append(
      h(
        'li',
        { class: 'vocab-row' },
        h(
          'button',
          {
            class: 'vocab-word',
            type: 'button',
            title: '再查一次',
            onclick: () => {
              input.value = word;
              paintClear();
              void search(word);
            },
          },
          h('span', { class: 'vocab-term' }, word),
          item.gloss ? h('span', { class: 'vocab-gloss', title: item.gloss }, item.gloss) : null,
        ),
        h('span', { class: 'vocab-count', title: `查过 ${item.count} 次` }, `${item.count} 次`),
        h(
          'button',
          { class: 'vocab-remove', type: 'button', title: '从生词本移除', 'aria-label': `移除 ${word}`, onclick: () => void mutateVocab(MSG.VOCAB_REMOVE, { word }) },
          '×',
        ),
      ),
    );
  }
  result.replaceChildren(
    h(
      'section',
      { class: 'vocab', 'aria-label': '生词本' },
      h('div', { class: 'vocab-head' }, h('span', { class: 'faint' }, `生词本 · ${items.length} 个单词`), h('button', { class: 'vocab-clear', type: 'button', onclick: clearVocab }, '清空')),
      list,
    ),
  );
  list.scrollTop = scrollTop;
}

/** 生词本的改动都交给后台（和查词时的记录排在一起，不会互相覆盖），写完重画清单。 */
async function mutateVocab(type, payload = {}) {
  try {
    await send(type, payload);
  } catch (err) {
    if (!input.value.trim()) result.replaceChildren(h('div', { class: 'error', role: 'alert' }, `生词本没有更新：${err.message}`));
    return;
  }
  if (!input.value.trim()) void renderVocab();
}

function clearVocab() {
  if (confirm('清空生词本？查过的单词和次数都会删掉。')) void mutateVocab(MSG.VOCAB_CLEAR);
}

// 别处（网页里划词、右键查词）记了单词，开着的清单跟着变
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[VOCAB_KEY] && !input.value.trim()) void renderVocab();
});

// ---------- 页面选区 ----------

/** 打开弹窗时网页上选中的文字（选区在 iframe 里也能取到）。 */
async function selectionFromPage() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !isTranslatableUrl(tab.url)) return '';
    const res = await sendToTab(tab.id, MSG.SELECTION_GET, {}, { frameId: null });
    return res?.ok ? String(res.data?.text || '') : '';
  } catch {
    return '';
  }
}

// ---------- 接线 ----------

const onType = debounce(() => void search(input.value), SEARCH_DELAY);

input.addEventListener('input', () => {
  paintClear();
  onType();
});
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    onType.flush();
  } else if (event.key === 'Escape' && input.value) {
    event.preventDefault();
    clear();
  }
});
clearButton.addEventListener('mousedown', (event) => event.preventDefault());
clearButton.addEventListener('click', clear);
document.getElementById('open-settings')?.addEventListener('click', () => chrome.runtime.openOptionsPage());
document.getElementById('open-workbench')?.addEventListener('click', () => {
  // 输入框里有内容就带上它，没有就带上网页上的选区（长段落不进输入框，但会整体带进面板）
  const text = input.value.trim() || pageSelection;
  void send(MSG.WORKBENCH_OPEN, { text }).then(
    () => window.close(),
    (err) => result.replaceChildren(h('div', { class: 'error', role: 'alert' }, `打不开翻译面板：${err.message}`)),
  );
});

input.focus();
// 输入框为空：先摆上生词本（下面若带入选区并查询，会替换掉它）
void renderVocab();
pageSelection = await selectionFromPage();
// 用户已经开始输入就不打扰
if (pageSelection && !searched && !input.value) {
  input.value = pageSelection.length > PREFILL_MAX_CHARS ? '' : pageSelection;
  paintClear();
  if (input.value) void search(input.value);
}
