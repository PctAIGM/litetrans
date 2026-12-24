import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNC_CHUNK_BYTES,
  createSettingsSync,
  packSettings,
  splitForSync,
  unpackSettings,
} from '../extension/background/settings-sync.js';

const bytes = (text) => new TextEncoder().encode(text).length;

test('按 UTF-8 字节切块，不切断字符', () => {
  assert.deepEqual(splitForSync(''), []);
  assert.deepEqual(splitForSync('abc'), ['abc']);
  assert.deepEqual(splitForSync('ab中', 4), ['ab', '中']);
  assert.deepEqual(splitForSync('ab😀c', 5), ['ab', '😀c']);
  const text = '设置'.repeat(2000);
  const chunks = splitForSync(text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((chunk) => bytes(chunk) <= SYNC_CHUNK_BYTES));
});

test('打包 / 还原：小的只有一块，大的分成多块，放进 sync 后每块不到 8 KB', () => {
  const small = { targetLanguage: 'ja', ai: { profiles: [{ id: 'p1', apiKey: 'sk-秘密' }] } };
  const packed = packSettings(JSON.stringify(small));
  assert.deepEqual(Object.keys(packed), ['settings#0']);
  assert.deepEqual(unpackSettings(packed), small);
  const big = { style: '"\\'.repeat(2500), list: Array.from({ length: 500 }, (_, i) => `site-${i}.example.com`) };
  const many = packSettings(JSON.stringify(big));
  assert.ok(Object.keys(many).length >= 2);
  assert.deepEqual(unpackSettings(many), big);
  for (const [key, value] of Object.entries(many)) assert.ok(bytes(JSON.stringify(value)) <= 8192, key);
});

test('设置变短后多出来的旧块被清空，还原时不碍事', () => {
  const many = packSettings(JSON.stringify({ style: '长'.repeat(4000) }));
  assert.ok(Object.keys(many).length >= 2);
  const packed = packSettings('{}', many);
  assert.equal(packed['settings#1'], '');
  assert.deepEqual(unpackSettings(packed), {});
});

test('块没到齐或两台的混在一起时，不当成完整的设置', () => {
  const data = packSettings(JSON.stringify({ style: '长'.repeat(4000) }));
  assert.equal(unpackSettings({ 'settings#0': data['settings#0'] }), null);
  const other = packSettings(JSON.stringify({ style: '别'.repeat(4000) }));
  assert.equal(unpackSettings({ ...data, 'settings#1': other['settings#1'] }), null);
  assert.equal(unpackSettings({}), null);
  assert.equal(unpackSettings(packSettings('[1,2]')), null);
  assert.equal(unpackSettings(packSettings('null')), null);
});

// ---------- 两台设备共用一个 sync 区域 ----------

/** 模拟一个存储区域：写入后立刻通知订阅者（不管值有没有变）。 */
function createArea() {
  /** @type {Record<string, any>} */
  const data = {};
  const listeners = [];
  const notify = (changes) => listeners.forEach((listener) => listener(changes));
  const pick = (keys) => (Array.isArray(keys) ? keys : [keys]);
  return {
    data,
    listeners,
    /** 写入次数 */
    sets: 0,
    async get(keys) {
      if (keys === null) return { ...data };
      return Object.fromEntries(pick(keys).filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    async set(items) {
      this.sets++;
      const changes = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: data[key], newValue: structuredClone(value) };
        data[key] = structuredClone(value);
      }
      notify(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const key of pick(keys)) {
        if (!(key in data)) continue;
        changes[key] = { oldValue: data[key] };
        delete data[key];
      }
      if (Object.keys(changes).length) notify(changes);
    },
  };
}

/** 一台设备：自己的 local 区域，和大家共用的 sync 区域。 */
function createDevice(sync, { local = createArea(), seed } = {}) {
  if (seed) local.data.settings = structuredClone(seed);
  const controller = createSettingsSync({
    local,
    sync,
    subscribe(listener) {
      local.listeners.push((changes) => listener(changes, 'local'));
      sync.listeners.push((changes) => listener(changes, 'sync'));
    },
  });
  return { local, controller, settings: () => local.data.settings };
}

const settle = (...devices) => Promise.all(devices.map((device) => device.controller.settled()));
const synced = (sync) => unpackSettings(sync.data);

