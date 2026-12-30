/**
 * 本地 OCR 的版式重建：把 Tesseract 的识别结果（块 → 段 → 行 → 词，每个词带坐标）还原成按阅读顺序排列、
 * 段落分明的文本。
 *
 * Tesseract 自己的分段不可靠：会把标题并进正文、把一段话拆成几块、分栏或侧栏和正文串成一行。
 * 这里只信它的词框坐标，自己做：版面切分定阅读顺序（XY-cut，被切开的行分栏重识别）→ 表格 → 行归段
 * （行距、行高、缩进）→ 列表。纯函数，不依赖 DOM / chrome。
 *
 * 长度单位统一用 Tesseract 估的行高（rowAttributes.rowHeight ≈ 1.25 × 字号），不随这一行有没有上下伸部而变。
 */

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
/** 汉字或全角标点 */
const cjkish = (ch) => Boolean(ch) && (CJK_RE.test(ch) || /[\u3000-\u303f\uff00-\uffef]/.test(ch));
const median = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * @typedef {{ x0: number, y0: number, x1: number, y1: number }} Box
 * @typedef {{ text: string, x0: number, y0: number, x1: number, y1: number, conf: number }} Word
 * @typedef {{ words: Word[], x0: number, y0: number, x1: number, y1: number, row: number, para: string, text: string }} Line
 * @typedef {Box & { kind: 'line', line: Line }} LineUnit
 * @typedef {Box & { kind: 'table', rows: LineUnit[][] }} TableUnit
 * @typedef {LineUnit | TableUnit} Unit
 * @typedef {{ left: number, top: number, width: number, height: number }} Rect
 */

/** @param {Line} line @returns {LineUnit} */
const lineUnit = (line) => ({ kind: 'line', line, x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 });

/**
 * 把块结构摊平成行。每行带：词（含坐标、置信度）、外框、行高估计、所属的 Tesseract 段落。
 * @param {any[]} blocks
 * @returns {Line[]}
 */
export function ocrLines(blocks) {
  /** @type {Line[]} */
  const lines = [];
  (Array.isArray(blocks) ? blocks : []).forEach((block, bi) => {
    // 10 以上是图片、分隔线、噪点块，没有文字
    if (block.blocktype != null && block.blocktype >= 10) return;
    (block.paragraphs || []).forEach((para, pi) => {
      (para.lines || []).forEach((line) => {
        const words = (line.words || [])
          .filter((w) => w?.bbox && String(w.text || '').trim())
          .map((w) => ({ text: String(w.text).replace(/\s+/g, ''), x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, conf: Number(w.confidence) || 0 }));
        if (!words.length) return;
        const row = Number(line.rowAttributes?.rowHeight) || line.bbox.y1 - line.bbox.y0;
        lines.push({
          words,
          x0: Math.min(...words.map((w) => w.x0)),
          y0: Math.min(...words.map((w) => w.y0)),
          x1: Math.max(...words.map((w) => w.x1)),
          y1: Math.max(...words.map((w) => w.y1)),
          row,
          para: `${bi}:${pi}`,
          text: joinWords(words, row),
        });
      });
    });
  });
  return lines;
}

/** 两段文字相接处要不要空格：两边都是汉字（或全角标点）就不要，否则看间距。 */
function glue(left, right, gap, unit) {
  if (!left || !right) return '';
  if (cjkish(left.slice(-1)) && cjkish(right[0])) return '';
  return gap >= 0.15 * unit ? ' ' : '';
}

/** 一行里的词拼成文本：汉字之间直接相连，词间距够一个空格才加空格。 */
function joinWords(words, unit) {
  let out = '';
  for (let i = 0; i < words.length; i++) {
    if (i) out += glue(out, words[i].text, words[i].x0 - words[i - 1].x1, unit);
    out += words[i].text;
  }
  return out;
}

/** 认出的字数（不含空白）和按长度加权的平均置信度。置信度太低的词多半是噪点，不计。 */
export function ocrStats(lines) {
  let chars = 0;
  let conf = 0;
  for (const line of lines) {
    for (const w of line.words) {
      const n = w.text.length;
      if (!n || w.conf < 30) continue;
      chars += n;
      conf += n * w.conf;
    }
  }
  return { chars, conf: chars ? conf / chars : 0 };
}

