/**
 * 行内占位符协议：让 AI 翻译整段时保留链接、加粗等行内元素。
 *
 * 源文本里行内元素被写成 `⟦n⟧内容⟦/n⟧`（可嵌套），模型原样保留占位符后，
 * 我们再把译文按占位符拆开，填回对应的元素里。
 */

export const OPEN = '⟦';
export const CLOSE = '⟦/';
export const SEP = '⟧';
const TOKEN_RE = /⟦\/?\d+⟧/g;

/** 不含文字、整体保留的行内元素；代码等不需要翻译的行内内容也整体保留。 */
const ATOMIC_TAGS = new Set([
  'IMG', 'SVG', 'PICTURE', 'VIDEO', 'AUDIO', 'CANVAS', 'INPUT', 'SELECT', 'TEXTAREA',
  'IFRAME', 'OBJECT', 'EMBED', 'MATH', 'METER', 'PROGRESS', 'CODE', 'KBD', 'SAMP', 'VAR', 'NOBR',
]);

/** 空着也没有任何属性的行内元素，可以直接忽略。 */
const DROPPABLE_WHEN_EMPTY = new Set([
  'A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'SMALL', 'U', 'S', 'MARK', 'SUP', 'SUB', 'ABBR',
  'CITE', 'CODE', 'DFN', 'KBD', 'Q', 'SAMP', 'TIME', 'VAR', 'BDI', 'BDO', 'DATA', 'FONT',
  'LABEL', 'WBR', 'INS', 'DEL',
]);

/**
 * @typedef {{ id: number, el: Element, atomic: boolean }} InlineRef
 * @typedef {{ type: 'text', text: string }} TextSegment
 * @typedef {{ type: 'ref', id: number, children: Segment[] }} RefSegment
 * @typedef {TextSegment | RefSegment} Segment
 */

/** 多个空格压成一个，行首尾空白去掉，连续换行合并。 */
export function tidy(text) {
  return String(text || '')
    .replace(/[ \t\f]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 把一个翻译单位的子节点编码成带占位符的源文本。
 * @param {Element} root 翻译单位（只处理它的子节点）
 * @returns {{ text: string, plain: string, refs: InlineRef[] }}
 */
export function buildSource(root) {
  const refs = [];
  let text = '';
  let plain = '';

  const appendText = (value) => {
    const normalized = String(value || '').replace(/[ \t\r\n\f]+/g, ' ');
    text += normalized;
    plain += normalized;
  };

  const visit = (node) => {
    if (node.nodeType === 3) {
      appendText(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = /** @type {Element} */ (node);
    if (el.tagName === 'BR') {
      text += '\n';
      plain += '\n';
      return;
    }
    const hasText = /\S/.test(el.textContent || '');
    // translate="no" 的元素整体保留，里面的文字不交给模型
    const atomic = ATOMIC_TAGS.has(el.tagName) || el.getAttribute('translate') === 'no' || (!hasText && el.attributes.length > 0);
    if (!hasText && !atomic) return;
    const id = refs.length + 1;
    refs.push({ id, el, atomic });
    text += `${OPEN}${id}${SEP}`;
    if (atomic) {
      text += `${CLOSE}${id}${SEP}`;
      return;
    }
    for (const child of el.childNodes) visit(child);
    text += `${CLOSE}${id}${SEP}`;
  };

  for (const child of root.childNodes) visit(child);
  return { text: tidy(text), plain: tidy(plain), refs };
}

/** 去掉占位符后的纯文本。 */
export function stripPlaceholders(text) {
  return tidy(String(text || '').replace(TOKEN_RE, ''));
}

/** 译文中是否还保留着占位符。 */
export function hasPlaceholders(text) {
  return TOKEN_RE.test(String(text || ''));
}

/**
 * 把带占位符的译文拆成片段。未闭合的占位符到文本末尾自动闭合，多余的闭合标记忽略。
 * @param {string} text
 * @returns {Segment[]}
 */
export function parseTranslated(text) {
  const source = String(text || '');
  /** @type {RefSegment} */
  const root = { type: 'ref', id: 0, children: [] };
  /** @type {RefSegment[]} */
  const stack = [root];
  let last = 0;
  for (const match of source.matchAll(TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > last) pushText(stack[stack.length - 1], source.slice(last, index));
    const token = match[0];
    const isClose = token.startsWith(CLOSE);
    const id = Number(token.slice(isClose ? 2 : 1, -1));
    if (!isClose) {
      /** @type {RefSegment} */
      const node = { type: 'ref', id, children: [] };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    } else {
      const at = stack.findIndex((s) => s.id === id);
      if (at > 0) stack.length = at;
    }
    last = index + token.length;
  }
  if (last < source.length) pushText(stack[stack.length - 1], source.slice(last));
  return root.children;
}

/** @param {RefSegment} parent @param {string} raw */
function pushText(parent, raw) {
  const value = raw.replace(/[ \t\f]+/g, ' ').replace(/ *\n */g, '\n');
  if (!value) return;
  const last = parent.children[parent.children.length - 1];
  if (last && last.type === 'text') last.text += value;
  else parent.children.push({ type: 'text', text: value });
}

/** 按换行拆开写入，换行处插入 <br>。 */
export function appendTextWithBreaks(container, text) {
  const lines = String(text || '').split('\n');
  lines.forEach((line, i) => {
    if (i > 0) container.appendChild(document.createElement('br'));
    if (line) container.appendChild(document.createTextNode(line));
  });
}

/**
 * 把片段渲染进 container。
 *
 * - 默认用原行内元素的副本，原节点不动。
 * - 传入 `adopt(ref, keepChildren)` 时先问它要“装译文的元素”：返回原元素就能保留事件监听
 *   （调用方负责暂存原来的子节点并在还原时放回）；返回 null 退回副本。
 * @param {Element} container
 * @param {Segment[]} segments
 * @param {InlineRef[] | Map<number, InlineRef>} refs
 * @param {{ clone?: boolean, adopt?: (ref: InlineRef, keepChildren: boolean) => Element | null }} [options]
 */
export function renderSegments(container, segments, refs, { clone = true, adopt } = {}) {
  const refMap = refs instanceof Map ? refs : new Map(refs.map((r) => [r.id, r]));
  const options = { clone, adopt };
  for (const segment of segments) {
    if (segment.type === 'text') {
      appendTextWithBreaks(container, segment.text);
      continue;
    }
    const ref = refMap.get(segment.id);
    if (!ref) {
      // 模型生成了不存在的编号：把里面的文字当普通文本
      renderSegments(container, segment.children, refMap, options);
      continue;
    }
    if (ref.atomic || !segment.children.length) {
      // 整体保留的元素，或模型丢掉了内容：原样保留
      const target = adopt?.(ref, true);
      container.appendChild(target || (clone ? ref.el.cloneNode(true) : ref.el));
      continue;
    }
    let target = adopt?.(ref, false) || null;
    if (!target) target = clone ? /** @type {Element} */ (ref.el.cloneNode(false)) : ref.el;
    target.replaceChildren();
    renderSegments(target, segment.children, refMap, options);
    container.appendChild(target);
  }
}
