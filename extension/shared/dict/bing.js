/**
 * 必应词典（clientsearch 接口，返回 HTML）。国内可直连，作为第二来源。
 * 解析需要 DOMParser，所以要在内容脚本或扩展页面里调用。
 */

import { cleanHtmlText, decodeEntities, toAbsoluteUrl } from '../text.js';
import { emptyEntry, tidyEnglishSentence } from './entry.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

const BASE = 'https://cn.bing.com';

export const BING = {
  id: 'bing',
  label: '必应词典',
  format: 'html',
  hosts: ['cn.bing.com'],
  pageUrl: (word) => `${BASE}/dict/search?q=${encodeURIComponent(word)}`,
  apiUrl: (word) =>
    `${BASE}/dict/clientsearch?mkt=zh-CN&setLang=zh&form=BDVEHC&ClientVer=BDDTV3.5.1.4320&q=${encodeURIComponent(word)}`,
  /** @type {(raw: string, word: string) => DictEntry} */
  parse: (raw, word) => parseBing(raw, word),
};

/**
 * @param {string} html
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseBing(html, word) {
  const entry = emptyEntry(BING.id, word, BING.pageUrl(word));
  if (!html || html.length < 50) return entry;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const text = (el) => (el ? cleanHtmlText(el.textContent) : '');

  // 音标与真人发音
  for (const row of doc.querySelectorAll('.client_def_hd_pn_list')) {
    const label = text(row.querySelector('.client_def_hd_pn'));
    const phonetic = (label.match(/\[(.+?)\]/) || [])[1] || '';
    const accent = /^美国|美/.test(label) ? 'us' : /^英国|英/.test(label) ? 'uk' : entry.phonetics.us ? 'uk' : 'us';
    if (phonetic) entry.phonetics[accent] = phonetic;
    const audio = row.querySelector('.client_aud_o[data-pronunciation]')?.getAttribute('data-pronunciation');
    if (audio) entry.audio[accent] = toAbsoluteUrl(decodeEntities(audio), BASE);
  }

  // 基本释义
  const basic = doc.querySelector('#client_def_container');
  for (const bar of basic ? basic.querySelectorAll('.client_def_bar') : []) {
    const pos = text(bar.querySelector('.client_def_title, .client_def_title_web'));
    const content = text(bar.querySelector('.client_def_list_word_content'));
    if (!content) continue;
    entry.definitions.push({ pos, meanings: content.split(/[；;]/).map((s) => s.trim()).filter(Boolean) });
  }
  entry.found = Boolean(text(doc.querySelector('.client_def_hd_hd'))) && entry.definitions.length > 0;

  // 例句：优先「高级英汉」里的例句，没有就取例句列表
  for (const item of doc.querySelectorAll('#clientnlid .examitem')) {
    if (entry.examples.length >= 3) break;
    const en = text(item.querySelector('.examitmeval'));
    const zh = text(item.querySelector('.examitemname'));
    if (en) entry.examples.push({ en: tidyEnglishSentence(en), zh });
  }
  for (const item of doc.querySelectorAll('.client_sentence_list')) {
    if (entry.examples.length >= 3) break;
    const en = text(item.querySelector('.client_sen_en'));
    const zh = text(item.querySelector('.client_sen_cn'));
    if (en) entry.examples.push({ en: tidyEnglishSentence(en), zh });
  }
  return entry;
}
