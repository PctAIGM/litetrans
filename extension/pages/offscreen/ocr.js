/**
 * 本地离线 OCR：Tesseract.js 随扩展打包（vendor/tesseract），不联网、不花钱，中英文一起识别。
 * 只在 offscreen 文档里跑（内容脚本所在的页面不一定允许开 Worker / 跑 wasm），经后台调用。
 * 识别引擎初始化一次后复用。
 */

import { tidyOcrText } from '../../shared/text.js';

/** tesseract.min.js 由 index.html 用普通 <script> 引入，挂在全局 */
const lib = () => /** @type {any} */ (globalThis).Tesseract;

const BASE = new URL('../../vendor/tesseract/', import.meta.url);
/** 识别引擎加载 / 识别过程中的状态 → 中文提示 */
const STATUS_LABELS = {
  'loading tesseract core': '加载识别引擎…',
  'initializing tesseract': '初始化识别引擎…',
  'loading language traineddata': '加载语言数据…',
  'initializing api': '初始化识别引擎…',
  'recognizing text': '识别文字中',
};

/** @type {any} */
let worker = null;
/** @type {Promise<any> | null} */
let booting = null;

async function boot(onProgress) {
  const tesseract = lib();
  if (!tesseract) throw new Error('本地识别组件没有加载上：请在扩展程序页重新加载轻译');
  return tesseract.createWorker(['chi_sim', 'eng'], 1, {
    workerPath: new URL('worker.min.js', BASE).href,
    // 必须指到具体文件：默认挑的 relaxedsimd 版本在这个版本的 Chrome 里加载不了
    corePath: new URL('core/tesseract-core-simd-lstm.wasm.js', BASE).href,
    langPath: new URL('lang', BASE).href,
    // 扩展页不允许 blob: 脚本，worker 直接用扩展自己的文件
    workerBlobURL: false,
    gzip: true,
    cacheMethod: 'none',
    logger: (info) => onProgress?.(info),
  });
}

/**
 * 识别一张图片里的文字（中英文）。
 * @param {string} image 图片的 data URL
 * @param {{ onProgress?: (info: { status: string, progress: number }) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<string>} 识别出的文字（已去掉汉字间多余的空格）
 */
export async function localOcr(image, { onProgress, signal } = {}) {
  if (signal?.aborted) throw new Error('已取消');
  const booting_ = (booting ||= boot(onProgress));
  try {
    worker = await booting_;
  } catch (err) {
    booting = null;
    throw err;
  }
  const current = worker;
  let onAbort = null;
  /** @type {Promise<never> | null} */
  let cancelled = null;
  if (signal) {
    onAbort = () => {
      // 终止 worker 后原识别请求不会再有回应，所以用单独的 promise 来结束等待
      current.terminate();
      if (worker === current) {
        worker = null;
        booting = null;
      }
    };
    cancelled = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
    });
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    // 没传 signal 时只等识别本身（Promise.race 里放一个 null 会立刻以 null 结束）
    const jobs = [current.recognize(image)];
    if (cancelled) jobs.push(cancelled);
    const { data } = await Promise.race(jobs);
    return tidyOcrText(data?.text || '');
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** 释放识别引擎（切换 / 卸载页面时调用）。 */
export function releaseOcr() {
  worker?.terminate();
  worker = null;
  booting = null;
}
