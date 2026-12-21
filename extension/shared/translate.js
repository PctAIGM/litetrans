/**
 * 统一的翻译服务：按引擎选择调用必应在线翻译、Chrome 内置翻译或 AI 模型。
 *
 * 只能在“窗口”环境里用（内容脚本、扩展页面）。在线翻译和 AI 请求经后台转发（密钥不进入页面、
 * 绕开跨域限制），Chrome 内置翻译因为 API 只在窗口里，在本地直接调用。
 *
 * 翻译方向自动决定：原文和目标语言是同一种时（比如中文遇上“译成中文”）改译成第二目标语言，
 * 所以同一个入口中 → 英、英 → 中都能用。
 */

import { aiOcrStream, aiTranslateTextStream } from './ai/tasks.js';
import { BuiltinError, builtinTranslateStream, detectLanguage, getTranslator, isBuiltinSupported } from './builtin/translator.js';
import { guessLanguage, normalizeLanguageTag, resolveTarget } from './languages.js';
import { MSG, streamRequest } from './messages.js';
import { BUILTIN_ENGINE, ONLINE_ENGINE, resolveEngine } from './settings.js';

export { BuiltinError, detectLanguage, isBuiltinSupported };

const isExtensionPage = () => typeof location !== 'undefined' && location.protocol === 'chrome-extension:';

/**
 * @param {any} settings
 * @param {string} engineId 'bing'（在线）、'builtin'（Chrome 内置）或模型档案 id
 * @param {{ target?: string, altTarget?: string, style?: string }} [ctx] target 省略时用设置里的目标语言
 */
export function createTranslator(settings, engineId, ctx = {}) {
  const engine = resolveEngine(settings, engineId);
  const preferred = ctx.target || settings.targetLanguage;
  const alt = ctx.altTarget ?? settings.altTargetLanguage;
  const style = ctx.style ?? settings.workbench.style;
  /** @type {any} */
  let cachedBuiltin = null;
  let cachedKey = '';

  /** 原文是什么语言：内置的语种识别优先（分得清英 / 法 / 德），没有这个 API 时用字符集粗判。 */
  async function detect(text) {
    const detected = (await detectLanguage(text))[0]?.language || '';
    return detected || guessLanguage(text);
  }

  /** 翻译方向。source 判断不出来时给空字符串。 */
  async function direction(text) {
    const source = await detect(text);
    return { source, target: resolveTarget(source, preferred, alt) };
  }

  /** 内置翻译器按「源语言 → 目标语言」缓存；源语言每次根据文本自动识别。 */
  async function builtin(text, source, target, onProgress) {
    const key = `${source}>${target}`;
    if (cachedBuiltin && cachedKey === key) return cachedBuiltin;
    const translator = await getTranslator({ source, target, sampleText: text, onProgress });
    cachedBuiltin = translator;
    cachedKey = key;
    return translator;
  }

  return {
    kind: engine?.kind || 'none',
    isBuiltin: engine?.kind === 'builtin',
    /** 设置里的目标语言（实际译成什么以 direction() 为准） */
    target: preferred,
    direction,

    /** 识别语种（内置 API 可用时）。 */
    detectLanguage(text) {
      return detectLanguage(text);
    },

    /**
     * 流式翻译一段文本。`onMeta` 在拿到方向时调用一次：`{ source, target }`。
     * @param {string} text
     * @param {{ signal?: AbortSignal, onProgress?: (ratio: number) => void, onMeta?: (meta: { source: string, target: string }) => void }} [options]
     */
    async *translateText(text, { signal, onProgress, onMeta } = {}) {
      if (!engine) throw new Error('还没有可用的翻译引擎：请在设置里选择在线翻译、下载 Chrome 内置语言包或添加 AI 模型');
      if (engine.kind === 'builtin') {
        if (!isBuiltinSupported()) throw new BuiltinError('UNSUPPORTED', '当前环境不支持 Chrome 内置翻译，请改用必应在线翻译或 AI 模型');
        const { source, target } = await direction(text);
        onMeta?.({ source, target });
        const translator = await builtin(text, source, target, onProgress);
        yield* builtinTranslateStream(translator, text, { signal });
        return;
      }
      if (engine.kind === 'bing') {
        const { source, target } = await direction(text);
        onMeta?.({ source, target });
        // 译文按块回来；后台识别到的源语言更准，用它再报一次
        for await (const event of streamRequest(MSG.TRANSLATE_TEXT, { text, engine: ONLINE_ENGINE, target }, { signal })) {
          if (event.type === 'meta') onMeta?.({ source: event.source || source, target });
          else if (event.type === 'delta' && event.text) yield event.text;
        }
        return;
      }
      const { source, target } = await direction(text);
      onMeta?.({ source, target });
      const profile = engine.profile;
      if (isExtensionPage()) {
        yield* aiTranslateTextStream(profile, { text, target, style, signal });
      } else {
        for await (const event of streamRequest(MSG.TRANSLATE_TEXT, { text, engine: profile.id, target, style }, { signal })) {
          if (event.type === 'delta' && event.text) yield event.text;
        }
      }
    },

    /** 非流式版本。 */
    async translate(text, options = {}) {
      let out = '';
      for await (const delta of this.translateText(text, options)) out += delta;
      return out;
    },

    /**
     * 截图识别（只支持勾选了“支持图片”的 AI 模型）。
     * @param {string} imageDataUrl
     * @param {{ signal?: AbortSignal }} [options]
     */
    async *ocr(imageDataUrl, { signal } = {}) {
      if (engine?.kind !== 'ai') throw new Error('用 AI 识别截图需要支持图片输入的模型，请先在设置里添加并勾选“支持图片输入”');
      if (isExtensionPage()) {
        yield* aiOcrStream(engine.profile, { imageDataUrl, signal });
      } else {
        for await (const event of streamRequest(MSG.OCR_IMAGE, { image: imageDataUrl, engine: engine.profile.id }, { signal })) {
          if (event.type === 'delta' && event.text) yield event.text;
        }
      }
    },
  };
}

/** 内置翻译在这个环境里是否可用（给界面决定要不要禁用选项）。 */
export function builtinAvailableHere() {
  return isBuiltinSupported();
}

/** 把各种语言码归一成设置里用的写法（给状态显示用）。 */
export function displayLanguage(code) {
  return normalizeLanguageTag(code);
}

export { BUILTIN_ENGINE, ONLINE_ENGINE };
