/**
 * 翻译面板的独立标签页版：供工具栏、右键菜单、划词卡片和无法注入快捷键浮窗的页面使用。
 * 面板内容和网页里弹出的那个是同一份（content/workbench/panel.js），这里只负责把它铺满标签页、
 * 接上发音和本地识别，并从 storage 读取别的入口（工具栏、右键菜单、划词卡片）送来的草稿。
 */

import { getSettings, onSettingsChange } from '../../shared/settings.js';
import { MSG, send } from '../../shared/messages.js';
import { speakWithSynthesis, stopSpeaking } from '../../shared/tts.js';
import { PANEL_CSS, createWorkbenchPanel } from '../../content/workbench/panel.js';

const floating = new URLSearchParams(location.search).has('floating');
const DRAFT_KEY = 'workbench:draft';

let settings = await getSettings();

const mount = /** @type {HTMLElement} */ (document.getElementById('mount'));
const shadow = mount.attachShadow({ mode: 'open' });
shadow.appendChild(
  Object.assign(document.createElement('style'), {
    textContent: `
:host {
  display: block;
  box-sizing: border-box;
  width: min(1100px, 100%);
  height: calc(100vh - 32px);
  margin: 16px auto;
  border-radius: 12px;
  box-shadow: 0 6px 24px rgba(20, 30, 60, 0.14);
}
@media (max-width: 700px) {
  :host {
    width: 100%;
    height: 100vh;
    margin: 0;
    border-radius: 0;
  }
}
@media (prefers-color-scheme: dark) {
  :host {
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.4);
  }
}
${PANEL_CSS}
`,
  }),
);

const panel = createWorkbenchPanel(shadow, {
  getSettings: () => settings,
  // 本地离线识别在扩展自己的 offscreen 文档里跑（见后台），这里只要结果
  ocr: async (image) => (await send(MSG.OCR_LOCAL, { image })).text,
  speak: (text, lang) => speakWithSynthesis(text, lang),
  stopSpeaking,
  onClose: floating ? () => window.close() : null,
  draggable: false,
});

// 焦点不在面板里时，粘贴图片也要能识别（面板自己只处理落在它里面的粘贴）
document.addEventListener('paste', (event) => {
  if (event.composedPath().includes(panel.el)) return;
  const file = [...(event.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'))?.getAsFile();
  if (!file) return;
  event.preventDefault();
  void panel.takeImage(file);
});

// 在别处改了设置（比如添加了模型档案）：下拉框跟着变
onSettingsChange((next) => {
  settings = next;
  panel.repaint();
});

// ---------- 草稿：别的入口送进来的内容 ----------

async function loadDraft(draft) {
  await chrome.storage.local.remove(DRAFT_KEY);
  panel.open({ text: draft.text, image: draft.image, sourceTab: draft.sourceTab });
}

if (floating) {
  // 快捷键小窗不读取或监听独立标签页的草稿。
  panel.open({});
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.close();
  });
} else {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[DRAFT_KEY]?.newValue) loadDraft(changes[DRAFT_KEY].newValue);
  });
  const stored = await chrome.storage.local.get(DRAFT_KEY);
  if (stored[DRAFT_KEY]) loadDraft(stored[DRAFT_KEY]);
  else panel.open({});
}
