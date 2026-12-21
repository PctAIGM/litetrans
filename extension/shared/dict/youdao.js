/**
 * 有道词典（jsonapi 接口，返回 JSON）。国内可直连，响应快，作为默认首选。
 *
 * 同一个接口还带着柯林斯、英英释义等数据，分别在 collins.js、youdao-ee.js 里解析，
 * 三者共用同一次请求（见 index.js 的 endpoint 分组）。
 */

import { cleanHtmlText } from '../text.js';
import { cleanPhonetic, emptyEntry, groupDefinitions } from './entry.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

const BASE = 'https://dict.youdao.com';

export const YOUDAO = {
  id: 'youdao',
  label: '有道词典',
  endpoint: 'youdao',
  format: 'json',
  hosts: ['dict.youdao.com'],
  pageUrl: (word) => `${BASE}/w/${encodeURIComponent(word)}`,
  apiUrl: (word) => `${BASE}/jsonapi?q=${encodeURIComponent(word)}&le=eng`,
  /** 真人发音：type=1 英音，type=2 美音。 */
  audioUrl: (word, accent) => `${BASE}/dictvoice?audio=${encodeURIComponent(word)}&type=${accent === 'uk' ? 1 : 2}`,
  /** @type {(raw: any, word: string) => DictEntry} */
  parse: (raw, word) => parseYoudao(raw, word),
};

/**
 * @param {any} json
 * @param {string} word
 * @returns {DictEntry}
 */
export function parseYoudao(json, word) {
  const entry = emptyEntry(YOUDAO.id, word, YOUDAO.pageUrl(word));
  if (!json || typeof json !== 'object') return entry;

  const w = json.ec?.word?.[0];
  const simple = json.simple?.word?.[0];
  entry.phonetics.uk = cleanPhonetic(w?.ukphone || simple?.ukphone);
  entry.phonetics.us = cleanPhonetic(w?.usphone || simple?.usphone);
  if (entry.phonetics.uk || entry.phonetics.us) {
    entry.audio.uk = YOUDAO.audioUrl(word, 'uk');
    entry.audio.us = YOUDAO.audioUrl(word, 'us');
  }

  if (w) {
    entry.found = true;
    const strings = (w.trs || []).flatMap((t) => (t.tr || []).flatMap((x) => x?.l?.i || []).map(String));
    entry.definitions = groupDefinitions(strings);
    entry.inflections = (w.wfs || [])
      .map((f) => ({ name: cleanHtmlText(f.wf?.name), value: cleanHtmlText(f.wf?.value) }))
      .filter((f) => f.value);
    entry.phrases = (json.phrs?.phrs || [])
      .slice(0, 6)
      .map((p) => ({
        phrase: cleanHtmlText(p.phr?.headword?.l?.i),
        meaning: (p.phr?.trs || []).map((t) => cleanHtmlText(t.tr?.l?.i)).filter(Boolean).join('；'),
      }))
      .filter((p) => p.phrase);

    // 网络释义：短语、专业词在这里才有（按热度排）
    const webItems = json.web_trans?.['web-translation'] || [];
    const same = webItems.find((item) => item['@same'] === 'true' || String(item.key || '').toLowerCase() === word.toLowerCase());
    entry.web = (same?.trans || [])
      .slice()
      .sort((a, b) => (Number(b.support) || 0) - (Number(a.support) || 0))
      .slice(0, 4)
      .map((t) => ({ meaning: cleanHtmlText(t.value), domains: (t.cls?.cl || []).map((d) => cleanHtmlText(d)).filter(Boolean) }))
      .filter((t) => t.meaning);
    entry.phraseTranslations = webItems
      .filter((item) => item !== same)
      .slice(0, 4)
      .map((item) => ({ phrase: cleanHtmlText(item.key), meaning: (item.trans || []).map((t) => cleanHtmlText(t.value)).filter(Boolean).join('；') }))
      .filter((item) => item.phrase && item.meaning);

    entry.synonyms = (json.syno?.synos || [])
      .map((s) => ({ pos: s.syno?.pos || '', words: (s.syno?.ws || []).map((x) => cleanHtmlText(x.w)).filter(Boolean), meaning: cleanHtmlText(s.syno?.tran) }))
      .filter((g) => g.words.length)
      .slice(0, 3);
    entry.derivatives = (json.rel_word?.rels || [])
      .map((r) => ({ pos: r.rel?.pos || '', words: (r.rel?.words || []).map((x) => cleanHtmlText(`${x.word} ${x.tran || ''}`)).filter(Boolean) }))
      .filter((g) => g.words.length)
      .slice(0, 4);
    const etym = json.etym?.etyms;
    const roots = (etym?.en || []).map((e) => cleanHtmlText(e.value)).filter(Boolean)[0];
    const story = (etym?.zh || []).map((e) => cleanHtmlText(e.value)).filter(Boolean)[0];
    entry.etymology = [roots, story].filter(Boolean).join('\n') || undefined;
  }

  // 例句：优先双语例句，不够再用权威例句（只有英文，带出处）
  const pairs = json.blng_sents_part?.['sentence-pair'] || [];
  entry.examples = pairs
    .slice(0, 3)
    .map((p) => ({ en: cleanHtmlText(p['sentence-eng'] || p.sentence), zh: cleanHtmlText(p['sentence-translation']) }))
    .filter((e) => e.en);
  for (const sent of json.auth_sents_part?.sent || []) {
    if (entry.examples.length >= 3) break;
    const en = cleanHtmlText(sent.foreign);
    if (!en || entry.examples.some((e) => e.en === en)) continue;
    entry.examples.push({ en, source: cleanHtmlText(sent.source) });
  }
  return entry;
}
