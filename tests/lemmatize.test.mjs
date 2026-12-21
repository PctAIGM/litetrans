import test from 'node:test';
import assert from 'node:assert/strict';
import { lemmatize } from '../extension/shared/dict/lemmatize.js';

test('规则屈折', () => {
  assert.ok(lemmatize('apples').includes('apple'));
  assert.ok(lemmatize('studies').includes('study'));
  assert.ok(lemmatize('boxes').includes('box'));
  assert.ok(lemmatize('running').includes('run'));
  assert.ok(lemmatize('writing').includes('write'));
  assert.ok(lemmatize('stopped').includes('stop'));
  assert.ok(lemmatize('loved').includes('love'));
  assert.ok(lemmatize('bigger').includes('big'));
  assert.ok(lemmatize('happiest').includes('happy'));
});

test('不规则词', () => {
  assert.equal(lemmatize('went')[0], 'go');
  assert.equal(lemmatize('children')[0], 'child');
  assert.equal(lemmatize('better')[0], 'good');
  assert.equal(lemmatize('geese')[0], 'goose');
});

test('不会产生原词本身或过短的候选，数量有上限', () => {
  const list = lemmatize('Running');
  assert.ok(!list.includes('running'));
  assert.ok(list.length <= 5);
  assert.deepEqual(lemmatize(''), []);
  assert.deepEqual(lemmatize('cat'), []);
});
