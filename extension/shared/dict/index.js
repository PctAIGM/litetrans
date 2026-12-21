/**
 * 查词编排：按“接口”分组并行请求（同一接口的多个词典只请求一次）、先到先报、
 * 查不到时按词形还原重查、最后合并成一个条目。
 *
 * 网络请求通过 `fetchText` 注入：扩展里走后台的代理请求（见 shared/fetch.js），测试里给假实现。
 */

import { YOUDAO } from './youdao.js';
import { COLLINS } from './collins.js';
import { YOUDAO_EE } from './youdao-ee.js';
import { BING } from './bing.js';
import { LONGMAN } from './longman.js';
import { ICIBA } from './iciba.js';
import { DICTCN } from './dictcn.js';
import { emptyEntry } from './entry.js';
import { lemmatize } from './lemmatize.js';
import { createLookupCache } from './cache.js';

/** @typedef {import("./entry.js").DictEntry} DictEntry */

/** 全部词典。顺序只用于设置页的列表，实际显示顺序以设置里的 sources 为准。 */
export const DICTIONARIES = [YOUDAO, BING, COLLINS, LONGMAN, ICIBA, DICTCN, YOUDAO_EE];
const BY_ID = new Map(DICTIONARIES.map((d) => [d.id, d]));
/** 接口 → 任一使用它的词典（拿它的请求地址） */
const ENDPOINTS = new Map(DICTIONARIES.map((d) => [d.endpoint, d]));

export function getDictionary(id) {
  return BY_ID.get(id) || null;
}

export function dictionaryLabel(id) {
  return BY_ID.get(id)?.label || id;
}

/**
 * 查一个词。
 * @param {string} word
 * @param {{
 *   sources: string[],
 *   fetchText: (url: string, options: { timeoutMs: number, format: 'json' | 'html' }) => Promise<any>,
 *   timeoutMs?: number,
 *   onResult?: (entry: DictEntry) => void,
 * }} options
 * @returns {Promise<DictEntry>}
 */
export async function lookupWord(word, options) {
  const sources = (options.sources || []).filter((id) => BY_ID.has(id));
  const timeoutMs = options.timeoutMs ?? 6000;

  /** 一个接口请求一次；JSON 接口在这里就解析好（fetchText 给的可能是文本，也可能已经解析过） */
  const queryEndpoint = async (endpoint, term) => {
    const def = /** @type {any} */ (ENDPOINTS.get(endpoint));
    try {
      let raw = await options.fetchText(def.apiUrl(term), { timeoutMs, format: def.format });
      if (def.format === 'json' && typeof raw === 'string') raw = JSON.parse(raw);
      return raw;
    } catch (err) {
      return new Error(err?.message || String(err));
    }
  };

  const parseSource = (id, raw, term, latencyMs) => {
    const dict = /** @type {any} */ (BY_ID.get(id));
    try {
      if (raw instanceof Error) throw raw;
      const entry = dict.parse(raw, term);
      entry.latencyMs = latencyMs;
      return entry;
    } catch (err) {
      const entry = emptyEntry(id, term, dict.pageUrl(term));
      entry.error = err?.message || String(err);
      entry.latencyMs = latencyMs;
      return entry;
    }
  };

  const run = async (term) => {
    const endpoints = [...new Set(sources.map((id) => /** @type {any} */ (BY_ID.get(id)).endpoint))];
    /** @type {Map<string, DictEntry>} */
    const bySource = new Map();
    await Promise.all(
      endpoints.map(async (endpoint) => {
        const started = Date.now();
        const raw = await queryEndpoint(endpoint, term);
        const latencyMs = Date.now() - started;
        // 这个接口一回来，就把挂在它上面的词典按用户的顺序逐个报出去
        for (const id of sources) {
          if (/** @type {any} */ (BY_ID.get(id)).endpoint !== endpoint) continue;
          const entry = parseSource(id, raw, term, latencyMs);
          bySource.set(id, entry);
          options.onResult?.(entry);
        }
      }),
    );
    return sources.map((id) => bySource.get(id)).filter(Boolean);
  };

  let entries = await run(word);
  let lemma;
  if (!entries.some((e) => e.found)) {
    // 原词查不到：可能是屈折形式，取最可能的两个原形各试一次
    for (const candidate of lemmatize(word).slice(0, 2)) {
      const tried = await run(candidate);
      if (tried.some((e) => e.found)) {
        entries = tried;
        lemma = candidate;
        break;
      }
    }
  }
  return mergeEntries(word, entries, lemma);
}

/**
 * 带缓存的查词：短期内查过的词直接给缓存结果（免费词典接口都有调用限额）。
 * @param {string} word
 * @param {Parameters<typeof lookupWord>[1] & { cache?: ReturnType<typeof createLookupCache> }} options
 */
export async function lookupWordCached(word, options) {
  const { cache, ...rest } = options;
  if (cache) {
    const hit = await cache.get(word).catch(() => null);
    if (hit) {
      for (const entry of hit.entries) {
        if (entry.found) options.onResult?.(entry);
      }
      return mergeEntries(word, hit.entries, hit.lemma);
    }
  }
  const merged = await lookupWord(word, rest);
  if (cache && merged.found) await cache.set(word, merged.results || [], merged.lemma).catch(() => {});
  return merged;
}

/**
 * 把多个词典的结果合并成一个条目：按词典顺序以第一个查到的为主，
 * 音标、例句缺失时用其他词典补。
 * @param {string} word
 * @param {DictEntry[]} entries
 * @param {string} [lemma]
 * @returns {DictEntry}
 */
export function mergeEntries(word, entries, lemma) {
  const found = entries.filter((e) => e.found);
  const primary = found[0] || null;
  const lookup = lemma || word;
  const merged = emptyEntry('merged', word, primary ? primary.url : '');
  merged.lemma = lemma;
  merged.found = Boolean(primary);
  merged.lookupWord = lookup;
  merged.sources = found.map((e) => e.source);
  merged.errors = Object.fromEntries(entries.filter((e) => e.error).map((e) => [e.source, /** @type {string} */ (e.error)]));
  merged.latency = Object.fromEntries(entries.filter((e) => e.latencyMs !== undefined).map((e) => [e.source, /** @type {number} */ (e.latencyMs)]));
  merged.results = entries;
  if (!primary) return merged;

  merged.phonetics = { ...primary.phonetics };
  merged.audio = { ...primary.audio };
  for (const entry of found.slice(1)) {
    for (const accent of ['uk', 'us']) {
      if (!merged.phonetics[accent] && entry.phonetics[accent]) {
        merged.phonetics[accent] = entry.phonetics[accent];
        if (entry.audio[accent]) merged.audio[accent] = entry.audio[accent];
      }
    }
  }

  const withDefs = found.find((e) => e.definitions.length);
  merged.definitions = withDefs ? withDefs.definitions.map((d) => ({ ...d, meanings: [...d.meanings] })) : [];
  merged.phrases = primary.phrases.map((p) => ({ ...p }));
  merged.inflections = primary.inflections.map((i) => ({ ...i }));

  const seen = new Set();
  for (const entry of found) {
    for (const example of entry.examples) {
      if (merged.examples.length >= 3) break;
      if (seen.has(example.en)) continue;
      seen.add(example.en);
      merged.examples.push({ ...example });
    }
  }
  return merged;
}

export { createLookupCache };
