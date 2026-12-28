/**
 * 后台 Service Worker：代理请求、AI 流式任务、右键菜单、快捷键、截图、打开工作台、设置同步。
 *
 * Chrome 内置翻译不在这里跑（Service Worker 里没有那个 API），由页面 / 内容脚本自己调用；
 * 这里只处理需要密钥或需要绕过页面跨域限制的事。
 */

import { MSG, fail, isTrustedSender, ok, sendToTab, isTranslatableUrl } from '../shared/messages.js';
import { getSettings, resolveEngine } from '../shared/settings.js';
import { isProxyUrlAllowed } from '../shared/fetch.js';
import { aiOcrStream, aiTranslateSegments, aiTranslateTextStream, testProfile } from '../shared/ai/tasks.js';
import { listModels } from '../shared/ai/openai.js';
import { createBingTranslator, translateSegments as bingTranslateSegments } from '../shared/online/bing.js';
import { normalizeLanguageTag } from '../shared/languages.js';
import { chunkText, separatorAfter } from '../shared/text.js';
import { openWorkbenchTab } from './workbench.js';
import { translateImage } from './image.js';
import { createSettingsSync } from './settings-sync.js';
import { createVocabBook } from '../shared/vocab.js';

const MENU = { quick: 'lt-quick', lookup: 'lt-lookup', translate: 'lt-translate', workbench: 'lt-workbench', page: 'lt-page', image: 'lt-image', screenshot: 'lt-screenshot' };
/** 必应网页翻译单次输入有长度上限，长文本按这个长度分块 */
const BING_CHUNK_CHARS = 800;
/** 必应翻译器：会话参数在内部缓存，整个后台共用一个 */
const bing = createBingTranslator();
/** 生词本：写入统一在这里排队，弹窗和多个网页同时查完也不会丢计数 */
const vocab = createVocabBook({ storage: chrome.storage.local });

/** 最近连接失败过的域名 → 冷却截止时间，避免每次查词都要等它超时。 */
const cooldown = new Map();
const COOLDOWN_MS = 5 * 60 * 1000;

// ---------- 右键菜单 ----------

function ensureMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU.quick, title: '快速查词', contexts: ['action'] });
    chrome.contextMenus.create({ id: MENU.lookup, title: '查词', contexts: ['selection'] });
    chrome.contextMenus.create({ id: MENU.translate, title: '快速翻译', contexts: ['selection'] });
    chrome.contextMenus.create({ id: MENU.workbench, title: '用翻译面板翻译', contexts: ['selection'] });
    chrome.contextMenus.create({ id: MENU.page, title: '翻译 / 还原整页', contexts: ['page', 'selection'] });
    chrome.contextMenus.create({ id: MENU.image, title: '翻译图片', contexts: ['image'] });
    chrome.contextMenus.create({ id: MENU.screenshot, title: '截图翻译', contexts: ['page', 'selection'] });
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const selection = String(info.selectionText || '').trim();
  switch (info.menuItemId) {
    case MENU.quick:
      chrome.windows.create({ type: 'popup', url: chrome.runtime.getURL('pages/popup/index.html'), width: 410, height: 560 })
        .catch((err) => notify(err.message));
      break;
    case MENU.lookup:
    case MENU.translate: {
      if (!tab?.id || !selection) return;
      const action = info.menuItemId === MENU.lookup ? 'lookup' : 'translate';
      if (action === 'lookup' && selection.length > 100) return notify('查词请选中单词或短语，长文本请使用快速翻译');
      sendPageAction(tab, MSG.POPUP_SHOW, { text: selection, action }).catch((err) => notify(err.message));
      break;
    }
    case MENU.workbench:
      openWorkbenchTab({ text: selection, sourceTabId: tab?.id ?? null });
      break;
    case MENU.page:
      if (!tab?.id) return;
      sendToTab(tab.id, MSG.PAGE_TOGGLE).catch(() => notify('这个页面无法翻译，请刷新后重试'));
      break;
    case MENU.image:
      translateImage(info, tab).catch((err) => notify(err.message));
      break;
    case MENU.screenshot:
      startScreenshot(tab).catch((err) => notify(err.message));
      break;
    default:
      break;
  }
});

