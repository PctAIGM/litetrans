/**
 * 纯文本工具：分块、清洗 HTML 片段、词性拆分等（不依赖 DOM / chrome）。
 */

/** 多个空白压成一个。 */
export function collapseSpaces(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** 去掉 HTML 标签。只认以字母开头的真标签，保留「<非正式>」这类用法标注。 */
export function stripTags(text) {
  return String(text ?? '').replace(/<\/?[a-zA-Z][^>]*>/g, '');
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  copy: '©', reg: '®', times: '×', middot: '·',
};

/** 解码常见 HTML 实体（后台 Service Worker 没有 DOMParser，只能手写）。 */
export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeFromCode(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (whole, name) => {
      const value = NAMED_ENTITIES[name.toLowerCase()];
      return value === undefined ? whole : value;
    });
}

function safeFromCode(code) {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

/** 去标签 + 解码实体 + 压空白，用于词典接口里的富文本字段。 */
export function cleanHtmlText(text) {
  return collapseSpaces(decodeEntities(stripTags(text)));
}

/** 「int. 喂；你好」→ { pos: 'int.', meanings: ['喂', '你好'] }。 */
export function splitPosMeanings(text) {
  const raw = collapseSpaces(text);
  const match = raw.match(/^([a-zA-Z]{1,6}\.)\s*(.+)$/);
  const pos = match ? match[1] : '';
  const rest = match ? match[2] : raw;
  const meanings = rest
    .split(/[；;]/)
    .map((m) => m.trim())
    .filter(Boolean);
  return { pos, meanings };
}

/** 中日韩文字：词典都是英文词典，中文直接走翻译。 */
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** 去掉划词带入的外围标点和不可见断字符，保留词内撇号、连字符及 C++ 等名称。 */
export function dictionaryTerm(text) {
  return String(text ?? '').replace(/[\u00ad\u200b\ufeff]/g, '')
    .replace(/^[\s"'“”‘’「『《（({\[]+|[\s"'“”‘’」』》）)}\].,!?;:，。！？；：…]+$/gu, '')
    .replace(/’/g, "'").replace(/[‐‑]/g, '-').toLowerCase();
}

/** 选中内容是否是单个英文单词（允许连字符、撇号）；中文等表意文字一律算句子，走翻译。 */
export function isSingleWord(text) {
  const t = dictionaryTerm(text);
  return t.length > 0 && t.length <= 40 && !CJK_RE.test(t) && /^[\p{L}][\p{L}'’\-]*$/u.test(t);
}

/** 是否含有至少一个文字字符（汉字也算）。 */
export function hasLetters(text) {
  return /\p{L}/u.test(String(text ?? ''));
}

/** 相对地址补全。 */
export function toAbsoluteUrl(url, base) {
  const value = String(url ?? '').trim();
  if (!value) return '';
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
}

/** 很长的一行按句末标点切，切不动就按固定长度切。 */
export function hardSplit(block, max) {
  const out = [];
  let rest = block;
  while (rest.length > max) {
    let cut = -1;
    for (let i = Math.min(max - 1, rest.length - 1); i > max * 0.5; i--) {
      if (/[.!?。！？；;\s]/.test(rest[i])) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * 长文本按行切块，每块不超过 maxChars。所有块按顺序拼起来等于原文，
 * 所以块之间的换行信息不会丢。
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function chunkText(text, maxChars = 2500) {
  const src = String(text ?? '');
  if (src.length <= maxChars) return [src];
  const blocks = src.match(/[^\n]+(?:\n+|$)|\n+/g) || [];
  const chunks = [];
  let current = '';
  for (const block of blocks) {
    const pieces = block.length > maxChars ? hardSplit(block, maxChars) : [block];
    for (const piece of pieces) {
      if (current && current.length + piece.length > maxChars) {
        chunks.push(current);
        current = '';
      }
      current += piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 块末尾是什么换行，翻译后就用什么把两块接回去。 */
export function separatorAfter(chunk) {
  const match = String(chunk ?? '').match(/(\n+)$/);
  if (!match) return '';
  return match[1].length >= 2 ? '\n\n' : '\n';
}

const CJK_CHAR = '\\u3400-\\u9fff\\uf900-\\ufaff';
const CJK_PUNCT_OPEN = '\\u2018\\u201c\\uff08\\uff3b\\uff5b\\u300a\\u300c\\u300e\\u3010';
const CJK_PUNCT_CLOSE = '\\u3001-\\u303f\\uff01-\\uff65\\u201d\\u2019\\u300b\\u300d\\u300f\\u3011';

/**
 * 整理本地 OCR 的识别结果：Tesseract 认中文时会在每个汉字之间加空格，中文标点前后也有多余空格，
 * 这里去掉它们；英文单词之间、中英文之间的空格保留。
 * @param {string} text
 */
export function tidyOcrText(text) {
  const both = `[${CJK_CHAR}${CJK_PUNCT_OPEN}${CJK_PUNCT_CLOSE}]`;
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(new RegExp(`(?<=${both})[^\\S\\n]+(?=${both})`, 'g'), '')
    .replace(new RegExp(`[^\\S\\n]+(?=[${CJK_PUNCT_CLOSE}])`, 'g'), '')
    .replace(new RegExp(`(?<=[${CJK_PUNCT_OPEN}])[^\\S\\n]+`, 'g'), '')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