/** 正文字号的估计（版式用的长度单位）：按词数加权的行高中位数。 */
export function ocrRowHeight(lines) {
  const rows = [];
  for (const line of lines) for (let i = 0; i < line.words.length; i++) rows.push(line.row);
  return median(rows);
}

/** 字到底有多大：行高估计分得离谱时（并行、粘连的行）用字框高度兜底。 */
export function ocrTextSize(lines) {
  const glyphs = [];
  for (const line of lines) for (const w of line.words) glyphs.push(w.y1 - w.y0);
  return Math.min(ocrRowHeight(lines), 1.25 * median(glyphs));
}

/**
 * 小字图片要不要放大再识别一遍：字不到 19 像素左右（行高 24）时 Tesseract 对中文的错误率很高，放大 2～3 倍后明显下降。
 * @param {{ row: number, width: number, height: number }} info
 * @returns {number} 放大倍数，1 表示不用放大
 */
export function ocrUpscale({ row, width, height }) {
  if (!(row > 0) || row >= 24) return 1;
  let factor = row < 12 ? 3 : 2;
  // 放大后的像素数封顶，整屏截图不至于太大
  while (factor > 1 && width * height * factor * factor > 12e6) factor -= 1;
  return factor;
}

// ---------- 列表标记 ----------

const BULLET_CHARS = '•·●○◦▪■◆◇★☆.,。、-–—‣⁃*:;';
const NUMBERED = String.raw`(?:\d{1,2}|[a-zA-Z]|[ivxlcIVXLC]{1,4})[.、)）]|[（(]\d{1,2}[)）]|[①-⑳㈠-㈩⑴-⑽]`;
const NUMBERED_RE = new RegExp(`^(?:${NUMBERED})$`);
const GLUED_RE = new RegExp(`^(${NUMBERED})([\\p{L}\\u3400-\\u9fff（(“"'$].{2,})$`, 'u');

/**
 * 行首是不是列表标记。实心圆点常被认成「。」「e」之类的小字符，所以主要看形状：又小、垂直居中、后面留空。
 * @param {Line} line
 * @returns {{ marker: string, words: Word[] } | null} marker 是输出用的标记，words 是标记后面的词
 */
function listMarker(line) {
  const [first, next] = line.words;
  if (!next) return null;
  const w = first.x1 - first.x0;
  const h = first.y1 - first.y0;
  const lineH = line.y1 - line.y0;
  const gap = next.x0 - first.x1;
  const center = first.y0 + first.y1;
  if (
    first.text.length <= 2 && h <= 0.6 * lineH && w <= 0.6 * lineH && gap >= 0.3 * line.row &&
    center > 2 * line.y0 + lineH * 0.3 && center < 2 * line.y0 + lineH * 1.7 &&
    [...first.text].every((ch) => BULLET_CHARS.includes(ch) || 'eEoO'.includes(ch))
  ) {
    return { marker: '•', words: line.words.slice(1) };
  }
  if (NUMBERED_RE.test(first.text) && (gap >= 0.12 * line.row || first.text.length <= 2)) {
    return { marker: first.text, words: line.words.slice(1) };
  }
  // 「1.Time-box」这种标记和正文连在一个词里：按字数比例劈开
  const glued = first.text.match(GLUED_RE);
  if (glued) {
    const x0 = first.x0 + (first.x1 - first.x0) * (glued[1].length / first.text.length);
    return { marker: glued[1], words: [{ ...first, text: glued[2], x0 }, ...line.words.slice(1)] };
  }
  return null;
}

/** 列表项的文本：标记 + 空格 + 正文（「1、」「(1)」这类后面不留空格）。 */
function listItemText(marker, words, row) {
  const rest = joinWords(words, row);
  return `${marker}${/[、)）]$/.test(marker) ? '' : ' '}${rest}`;
}

// ---------- 版面切分 ----------

/** 按纵向重叠把单位归成行（数组上带 y0 / y1）。 @returns {Unit[][] & { y0: number, y1: number }[]} */
function groupRows(units) {
  /** @type {any} */
  const rows = [];
  for (const unit of [...units].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)) {
    const row = rows[rows.length - 1];
    if (row && row.y1 - unit.y0 >= 0.5 * Math.min(unit.y1 - unit.y0, row.y1 - row.y0)) {
      row.push(unit);
      row.y1 = Math.max(row.y1, unit.y1);
    } else {
      rows.push(Object.assign([unit], { y0: unit.y0, y1: unit.y1 }));
    }
  }
  return rows;
}

