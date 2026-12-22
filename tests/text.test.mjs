import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkText,
  cleanHtmlText,
  decodeEntities,
  dictionaryTerm,
  hardSplit,
  isSingleWord,
  separatorAfter,
  splitPosMeanings,
  tidyOcrText,
} from '../extension/shared/text.js';
import { stripPlaceholders, tidy } from '../extension/shared/placeholders.js';

test('HTML 实体解码', () => {
  assert.equal(decodeEntities('&quot;Don&#39;t&quot; &amp; &lt;b&gt; &#x1F600;'), '"Don\'t" & <b> \u{1F600}');
  assert.equal(decodeEntities('&unknown;'), '&unknown;');
});

test('清洗词典里的富文本', () => {
  assert.equal(cleanHtmlText('  <b>hello</b>   world &amp; <i>friends</i> '), 'hello world & friends');
});

test('词性拆分', () => {
  assert.deepEqual(splitPosMeanings('int. 喂，你好；哈喽'), { pos: 'int.', meanings: ['喂，你好', '哈喽'] });
  assert.deepEqual(splitPosMeanings('招唿；问候'), { pos: '', meanings: ['招唿', '问候'] });
});

test('划词时清理外围标点，保留词内符号及短语边界', () => {
  for (const term of ['“Hello,”', '（hello）', 'Hello!', 'hel\u00adlo', '「hello」']) {
    assert.equal(isSingleWord(term), true);
    assert.equal(dictionaryTerm(term), 'hello');
  }
  assert.equal(dictionaryTerm('‘Don’t’'), "don't");
  assert.equal(dictionaryTerm('well‑known'), 'well-known');
  assert.equal(dictionaryTerm('C++'), 'c++');
  assert.equal(isSingleWord('“hello world!”'), false);
  assert.equal(isSingleWord('...'), false);
});

test('单个单词的判定', () => {
  assert.equal(isSingleWord('hello'), true);
  assert.equal(isSingleWord('well-known'), true);
  assert.equal(isSingleWord('don’t'), true);
  assert.equal(isSingleWord('hello world'), false);
  // 中文不算单词：词典是英文词典，中文直接翻译
  assert.equal(isSingleWord('你好'), false);
  assert.equal(isSingleWord('今天天气很好'), false);
  assert.equal(isSingleWord('a'.repeat(41)), false);
});

test('短文本不分块，长文本分块后拼回等于原文', () => {
  assert.deepEqual(chunkText('short', 100), ['short']);
  const long = Array.from({ length: 60 }, (_, i) => `第 ${i} 段，内容内容内容内容内容内容。\n\n`).join('');
  const chunks = chunkText(long, 200);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), long);
  for (const chunk of chunks) assert.ok(chunk.length <= 200 + 40);
});

test('超长单行按句末标点切', () => {
  const line = 'Sentence one. Sentence two. '.repeat(40);
  const pieces = hardSplit(line, 120);
  assert.equal(pieces.join(''), line);
  assert.ok(pieces.every((p) => p.length <= 120));
});

test('块尾换行决定拼接符', () => {
  assert.equal(separatorAfter('abc\n\n'), '\n\n');
  assert.equal(separatorAfter('abc\n'), '\n');
  assert.equal(separatorAfter('abc'), '');
});

test('占位符工具', () => {
  assert.equal(tidy('  a   b  '), 'a b');
  assert.equal(stripPlaceholders('⟦1⟧你好⟦/1⟧ world'), '你好 world');
});

test('本地 OCR 结果整理：去掉汉字之间的空格，保留英文间和中英文间的空格', () => {
  assert.equal(tidyOcrText('你 好 ， 世 界 ！'), '你好，世界！');
  assert.equal(tidyOcrText('Py thon 是 一 门 语 言'), 'Py thon 是一门语言');
  assert.equal(tidyOcrText('机 器 学 习 （machine learning） 的 应 用'), '机器学习（machine learning）的应用');
  assert.equal(tidyOcrText('“ 引 号 ” 和 《 书 名 》'), '“引号”和《书名》');
  assert.equal(tidyOcrText('第一行  \n\n\n\n第二行\n'), '第一行\n\n第二行');
  // 中英文之间的空格保留，英文里多余的空格压成一个
  assert.equal(tidyOcrText('纯英文 keep  this   spacing  '), '纯英文 keep this spacing');
  assert.equal(tidyOcrText(''), '');
  assert.equal(tidyOcrText(null), '');
});
