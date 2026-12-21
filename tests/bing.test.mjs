import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BingError, createBingTranslator, packSegments, parseTranslateResponse, parseTranslatorPage, splitBatchTranslation, translateSegments } from '../extension/shared/online/bing.js';

const translatorPage = readFileSync(new URL('./fixtures/bing-translator.html', import.meta.url), 'utf8');

const okBody = (text, lang = 'en') => JSON.stringify([{ translations: [{ text, to: 'zh-Hans' }], detectedLanguage: { language: lang, score: 1 } }]);
const response = (status, body) => new Response(body, { status });

test('从翻译页面里取出调用参数', () => {
  assert.deepEqual(parseTranslatorPage(translatorPage), {
    ig: '0123456789ABCDEF0123456789ABCDEF',
    iid: 'translator.5023',
    key: '1700000000000',
    token: 'mock-session-token_for-tests-only',
    ttl: 3600000,
  });
  assert.equal(parseTranslatorPage('<html><body>nothing here</body></html>'), null);
  assert.equal(parseTranslatorPage(''), null);
});

test('解析翻译接口的返回', () => {
  assert.deepEqual(parseTranslateResponse(JSON.parse(okBody('你好')), 200), { text: '你好', detectedLanguage: 'en' });
  assert.throws(() => parseTranslateResponse(null, 429), (err) => err instanceof BingError && err.code === 'LIMIT');
  assert.throws(() => parseTranslateResponse(null, 401), (err) => err.code === 'SESSION');
  assert.throws(() => parseTranslateResponse(null, 403), (err) => err.code === 'SESSION');
  assert.throws(() => parseTranslateResponse(null, 503), (err) => err.code === 'NETWORK');
  // 参数过期：HTTP 仍是 200，错误在正文里
  assert.throws(() => parseTranslateResponse([{ statusCode: 400, errorMessage: 'token expired' }], 200), (err) => err.code === 'SESSION');
  assert.throws(() => parseTranslateResponse({ statusCode: 401 }, 200), (err) => err.code === 'SESSION');
  assert.throws(() => parseTranslateResponse({ foo: 1 }, 200), (err) => err.code === 'PARSE');
  assert.throws(() => parseTranslateResponse('<html>blocked</html>', 200), (err) => err.code === 'PARSE');
});

/** 记录请求的假 fetch。@param {(url: string, init: any) => Response | Promise<Response>} respond */
function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  };
  return { calls, fetchImpl };
}

test('翻译器：先取页面参数再调接口，会话参数复用', async () => {
  let page = 0;
  const { calls, fetchImpl } = fakeFetch((url, init) => {
    if (url.endsWith('/translator')) {
      page++;
      return response(200, translatorPage);
    }
    const body = new URLSearchParams(init.body);
    return response(200, okBody(`[${body.get('text')}]`, 'zh-Hans'));
  });
  const translator = createBingTranslator({ fetch: fetchImpl });
  const first = await translator.translate('hello', { to: 'zh-Hans' });
  const second = await translator.translate('world', { to: 'zh-Hans' });
  assert.deepEqual(first, { text: '[hello]', detectedLanguage: 'zh-Hans' });
  assert.equal(second.text, '[world]');
  assert.equal(page, 1, '会话参数只取一次');
  assert.equal(calls.length, 3);
  const post = calls[1];
  assert.ok(post.url.startsWith('https://www.bing.com/ttranslatev3?isVertical=1&IG=0123456789ABCDEF0123456789ABCDEF&IID=translator.5023'));
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.credentials, 'include', '带上浏览器里的 cookie');
  const form = new URLSearchParams(post.init.body);
  assert.equal(form.get('fromLang'), 'auto-detect');
  assert.equal(form.get('to'), 'zh-Hans');
  assert.equal(form.get('text'), 'hello');
  assert.equal(form.get('token'), 'mock-session-token_for-tests-only');
  assert.equal(form.get('key'), '1700000000000');
  // 空文本不发请求；没给目标语言报错
  assert.deepEqual(await translator.translate('   ', { to: 'zh-Hans' }), { text: '', detectedLanguage: '' });
  assert.equal(calls.length, 3);
  await assert.rejects(translator.translate('x', {}), (err) => err instanceof BingError && err.code === 'PARSE');
});

