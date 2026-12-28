/**
 * 语言代码与显示名称。
 *
 * `code` 用于设置存储；`builtinCandidates` 给出调用 Chrome 内置 Translator API 时
 * 依次尝试的代码（官方文档里简体中文是 `zh`，但 LanguageDetector 会返回 `zh-Hans`，
 * 两者都兼容）。
 */

/** @typedef {{ code: string, label: string, english: string }} LanguageInfo */

/** @type {LanguageInfo[]} */
export const LANGUAGES = [
  { code: 'zh-Hans', label: '简体中文', english: 'Simplified Chinese' },
  { code: 'zh-Hant', label: '繁體中文', english: 'Traditional Chinese' },
  { code: 'en', label: 'English', english: 'English' },
  { code: 'ja', label: '日本語', english: 'Japanese' },
  { code: 'ko', label: '한국어', english: 'Korean' },
  { code: 'fr', label: 'Français', english: 'French' },
  { code: 'de', label: 'Deutsch', english: 'German' },
  { code: 'es', label: 'Español', english: 'Spanish' },
  { code: 'pt', label: 'Português', english: 'Portuguese' },
  { code: 'it', label: 'Italiano', english: 'Italian' },
  { code: 'ru', label: 'Русский', english: 'Russian' },
  { code: 'ar', label: 'العربية', english: 'Arabic' },
  { code: 'hi', label: 'हिन्दी', english: 'Hindi' },
  { code: 'th', label: 'ไทย', english: 'Thai' },
  { code: 'vi', label: 'Tiếng Việt', english: 'Vietnamese' },
  { code: 'id', label: 'Bahasa Indonesia', english: 'Indonesian' },
  { code: 'tr', label: 'Türkçe', english: 'Turkish' },
  { code: 'nl', label: 'Nederlands', english: 'Dutch' },
  { code: 'pl', label: 'Polski', english: 'Polish' },
  { code: 'uk', label: 'Українська', english: 'Ukrainian' },
];

const BY_CODE = new Map(LANGUAGES.map((l) => [l.code, l]));

/** 各种中文写法 → 内置 API 候选代码，按尝试顺序排列。 */
const CANDIDATES = {
  'zh-hans': ['zh-Hans', 'zh', 'zh-CN'],
  zh: ['zh-Hans', 'zh'],
  'zh-cn': ['zh-Hans', 'zh', 'zh-CN'],
  'zh-sg': ['zh-Hans', 'zh'],
  'zh-hant': ['zh-Hant', 'zh-TW'],
  'zh-tw': ['zh-Hant', 'zh-TW'],
  'zh-hk': ['zh-Hant', 'zh-TW'],
};

/** 把页面 `lang` 属性、LanguageDetector 返回值等归一成我们使用的代码。 */
export function normalizeLanguageTag(tag) {
  if (!tag || typeof tag !== 'string') return '';
  let t = tag.trim().replace(/_/g, '-').toLowerCase();
  if (t === 'iw') t = 'he';
  if (t === 'in') t = 'id';
  const key = CANDIDATES[t];
  if (key) return key[0];
  const base = t.split('-')[0];
  return base;
}

/** 语音合成用的 BCP-47 标签（如 zh-Hans → zh-CN）。 */
export function speechTag(code) {
  if (code === 'zh-Hans') return 'zh-CN';
  if (code === 'zh-Hant') return 'zh-TW';
  return code || 'en-US';
}

export function getLanguage(code) {
  return BY_CODE.get(code) || null;
}

/** 显示名：有则用本地化名，否则原样返回代码。 */
export function languageLabel(code) {
  const info = getLanguage(code);
  return info ? info.label : code || '自动';
}

/** 给 AI 提示词用的英文语言名。 */
export function languageEnglishName(code) {
  const info = getLanguage(code);
  return info ? info.english : code;
}

/** 内置 Translator API 依次尝试的代码列表。 */
export function builtinCandidates(code) {
  if (!code) return [];
  const exact = BY_CODE.has(code) ? code : '';
  const key = code.toLowerCase();
  const list = CANDIDATES[key] || (exact ? [exact] : [normalizeLanguageTag(code)]);
  if (exact && !list.includes(exact)) list.unshift(exact);
  return [...new Set(list)];
}

