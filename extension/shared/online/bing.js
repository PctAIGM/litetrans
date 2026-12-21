/**
 * 必应网页翻译：免费、不用登录、不用密钥、不用下载语言包。
 *
 * 调用前要先取一次翻译页面里的防滥用参数（IG / IID / key / token），这一步有跨域限制，
 * 所以这个模块只在后台 Service Worker 里跑，页面和内容脚本通过消息用它。
 */

const TRANSLATOR_URL = 'https://www.bing.com/translator';
const API_URL = 'https://www.bing.com/ttranslatev3';
/** 参数有效期（页面里给的），提前一分钟视为过期 */
const DEFAULT_TTL = 3600 * 1000;

export class BingError extends Error {
  /**
   * @param {'NETWORK' | 'PARSE' | 'SESSION' | 'LIMIT' | 'ABORTED'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'BingError';
    this.code = code;
  }
}

/**
 * 从翻译页面里取出调用接口需要的参数。
 * @param {string} html
 * @returns {{ ig: string, iid: string, key: string, token: string, ttl: number } | null}
 */
export function parseTranslatorPage(html) {
  const source = String(html || '');
  // 真实页面是 _G={"IG":"…"}（JSON 写法），兼容 IG:"…" 的写法
  const ig = source.match(/"?IG"?\s*[:=]\s*"([A-Za-z0-9]+)"/)?.[1];
  const iid = source.match(/data-iid="(translator\.\d+)"/)?.[1];
  const params = source.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),\s*"([^"]+)",\s*(\d+)\]/);
  if (!ig || !iid || !params) return null;
  const ttl = Number(params[3]);
  return { ig, iid, key: params[1], token: params[2], ttl: Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_TTL };
}

/**
 * 解析接口返回。成功给出 `{ text, detectedLanguage }`；参数过期等问题抛 `BingError('SESSION')`。
 * @param {any} data
 * @param {number} status
 */
export function parseTranslateResponse(data, status) {
  if (status === 429) throw new BingError('LIMIT', '必应翻译请求过于频繁，请稍后再试');
  if (status === 401 || status === 403) throw new BingError('SESSION', '必应翻译参数已过期');
  if (status < 200 || status >= 300) throw new BingError('NETWORK', `必应翻译返回 HTTP ${status}`);
  if (Array.isArray(data)) {
    const first = data[0];
    if (first && Array.isArray(first.translations) && typeof first.translations[0]?.text === 'string') {
      return {
        text: first.translations[0].text,
        detectedLanguage: first.detectedLanguage?.language || '',
      };
    }
    if (first && first.statusCode && first.statusCode !== 200) {
      // 参数过期时接口仍返回 200，错误在正文里
      throw new BingError('SESSION', `必应翻译拒绝了请求（${first.statusCode}${first.errorMessage ? `：${first.errorMessage}` : ''}）`);
    }
  }
  if (data && typeof data === 'object' && data.statusCode && data.statusCode !== 200) {
    throw new BingError('SESSION', `必应翻译拒绝了请求（${data.statusCode}）`);
  }
  throw new BingError('PARSE', '没看懂必应翻译的返回');
}

/**
 * 创建翻译器。会话参数按需获取并缓存，过期或被拒后自动重新获取。
 * @param {{ fetch?: typeof fetch, now?: () => number, timeoutMs?: number }} [options]
 */
