import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './helpers/dom.mjs';

installDom();

const { parseHTML } = await import('linkedom');
const { collectUnits, sampleText, translationRoots, shouldSkipElement, worthy } = await import('../extension/content/page-translate/units.js');

/** 用 linkedom 解析一段 HTML，返回 body。 */
function body(markup) {
  return parseHTML(`<!doctype html><html><body>${markup}</body></html>`).document.body;
}

test('仅在单个 GitHub 发布页结构匹配时缩小翻译范围', () => {
  const page = body('<main><h1>Release</h1><div class="markdown-body" data-test-selector="body-content">Notes</div><footer>Assets</footer></main>');
  const url = new URL('https://github.com/example/project/releases/tag/mobile/v1');
  const roots = () => translationRoots(page.ownerDocument, url);
  assert.deepEqual(roots().map(el => el.textContent), ['Release', 'Notes']);
  url.hostname = 'example.com';
  assert.equal(roots()[0], page);
  url.hostname = 'github.com';
  page.querySelector('.markdown-body').remove();
  assert.equal(roots()[0], page);
});

const texts = (units) => units.map((u) => u.source.text);

test('block 粒度：整段是一个单位，行内元素变成占位符', () => {
  const units = collectUnits(body('<p>Hello <b>world</b></p>'));
  assert.equal(units.length, 1);
  assert.equal(units[0].kind, 'element');
  assert.equal(units[0].el.tagName, 'P');
  assert.equal(units[0].source.text, 'Hello ⟦1⟧world⟦/1⟧');
  assert.equal(units[0].source.plain, 'Hello world');
});

test('block 粒度：相邻的两个链接合并为一个单位', () => {
  const units = collectUnits(body('<div><a href="#">Link one</a><a href="#">Link two</a></div>'));
  assert.equal(units.length, 1);
  assert.equal(units[0].source.text, '⟦1⟧Link one⟦/1⟧⟦2⟧Link two⟦/2⟧');
});

test('leaf 粒度：链接各自成单位，直接文本片段单独成单位', () => {
  const units = collectUnits(body('<div><a href="#">Link one</a><a href="#">Link two</a></div>'), { granularity: 'leaf' });
  assert.deepEqual(
    units.map((u) => [u.kind, u.el.tagName, u.source.plain]),
    [
      ['element', 'A', 'Link one'],
      ['element', 'A', 'Link two'],
    ],
  );

  const mixed = collectUnits(body('<p>Hello <b>world</b> again</p>'), { granularity: 'leaf' });
  assert.deepEqual(
    mixed.map((u) => [u.kind, u.el.tagName, u.source.plain]),
    [
      ['run', 'P', 'Hello'],
      ['element', 'B', 'world'],
      ['run', 'P', 'again'],
    ],
  );
});

test('跳过脚本、样式、代码、不可翻译和可编辑区域', () => {
  const root = body(`
    <script>var x = 'not text'</script>
    <style>.a { color: red }</style>
    <pre>const answer = 42</pre>
    <p translate="no">Keep me</p>
    <div contenteditable="true">Editing here</div>
    <div><span translate="no">nested no</span></div>
    <div data-lt="">our own ui</div>
    <p>Real text</p>
  `);
  const units = collectUnits(root);
  assert.deepEqual(texts(units), ['Real text']);
  assert.equal(shouldSkipElement(root.querySelector('script')), true);
  assert.equal(shouldSkipElement(root.querySelector('p[translate="no"]')), true);
  assert.equal(shouldSkipElement(root.querySelector('p:last-of-type')), false);
});

test('纯数字、符号、空内容不算单位；过长也不算', () => {
  assert.equal(worthy('2024'), false);
  assert.equal(worthy('!!! ...'), false);
  assert.equal(worthy(''), false);
  assert.equal(worthy('a'.repeat(5001)), false);
  assert.equal(worthy('Hello'), true);
  assert.equal(worthy('你好'), true);
  const units = collectUnits(body('<div>2024</div><p>--- ***</p><p> </p><span>ok</span>'));
  assert.deepEqual(texts(units), ['ok']);
});

test('嵌套块级结构：容器被拆开，各自成单位', () => {
  const units = collectUnits(body('<article><h1>Title</h1><p>First <a href="#">link</a>.</p><p>Second.</p></article>'));
  assert.deepEqual(texts(units), ['Title', 'First ⟦1⟧link⟦/1⟧.', 'Second.']);
});

test('换行与整体保留的元素', () => {
  const units = collectUnits(body('<p>line one<br>line two <img src="a.png"> end</p>'));
  assert.equal(units[0].source.text, 'line one\nline two ⟦1⟧⟦/1⟧ end');
  assert.equal(units[0].source.refs[0].atomic, true);
});

test('页面文字样本', () => {
  const root = body('<div>Hello <b>world</b></div><script>ignore()</script><p>More text here.</p>');
  const sample = sampleText(root);
  assert.equal(sample, 'Hello world More text here.');
});


test('leaf 粒度：行内代码不翻译，前后的文字各成单位', () => {
  const units = collectUnits(body('<p>Keep <code>const x = 1</code> here</p>'), { granularity: 'leaf' });
  assert.deepEqual(units.filter((u) => u.kind === 'run').map((u) => u.source.text), ['Keep', 'here']);
  assert.ok(!units.some((u) => u.el.tagName === 'CODE'));
});
