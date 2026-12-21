/**
 * 「Chrome 内置翻译语言包」状态块：已就绪 / 需下载 / 下载中 / 不支持，带一键下载。
 * 设置页用。语言包首次下载需要用户点击，所以下载按钮必须是真的点击触发。
 */

import { getTranslator, isBuiltinSupported, probePair } from '../../shared/builtin/translator.js';
import { languageLabel } from '../../shared/languages.js';
import { h, toast } from './ui.js';

function badge(kind, text) {
  return h('span', { class: `status ${kind}` }, text);
}

/**
 * @returns {{ el: HTMLElement, refresh: (targetLanguage: string) => Promise<void>, stop: () => void }}
 */
export function createBuiltinStatus() {
  const root = h('div', { class: 'builtin-status' });
  let timer = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  /** @param {string} target */
  async function refresh(target) {
    stop();
    const title = h('strong', {}, '内置语言包');
    const pairText = h('span', { class: 'muted' }, `英语 → ${languageLabel(target)}`);

    if (!isBuiltinSupported()) {
      root.replaceChildren(h('div', { class: 'row' }, title, badge('err', '不支持'), h('span', { class: 'faint' }, '需要 Chrome 138 及以上')));
      return;
    }
    const pair = await probePair({ source: 'en', target });
    if (!pair) {
      root.replaceChildren(h('div', { class: 'row' }, title, badge('err', '不支持'), pairText));
      return;
    }
    if (pair.status === 'available') {
      root.replaceChildren(h('div', { class: 'row' }, title, badge('ok', '已就绪'), pairText, h('span', { class: 'faint' }, '可离线使用')));
      return;
    }
    if (pair.status === 'downloading') {
      root.replaceChildren(
        h('div', { class: 'row' }, title, badge('warn', '下载中'), pairText),
        h('div', { class: 'progress indeterminate' }, h('i')),
      );
      timer = setInterval(() => refresh(target), 2000);
      return;
    }

    // downloadable：需要用户点击触发下载
    const fill = h('i');
    let downloading = false;
    const button = h(
      'button',
      {
        class: 'btn btn-primary btn-sm',
        type: 'button',
        onclick: async () => {
          if (downloading) return;
          downloading = true;
          button.disabled = true;
          button.textContent = '下载中…';
          try {
            await getTranslator({
              source: 'en',
              target,
              onProgress: (ratio) => {
                fill.style.width = `${Math.max(2, Math.round(ratio * 100))}%`;
              },
            });
            toast('语言包已就绪', 'ok');
            refresh(target);
          } catch (err) {
            downloading = false;
            button.disabled = false;
            button.textContent = '重试';
            toast(`语言包下载失败：${err.message}`, 'err');
          }
        },
      },
      '下载语言包',
    );
    root.replaceChildren(
      h('div', { class: 'row' }, title, badge('warn', '未下载'), pairText),
      h('div', { class: 'row' }, button, h('div', { class: 'progress grow' }, fill)),
      h('div', { class: 'faint' }, '首次使用需要下载语言包（需要能访问 Google 的更新服务器；下载不了也没关系，默认的必应在线翻译不需要语言包）'),
    );
  }

  return { el: root, refresh, stop };
}
