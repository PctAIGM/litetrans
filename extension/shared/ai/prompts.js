/**
 * 给模型用的提示词。
 */

import { languageEnglishName } from '../languages.js';

const BASE_RULES = `要求：
1. 只输出译文，不要解释，不要加前言或结语。
2. 保持原文的段落、换行、列表和 Markdown 结构；代码块、代码、网址、专有名词保持原样。
3. 术语准确，语气和文体与原文一致。`;

function withStyle(extra) {
  const style = String(extra || '').trim();
  return style ? `附加要求：\n${style}` : '';
}

/** 整段翻译的系统提示词。 */
export function translateSystemPrompt(targetLanguage, style) {
  const name = languageEnglishName(targetLanguage);
  return `你是一位专业译者。请把用户发来的文本翻译成 ${name}（${targetLanguage}）。\n${BASE_RULES}\n${withStyle(style)}`.trim();
}

export function translateUserMessage(text) {
  return { role: 'user', content: String(text ?? '') };
}

/** 批量翻译多段（整页翻译用）：JSON 数组进、JSON 数组出，保留行内占位符。 */
export function segmentsSystemPrompt(targetLanguage, style) {
  const name = languageEnglishName(targetLanguage);
  return `你是一位专业译者。输入是一个 JSON 数组，每个元素是一段文本，请把每一段都翻译成 ${name}（${targetLanguage}）。
${BASE_RULES}
4. 返回一个长度与输入相同的 JSON 数组，顺序一一对应，只输出 JSON 数组本身，不要 Markdown 代码块。
5. 形如 ⟦1⟧…⟦/1⟧ 的标记是行内元素占位符，必须原样保留（包括编号），不要翻译、删除或新增。
6. 纯数字、代码、网址等无需翻译的内容原样返回。
${withStyle(style)}`.trim();
}

export function segmentsUserMessage(segments) {
  return { role: 'user', content: JSON.stringify(segments) };
}

/** 截图文字识别的系统提示词。 */
export function ocrSystemPrompt() {
  return `你是文字识别引擎。请识别图片中的全部文字：
1. 按原有的段落和换行输出纯文本，保持阅读顺序。
2. 只输出识别到的文字，不要翻译、解释或补充。
3. 标题、列表、表格尽量用 Markdown 表达，代码用代码块。
4. 看不清的内容用 [?] 占位，不要猜测。`;
}