// ---------- 快捷键 ----------

// 安装或重载扩展前已打开的标签页可能没有消息接收端。只在缺少接收端时补载，
// 避免已处理的 toggle 因回包丢失被再次执行。
async function sendPageAction(tab, type, payload) {
  const current = tab?.id ? tab : await activeTab();
  if (!current?.id) throw new Error('找不到当前标签页');
  const dispatch = async () => {
    const response = await sendToTab(current.id, type, payload);
    if (!response?.data?.needsFrameSelection) return response;
    // 焦点在 iframe 时由对应框架读取选区，面板仍挂在顶层网页。
    const frame = await sendToTab(current.id, MSG.SELECTION_GET, { focusedFrame: true }, { frameId: null }).catch(() => null);
    return sendToTab(current.id, type, { ...payload, frameText: frame?.data?.text || '' });
  };
  try {
    if ((await dispatch())?.ok) return;
  } catch (err) {
    if (!err.message?.includes('Receiving end does not exist')) {
      throw new Error('网页未响应，请稍后重试');
    }
    if (current.url && !isTranslatableUrl(current.url)) {
      throw new Error('此页面不支持页内浮窗，请在普通网页使用');
    }
    try {
      const [loaded] = await chrome.scripting.executeScript({
        target: { tabId: current.id, frameIds: [0] },
        files: ['content/loader.js'],
      });
      if (loaded?.result && (await dispatch())?.ok) return;
    } catch {
      // Chrome 商店、受限站点和正在跳转的网页可能不允许注入。
    }
  }
  throw new Error('无法打开页内浮窗，请检查扩展的网站访问权限或刷新页面');
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-workbench' || command === 'lookup-selection') {
    sendPageAction(tab, MSG.WORKBENCH_TOGGLE, { lookup: command === 'lookup-selection' }).catch((err) => notify(err.message));
    return;
  }
  if (!tab?.id) return;
  if (command === 'screenshot-translate') {
    startScreenshot(tab).catch((err) => notify(err.message));
  } else if (command === 'toggle-page-translate') {
    sendToTab(tab.id, MSG.PAGE_TOGGLE).catch(() => notify('这个页面无法翻译，请刷新后重试'));
  }
});

// ---------- 本地离线 OCR（在 offscreen 文档里跑） ----------

/** offscreen 文档就绪的 Promise；失败就清掉，下次重试 @type {Promise<void> | null} */
let offscreenReady = null;

async function ensureOffscreen() {
  if (!offscreenReady) {
    offscreenReady = (async () => {
      const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (!existing.length) {
        await chrome.offscreen.createDocument({
          url: 'pages/offscreen/index.html',
          reasons: ['WORKERS'],
          justification: '本地离线识别截图里的文字（Tesseract 需要在 Web Worker 里运行）',
        });
      }
      // 文档的脚本加载要一点时间：问一声，应答了才算就绪
      for (let i = 0; i < 50; i++) {
        const ready = await chrome.runtime.sendMessage({ type: MSG.OCR_PING }).then(
          (res) => Boolean(res?.ok),
          () => false,
        );
        if (ready) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('本地识别组件没有启动，请在扩展程序页重新加载轻译');
    })().catch((err) => {
      offscreenReady = null;
      throw err;
    });
  }
  return offscreenReady;
}

/** @param {string} image @returns {Promise<{ text: string }>} */
async function runLocalOcr(image) {
  if (!image) throw new Error('没有图片');
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ type: MSG.OCR_RUN, image });
  if (!res?.ok) throw new Error(res?.error || '本地识别没有返回结果');
  return { text: String(res.data?.text || '') };
}

// ---------- 截图 ----------

