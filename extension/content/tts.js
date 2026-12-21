/**
 * 页面内的发音：优先在线真人音频（词典的 mp3），失败回退系统语音。
 * 音频字节由后台代为下载，再用 WebAudio 解码播放，绕开页面的跨域与 CSP 限制。
 */

import { proxyFetchBuffer } from '../shared/fetch.js';
import { speakWithSynthesis, stopSpeaking } from '../shared/tts.js';

/**
 * @param {{ preferHumanAudio: () => boolean }} options
 */
export function createTts({ preferHumanAudio }) {
  /** @type {AudioContext | null} */
  let context = null;
  /** @type {AudioBufferSourceNode | null} */
  let playing = null;

  function stop() {
    if (playing) {
      try {
        playing.stop();
      } catch {
        // 已经播完
      }
      playing = null;
    }
    stopSpeaking();
  }

  async function playRemote(url) {
    const buffer = await proxyFetchBuffer(url, { timeoutMs: 8000 });
    if (!context) context = new AudioContext();
    if (context.state === 'suspended') await context.resume();
    const audio = await context.decodeAudioData(buffer.slice(0));
    stop();
    playing = context.createBufferSource();
    playing.buffer = audio;
    playing.connect(context.destination);
    playing.start();
    playing.addEventListener('ended', () => {
      playing = null;
    });
    return true;
  }

  /**
   * 朗读。
   * @param {{ text: string, lang?: string, audio?: string | null }} params
   */
  async function speak({ text, lang = 'en', audio = null }) {
    if (!text) return;
    stop();
    if (audio && preferHumanAudio()) {
      try {
        if (await playRemote(audio)) return;
      } catch {
        // 网络或解码失败，回退到系统语音
      }
    }
    return speakWithSynthesis(text, lang);
  }

  return { speak, stop };
}
