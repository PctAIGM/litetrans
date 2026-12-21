/**
 * 海词（dict.cn，解析网页）。详尽释义按词性分得很细，还有双解释义和例句。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry, parseHtml, tidyEnglishSentence } from './entry.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

const BASE = 'https://dict.cn';

export const DICTCN = {
  id: 'dictcn',
  label: '海词',
  endpoint: 'dictcn',
  format: 'html',
  hosts: ['dict.cn'],
  pageUrl: (word) => `${BASE}/${encodeURIComponent(word)}`,
  apiUrl: (word) => `${BASE}/${encodeURIComponent(word)}`,
  /** @type {(raw: string, word: string) => DictEntry} */
  parse: (raw, word) => parseDictcn(raw, word),
};

const text = (el) => (el ? cleanHtmlText(el.textContent) : '');

/** 「Hello, it's me.<br>喂，是我呀。」→ 英文在第一个换行前，中文在后。 */
function splitExample(li) {
  let en = '';
  let zh = '';
  let seenBreak = false;
  for (const node of li.childNodes) {
    const value = node.nodeType === 3 ? node.nodeValue || '' : node.nodeName === 'BR' ? null : text(node);
    if (value === null) {
      if (en.trim()) seenBreak = true;
      continue;
    }
    if (seenBreak) zh += value;
    else en += value;
  }
  return { en: tidyEnglishSentence(en), zh: cleanHtmlText(zh) };
}

/**
 * @param {string} html
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseDictcn(html, word) {
  const entry = emptyEntry(DICTCN.id, word, DICTCN.pageUrl(word));
  if (!html || html.length < 200) return entry;
  const doc = parseHtml(html);
  const keyword = text(doc.querySelector('h1.keyword'));
  if (!keyword || keyword.toLowerCase() !== word.toLowerCase()) return entry;

  for (const row of doc.querySelectorAll('.phonetic span')) {
    const match = text(row).match(/^(英|美)\s*\[(.+?)\]/);
    if (!match) continue;
    const phonetic = cleanPhonetic(match[2]);
    if (phonetic) entry.phonetics[/^美/.test(match[1]) ? 'us' : 'uk'] = phonetic;
  }

  // 详尽释义：词性一行，后面跟着释义列表
  const detail = doc.querySelector('.layout.detail');
  if (detail) {
    let pos = '';
    for (const node of detail.children) {
      if (node.tagName === 'SPAN') pos = text(node);
      else if (node.tagName === 'OL') {
        const meanings = [...node.querySelectorAll('li')].map(text).filter(Boolean);
        if (meanings.length) entry.definitions.push({ pos, meanings });
      }
    }
  }
  if (!entry.definitions.length) {
    for (const li of doc.querySelectorAll('.basic .dict-basic-ul li')) {
      const meaning = text(li.querySelector('strong'));
      if (meaning) entry.definitions.push({ pos: text(li.querySelector('span')), meanings: [meaning] });
    }
  }
  entry.found = entry.definitions.length > 0;

  // 双解释义：中文 + 英文对照
  const dual = doc.querySelector('.layout.dual');
  if (dual) {
    const groups = [];
    let pos = '';
    for (const node of dual.children) {
      if (node.tagName === 'SPAN') pos = text(node);
      else if (node.tagName === 'OL') {
        const meanings = [...node.querySelectorAll('li')].map((li) => {
          const chinese = text(li.querySelector('strong'));
          const english = text(li).replace(chinese, '').trim();
          return [chinese, english].filter(Boolean).join(' ｜ ');
        });
        if (meanings.length) groups.push({ pos: `${pos} 双解`.trim(), meanings });
      }
    }
    entry.definitions.push(...groups);
  }

  for (const label of doc.querySelectorAll('.shape label')) {
    const value = text(label.nextElementSibling);
    if (value) entry.inflections.push({ name: text(label).replace(/[:：]$/, ''), value });
  }
  for (const li of doc.querySelectorAll('.layout.sort ol li')) {
    if (entry.examples.length >= 3) break;
    const example = splitExample(li);
    if (example.en) entry.examples.push(example);
  }
  return entry;
}
