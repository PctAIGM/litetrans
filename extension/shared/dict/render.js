/**
 * 词典条目的渲染，弹窗和页面内卡片共用。只管条目内容，外层容器、工具栏各自处理。
 * 样式变量 `--lt-*` 在 ENTRY_CSS 里从宿主的 `--primary` 等变量取值（带兜底）。
 */

import { h } from '../../pages/common/ui.js';
import { dictionaryLabel } from './index.js';

/** @typedef {import('./entry.js').DictEntry} DictEntry */
/** @typedef {{ speak: (params: { text: string, lang?: string, audio?: string | null }) => unknown }} Tts */

export const ENTRY_CSS = `
:host, :root {
  --lt-primary: var(--primary, #4f6bf5);
  --lt-muted: var(--muted, var(--text-muted, #69707f));
  --lt-faint: var(--faint, var(--text-faint, #9aa1b1));
  --lt-border: var(--border, #e2e5ee);
  --lt-soft: var(--primary-soft, #ebeffe);
}
.lt-entry { font-size: 13px; line-height: 1.55; }
.lt-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 12px; margin-bottom: 6px; }
.lt-word { font-size: 18px; font-weight: 700; word-break: break-word; }
.lt-phon { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border: none; border-radius: 6px; background: none; color: var(--lt-primary); font-size: 13px; cursor: pointer; white-space: nowrap; flex: none; font-family: inherit; line-height: 18px; }
.lt-phon:hover { background: var(--lt-soft); }
/* 图标必须写死尺寸：没有 width/height 的 <svg> 在不同环境下会被撑大 */
.lt-phon svg, .lt-spk svg, .lt-entry svg { width: 13px; height: 13px; display: block; flex: none; }
.lt-spk { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: none; border-radius: 4px; background: none; color: var(--lt-primary); cursor: pointer; flex: none; font-family: inherit; }
.lt-spk:hover { background: var(--lt-soft); }
.lt-src + .lt-src { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--lt-border); }
.lt-src-head { display: flex; align-items: center; gap: 8px; color: var(--lt-faint); font-size: 11px; margin-bottom: 4px; }
.lt-tag { display: inline-block; font-size: 11px; line-height: 16px; padding: 0 5px; border-radius: 4px; background: var(--lt-soft); color: var(--lt-primary); white-space: nowrap; }
details.lt-src > summary { cursor: pointer; list-style: none; color: var(--lt-faint); font-size: 12px; margin-bottom: 4px; }
details.lt-src > summary::before { content: "▸ "; }
details.lt-src[open] > summary::before { content: "▾ "; }
details.lt-src > summary:hover { color: var(--lt-primary); }
.lt-def { display: flex; gap: 6px; margin: 3px 0; }
.lt-pos { flex: none; min-width: 34px; color: var(--lt-primary); font-style: italic; font-size: 12px; line-height: 20px; }
.lt-mean { flex: 1; min-width: 0; }
.lt-en { color: var(--lt-muted); font-size: 12px; }
.lt-sub { color: var(--lt-faint); font-size: 11px; margin: 6px 0 2px; }
.lt-web { display: flex; gap: 6px; margin: 2px 0; align-items: baseline; flex-wrap: wrap; }
.lt-ex { margin: 6px 0; }
.lt-ex-en { display: flex; gap: 6px; align-items: flex-start; }
.lt-ex-en > span { flex: 1; }
.lt-ex-zh { color: var(--lt-muted); }
.lt-ex-src { color: var(--lt-faint); font-size: 11px; }
.lt-phrs { display: grid; gap: 2px; margin: 2px 0; }
.lt-phr { display: flex; gap: 8px; }
.lt-phr b { font-weight: 600; flex: none; }
.lt-phr span { color: var(--lt-muted); flex: 1; }
.lt-group { margin: 3px 0; }
.lt-group .lt-label, .lt-sub { color: var(--lt-faint); font-size: 11px; margin-right: 6px; }
.lt-infl { margin-top: 6px; color: var(--lt-faint); font-size: 12px; }
.lt-infl b { color: var(--lt-muted); font-weight: 500; }
details.lt-more { margin-top: 6px; }
details.lt-more > summary { cursor: pointer; list-style: none; color: var(--lt-faint); font-size: 12px; }
details.lt-more > summary::before { content: "▸ "; }
details.lt-more[open] > summary::before { content: "▾ "; }
.lt-ety { color: var(--lt-muted); margin-top: 4px; white-space: pre-wrap; font-size: 12px; }
`;

const SPEAKER =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';

/** @returns {Element} */
function speakerIcon() {
  const template = document.createElement('template');
  template.innerHTML = SPEAKER;
  return /** @type {Element} */ (template.content.firstChild);
}

/** 小喇叭按钮。@param {string} label @param {() => void} onClick */
export function speakerButton(label, onClick) {
  return h('button', { type: 'button', class: 'lt-spk', title: label, 'aria-label': label, onclick: onClick }, speakerIcon());
}

