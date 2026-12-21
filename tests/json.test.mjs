import test from 'node:test';
import assert from 'node:assert/strict';
import { extractBracketed, parseJsonArray, parseJsonLoose } from '../extension/shared/json.js';

test('原样 JSON 直接解析', () => {
  assert.deepEqual(parseJsonArray('["a","b"]', 2), ['a', 'b']);
});

test('去掉 Markdown 代码块与前后说明文字', () => {
  const text = '好的，译文如下：\n```json\n["你好", "世界"]\n```\n以上。';
  assert.deepEqual(parseJsonArray(text, 2), ['你好', '世界']);
});

test('长度不符返回 null', () => {
  assert.equal(parseJsonArray('["a"]', 2), null);
  assert.equal(parseJsonArray('not json'), null);
});

test('字符串里的方括号不影响配平', () => {
  const text = '前言 [x] 后记 ["a [b] c", "d"] 尾巴';
  assert.equal(extractBracketed(text), '["a [b] c", "d"]');
  assert.deepEqual(parseJsonArray(text, 2), ['a [b] c', 'd']);
});

test('容忍尾逗号', () => {
  assert.deepEqual(parseJsonLoose('["a","b",]'), ['a', 'b']);
});

test('非字符串元素会被转成字符串', () => {
  assert.deepEqual(parseJsonArray('[1, null]'), ['1', '']);
});
