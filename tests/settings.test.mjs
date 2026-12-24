import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aiModels,
  BUILTIN_ENGINE,
  DEFAULT_DICTIONARY_SOURCES,
  DEFAULT_SETTINGS,
  ONLINE_ENGINE,
  SCHEMA_VERSION,
  createProfile,
  deepMerge,
  mergeSettings,
  resolveEngine,
  siteInList,
  siteMatches,
} from '../extension/shared/settings.js';

test('空输入得到默认值', () => {
  assert.deepEqual(mergeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
});

test('默认值：免配置就能用——在线引擎、本地识别、划词关闭', () => {
  assert.equal(SCHEMA_VERSION, 2);
  assert.equal(DEFAULT_SETTINGS.quick.engine, ONLINE_ENGINE);
  assert.equal(DEFAULT_SETTINGS.page.engine, ONLINE_ENGINE);
  assert.equal(DEFAULT_SETTINGS.workbench.engine, ONLINE_ENGINE);
  assert.equal(DEFAULT_SETTINGS.ocr.engine, 'local');
  assert.equal(DEFAULT_SETTINGS.selection.trigger, 'off');
  assert.equal(DEFAULT_SETTINGS.targetLanguage, 'zh-Hans');
  assert.equal(DEFAULT_SETTINGS.altTargetLanguage, 'en');
  assert.ok(DEFAULT_DICTIONARY_SOURCES.includes('youdao'));
  assert.ok(DEFAULT_DICTIONARY_SOURCES.length >= 6);
  assert.ok(!DEFAULT_DICTIONARY_SOURCES.includes('google'));
});

test('合法的修改被保留，非法值回退', () => {
  const s = mergeSettings({
    schemaVersion: 2,
    targetLanguage: 'ja',
    altTargetLanguage: 'ja', // 和目标语言相同：回退
    selection: { trigger: 'nope', maxChars: 99999 },
    dictionary: { sources: ['google', 'longman', 'youdao', 'unknown', 'youdao'] },
    page: { mode: 'bilingual-above', autoSites: ['example.com', '  ', 'example.com'] },
    quick: { engine: BUILTIN_ENGINE },
  });
  assert.equal(s.targetLanguage, 'ja');
  assert.equal(s.altTargetLanguage, DEFAULT_SETTINGS.altTargetLanguage);
  assert.equal(s.selection.trigger, 'off');
  assert.equal(s.selection.maxChars, 5000);
  // 词典顺序按用户存的来，未知和重复的去掉
  assert.deepEqual(s.dictionary.sources, ['longman', 'youdao']);
  assert.equal(s.quick.engine, BUILTIN_ENGINE);
  assert.equal(s.page.mode, 'bilingual-above');
  assert.deepEqual(s.page.autoSites, ['example.com']);
  // 没提到的分组保持默认
  assert.deepEqual(s.workbench, DEFAULT_SETTINGS.workbench);
});

test('词典一个都不勾时用默认清单；档案被删掉时引擎回退', () => {
  assert.deepEqual(mergeSettings({ dictionary: { sources: [] } }).dictionary.sources, DEFAULT_DICTIONARY_SOURCES);
  assert.deepEqual(mergeSettings({ dictionary: { sources: ['nope'] } }).dictionary.sources, DEFAULT_DICTIONARY_SOURCES);
  const gone = mergeSettings({ quick: { engine: 'deleted' }, page: { engine: 'deleted' }, ocr: { engine: 'ai', profileId: 'deleted' } });
  assert.equal(gone.quick.engine, ONLINE_ENGINE);
  assert.equal(gone.page.engine, ONLINE_ENGINE);
  assert.equal(gone.ocr.profileId, '');
});

test('模型档案被规范化，坏条目被丢弃', () => {
  const s = mergeSettings({
    ai: {
      profiles: [
        { id: 'a', baseUrl: ' https://api.example.com/v1/ ', apiKey: ' k ', model: 'gpt', temperature: 5 },
        { id: 'b', name: '', model: 'x' },
        'junk',
      ],
    },
  });
  assert.equal(s.ai.profiles.length, 2);
  assert.equal(s.ai.profiles[0].baseUrl, 'https://api.example.com/v1/');
  assert.equal(s.ai.profiles[0].temperature, 2);
  assert.equal(s.ai.profiles[1].name, '未命名模型');
  assert.ok(s.ai.profiles[1].id);
});

test('引擎解析', () => {
  const profile = createProfile({ id: 'p1', model: 'm' });
  const s = mergeSettings({ ai: { profiles: [profile] } });
  assert.deepEqual(resolveEngine(s, BUILTIN_ENGINE), { kind: 'builtin' });
  assert.deepEqual(resolveEngine(s, ONLINE_ENGINE), { kind: 'bing' });
  assert.deepEqual(resolveEngine(s, 'p1'), { kind: 'ai', profile: s.ai.profiles[0] });
  // 指定的档案不存在时回退到第一个
  assert.equal(resolveEngine(s, 'missing').profile.id, 'p1');
  assert.equal(resolveEngine(DEFAULT_SETTINGS, 'missing'), null);
  assert.equal(resolveEngine(DEFAULT_SETTINGS, ONLINE_ENGINE).kind, 'bing');
});

test('第一版设置迁移：没主动改过的引擎换成在线引擎，划词关掉，词典清单换新', () => {
  const v1 = {
    schemaVersion: 1,
    targetLanguage: 'zh-Hans',
    selection: { trigger: 'icon', engine: 'builtin', disabledSites: ['a.com'], maxChars: 500 },
    dictionary: { youdao: true, bing: true, google: false },
    page: { engine: 'builtin', mode: 'replace', showFloatingButton: true, autoSites: [] },
    workbench: { engine: 'builtin', style: 'x' },
    ocr: { profileId: '' },
    ai: { profiles: [createProfile({ id: 'p1', model: 'm' })] },
  };
  const s = mergeSettings(v1);
  assert.equal(s.schemaVersion, 2);
  assert.equal(s.quick.engine, ONLINE_ENGINE);
  assert.equal(s.page.engine, ONLINE_ENGINE);
  assert.equal(s.workbench.engine, ONLINE_ENGINE);
  assert.equal(s.selection.trigger, 'off');
  assert.equal(s.selection.engine, undefined);
  assert.deepEqual(s.dictionary.sources, DEFAULT_DICTIONARY_SOURCES);
  assert.deepEqual(s.selection.disabledSites, ['a.com']);
  assert.equal(s.workbench.style, 'x');
  assert.deepEqual(s.ocr, { engine: 'local', profileId: '' });
  assert.equal(s.ai.profiles.length, 1);
});

test('第一版设置迁移：用户主动选过的引擎和划词方式保留', () => {
  const v1 = {
    schemaVersion: 1,
    selection: { trigger: 'auto', engine: 'p1' },
    page: { engine: 'p1' },
    workbench: { engine: 'p1' },
    ai: { profiles: [createProfile({ id: 'p1', model: 'm' })] },
  };
  const s = mergeSettings(v1);
  assert.equal(s.selection.trigger, 'auto');
  assert.equal(s.quick.engine, 'p1');
  assert.equal(s.page.engine, 'p1');
  assert.equal(s.workbench.engine, 'p1');
  // 第一版划词引擎是内置（当时的默认值，分不清是不是主动选的）→ 换成在线
  assert.equal(mergeSettings({ selection: { trigger: 'dblclick', engine: 'builtin' } }).quick.engine, ONLINE_ENGINE);
  // 没写 schemaVersion 的也按第一版处理；已经是第二版的不再迁移
  assert.equal(mergeSettings({ page: { engine: 'builtin' } }).page.engine, ONLINE_ENGINE);
  assert.equal(mergeSettings({ schemaVersion: 2, page: { engine: 'builtin' } }).page.engine, BUILTIN_ENGINE);
});

test('深合并：对象合并、数组替换', () => {
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, list: [1, 2] }, { a: { b: 9 }, list: [3] }), {
    a: { b: 9, c: 2 },
    list: [3],
  });
});

