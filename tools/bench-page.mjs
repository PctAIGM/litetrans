/**
 * 整页翻译测速：真实 Chrome + 真实必应在线翻译接口，量一页多段文字要翻多久。
 *
 *   npm run bench          默认 60 段英文（每段 150~300 字符），必应在线引擎
 *   npm run bench -- 120   指定段数
 *
 * 同时抽 5 段单独请求，算出“一段一次”的平均耗时，用来估算提速前的总时长。
 */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, 'extension');
const paragraphs = Math.max(5, Number(process.argv[2]) || 60);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, probe, timeout = 30000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${condition}`);
    await sleep(100);
  }
}

// ---------- 测试页：N 段互不相同的英文 ----------

const WORDS = 'the quick brown fox jumps over lazy dog while reading documentation about browsers extensions and translation engines that run inside service workers with cached sessions'.split(' ');
function sentence(seed) {
  const words = [];
  let state = seed * 7919 + 13;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state;
  };
  while (words.join(' ').length < 150 + (seed % 150)) words.push(WORDS[next() % WORDS.length]);
  return `${words.join(' ')}.`;
}
const article = (count) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">
<title>bench</title><style>body{font:16px/1.6 sans-serif;max-width:720px;margin:40px auto}p{margin:0 0 14px}</style></head><body>
<h1 id="title">Translation benchmark page</h1>${Array.from({ length: count - 1 }, (_, i) => `<p id="p${i}">${sentence(i + 1)}</p>`).join('\n')}
</body></html>`;

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(article(paragraphs));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const userDataDir = await mkdtemp(path.join(tmpdir(), 'litetrans-bench-'));
let context = null;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    viewport: { width: 1280, height: 900 },
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--lang=zh-CN'],
  });
  const cdp = await context.browser().newBrowserCDPSession();
  await cdp.send('Extensions.loadUnpacked', { path: extensionPath });
  await until('Service Worker 启动', async () => Boolean(context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'))), 30000);
  const worker = context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));

  const page = context.pages()[0] ?? (await context.newPage());
  let tabId = 0;
  const send = (type, payload = {}) => worker.evaluate(([id, message]) => chrome.tabs.sendMessage(id, message), [tabId, { type, ...payload }]);
  const state = async () => (await send('debug:state')).data;
  const hasContentScript = async () => {
    try {
      return (await state()).top === true;
    } catch {
      return false;
    }
  };
  // 刚装好扩展时，第一次打开的页面偶尔赶不上内容脚本注册：没注入就再开一次
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto(`${base}/`);
    const tab = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], `${base}/`);
    if (tab?.id !== undefined) tabId = tab.id;
    try {
      await until('内容脚本就位', hasContentScript, 8000);
      break;
    } catch (err) {
      if (attempt === 2) {
        const info = await page.evaluate(() => ({ url: location.href, hosts: document.querySelectorAll('[data-lt]').length }));
        const tabs = await worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => [t.id, t.url]));
        throw new Error(`${err.message}\n    页面：${JSON.stringify(info)}\n    标签页：${JSON.stringify(tabs)}\n    tabId：${tabId}`);
      }
      await sleep(1000);
    }
  }

  // 滚一遍整页，让视口外的段落都进队
  await page.evaluate(async () => {
    for (let y = 0; y < document.documentElement.scrollHeight; y += 600) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    window.scrollTo(0, 0);
  });

  const started = Date.now();
  const response = await send('page:toggle', { engineId: 'bing', mode: 'replace' });
  if (!response?.ok) throw new Error(`page:toggle 失败：${JSON.stringify(response)}`);
  let last = null;
  await until(
    '整页翻译完成',
    async () => {
      last = await state();
      if (!(last.page.active && !last.page.translating && last.page.done === last.page.total)) return false;
      await sleep(500);
      const again = await state();
      return again.page.active && !again.page.translating && again.page.done === last.page.done && again.page.total === last.page.total;
    },
    180000,
  );
  const total = last.page.total;
  const elapsed = Date.now() - started;
  const translated = await page.evaluate(() => [...document.querySelectorAll('p')].filter((p) => /[一-鿿]/.test(p.textContent)).length);
  console.log(`整页翻译：${total} 段（页面上 ${paragraphs} 段，中文化的段落 ${translated}），必应在线引擎，用时 ${(elapsed / 1000).toFixed(1)} 秒，平均每段 ${Math.round(elapsed / total)} ms`);

  // 对照：一段一次的请求要多久（走和整页翻译同一个后台通道）
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const text = sentence(1000 + i);
    const t = Date.now();
    const res = await worker.evaluate(
      (payload) =>
        new Promise((resolve) => {
          const port = chrome.runtime.connect({ name: 'lt-stream' });
          port.onMessage.addListener((msg) => {
            if (msg.type === 'done') {
              port.disconnect();
              resolve({ ok: true });
            } else if (msg.type === 'error') resolve({ ok: false, error: msg.message });
          });
          port.postMessage({ type: 'translate:text', payload });
        }),
      { engine: 'bing', target: 'zh-Hans', text },
    );
    if (!res?.ok) throw new Error(`单段翻译失败：${JSON.stringify(res)}`);
    samples.push(Date.now() - t);
  }
  const perSegment = samples.reduce((a, b) => a + b, 0) / samples.length;
  console.log(`单独请求一段平均 ${Math.round(perSegment)} ms（5 次：${samples.join(' / ')} ms）；按“一段一次”估算这一页要 ${(Math.round((perSegment * total) / 100) / 10).toFixed(1)} 秒`);
} finally {
  if (context) await context.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
