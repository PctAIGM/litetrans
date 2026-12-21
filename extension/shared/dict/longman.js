/**
 * 朗文当代词典（ldoceonline.com，解析网页）。英文释义 + 例句，带英/美真人发音。
 * 需要解析网页，所以要在内容脚本或扩展页面里调用。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry, parseHtml, tidyEnglishSentence } from './entry.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

const BASE = 'https://www.ldoceonline.com';

export const LONGMAN = {
  id: 'longman',
  label: '朗文',
  endpoint: 'longman',
  format: 'html',
  hosts: ['www.ldoceonline.com'],
  pageUrl: (word) => `${BASE}/dictionary/${encodeURIComponent(word)}`,
  apiUrl: (word) => `${BASE}/dictionary/${encodeURIComponent(word)}`,
  /** @type {(raw: string, word: string) => DictEntry} */
  parse: (raw, word) => parseLongman(raw, word),
};

const text = (el) => (el ? cleanHtmlText(el.textContent) : '');
/** 直接子元素里 class 以 prefix 开头的那些。 */
function child(el, className) {
  if (!el) return null;
  return Array.from(el.children || []).find((c) => c.classList?.contains(className)) || null;
}

/**
 * 把朗文的音标记法整理成英/美两栏：“/həˈləʊ, he- $ -ˈloʊ/” 表示英音 həˈləʊ（或 heˈləʊ）、
 * 美音把 “he-” 的后半换成 “-ˈloʊ”。英文取第一种读法，美音用带连字符的那种读法的词干拼出来。
 */
export function splitLdocePron(british, american) {
  const full = cleanPhonetic(british).replace(/\s*\$\s*/, ' ').trim();
  const variants = full.split(',').map((s) => s.trim()).filter(Boolean);
  const uk = (variants[0] || '').replace(/-$/, '');
  const tail = String(american || '').trim().replace(/^-/, '');
  let us = '';
  if (tail) {
    const stem = variants.find((v) => v.includes('-'));
    if (stem) us = stem.slice(0, stem.lastIndexOf('-')) + tail;
  }
  return { uk, us };
}

/**
 * @param {string} html
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseLongman(html, word) {
  const entry = emptyEntry(LONGMAN.id, word, LONGMAN.pageUrl(word));
  if (!html || html.length < 200) return entry;
  const doc = parseHtml(html);
  const wanted = word.toLowerCase();
  // 一个页面可能有多个词条（hello / Hello!）：优先取词头和查询词一模一样的，再退而求其次
  const entries = [...doc.querySelectorAll('.ldoceEntry')];
  const headwordOf = (el) => text(el.querySelector('.Head .HWD')).toLowerCase();
  const target =
    entries.find((el) => headwordOf(el) === wanted) ||
    entries.find((el) => headwordOf(el).replace(/[!\s]+$/, '') === wanted);
  if (!target) return entry;

  const head = target.querySelector('.Head');
  const pronCodes = head?.querySelector('.PronCodes');
  const pron = splitLdocePron(text(pronCodes?.querySelector('.PRON')), text(pronCodes?.querySelector('.AMEVARPRON')));
  entry.phonetics.uk = pron.uk;
  entry.phonetics.us = pron.us;
  entry.audio.uk = head?.querySelector('.speaker.brefile')?.getAttribute('data-src-mp3') || undefined;
  entry.audio.us = head?.querySelector('.speaker.amefile')?.getAttribute('data-src-mp3') || undefined;

  const partOfSpeech = [...(head?.querySelectorAll('.POS') || [])].map(text).filter(Boolean).join(', ');
  const grammar = text(head?.querySelector('.GRAM'));
  for (const sense of target.children) {
    if (!sense.classList?.contains('Sense')) continue;
    if (entry.definitions.length >= 5) break;
    const definition = text(child(sense, 'DEF'));
    if (!definition) continue;
    const signpost = text(child(sense, 'SIGNPOST'));
    const senseGrammar = text(child(sense, 'GRAM'));
    entry.definitions.push({
      pos: [partOfSpeech, signpost ? `[${signpost}]` : '', senseGrammar || grammar].filter(Boolean).join(' '),
      meanings: [definition],
    });
    for (const example of sense.children) {
      if (entry.examples.length >= 6) break;
      if (!example.classList?.contains('EXAMPLE')) continue;
      const en = tidyEnglishSentence(text(example));
      if (en) entry.examples.push({ en, audio: example.querySelector('.speaker')?.getAttribute('data-src-mp3') || undefined });
    }
  }
  entry.found = entry.definitions.length > 0;
  entry.examples = entry.examples.slice(0, 4);
  return entry;
}