/**
 * 表格：连续几行都是「多个单元格、单元格之间留白很宽、上下行的左边线对齐」，而且各列都不宽。
 * 识别成表格后按行输出（单元格用「 | 」隔开），不再参与切栏。
 * @param {Unit[]} units
 * @param {number} unit
 * @returns {Unit[][]}
 */
function findTables(units, unit) {
  const rows = groupRows(units.filter((u) => u.kind === 'line'));
  for (const row of rows) row.sort((a, b) => a.x0 - b.x0);
  const multiCell = (row) => {
    if (row.length < 2) return false;
    const h = median(row.map((u) => u.y1 - u.y0));
    return row.every((u, i) => !i || u.x0 - row[i - 1].x1 >= 1.5 * h);
  };
  const aligned = (a, b) => {
    const matched = b.filter((cell) => a.some((other) => Math.abs(other.x0 - cell.x0) <= 0.75 * unit)).length;
    return matched >= Math.min(2, a.length, b.length);
  };
  const narrow = (group) => {
    const columns = Math.max(...group.map((row) => row.length));
    for (let c = 0; c < columns; c++) {
      const widths = group.map((row) => row[c]).filter(Boolean).map((cell) => cell.x1 - cell.x0);
      if (median(widths) >= 10 * unit) return false;
    }
    return true;
  };
  /** @type {Unit[][]} */
  const tables = [];
  for (let i = 0; i < rows.length; i++) {
    if (!multiCell(rows[i])) continue;
    const group = [rows[i]];
    while (i + 1 < rows.length && multiCell(rows[i + 1]) && aligned(group[0], rows[i + 1]) && rows[i + 1].y0 - rows[i].y1 <= 3.5 * unit) {
      group.push(rows[++i]);
    }
    if (group.length >= 2 && narrow(group)) tables.push(group.flat());
  }
  return tables;
}

const tableUnit = (group) => ({
  kind: 'table',
  // 同一行里按从左到右排：括号、数字伸到上一行去的单元格，纵坐标会偏小
  rows: groupRows(group).map((row) => [...row].sort((a, b) => a.x0 - b.x0)),
  x0: Math.min(...group.map((u) => u.x0)),
  y0: Math.min(...group.map((u) => u.y0)),
  x1: Math.max(...group.map((u) => u.x1)),
  y1: Math.max(...group.map((u) => u.y1)),
});

/** 把单位里的表格找出来打包成表格单位。 @returns {Unit[]} */
function withTables(units, unit) {
  let out = units;
  for (const group of findTables(units, unit)) {
    out = out.filter((u) => !group.includes(u));
    out.push(tableUnit(group));
  }
  return out;
}

/** 这一侧是不是右对齐（聊天气泡常见）：右边线整齐、左边线参差。 */
function rightAligned(units, unit) {
  const lines = units.filter((u) => u.kind === 'line');
  if (lines.length < 2) return false;
  const spread = (values) => {
    const m = median(values);
    return median(values.map((v) => Math.abs(v - m)));
  };
  return spread(lines.map((l) => l.x1)) <= 0.3 * unit && spread(lines.map((l) => l.x0)) > 0.8 * unit;
}

/** 一侧里有没有被另一侧的行填满的大空洞（聊天气泡一左一右交替时会这样，真正的分栏不会）。 */
function hasInterleavedHole(side, other, unit) {
  const sorted = side.filter((u) => u.kind === 'line').sort((a, b) => a.y0 - b.y0);
  for (let i = 1; i < sorted.length; i++) {
    const top = sorted[i - 1].y1;
    const bottom = sorted[i].y0;
    if (bottom - top > 3 * unit && other.some((u) => u.y0 + u.y1 > top * 2 && u.y0 + u.y1 < bottom * 2)) return true;
  }
  return false;
}

/** 横跨空白带的一行是不是「两栏被并成了一行」：拆开后两半的左边缘要分别对上各自那一栏的左边缘。页眉、通栏标题不算。 */
function isMergedLine(unit, left, right, leftEdge, rightEdge, unitHeight) {
  const words = /** @type {LineUnit} */ (unit).line.words;
  const leftWords = words.filter((w) => w.x1 <= left + 1);
  const rightWords = words.filter((w) => w.x0 >= right - 1);
  if (!leftWords.length || !rightWords.length) return false;
  const x0 = (list) => Math.min(...list.map((w) => w.x0));
  return Math.abs(x0(leftWords) - leftEdge) <= 0.5 * unitHeight && Math.abs(x0(rightWords) - rightEdge) <= 0.5 * unitHeight;
}

