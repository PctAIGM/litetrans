/**
 * 整页翻译的写入与还原。
 *
 * - 仅译文：把原生子节点搬进暂存区（节点本身不销毁），再写入译文。行内元素直接用原件装译文
 *   （事件监听不丢），它们原来的子节点单独存着；还原时全部原样放回。
 * - 双语：在单位末尾 / 开头插入一个译文元素，原文不动。
 * 所有写入都发生在 state.writing = true 期间，观察器据此忽略自己造成的 DOM 变化。
 */

import { appendTextWithBreaks, parseTranslated, renderSegments } from '../../shared/placeholders.js';

/** @typedef {'replace' | 'bilingual-below' | 'bilingual-above'} PageMode */

/**
 * 暂存区：fragment 里是原来的子节点（被直接拿去装译文的元素除外），used 记录这些元素原来的位置。
 * @typedef {{ fragment: DocumentFragment, used: Array<{ el: Element, stash: DocumentFragment | null, parent: Node | null, prev: Node | null }> }} Stash
 */

/** 我们插入的节点，观察器据此识别自身改动。 */
export const ourNodes = new WeakSet();

/** 当前正在写入的单位数（MutationObserver 回调比微任务早，所以用计数而不是延时）。 */
let writingCount = 0;

export const isWriting = () => writingCount > 0;

function beginWrite() {
  writingCount++;
}

function endWrite() {
  queueMicrotask(() => {
    writingCount = Math.max(0, writingCount - 1);
  });
}

/**
 * 给一个单位建立状态（同一元素只建一次）。
 * @param {any} unit
 */
export function stateFor(unit) {
  if (!unit.state) {
    unit.state = {
      el: unit.el,
      applied: null,
      mode: null,
      /** @type {Stash | null} */
      original: null,
      /** @type {HTMLElement | null} */
      transEl: null,
      /** @type {Array<{ node: Node, value: string, style: string }> | null} */
      runOriginal: null,
      visible: false,
    };
  }
  return unit.state;
}

/** 单位当前的文字（判断是否被页面框架改回去用）。 */
export function currentText(unit) {
  if (unit.kind === 'run') return unit.nodes.map((n) => (n.nodeType === 3 ? /** @type {Text} */ (n).nodeValue : '\n')).join('');
  return unit.el.textContent || '';
}

function translationSpan(inline = false) {
  const span = document.createElement('span');
  span.setAttribute('data-lt-trans', '');
  span.style.cssText = inline ? 'display:inline;margin-inline:.25em;' : 'display:block;margin:.25em 0;text-align:inherit;';
  ourNodes.add(span);
  return span;
}

function fillTranslation(container, unit, translated) {
  if (unit.kind === 'element' && unit.granularity === 'block' && unit.source.refs.length) {
    renderSegments(container, parseTranslated(translated), unit.source.refs, { clone: true });
  } else {
    appendTextWithBreaks(container, translated);
  }
}

/** 还原一个单位（不动翻译缓存）。 */
export function restoreUnit(unit) {
  const state = unit.state;
  if (!state) return;
  beginWrite();
  try {
    if (state.transEl) {
      state.transEl.remove();
      state.transEl = null;
    }
    if (state.original) {
      const { fragment, used } = state.original;
      // 按原来的文档顺序（外层先于内层）：先把各自的原始子节点放回去，再把元素插回原位
      for (const record of used) {
        if (record.stash) record.el.replaceChildren(record.stash);
        if (record.parent) record.parent.insertBefore(record.el, record.prev ? record.prev.nextSibling : record.parent.firstChild);
      }
      state.el.replaceChildren(fragment);
      state.original = null;
    }
    if (state.runOriginal) {
      for (const entry of state.runOriginal) {
        if (entry.node.nodeType === 3) /** @type {Text} */ (entry.node).nodeValue = entry.value;
        else setBreakHidden(entry, false);
      }
      state.runOriginal = null;
    }
    state.applied = null;
    state.mode = null;
  } finally {
    endWrite();
  }
}

/**
 * 把译文写进单位。
 * @param {any} unit
 * @param {string} translated
 * @param {PageMode} mode
 */
