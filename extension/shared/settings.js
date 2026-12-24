/**
 * 设置：默认值、校验合并、读写与变更订阅。
 *
 * 全部设置存在 chrome.storage.local 的单个键里（含 API 密钥），这里是唯一的读写入口；
 * 跨设备同步由后台另做一份镜像（见 background/settings-sync.js）。
 * `mergeSettings` 是纯函数，可在 Node 里单测。
 */

export const SETTINGS_KEY = 'settings';
export const SCHEMA_VERSION = 2;

/** 免费在线翻译（必应网页翻译）：不用登录、密钥和语言包，是各功能的默认引擎 */
export const ONLINE_ENGINE = 'bing';
/** Chrome 内置翻译：离线，但要先下载语言包 */
export const BUILTIN_ENGINE = 'builtin';

export const SELECTION_TRIGGERS = ['icon', 'auto', 'dblclick', 'off'];
export const PAGE_MODES = ['replace', 'bilingual-below', 'bilingual-above'];
export const OCR_ENGINES = ['local', 'ai'];
/** 词典来源，数组顺序就是显示顺序（第一个查到的展开，其余折叠） */
export const DICTIONARY_SOURCE_IDS = ['youdao', 'bing', 'collins', 'longman', 'iciba', 'dictcn', 'youdao-ee'];
export const DEFAULT_DICTIONARY_SOURCES = [...DICTIONARY_SOURCE_IDS];

export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  targetLanguage: 'zh-Hans',
  /** 原文和目标语言相同时改译成这种语言（中文 → 英文） */
  altTargetLanguage: 'en',
  selection: { trigger: 'off', disabledSites: [], maxChars: 500 },
  /** 弹窗输入框、右键“查词”卡片的快速翻译 */
  quick: { engine: ONLINE_ENGINE },
  dictionary: { sources: DEFAULT_DICTIONARY_SOURCES, preferHumanAudio: true },
  page: {
    engine: ONLINE_ENGINE,
    mode: 'replace',
    showFloatingButton: true,
    autoSites: [],
  },
  workbench: { engine: ONLINE_ENGINE, style: '' },
  ocr: { engine: 'local', profileId: '' },
  ai: { profiles: [] },
});

const KNOWN_TARGETS = new Set([
  'zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt', 'it', 'ru', 'ar', 'hi',
  'th', 'vi', 'id', 'tr', 'nl', 'pl', 'uk',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function cleanSiteList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v || '').trim()).filter(Boolean))];
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeProfile(raw) {
  if (!isPlainObject(raw)) return null;
  const str = (v) => (typeof v === 'string' ? v : '');
  const model = str(raw.model).trim();
  const seen = new Set([model]);
  const extraModels = [];
  for (const entry of Array.isArray(raw.extraModels) ? raw.extraModels : []) {
    const name = str(entry?.model).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    extraModels.push({ model: name, supportsVision: entry.supportsVision === true });
  }
  const rawTemperature = raw.temperature;
  const temperature =
    rawTemperature === null || rawTemperature === undefined || rawTemperature === '' ? NaN : Number(rawTemperature);
  return {
    id: str(raw.id) || makeId(),
    name: str(raw.name).trim() || '未命名模型',
    type: 'openai',
    baseUrl: str(raw.baseUrl).trim(),
    apiKey: str(raw.apiKey).trim(),
    model,
    extraModels,
    supportsVision: Boolean(raw.supportsVision),
    temperature: Number.isFinite(temperature) ? Math.min(2, Math.max(0, temperature)) : null,
  };
}

/** 保留旧档案 ID 给主模型，其他模型的 ID 不受列表顺序影响。密钥只存于所属档案。 */
export function aiModels(settings) {
  return settings.ai.profiles.flatMap(profile => [
    profile,
    ...(profile.extraModels || []).map(entry => ({
      ...profile, ...entry, id: profile.id + '::' + entry.model,
    })),
  ]);
}

