/**
 * 设置页：按功能分段，左侧菜单切换——一次只显示选中的那一段，不用整页滚动。改动即时保存（输入框有 300ms 防抖）。
 */

import { getSettings, mergeSettings, updateSettings, createProfile, DEFAULT_DICTIONARY_SOURCES } from '../../shared/settings.js';
import { getDictionary } from '../../shared/dict/index.js';
import { proxyFetchText } from '../../shared/fetch.js';
import { MSG, send } from '../../shared/messages.js';
import { debounce, field, fillSelect, h, select, switchButton, takeOptionsSection } from '../common/ui.js';
import { engineOptions, languageOptions, ocrOptions } from '../common/engines.js';
import { createBuiltinStatus } from '../common/builtin-status.js';

const TRIGGER_LABELS = [
  { value: 'off', label: '关闭（默认）' },
  { value: 'icon', label: '选中后显示小按钮，点击才查' },
  { value: 'auto', label: '选中后直接弹出结果' },
  { value: 'dblclick', label: '双击单词时查询' },
];

const MODE_LABELS = [
  { value: 'replace', label: '仅显示译文（替换原文）' },
  { value: 'bilingual-below', label: '双语：原文在上、译文在下' },
  { value: 'bilingual-above', label: '双语：译文在上、原文在下' },
];

const BASE_URL_HINTS = [
  ['OpenAI', 'https://api.openai.com/v1'],
  ['DeepSeek', 'https://api.deepseek.com/v1'],
  ['智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4'],
  ['Kimi', 'https://api.moonshot.cn/v1'],
  ['通义千问', 'https://api.dashscope.aliyuncs.com/compatible-mode/v1'],
  ['OpenRouter', 'https://openrouter.ai/api/v1'],
  ['Ollama（本地）', 'http://localhost:11434/v1'],
];

/** 左侧菜单的段落。顺序就是菜单里的顺序。 */
const SECTIONS = [
  { id: 'general', label: '通用' },
  { id: 'lookup', label: '查词' },
  { id: 'dictionaries', label: '词典来源' },
  { id: 'page', label: '整页翻译' },
  { id: 'screenshot', label: '截图翻译' },
  { id: 'workbench', label: '翻译面板' },
  { id: 'ai', label: 'AI 模型' },
  { id: 'builtin', label: 'Chrome 内置翻译' },
  { id: 'shortcuts', label: '快捷键' },
];
const DEFAULT_SECTION = SECTIONS[0].id;

let settings = await getSettings();
/** @type {any[]} 正在编辑中的模型档案 */
let profiles = structuredClone(settings.ai.profiles);
const saveProfiles = debounce(() => save({ ai: { profiles } }), 300);

async function save(patch) {
  settings = await updateSettings(patch);
}

const app = document.getElementById('app');

/** 一段设置：标题 + 若干卡片，带 id 供左侧菜单切换（一次只显示一段）。 */
function section(id, ...cards) {
  const meta = SECTIONS.find((s) => s.id === id);
  return h('section', { class: 'section', id, 'data-title': meta?.label || id }, h('h2', { class: 'section-title' }, meta?.label || id), ...cards);
}

// ---------- 头部 ----------

const builtin = createBuiltinStatus();
document.getElementById('top').append(
  h(
    'header',
    { class: 'top' },
    h('h1', {}, '轻译 · 设置'),
    h(
      'button',
      {
        class: 'btn btn-sm',
        type: 'button',
        onclick: async () => {
          if (!confirm('确定把所有设置恢复为默认值吗？（已保存的 API 密钥也会被清除，并同步到其他电脑）')) return;
          await chrome.storage.local.clear();
          // 写回一份默认值：开着 Chrome 同步时，其他电脑也跟着恢复
          await updateSettings({});
          location.reload();
        },
      },
      '恢复默认',
    ),
  ),
);

// ---------- 通用 ----------

