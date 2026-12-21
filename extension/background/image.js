import { MSG } from '../shared/messages.js';
import { encodeImage } from '../shared/image.js';
import { openWorkbenchTab } from './workbench.js';

// 仅供浏览器图片菜单调用，不向内容脚本提供通用下载接口。
async function downloadImage(srcUrl) {
  if (!/^(https?:\/\/|data:image\/)/i.test(srcUrl)) throw new Error('无法读取该图片，请复制图片并粘贴到翻译面板');
  const response = await fetch(srcUrl, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('图片下载失败，请复制图片并粘贴到翻译面板');
  const limit = 24 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > limit) throw new Error('原图超过 24 MB');
  const blob = await response.blob();
  if (blob.size > limit) throw new Error('原图超过 24 MB');
  const bitmap = await createImageBitmap(blob);
  try {
    return await encodeImage(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/** @param {chrome.contextMenus.OnClickData} info @param {chrome.tabs.Tab | undefined} tab */
export async function translateImage(info, tab) {
  const { srcUrl, frameId = 0 } = info;
  if (!srcUrl) throw new Error('找不到图片地址');
  let image;
  if (tab?.id != null) {
    image = await chrome.tabs.sendMessage(tab.id, { type: MSG.READ_IMAGE, srcUrl }, { frameId }).catch(() => null);
  }
  if (!image) {
    try {
      image = await downloadImage(srcUrl);
    } catch (err) {
      if (err.name === 'TimeoutError') throw new Error('图片下载超时，请重试');
      if (err.name === 'Error') throw err;
      throw new Error('无法读取图片，请复制图片并粘贴到翻译面板');
    }
  }
  return openWorkbenchTab({ image });
}