/** 在 rect 里找一条竖向的空白带，左右两侧都有内容，而且两侧各自是连续的一栏。找不到返回 null。 */
function findVerticalBand(rect, units, unit) {
  const minWidth = Math.max(1.5 * unit, 0.02 * (rect.x1 - rect.x0));
  const boxes = units.flatMap((u) => (u.kind === 'line' ? u.line.words.map((w) => [w.x0, w.x1]) : [[u.x0, u.x1]]));
  boxes.sort((a, b) => a[0] - b[0]);
  /** @type {[number, number][]} */
  const bands = [];
  let cover = rect.x0;
  for (const [x0, x1] of boxes) {
    if (x0 - cover >= minWidth) bands.push([cover, x0]);
    cover = Math.max(cover, x1);
  }
  if (rect.x1 - cover >= minWidth) bands.push([cover, rect.x1]);
  for (const [left, right] of bands.sort((a, b) => b[1] - b[0] - (a[1] - a[0]))) {
    const crossing = units.filter((u) => u.x1 > left + 1 && u.x0 < right - 1);
    const leftUnits = units.filter((u) => u.x1 <= left + 1);
    const rightUnits = units.filter((u) => u.x0 >= right - 1);
    if (leftUnits.length < 2 || rightUnits.length < 2) continue;
    if (rightAligned(leftUnits, unit) || rightAligned(rightUnits, unit)) continue;
    // 两边都被对方的行插空才是聊天气泡那种交替排法（横跨的行拆开后两边都有，算在一起）
    if (hasInterleavedHole([...leftUnits, ...crossing], rightUnits, unit) && hasInterleavedHole([...rightUnits, ...crossing], leftUnits, unit)) continue;
    // 横跨空白带的行：是两栏并行就拆开，是通栏的页眉、标题就说明这里还不能分栏
    const edge = (side) => median(side.filter((u) => u.kind === 'line').map((u) => u.x0));
    if (crossing.some((u) => u.kind !== 'line' || !isMergedLine(u, left, right, edge(leftUnits), edge(rightUnits), unit))) continue;
    return [left, right];
  }
  return null;
}

/** 竖着把一行切成两行（Tesseract 把两栏并成一行时用）。 @returns {LineUnit[]} */
function splitLine(unit, left, right) {
  const part = (words) => {
    const line = {
      ...unit.line,
      words,
      x0: Math.min(...words.map((w) => w.x0)),
      y0: Math.min(...words.map((w) => w.y0)),
      x1: Math.max(...words.map((w) => w.x1)),
      y1: Math.max(...words.map((w) => w.y1)),
    };
    line.text = joinWords(words, line.row);
    return /** @type {LineUnit} */ ({ kind: 'line', line, x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 });
  };
  const words = unit.line.words;
  return [part(words.filter((w) => w.x1 <= left + 1)), part(words.filter((w) => w.x0 >= right - 1))].filter((u) => u.line.words.length);
}

/**
 * XY-cut：先找竖向空白带分左右（分栏），找不到再找最大的横向间隙分上下（标题、正文），
 * 递归到切不动为止，得到按阅读顺序排列的区域列表。
 * @param {Box} rect
 * @param {Unit[]} units
 * @param {{ unit: number, recognizeRegion?: (rect: Rect) => Promise<any[]> }} ctx
 * @param {number} [depth]
 * @returns {Promise<Unit[][]>}
 */
