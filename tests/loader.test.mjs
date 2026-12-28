import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../extension/content/loader.js', import.meta.url), 'utf8');
/** 能加载的主模块（Node 认 data: 地址）；换成扩展地址就加载不到，相当于页面关闭时被取消 */
const LOADED = 'data:text/javascript,export const ready = true;';
const CANCELLED = 'chrome-extension://abc/content/main.js';

/** 模拟一次内容脚本环境跑 loader.js：它不是 ES 模块，这里当作函数体执行，chrome / window / globalThis 都换成假的。 */
function inject({ url = CANCELLED, closed = false, global = {} } = {}) {
  const warnings = [];
  const listeners = new Map();
  // 函数体不返回最后一个表达式的值，补一句：executeScript 拿到的就是这个 Promise
  const script = new Function('chrome', 'console', 'window', 'globalThis', `${source}\nreturn globalThis.__ltContentReady;`);
  const ready = script(
    { runtime: { getURL: () => url } },
    { warn: (...args) => warnings.push(args) },
    {
      get closed() {
        return closed;
      },
      addEventListener: (type, handler) => listeners.set(type, handler),
    },
    global,
  );
  return { ready, warnings, global, dispatch: (type, persisted) => listeners.get(type)?.({ persisted }) };
}

test('内容脚本加载器：主模块加载成功后共用同一个 Promise，再次注入不重复加载', async () => {
  const global = {};
  const first = inject({ url: LOADED, global });
  assert.equal(await first.ready, true);
  assert.equal(global.__ltContentReady, first.ready);
  assert.equal(first.warnings.length, 0);
  const again = inject({ url: 'chrome-extension://abc/never.js', global });
  assert.equal(again.ready, first.ready, '补载时应当拿到已有的 Promise');
});

test('内容脚本加载器：加载失败时提示并放开标记，下次注入重新加载', async () => {
  const global = {};
  const failed = inject({ global });
  assert.equal(await failed.ready, false);
  assert.equal(global.__ltContentReady, undefined, '失败后要放开标记');
  assert.equal(failed.warnings.length, 1, '加载失败应当提示');
  assert.equal(failed.warnings[0][0], '[轻译] 内容脚本加载失败');
  assert.ok(failed.warnings[0][1] instanceof Error, '提示里要带上原因');
  assert.equal(await inject({ url: LOADED, global }).ready, true, '放开后重新注入应当能加载');
});

test('内容脚本加载器：弹窗一加载完就自己关掉（Google 登录中转页），被取消的加载不算失败', async () => {
  const global = {};
  const closing = inject({ closed: true, global });
  assert.equal(await closing.ready, false);
  assert.equal(closing.warnings.length, 0, '窗口都关了，不该提示加载失败');
  assert.equal(global.__ltContentReady, undefined, '标记照样放开');
});

test('内容脚本加载器：整页跳走时不提示；进往返缓存的页面还会回来，照样提示', async () => {
  const leaving = inject();
  leaving.dispatch('pagehide', false);
  assert.equal(await leaving.ready, false);
  assert.equal(leaving.warnings.length, 0, '跳走时被取消的加载不该提示');

  const cached = inject();
  cached.dispatch('pagehide', true);
  assert.equal(await cached.ready, false);
  assert.equal(cached.warnings.length, 1, '进往返缓存后加载失败仍要提示');
});