/** 截取当前可视区域，然后让页面显示框选界面。 */
export async function startScreenshot(tab) {
  if (!tab?.id) throw new Error('找不到当前标签页');
  if (!isTranslatableUrl(tab.url)) throw new Error('这个页面不支持截图（chrome://、扩展页、应用商店等）');
  // 从工作台“重新框选”进来时，先切回原标签页，截图才是它的画面
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
  } catch {
    // 标签页已关闭
  }
  // 先收起我们自己的界面，免得被截进图里
  try {
    await sendToTab(tab.id, MSG.UI_HIDE);
  } catch {
    // 页面里还没有内容脚本（比如刚安装完没刷新）：框选界面也显示不了，下面会报出来
  }
  let dataUrl;
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch (err) {
    throw new Error(`截图失败：${err?.message || err}`);
  }
  try {
    await sendToTab(tab.id, MSG.SCREENSHOT_OVERLAY, { dataUrl, sourceTabId: tab.id });
  } catch {
    throw new Error('无法在页面上显示框选界面，请刷新页面后重试');
  }
}

// ---------- 提示 ----------

function notify(message) {
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: '轻译',
      message: String(message || '').slice(0, 200),
    });
  } catch {
    // 没有通知权限时静默
  }
}

// ---------- 代理请求 ----------

/**
 * 替内容脚本发请求，只允许白名单域名。
 * 词典查询和发音请求均不使用浏览器登录状态。
 * @param {{ url: string, timeoutMs?: number, binary?: boolean, force?: boolean }} payload
 */
export async function proxyFetch({ url, timeoutMs = 8000, binary = false, force = false }) {
  if (!isProxyUrlAllowed(url)) throw new Error('不允许代理这个地址');
  const host = new URL(url).host;
  const until = cooldown.get(host) || 0;
  if (!force && until > Date.now()) {
    throw new Error(`${host} 刚才连接失败，稍后再试`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, credentials: 'omit', cache: 'no-store' });
    const contentType = response.headers.get('content-type') || '';
    const body = binary ? await response.arrayBuffer() : await response.text();
    if (response.status >= 500) cooldown.set(host, Date.now() + COOLDOWN_MS);
    else cooldown.delete(host);
    return { status: response.status, contentType, body };
  } catch (err) {
    cooldown.set(host, Date.now() + COOLDOWN_MS);
    const reason = err?.name === 'AbortError' ? '请求超时' : err?.message || String(err);
    throw new Error(`无法连接 ${host}（${reason}）`);
  } finally {
    clearTimeout(timer);
  }
}

export function clearCooldowns() {
  cooldown.clear();
}

// ---------- 请求 / 响应 ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender)) {
    sendResponse(fail('来源不可信', 'UNTRUSTED'));
    return false;
  }
  const { type, ...payload } = message || {};
  handle(type, payload, sender)
    .then((data) => sendResponse(data === undefined ? ok(null) : ok(data)))
    .catch((err) => sendResponse(fail(err?.message || String(err), /** @type {any} */ (err)?.code)));
  return true;
});