export function applyTranslation(unit, translated, mode) {
  const state = stateFor(unit);
  if (state.applied === translated && state.mode === mode) return;
  restoreUnit(unit);
  beginWrite();
  try {
    if (unit.kind === 'run') {
      applyRun(unit, translated, mode);
    } else if (mode === 'replace') {
      const fragment = document.createDocumentFragment();
      while (state.el.firstChild) fragment.appendChild(state.el.firstChild);
      /** @type {any[]} */
      const refs = unit.source.refs || [];
      /** @type {Map<number, { el: Element, stash: DocumentFragment | null, parent: Node | null, prev: Node | null }>} */
      const used = new Map();
      if (unit.granularity === 'block' && refs.length) {
        // 动任何节点之前先记下每个行内元素原来的位置
        const positions = refs.map((ref) => ({ el: ref.el, stash: null, parent: ref.el.parentNode, prev: ref.el.previousSibling }));
        renderSegments(state.el, parseTranslated(translated), refs, {
          adopt: (ref, keepChildren) => {
            if (used.has(ref.id)) return null;
            const record = positions[ref.id - 1];
            used.set(ref.id, record);
            if (!keepChildren) {
              record.stash = document.createDocumentFragment();
              while (ref.el.firstChild) record.stash.appendChild(ref.el.firstChild);
            }
            return ref.el;
          },
        });
      } else {
        appendTextWithBreaks(state.el, translated);
      }
      // 模型丢掉占位符的图片等整体保留的元素：补一份到末尾，免得替换后消失（原件留在暂存区，还原时顺序不变）
      for (const ref of refs) {
        if (ref.atomic && !used.has(ref.id)) state.el.appendChild(ref.el.cloneNode(true));
      }
      state.original = { fragment, used: [...used.values()].sort((a, b) => refs.findIndex((r) => r.el === a.el) - refs.findIndex((r) => r.el === b.el)) };
    } else {
      const span = translationSpan();
      fillTranslation(span, unit, translated);
      state.transEl = span;
      if (mode === 'bilingual-above') state.el.insertBefore(span, state.el.firstChild);
      else state.el.appendChild(span);
    }
    state.applied = translated;
    state.mode = mode;
  } finally {
    endWrite();
  }
}

/** br 的显隐：原文的 style 记在 entry 里，显示时原样放回。 @param {{ node: Node, style: string }} entry */
function setBreakHidden(entry, hidden) {
  const el = /** @type {HTMLElement} */ (entry.node);
  if (hidden) el.style.display = 'none';
  else if (entry.style) el.setAttribute('style', entry.style);
  else el.removeAttribute('style');
}

/** 文本片段单位：第一个文本节点写译文，其余清空；双语时在片段后插入译文元素。 */
function applyRun(unit, translated, mode) {
  const state = unit.state;
  const texts = unit.nodes.filter((n) => n.nodeType === 3);
  if (!texts.length) return;
  if (mode === 'replace') {
    /** @type {{ node: Node, value: string, style: string }[]} */
    const saved = [];
    for (const node of unit.nodes) {
      if (node.nodeType === 3) saved.push({ node, value: /** @type {Text} */ (node).nodeValue, style: '' });
      else saved.push({ node, value: '', style: /** @type {HTMLElement} */ (node).getAttribute('style') || '' });
    }
    state.runOriginal = saved;
    const brs = saved.filter((entry) => entry.node.nodeType !== 3);
    // 片段首尾的空白是它与相邻行内元素之间的间隔，要留着
    const lead = (texts[0].nodeValue.match(/^\s*/) || [''])[0];
    const tail = (texts[texts.length - 1].nodeValue.match(/\s*$/) || [''])[0];
    const lines = translated.split('\n');
    const keepBreaks = lines.length === texts.length && lines.length > 1 && brs.length === texts.length - 1;
    if (keepBreaks) {
      // 译文行数与片段里的文本节点数一致（中间都有 br）：逐个写入，换行保留
      texts.forEach((node, i) => { node.nodeValue = i === 0 ? lead + lines[0] : i === texts.length - 1 ? lines[i] + tail : lines[i]; });
    } else {
      texts[0].nodeValue = lead + lines.join(' ') + tail;
      for (const node of texts.slice(1)) node.nodeValue = '';
    }
    for (const entry of brs) setBreakHidden(entry, !keepBreaks);
    return;
  }
  const anchor = unit.nodes[unit.nodes.length - 1];
  // 片段是行内内容，译文也得是行内元素，否则会把这一行截断
  const span = translationSpan(true);
  appendTextWithBreaks(span, translated);
  state.transEl = span;
  if (mode === 'bilingual-above') {
    texts[0].parentNode?.insertBefore(span, texts[0]);
  } else if (anchor.parentNode) {
    anchor.parentNode.insertBefore(span, anchor.nextSibling);
  }
}
