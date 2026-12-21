/**
 * 有道英英释义（`ee` 字段，数据源是 WordNet）。纯英文定义，适合确认词的准确含义。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry } from './entry.js';
import { YOUDAO } from './youdao.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

export const YOUDAO_EE = {
  id: 'youdao-ee',
  label: '英英释义（WordNet）',
  endpoint: 'youdao',
  format: 'json',
  hosts: YOUDAO.hosts,
  pageUrl: (word) => `${YOUDAO.pageUrl(word)}#keyfrom=dict2.index.ee`,
  apiUrl: YOUDAO.apiUrl,
  /** @type {(raw: any, word: string) => DictEntry} */
  parse: (raw, word) => parseEnglishEnglish(raw?.ee, word),
};

/**
 * @param {any} ee
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseEnglishEnglish(ee, word) {
  const entry = emptyEntry(YOUDAO_EE.id, word, YOUDAO_EE.pageUrl(word));
  const data = ee?.word;
  if (!data) return entry;
  entry.phonetics.us = cleanPhonetic(data.phone);
  for (const tr of data.trs || []) {
    const meanings = (tr.tr || []).map((t) => cleanHtmlText(t?.l?.i)).filter(Boolean);
    if (meanings.length) entry.definitions.push({ pos: cleanHtmlText(tr.pos), meanings });
  }
  entry.found = entry.definitions.length > 0;
  return entry;
}
