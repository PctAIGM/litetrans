/**
 * 本地离线 OCR：Tesseract.js 随扩展打包（vendor/tesseract），不联网、不花钱，中英文一起识别。
 * 只在 offscreen 文档里跑（内容脚本所在的页面不一定允许开 Worker / 跑 wasm），经后台调用。
 * 识别引擎初始化一次后复用。
 *
 * 识别结果的版式（分栏、段落、列表、表格）由 shared/ocr-layout.js 按词框坐标重建，这里只负责图片和 Tesseract。
 */

import { tidyOcrText } from '../../shared/text.js';
import { recognizeLayout } from '../../shared/ocr-layout.js';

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
const PARAMS = {
  // 自动版面分析：分栏、侧栏各走各的。默认的单块模式会把两栏串成一行
  tessedit_pageseg_mode: '3',
  // Tesseract 的表格检测会把侧栏、表格整个标成「公式」并把单元格并成一行；关掉后由版式重建自己拼表格
  textord_tabfind_find_tables: '0',
  // 给定分辨率，省得它按图片尺寸猜一遍（猜的结果会打到控制台，看起来像告警）
  user_defined_dpi: '300',
};
// 只要带坐标的块结构，文本由版式重建拼
const OUTPUT = { text: false, blocks: true };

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

function drawCanvas(source, width, height, filter = 'none') {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = 'high';
  ctx.filter = filter;
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

/** 图里彩色像素多不多（聊天截图的气泡、幻灯片的底色）。看一张缩略图就够了。 */
function isColorful(canvas) {
  const scale = Math.min(1, 400 / Math.max(canvas.width, canvas.height));
  const probe = drawCanvas(canvas, Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  const { data } = probe.getContext('2d').getImageData(0, 0, probe.width, probe.height);
  let colored = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 48) colored += 1;
  }
  return colored > (data.length / 4) * 0.015;
}

/**
 * 识别一张图片里的文字（中英文）。
 * @param {string} image 图片的 data URL
 * @param {{ onProgress?: (info: { status: string, progress: number }) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<string>} 按阅读顺序、分段落好的文字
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
    const bitmap = await createImageBitmap(await (await fetch(image)).blob());
    let color;
    let gray;
    try {
      color = drawCanvas(bitmap, bitmap.width, bitmap.height);
      // 转灰度再识别：彩色底上的字（微信的绿色气泡）Tesseract 会整块当成图片丢掉
      gray = drawCanvas(bitmap, bitmap.width, bitmap.height, 'grayscale(1)');
    } finally {
      bitmap.close();
    }
    // 没传 signal 时只等识别本身（Promise.race 里放一个 null 会立刻以 null 结束）
    const recognize = async ({ variant, factor, rectangle }) => {
      const base = variant === 'gray' ? gray : color;
      const source = factor > 1 ? drawCanvas(base, Math.round(base.width * factor), Math.round(base.height * factor)) : base;
      const jobs = [current.recognize(source, { ...PARAMS, ...(rectangle ? { rectangle } : {}) }, OUTPUT)];
      if (cancelled) jobs.push(cancelled);
      const { data } = await Promise.race(jobs);
      return data.blocks;
    };
    const { text } = await recognizeLayout({ size: color, colorful: isColorful(color), recognize });
    return tidyOcrText(text);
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
