/**
 * 词典条目的统一结构。各词典适配器把自己的响应整理成这个样子。
 *
 * @typedef {{ pos: string, meanings: string[], english?: string }} Definition
 * @typedef {{ en: string, zh?: string, audio?: string, source?: string }} Example
 * @typedef {{ phrase: string, meaning: string }} Phrase
 * @typedef {{ name: string, value: string }} Inflection
 * @typedef {{ meaning: string, domains: string[] }} WebSense
 * @typedef {{ pos: string, words: string[], meaning?: string }} WordGroup
 * @typedef {{
 *   source: string,
 *   word: string,
 *   found: boolean,
 *   lemma?: string,
 *   lookupWord?: string,
 *   phonetics: { uk?: string, us?: string },
 *   audio: { uk?: string, us?: string },
 *   definitions: Definition[],
 *   examples: Example[],
 *   phrases: Phrase[],
 *   inflections: Inflection[],
 *   url: string,
 *   error?: string,
 *   latencyMs?: number,
 *   sources?: string[],
 *   errors?: Record<string, string>,
 *   latency?: Record<string, number>,
 *   tags?: string,
 *   web?: WebSense[],
 *   phraseTranslations?: Phrase[],
 *   synonyms?: WordGroup[],
 *   derivatives?: WordGroup[],
 *   etymology?: string,
 *   results?: DictEntry[],
 * }} DictEntry
 */

import { cleanHtmlText, splitPosMeanings } from '../text.js';

/** @param {string} source @param {string} word @param {string} url @returns {DictEntry} */
export function emptyEntry(source, word, url) {
  return {
    source,
    word,
    found: false,
    phonetics: {},
    audio: {},
    definitions: [],
    examples: [],
    phrases: [],
    inflections: [],
    url,
  };
}

/** 把一段 HTML 解析成文档（HTML 类词典用）。@param {string} html */
export function parseHtml(html) {
  return new DOMParser().parseFromString(String(html || ''), 'text/html');
}

/** 去掉音标两边的斜杠或方括号。 */
export function cleanPhonetic(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^[\[/\s]*(.+?)[\]/\s]*$/);
  return match ? match[1].trim() : '';
}

/** 英文句子里的标点空格规整（必应把每个词拆成了标签，拼回来标点前会多空格）。 */
export function tidyEnglishSentence(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:%])/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

/** 把「int. 喂；你好」这类字符串整理成按词性分组的释义，同词性合并、去重。 */
export function groupDefinitions(strings) {
  const map = new Map();
  for (const raw of strings) {
    const text = cleanHtmlText(raw);
    if (!text) continue;
    const { pos, meanings } = splitPosMeanings(text);
    const key = pos || '';
    if (!map.has(key)) map.set(key, { pos: key, meanings: [] });
    const group = map.get(key);
    for (const meaning of meanings) {
      if (!group.meanings.includes(meaning)) group.meanings.push(meaning);
    }
  }
  return [...map.values()];
}

/** 文本里第一处中文开始的位置；没有中文返回 -1。 */
export function firstChineseIndex(text) {
  const match = String(text || '').match(/[\u3400-\u9fff]/);
  return match ? /** @type {number} */ (match.index) : -1;
}
