/**
 * 从模型输出里稳妥地取出 JSON 数组。
 * 模型偶尔会加 Markdown 代码块、前言或尾注，这里逐个 `[` 尝试，取第一个能解析通的配平 `...]`。
 */

/** 从 from 开始找第一个配平且能解析成 JSON 的 `[...]`；找不到返回 null。 */
export function extractBracketed(text, from = 0) {
  const source = String(text ?? '');
  for (let start = source.indexOf('[', from); start >= 0; start = source.indexOf('[', start + 1)) {
    const candidate = balancedFrom(source, start);
    if (!candidate) continue;
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // 前言里的 [x] 之类不是 JSON，继续找
    }
  }
  return null;
}

function balancedFrom(source, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0 && ch === ']') return source.slice(start, i + 1);
      if (depth <= 0) return null;
    }
  }
  return null;
}

/** 去掉代码块标记与尾逗号后得到候选文本。 */
function candidatesOf(text) {
  const trimmed = String(text || '').trim();
  const list = [trimmed];
  const unfenced = trimmed.replace(/```[a-zA-Z]*\s*/g, '').trim();
  if (unfenced !== trimmed) list.push(unfenced);
  return list;
}

/** 宽松解析：先原样解析，再逐个 `[` 尝试，最后容忍尾逗号。 */
export function parseJsonLoose(text) {
  const primary = candidatesOf(text);
  for (const candidate of primary) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 换下一种
    }
  }
  const bracketed = [];
  for (const candidate of primary) {
    const found = extractBracketed(candidate);
    if (found) bracketed.push(found);
  }
  for (const candidate of bracketed) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 换下一种
    }
  }
  const repaired = [...primary, ...bracketed]
    .map((c) => c.replace(/,\s*([\]}])/g, '$1'))
    .find((c) => {
      try {
        JSON.parse(c);
        return true;
      } catch {
        return false;
      }
    });
  if (repaired) {
    try {
      return JSON.parse(repaired);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 解析成字符串数组；长度与期望不符时返回 null。
 * @param {string} text
 * @param {number} [expected]
 */
export function parseJsonArray(text, expected) {
  const value = parseJsonLoose(text);
  if (!Array.isArray(value)) return null;
  const items = value.map((v) => (typeof v === 'string' ? v : v == null ? '' : String(v)));
  if (typeof expected === 'number' && items.length !== expected) return null;
  return items;
}
