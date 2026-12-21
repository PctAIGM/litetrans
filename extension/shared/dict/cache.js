/**
 * 查词结果缓存。有道这类免费接口有调用限额，同一个词短期内不重复请求。
 * 存在 chrome.storage.local 里（各处共用），条目数有上限。
 */

const KEY = 'dict:cache';

/**
 * @param {{ storage: { get: (key: string) => Promise<Record<string, any>>, set: (items: Record<string, any>) => Promise<unknown> }, maxEntries?: number, ttlMs?: number, now?: () => number }} params
 */
export function createLookupCache({ storage, maxEntries = 300, ttlMs = 7 * 24 * 60 * 60 * 1000, now = Date.now }) {
  /** @type {Record<string, { time: number, entries: any[], lemma?: string }> | null} */
  let data = null;

  async function load() {
    if (data) return data;
    try {
      const raw = (await storage.get(KEY))[KEY];
      data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch {
      data = {};
    }
    return data;
  }

  /** 去掉过期的，超出上限时淘汰最久没用的。 */
  function prune(store) {
    for (const word of Object.keys(store)) {
      if (now() - (store[word]?.time || 0) > ttlMs) delete store[word];
    }
    const words = Object.keys(store);
    if (words.length > maxEntries) {
      words.sort((a, b) => (store[a]?.time || 0) - (store[b]?.time || 0));
      for (const word of words.slice(0, words.length - maxEntries)) delete store[word];
    }
  }

  return {
    /** @param {string} word @returns {Promise<{ entries: any[], lemma?: string } | null>} */
    async get(word) {
      const store = await load();
      const hit = store[word];
      if (!hit || !Array.isArray(hit.entries)) return null;
      if (now() - (hit.time || 0) > ttlMs) {
        delete store[word];
        return null;
      }
      return { entries: hit.entries, lemma: hit.lemma };
    },
    /** @param {string} word @param {any[]} entries @param {string} [lemma] */
    async set(word, entries, lemma) {
      const store = await load();
      store[word] = { time: now(), entries, lemma };
      prune(store);
      await storage.set({ [KEY]: store });
    },
    async clear() {
      data = {};
      await storage.set({ [KEY]: {} });
    },
  };
}
