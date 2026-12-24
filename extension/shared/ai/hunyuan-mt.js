import { languageEnglishName, languageLabel } from '../languages.js';
import { streamChat } from './openai.js';

export function isHunyuanMT(model) {
  return /(?:^|\/)hunyuan-mt-7b(?:$|[:@.-])/i.test(String(model));
}

// 混元会重排纯文本列表。将段落 ID 放在 JSON 键上，译文按键回填。
function translationMessage(text, target, style, structured) {
  const chinese = /^zh/i.test(target) || /\p{Script=Han}/u.test(text);
  const prompt = chinese
    ? '把下面的' + (structured ? ' JSON ' : '文本') + '翻译成' + languageLabel(target) +
      (structured ? '，只翻译字符串值，保留键和所有标签。保持简洁，不添加原文、注释或解释。' : '，不要额外解释。')
    : 'Translate the following ' + (structured ? 'JSON values' : 'segment') + ' into ' + languageEnglishName(target) +
      (structured ? '. Keep keys and tags unchanged. Return only the translated JSON.' : ', without additional explanation.');
  return { role: 'user', content: [prompt, style?.trim()].filter(Boolean).join('\n') + '\n\n' + text };
}

// 只有整句无法恢复时才使用文字片段，纯标点留在本地。
function prepare(item) {
  const parts = item.text.split(/(⟦\/?\d+⟧)/g);
  const slots = [];
  parts.forEach((part, i) => {
    if (i % 2 || !/\p{L}/u.test(part)) return;
    slots.push({ i, source: part.trim().replace(/\s*\n\s*/g, ' ') });
  });
  return { item, parts, slots, source: slots.map(slot => slot.source).join('\n') };
}

// 允许同一父元素的子节点按目标语言语序重排，保留每个 ID、父子关系和非空内容。
function structure(value) {
  const stack = [];
  const refs = new Map();
  for (const match of value.matchAll(/⟦(\/?)(\d+)⟧/g)) {
    const id = match[2];
    if (!match[1]) {
      if (refs.has(id)) return null;
      refs.set(id, { parent: stack.at(-1)?.id || '', empty: false });
      stack.push({ id, start: match.index + match[0].length });
    } else {
      const open = stack.pop();
      if (open?.id !== id) return null;
      refs.get(id).empty = !value.slice(open.start, match.index).trim();
    }
  }
  return stack.length ? null : JSON.stringify([...refs].sort(([a], [b]) => Number(a) - Number(b)));
}

function clean(source, value, target) {
  let text = value.trim();
  const expected = structure(source);
  if (expected === null || structure(text) !== expected) return '';
  // 过滤把短名称扩写成定义、示例或多句说明的响应；不截断后冒充译文。
  if (source.length <= 48 && text.length > Math.max(18, source.length * 3)) return '';
  if (/^zh/i.test(target)) {
    if (/^[\w.+-]+$/.test(source) && (/[。！？]/.test(text) ||
        text.toLowerCase().startsWith(source.toLowerCase()) && /是(?:一|指)|用于|指的是/.test(text))) return '';
    // 仅移除短标签原文没有的边缘分隔符，不清理正文内部的标点。
    if (source.length <= 48 && !/[;；:：。.!?！？,，]/.test(source)) {
      text = text.replace(/^[;；、，,\s]+|[;；、，,\s]+$/gu, '');
      const suffix = text.match(/[（(]([^()（）]+)[）)]$/u);
      if (suffix && suffix[1].toLowerCase() === source.toLowerCase() && /\p{Script=Han}/u.test(text)) {
        text = text.slice(0, suffix.index).trim();
      }
    }
    if (text === source && /[a-z]{2,}\s+[a-z]{2,}/i.test(source) && !/\p{Script=Han}/u.test(source)) return '';
  }
  return text;
}

// 翻译会调整语序。比较完整的版本号与数值集合，不能忽略数字缺失或版本号变化。
const numbers = text => (text.replace(/⟦\/?\d+⟧/g, '').match(/\d+(?:\.\d+)*/g) || []).sort().join(',');

// 真实接口可能重写版本比较符、合并空标记。替代符只用于这一条请求，不能写入网页。
function protect(text, alternate) {
  const reserved = new Map();
  let count = 0;
  const source = text.replace(/⟦(\d+)⟧⟦\/\1⟧|(?:[<>]=?|[≤≥])\d+(?:\.\d+)+|⟦(\/?)(\d+)⟧/g,
    (original, atomic, slash, id) => {
      if (id && !alternate) return original;
      const token = atomic ? 'LT_REF_' + atomic : id ? '<' + slash + 'b' + id + '>' : 'LT_VER_' + (++count);
      if (text.includes(token)) return original;
      reserved.set(token, original);
      return token;
    });
  return { source, decode(value) {
    for (const [token, original] of [...reserved].sort(([a], [b]) => b.length - a.length)) {
      const index = value.indexOf(token);
      if (index === -1 || index !== value.lastIndexOf(token)) return '';
      value = value.replace(token, original);
    }
    if (!text.includes('LT_') && /LT_(REF|VER)_/i.test(value)) return '';
    if (!/<\/?\w+\d+>/.test(text) && /<\/?\w+\d+>/.test(value)) return '';
    return value;
  } };
}

