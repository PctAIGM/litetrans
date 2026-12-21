import test from 'node:test';
import assert from 'node:assert/strict';
import { installDom } from './helpers/dom.mjs';

installDom();

const { parseHTML, Event } = await import('linkedom');
const { collectUnits } = await import('../extension/content/page-translate/units.js');
const { applyTranslation, currentText, restoreUnit } = await import('../extension/content/page-translate/renderer.js');

function unitsFor(markup, options) {
  const { document } = parseHTML(`<!doctype html><html><body>${markup}</body></html>`);
  return collectUnits(document.body, options);
}

test('仅译文：用原来的行内元素装译文（监听不丢），还原时文字和结构原样回来', () => {
  const [unit] = unitsFor('<p>Hello <a href="/x">world</a></p>');
  const originalAnchor = unit.el.querySelector('a');
  let clicks = 0;
  originalAnchor.addEventListener('click', () => clicks++);
  applyTranslation(unit, '你好，⟦1⟧世界⟦/1⟧', 'replace');
  assert.equal(unit.el.textContent, '你好，世界');
  assert.equal(unit.el.querySelector('a'), originalAnchor);
  assert.equal(unit.el.querySelector('a').getAttribute('href'), '/x');
  originalAnchor.dispatchEvent(new Event('click'));
  assert.equal(clicks, 1);

  restoreUnit(unit);
  assert.equal(unit.el.innerHTML, 'Hello <a href="/x">world</a>');
  assert.equal(unit.el.querySelector('a'), originalAnchor);
});

test('仅译文：嵌套行内元素、模型调换顺序、重复占位符，都能精确还原', () => {
  const markup = 'A <b>bold <i>italic</i> end</b> tail';
  const [unit] = unitsFor(`<p>${markup}</p>`);
  applyTranslation(unit, '甲 ⟦1⟧粗体 ⟦2⟧斜体⟦/2⟧ 结束⟦/1⟧ 尾', 'replace');
  assert.equal(unit.el.innerHTML, '甲 <b>粗体 <i>斜体</i> 结束</b> 尾');
  restoreUnit(unit);
  assert.equal(unit.el.innerHTML, markup);

  const linksMarkup = '<a href="/1">one</a> and <a href="/2">two</a>';
  const [links] = unitsFor(`<p>${linksMarkup}</p>`);
  applyTranslation(links, '⟦2⟧二⟦/2⟧ 与 ⟦1⟧一⟦/1⟧', 'replace');
  assert.equal(links.el.innerHTML, '<a href="/2">二</a> 与 <a href="/1">一</a>');
  restoreUnit(links);
  assert.equal(links.el.innerHTML, linksMarkup);

  applyTranslation(links, '⟦1⟧一⟦/1⟧ 和 ⟦1⟧又是一⟦/1⟧（二丢了）', 'replace');
  assert.equal(links.el.querySelectorAll('a').length, 2);
  assert.equal(links.el.querySelector('a').getAttribute('href'), '/1');
  restoreUnit(links);
  assert.equal(links.el.innerHTML, linksMarkup);
});

test('仅译文：模型丢掉图片的占位符时，图片副本补在末尾', () => {
  const [unit] = unitsFor('<p><img src="a.png"> Caption</p>');
  applyTranslation(unit, '说明文字', 'replace');
  assert.equal(unit.el.innerHTML, '说明文字<img src="a.png">');
  restoreUnit(unit);
  assert.equal(unit.el.innerHTML, '<img src="a.png"> Caption');
});

test('双语：译文元素插在末尾 / 开头，原文不动', () => {
  const [unit] = unitsFor('<p>Hello world</p>');
  applyTranslation(unit, '你好，世界', 'bilingual-below');
  assert.equal(unit.el.firstChild.nodeValue, 'Hello world');
  assert.equal(unit.el.lastChild.textContent, '你好，世界');
  assert.equal(unit.el.lastChild.hasAttribute('data-lt-trans'), true);

  applyTranslation(unit, '你好，世界', 'bilingual-above');
  assert.equal(unit.el.firstChild.textContent, '你好，世界');
  assert.equal(unit.el.children.length, 1);

  restoreUnit(unit);
  assert.equal(unit.el.textContent, 'Hello world');
  assert.equal(unit.el.children.length, 0);
});

