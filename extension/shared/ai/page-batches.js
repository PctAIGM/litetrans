/** 正文预算不含标题和只读参考段落。 */
export const SEGMENT_BATCH_CHARS = 4000;
export const SEGMENT_BATCH_SIZE = 32;
export const SEGMENT_CONCURRENCY = 3;

/** 在需要拆批时优先从后半批的小标题处切开。 */
export function packBatches(segments, maxChars = SEGMENT_BATCH_CHARS, maxSize = SEGMENT_BATCH_SIZE, headings = new Set()) {
  const items = segments.map((s, index) => ({ index, text: String(s ?? '') }));
  const batches = [];
  for (let start = 0; start < items.length;) {
    let end = start;
    let size = 0;
    let split = start;
    while (end < items.length && end - start < maxSize) {
      const length = items[end].text.length;
      if (end > start && size + length > maxChars) break;
      if (headings.has(end) && (size >= maxChars / 2 || end - start >= maxSize / 2)) split = end;
      size += length;
      end++;
    }
    if (end < items.length && !headings.has(end) && split > start) end = split;
    end = Math.max(start + 1, end);
    batches.push(items.slice(start, end));
    start = end;
  }
  return batches;
}

export function neighborContext(texts, start, end) {
  return {
    before: texts.slice(Math.max(0, start - 3), start).join('\n').slice(-900),
    after: texts.slice(end, end + 2).join('\n').slice(0, 600),
  };
}
