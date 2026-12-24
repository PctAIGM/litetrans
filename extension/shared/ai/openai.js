/**
 * OpenAI 兼容接口适配器（/chat/completions）。
 * 适用于 OpenAI、DeepSeek、智谱 GLM、Kimi、通义千问、OpenRouter、Ollama 等。
 * 这个模块只用 fetch，后台、扩展页面都能直接用。
 */

import { iterateSse } from '../sse.js';

/** 把用户填的接口地址规整成 chat/completions 的完整地址。 */
export function chatCompletionsUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未填写接口地址');
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

/** 模型返回的 content 可能是字符串，也可能是分片数组。 */
export function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('');
  }
  return '';
}

function friendlyNetworkError(err, url) {
  if (err?.name === 'AbortError') return new Error('请求超时或已取消');
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    host = url;
  }
  const errMessage = err?.message || '';
  const error = new Error(`无法连接到 ${host}，请检查接口地址、网络或代理设置`);
  error.cause = errMessage;
  return error;
}

/** 接口返回非 2xx 时抛出的错误。 */
export class OpenAiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'OpenAiError';
    this.status = status;
  }
}

async function httpError(response) {
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 400);
  } catch {
    // 读不到正文
  }
  const hints = {
    401: '密钥无效或已过期',
    403: '没有访问权限（检查密钥或模型授权）',
    404: '接口地址或模型名不正确',
    429: '请求过于频繁或额度不足',
  };
  const hint = hints[response.status] || '请检查接口地址、密钥与模型名';
  let message = detail;
  try {
    const json = JSON.parse(detail);
    message = json?.error?.message || json?.message || detail;
  } catch {
    // 不是 JSON，原样使用
  }
  return new OpenAiError(`模型接口返回 HTTP ${response.status}：${hint}${message ? `（${message}）` : ''}`, response.status);
}

/**
 * 流式对话。逐段产出 `{ delta, reasoning }`，最后产出 `{ usage }`。
 * @param {{ baseUrl: string, apiKey?: string, model: string, temperature?: number | null }} profile
 * @param {Array<{ role: string, content: unknown }>} messages
 * @param {{ signal?: AbortSignal, maxTokens?: number, timeoutMs?: number, onRequest?: (active: boolean) => void }} [options]
 */
export async function* streamChat(profile, messages, options = {}) {
  if (!profile?.model) throw new Error('未填写模型名');
  const url = chatCompletionsUrl(profile.baseUrl);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const signal = options.signal;
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let requested = false;
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 120000);
  try {
    const body = { model: profile.model, messages, stream: true };
    if (typeof profile.temperature === 'number') body.temperature = profile.temperature;
    if (options.maxTokens) body.max_tokens = options.maxTokens;
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (profile.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`;

    let response;
    try {
      requested = true;
      options.onRequest?.(true);
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    } catch (err) {
      throw friendlyNetworkError(err, url);
    }
    if (!response.ok) throw await httpError(response);

    // 部分兼容服务忽略 stream 参数，直接返回完整的 chat completion。
    if (response.headers.get('content-type')?.includes('application/json')) {
      const json = await response.json();
      if (json?.error) throw new Error(json.error.message || '模型返回错误');
      const choice = json?.choices?.[0];
      const delta = extractText((choice?.message || choice?.delta)?.content);
      if (delta) yield { delta, reasoning: '' };
      yield { usage: json?.usage || null };
      return;
    }

    let usage = null;
    // 模型说完的标志：收到 [DONE] 或 finish_reason。有的接口说完后不马上断开连接，
    // 不能干等它关——否则界面会一直转圈
    let finished = false;
    for await (const event of iterateSse(response, () => finished)) {
      if (event.data === '[DONE]') break;
      let json;
      try {
        json = JSON.parse(event.data);
      } catch {
        continue;
      }
      if (json?.error) throw new Error(json.error.message || '模型返回错误');
      if (json?.usage) usage = json.usage;
      const choice = json?.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finished = true;
      const delta = choice.delta || choice.message || {};
      const text = extractText(delta.content);
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
      if (text || reasoning) yield { delta: text, reasoning };
    }
    yield { usage };
  } finally {
    if (requested) options.onRequest?.(false);
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/** 非流式：收集完整回复。 */
export async function chat(profile, messages, options = {}) {
  let text = '';
  let usage = null;
  for await (const chunk of streamChat(profile, messages, options)) {
    if (chunk.delta) text += chunk.delta;
    if (chunk.usage) usage = chunk.usage;
  }
  return { text, usage };
}

/** 把用户填的接口地址规整成 models 列表的完整地址（有的接口地址本身就以 /models 结尾）。 */
export function modelsUrl(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未填写接口地址');
  if (/\/models$/i.test(base)) return base;
  if (/\/chat\/completions$/i.test(base)) return base.replace(/\/chat\/completions$/i, '/models');
  return `${base}/models`;
}

/** 从 GET /models 的返回里取出模型 id 列表（兼容 `{ data: [{ id }] }`、`{ models: [...] }` 和字符串数组）。 */
export function parseModelList(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  const ids = list
    .map((item) => (typeof item === 'string' ? item : item?.id || item?.name || item?.model || ''))
    .map((id) => String(id).trim())
    .filter(Boolean);
  return [...new Set(ids)];
}

/**
 * 列出接口提供的模型，免去手填模型名。
 * @param {{ baseUrl: string, apiKey?: string }} profile
 * @returns {Promise<{ models: string[] }>}
 */
export async function listModels(profile, { timeoutMs = 20000 } = {}) {
  const url = modelsUrl(profile?.baseUrl);
  const headers = { Accept: 'application/json' };
  if (profile?.apiKey) headers.Authorization = `Bearer ${profile.apiKey}`;
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw friendlyNetworkError(err, url);
  }
  if (!response.ok) throw await httpError(response);
  const models = parseModelList(await response.json());
  if (!models.length) throw new Error('接口没有返回任何模型');
  return { models };
}

/** 带图片的用户消息。 */
export function visionMessage(text, imageDataUrl) {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: imageDataUrl } },
    ],
  };
}

/** 错误是否值得重试（网络抖动、限流、服务端错误）。 */
export function isRetryable(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  if (err.status) return err.status === 429 || err.status >= 500;
  return /无法连接|fetch|network|ECONN|timeout/i.test(err.message || '');
}

/**
 * @param {(attempt: number) => Promise<T>} task
 * @param {{ retries?: number, signal?: AbortSignal }} [options]
 * @template T
 */
export async function withRetry(task, { retries = 2, signal } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error('已取消');
    try {
      return await task(attempt);
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || attempt === retries) break;
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  throw lastError;
}