app.appendChild(
  section(
    'general',
    h(
      'div',
      { class: 'card' },
      h('p', { class: 'muted', style: { margin: 0 } }, '开着 Chrome 同步时，设置（含 API 密钥）会同步到登录同一个账号的其他电脑，哪边后改以哪边为准；查词缓存、生词本、面板位置这些本机状态不参与。不想同步，在 Chrome 里关掉同步即可。'),
      field('目标语言', select(languageOptions(), settings.targetLanguage, (value) => save({ targetLanguage: value })), '查词释义、翻译默认翻成这种语言'),
      field(
        '原文已是目标语言时改译成',
        select(languageOptions(), settings.altTargetLanguage, (value) => save({ altTargetLanguage: value })),
        '翻译方向自动判断：中文就译成上面那种语言，英文（或其他语言）译成目标语言；原文和目标语言相同时改译成这种语言。所以同一个是入口中 → 英、英 → 中都能用',
      ),
    ),
  ),
);

// ---------- AI 模型 ----------

const profileList = h('div', {});

app.appendChild(
  section(
    'ai',
    h(
      'div',
      { class: 'card' },
      h('p', { class: 'muted', style: { margin: 0 } }, '每个服务商只需填写一次接口地址和密钥。读取模型后可勾选多个模型，在翻译时直接切换。密钥跟着设置走：开着 Chrome 同步时，会同步到登录同一个账号的其他电脑。'),
      profileList,
      h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'btn',
            type: 'button',
            onclick: () => {
              profiles.push(createProfile({ name: `服务商 ${profiles.length + 1}` }));
              save({ ai: { profiles } });
              renderProfiles();
            },
          },
          '＋ 添加服务商',
        ),
        h(
          'details',
          {},
          h('summary', { class: 'muted', style: { cursor: 'pointer' } }, '常见接口地址'),
          h('ul', { class: 'hint-list' }, BASE_URL_HINTS.map(([name, url]) => h('li', {}, `${name}：`, h('kbd', {}, url)))),
        ),
      ),
    ),
  ),
);

/**
 * 向接口要模型列表：成功的填进这个档案的下拉列表；模型名还空着就顺手填上第一个。
 * @param {any} profile
 * @param {{ quiet?: boolean, button?: HTMLButtonElement, result: HTMLElement }} view
 */
async function fetchModels(profile, { quiet = false, button, result }) {
  if (!profile.baseUrl) {
    if (!quiet) result.textContent = '请先填写接口地址';
    return;
  }
  if (button) button.disabled = true;
  if (!quiet) {
    result.textContent = '读取中…';
    result.className = 'result muted';
  }
  try {
    const { baseUrl, apiKey } = profile;
    const res = await send(MSG.AI_MODELS, { profile });
    if (!profiles.includes(profile) || baseUrl !== profile.baseUrl || apiKey !== profile.apiKey) return;
    const list = document.getElementById(`models-${profile.id}`);
    if (list) list.replaceChildren(...res.models.map((id) => h('option', { value: id })));
    profile.models = res.models;
    if (!profile.model && res.models.length) {
      profile.model = res.models[0];
      const input = /** @type {HTMLInputElement | null} */ (document.getElementById(`model-${profile.id}`));
      if (input) input.value = profile.model;
      saveProfiles.flush();
    }
    list?.dispatchEvent(new Event('models-loaded'));
    result.textContent = '已读取 ' + res.models.length + ' 个模型，可在下方勾选。';
    result.className = 'result ok';
  } catch (err) {
    if (!quiet) {
      result.textContent = `读取模型列表失败：${err.message}（可以手动填写模型名）`;
      result.className = 'result err';
    }
  } finally {
    if (button) button.disabled = false;
  }
}

function renderProfiles() {
  profileList.replaceChildren();
  if (!profiles.length) {
    profileList.appendChild(h('p', { class: 'faint', style: { margin: '6px 0' } }, '还没有添加模型。默认的必应在线翻译不需要 AI；想要更好的译文再加，AI 模型是可选的。'));
  }
  profiles.forEach((profile, index) => profileList.appendChild(renderProfile(profile, index)));
}