test('并发翻译共享初始化，失败后可再次获取会话', async () => {
  let pages = 0;
  const { fetchImpl } = fakeFetch((url) => {
    if (url.endsWith('/translator')) return ++pages === 1 ? response(503, '') : response(200, translatorPage);
    return response(200, okBody('你好'));
  });
  const translator = createBingTranslator({ fetch: fetchImpl });
  const batch = () => Promise.allSettled(['one', 'two', 'three'].map(text => translator.translate(text, { to: 'zh-Hans' })));
  assert.ok((await batch()).every(r => r.status === 'rejected'));
  assert.equal(pages, 1);
  assert.ok((await batch()).every(r => r.status === 'fulfilled'));
  assert.equal(pages, 2);
});

test('翻译器：参数被拒后刷新会话重试一次', async () => {
  let page = 0;
  let rejected = 0;
  const { fetchImpl } = fakeFetch((url, init) => {
    if (url.endsWith('/translator')) return response(200, page++ === 0 ? translatorPage : translatorPage.replace('1700000000000', '999'));
    if (rejected++ === 0) return response(200, JSON.stringify([{ statusCode: 400, errorMessage: 'expired' }]));
    return response(200, okBody('你好'));
  });
  const translator = createBingTranslator({ fetch: fetchImpl });
  const result = await translator.translate('hello', { to: 'zh-Hans' });
  assert.equal(result.text, '你好');
  assert.equal(page, 2, '重新取了一次页面参数');
  assert.equal(rejected, 2);
});

test('翻译器：页面取不到参数、网络不通、取消', async () => {
  const broken = createBingTranslator({
    fetch: async () => response(200, '<html>changed</html>'),
  });
  await assert.rejects(broken.translate('x', { to: 'zh-Hans' }), (err) => err.code === 'PARSE');

  const offline = createBingTranslator({
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  });
  await assert.rejects(offline.translate('x', { to: 'zh-Hans' }), (err) => err.code === 'NETWORK' && /连不上必应翻译/.test(err.message));

  const slow = createBingTranslator({
    fetch: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    timeoutMs: 20,
  });
  await assert.rejects(slow.translate('x', { to: 'zh-Hans' }), (err) => err.code === 'NETWORK');

  const controller = new AbortController();
  const abortable = createBingTranslator({
    fetch: async (url, init) => {
      if (url.endsWith('/translator')) return response(200, translatorPage);
      controller.abort();
      init.signal.throwIfAborted();
      return response(200, okBody('x'));
    },
  });
  await assert.rejects(abortable.translate('x', { to: 'zh-Hans', signal: controller.signal }), (err) => err.code === 'ABORTED');
});

/**
 * 模拟必应接口：多段文本（空行隔开）按空行切开逐段处理再拼回。
 * @param {{ fail?: (part: string) => boolean, limited?: (part: string, attempt: number) => boolean, misalign?: boolean }} [options]
 */
function fakeTranslate({ fail = () => false, limited = () => false, misalign = false } = {}) {
  const attempts = new Map();
  const calls = [];
  const translate = async (text) => {
    calls.push(text);
    const parts = text.split('\n\n');
    const out = [];
    for (const part of parts) {
      const count = (attempts.get(part) || 0) + 1;
      attempts.set(part, count);
      if (limited(part, count)) throw new BingError('LIMIT', 'slow down');
      if (fail(part)) throw new BingError('NETWORK', 'boom');
      out.push(`<${part}>`);
    }
    // 模拟接口没按空行对齐：几段被并成一段
    if (misalign && parts.length > 1) return { text: out.join(' '), detectedLanguage: 'en' };
    return { text: out.join('\n\n'), detectedLanguage: 'en' };
  };
  return { translate, calls, attempts };
}

const collect = async (translate, options) => {
  const events = [];
  for await (const event of translateSegments({ translate }, { to: 'zh-Hans', ...options })) events.push(event);
  return events;
};

