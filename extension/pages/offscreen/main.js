/**
 * offscreen 文档：替网页里的翻译面板做本地离线 OCR。
 * 内容脚本所在的页面不一定允许开 Worker / 跑 wasm，所以识别放在扩展自己的文档里，由后台转交。
 * 空闲一段时间后自己关掉，不占内存。
 */

import { MSG, fail, isTrustedSender, ok } from '../../shared/messages.js';
import { localOcr } from './ocr.js';

/** 空闲多久后关闭 */
const IDLE_MS = 3 * 60 * 1000;
let idleTimer = 0;

function scheduleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    try {
      window.close();
    } catch {
      // 关不了就等后台来关
    }
  }, IDLE_MS);
}
scheduleClose();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender)) return false;
  const { type, ...payload } = message || {};
  if (type === MSG.OCR_PING) {
    sendResponse(ok(null));
    return false;
  }
  if (type !== MSG.OCR_RUN) return false;
  scheduleClose();
  localOcr(payload.image)
    .then((text) => sendResponse(ok({ text })), (err) => sendResponse(fail(err?.message || String(err))))
    .catch(() => {});
  return true;
});