/** 服务商返回的完整目录仅用于搜索，只有明确启用的模型写入本地设置。 */
function modelPicker(profile, datalist) {
  const rows = h('div', { class: 'model-list' });
  const count = h('span', { class: 'muted' });
  const search = h('input', {
    type: 'search', placeholder: '搜索模型或输入完整模型 ID', 'aria-label': '搜索或添加模型',
    oninput: () => paint(),
    onkeydown: event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        if (!add.disabled) add.click();
      }
    },
  });
  const add = h('button', { type: 'button', class: 'btn btn-sm', onclick: () => {
    const model = search.value.trim();
    if (!model || selected(model)) return;
    enable(model);
    search.value = '';
    paint();
  } }, '添加此模型');
  const selected = model => profile.model.trim() === model || profile.extraModels.some(entry => entry.model === model);
  function enable(model) {
    if (!profile.model.trim()) {
      profile.model = model;
      const input = /** @type {HTMLInputElement} */ (document.getElementById('model-' + profile.id));
      input.value = model;
    } else {
      profile.extraModels.push({ model, supportsVision: false });
    }
    saveProfiles.flush();
  }
  function paint() {
    const primary = profile.model.trim();
    const query = search.value.trim();
    const enabled = new Map(profile.extraModels.map(entry => [entry.model, entry]));
    enabled.delete(primary);
    const all = new Set([...(profile.models || []), ...enabled.keys()]);
    all.delete(primary);
    count.textContent = '已启用 ' + (enabled.size + Number(Boolean(primary))) + ' 个模型';
    add.disabled = !query || selected(query);
    const filtered = [...all].filter(model => model.toLowerCase().includes(query.toLowerCase()));
    const children = filtered.map(model => {
      const entry = enabled.get(model);
      return h('div', { class: 'model-row' },
        h('label', {}, h('input', { type: 'checkbox', checked: Boolean(entry), onchange: event => {
          if (event.target.checked) enable(model);
          else {
            profile.extraModels = profile.extraModels.filter(item => item.model !== model);
            saveProfiles.flush();
          }
          paint();
        } }), h('span', { title: model }, model)),
        entry && h('label', {}, h('input', {
          type: 'checkbox', checked: entry.supportsVision, 'aria-label': model + ' 支持图片输入',
          onchange: event => {
            entry.supportsVision = event.target.checked;
            saveProfiles.flush();
          },
        }), '支持图片'),
      );
    });
    rows.replaceChildren(...(children.length ? children : [h('div', { class: 'faint' },
      query ? (selected(query) ? '该模型已启用' : '没有匹配项，可直接添加输入的模型 ID。') : '点击「读取模型」获取列表，也可以手动添加模型 ID。')]));
  }
  datalist.addEventListener('models-loaded', paint);
  paint();
  return h('div', { class: 'extra-models' },
    h('div', { class: 'row' }, h('strong', {}, '更多模型'), count),
    h('div', { class: 'model-search' }, search, add), rows);
}

