/**
 * Chrome 内置 Translator / Language Detector API 的封装。
 *
 * 这两个 API 只存在于“窗口”环境（内容脚本、扩展页面），Service Worker 里没有，
 * 所以这个模块只能在那两类地方导入。语言包首次下载需要用户点击触发。
 */

import { builtinCandidates, normalizeLanguageTag } from '../languages.js';
import { chunkText, hardSplit, separatorAfter } from '../text.js';

export class BuiltinError extends Error {
  /**
   * @param {'UNSUPPORTED' | 'NEEDS_DOWNLOAD' | 'NEEDS_ACTIVATION'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'BuiltinError';
    this.code = code;
  }
}

/** @type {Map<string, any>} */
const translators = new Map();
let detector = null;
/** @type {Promise<any> | null} */
let creatingDetector = null;

/** 当前环境是否能用内置翻译（Chrome 138+ 且是安全上下文）。 */
export function isBuiltinSupported() {
  return typeof globalThis.Translator !== 'undefined' && globalThis.isSecureContext !== false;
}

export function canDetectLanguage() {
  return typeof globalThis.LanguageDetector !== 'undefined' && globalThis.isSecureContext !== false;
}

/** 识别语种最多等多久。它的模型组件要从网上下载，下载不了时 create() 会一直不返回，不能让它挡住翻译。 */
export const DETECT_TIMEOUT_MS = 400;
/** 识别器还没建好就超时 / 出错后，这段时间内不再尝试，免得每次都白等 */
const DETECT_RETRY_MS = 60_000;
let detectorFailedAt = 0;

async function getDetector() {
  if (detector) return detector;
  // create() 的 Promise 记下来：这次超时了，下次接着等它（它可能这期间建好了），不再重复创建
  if (!creatingDetector) {
    creatingDetector = Promise.resolve(globalThis.LanguageDetector.create()).catch((err) => {
      creatingDetector = null;
      throw err;
    });
  }
  detector = await creatingDetector;
  return detector;
}

/**
 * 识别语种。不可用、失败或超过 {@link DETECT_TIMEOUT_MS} 时返回空数组——调用方要有不依赖它的兜底。
 * @param {string} text
 * @returns {Promise<Array<{ language: string, confidence: number }>>}
 */
export async function detectLanguage(text) {
  if (!canDetectLanguage() || !String(text ?? '').trim()) return [];
  if (!detector && detectorFailedAt && Date.now() - detectorFailedAt < DETECT_RETRY_MS) return [];
  let timer = 0;
  try {
    const results = await Promise.race([
      (async () => {
        const instance = await getDetector();
        return instance.detect(String(text).slice(0, 3000));
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('语种识别超时')), DETECT_TIMEOUT_MS);
      }),
    ]);
    detectorFailedAt = 0;
    return results.map((r) => ({
      language: normalizeLanguageTag(r.detectedLanguage),
      confidence: typeof r.confidence === 'number' ? r.confidence : 0,
    }));
  } catch {
    if (!detector) detectorFailedAt = Date.now();
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 找到内置 API 支持的 (source, target) 代码组合。
 * 源语言未知时用 sampleText 自动识别。都不支持返回 null。
 * @param {{ source?: string, target: string, sampleText?: string }} params
 */
export async function probePair({ source, target, sampleText }) {
  if (!isBuiltinSupported()) return null;
  const targets = builtinCandidates(target);
  let sources = builtinCandidates(source);
  if (!sources.length && sampleText) {
    const guess = (await detectLanguage(sampleText))[0];
    if (guess) sources = builtinCandidates(guess.language);
  }
  if (!sources.length) sources = ['en'];
  for (const t of targets) {
    for (const s of sources) {
      let status;
      try {
        status = await globalThis.Translator.availability({ sourceLanguage: s, targetLanguage: t });
      } catch {
        continue;
      }
      if (status && status !== 'unavailable') return { status, source: s, target: t };
    }
  }
  return null;
}

/**
 * 取得（必要时创建）翻译器。同一语言对会复用；想并行就给不同的 `slot`，每个 slot 各一个实例。
 * @param {{ source: string, target: string, sampleText?: string, onProgress?: (ratio: number) => void, allowDownload?: boolean, slot?: number }} params
 */
export async function getTranslator({ source, target, sampleText, onProgress, allowDownload = true, slot = 0 }) {
  if (!isBuiltinSupported()) {
    throw new BuiltinError('UNSUPPORTED', '当前页面不支持 Chrome 内置翻译（需要 Chrome 138+ 的安全页面）');
  }
  const key = `${source || 'auto'}>${target}${slot ? `#${slot}` : ''}`;
  if (translators.has(key)) return translators.get(key);

  const pair = await probePair({ source, target, sampleText });
  if (!pair) {
    throw new BuiltinError('UNSUPPORTED', `Chrome 内置翻译不支持 ${source || '自动'} → ${target} 这组语言`);
  }
  if (!allowDownload && (pair.status === 'downloadable' || pair.status === 'downloading')) {
    throw new BuiltinError('NEEDS_DOWNLOAD', '需要先下载 Chrome 内置翻译的语言包');
  }
  try {
    const translator = await globalThis.Translator.create({
      sourceLanguage: pair.source,
      targetLanguage: pair.target,
      monitor(m) {
        m.addEventListener('downloadprogress', (e) => onProgress?.(typeof e.loaded === 'number' ? e.loaded : 0));
      },
    });
    translators.set(key, translator);
    return translator;
  } catch (err) {
    if (err?.name === 'NotAllowedError') {
      throw new BuiltinError('NEEDS_ACTIVATION', '需要先下载语言包：右键扩展图标 → 选项，在「Chrome 内置翻译」里点“下载语言包”');
    }
    if (err?.name === 'NotSupportedError') {
      throw new BuiltinError('UNSUPPORTED', `Chrome 内置翻译不支持 ${source || '自动'} → ${target} 这组语言`);
    }
    throw err;
  }
}

export function releaseTranslators() {
  for (const translator of translators.values()) {
    try {
      translator.destroy?.();
    } catch {
      // 已释放
    }
  }
  translators.clear();
}

async function measure(translator, text) {
  try {
    const quota = Number(translator.inputQuota) || 0;
    if (quota > 0 && typeof translator.measureInputUsage === 'function') {
      return await translator.measureInputUsage(text);
    }
  } catch {
    // 旧版本没有这些方法
  }
  return 0;
}

function withinQuota(translator, usage) {
  const quota = Number(translator.inputQuota) || 0;
  return !quota || usage <= quota * 0.95;
}

/**
 * 按内置 API 的单次输入配额把长文本切块；没有配额信息时按固定长度切。
 * @returns {Promise<string[]>}
 */
export async function chunkForQuota(translator, text, fallbackChars = 2000) {
  const quota = Number(translator.inputQuota) || 0;
  const measurable = quota > 0 && typeof translator.measureInputUsage === 'function';
  if (!measurable) return chunkText(text, fallbackChars);
  if (withinQuota(translator, await measure(translator, text))) return [text];
  const chunks = [];
  let current = '';
  for (const block of String(text).match(/[^\n]+(?:\n+|$)|\n+/g) || []) {
    for (const piece of block.length > fallbackChars ? hardSplit(block, fallbackChars) : [block]) {
      if (current && !withinQuota(translator, await measure(translator, current + piece))) {
        chunks.push(current);
        current = '';
      }
      current += piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 翻译一段文本（自动按配额分块）。@param {any} translator */
export async function builtinTranslate(translator, text, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const chunks = await chunkForQuota(translator, text);
  let out = '';
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new Error('已取消');
    out += await translator.translate(chunks[i]);
    if (i < chunks.length - 1) out += separatorAfter(chunks[i]) || '\n\n';
  }
  return out;
}

/** 翻译并流式产出；单块内用 translateStreaming，多块时按块产出。@param {any} translator */
export async function* builtinTranslateStream(translator, text, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const chunks = await chunkForQuota(translator, text);
  if (chunks.length === 1 && typeof translator.translateStreaming === 'function') {
    const stream = translator.translateStreaming(chunks[0]);
    try {
      for await (const piece of stream) {
        if (signal?.aborted) {
          await stream.cancel?.();
          return;
        }
        yield piece;
      }
    } finally {
      // 读完或中断都释放读取锁
    }
    return;
  }
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted) throw new Error('已取消');
    yield await translator.translate(chunks[i]);
    if (i < chunks.length - 1) yield separatorAfter(chunks[i]) || '\n\n';
  }
}