async function xyCut(rect, units, ctx, depth = 0) {
  if (units.length < 2 || depth > 60) return [units];
  const { unit } = ctx;
  const band = findVerticalBand(rect, units, unit);
  if (band) {
    const [left, right] = band;
    /** @type {Unit[]} */
    const leftUnits = [];
    /** @type {Unit[]} */
    const rightUnits = [];
    let split = false;
    for (const u of units) {
      if (u.x1 <= left + 1) leftUnits.push(u);
      else if (u.x0 >= right - 1) rightUnits.push(u);
      else {
        // 一行横跨空白带：两栏被 Tesseract 并成了一行，先按词拆开
        const [l, r] = splitLine(/** @type {LineUnit} */ (u), left, right);
        if (l) leftUnits.push(l);
        if (r) rightUnits.push(r);
        split = true;
      }
    }
    const sides = [
      { rect: { x0: rect.x0, y0: rect.y0, x1: left, y1: rect.y1 }, units: leftUnits },
      { rect: { x0: right, y0: rect.y0, x1: rect.x1, y1: rect.y1 }, units: rightUnits },
    ];
    // 拆开过的那一行里，挤在一起的两栏文字互相干扰（侧栏项被认错），整侧重新识别一遍
    if (split && ctx.recognizeRegion) {
      for (const side of sides) {
        const { x0, y0, x1, y1 } = side.rect;
        if (!side.units.length || x1 - x0 < 2 || y1 - y0 < 2) continue;
        const tables = side.units.filter((u) => u.kind === 'table');
        const inside = (line) => tables.some((t) => line.x0 >= t.x0 && line.x1 <= t.x1 && line.y0 >= t.y0 && line.y1 <= t.y1);
        const fresh = ocrLines(await ctx.recognizeRegion({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 })).filter((line) => !inside(line));
        if (fresh.length) side.units = [...tables, ...fresh.map(lineUnit)];
      }
      for (const side of sides) side.units = withTables(side.units, unit);
    }
    return [
      ...(await xyCut(sides[0].rect, sides[0].units, ctx, depth + 1)),
      ...(await xyCut(sides[1].rect, sides[1].units, ctx, depth + 1)),
    ];
  }
  // 横向切：在最大的「节」间隙处分开（标题前后、页眉页脚）。段落之间的间隙不到这个量，不会被切开
  const rows = groupRows(units);
  let cut = -1;
  let widest = 1.6 * unit;
  for (let i = 1; i < rows.length; i++) {
    const gap = rows[i].y0 - rows[i - 1].y1;
    if (gap >= widest) {
      widest = gap;
      cut = i;
    }
  }
  if (cut < 0) return [units];
  return [
    ...(await xyCut({ x0: rect.x0, y0: rect.y0, x1: rect.x1, y1: rows[cut].y0 }, rows.slice(0, cut).flat(), ctx, depth + 1)),
    ...(await xyCut({ x0: rect.x0, y0: rows[cut - 1].y1, x1: rect.x1, y1: rect.y1 }, rows.slice(cut).flat(), ctx, depth + 1)),
  ];
}

// ---------- 行归段 ----------