function restore(row, paragraph, target) {
  const lines = paragraph.trim().split('\n');
  if (lines.length !== row.slots.length) return null;
  const parts = row.parts.slice();
  for (const [index, slot] of row.slots.entries()) {
    const text = clean(slot.source, lines[index], target);
    if (!text) return null;
    // 版本、数字计数等锚点若不一致，不将这一段写入网页。
    if (numbers(slot.source) !== numbers(text)) return null;
    parts[slot.i] = parts[slot.i].replace(/\S[\s\S]*\S|\S/, () => text);
  }
  return parts.join('');
}

// 实测偶尔返回 "8："译文" 或加 Markdown 围栏。只提取有明确数字键、完整字符串的条目，
// 容忍键旁的全角冒号，不修改译文内的标点，也不按数组位置推测缺失段。
function parseEntries(raw) {
  const pattern = /(?:^|[{,，\n])\s*"(\d+)(?:"\s*[:：]|：)\s*("(?:[^"\\]|\\.)*")(?=\s*[,，}\n]|$)/g;
  const entries = new Map();
  for (const match of raw.matchAll(pattern)) {
    const id = Number(match[1]);
    try {
      entries.set(id, entries.has(id) ? null : JSON.parse(match[2]));
    } catch {
      // 残缺字符串留给补译。
    }
  }
  return entries;
}

async function requestRows(profile, rows, params, emit, structured = true, alternate = false) {
  const { target, style, signal, onRequest } = params;
  const protectedRows = rows.map(row => protect(row.item.text, alternate));
  const source = structured ? JSON.stringify(Object.fromEntries(protectedRows.map((row, i) => [i, row.source]))) : protectedRows[0].source;
  const message = translationMessage(source, target, style, structured);
  let raw = '';
  for await (const chunk of streamChat(profile, [message], { signal, onRequest })) {
    if (signal?.aborted) return;
    if (chunk.delta) raw += chunk.delta;
  }
  if (signal?.aborted) return;
  raw = raw.trim();
  if (!raw) throw Object.assign(new Error('模型未返回译文'), { reason: '模型返回空内容' });
  const entries = structured ? parseEntries(raw) : new Map([[0, raw]]);
  if (!entries.size) return raw;
  for (const [index, value] of entries) {
    const row = rows[index];
    if (!row || !value) continue;
    const text = clean(row.item.text, protectedRows[index].decode(value), target);
    if (text && numbers(row.item.text) === numbers(text)) emit(row, text);
  }
}

export async function translateHunyuanPage(profile, batch, params, accept) {
  const rows = batch.map(prepare);
  const pending = new Set(rows.filter(row => row.slots.length));
  for (const row of rows) if (!row.slots.length) accept(row.item, row.item.text);
  const emit = (row, text) => {
    if (pending.delete(row)) accept(row.item, text);
  };
  if (!pending.size) return;
  const merged = new Set();
  const first = await requestRows(profile, [...pending], params, emit);
  if (first && pending.size > 1) merged.add(first.trim());
  if (!pending.size || params.signal?.aborted) return;

  // 避免把短语拆散交给模型，含代码和链接的段落先以另一种标记重试完整句子。
  const formatted = [...pending].filter(row => /⟦\d+⟧/.test(row.item.text) && row.item.text.length > 16);
  if (formatted.length) await requestRows(profile, formatted, params, emit, true, true);
  // 多处行内元素的句子拆散后常只剩名称、短语和编号。先单独翻译完整句子。
  for (const row of formatted) {
    if (params.signal?.aborted || params.isBlocked?.()) return;
    if (pending.has(row) && (row.item.text.match(/⟦\d+⟧/g) || []).length >= 2 && batch.length > 1) {
      await requestRows(profile, [row], params, emit);
    }
  }
  if (!pending.size || params.signal?.aborted) return;

  // 结构异常的段落拆出文字去重，标记留在本地重组。
  const fragments = new Map();
  for (const row of pending) {
    for (const slot of row.slots) fragments.set(slot.source, prepare({ text: slot.source }));
  }
  const retry = [...fragments.values()];
  const recovered = new Map();
  const recover = (fragment, text) => {
    recovered.set(fragment.source, text);
    for (const row of pending) {
      if (!row.slots.every(slot => recovered.has(slot.source))) continue;
      const result = restore(row, row.slots.map(slot => recovered.get(slot.source)).join('\n'), params.target);
      if (result) emit(row, result);
    }
  };
  // 仅对未恢复的文字做一次合批补译，保留格式标记在本地。
  if (retry.length > 2 && !formatted.length) {
    const unmatched = await requestRows(profile, retry, params, recover);
    if (unmatched) merged.add(unmatched.trim());
  }
  // 只剩无法对齐的片段时，每条只单独请求一次，复用当前 worker，不另开并发。
  // 若接口对单条请求仍返回此前整批的内容，不把这份响应误填到每一段。
  const singles = retry.filter(row => !recovered.has(row.source));
  if (singles.length) params.onFallback?.(singles.length);
  for (const fragment of singles) {
    if (params.signal?.aborted || params.isBlocked?.()) return;
    await requestRows(profile, [fragment], params, (row, text) => {
      if (!merged.has(text)) recover(row, text);
    }, false);
  }
  if (pending.size) params.onIssue?.('单条译文未通过校验');
}
