/**
 * 内容脚本入口：把划词、卡片、翻译面板、整页翻译、截图框选接到一起，并处理后台发来的消息。
 * 所有框架（包括 iframe）都会加载；翻译面板、截图相关只由顶层框架处理。
 */

import { isSingleWord } from '../shared/text.js';
import { getSettings, onSettingsChange, siteInList } from '../shared/settings.js';
import { MSG, fail, isTrustedSender, ok, send } from '../shared/messages.js';
import { initSelection } from './selection.js';
import { createCard } from './popup/card.js';
import { createTts } from './tts.js';
import { createIndicator } from './page-translate/indicator.js';
import { createPageTranslator } from './page-translate/controller.js';
import { createScreenshotOverlay } from './screenshot/overlay.js';
import { createWorkbenchHost } from './workbench/host.js';
import { encodeImage } from '../shared/image.js';
import { readSelection } from './ui.js';

let settings = await getSettings();
const isTop = window.self === window.top;

const tts = createTts({ preferHumanAudio: () => settings.dictionary.preferHumanAudio });
const card = createCard({ getSettings: () => settings, tts });
const selection = initSelection({ getSettings: () => settings, onTrigger: ({ text, rect }) => card.show({ text, rect }) });
const indicator = createIndicator({ getSettings: () => settings, onAction: (action, value) => page.act(action, value) });
const page = createPageTranslator({ getSettings: () => settings, indicator });
/** 翻译面板只挂在顶层框架 */
const workbench = isTop
  ? createWorkbenchHost({
      getSettings: () => settings,
      // 本地离线识别在扩展自己的 offscreen 文档里跑（见后台），这里只要结果
      ocr: async (image) => (await send(MSG.OCR_LOCAL, { image })).text,
      speak: (text, lang) => tts.speak({ text, lang }),
      stopSpeaking: () => tts.stop(),
    })
  : null;
const overlay = createScreenshotOverlay({
  onDone: ({ dataUrl, sourceTabId }) => workbench?.open({ image: dataUrl, sourceTab: { id: sourceTabId, url: location.href } }),
  onClose: () => setUiHidden(false),
});

/** 页面内各部件的状态快照（给弹窗、测试和排错用；闭合 Shadow DOM 从外面看不到）。 */
function snapshot() {
  return {
    url: location.href,
    top: isTop,
    card: { open: card.isOpen(), mode: card.mode(), text: card.text() },
    selectionButtonVisible: selection.isVisible(),
    workbench: workbench ? { open: workbench.isOpen(), focused: workbench.hasFocus(), ...workbench.panel.state() } : null,
    overlayOpen: overlay.isOpen(),
    indicatorVisible: indicator.isVisible(),
    indicatorText: indicator.text(),
    page: page.getState(),
    units: page.debugUnits(),
    translatedNodes: document.querySelectorAll('[data-lt-trans]').length,
  };
}

/** 截图期间临时收起我们的界面，免得被截进图里。 */
function setUiHidden(hidden) {
  selection.hide();
  card.hide();
  if (hidden) {
    indicator.hide();
    workbench?.suspend();
  } else {
    workbench?.resume();
    if (page.getState().active && settings.page.showFloatingButton) indicator.showIdle(page.getState().done);
  }
}

// 只记住右键点中的图片，用户选择菜单后才读取像素。blob: 图片只能在原框架内读取。
/** @type {WeakRef<HTMLImageElement> | undefined} */
let contextImage;
document.addEventListener('contextmenu', (event) => {
  if (!event.isTrusted) return;
  const image = event.composedPath().find((node) => node instanceof HTMLImageElement);
  contextImage = image instanceof HTMLImageElement ? new WeakRef(image) : undefined;
}, true);

// ---------- 消息 ----------

