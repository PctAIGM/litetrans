/**
 * 各部分之间的消息协议。
 *
 * - 请求/响应：`send(type, payload)` 发给后台，后台返回 `{ ok, data }` 或 `{ ok:false, error }`。
 * - 流式：`streamRequest(type, payload)` 用长连接接收增量，适合 AI 译文与词典逐个返回。
 * - 后台 → 页面：`sendToTab(tabId, type, payload)`。
 */

export const MSG = Object.freeze({
  // 页面 / 内容脚本 → 后台
  PROXY_FETCH: 'proxy:fetch',
  TRANSLATE_TEXT: 'translate:text',
  TRANSLATE_SEGMENTS: 'translate:segments',
  OCR_IMAGE: 'ocr:image',
  OCR_LOCAL: 'ocr:local',
  WORKBENCH_OPEN: 'workbench:open',
  SCREENSHOT_START: 'screenshot:start',
  AI_TEST: 'ai:test',
  AI_MODELS: 'ai:models',
  // 生词本的写入都在后台排队（见 shared/vocab.js）
  VOCAB_RECORD: 'vocab:record',
  VOCAB_REMOVE: 'vocab:remove',
  VOCAB_CLEAR: 'vocab:clear',
  // 后台 → offscreen 文档
  OCR_RUN: 'ocr:run',
  OCR_PING: 'ocr:ping',
  // 后台 → 内容脚本
  POPUP_SHOW: 'popup:show',
  WORKBENCH_TOGGLE: 'workbench:toggle',
  PAGE_TOGGLE: 'page:toggle',
  PAGE_CONFIG: 'page:config',
  PAGE_STATE: 'page:state',
  READ_IMAGE: 'image:read',
  SCREENSHOT_OVERLAY: 'screenshot:overlay',
  UI_HIDE: 'ui:hide',
  DEBUG_STATE: 'debug:state',
  // 弹窗 → 内容脚本
  SELECTION_GET: 'selection:get',
});

export const ok = (data) => ({ ok: true, data });
export const fail = (message, code) => ({ ok: false, error: String(message || '请求失败'), code });

export const isTrustedSender = (sender) => sender && sender.id === chrome.runtime.id;

/** 后台返回失败时抛出的错误，`code` 是后台给的可选错误码。 */
export class MessageError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'MessageError';
    this.code = code;
  }
}

/** 把错误转成给用户看的短消息。 */
export function describeError(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

/**
 * 发请求给后台，成功返回 data，失败抛错。
 * @template T
 * @param {string} type
 * @param {Record<string, any>} [payload]
 * @returns {Promise<T>}
 */
export async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response || typeof response !== 'object') throw new Error('后台没有返回结果');
  if (!response.ok) throw new MessageError(response.error || '请求失败', response.code);
  return response.data;
}

/**
 * 流式请求。逐条产出后台发来的消息：`{ type: 'delta', text }`、`{ type: 'meta', source, target }`、
 * `{ type: 'progress', ... }`、`{ type: 'item', ... }`，最后一条是 `{ type: 'done', result }`；出错时抛出。
 * @param {string} type
 * @param {Record<string, any>} payload
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function* streamRequest(type, payload = {}, { signal } = {}) {
  const port = chrome.runtime.connect({ name: 'lt-stream' });
  const queue = [];
  let wake = null;
  let closed = false;
  let failure = null;
  const notify = () => {
    if (wake) {
      const resolve = wake;
      wake = null;
      resolve();
    }
  };
  port.onMessage.addListener((msg) => {
    queue.push(msg);
    notify();
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    const last = chrome.runtime.lastError?.message;
    if (last) failure = new Error(last);
    notify();
  });
  const onAbort = () => {
    closed = true;
    try {
      port.disconnect();
    } catch {
      // 已断开
    }
    notify();
  };
  // 页面要进往返缓存（点链接跳走再后退）：Chrome 会关掉端口，却不给网页这一侧派发 onDisconnect，
  // 不主动收尾的话这条流会永远挂着。自己先断开，按中断处理
  const onPageHide = (/** @type {PageTransitionEvent} */ event) => {
    if (!event.persisted) return;
    failure = new MessageError('页面进入了往返缓存，和后台的连接已断开', 'BFCACHE');
    onAbort();
  };
  if (signal) {
    if (signal.aborted) {
      port.disconnect();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  globalThis.addEventListener?.('pagehide', onPageHide);
  try {
    port.postMessage({ type, payload });
    for (;;) {
      if (queue.length) {
        const msg = queue.shift();
        if (msg.type === 'error') throw new Error(msg.message || '请求失败');
        yield msg;
        if (msg.type === 'done') return;
        continue;
      }
      if (closed) {
        if (failure) throw failure;
        return;
      }
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    globalThis.removeEventListener?.('pagehide', onPageHide);
    if (!closed) port.disconnect();
  }
}

/** 后台向某个标签页发消息（默认只发给主框架）。 */
export async function sendToTab(tabId, type, payload = {}, { frameId = 0 } = {}) {
  const options = frameId === null ? {} : { frameId };
  return chrome.tabs.sendMessage(tabId, { type, ...payload }, options);
}

/** 页面是否允许注入内容脚本（chrome://、商店页等不允许）。 */
export function isTranslatableUrl(url) {
  return /^(https?|file):/i.test(String(url || ''));
}