/** @param {string} type @param {any} payload @param {chrome.runtime.MessageSender} sender @returns {Promise<any>} */
async function handle(type, payload, sender) {
  switch (type) {
    case MSG.PROXY_FETCH:
      return proxyFetch(payload);
    case MSG.WORKBENCH_OPEN: {
      const tabId = await openWorkbenchTab({
        ...payload,
        sourceTabId: payload.sourceTabId ?? sender.tab?.id ?? (await activeTab())?.id ?? null,
      });
      return { where: 'tab', tabId };
    }
    case MSG.SCREENSHOT_START:
      return startScreenshot(payload.tab || sender.tab || (await activeTab()));
    case MSG.OCR_LOCAL:
      return runLocalOcr(payload.image);
    case MSG.AI_TEST:
      return testProfile(payload.profile);
    case MSG.AI_MODELS:
      return listModels(payload.profile);
    case MSG.VOCAB_RECORD:
      await vocab.record(payload.word, payload.gloss);
      return null;
    case MSG.VOCAB_REMOVE:
      await vocab.remove(payload.word);
      return null;
    case MSG.VOCAB_CLEAR:
      await vocab.clear();
      return null;
    default:
      throw new Error(`未知的消息类型：${type}`);
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

// ---------- 流式任务（AI） ----------

chrome.runtime.onConnect.addListener((port) => {
  if (!isTrustedSender(port.sender)) {
    port.disconnect();
    return;
  }
  port.onMessage.addListener(async (message) => {
    const { type, payload = {} } = message || {};
    const controller = new AbortController();
    let connected = true;
    port.onDisconnect.addListener(() => {
      // 页面被存进往返缓存（点链接跳走）时 Chrome 会主动关掉端口，原因放在 lastError 里；
      // 读一下，否则扩展页会记一条“未检查的 runtime.lastError”
      void chrome.runtime.lastError;
      connected = false;
      controller.abort();
    });
    const post = (event) => {
      if (!connected) return;
      try {
        port.postMessage(event);
      } catch {
        // 端口刚被关掉，onDisconnect 还没派发
        connected = false;
      }
    };
    try {
      for await (const event of runStream(type, payload, controller.signal)) {
        if (controller.signal.aborted) break;
        post(event);
      }
      if (!controller.signal.aborted) post({ type: 'done' });
    } catch (err) {
      if (!controller.signal.aborted) post({ type: 'error', message: err?.message || String(err) });
    } finally {
      if (connected) port.disconnect();
    }
  });
});

/** @returns {AsyncGenerator<any>} */
async function* runStream(type, payload, signal) {
  if (type !== MSG.TRANSLATE_SEGMENTS && type !== MSG.TRANSLATE_TEXT && type !== MSG.OCR_IMAGE) {
    throw new Error(`未知的流式请求：${type}`);
  }
  const settings = await getSettings();
  const engine = resolveEngine(settings, payload.engine);
  const target = payload.target || settings.targetLanguage;
  if (engine?.kind === 'bing') {
    yield* runBing(type, payload, target, signal);
    return;
  }
  if (engine?.kind !== 'ai') {
    throw Object.assign(new Error('还没有配置 AI 模型，请先在设置里添加'), { code: 'NO_AI' });
  }
  const { profile } = engine;
  const style = payload.style ?? settings.workbench.style;

  if (type === MSG.TRANSLATE_TEXT) {
    for await (const delta of aiTranslateTextStream(profile, { text: payload.text, target, style, signal })) {
      yield { type: 'delta', text: delta };
    }
  } else if (type === MSG.TRANSLATE_SEGMENTS) {
    yield* aiTranslateSegments(profile, { segments: payload.segments, context: payload.context, trackRequests: true, target, style, signal });
  } else {
    for await (const delta of aiOcrStream(profile, { imageDataUrl: payload.image, signal })) {
      yield { type: 'delta', text: delta };
    }
  }
}

/**
 * 必应在线翻译。整段文本按长度分块、逐块给出；多段文本逐段给出（见 shared/online/bing.js）。
 * @returns {AsyncGenerator<any>}
 */
async function* runBing(type, payload, target, signal) {
  if (type === MSG.OCR_IMAGE) throw new Error('必应在线翻译不能识别图片，请改用本地识别或 AI 模型');
  if (type === MSG.TRANSLATE_SEGMENTS) {
    yield* bingTranslateSegments(bing, { segments: payload.segments, to: target, signal });
    return;
  }
  const chunks = chunkText(String(payload.text ?? ''), BING_CHUNK_CHARS);
  yield { type: 'meta', source: '', target };
  for (let i = 0; i < chunks.length; i++) {
    if (signal.aborted) return;
    const { text, detectedLanguage } = await bing.translate(chunks[i], { to: target, signal });
    if (i === 0) yield { type: 'meta', source: normalizeLanguageTag(detectedLanguage), target };
    yield { type: 'delta', text };
    if (i < chunks.length - 1) yield { type: 'delta', text: separatorAfter(chunks[i]) || '\n\n' };
  }
}

// ---------- 设置同步 ----------

// 登录同一个 Chrome 账号并开启同步的电脑之间保持设置一致；规则见 settings-sync.js
createSettingsSync({
  local: chrome.storage.local,
  sync: chrome.storage.sync,
  subscribe: (listener) => chrome.storage.onChanged.addListener(listener),
});

// ---------- 启动 ----------

chrome.runtime.onInstalled.addListener(ensureMenus);
ensureMenus();
