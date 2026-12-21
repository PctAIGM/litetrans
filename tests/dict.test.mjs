import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installDom } from './helpers/dom.mjs';

installDom();

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const youdaoHello = JSON.parse(fixture('youdao-hello.json'));
const youdaoTransformer = JSON.parse(fixture('youdao-transformer.json'));
const bingHtml = fixture('bing-hello.html');

const { parseYoudao } = await import('../extension/shared/dict/youdao.js');
const { parseBing } = await import('../extension/shared/dict/bing.js');
const { parseCollins } = await import('../extension/shared/dict/collins.js');
const { parseEnglishEnglish } = await import('../extension/shared/dict/youdao-ee.js');
const { parseLongman, splitLdocePron } = await import('../extension/shared/dict/longman.js');
const { parseIciba } = await import('../extension/shared/dict/iciba.js');
const { parseDictcn } = await import('../extension/shared/dict/dictcn.js');
const { DICTIONARIES, lookupWord, lookupWordCached, mergeEntries, getDictionary, createLookupCache } = await import('../extension/shared/dict/index.js');

test('解析有道真实响应', () => {
  const entry = parseYoudao(youdaoHello, 'hello');
  assert.equal(entry.found, true);
  assert.equal(entry.phonetics.uk, 'həˈləʊ');
  assert.equal(entry.phonetics.us, 'həˈloʊ');
  assert.equal(entry.audio.us, 'https://dict.youdao.com/dictvoice?audio=hello&type=2');
  const defs = entry.definitions[0];
  assert.equal(defs.pos, 'int.');
  assert.equal(defs.meanings.length, 5);
  assert.equal(defs.meanings[0], '喂，你好（用于问候或打招呼）');
  // 「<非正式>」「<英，旧>」是用法标注，不是 HTML 标签，要保留
  assert.ok(defs.meanings[3].startsWith('<非正式>'));
  assert.ok(defs.meanings[4].startsWith('<英，旧>'));
  assert.equal(entry.examples.length, 3);
  assert.ok(entry.examples[0].en.length > 0);
  assert.ok(entry.examples[0].zh.length > 0);
  assert.ok(entry.phrases.some((p) => p.phrase === 'say hello'));
  assert.ok(entry.inflections.some((i) => i.name === '复数' && i.value === 'hellos'));
});

test('有道：网络释义、同近义词、同根词、词源', () => {
  const entry = parseYoudao(youdaoTransformer, 'transformer');
  assert.ok(entry.definitions[0].meanings[0].includes('变压器'));
  assert.ok(entry.definitions[0].meanings.join('；').includes('Transformer 模型'), '专业释义（人工智能）应当保留');
  assert.ok(entry.web.length >= 1);
  assert.equal(entry.web[0].meaning, '变压器');
  assert.deepEqual(entry.web[0].domains, ['电']);
  assert.ok(entry.synonyms.length >= 1);
  assert.ok(entry.synonyms[0].words.includes('voltage changer'));
  assert.ok(entry.derivatives.flatMap((g) => g.words).some((w) => w.startsWith('transformation')));
  assert.ok(entry.etymology.includes('trans-'));
});

test('有道：查不到的词', () => {
  const entry = parseYoudao({ input: 'zzzzqqq', le: 'eng' }, 'zzzzqqq');
  assert.equal(entry.found, false);
  assert.deepEqual(entry.definitions, []);
  assert.equal(parseYoudao(null, 'x').found, false);
});

test('柯林斯（有道接口里的 collins 字段）：英文释义与中文拆开、带例句和考试标签', () => {
  const entry = parseCollins(youdaoHello.collins, 'hello');
  assert.equal(entry.found, true);
  assert.ok(entry.definitions.length >= 3);
  const first = entry.definitions[0];
  assert.equal(first.pos, 'CONVENTION 习惯表达');
  assert.equal(first.meanings[0], '你好 (打招呼用语)');
  assert.equal(first.english, 'You say "Hello" to someone when you meet them.');
  assert.ok(entry.examples.length >= 1);
  assert.ok(entry.examples[0].zh);
  assert.equal(entry.tags, 'CET4 TEM4');
  assert.equal(parseCollins(undefined, 'x').found, false);
});

test('英英释义（有道接口里的 ee 字段）', () => {
  const entry = parseEnglishEnglish(youdaoTransformer.ee, 'transformer');
  assert.equal(entry.found, true);
  assert.ok(entry.definitions[0].meanings[0].startsWith('an electrical device'));
  assert.equal(parseEnglishEnglish(undefined, 'x').found, false);
});