const TERMINAL_RE = /[.!?。！？…]["'”’）)」』]*$/;

/** 一行字号的可比估计：词框高度的 25 分位。Tesseract 的行高估计在短行、粘连行上不靠谱，词框又常被表格线撑高。 */
function styleHeight(line) {
  const heights = line.words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
  return heights.length < 4 ? line.row : heights[Math.floor(heights.length * 0.25)];
}

/** 两行是不是同一种字号：行高估计和词框高度都说不同才算不同。 */
const sameStyle = (a, b) => {
  const ratio = (x, y) => Math.min(x, y) / Math.max(x, y);
  return ratio(styleHeight(a), styleHeight(b)) >= 0.8 || ratio(a.row, b.row) >= 0.85;
};

/** 两行相接处要不要加空格：汉字之间不加；网址被折到下一行也不加。 */
function joiner(left, right) {
  if (/\b(https?:\/\/|www\.)\S*$/.test(left) && /\S/.test(right[0])) return '';
  return glue(left, right, Infinity, 0);
}

/**
 * 把按阅读顺序排好的单位归成段落。
 * @param {Unit[]} units
 * @param {number} unit
 * @param {number} pitchRatio 段落内部的行距 / 行高（Tesseract 分出多行的段的中位数），用来比较行距
 * @returns {{ kind: 'text' | 'list' | 'table', text: string }[]}
 */
function paragraphs(units, unit, pitchRatio) {
  /** @type {{ kind: 'text' | 'list' | 'table', text?: string, lines?: Line[], head?: Word[], left?: number, marker?: string }[]} */
  const out = [];
  // 同一栏：横向重叠够多，或者紧紧挨着（段末短行在左边线、首行缩进，重叠会很少）
  const sameColumn = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) >= 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0) || Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1) < 1.5 * unit;
  const pitchOf = (para) => (para.lines.length > 1 ? median(para.lines.slice(1).map((l, i) => l.y0 - para.lines[i].y0)) / unit : pitchRatio);
  for (const u of units) {
    if (u.kind === 'table') {
      out.push({ kind: 'table', text: u.rows.map((row) => row.map((cell) => cell.line.text).join(' | ')).join('\n') });
      continue;
    }
    const line = u.line;
    const marker = listMarker(line);
    const cur = out[out.length - 1];
    let merge = false;
    if (cur?.lines && !marker) {
      const prev = cur.lines[cur.lines.length - 1];
      const sameRow = Math.min(prev.y1, line.y1) - Math.max(prev.y0, line.y0) >= 0.5 * Math.min(prev.y1 - prev.y0, line.y1 - line.y0);
      const gap = line.x0 - prev.x1;
      // 同一视觉行被拆成两段（表格下面的正文常被按表格的列切开）：紧挨着就接回同一行
      if (sameRow && prev.text.endsWith(line.text)) continue;
      if (sameRow && gap >= -0.5 * unit && gap < 1.5 * unit) {
        prev.text += glue(prev.text, line.text, gap, unit) + line.text;
        prev.x1 = Math.max(prev.x1, line.x1);
        prev.y0 = Math.min(prev.y0, line.y0);
        prev.y1 = Math.max(prev.y1, line.y1);
        continue;
      }
    }
    if (cur?.lines && !marker && sameColumn(cur.lines[cur.lines.length - 1], line)) {
      const prev = cur.lines[cur.lines.length - 1];
      const pitch = (line.y0 - prev.y0) / unit;
      const indent = (line.x0 - Math.min(...cur.lines.map((l) => l.x0))) / unit;
      // 这一栏的右边线：和上一行横向重叠的行里最靠右的；没够到右边线的就是段末
      const right = Math.max(...units.filter((o) => o.kind === 'line' && sameColumn(o.line, prev)).map((o) => o.x1));
      const width = right - cur.left;
      const full = prev.x1 >= right - Math.max(0.1 * width, 3 * unit);
      if (sameStyle(line, prev)) {
        if (line.para === prev.para) {
          // Tesseract 认为是同一段：行距突然拉大、突然缩进，或者上一行已经是段末（没顶到右边线还带句末标点）才拆开。
          // 单行时的缩进可能是列表的悬挂缩进，先信它；外框高得离谱说明它把下一行也框进去了，缩进不可信
          const skew = cur.lines.length === 1 || prev.y1 - prev.y0 > 1.8 * prev.row;
          merge = pitch <= 1.3 * pitchOf(cur) && (indent <= 0.6 || (skew && indent <= 3)) && (full || !TERMINAL_RE.test(prev.text));
        } else {
          // Tesseract 分了段：窄栏里每行都短，没有「顶到右边线」可说，不并；宽栏里上一行顶到右边线、这一行不缩进、
          // 行距和段内一致才并回去（它常把一段话拆成几块）
          merge = width >= 10 * unit && pitch <= 1.35 * pitchOf(cur) && indent <= 0.6 && full;
        }
      }
    }
    if (merge) {
      cur.lines.push(line);
      cur.left = Math.min(cur.left, line.x0);
    } else {
      out.push({ kind: marker ? 'list' : 'text', lines: [line], head: marker?.words, left: line.x0, marker: marker?.marker });
    }
  }
  const texts = out.filter((p) => p.lines);
  const start = (p) => (p.marker ? p.head[0].x0 : p.lines[0].x0);
  // 圆点多半认不出来：和列表项文字左边缘对齐、同样字号的相邻单行段落，也算列表项（从后往前，顺着列表一路传下去）
  for (let i = texts.length - 1; i >= 0; i--) {
    const p = texts[i];
    if (p.kind !== 'text' || p.lines.length !== 1) continue;
    const neighbor = texts[i + 1]?.kind === 'list' ? texts[i + 1] : texts[i - 1]?.kind === 'list' ? texts[i - 1] : null;
    if (neighbor && Math.abs(start(neighbor) - p.lines[0].x0) <= 0.6 * unit && sameStyle(neighbor.lines[0], p.lines[0])) {
      p.kind = 'list';
    }
  }
  return out.map((p) => {
    if (!p.lines) return { kind: 'table', text: p.text };
    let text = p.marker ? listItemText(p.marker, p.head, p.lines[0].row) : p.lines[0].text;
    for (const line of p.lines.slice(1)) text += joiner(text, line.text) + line.text;
    return { kind: p.kind, text };
  });
}

