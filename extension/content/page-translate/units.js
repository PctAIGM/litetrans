/**
 * 整页翻译的“翻译单位”收集。
 *
 * - granularity = 'block'（AI 引擎）：子节点全是行内内容的块级容器作为一个单位，整段带上下文翻译，
 *   行内元素用占位符保留。
 * - granularity = 'leaf'（Chrome 内置 / 必应在线引擎，纯文本进出）：细分到叶子元素与直接文本片段，
 *   避免把多个链接合并成一段文字后丢掉链接；行内代码不翻译。
 */

import { buildSource, tidy } from '../../shared/placeholders.js';
import { hasLetters } from '../../shared/text.js';

/** 整体跳过的标签。 */
export const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'PRE', 'TEXTAREA', 'SELECT', 'OPTION', 'SVG', 'CANVAS',
  'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'MAP', 'MATH', 'DIALOG',
]);

/** 视为行内的标签（判断“子节点是否全是行内内容”用）。 */
export const INLINE_TAGS = new Set([
  'A', 'ABBR', 'B', 'BDI', 'BDO', 'BR', 'BUTTON', 'CITE', 'CODE', 'DATA', 'DFN', 'EM', 'I', 'IMG', 'INPUT',
  'KBD', 'LABEL', 'MARK', 'NOBR', 'Q', 'RP', 'RT', 'RUBY', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG', 'SUB',
  'SUP', 'TIME', 'U', 'VAR', 'WBR', 'FONT', 'BIG', 'TT', 'PICTURE', 'OUTPUT', 'INS', 'DEL', 'ACRONYM',
]);

const MAX_TEXT = 5000;
const MAX_UNITS = 6000;

/** 这段文字值不值得翻译：至少有一个文字字符，且别太长。 */
export function worthy(text) {
  const value = String(text ?? '');
  return value.length > 0 && value.length <= MAX_TEXT && hasLetters(value);
}

/** leaf 模式下不单独翻译的行内元素：代码、按键、变量名，原样保留（和占位符协议里的“整体保留”一致）。 */
const LEAF_SKIP_TAGS = new Set(['CODE', 'KBD', 'SAMP', 'VAR', 'NOBR']);