test('站点匹配', () => {
  assert.equal(siteMatches('example.com', 'example.com'), true);
  assert.equal(siteMatches('example.com', 'docs.example.com'), true);
  assert.equal(siteMatches('*.example.com', 'docs.example.com'), true);
  assert.equal(siteMatches('example.com', 'notexample.com'), false);
  assert.equal(siteMatches('https://example.com/docs/*', 'example.com', 'https://example.com/docs/a'), true);
  assert.equal(siteInList(['example.com'], 'https://www.example.com/page'), true);
  assert.equal(siteInList([], 'https://www.example.com/'), false);
  assert.equal(siteInList(['x'], 'not a url'), false);
});

test('服务商主模型保留原 ID，附加模型共享连接参数并独立选择、去重和回退', () => {
  const main = createProfile({ id: 'provider', model: 'main', apiKey: 'test-key', temperature: 0.25,
    extraModels: [{ model: 'other/v2', supportsVision: true, apiKey: 'discard' }, { model: ' other/v2 ' }, { model: 'main' }, null] });
  const settings = mergeSettings({ schemaVersion: 2, ai: { profiles: [main] } });
  const models = aiModels(settings);
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'provider');
  const id = models[1].id;
  const next = mergeSettings({ ...settings, page: { engine: id }, workbench: { engine: main.id },
    quick: { engine: id }, ocr: { engine: 'ai', profileId: id } });
  assert.equal(next.page.engine, id);
  assert.equal(next.quick.engine, id);
  assert.equal(next.workbench.engine, main.id);
  assert.equal(next.ocr.profileId, id);
  assert.deepEqual(next.ai.profiles[0].extraModels, [{ model: 'other/v2', supportsVision: true }]);
  const { profile } = resolveEngine(next, id);
  assert.equal(profile.model, 'other/v2');
  assert.equal(profile.apiKey, 'test-key');
  assert.equal(profile.temperature, 0.25);
  assert.equal(profile.supportsVision, true);
  next.ai.profiles[0].extraModels = [];
  assert.equal(mergeSettings(next).page.engine, main.id);
});
