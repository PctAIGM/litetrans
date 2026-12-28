import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ENTRIES,
  VOCAB_KEY,
  createVocabBook,
  glossOf,
  normalizeVocab,
  rankVocab,
  recordLookup,
} from '../extension/shared/vocab.js';

/** 和 chrome.storage 一样：读出来的是副本，改了不会写回去。 */
function memoryStorage() {
  const store = {};
  return {
    store,
    get: async (key) => ({ [key]: structuredClone(store[key]) }),
    set: async (items) => Object.assign(store, structuredClone(items)),
  };
}

test('生词本：查得多的在前，次数相同的最近查的在前', () => {
  const ranked = rankVocab({
    apple: { count: 2, last: 10, gloss: '' },
    hello: { count: 5, last: 1, gloss: '' },
    world: { count: 2, last: 30, gloss: '' },
    zebra: { count: 2, last: 20, gloss: '' },
  });
  assert.deepEqual(ranked.map(([word]) => word), ['hello', 'world', 'zebra', 'apple']);
  assert.deepEqual(rankVocab({}), []);
});

test('生词本：查一次记一次，释义预览有新的才换，大小写和标点归一', async () => {
  const storage = memoryStorage();
  let time = 1000;
  const book = createVocabBook({ storage, now: () => time });

  assert.deepEqual(await book.list(), [], '还没查过词时清单为空');
  await book.record('  Hello ');
  await book.record('hello');
  time = 2000;
  await book.record('“Hello,”', 'int. 你好；喂');
  assert.deepEqual(await book.list(), [['hello', { count: 3, last: 2000, gloss: 'int. 你好；喂' }]]);
  assert.deepEqual(storage.store[VOCAB_KEY], { hello: { count: 3, last: 2000, gloss: 'int. 你好；喂' } });

  // 这次词典没给释义：保留原来的预览
  time = 3000;
  await book.record('hello', '');
  assert.equal((await book.list())[0][1].gloss, 'int. 你好；喂');

  // 空词不记
  await book.record('   ');
  assert.equal((await book.list()).length, 1);
});

test('生词本：同时查完的几个词不丢计数（写入排队）', async () => {
  const storage = memoryStorage();
  const book = createVocabBook({ storage, now: () => 1 });
  await Promise.all([book.record('hello'), book.record('hello'), book.record('hello'), book.record('world'), book.record('hello')]);
  const words = Object.fromEntries(await book.list());
  assert.deepEqual(words, { hello: { count: 4, last: 1, gloss: '' }, world: { count: 1, last: 1, gloss: '' } });
  assert.deepEqual(storage.store[VOCAB_KEY], words, '存储里的和清单一致');
});

test('生词本：移除、清空', async () => {
  const storage = memoryStorage();
  const book = createVocabBook({ storage, now: () => 1 });
  await book.record('hello');
  await book.record('world');
  await book.remove('HELLO');
  assert.deepEqual((await book.list()).map(([word]) => word), ['world']);
  await book.remove('not-there');
  assert.equal((await book.list()).length, 1);
  await book.clear();
  assert.deepEqual(await book.list(), []);
  assert.deepEqual(storage.store[VOCAB_KEY], {}, '清空后存储里是空清单');
});

test('生词本：读出来的坏数据被丢掉，一次写入失败不挡住后面的', async () => {
  const storage = memoryStorage();
  storage.store[VOCAB_KEY] = {
    hello: { count: 2, last: 5, gloss: '你好' },
    broken: { count: 0, last: 5 },
    'no-count': { last: 5 },
    negative: { count: -3 },
    fractional: { count: '2.7', last: 'x' },
    junk: 'hello',
    nothing: null,
  };
  assert.deepEqual(normalizeVocab(storage.store[VOCAB_KEY]), {
    hello: { count: 2, last: 5, gloss: '你好' },
    fractional: { count: 2, last: 0, gloss: '' },
  });
  assert.deepEqual(normalizeVocab(null), {});
  assert.deepEqual(normalizeVocab([1, 2]), {});

  let fail = true;
  const flaky = {
    get: async (key) => ({ [key]: structuredClone(storage.store[key]) }),
    set: async (items) => {
      if (fail) {
        fail = false;
        throw new Error('quota');
      }
      Object.assign(storage.store, structuredClone(items));
    },
  };
  const book = createVocabBook({ storage: flaky, now: () => 9 });
  await assert.rejects(book.record('world'), /quota/);
  await book.record('world');
  // hello 和 fractional 都查过 2 次，hello 最近查过，排在前面
  assert.deepEqual((await book.list()).map(([word, item]) => [word, item.count]), [['hello', 2], ['fractional', 2], ['world', 1]]);
});

test('生词本：超出上限时淘汰查得最少、最久没查的', async () => {
  const storage = memoryStorage();
  let time = 0;
  const book = createVocabBook({ storage, maxEntries: 3, now: () => ++time });
  await book.record('old');
  await book.record('rare');
  await book.record('hot');
  await book.record('hot');
  await book.record('hot');
  await book.record('new');
  // old 和 rare 都只查过一次，old 更久没查：被淘汰
  assert.deepEqual((await book.list()).map(([word]) => word), ['hot', 'new', 'rare']);
  assert.equal(MAX_ENTRIES >= 1000, true);
});

test('释义预览：词性 + 前两条，过长省略', () => {
  const entry = (definitions) => ({ found: true, word: 'x', definitions });
  assert.equal(glossOf(entry([{ pos: 'int.', meanings: ['你好', '喂', '您好'] }])), 'int. 你好；喂');
  assert.equal(glossOf(entry([{ pos: '', meanings: ['苹果'] }])), '苹果');
  assert.equal(glossOf(entry([])), '');
  assert.equal(glossOf(null), '');
  const long = glossOf(entry([{ meanings: ['一'.repeat(100)] }]));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith('…'));
});

test('查词结束后发给后台记录：没查到的不发，后台出错也不抛', async () => {
  const sent = [];
  let reply = { ok: true, data: null };
  globalThis.chrome = { runtime: { sendMessage: async (message) => (sent.push(message), reply) } };
  const found = { found: true, word: 'hello', definitions: [{ pos: 'int.', meanings: ['你好', '喂'] }] };
  await recordLookup(found);
  await recordLookup({ ...found, found: false });
  await recordLookup(null);
  assert.deepEqual(sent, [{ type: 'vocab:record', word: 'hello', gloss: 'int. 你好；喂' }]);

  reply = { ok: false, error: '后台没有返回结果' };
  await recordLookup(found);
  globalThis.chrome.runtime.sendMessage = async () => {
    throw new Error('端口已断开');
  };
  await recordLookup(found);
  assert.equal(sent.length, 2);
});
