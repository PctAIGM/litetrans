import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './helpers/dom.mjs';

installDom();

const { buildSource, parseTranslated, renderSegments, appendTextWithBreaks } = await import('../extension/shared/placeholders.js');

function html(markup) {
  const div = globalThis.document.createElement('div');
  div.innerHTML = markup;
  return div;
}

test('把行内元素编码成嵌套占位符', () => {
  const p = html('Hello <a href="/x"><b>world</b></a>!');
  const { text, plain, refs } = buildSource(p);
  assert.equal(text, 'Hello ⟦1⟧⟦2⟧world⟦/2⟧⟦/1⟧!');
  assert.equal(plain, 'Hello world!');
  assert.equal(refs.length, 2);
  assert.equal(refs[0].el.tagName, 'A');
  assert.equal(refs[1].el.tagName, 'B');
});

test('换行、图片与空元素', () => {
  const p = html('line one<br>line two <img src="a.png"> <span class="ico"></span> <b></b>');
  const { text, refs } = buildSource(p);
  assert.equal(text, 'line one\nline two ⟦1⟧⟦/1⟧ ⟦2⟧⟦/2⟧');
  assert.equal(refs[0].atomic, true);
  assert.equal(refs[1].atomic, true);
});

test('解析译文：嵌套、未闭合、多余闭合', () => {
  const segments = parseTranslated('你好 ⟦1⟧⟦2⟧世界⟦/2⟧⟦/1⟧！');
  assert.deepEqual(segments, [
    { type: 'text', text: '你好 ' },
    { type: 'ref', id: 1, children: [{ type: 'ref', id: 2, children: [{ type: 'text', text: '世界' }] }] },
    { type: 'text', text: '！' },
  ]);
  assert.deepEqual(parseTranslated('A ⟦1⟧unclosed'), [
    { type: 'text', text: 'A ' },
    { type: 'ref', id: 1, children: [{ type: 'text', text: 'unclosed' }] },
  ]);
  assert.deepEqual(parseTranslated('A ⟦/9⟧ B'), [{ type: 'text', text: 'A  B' }]);
});

test('渲染：用副本重建，原节点不动', () => {
  const p = html('Hello <a href="/x"><b>world</b></a>!');
  const { refs } = buildSource(p);
  const out = globalThis.document.createElement('p');
  renderSegments(out, parseTranslated('你好，⟦1⟧⟦2⟧世界⟦/2⟧⟦/1⟧！'), refs);
  assert.equal(out.innerHTML, '你好，<a href="/x"><b>世界</b></a>！');
  // 原来的节点没有被改动
  assert.equal(p.innerHTML, 'Hello <a href="/x"><b>world</b></a>!');
});

test('渲染：模型丢掉占位符里的内容时保留原文', () => {
  const p = html('<a href="/x">read more</a> now');
  const { refs } = buildSource(p);
  const out = globalThis.document.createElement('p');
  renderSegments(out, parseTranslated('⟦1⟧⟦/1⟧ 现在'), refs);
  assert.equal(out.innerHTML, '<a href="/x">read more</a> 现在');
});

test('渲染：不存在的编号当作纯文本', () => {
  const out = globalThis.document.createElement('p');
  renderSegments(out, parseTranslated('a ⟦7⟧b⟦/7⟧ c'), []);
  assert.equal(out.textContent, 'a b c');
});

test('换行变 br', () => {
  const out = globalThis.document.createElement('p');
  appendTextWithBreaks(out, 'a\nb\n\nc');
  assert.equal(out.innerHTML, 'a<br>b<br><br>c');
});