function renderProfile(profile, index) {
  const result = h('div', { class: 'result' });
  const datalist = h('datalist', { id: `models-${profile.id}` });
  // 编辑中档案的 models 不入库（mergeSettings 会丢掉），只放在内存里
  if (Array.isArray(profile.models)) datalist.append(...profile.models.map((id) => h('option', { value: id })));
  const bind = (key) => ({
    value: profile[key] ?? '',
    oninput: (event) => {
      profile[key] = event.target.value;
      saveProfiles();
    },
  });
  // 接口地址或密钥一改就自动去读模型列表（静默：失败不打扰，比如密钥还没填完）
  const autoFetch = debounce(() => void fetchModels(profile, { quiet: true, result }), 1200);
  const autoBind = (key) => ({
    value: profile[key] ?? '',
    oninput: (event) => {
      profile[key] = event.target.value;
      profile.models = [];
      datalist.replaceChildren();
      datalist.dispatchEvent(new Event('models-loaded'));
      saveProfiles();
      autoFetch();
    },
  });
  return h(
    'div',
    { class: 'profile' },
    h(
      'div',
      { class: 'head' },
      h('input', { type: 'text', placeholder: '名称', ...bind('name') }),
      h(
        'button',
        {
          class: 'btn btn-sm',
          type: 'button',
          onclick: (event) => void fetchModels(profile, { button: /** @type {HTMLButtonElement} */ (event.currentTarget), result }),
        },
        '读取模型',
      ),
      h(
        'button',
        {
          class: 'btn btn-sm',
          type: 'button',
          onclick: async (event) => {
            const button = /** @type {HTMLButtonElement} */ (event.currentTarget);
            button.disabled = true;
            result.textContent = '连接中…';
            result.className = 'result muted';
            try {
              const res = await send(MSG.AI_TEST, { profile });
              result.textContent = `连接正常（${res.latencyMs} ms）`;
              result.className = 'result ok';
            } catch (err) {
              result.textContent = err.message;
              result.className = 'result err';
            } finally {
              button.disabled = false;
            }
          },
        },
        '测试连接',
      ),
      h(
        'button',
        {
          class: 'btn btn-sm btn-danger',
          type: 'button',
          onclick: () => {
            profiles.splice(index, 1);
            save({ ai: { profiles } });
            renderProfiles();
          },
        },
        '删除',
      ),
    ),
    h(
      'div',
      { class: 'grid' },
      h('div', { class: 'full' }, field('接口地址', h('input', { type: 'text', placeholder: 'https://api.example.com/v1', ...autoBind('baseUrl') }))),
      field('主模型', h('input', { type: 'text', id: `model-${profile.id}`, list: `models-${profile.id}`, placeholder: '点“读取模型”后从列表里选，或手动填写', ...bind('model'), onchange: () => {
        profile.extraModels = profile.extraModels.filter(entry => entry.model !== profile.model.trim());
        datalist.dispatchEvent(new Event('models-loaded'));
        saveProfiles.flush();
      } }), datalist),
      field(
        '温度（留空用模型默认）',
        h('input', {
          type: 'number',
          min: '0',
          max: '2',
          step: '0.1',
          value: profile.temperature ?? '',
          oninput: (event) => {
            profile.temperature = event.target.value === '' ? null : Number(event.target.value);
            saveProfiles();
          },
        }),
      ),
      h(
        'div',
        { class: 'full' },
        field(
          'API 密钥',
          h('input', { type: 'password', placeholder: 'sk-…（本地 Ollama 可以留空）', autocomplete: 'off', ...autoBind('apiKey') }),
          '存在浏览器的扩展存储里；开着 Chrome 同步时会随设置同步到同一账号的其他电脑',
        ),
      ),
      h(
        'label',
        { class: 'checks full' },
        h('input', {
          type: 'checkbox',
          checked: profile.supportsVision,
          onchange: (event) => {
            profile.supportsVision = event.target.checked;
            saveProfiles.flush();
          },
        }),
        '支持图片输入（可以用 AI 识别截图）',
      ),
    ),
    result,
    modelPicker(profile, datalist),
  );
}

renderProfiles();

// ---------- 翻译引擎（各处共用的下拉） ----------

// 下拉选项随模型档案变化（刚添加的模型也要能选），所以按需重填
const engineSelects = {
  quick: h('select'),
  page: h('select'),
  workbench: h('select'),
  ocr: h('select'),
};

function paintEngineSelects() {
  const options = engineOptions(settings);
  fillSelect(engineSelects.quick, options, settings.quick.engine, (next) => save({ quick: { engine: next } }));
  fillSelect(engineSelects.page, options, settings.page.engine, (next) => save({ page: { engine: next } }));
  fillSelect(engineSelects.workbench, options, settings.workbench.engine, (next) => save({ workbench: { engine: next } }));
  fillSelect(engineSelects.ocr, ocrOptions(settings), settings.ocr.engine === 'local' ? 'local' : settings.ocr.profileId, (next) =>
    save({ ocr: next === 'local' ? { engine: 'local' } : { engine: 'ai', profileId: next } }),
  );
}

