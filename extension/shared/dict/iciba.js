/**
 * 金山词霸（iciba.com，解析网页）。服务端渲染的简明词典 + 实用场景例句。
 * 页面用的是 CSS Modules，类名带哈希后缀，所以按“类名前缀”匹配（Mean_part__xxx）。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry, parseHtml, tidyEnglishSentence } from './entry.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

const BASE = 'https://www.iciba.com';

export const ICIBA = {
  id: 'iciba',
  label: '金山词霸',
  endpoint: 'iciba',
  format: 'html',
  hosts: ['www.iciba.com'],
  pageUrl: (word) => `${BASE}/word?w=${encodeURIComponent(word)}`,
  apiUrl: (word) => `${BASE}/word?w=${encodeURIComponent(word)}`,
  /** @type {(raw: string, word: string) => DictEntry} */
  parse: (raw, word) => parseIciba(raw, word),
};

const text = (el) => (el ? cleanHtmlText(el.textContent) : '');
const PREFIX = (name) => `[class^="${name}"]`;

/**
 * @param {string} html
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseIciba(html, word) {
  const entry = emptyEntry(ICIBA.id, word, ICIBA.pageUrl(word));
  if (!html || html.length < 200) return entry;
  const doc = parseHtml(html);
  const headword = text(doc.querySelector(PREFIX('Mean_word__')));
  if (!headword || headword.toLowerCase() !== word.toLowerCase()) return entry;

  for (const row of doc.querySelectorAll(`${PREFIX('Mean_symbols__')} li`)) {
    const match = text(row).match(/^(英|美)\s*\[(.+?)\]/);
    if (!match) continue;
    const phonetic = cleanPhonetic(match[2]);
    if (phonetic) entry.phonetics[/^美/.test(match[1]) ? 'us' : 'uk'] = phonetic;
  }
  entry.tags = text(doc.querySelector(PREFIX('Mean_tag__'))) || undefined;

  for (const item of doc.querySelectorAll(`${PREFIX('Mean_part__')} li`)) {
    const pos = text(item.querySelector('i'));
    const meanings = [...item.querySelectorAll('span')]
      .map((span) => text(span).replace(/[;；,\s]+$/, ''))
      .filter(Boolean);
    if (meanings.length) entry.definitions.push({ pos, meanings });
  }
  entry.found = entry.definitions.length > 0;

  for (const sentence of doc.querySelectorAll(PREFIX('NormalSentence_sentence__'))) {
    if (entry.examples.length >= 3) break;
    const en = tidyEnglishSentence(text(sentence.querySelector(PREFIX('NormalSentence_en__'))));
    if (!en) continue;
    entry.examples.push({
      en,
      zh: text(sentence.querySelector(PREFIX('NormalSentence_cn__'))),
      source: text(sentence.querySelector(PREFIX('NormalSentence_from__'))) || undefined,
    });
  }
  return entry;
}