/** 访问到一个元素时判断是否整棵跳过（遍历是自上而下的，所以只看自身属性即可）。 */
export function shouldSkipElement(el, granularity = 'block') {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (granularity === 'leaf' && LEAF_SKIP_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute('data-lt')) return true;
  if (el.getAttribute('translate') === 'no') return true;
  if (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') return true;
  return false;
}

/** 元素的子元素分类。 */
function classify(el) {
  let inlineText = 0;
  let atomic = 0;
  let blocks = 0;
  let directText = false;
  for (const child of el.childNodes) {
    if (child.nodeType === 3) {
      if (/\S/.test(child.nodeValue || '')) directText = true;
      continue;
    }
    if (child.nodeType !== 1) continue;
    if (INLINE_TAGS.has(child.tagName)) {
      if (/\S/.test(child.textContent || '')) inlineText++;
      else atomic++;
    } else blocks++;
  }
  return { inlineText, atomic, blocks, directText };
}

/** 把一段连续的文本节点拼成源文本（<br> 记为换行）。@param {ChildNode[]} nodes */
function runSource(nodes) {
  let text = '';
  for (const node of nodes) {
    if (node.nodeType === 3) text += /** @type {Text} */ (node).nodeValue;
    else text += '\n';
  }
  return { text: tidy(text), plain: tidy(text), refs: [] };
}

const navigation = 'nav,[role="navigation"],[role="tablist"],[role="menu"],[role="menubar"]';

/** 面包屑中与链接路径一致的名称是标识符，路径本身不送译。 */
function isPathLabel(el, text) {
  const link = el.closest('a[href]');
  if (!link || !link.closest('[aria-label*="breadcrumb" i],[aria-label*="面包屑"]')) return false;
  const path = link.getAttribute('href').split(/[?#]/)[0].replace(/\/+$/, '');
  try {
    return decodeURIComponent(path.split('/').pop()) === text;
  } catch {
    return false;
  }
}

/**
 * 翻译单位。
 * @typedef {{ kind: 'element', el: Element, granularity: 'block' | 'leaf', source: any }} ElementUnit
 * @typedef {{ kind: 'run', el: Element, granularity: 'leaf', source: any, nodes: ChildNode[] }} RunUnit
 * @typedef {ElementUnit | RunUnit} Unit
 */

/**
 * @param {Element} root
 * @param {{ granularity?: 'block' | 'leaf' }} [options]
 * @returns {Unit[]}
 */
export function collectUnits(root, { granularity = 'block' } = {}) {
  /** @type {Unit[]} */
  const units = [];
  /** @type {Element[]} */
  const stack = [root];

  /** @param {Element} el */
  const walk = (el) => {
    if (units.length >= MAX_UNITS || el.nodeType !== 1 || shouldSkipElement(el, granularity)) return;

    // 导航由独立的标签组成，按文字节点回填，图标、计数和辅助文字保持原样。
    if (granularity === 'block' && el.closest(navigation)) {
      if (el.closest('[hidden],[aria-hidden="true"],[translate="no"],.sr-only') || LEAF_SKIP_TAGS.has(el.tagName)) return;
      for (const node of el.childNodes) {
        if (node.nodeType === 1) walk(/** @type {Element} */ (node));
        if (node.nodeType !== 3 || units.length >= MAX_UNITS) continue;
        const source = runSource([node]);
        if (worthy(source.plain) && !isPathLabel(el, source.plain)) {
          units.push({ kind: 'run', el, granularity: 'leaf', nodes: [node], source });
        }
      }
      return;
    }
    const { inlineText, atomic, blocks, directText } = classify(el);
    const allInline = blocks === 0;
    const isUnit = allInline && (inlineText + atomic > 0 || directText) && /\S/.test(el.textContent || '');
    if (isUnit && (granularity === 'block' || inlineText === 0)) {
      const source = buildSource(el);
      if (worthy(source.plain)) units.push({ kind: 'element', el, granularity, source });
      return;
    }

    // 不是整体单位：leaf 模式下直接文本片段收成单位，行内子元素按文档顺序就地处理
    if (granularity === 'leaf' && allInline && directText) {
      /** @type {ChildNode[]} */
      let run = [];
      const flush = () => {
        if (!run.length) return;
        const source = runSource(run);
        if (worthy(source.plain)) units.push({ kind: 'run', el, granularity: 'leaf', source, nodes: run });
        run = [];
      };
      for (const child of el.childNodes) {
        if (child.nodeType === 3 || (child.nodeType === 1 && /** @type {Element} */ (child).tagName === 'BR')) run.push(child);
        else {
          flush();
          if (child.nodeType === 1) walk(/** @type {Element} */ (child));
        }
      }
      flush();
      return;
    }
    // 子元素倒序入栈，出栈时才是文档顺序（翻译按阅读顺序进行）
    for (let i = el.childNodes.length - 1; i >= 0; i--) {
      const child = el.childNodes[i];
      if (child.nodeType === 1) stack.push(/** @type {Element} */ (child));
    }
  };

  while (stack.length && units.length < MAX_UNITS) walk(/** @type {Element} */ (stack.pop()));
  return units;
}

/** 单条 GitHub 发布页只翻标题和说明，结构不匹配时回退到整页。 */
export function translationRoots(doc, url) {
  const fallback = [doc.body || doc.documentElement];
  if (url.hostname !== 'github.com' || !/^\/[^/]+\/[^/]+\/releases\/tag\/.+/.test(url.pathname)) return fallback;
  const notes = doc.querySelector('main .markdown-body[data-test-selector="body-content"]');
  if (!notes?.textContent.trim()) return fallback;
  const title = doc.querySelector('main h1');
  return title && !notes.contains(title) ? [title, notes] : [notes];
}

/** 页面语言样本：前几段文字拼起来。 */
export function sampleText(root, max = 2000) {
  let out = '';
  /** @type {Node[]} */
  const stack = [root];
  while (stack.length && out.length < max) {
    const node = /** @type {Node} */ (stack.pop());
    if (node.nodeType === 3) {
      const parent = node.parentElement;
      if (parent && !shouldSkipElement(parent) && /\S/.test(node.nodeValue || '')) out += ` ${node.nodeValue}`;
      continue;
    }
    if (node.nodeType !== 1 || shouldSkipElement(/** @type {Element} */ (node))) continue;
    const el = /** @type {Element} */ (node);
    for (let i = el.childNodes.length - 1; i >= 0; i--) stack.push(el.childNodes[i]);
  }
  return out.replace(/\s+/g, ' ').trim();
}