paintEngineSelects();

// ---------- 查词 ----------

app.appendChild(
  section(
    'lookup',
    h(
      'div',
      { class: 'card' },
      h('p', { class: 'muted', style: { margin: 0 } }, '点击扩展图标即可查词；这里设的是“在网页里选中文字就查”的划词方式。'),
      field('划词查词', select(TRIGGER_LABELS, settings.selection.trigger, (value) => save({ selection: { trigger: value } })), '默认关闭，不影响网页浏览。关闭时用快速查词窗口、右键菜单“查词”或快捷键查词'),
      field(
        '停用划词的网站',
        h('textarea', {
          value: settings.selection.disabledSites.join('\n'),
          placeholder: '每行一个域名，例如\nexample.com\n*.corp.example.com',
          oninput: debounce((event) => save({ selection: { disabledSites: event.target.value.split('\n') } }), 300),
        }),
        '这些网站上不显示划词按钮，右键菜单和快捷键仍可用',
      ),
      field('快速翻译引擎', engineSelects.quick, '划词卡片和弹窗输入框里的句子 / 段落用它翻译。必应在线翻译免费、不用配置；原文和目标语言相同时自动改译成「通用」里设置的第二目标语言'),
    ),
    h(
      'div',
      { class: 'card' },
      h(
        'label',
        { class: 'checks' },
        h('input', {
          type: 'checkbox',
          checked: settings.dictionary.preferHumanAudio,
          onchange: (event) => save({ dictionary: { preferHumanAudio: event.target.checked } }),
        }),
        '点音标时优先播放在线真人发音（失败时回退到系统语音）',
      ),
    ),
  ),
);

// ---------- 词典来源 ----------

const dictList = h('div', { class: 'dict-list' });
const dictResult = h('div', { class: 'result faint' });

/** 要显示的词典：启用的按用户顺序排在前面，没启用的按默认顺序跟在后面。 */
function dictRows() {
  const enabled = settings.dictionary.sources;
  const disabled = DEFAULT_DICTIONARY_SOURCES.filter((id) => !enabled.includes(id));
  return [
    ...enabled.map((id) => ({ id, enabled: true })),
    ...disabled.map((id) => ({ id, enabled: false })),
  ].map((row) => ({ ...row, dict: getDictionary(row.id) })).filter((row) => row.dict);
}

async function saveSources(next) {
  await save({ dictionary: { sources: next } });
  renderDictList();
}

function renderDictList() {
  dictList.replaceChildren();
  const rows = dictRows();
  const enabledRows = rows.filter((r) => r.enabled);
  rows.forEach((row) => {
    const { dict, enabled } = row;
    const index = enabledRows.indexOf(row);
    dictList.appendChild(
      h(
        'div',
        { class: 'dict-row' + (enabled ? '' : ' off') },
        h(
          'label',
          { class: 'dict-name' },
          h('input', {
            type: 'checkbox',
            checked: enabled,
            onchange: (event) => {
              const sources = settings.dictionary.sources;
              return saveSources(event.target.checked ? [...sources, dict.id] : sources.filter((id) => id !== dict.id));
            },
          }),
          h('span', {}, dict.label),
          h('span', { class: 'faint' }, dict.hosts[0]),
        ),
        h(
          'div',
          { class: 'row dict-tools' },
          h(
            'button',
            {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              title: '上移（查词时排在前面）',
              disabled: !enabled || index <= 0,
              onclick: () => {
                const sources = [...settings.dictionary.sources];
                [sources[index - 1], sources[index]] = [sources[index], sources[index - 1]];
                void saveSources(sources);
              },
            },
            '↑',
          ),
          h(
            'button',
            {
              class: 'btn btn-sm btn-ghost',
              type: 'button',
              title: '下移',
              disabled: !enabled || index < 0 || index >= enabledRows.length - 1,
              onclick: () => {
                const sources = [...settings.dictionary.sources];
                [sources[index + 1], sources[index]] = [sources[index], sources[index + 1]];
                void saveSources(sources);
              },
            },
            '↓',
          ),
          h(
            'button',
            {
              class: 'btn btn-sm',
              type: 'button',
              onclick: async (event) => {
                const button = /** @type {HTMLButtonElement} */ (event.currentTarget);
                button.disabled = true;
                dictResult.textContent = `${dict.label}：测试中…`;
                try {
                  const raw = await proxyFetchText(dict.apiUrl('hello'), { force: true, timeoutMs: 10000 });
                  const entry = dict.parse(dict.format === 'json' ? JSON.parse(raw) : raw, 'hello');
                  dictResult.textContent = `${dict.label}：正常，释义 ${entry.definitions.length} 条，例句 ${entry.examples.length} 条`;
                } catch (err) {
                  dictResult.textContent = `${dict.label}：不可用（${err.message}）`;
                } finally {
                  button.disabled = false;
                }
              },
            },
            '测试',
          ),
        ),
      ),
    );
  });
}