/** 生成模型档案 id（http 页面上没有 crypto.randomUUID，所以带兜底）。 */
export function makeId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // 退回到随机字符串
  }
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 新建一个空白的模型档案。 */
export function createProfile(partial = {}) {
  return normalizeProfile({
    id: makeId(),
    name: '新模型',
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: '',
    supportsVision: false,
    temperature: null,
    ...partial,
  });
}

/**
 * 第 1 版设置的迁移。当时默认引擎是 Chrome 内置翻译、划词默认开——按实际使用反馈，
 * 没主动改过的设置换成新的默认值（在线引擎、划词关闭、新的词典清单）。
 * @param {any} src
 */
function migrate(src) {
  if (!isPlainObject(src)) return src;
  const version = Number(src.schemaVersion) || 1;
  if (version >= SCHEMA_VERSION) return src;
  const out = { ...src, schemaVersion: SCHEMA_VERSION };
  const untouched = (value) => value === undefined || value === BUILTIN_ENGINE;

  const selection = isPlainObject(out.selection) ? out.selection : {};
  if (!isPlainObject(out.quick)) out.quick = { engine: untouched(selection.engine) ? ONLINE_ENGINE : selection.engine };
  for (const group of ['page', 'workbench']) {
    if (isPlainObject(out[group]) && untouched(out[group].engine)) out[group] = { ...out[group], engine: ONLINE_ENGINE };
  }
  if (isPlainObject(out.selection) && (out.selection.trigger === undefined || out.selection.trigger === 'icon')) {
    out.selection = { ...out.selection, trigger: 'off' };
  }
  // 词典清单整个换成新的默认（第一版只有三家的开关，没有“顺序”的概念）
  delete out.dictionary;
  const ocr = isPlainObject(out.ocr) ? out.ocr : {};
  out.ocr = { engine: 'local', profileId: typeof ocr.profileId === 'string' ? ocr.profileId : '' };
  return out;
}

/**
 * 把用户存下来的设置与默认值合并并校验，去掉未知字段。
 * @param {any} input
 */
export function mergeSettings(input) {
  const src = migrate(input) || {};
  const target = KNOWN_TARGETS.has(src.targetLanguage) ? src.targetLanguage : DEFAULT_SETTINGS.targetLanguage;
  const out = {
    schemaVersion: SCHEMA_VERSION,
    targetLanguage: target,
    altTargetLanguage: KNOWN_TARGETS.has(src.altTargetLanguage) && src.altTargetLanguage !== target ? src.altTargetLanguage : DEFAULT_SETTINGS.altTargetLanguage,
  };

  const profiles = Array.isArray(src.ai?.profiles) ? src.ai.profiles.map(normalizeProfile).filter(Boolean) : [];
  const ids = new Set(aiModels({ ai: { profiles } }).map(p => p.id));
  /** 引擎 id：在线、内置，或某个存在的模型档案；档案被删掉的回落到在线引擎 */
  const engineOr = (value, fallback) => {
    const id = typeof value === 'string' ? value : '';
    if (id === ONLINE_ENGINE || id === BUILTIN_ENGINE) return id;
    if (ids.has(id)) return id;
    // 取消启用附加模型后优先回到同一服务商的主模型。
    return profiles.find(p => id.startsWith(p.id + '::'))?.id || fallback;
  };

  const sel = isPlainObject(src.selection) ? src.selection : {};
  out.selection = {
    trigger: SELECTION_TRIGGERS.includes(sel.trigger) ? sel.trigger : DEFAULT_SETTINGS.selection.trigger,
    disabledSites: cleanSiteList(sel.disabledSites),
    maxChars: clampNumber(sel.maxChars, 50, 5000, DEFAULT_SETTINGS.selection.maxChars),
  };
  out.quick = { engine: engineOr(src.quick?.engine, DEFAULT_SETTINGS.quick.engine) };

  const dict = isPlainObject(src.dictionary) ? src.dictionary : {};
  // 保持用户排的顺序（去掉未知 / 重复的）；一个都没有时用默认清单
  const sources = Array.isArray(dict.sources)
    ? [...new Set(dict.sources.map(String))].filter((id) => DICTIONARY_SOURCE_IDS.includes(id))
    : [...DEFAULT_SETTINGS.dictionary.sources];
  out.dictionary = {
    // 至少留一个来源，否则查不到任何东西
    sources: sources.length ? sources : [...DEFAULT_SETTINGS.dictionary.sources],
    preferHumanAudio: dict.preferHumanAudio !== false,
  };

  const page = isPlainObject(src.page) ? src.page : {};
  out.page = {
    engine: engineOr(page.engine, DEFAULT_SETTINGS.page.engine),
    mode: PAGE_MODES.includes(page.mode) ? page.mode : DEFAULT_SETTINGS.page.mode,
    showFloatingButton: page.showFloatingButton !== false,
    autoSites: cleanSiteList(page.autoSites),
  };

  const wb = isPlainObject(src.workbench) ? src.workbench : {};
  out.workbench = {
    engine: engineOr(wb.engine, DEFAULT_SETTINGS.workbench.engine),
    style: typeof wb.style === 'string' ? wb.style.slice(0, 2000) : '',
  };

  const ocr = isPlainObject(src.ocr) ? src.ocr : {};
  out.ocr = { engine: OCR_ENGINES.includes(ocr.engine) ? ocr.engine : 'local', profileId: engineOr(ocr.profileId, '') || '' };

  out.ai = { profiles };
  return out;
}

