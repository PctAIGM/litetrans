/**
 * 柯林斯词典：数据来自有道接口里的 `collins` 字段（英文释义 + 中文翻译 + 例句）。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry, firstChineseIndex } from './entry.js';
import { YOUDAO } from './youdao.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

export const COLLINS = {
  id: 'collins',
  label: '柯林斯',
  endpoint: 'youdao',
  format: 'json',
  hosts: YOUDAO.hosts,
  pageUrl: (word) => `${YOUDAO.pageUrl(word)}#keyfrom=dict2.index.collins`,
  apiUrl: YOUDAO.apiUrl,
  /** @type {(raw: any, word: string) => DictEntry} */
  parse: (raw, word) => parseCollins(raw?.collins, word),
};

/**
 * @param {any} collins
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseCollins(collins, word) {
  const entry = emptyEntry(COLLINS.id, word, COLLINS.pageUrl(word));
  for (const collinsEntry of collins?.collins_entries || []) {
    entry.phonetics.uk = entry.phonetics.uk || cleanPhonetic(collinsEntry.phonetic);
    entry.tags = entry.tags || cleanHtmlText(collinsEntry.basic_entries?.basic_entry?.[0]?.cet);
    for (const group of collinsEntry.entries?.entry || []) {
      for (const item of group.tran_entry || []) {
        // 释义是「英文解释 中文翻译」连在一起的一段，按第一处中文拆开
        const tran = cleanHtmlText(item.tran);
        if (!tran) continue;
        const at = firstChineseIndex(tran);
        const english = at > 0 ? tran.slice(0, at).trim() : '';
        const chinese = at >= 0 ? tran.slice(at).trim() : tran;
        entry.definitions.push({
          pos: [item.pos_entry?.pos, item.pos_entry?.pos_tips].map((s) => cleanHtmlText(s)).filter(Boolean).join(' '),
          meanings: [chinese || tran],
          english: english || undefined,
        });
        for (const sent of item.exam_sents?.sent || []) {
          if (entry.examples.length >= 3) break;
          const en = cleanHtmlText(sent.eng_sent);
          if (en) entry.examples.push({ en, zh: cleanHtmlText(sent.chn_sent) });
        }
      }
    }
  }
  entry.found = entry.definitions.length > 0;
  return entry;
}
