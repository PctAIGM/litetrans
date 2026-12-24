/**
 * 基于 AI 模型的任务：整段翻译、批量翻译（整页用）、截图识别、连接测试。
 * 只依赖 fetch，后台和扩展页面都能直接调用。
 */

import { isHunyuanMT, translateHunyuanPage } from './hunyuan-mt.js';
import { chat, streamChat, visionMessage, isRetryable } from './openai.js';
import { ocrSystemPrompt, segmentsSystemPrompt, segmentsUserMessage, translateSystemPrompt, translateUserMessage } from './prompts.js';
import { packBatches, neighborContext, SEGMENT_CONCURRENCY } from './page-batches.js';
export { packBatches, SEGMENT_BATCH_CHARS, SEGMENT_BATCH_SIZE, SEGMENT_CONCURRENCY } from './page-batches.js';
import { chunkText, separatorAfter, collapseSpaces } from '../text.js';

export const CHUNK_CHARS = 2500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 流式输出；在收到第一个字之前失败可以重试，已经开始输出后失败就直接抛出（避免重复文字）。
 * @param {any} profile
 * @param {Array<{ role: string, content: unknown }>} messages
 * @param {{ signal?: AbortSignal, maxTokens?: number, timeoutMs?: number, onRequest?: (active: boolean) => void }} [options]
 */
async function* streamWithRetry(profile, messages, { signal, maxTokens, timeoutMs, onRequest } = {}) {
  for (let attempt = 0; ; attempt++) {
    let started = false;
    try {
      for await (const chunk of streamChat(profile, messages, { signal, maxTokens, timeoutMs, onRequest })) {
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

async function translateOne(profile, text, { target, style, signal, onRequest }) {
  const { text: out } = await chat(
    profile,
    [
      { role: 'system', content: translateSystemPrompt(target, style) },
      translateUserMessage(text),
    ],
    { signal, onRequest },
  );
  return out.trim();
}

// 只接收本次请求中未完成的 ID，防止漏行、重复或乱序导致译文错位。
async function translateBatch(profile, batch, params, accept, depth = 0) {
  const { target, style, signal, context, onRequest } = params;
  if (isHunyuanMT(profile.model)) {
    return translateHunyuanPage(profile, batch, params, accept);
  }
  const pending = new Map(batch.map(item => [item.index, item]));
  const system = { role: 'system', content: segmentsSystemPrompt(target, style) };
  const consume = (value) => {
    if (Array.isArray(value) && !Number.isInteger(value[0])) {
      for (const row of value) consume(row);
      return;
    }
    const [id, text] = Array.isArray(value) ? value : [value?.id, value?.text];
    const item = pending.get(id);
    if (!item || typeof text !== 'string' || !text.trim()) return;
    pending.delete(id);
    accept(item, text.trim());
  };
  const parse = (line) => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    consume(value);
  };
  let oversized = false;
  for (let attempt = 0; attempt < 2 && pending.size; attempt++) {
    if (signal?.aborted) return;
    const items = [...pending.values()];
    const refs = context.groups ? { ...context, groups: items.map(item => context.groups[item.index]) } : context;
    const request = segmentsUserMessage(items, refs);
    let raw = '';
    let buffer = '';
    const initial = pending.size;
    try {
      for await (const { delta } of streamChat(profile, [system, request], { signal, onRequest })) {
        if (!delta) continue;
        if (signal?.aborted) return;
        raw += delta;
        const lines = (buffer + delta).split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) parse(line.trim().replace(/,$/, ''));
        // 有些服务在最后一条译文后迟迟不发换行或结束标记。
        if (/[\]}]\s*$/.test(buffer)) parse(buffer);
        if (!pending.size) return;
      }
      if (pending.size && raw.includes('\n')) parse(raw.trim());
      // 空响应或完全不符合协议时，禁止把同一批反复二分重发。
      if (pending.size === initial && !raw.trim()) return;
    } catch (err) {
      if (signal?.aborted) return;
      if (err.status === 413 || (err.status === 400 && /context.length|too many tokens|maximum context/i.test(err.message))) {
        oversized = true;
        break;
      }
      if (err.status === 429 || pending.size === initial) throw err;
    }
  }

  if (!pending.size || signal?.aborted) return;
  const missing = [...pending.values()];
  if (oversized && missing.length > 2 && depth < 2) {
    const mid = Math.ceil(missing.length / 2);
    for (const part of [missing.slice(0, mid), missing.slice(mid)]) {
      await translateBatch(profile, part, { ...params, context: { title: context.title, groups: context.groups } }, accept, depth + 1);
    }
    return;
  }
  // 限制异常模型的请求放大，只有少量缺段才逐条兜底。
  if (missing.length > 2) return;
  for (const item of missing) {
    if (signal?.aborted) return;
    try {
      const text = await translateOne(profile, item.text, params);
      if (text && !signal?.aborted) accept(item, text);
    } catch {
      // 失败保留原文
    }
  }
}

/**
 * 批量翻译多段文本（整页翻译用）。过程中产出 `{ type: 'progress', done, total }`，
 * 最后产出 `{ type: 'result', results }`，results 与输入顺序一一对应；某段失败时保留原文。
 * @param {object} profile
 * @param {{ segments: string[], context?: object, trackRequests?: boolean, target: string, style?: string, signal?: AbortSignal, concurrency?: number }} params
 */
export async function* aiTranslateSegments(profile, { segments, context, trackRequests = false, target, style, signal, concurrency = SEGMENT_CONCURRENCY }) {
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

  let blocked = false;
  const worker = async () => {
    for (;;) {
      if (signal?.aborted || blocked) return;
      const index = cursor++;
      if (index >= batches.length) return;
      const batch = batches[index];
      const unfinished = new Set(batch);
      const accept = (item, text, failed = false) => {
        if (signal?.aborted || !unfinished.delete(item)) return;
        results[item.index] = text;
        push({ type: 'item', index: item.index, text, ...(failed ? { failed } : {}) });
        push({ type: 'progress', done: ++done, total: segments.length });
      };
      try {
        const start = batch[0].index;
        const refs = batches.length > 1 ? neighborContext(segments, start, start + batch.length) : {};
        let requests = 0;
        const onRequest = trackRequests ? (active) => {
          push({ type: 'request', active, retry: active && requests++ > 0 });
        } : undefined;
        const onIssue = reason => push({ type: 'issue', reason });
        const onFallback = count => push({ type: 'fallback', count });
        await translateBatch(profile, batch, {
          target, style, signal, onRequest, onIssue, onFallback,
          isBlocked: () => blocked, context: { ...context, ...refs },
        }, accept);
      } catch (error) {
        if (signal?.aborted) return;
        if ([401, 403, 429].includes(error.status)) {
          blocked = true;
          push({ type: 'blocked', status: error.status });
          return;
        }
        push({ type: 'issue', reason: error.status ? 'HTTP ' + error.status : error.reason || '接口或连接异常' });
      }
      if (unfinished.size && !signal?.aborted) push({ type: 'incomplete', count: unfinished.size });
      for (const item of unfinished) accept(item, item.text, true);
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