/**
 * 单词和音标；音标取第一个给出的词典，点击发音。
 * @param {string} word @param {DictEntry[]} found @param {Tts} tts
 */
export function renderHead(word, found, tts) {
  const pick = (accent) => {
    const entry = found.find((e) => e.phonetics[accent]);
    return entry ? { text: entry.phonetics[accent], audio: entry.audio[accent] } : null;
  };
  const uk = pick('uk');
  const us = pick('us');
  const spoken = found[0]?.word || word;
  const phonetic = (accent, item) =>
    item
      ? h(
          'button',
          { type: 'button', class: 'lt-phon', title: `播放${accent === 'uk' ? '英' : '美'}音`, onclick: () => tts.speak({ text: spoken, lang: 'en', audio: item.audio || null }) },
          speakerIcon(),
          // 文字单独包一层，flex 布局下不会和图标挤在一起换行
          h('span', { class: 'lt-phon-text' }, `${accent === 'uk' ? '英' : '美'} /${item.text}/`),
        )
      : null;
  return h('div', { class: 'lt-head' }, h('span', { class: 'lt-word' }, spoken), phonetic('uk', uk), phonetic('us', us));
}

/**
 * 一个词典的结果。collapsed 为 true 时折叠起来，只显示词典名。
 * @param {DictEntry} entry
 * @param {{ collapsed?: boolean, tts?: Tts }} [options]
 * @returns {Element | null}
 */
export function renderEntry(entry, options = {}) {
  if (!entry?.found) return null;
  const { collapsed = false, tts } = options;
  const parts = [];
  if (entry.tags) parts.push(h('span', { class: 'lt-tag' }, entry.tags));
  if (entry.latencyMs) parts.push(`${entry.latencyMs} ms`);
  const label = dictionaryLabel(entry.source) + (parts.length ? ` · ${parts.map((p) => (typeof p === 'string' ? p : '')).filter(Boolean).join(' ')}` : '');
  const head = collapsed ? h('summary', {}, label) : h('div', { class: 'lt-src-head' }, label);

  const children = [];
  for (const definition of entry.definitions) {
    children.push(
      h(
        'div',
        { class: 'lt-def' },
        definition.pos ? h('span', { class: 'lt-pos' }, definition.pos) : null,
        h(
          'div',
          { class: 'lt-mean' },
          definition.meanings.join('；'),
          definition.english && definition.english !== definition.meanings.join('；') ? h('div', { class: 'lt-en' }, definition.english) : null,
        ),
      ),
    );
  }
  if (entry.web?.length) {
    children.push(
      h('div', { class: 'lt-sub' }, '网络释义'),
      ...entry.web.map((sense) =>
        h(
          'div',
          { class: 'lt-web' },
          h('span', { class: 'lt-mean' }, sense.meaning),
          sense.domains.map((domain) => h('span', { class: 'lt-tag' }, domain)),
        ),
      ),
    );
  }
  for (const example of entry.examples.slice(0, 3)) {
    children.push(
      h(
        'div',
        { class: 'lt-ex' },
        h(
          'div',
          { class: 'lt-ex-en' },
          example.en ? speakerButton('朗读例句', () => tts.speak({ text: example.en, lang: 'en', audio: example.audio || null })) : null,
          h('span', {}, example.en),
          example.source ? h('span', { class: 'lt-ex-src' }, example.source) : null,
        ),
        example.zh ? h('div', { class: 'lt-ex-zh' }, example.zh) : null,
      ),
    );
  }
  if (entry.phrases.length || entry.phraseTranslations?.length) {
    const rows = [
      ...entry.phrases.slice(0, 6),
      ...(entry.phraseTranslations || []).slice(0, 4),
    ];
    children.push(h('div', { class: 'lt-phrs' }, rows.map((p) => h('div', { class: 'lt-phr' }, h('b', {}, p.phrase), h('span', {}, p.meaning)))));
  }
  for (const [label, groups] of /** @type {[string, import('./entry.js').WordGroup[] | undefined][]} */ ([['同近义词', entry.synonyms], ['同根词', entry.derivatives]])) {
    if (!groups?.length) continue;
    children.push(
      h(
        'div',
        { class: 'lt-group' },
        h('span', { class: 'lt-label' }, label),
        groups.map((g) => [g.pos ? `${g.pos} ` : '', g.words.join('、') + (g.meaning ? `（${g.meaning}）` : '')].join('').trim()).join('；'),
      ),
    );
  }
  if (entry.etymology) {
    const details = h('details', { class: 'lt-more' }, h('summary', {}, '词源'));
    details.appendChild(h('div', { class: 'lt-ety' }, entry.etymology));
    children.push(details);
  }
  if (entry.inflections.length) {
    children.push(h('div', { class: 'lt-infl' }, entry.inflections.slice(0, 6).map((f) => [h('b', {}, `${f.name} `), `${f.value}  `]).flat()));
  }

  if (collapsed) {
    const details = h('details', { class: 'lt-src' }, head);
    details.append(...children);
    return details;
  }
  return h('section', { class: 'lt-src' }, head, ...children);
}