/**
 * 把引擎选择解析成可用对象。引擎 id 是 'bing'（在线）、'builtin'（Chrome 内置）或某个模型档案的 id；
 * 指定的档案不存在时回退到第一个档案。
 * @param {ReturnType<typeof mergeSettings>} settings
 * @param {string} engineId
 * @returns {{ kind: 'bing' } | { kind: 'builtin' } | { kind: 'ai', profile: object } | null}
 */
export function resolveEngine(settings, engineId) {
  if (engineId === ONLINE_ENGINE) return { kind: 'bing' };
  if (engineId === BUILTIN_ENGINE) return { kind: 'builtin' };
  const profiles = aiModels(settings);
  const profile = profiles.find(p => p.id === engineId) ||
    settings.ai.profiles.find(p => engineId?.startsWith(p.id + '::')) || profiles[0] || null;
  return profile ? { kind: 'ai', profile } : null;
}

/** 域名通配匹配：支持 `example.com`、`*.example.com`、`https://example.com/*` 三种写法。 */
export function siteMatches(pattern, hostname, url) {
  const p = String(pattern || '').trim().toLowerCase();
  if (!p) return false;
  const host = String(hostname || '').toLowerCase();
  if (p.startsWith('*.')) return host === p.slice(2) || host.endsWith(p.slice(1));
  if (/^https?:\/\//.test(p)) return Boolean(url) && url.toLowerCase().startsWith(p.replace(/\*$/, ''));
  return host === p || host.endsWith(`.${p}`);
}

/** 当前站点是否在列表里（按主机名匹配）。 */
export function siteInList(list, url) {
  try {
    const { hostname } = new URL(url);
    return list.some((pattern) => siteMatches(pattern, hostname, url));
  } catch {
    return false;
  }
}

/** 读取设置（带默认值合并）。 */
export async function getSettings() {
  const raw = await chrome.storage.local.get(SETTINGS_KEY);
  return mergeSettings(raw[SETTINGS_KEY]);
}

/**
 * 局部更新：对象深合并、数组整体替换。
 * @param {Record<string, any>} patch
 */
export async function updateSettings(patch) {
  const current = await getSettings();
  const next = mergeSettings(deepMerge(current, patch));
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = deepMerge(base[key], value);
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * 订阅设置变化，返回取消订阅函数。
 * @param {(settings: ReturnType<typeof mergeSettings>) => void} listener
 */
export function onSettingsChange(listener) {
  const handler = (changes, area) => {
    if (area !== 'local' || !changes[SETTINGS_KEY]) return;
    listener(mergeSettings(changes[SETTINGS_KEY].newValue));
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}
