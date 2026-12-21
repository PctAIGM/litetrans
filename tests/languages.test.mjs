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