test('解析必应真实响应', () => {
  const entry = parseBing(bingHtml, 'hello');
  assert.equal(entry.found, true);
  assert.equal(entry.phonetics.us, 'heˈləʊ');
  assert.equal(entry.phonetics.uk, 'həˈləʊ');
  assert.ok(entry.audio.us.startsWith('https://cn.bing.com/'));
  assert.deepEqual(entry.definitions[0], { pos: 'int.', meanings: ['你好', '喂', '您好', '哈喽'] });
  assert.ok(entry.examples.length >= 1);
  for (const example of entry.examples) {
    assert.ok(example.en.length > 0);
    assert.ok(!/[,.!?]\s{2,}/.test(example.en), example.en);
  }
});

test('必应：空响应或没有词条', () => {
  assert.equal(parseBing('', 'x').found, false);
  assert.equal(parseBing('<html><body><div class="client_def_hd_hd">qqqzzz</div></body></html>', 'qqqzzz').found, false);
});

test('朗文：取词头匹配的词条，音标分英美，例句带发音', () => {
  const entry = parseLongman(fixture('longman-hello.html'), 'hello');
  assert.equal(entry.found, true);
  assert.ok(entry.definitions.length >= 2);
  assert.ok(entry.definitions[0].meanings[0].startsWith('used as a greeting'));
  assert.ok(entry.definitions[0].pos.includes('interjection'));
  assert.ok(entry.examples.length >= 2);
  assert.ok(entry.examples[0].audio.includes('exaProns'));
  assert.ok(entry.audio.uk.includes('breProns'));
  assert.ok(entry.audio.us.includes('ameProns'));
  // 页面里有 “Hello!” 和 “hello” 两个词条，查 hello 不能拿到前者
  assert.ok(!entry.definitions.some((d) => d.meanings[0].includes('magazine')));
  // 查不到的词
  assert.equal(parseLongman(fixture('longman-hello.html'), 'zzzz').found, false);
  assert.deepEqual(splitLdocePron('həˈləʊ, he-', '-ˈloʊ'), { uk: 'həˈləʊ', us: 'heˈloʊ' });
  assert.equal(splitLdocePron('ɪkˈsplɔːʃn', '').us, '');
});

test('金山词霸：按类名前缀解析', () => {
  const entry = parseIciba(fixture('iciba-hello.html'), 'hello');
  assert.equal(entry.found, true);
  assert.equal(entry.phonetics.uk, 'həˈləʊ');
  assert.equal(entry.phonetics.us, 'həˈloʊ');
  assert.deepEqual(entry.definitions.map((d) => d.pos), ['int.', 'n.']);
  assert.ok(entry.definitions[0].meanings.includes('哈喽，喂'));
  assert.equal(entry.examples.length, 3);
  assert.ok(entry.examples[0].zh);
  assert.equal(entry.tags, '高中/CET4/CET6');
  assert.equal(parseIciba(fixture('iciba-hello.html'), 'zzzz').found, false);
});

test('海词：详尽释义、双解释义、词形、例句', () => {
  const entry = parseDictcn(fixture('dictcn-hello.html'), 'hello');
  assert.equal(entry.found, true);
  assert.deepEqual(entry.definitions.map((d) => d.pos), ['int. (感叹词)', 'n. (名词)', 'v. (动词)', 'int. (感叹词) 双解']);
  assert.ok(entry.definitions[0].meanings[0].includes('喂，哈罗'));
  assert.ok(entry.definitions[3].meanings[0].includes('the usual word of greeting'));
  assert.ok(entry.inflections.length >= 5);
  assert.equal(entry.examples.length, 3);
  assert.equal(entry.examples[0].en, "Hello, it's me.");
  assert.equal(entry.examples[0].zh, '喂，是我呀。');
  assert.equal(parseDictcn(fixture('dictcn-hello.html'), 'zzzz').found, false);
});