renderDictList();

app.appendChild(
  section(
    'dictionaries',
    h(
      'div',
      { class: 'card' },
      h('p', { class: 'muted', style: { margin: 0 } }, '查一个词时同时查所有启用的词典：排在前面的先显示，后面的折叠成一行词典名，点开对比。'),
      field('词典', h('div', {}, dictList, dictResult), '词典查询不携带登录 Cookie。有道、柯林斯和英英释义共用一次请求，遇到限额时可启用其他来源。'),
    ),
  ),
);

// ---------- 整页翻译 ----------

app.appendChild(
  section(
    'page',
    h(
      'div',
      { class: 'card' },
      field('翻译引擎', engineSelects.page),
      field('显示方式', select(MODE_LABELS, settings.page.mode, (value) => save({ page: { mode: value } }))),
      h(
        'div',
        { class: 'row' },
        h('span', {}, '页面右下角显示悬浮球'),
        switchButton(settings.page.showFloatingButton, (next) => save({ page: { showFloatingButton: next } })),
        h('span', { class: 'faint' }, '悬浮球可以切换显示方式、引擎、还原原文'),
      ),
      field(
        '打开后自动翻译的网站',
        h('textarea', {
          value: settings.page.autoSites.join('\n'),
          placeholder: '每行一个域名，例如\nnews.ycombinator.com',
          oninput: debounce((event) => save({ page: { autoSites: event.target.value.split('\n') } }), 300),
        }),
        '这些网站打开后自动整页翻译',
      ),
    ),
  ),
);

// ---------- 截图翻译 ----------

app.appendChild(
  section(
    'screenshot',
    h(
      'div',
      { class: 'card' },
      field('识别文字的方式', engineSelects.ocr, '默认本地离线识别（内置引擎，不联网、不花钱，中英文可混排）；AI 模型对模糊图、复杂排版更准，但消耗额度——要先在「AI 模型」里给档案勾选“支持图片输入”'),
    ),
  ),
);

// ---------- 翻译面板 ----------

app.appendChild(
  section(
    'workbench',
    h(
      'div',
      { class: 'card' },
      h(
        'p',
        { class: 'muted', style: { margin: 0 } },
        '点击扩展图标先打开查词框，点框内的「翻译面板」按钮会打开独立标签页。绑定快捷键后，可在网页内弹出面板，按 Esc 关闭。支持粘贴或拖入截图。',
      ),
      field('翻译引擎', engineSelects.workbench),
      field(
        'AI 翻译附加要求',
        h('textarea', {
          value: settings.workbench.style,
          placeholder: '例如：人名地名保留英文；技术文档要严谨；口语化一些',
          oninput: debounce((event) => save({ workbench: { style: event.target.value } }), 300),
        }),
        '只对 AI 模型生效，在线翻译和 Chrome 内置翻译不受影响',
      ),
    ),
  ),
);

// ---------- Chrome 内置翻译 ----------

app.appendChild(section('builtin', h('div', { class: 'card' }, h('p', { class: 'muted', style: { margin: 0 } }, '离线可用、不限额，但第一次使用要先下载语言包（需要能连上 Google 的服务器；连不上就用默认的必应在线翻译）。'), builtin.el)));