test('模式切换不重新翻译：从仅译文切到双语', () => {
  const [unit] = unitsFor('<p>Hello world</p>');
  applyTranslation(unit, '你好，世界', 'replace');
  applyTranslation(unit, '你好，世界', 'bilingual-below');
  assert.equal(unit.el.textContent, 'Hello world你好，世界');
  restoreUnit(unit);
  assert.equal(unit.el.textContent, 'Hello world');
});

test('文本片段单位：第一个文本节点写译文，其余清空，可还原', () => {
  const [run] = unitsFor('<p> Hello <b>world</b> again </p>', { granularity: 'leaf' }).filter((u) => u.kind === 'run' && u.source.plain === 'again');
  assert.ok(run);
  applyTranslation(run, '再次', 'replace');
  assert.equal(run.el.textContent, ' Hello world 再次 ');
  assert.equal(currentText(run), ' 再次 ');
  restoreUnit(run);
  assert.equal(run.el.textContent, ' Hello world again ');
});

test('文本片段里带 br：译文行数一致时逐行写回，换行保留', () => {
  const units = unitsFor('<p>line one<br>line two <b>x</b></p>', { granularity: 'leaf' });
  const run = units.find((u) => u.kind === 'run');
  assert.equal(run.source.plain, 'line one\nline two');
  applyTranslation(run, '第一行\n第二行', 'replace');
  assert.equal(run.el.innerHTML, '第一行<br>第二行 <b>x</b>');
  restoreUnit(run);
  assert.equal(run.el.innerHTML, 'line one<br>line two <b>x</b>');

  applyTranslation(run, '只有一行', 'replace');
  assert.equal(run.el.innerHTML, '只有一行 <br style="display:none"><b>x</b>');
  restoreUnit(run);
  assert.equal(run.el.innerHTML, 'line one<br>line two <b>x</b>');
});

test('文本片段双语的译文元素是行内元素，紧跟在片段后面', () => {
  const [run] = unitsFor('<p> Hello <b>world</b> again </p>', { granularity: 'leaf' }).filter((u) => u.kind === 'run' && u.source.plain === 'Hello');
  applyTranslation(run, '你好', 'bilingual-below');
  const span = run.el.querySelector('[data-lt-trans]');
  assert.equal(span.style.display, 'inline');
  assert.equal(run.el.innerHTML, ' Hello <span style="display:inline;margin-inline:.25em;" data-lt-trans="">你好</span><b>world</b> again ');
  restoreUnit(run);
  assert.equal(run.el.innerHTML, ' Hello <b>world</b> again ');

  applyTranslation(run, '你好', 'bilingual-above');
  assert.equal(run.el.firstElementChild.hasAttribute('data-lt-trans'), true);
  restoreUnit(run);
  assert.equal(run.el.innerHTML, ' Hello <b>world</b> again ');
});

test('leaf 单位里的图片在替换后仍在，还原时是原来那张', () => {
  const [unit] = unitsFor('<p><img src="a.png"> Caption text</p>', { granularity: 'leaf' });
  const img = unit.el.querySelector('img');
  applyTranslation(unit, '说明文字', 'replace');
  assert.equal(unit.el.querySelector('img').getAttribute('src'), 'a.png');
  assert.equal(img.isConnected, false);
  restoreUnit(unit);
  assert.equal(unit.el.querySelector('img'), img);
  assert.equal(unit.el.textContent, ' Caption text');
});

test('纯文本译文按换行拆成 br', () => {
  const [unit] = unitsFor('<p>Hello world</p>', { granularity: 'leaf' });
  applyTranslation(unit, '第一行\n第二行', 'replace');
  assert.equal(unit.el.innerHTML, '第一行<br>第二行');
});

test('模型丢掉占位符内容时保留原文', () => {
  const [unit] = unitsFor('<p>Read <a href="/x">this article</a> now</p>');
  applyTranslation(unit, '阅读 ⟦1⟧⟦/1⟧ 现在', 'replace');
  assert.equal(unit.el.innerHTML, '阅读 <a href="/x">this article</a> 现在');
});
