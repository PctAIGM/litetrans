/**
 * 系统语音朗读（speechSynthesis）。浏览器与内容脚本都能用，离线可用。
 */

import { speechTag } from './languages.js';

/** @type {SpeechSynthesisVoice[]} */
let voicesCache = [];
const loadVoices = () => {
  try {
    voicesCache = speechSynthesis.getVoices() || [];
  } catch {
    voicesCache = [];
  }
};
if (typeof speechSynthesis !== 'undefined') {
  loadVoices();
  speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
}

/** 挑一个最像真人的声音。 */
export function pickVoice(lang) {
  const tag = speechTag(lang).toLowerCase();
  const base = tag.split('-')[0];
  const matches = voicesCache.filter((v) => v.lang.toLowerCase().startsWith(base));
  if (!matches.length) return null;
  const exact = matches.filter((v) => v.lang.toLowerCase().startsWith(tag));
  const pool = exact.length ? exact : matches;
  const preferred = /natural|neural|online|google|xiaoxiao|yunxi|xiaoyi|yunjian|huihui|yaoyao|kangkang/i;
  return pool.find((v) => preferred.test(v.name) && v.localService) || pool.find((v) => preferred.test(v.name)) || pool[0];
}

export function stopSpeaking() {
  try {
    speechSynthesis.cancel();
  } catch {
    // 不支持
  }
}

/** 把长文本按句子切成语音合成能接受的小段。 */
export function splitForSpeech(text, max = 180) {
  const chunks = [];
  let rest = String(text ?? '').trim();
  while (rest.length > max) {
    let cut = -1;
    for (let i = Math.min(max, rest.length - 1); i > max * 0.4; i--) {
      if (/[。！？.!?\n]/.test(rest[i])) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * 朗读一段文字。
 * @param {string} text
 * @param {string} lang 语言代码
 * @param {{ rate?: number }} [options]
 */
export async function speakWithSynthesis(text, lang, { rate = 1 } = {}) {
  if (typeof speechSynthesis === 'undefined') return false;
  const chunks = splitForSpeech(text);
  if (!chunks.length) return true;
  stopSpeaking();
  const voice = pickVoice(lang);
  const tag = speechTag(lang);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const utterances = chunks.map((chunk) => {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = tag;
      if (voice) u.voice = voice;
      u.rate = rate;
      return u;
    });
    utterances[utterances.length - 1].onend = () => finish(true);
    utterances[utterances.length - 1].onerror = () => finish(false);
    for (const u of utterances) speechSynthesis.speak(u);
    // Chrome 偶尔不触发 onend：给个兜底
    setTimeout(() => finish(true), 60_000 + chunks.length * 4_000);
  });
}
