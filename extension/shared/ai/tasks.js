/**
 * 基于 AI 模型的任务：整段翻译、批量翻译（整页用）、截图识别、连接测试。
 * 只依赖 fetch，后台和扩展页面都能直接调用。
 */

import { chat, streamChat, visionMessage, isRetryable } from './openai.js';
import { ocrSystemPrompt, segmentsSystemPrompt, segmentsUserMessage, translateSystemPrompt, translateUserMessage } from './prompts.js';
import { parseJsonArray } from '../json.js';
import { chunkText, separatorAfter, collapseSpaces } from '../text.js';

export const CHUNK_CHARS = 2500;
export const SEGMENT_BATCH_CHARS = 1500;
export const SEGMENT_BATCH_SIZE = 12;
export const SEGMENT_CONCURRENCY = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 流式输出；在收到第一个字之前失败可以重试，已经开始输出后失败就直接抛出（避免重复文字）。
 * @param {any} profile
 * @param {Array<{ role: string, content: unknown }>} messages
 * @param {{ signal?: AbortSignal, maxTokens?: number, timeoutMs?: number }} [options]
 */
async function* streamWithRetry(profile, messages, { signal, maxTokens, timeoutMs } = {}) {
  for (let attempt = 0; ; attempt++) {
    let started = false;
    try {
      for await (const chunk of streamChat(profile, messages, { signal, maxTokens, timeoutMs })) {
        if (chunk.delta) {
          started = true;
          yield chunk.delta;
        }
      }
      return;
    } catch (err) {
      if (started || !isRetryable(err) || attempt >= 2 || signal?.aborted) throw err;
      await sleep(600 * (attempt + 1));
    }
  }
}

/**
 * 整段翻译，流式产出译文片段。长文本按段落分块依次翻译。
 * @param {object} profile
 * @param {{ text: string, target: string, style?: string, signal?: AbortSignal }} params
 */
export async function* aiTranslateTextStream(profile, { text, target, style, signal }) {
  const system = { role: 'system', content: translateSystemPrompt(target, style) };
  const chunks = chunkText(text, CHUNK_CHARS);
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new Error('已取消');
    const chunk = chunks[i];
    yield* streamWithRetry(profile, [system, translateUserMessage(chunk)], { signal });
    if (i < chunks.length - 1) yield separatorAfter(chunk) || '\n\n';
  }
}

export async function aiTranslateText(profile, params) {
  let out = '';
  for await (const delta of aiTranslateTextStream(profile, params)) out += delta;
  return out;
}

/**
 * 把多段文本按字符预算打包成若干批。
 * @returns {Array<Array<{ index: number, text: string }>>}
 */
export function packBatches(segments, maxChars = SEGMENT_BATCH_CHARS, maxSize = SEGMENT_BATCH_SIZE) {
  const batches = [];
  let current = [];
  let size = 0;
  segments.forEach((segment, index) => {
    const length = String(segment ?? '').length;
    if (current.length && (size + length > maxChars || current.length >= maxSize)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push({ index, text: String(segment ?? '') });
    size += length;
  });
  if (current.length) batches.push(current);
  return batches;
}

async function translateOne(profile, text, { target, style, signal }) {
  const { text: out } = await chat(
    profile,
    [
      { role: 'system', content: translateSystemPrompt(target, style) },
      translateUserMessage(text),
    ],
    { signal },
  );
  return out.trim();
}

async function translateBatch(profile, batch, params) {
  const system = { role: 'system', content: segmentsSystemPrompt(params.target, params.style) };
  let out = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      out = (await chat(profile, [system, segmentsUserMessage(batch.map((b) => b.text))], { signal: params.signal })).text;
    } catch (err) {
      if (!isRetryable(err) || attempt === 2) throw err;
      await sleep(600 * (attempt + 1));
      continue;
    }
    const parsed = parseJsonArray(out, batch.length);
    if (parsed) return parsed;
  }
  // 模型给不出合法数组：逐段单独翻译
  const results = [];
  for (const item of batch) {
    try {
      results.push(await translateOne(profile, item.text, params));
    } catch {
      results.push(item.text);
    }
  }
  return results;
}

/**
 * 批量翻译多段文本（整页翻译用）。过程中产出 `{ type: 'progress', done, total }`，
 * 最后产出 `{ type: 'result', results }`，results 与输入顺序一一对应；某段失败时保留原文。
 * @param {object} profile
 * @param {{ segments: string[], target: string, style?: string, signal?: AbortSignal, concurrency?: number }} params
 */
export async function* aiTranslateSegments(profile, { segments, target, style, signal, concurrency = SEGMENT_CONCURRENCY }) {
  const batches = packBatches(segments);
  const results = segments.map((s) => String(s ?? ''));
  if (!batches.length) {
    yield { type: 'result', results };
    return;
  }

  const events = [];
  let wake = null;
  let done = 0;
  let cursor = 0;
  const push = (event) => {
    events.push(event);
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve();
    }
  };

  const worker = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const index = cursor++;
      if (index >= batches.length) return;
      const batch = batches[index];
      try {
        const translated = await translateBatch(profile, batch, { target, style, signal });
        batch.forEach((item, i) => {
          results[item.index] = (translated[i] ?? item.text).trim();
        });
      } catch {
        // 失败的批次保留原文
      }
      done += batch.length;
      push({ type: 'progress', done, total: segments.length });
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, batches.length)) }, () => worker());
  const all = Promise.all(workers);
  all.then(() => push({ type: 'finished' }));

  for (;;) {
    if (events.length) {
      const event = events.shift();
      if (event.type === 'finished') break;
      yield event;
      continue;
    }
    await new Promise((resolve) => {
      wake = resolve;
    });
  }
  await all;
  yield { type: 'result', results };
}

/**
 * 识别图片中的文字，流式产出。
 * @param {object} profile
 * @param {{ imageDataUrl: string, signal?: AbortSignal }} params
 */
export async function* aiOcrStream(profile, { imageDataUrl, signal }) {
  if (!profile?.supportsVision) throw new Error('这个模型没有勾选“支持图片输入”，无法做截图识别');
  const messages = [
    { role: 'system', content: ocrSystemPrompt() },
    visionMessage('识别这张图片里的全部文字。', imageDataUrl),
  ];
  yield* streamWithRetry(profile, messages, { signal });
}

export async function aiOcr(profile, params) {
  let out = '';
  for await (const delta of aiOcrStream(profile, params)) out += delta;
  return out.trim();
}

/** 测试连接：发一条极短的消息，返回耗时。 */
export async function testProfile(profile) {
  const started = Date.now();
  const { text } = await chat(profile, [{ role: 'user', content: '请只回复 OK' }], {
    timeoutMs: 30000,
    maxTokens: 16,
  });
  return { latencyMs: Date.now() - started, message: collapseSpaces(text).slice(0, 60), ok: true };
}
