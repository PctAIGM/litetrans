/**
 * 生词本：记下查过的单词和查过的次数，查得多的排在前面。
 *
 * 数据存在 chrome.storage.local 的单个键里，是本机状态，不参与设置同步（同查词缓存）。
 * 写入一律经后台排队（见 background/index.js）：弹窗和多个网页里的查词可能同时完成，
 * 各自读改写会互相覆盖、丢计数。排序和整理是纯函数，可在 Node 里单测。
 */

import { MSG, send } from './messages.js';
import { dictionaryTerm } from './text.js';

export const VOCAB_KEY = 'vocab';
/** 条目上限，超出时淘汰查得最少、最久没查的 */
export const MAX_ENTRIES = 2000;
/** 释义预览最多留的字数 */
const GLOSS_CHARS = 60;

/**
 * @typedef {{ count: number, last: number, gloss: string }} VocabItem
 */

/**
 * 把存储里的原始数据整理成「单词 → 条目」，丢掉坏条目。
 * @param {any} raw
 * @returns {Record<string, VocabItem>}
 */
export function normalizeVocab(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  /** @type {Record<string, VocabItem>} */
  const out = {};
  for (const [word, item] of Object.entries(raw)) {
    if (!word || !item || typeof item !== 'object') continue;
    const count = Math.floor(Number(item.count));
    if (!(count >= 1)) continue;
    const last = Number(item.last);
    out[word] = { count, last: Number.isFinite(last) ? last : 0, gloss: typeof item.gloss === 'string' ? item.gloss : '' };
  }
  return out;
}

/**
 * 查得多的在前；次数相同的，最近查的在前。
 * @param {Record<string, VocabItem>} words
 * @returns {[string, VocabItem][]}
 */
export function rankVocab(words) {
  return Object.entries(words).sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last);
}

/** 从合并后的词典条目里取一行释义预览：词性 + 前两条释义（分隔方式和卡片里一致）。@param {any} merged */
export function glossOf(merged) {
  const first = merged?.definitions?.[0];
  const text = [first?.pos, (first?.meanings || []).slice(0, 2).join('；')].filter(Boolean).join(' ');
  return text.length > GLOSS_CHARS ? `${text.slice(0, GLOSS_CHARS - 1)}…` : text;
}

/**
 * @param {{
 *   storage: { get: (key: string) => Promise<Record<string, any>>, set: (items: Record<string, any>) => Promise<unknown> },
 *   maxEntries?: number,
 *   now?: () => number,
 * }} params
 */
export function createVocabBook({ storage, maxEntries = MAX_ENTRIES, now = Date.now }) {
  /** 写操作排队执行：并发的读改写会互相覆盖 */
  let queue = Promise.resolve();

  async function load() {
    try {
      return normalizeVocab((await storage.get(VOCAB_KEY))[VOCAB_KEY]);
    } catch {
      return {};
    }
  }

  /** @param {Record<string, VocabItem>} words */
  async function save(words) {
    const kept = Object.fromEntries(rankVocab(words).slice(0, maxEntries));
    await storage.set({ [VOCAB_KEY]: kept });
    return kept;
  }

  /** @param {(words: Record<string, VocabItem>) => Record<string, VocabItem>} mutate */
  function update(mutate) {
    const run = queue.then(async () => save(mutate(await load())));
    // 只排先后：某一次失败不挡住后面的
    queue = run.then(() => undefined, () => undefined);
    return run;
  }

  return {
    /** 按次数排好的清单。@returns {Promise<[string, VocabItem][]>} */
    async list() {
      return rankVocab(await load());
    },
    /**
     * 查过一次：次数加一。带了释义预览就换上，没带（比如这次词典没给释义）保留原来的。
     * @param {string} word
     * @param {string} [gloss]
     * @returns {Promise<Record<string, VocabItem>>}
     */
    record(word, gloss = '') {
      const term = dictionaryTerm(word);
      if (!term) return Promise.resolve({});
      return update((words) => {
        const item = words[term];
        words[term] = { count: (item?.count || 0) + 1, last: now(), gloss: gloss || item?.gloss || '' };
        return words;
      });
    },
    /** @param {string} word */
    remove(word) {
      const term = dictionaryTerm(word);
      return update((words) => {
        delete words[term];
        return words;
      });
    },
    clear() {
      return update(() => ({}));
    },
  };
}

/**
 * 查词结束后记一笔：交给后台串行写入。没查到的词不记（边打字边查的前缀、打错的词大多查不到）。
 * @param {any} merged 合并后的词典条目
 */
export async function recordLookup(merged) {
  if (!merged?.found || !merged.word) return;
  try {
    await send(MSG.VOCAB_RECORD, { word: merged.word, gloss: glossOf(merged) });
  } catch {
    // 生词本是附带功能：记不上不影响查词
  }
}