// ---------- 快捷键 ----------

const shortcutList = h('div', { class: 'shortcuts' });

async function renderShortcuts() {
  shortcutList.replaceChildren();
  const commands = await chrome.commands.getAll();
  for (const command of commands) {
    if (!command.description) continue;
    shortcutList.append(h('kbd', {}, command.shortcut || '未设置'), h('span', {}, command.description));
  }
}
void renderShortcuts();
// 从快捷键设置页切回来时刷新列表（那边改了绑定这边要能看到）
window.addEventListener('focus', () => void renderShortcuts());

app.appendChild(
  section(
    'shortcuts',
    h(
      'div',
      { class: 'card' },
      h('p', { class: 'muted', style: { margin: 0 } }, '默认不占用任何快捷键，免得和其他扩展冲突。「打开 / 关闭翻译面板」直接翻译选区，单词也会翻译。「查词 / 翻译选中内容」选中英文单词时查词，其他选区直接进入翻译面板。无选区时保留上次内容，面板打开时再按一次收起。'),
      shortcutList,
      h(
        'button',
        {
          class: 'btn',
          type: 'button',
          onclick: () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }),
        },
        '设置快捷键',
      ),
    ),
  ),
);

// ---------- 左侧菜单：点哪一项只显示那一段 ----------

/** @type {Map<string, HTMLAnchorElement>} */
const links = new Map();
for (const s of SECTIONS) {
  const link = h('a', { href: `#${s.id}`, onclick: (event) => {
    event.preventDefault();
    showSection(s.id, 'push');
  } }, s.label);
  links.set(s.id, link);
}
document.getElementById('menu').replaceChildren(...links.values());

/**
 * 只显示某一段，其余收起来。
 * @param {string} id
 * @param {'push' | 'replace' | 'keep'} [history] 地址栏怎么记：push 可以用前进 / 后退切换，replace 只改当前地址，keep 不动
 */
function showSection(id, history = 'keep') {
  const target = SECTIONS.some((s) => s.id === id) ? id : DEFAULT_SECTION;
  for (const s of SECTIONS) {
    const el = document.getElementById(s.id);
    if (el) el.hidden = s.id !== target;
    const link = links.get(s.id);
    if (link) {
      link.classList.toggle('active', s.id === target);
      if (s.id === target) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
  }
  // 当前是哪一段：测试和排错用
  app.dataset.section = target;
  if (history !== 'keep' && location.hash !== `#${target}`) {
    try {
      history[history === 'push' ? 'pushState' : 'replaceState'](null, '', `#${target}`);
    } catch {
      location.hash = target;
    }
  }
  window.scrollTo(0, 0);
}

// 地址栏的 hash 变了（手输地址、前进 / 后退）就切到那一段
window.addEventListener('hashchange', () => showSection(decodeURIComponent(location.hash.slice(1))));

// 从别处带着“打开某一段”的请求进来（卡片的提示、弹窗等）
const wanted = (await takeOptionsSection()) || decodeURIComponent(location.hash.slice(1));
showSection(wanted || DEFAULT_SECTION, 'replace');

// ---------- 其他地方改了设置时同步 ----------

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings?.newValue) return;
  const next = /** @type {any} */ (changes.settings.newValue);
  const before = settings;
  settings = mergeSettings(next);
  // 与本地编辑中的档案（按存储时的规则规范化后）不同，说明是别处改的，才重新渲染
  const local = mergeSettings({ ai: { profiles } }).ai.profiles;
  if (JSON.stringify(settings.ai.profiles) !== JSON.stringify(local)) {
    profiles = structuredClone(settings.ai.profiles);
    renderProfiles();
  }
  paintEngineSelects();
  if (JSON.stringify(before.dictionary.sources) !== JSON.stringify(settings.dictionary.sources)) renderDictList();
  builtin.refresh(settings.targetLanguage);
});

builtin.refresh(settings.targetLanguage);