/** 两个代码是否指同一种语言（简繁中文视为不同）。 */
export function isSameLanguage(a, b) {
  const na = normalizeLanguageTag(a);
  const nb = normalizeLanguageTag(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.split('-')[0] === nb.split('-')[0] && !/^zh/.test(na);
}

// ---------- 粗略判断文字的语言（用来决定翻译方向，不追求精确） ----------

/** 只在繁体里高频出现的字（够区分简繁即可）。 */
const TRADITIONAL_ONLY = '這個們來說時會對國學後點麼經進開問應間動產話現樣報據為體制裡麼與歷還將給讓從電機關聽寫讀買賣錢馬鳥魚龍龜';
const SIMPLIFIED_ONLY = '这个们来说时会对国学后点么经进开问应间动产话现样报据为体制里与历还将给让从电机关听写读买卖钱马鸟鱼龙龟';

function countAny(text, chars) {
  let n = 0;
  for (const ch of text) if (chars.includes(ch)) n++;
  return n;
}

/** 中文文字里繁体字占多数就算繁体。 */
export function looksTraditional(text) {
  const s = String(text || '');
  const traditional = countAny(s, TRADITIONAL_ONLY);
  const simplified = countAny(s, SIMPLIFIED_ONLY);
  return traditional > simplified;
}

/**
 * 按字符集粗略判断语言：中（分简繁）、日、韩、俄、阿拉伯、泰。
 * 拉丁字母分不出英 / 法 / 德……所以不算“判断出来”，返回空字符串（只有数字和符号时也是空）——
 * 调用方据此只在有把握时才切换翻译方向。
 *
 * 一种文字得成“气候”才算数：非拉丁文字少于拉丁字母的 `minRatio` 倍就返回空——英文发布说明里
 * 夹两行中文，不能据此把整页判成中文页面、改译成英文。其他文字之间也看谁多：导航栏里的
 * “한국어”只有三个字，压不过满页汉字。
 * @param {string} text
 * @param {number} [minRatio] 非拉丁文字至少要有拉丁字母的多少倍。短文本里中文夹着产品名、代码名
 *   很常见，默认一半就算；整页翻译传 1（不比拉丁字母少才认），因为还有页面声明的语言兜底
 */
export function guessLanguage(text, minRatio = 0.5) {
  const s = String(text || '');
  if (!/\p{L}/u.test(s)) return '';
  const count = (re) => (s.match(re) || []).length;
  const kana = count(/[\u3040-\u30ff]/g);
  const hangul = count(/[\uac00-\ud7af]/g);
  const han = count(/[\u3400-\u9fff\uf900-\ufaff]/g);
  const cyrillic = count(/[\u0400-\u04ff]/g);
  const arabic = count(/[\u0600-\u06ff]/g);
  const thai = count(/[\u0e00-\u0e7f]/g);
  const others = kana + hangul + han + cyrillic + arabic + thai;
  if (!others || others < count(/\p{Script=Latin}/gu) * minRatio) return '';
  if (kana && kana * 4 >= han) return 'ja';
  /** @type {[string, number][]} */
  const families = [['ko', hangul], ['zh', han], ['ru', cyrillic], ['ar', arabic], ['th', thai]];
  const [dominant] = families.reduce((a, b) => (b[1] > a[1] ? b : a));
  if (dominant === 'zh') return looksTraditional(s) ? 'zh-Hant' : 'zh-Hans';
  return dominant;
}

/**
 * 决定实际译成哪种语言：原文和目标语言是同一种时（比如中文遇上“译成中文”），
 * 改译成第二目标语言（默认英文），这样同一个入口中英两个方向都能用。
 * @param {string} source 原文语言（判断不出来给空）
 * @param {string} target 目标语言
 * @param {string} [alt] 第二目标语言
 */
export function resolveTarget(source, target, alt) {
  if (source && alt && isSameLanguage(source, target) && !isSameLanguage(alt, target)) return alt;
  return target;
}