test('一台电脑上改了设置（含 API 密钥），另一台跟着变，来回不会多推', async () => {
  const sync = createArea();
  const a = createDevice(sync);
  const b = createDevice(sync);
  await settle(a, b);
  assert.equal(sync.sets, 0);
  const next = { targetLanguage: 'ja', ai: { profiles: [{ id: 'p1', model: 'm', apiKey: 'sk-secret' }] } };
  await a.local.set({ settings: next });
  await settle(a, b);
  assert.deepEqual(a.settings(), next);
  assert.deepEqual(b.settings(), next);
  // A 推了一次；B 收到后只写本机，不往回推
  assert.equal(sync.sets, 1);
  // 反过来、而且是大到要分块的设置也一样
  const big = { ...next, style: '要求'.repeat(2000) };
  await b.local.set({ settings: big });
  await settle(a, b);
  assert.deepEqual(a.settings(), big);
  assert.equal(sync.sets, 2);
  // 第三台设备改了 sync 里的内容：两边都跟着变
  await sync.set(packSettings(JSON.stringify({ targetLanguage: 'fr' })));
  await settle(a, b);
  assert.deepEqual(a.settings(), { targetLanguage: 'fr' });
  assert.deepEqual(b.settings(), { targetLanguage: 'fr' });
  assert.equal(sync.sets, 3);
});

test('刚装好的电脑上还没有设置：直接用 sync 里的', async () => {
  const sync = createArea();
  const a = createDevice(sync, { seed: { targetLanguage: 'ja' } });
  await a.controller.settled();
  const b = createDevice(sync);
  await b.controller.settled();
  assert.deepEqual(b.settings(), { targetLanguage: 'ja' });
  assert.equal(sync.sets, 1);
});

test('刚升级：本机有设置而 sync 里没有就推上去；两边都没有时什么都不写', async () => {
  const sync = createArea();
  await createDevice(sync).controller.settled();
  assert.equal(sync.sets, 0);
  const seed = { targetLanguage: 'ja' };
  await createDevice(sync, { seed }).controller.settled();
  assert.deepEqual(synced(sync), seed);
  assert.equal(sync.sets, 1);
});

test('两边各有一份、分不出谁更新时都不动', async () => {
  const sync = createArea();
  const a = createDevice(sync, { seed: { targetLanguage: 'ja' } });
  await a.controller.settled();
  // B 是在没开同步时装好的，设置和 A 不一样
  const b = createDevice(sync, { seed: { targetLanguage: 'ko' } });
  await b.controller.settled();
  assert.deepEqual(a.settings(), { targetLanguage: 'ja' });
  assert.deepEqual(b.settings(), { targetLanguage: 'ko' });
  assert.deepEqual(synced(sync), { targetLanguage: 'ja' });
  assert.equal(sync.sets, 1);
});

test('本机清空设置（恢复默认的第一步）不动 sync，重新写入后才推上去', async () => {
  const sync = createArea();
  const a = createDevice(sync, { seed: { targetLanguage: 'ja' } });
  await a.controller.settled();
  await a.local.remove('settings');
  await a.controller.settled();
  assert.deepEqual(synced(sync), { targetLanguage: 'ja' });
  assert.equal(sync.sets, 1);
  await a.local.set({ settings: { targetLanguage: 'zh-Hans' } });
  await a.controller.settled();
  assert.deepEqual(synced(sync), { targetLanguage: 'zh-Hans' });
  assert.equal(sync.sets, 2);
});

test('sync 里的内容被清空（在别的设备上卸载过）：本机有设置就重新推上去', async () => {
  const sync = createArea();
  const seed = { targetLanguage: 'ja' };
  const a = createDevice(sync, { seed });
  await a.controller.settled();
  assert.equal(sync.sets, 1);
  for (const key of Object.keys(sync.data)) await sync.remove(key);
  await a.controller.settled();
  assert.deepEqual(synced(sync), seed);
  assert.equal(sync.sets, 2);
});

test('推不上去不影响本机使用：记下，下次后台启动再推', async () => {
  const sync = createArea();
  const seed = { targetLanguage: 'ja' };
  const warn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  const set = sync.set.bind(sync);
  sync.set = async () => {
    throw new Error('QUOTA_BYTES quota exceeded');
  };
  try {
    const a = createDevice(sync, { seed });
    await a.controller.settled();
    assert.deepEqual(a.settings(), seed);
    assert.equal(a.local.data.settingsSyncDirty, true);
    assert.equal(warnings.length, 1);
    // 后台重启后补推
    sync.set = set;
    await createDevice(sync, { local: a.local }).controller.settled();
    assert.deepEqual(synced(sync), seed);
    assert.equal('settingsSyncDirty' in a.local.data, false);
  } finally {
    console.warn = warn;
  }
});
