import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinCandidates, guessLanguage, isSameLanguage, languageEnglishName, languageLabel, looksTraditional, normalizeLanguageTag, resolveTarget, speechTag } from '../extension/shared/languages.js';

test('内置 API 候选代码', () => {
  assert.deepEqual(builtinCandidates('zh-Hans'), ['zh-Hans', 'zh', 'zh-CN']);
  assert.deepEqual(builtinCandidates('zh-Hant'), ['zh-Hant', 'zh-TW']);
  assert.deepEqual(builtinCandidates('en'), ['en']);
  assert.deepEqual(builtinCandidates(''), []);
});

test('归一化语言标签', () => {
  assert.equal(normalizeLanguageTag('zh-CN'), 'zh-Hans');
  assert.equal(normalizeLanguageTag('zh_TW'), 'zh-Hant');
  assert.equal(normalizeLanguageTag('en-US'), 'en');
  assert.equal(normalizeLanguageTag('iw'), 'he');
  assert.equal(normalizeLanguageTag(''), '');
});

test('显示名与提示词用名', () => {
  assert.equal(languageLabel('zh-Hans'), '简体中文');
  assert.equal(languageLabel('xx'), 'xx');
  assert.equal(languageEnglishName('ja'), 'Japanese');
  assert.equal(languageEnglishName('xx'), 'xx');
  assert.equal(speechTag('zh-Hans'), 'zh-CN');
  assert.equal(speechTag('en'), 'en');
});

test('同语言判断：简繁中文算不同', () => {
  assert.equal(isSameLanguage('zh-Hans', 'zh'), true);
  assert.equal(isSameLanguage('zh-Hans', 'zh-Hant'), false);
  assert.equal(isSameLanguage('en', 'en-US'), true);
  assert.equal(isSameLanguage('en', 'ja'), false);
});

test('按字符集粗判语言', () => {
  assert.equal(guessLanguage('这是一段中文文字'), 'zh-Hans');
  assert.equal(guessLanguage('這是一段繁體中文'), 'zh-Hant');
  assert.equal(guessLanguage('こんにちは世界'), 'ja');
  assert.equal(guessLanguage('안녕하세요 반갑습니다'), 'ko');
  assert.equal(guessLanguage('Привет, как дела'), 'ru');
  assert.equal(guessLanguage('مرحبا بالعالم'), 'ar');
  assert.equal(guessLanguage('สวัสดีครับ'), 'th');
  // 拉丁字母分不清英 / 法 / 德，不算判断出来
  assert.equal(guessLanguage('Hello world'), '');
  assert.equal(guessLanguage('Bonjour le monde'), '');
  assert.equal(guessLanguage('12345 !!!'), '');
  assert.equal(guessLanguage(''), '');
  assert.equal(looksTraditional('这个'), false);
  assert.equal(looksTraditional('這個'), true);
});

test('混排：一种文字得成气候才算判断出来', () => {
  // 英文发布说明里夹两行中文（l0ng-ai/openidea 发布页的样本比例：1451 个拉丁字母、26 个汉字）
  const release = "OpenIDEA v0.1.64-nightly.20261227 What's Changed fix(core): satisfy clippy in the elevated launch wait on Windows by @audichuang in #14182 " +
    'test(index): cover changes made between start-up and the snapshot write by @santoro-mariano in #14064 ' +
    'fix(search): replace once in a file of two content roots by @audichuang in #14209 ' +
    'feat(agents): 支持 Copilot 登录指定企业主机 by @gggtttfff in #14208';
  assert.equal(guessLanguage(release), '');
  assert.equal(guessLanguage('The word 支持 means support.'), '');
  assert.equal(guessLanguage('The greeting こんにちは世界 means hello'), '');
  // 短文本里中文夹着产品名、代码名很常见：汉字有拉丁字母的一半就算中文
  assert.equal(guessLanguage('轻译是一个 Chrome 浏览器扩展，支持划词查词和整页翻译。'), 'zh-Hans');
  assert.equal(guessLanguage('用 TypeScript 重写了设置页面。'), 'zh-Hans');
  // 整页翻译要求汉字不比拉丁字母少：页面还有自己声明的语言兜底，翻错方向整页都白翻
  assert.equal(guessLanguage('用 TypeScript 重写了设置页面。', 1), '');
  assert.equal(guessLanguage('轻译是一个 Chrome 浏览器扩展，支持划词查词和整页翻译。', 1), 'zh-Hans');
  assert.equal(guessLanguage(release, 1), '');
  // 导航栏里的“한국어”只有三个字，压不过满页汉字；韩文页面里带几个汉字也还是韩语
  assert.equal(guessLanguage('指南 快速上手 TypeScript 工具链 한국어 简体中文的页面内容，用来验证语言判断。'), 'zh-Hans');
  assert.equal(guessLanguage('안녕하세요 반갑습니다 漢字'), 'ko');
});

test('翻译方向：原文和目标语言相同时改译成第二目标语言', () => {
  // 中文 → 英文（目标语言是中文，第二目标语言是英文）
  assert.equal(resolveTarget('zh-Hans', 'zh-Hans', 'en'), 'en');
  assert.equal(resolveTarget('zh-Hant', 'zh-Hans', 'en'), 'zh-Hans');
  // 英文 → 中文
  assert.equal(resolveTarget('en', 'zh-Hans', 'en'), 'zh-Hans');
  // 判断不出原文语言：按目标语言来，不乱切
  assert.equal(resolveTarget('', 'zh-Hans', 'en'), 'zh-Hans');
  // 第二目标语言没给、或和目标语言相同：没法切
  assert.equal(resolveTarget('zh-Hans', 'zh-Hans', ''), 'zh-Hans');
  assert.equal(resolveTarget('zh-Hans', 'zh-Hans', 'zh'), 'zh-Hans');
});