function showPopup(text, action) {
  selection.hide();
  const selected = readSelection();
  if (selected && (!text || selected.text === text)) {
    card.show({ text: selected.text, rect: selected.rect, action });
    return true;
  }
  if (text && isTop) {
    // 右键菜单 / 快捷键指定的文字，但选区已经没了（比如在输入框里）：停靠在右上角
    card.show({ text, action, rect: { left: window.innerWidth - 380, top: 8, right: window.innerWidth - 20, bottom: 48, width: 360, height: 40 } });
    return true;
  }
  return false;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender)) return false;
  const { type, ...payload } = message || {};
  switch (type) {
    case MSG.READ_IMAGE: {
      const image = contextImage?.deref();
      contextImage = undefined;
      if (!image || !payload.srcUrl || (image.currentSrc || image.src) !== payload.srcUrl) {
        sendResponse(null);
        return false;
      }
      encodeImage(image, image.naturalWidth, image.naturalHeight).then(sendResponse, () => sendResponse(null));
      return true;
    }
    case MSG.UI_HIDE: {
      if (!isTop) return false;
      setUiHidden(true);
      // 等界面真正从画面上消失再回应，免得随后的截图把它截进去
      requestAnimationFrame(() => requestAnimationFrame(() => sendResponse(ok(null))));
      return true;
    }
    case MSG.SCREENSHOT_OVERLAY:
      if (!isTop) return false;
      overlay.show(payload.dataUrl, payload.sourceTabId);
      return false;
    case MSG.POPUP_SHOW: {
      // 所有框架都尝试显示（选区可能在 iframe 里），只有顶层框架回应
      const shown = showPopup(payload.text, payload.action);
      if (isTop) sendResponse(ok({ shown }));
      return false;
    }
    case MSG.WORKBENCH_TOGGLE: {
      if (!isTop) return false;
      // 先判断关闭，避免把面板中的文字或仍保留的网页选区再次提交。
      if (workbench.isOpen()) {
        workbench.hide();
      } else {
        const frame = document.activeElement;
        if (frame instanceof HTMLIFrameElement && payload.frameText === undefined) {
          sendResponse(ok({ needsFrameSelection: true }));
          return false;
        }
        const selected = frame instanceof HTMLIFrameElement
          ? { text: payload.frameText, rect: frame.getBoundingClientRect() }
          : readSelection({ preserveLines: true });
        selection.hide();
        card.hide();
        if (payload.lookup && selected?.text && isSingleWord(selected.text)) {
          card.show({ text: selected.text, rect: selected.rect, action: 'lookup' });
        } else {
          workbench.open({ text: selected?.text });
        }
      }
      sendResponse(ok({ open: workbench.isOpen() }));
      return false;
    }
    case MSG.PAGE_TOGGLE:
      page.toggle(payload).then(
        (state) => isTop && sendResponse(ok(state)),
        (err) => isTop && sendResponse(fail(err?.message || String(err))),
      );
      return true;
    case MSG.PAGE_CONFIG:
      page.configure(payload);
      if (isTop) sendResponse(ok(page.getState()));
      return false;
    case MSG.PAGE_STATE:
      if (isTop) sendResponse(ok(page.getState()));
      return false;
    case MSG.DEBUG_STATE:
      if (!isTop) return false;
      // 带 select / action 时，先替自动化改一下面板里的下拉框、点一下按钮（面板在闭合 Shadow DOM 里，外面点不到）
      Promise.resolve(
        workbench && (payload.select || payload.action)
          ? (async () => {
              if (payload.select) workbench.panel.setSelect(payload.select, payload.value);
              if (payload.action) await workbench.panel.act(payload.action);
            })()
          : null,
      ).then(
        () => sendResponse(ok(snapshot())),
        (err) => sendResponse(fail(err?.message || String(err))),
      );
      return true;
    case MSG.SELECTION_GET: {
      // 弹窗打开时取页面上的选区；选区可能在 iframe 里，所以只有带着选区的框架回应
      if (payload.focusedFrame && (isTop || !document.hasFocus() || document.activeElement instanceof HTMLIFrameElement)) return false;
      const selected = readSelection({ preserveLines: payload.focusedFrame });
      if (selected) sendResponse(ok({ text: selected.text }));
      return false;
    }
    default:
      return false;
  }
});

// ---------- 设置变化 ----------

onSettingsChange((next) => {
  const directionChanged = next.targetLanguage !== settings.targetLanguage || next.altTargetLanguage !== settings.altTargetLanguage;
  const ballTurnedOff = next.page.showFloatingButton === false && settings.page.showFloatingButton !== false;
  settings = next;
  if (directionChanged && page.getState().active) page.start().catch(() => {});
  const state = page.getState();
  if (ballTurnedOff && state.active && !state.translating) indicator.hide();
  // 模型档案增删后，面板里的引擎下拉要跟着变
  workbench?.panel.repaint();
});

// ---------- 指定网站打开后自动翻译 ----------

if (isTop && siteInList(settings.page.autoSites, location.href)) {
  setTimeout(() => {
    if (!page.getState().active) page.start().catch(() => {});
  }, 600);
}