test('打包：相邻几段合成一次请求，含空行的段和超长段单独请求', () => {
  assert.deepEqual(packSegments(['a', 'b', 'c']).map((b) => b.map((i) => i.text)), [['a', 'b', 'c']]);
  const eleven = Array.from({ length: 11 }, (_, i) => `s${i}`);
  assert.deepEqual(packSegments(eleven).map((b) => b.length), [10, 1]);
  // 单段的下标要对得上输入顺序
  assert.deepEqual(packSegments(['x', 'line1\n\nline2', 'y']).map((b) => b.map((i) => i.index)), [[0], [1], [2]]);
  assert.deepEqual(packSegments(['x'.repeat(801), 'short']).map((b) => b.map((i) => i.text.length)), [[801], [5]]);
  // 字数上限：每批不超过 800 字
  const chunks = Array.from({ length: 10 }, () => 'w'.repeat(300));
  assert.ok(packSegments(chunks).every((batch) => batch.reduce((sum, item) => sum + item.text.length, 0) <= 800));
  assert.deepEqual(packSegments(chunks).map((b) => b.length), [2, 2, 2, 2, 2]);
  assert.deepEqual(packSegments([]), []);
});

test('按空行切开多段译文：段数对不上返回 null', () => {
  assert.deepEqual(splitBatchTranslation('你好\n\n世界\n\n再见', 3), ['你好', '世界', '再见']);
  assert.deepEqual(splitBatchTranslation('  你好 \n\n\n 世界 ', 2), ['你好', '世界']);
  assert.equal(splitBatchTranslation('你好\n世界', 2), null);
  assert.equal(splitBatchTranslation('你好\n\n世界\n\n再见', 2), null);
});

test('多段翻译：几段一次请求、按段报出、最后给完整结果；空输入直接给空结果', async () => {
  const { translate, calls } = fakeTranslate();
  const events = await collect(translate, { segments: ['a', 'b', 'c'], concurrency: 3 });
  assert.deepEqual(events.at(-1), { type: 'result', results: ['<a>', '<b>', '<c>'] });
  assert.equal(calls.length, 1, '三段短文字应当合成一次请求');
  assert.equal(calls[0], 'a\n\nb\n\nc');
  assert.deepEqual(events.filter((e) => e.type === 'item').map((e) => [e.index, e.text]), [[0, '<a>'], [1, '<b>'], [2, '<c>']]);
  assert.deepEqual(events.filter((e) => e.type === 'progress').map((e) => e.done), [3]);
  // 段多的时候分成几次请求，并发受 concurrency 限制，结果仍按输入顺序
  const many = Array.from({ length: 25 }, (_, i) => `s${i}`);
  const second = await collect(translate, { segments: many, concurrency: 2 });
  assert.deepEqual(second.at(-1).results, many.map((s) => `<${s}>`));
  assert.equal(calls.length, 1 + 3, '25 段分成 3 次请求');
  const empty = await collect(translate, { segments: [] });
  assert.deepEqual(empty, [{ type: 'result', results: [] }]);
});

test('多段翻译：某批失败时这批保留原文，其他批不受影响', async () => {
  const { translate, calls } = fakeTranslate({ fail: (part) => part === 'bad' });
  // 前 10 段一批；bad、x 一批（整批失败，保留原文）
  const segments = [...Array.from({ length: 10 }, (_, i) => `s${i}`), 'bad', 'x'];
  const events = await collect(translate, { segments, concurrency: 3, backoffMs: 1 });
  assert.deepEqual(events.at(-1).results, [...segments.slice(0, 10).map((s) => `<${s}>`), 'bad', 'x']);
  assert.equal(calls.length, 2);
});

test('多段翻译：返回没按空行对齐时退回逐段请求', async () => {
  const { translate, calls } = fakeTranslate({ misalign: true });
  const events = await collect(translate, { segments: ['a', 'b'], concurrency: 1 });
  assert.deepEqual(events.at(-1).results, ['<a>', '<b>']);
  assert.deepEqual(calls, ['a\n\nb', 'a', 'b']);
});

test('多段翻译：被限流的请求等一会儿会重试，不丢', async () => {
  const { translate, attempts } = fakeTranslate({ limited: (part, count) => part === 'limited' && count <= 2 });
  const events = await collect(translate, { segments: ['limited', 'x'], concurrency: 1, backoffMs: 5 });
  assert.deepEqual(events.at(-1).results, ['<limited>', '<x>']);
  assert.equal(attempts.get('limited'), 3);
});