export function createBingTranslator({ fetch: fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 20000 } = {}) {
  /** @type {{ ig: string, iid: string, key: string, token: string, expiresAt: number } | null} */
  let session = null;

  const withTimeout = (signal) => (signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));

  // 首屏多批并发时共用一次初始化。失败后清除 Promise，下次可重试。
  let pendingSession = null;
  async function ensureSession(rejected = null) {
    if (session && session !== rejected && session.expiresAt > now() + 60 * 1000) return session;
    if (!pendingSession) {
      session = null;
      pendingSession = loadSession().finally(() => { pendingSession = null; });
    }
    return pendingSession;
  }

  async function loadSession() {
    let response;
    try {
      response = await fetchImpl(TRANSLATOR_URL, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new BingError('NETWORK', `连不上必应翻译（${err?.message || err}）`);
    }
    if (!response.ok) throw new BingError('NETWORK', `必应翻译页面返回 HTTP ${response.status}`);
    const parsed = parseTranslatorPage(await response.text());
    if (!parsed) throw new BingError('PARSE', '必应翻译页面结构变了，取不到调用参数');
    session = { ig: parsed.ig, iid: parsed.iid, key: parsed.key, token: parsed.token, expiresAt: now() + parsed.ttl };
    return session;
  }

  /** @returns {Promise<{ text: string, detectedLanguage: string }>} */
  async function requestOnce(text, from, to, current, signal) {
    const body = new URLSearchParams({ fromLang: from, text, to, token: current.token, key: current.key });
    let response;
    try {
      response = await fetchImpl(`${API_URL}?isVertical=1&IG=${current.ig}&IID=${current.iid}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: withTimeout(signal),
      });
    } catch (err) {
      if (signal?.aborted) throw new BingError('ABORTED', '已取消');
      throw new BingError('NETWORK', `必应翻译请求失败（${err?.message || err}）`);
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      // 正文不是 JSON：按状态码处理
    }
    return parseTranslateResponse(data, response.status);
  }

  return {
    /**
     * 翻译一段文字。源语言默认自动识别；返回里带识别到的语言。
     * @param {string} text
     * @param {{ from?: string, to?: string, signal?: AbortSignal }} [params]
     * @returns {Promise<{ text: string, detectedLanguage: string }>}
     */
    async translate(text, { from = 'auto-detect', to = '', signal } = {}) {
      if (!text || !text.trim()) return { text: '', detectedLanguage: '' };
      if (!to) throw new BingError('PARSE', '没有指定目标语言');
      const current = await ensureSession();
      try {
        return await requestOnce(text, from, to, current, signal);
      } catch (err) {
        if (signal?.aborted) throw new BingError('ABORTED', '已取消');
        // 参数过期被拒：刷新一次再来
        if (err instanceof BingError && err.code === 'SESSION') return requestOnce(text, from, to, await ensureSession(current), signal);
        throw err;
      }
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一次请求最多带几段文字（几段拼成一个多段文本发过去，返回再按空行切开） */
export const SEGMENTS_PER_REQUEST = 10;
/** 一次请求最多多少字 */
export const SEGMENT_REQUEST_CHARS = 800;

/**
 * 把要翻的段落打包成几次请求：相邻的几段合成一批（整页翻译提速的关键——必应一次请求能翻多段）。
 * 含空行的段、超长的段单独成批（返回时要按空行切开对齐）。
 * @param {string[]} segments
 * @param {{ maxSegments?: number, maxChars?: number }} [limits]
 * @returns {Array<Array<{ index: number, text: string }>>}
 */
export function packSegments(segments, { maxSegments = SEGMENTS_PER_REQUEST, maxChars = SEGMENT_REQUEST_CHARS } = {}) {
  /** @type {Array<Array<{ index: number, text: string }>>} */
  const batches = [];
  let current = [];
  let chars = 0;
  segments.forEach((raw, index) => {
    const text = String(raw ?? '');
    const alone = /\n\s*\n/.test(text) || text.length > maxChars;
    if (current.length && (alone || current.length >= maxSegments || chars + text.length > maxChars)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    if (alone) {
      batches.push([{ index, text }]);
      return;
    }
    current.push({ index, text });
    chars += text.length;
  });
  if (current.length) batches.push(current);
  return batches;
}

/** 按空行切开返回的多段译文；段数对不上返回 null（调用方退回逐段请求）。 */
export function splitBatchTranslation(text, expected) {
  const parts = String(text ?? '')
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length === expected ? parts : null;
}

/**
 * 并发翻译多段（整页翻译用）。几段拼成一次请求，返回按空行切开对齐；对不上再逐段补。
 * 每段完成就产出 `{ type: 'item', index, text }`（界面可以马上画出来），
 * 过程中产出 `{ type: 'progress', done, total }`，最后产出 `{ type: 'result', results }`，
 * 与输入顺序一一对应；某段失败时保留原文。被限流（HTTP 429）时等一会儿再试，最多 3 次。
 * @param {{ translate: (text: string, params: { to?: string, signal?: AbortSignal }) => Promise<{ text: string }> }} translator
 * @param {{ segments: string[], to: string, signal?: AbortSignal, concurrency?: number, backoffMs?: number }} params
 */
export async function* translateSegments(translator, { segments, to, signal, concurrency = 4, backoffMs = 1500 }) {
  const results = segments.map((s) => String(s ?? ''));
  const total = segments.length;
  if (!total) {
    yield { type: 'result', results };
    return;
  }

  /** 限流就等一会儿再试；其他错误直接抛出 */
  const withLimitRetry = async (text) => {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw new BingError('ABORTED', '已取消');
      try {
        return (await translator.translate(text, { to, signal })).text;
      } catch (err) {
        if (signal?.aborted) throw new BingError('ABORTED', '已取消');
        if (/** @type {any} */ (err)?.code !== 'LIMIT' || attempt >= 3) throw err;
        // 几个并发的一起被限流，错开一点再重试
        await sleep(backoffMs * (attempt + 1) + Math.random() * (backoffMs >> 1));
      }
    }
  };

  /** @param {Array<{ index: number, text: string }>} batch @returns {Promise<Map<number, string>>} */
  const translateBatch = async (batch) => {
    const out = new Map();
    if (batch.length === 1) {
      out.set(batch[0].index, await withLimitRetry(batch[0].text));
      return out;
    }
    const joined = await withLimitRetry(batch.map((item) => item.text).join('\n\n'));
    const parts = splitBatchTranslation(joined, batch.length);
    if (parts) {
      batch.forEach((item, i) => out.set(item.index, parts[i]));
      return out;
    }
    // 必应没按空行对齐（少见）：这一批退回逐段请求
    for (const item of batch) {
      if (signal?.aborted) break;
      out.set(item.index, await withLimitRetry(item.text));
    }
    return out;
  };

  /** @type {any[]} */
  const events = [];
  let wake = null;
  let done = 0;
  let cursor = 0;
  const push = (event) => {
    events.push(event);
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve();
    }
  };

  const batches = packSegments(segments);
  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const batch = batches[cursor++];
      if (!batch) return;
      try {
        const translated = await translateBatch(batch);
        for (const item of batch) {
          const text = translated.get(item.index);
          if (text) {
            results[item.index] = text;
            push({ type: 'item', index: item.index, text });
          }
        }
      } catch {
        // 这一批失败：里面的段落保留原文
      }
      done += batch.length;
      push({ type: 'progress', done, total });
    }
  };

  const all = Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, batches.length)) }, () => worker()));
  all.then(() => push({ type: 'finished' }));

  for (;;) {
    if (events.length) {
      const event = events.shift();
      if (event.type === 'finished') break;
      yield event;
      continue;
    }
    await new Promise((resolve) => {
      wake = resolve;
    });
  }
  await all;
  yield { type: 'result', results };
}