/**
 * 完整的本地识别流程：
 *   彩色图识别一遍 → 彩色底较多（聊天气泡之类）时灰度图再识别一遍，取认出字更多的；
 *   → 字太小就用灰度图放大再识别一遍（放大后几乎总是更准，彩色边缘插值出来反而更乱）→ 版式重建（分栏处按区域重识别）。
 * @param {{
 *   size: { width: number, height: number },
 *   colorful: boolean,
 *   recognize: (options: { variant: 'color' | 'gray', factor: number, rectangle?: Rect }) => Promise<any[]>,
 * }} params
 *   - colorful：图里彩色像素是否较多。Tesseract 会把彩色底上的字整块当成图片丢掉，转灰度能救回来；
 *     但灰度也会改变它的版面判断，所以两遍都跑、按字数取舍，普通文档不跑灰度
 *   - recognize：对图片（原色或灰度、放大 factor 倍的那份）识别，可限定一块区域，返回 Tesseract `blocks`
 * @returns {Promise<{ text: string, row: number }>}
 */
export async function recognizeLayout({ size, colorful, recognize }) {
  const chars = (blocks) => ocrStats(ocrLines(blocks)).chars;
  /** @type {{ variant: 'color' | 'gray', factor: number, blocks: any[], chars: number }} */
  let best = { variant: 'color', factor: 1, blocks: await recognize({ variant: 'color', factor: 1 }), chars: 0 };
  best.chars = chars(best.blocks);
  // 备选认出的字不明显更少就换成它（margin 是「比它多多少才算明显」）
  const consider = async (variant, factor, margin) => {
    const blocks = await recognize({ variant, factor });
    const n = chars(blocks);
    if (n > best.chars / margin) best = { variant, factor, blocks, chars: n };
  };
  if (colorful) await consider('gray', 1, 1.03);
  const upscale = ocrUpscale({ row: ocrTextSize(ocrLines(best.blocks)), ...size });
  if (upscale > 1) await consider('gray', upscale, 1.15);
  const { variant, factor } = best;
  return rebuildOcrText(best.blocks, { recognizeRegion: (rectangle) => recognize({ variant, factor, rectangle }) });
}

/**
 * 把 Tesseract 识别结果还原成按阅读顺序、分段落好的文本。
 * @param {any[]} blocks Tesseract `output.blocks` 的结果
 * @param {{ recognizeRegion?: (rect: Rect) => Promise<any[]> }} [options]
 *   - recognizeRegion：对图片的一块区域重新识别，返回同样结构的 blocks（坐标仍是整图的）。分栏切开被并成一行的两栏时调用。
 * @returns {Promise<{ text: string, row: number }>}
 */
export async function rebuildOcrText(blocks, { recognizeRegion } = {}) {
  const lines = ocrLines(blocks);
  if (!lines.length) return { text: '', row: 0 };
  const unit = ocrRowHeight(lines);
  // 同一个 Tesseract 段落里相邻两行的行距 / 行高：段落内部的行距，归段时拿来比较
  const pitches = [];
  /** @type {Map<string, Line[]>} */
  const byPara = new Map();
  for (const line of lines) {
    const siblings = byPara.get(line.para) || [];
    if (siblings.length) pitches.push((line.y0 - siblings[siblings.length - 1].y0) / line.row);
    siblings.push(line);
    byPara.set(line.para, siblings);
  }
  const units = withTables(lines.map(lineUnit), unit);
  const root = {
    x0: Math.min(...units.map((u) => u.x0)),
    y0: Math.min(...units.map((u) => u.y0)),
    x1: Math.max(...units.map((u) => u.x1)),
    y1: Math.max(...units.map((u) => u.y1)),
  };
  // 各区域已是阅读顺序，区域内部按行从上到下、行内从左到右
  const ordered = (await xyCut(root, units, { unit, recognizeRegion })).flatMap((leaf) => groupRows(leaf).flatMap((row) => [...row].sort((a, b) => a.x0 - b.x0)));
  const paras = paragraphs(ordered, unit, median(pitches) || 1.6);
  let text = '';
  for (const [i, para] of paras.entries()) {
    if (i) text += para.kind === 'list' && paras[i - 1].kind === 'list' ? '\n' : '\n\n';
    text += para.text;
  }
  return { text, row: unit };
}