test('词典目录：id 唯一，都在设置的可选列表里', async () => {
  const { DICTIONARY_SOURCE_IDS } = await import('../extension/shared/settings.js');
  const ids = DICTIONARIES.map((d) => d.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(DICTIONARY_SOURCE_IDS.includes(id), `${id} 不在设置的可选列表里`);
  for (const id of DICTIONARY_SOURCE_IDS) assert.ok(getDictionary(id), `设置里有 ${id}，但没有对应的词典`);
});

test('合并：第一个查到的为主，其他补缺', () => {
  const a = { ...parseYoudao(youdaoHello, 'hello'), examples: [] };
  const b = parseBing(bingHtml, 'hello');
  const failed = { source: 'longman', word: 'hello', found: false, phonetics: {}, audio: {}, definitions: [], examples: [], phrases: [], inflections: [], url: '', error: 'HTTP 429' };
  const merged = mergeEntries('hello', [a, b, failed]);
  assert.equal(merged.found, true);
  assert.equal(merged.source, 'merged');
  assert.deepEqual(merged.sources, ['youdao', 'bing']);
  assert.equal(merged.errors.longman, 'HTTP 429');
  assert.equal(merged.phonetics.us, 'həˈloʊ');
  assert.ok(merged.examples.length > 0);
  assert.deepEqual(merged.results, [a, b, failed]);
  assert.equal(mergeEntries('x', [failed]).found, false);
});

test('查词编排：并行、容错、词形还原', async () => {
  const calls = [];
  const fetchText = async (url) => {
    calls.push(url);
    if (url.includes('youdao')) {
      // 模拟：这两个词有道都报错
      if (url.includes('q=hello') || url.includes('q=apples')) throw new Error('boom');
      return { ...youdaoHello, input: 'x' };
    }
    return bingHtml;
  };

  // 有道报错、必应查到：仍然有结果，并记录有道出错
  const one = await lookupWord('hello', { sources: ['youdao', 'bing'], fetchText });
  assert.equal(one.found, true);
  assert.deepEqual(one.sources, ['bing']);
  assert.equal(one.errors.youdao, 'boom');

  // 原词报错 → 用词形还原后的词重查命中
  const two = await lookupWord('apples', { sources: ['youdao'], fetchText });
  assert.equal(two.found, true);
  assert.equal(two.lemma, 'apple');
  assert.ok(calls.some((u) => u.includes('q=apple&')));

  // 所有来源都失败：found=false 并带错误信息
  const three = await lookupWord('zzzzqqq', { sources: ['bing'], fetchText: async () => { throw new Error('offline'); } });
  assert.equal(three.found, false);
  assert.equal(three.errors.bing, 'offline');
  assert.equal(getDictionary('nope'), null);
});

test('查词编排：同一个接口只请求一次，结果按用户的来源顺序报出', async () => {
  const calls = [];
  const seen = [];
  const merged = await lookupWord('hello', {
    sources: ['collins', 'bing', 'youdao', 'youdao-ee'],
    fetchText: async (url) => {
      calls.push(url);
      return url.includes('youdao') ? JSON.stringify(youdaoHello) : bingHtml;
    },
    onResult: (entry) => seen.push(entry.source),
  });
  assert.equal(calls.filter((u) => u.includes('youdao')).length, 1, '三个有道来源应当共用一次请求');
  assert.equal(calls.length, 2);
  // 没查到的来源也会报出来（带 found=false），界面自己决定要不要显示
  assert.deepEqual(seen, ['collins', 'youdao', 'youdao-ee', 'bing']);
  assert.deepEqual(merged.results.map((e) => e.source), ['collins', 'bing', 'youdao', 'youdao-ee']);
  assert.deepEqual(merged.sources, ['collins', 'bing', 'youdao']);
  assert.equal(merged.results[2].latencyMs >= 0, true);
});

test('查词编排：fetchText 给的是原始文本（和后台代理一致），JSON 接口要先解析', async () => {
  const fetchText = async (url) => (url.includes('youdao') ? JSON.stringify(youdaoHello) : bingHtml);
  const one = await lookupWord('hello', { sources: ['youdao', 'bing'], fetchText });
  assert.equal(one.found, true);
  assert.deepEqual(one.sources, ['youdao', 'bing']);
  assert.ok(one.definitions.length > 0);

  // 坏 JSON 当作这一路失败，不影响其他来源
  const two = await lookupWord('hello', { sources: ['youdao', 'bing'], fetchText: async (url) => (url.includes('youdao') ? '<html>blocked</html>' : bingHtml) });
  assert.deepEqual(two.sources, ['bing']);
  assert.ok(two.errors.youdao);
});

test('查词编排：onResult 先返回的先报', async () => {
  const seen = [];
  const reported = new Promise((resolve) => {
    void lookupWord('hello', {
      sources: ['youdao', 'bing', 'longman'],
      fetchText: async (url) => {
        if (url.includes('youdao')) return JSON.stringify(youdaoHello);
        await new Promise((done) => setTimeout(done, 30));
        return '';
      },
      onResult: (entry) => {
        seen.push(entry.source);
        if (entry.source === 'youdao') resolve(entry);
      },
    });
  });
  // 有道立刻返回：不等慢的来源就该先报出来
  const first = await reported;
  assert.equal(first.found, true);
  assert.deepEqual(seen, ['youdao']);
});

test('查词缓存：命中就不再请求', async () => {
  const store = {};
  const cache = createLookupCache({ storage: { get: async () => ({ ...store }), set: async (items) => Object.assign(store, items) } });
  let requests = 0;
  const options = {
    sources: ['youdao'],
    cache,
    fetchText: async () => {
      requests++;
      return JSON.stringify(youdaoHello);
    },
  };
  const first = await lookupWordCached('hello', options);
  assert.equal(first.found, true);
  assert.equal(requests, 1);
  const seen = [];
  const second = await lookupWordCached('hello', { ...options, onResult: (entry) => seen.push(entry.source) });
  assert.equal(requests, 1);
  assert.equal(second.found, true);
  assert.deepEqual(seen, ['youdao']);
  // 没查到的词不进缓存
  await lookupWordCached('zzzz', { ...options, fetchText: async () => '{}' });
  assert.equal(Object.keys(store).length, 1);
});
