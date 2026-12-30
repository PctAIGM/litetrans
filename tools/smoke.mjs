/**
 * 真实 Chrome 冒烟测试：加载 extension/ 目录，把四个功能走一遍。
 *
 *   npm run smoke
 *
 * 外部依赖都用本地的假接口代替：OpenAI 兼容接口（AI 模型）、必应翻译接口、各家词典（tests/fixtures 里的样本）。
 * 需要本机装有 Chrome。截图保存在 tools/shots/ 便于肉眼检查界面。
 */
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { packSettings, unpackSettings } from '../extension/background/settings-sync.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionPath = path.join(root, 'extension');
const shotsDir = process.env.LITETRANS_SHOTS || path.join(root, 'tools', 'shots');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} condition @param {() => Promise<boolean>} probe @param {number} [timeout] */
async function until(condition, probe, timeout = 20000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await probe()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${condition}`);
    await sleep(150);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** 设置页左侧菜单的段落（和 pages/options/main.js 里的 SECTIONS 一致） */
const SECTION_IDS = ['general', 'lookup', 'dictionaries', 'page', 'screenshot', 'workbench', 'ai', 'builtin', 'shortcuts'];
const SECTIONS_LABELS = { general: '通用', lookup: '查词', dictionaries: '词典来源', page: '整页翻译', screenshot: '截图翻译', workbench: '翻译面板', ai: 'AI 模型', builtin: 'Chrome 内置翻译', shortcuts: '快捷键' };

// ---------- 测试页 ----------

const ARTICLE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>LiteTrans smoke article</title>
<link rel="icon" href="data:,">
<style>body { font: 16px/1.6 sans-serif; max-width: 720px; margin: 40px auto; } .box { height: 3000px; } #ocr { font-size: 30px; line-height: 1.4; margin: 0 0 12px; }</style>
</head>
<body>
<p id="ocr">Screenshot sample text for local OCR.</p>
<h1 id="title">Translation smoke test</h1>
<p id="word">hello</p>
<p id="p1">Hello <a id="link" href="/target">wonderful world</a>, this is the first paragraph.</p>
<p id="p2">Keep this code <code>const x = 1</code> inline and <span translate="no" id="no">Brand Name</span> untouched.</p>
<p id="p3">The third paragraph mentions <b id="bold">bold text</b> for placeholder checks.</p>
<div class="box"></div>
<p id="p4">Far below the fold, translated lazily.</p>
<script>
  const link = document.getElementById('link');
  link.dataset.mark = 'original';
  link.addEventListener('click', (event) => { event.preventDefault(); window.__clicked = (window.__clicked || 0) + 1; });
</script>
</body>
</html>`;

const ZH_ARTICLE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><link rel="icon" href="data:,"><title>中文页面</title>
<style>body { font: 16px/1.6 sans-serif; max-width: 720px; margin: 40px auto; }</style></head>
<body>
<h1 id="t">整页翻译测试</h1>
<p id="z1">这是一段中文段落，用来验证翻译方向。</p>
<p id="z2">另一段中文，带一个<a id="zl" href="/x">链接</a>。</p>
</body>
</html>`;

// ---------- 假接口 ----------

/** 模拟 OpenAI 兼容接口的回复：译文加“译：”前缀，批量翻译保持占位符，识别固定文本。 */
function replyFor(body) {
  const messages = body?.messages || [];
  const system = messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
  const user = messages.find((m) => m.role === 'user');
  const parts = Array.isArray(user?.content) ? user.content : null;
  const userText = parts ? parts.filter((p) => p.type === 'text').map((p) => p.text).join('') : String(user?.content ?? '');
  if (parts?.some((p) => p.type === 'image_url')) return 'Recognized text from the screenshot.\nSecond paragraph here.';
  if (userText.trim() === '请只回复 OK') return 'OK';
  if (body.model === 'tencent/Hunyuan-MT-7B') {
    assert(!system && messages.length === 1, '混元翻译应使用单条用户消息');
    const source = userText.slice(userText.indexOf('\n\n') + 2);
    if (!source.startsWith('{')) return '译：' + source;
    if (mergeAllRows) return '这些段落被合并了';
    const output = {};
    for (const [id, text] of Object.entries(JSON.parse(source))) {
      if (damagePage && /^Review paragraph [12] with ⟦/.test(text)) output[id] = '缺失标记';
      else output[id] = '译：' + text.replace(/(⟦1⟧|<b1>)formatting/g, '$1译：formatting');
    }
    return JSON.stringify(output, null, collapsePage ? 0 : 2);
  }
  if (/JSONL/.test(system)) return JSON.parse(userText).segments.map(({ id, text }) => JSON.stringify([id, `译：${text}`])).join('\n');
  return `译：${userText}`;
}

const MODELS = ['mock-model', 'mock-vision'];

/** @type {Array<{ path: string, body: any }>} */
const aiRequests = [];
/** @type {Array<{ text: string, to: string, from: string }>} */
const bingCalls = [];
let rateLimitPage = false;
let damagePage = false;
let collapsePage = false;
let mergeAllRows = false;
let slowPageResponse;
let slowPanelResponse;
/** 必应翻译页面的样本（取调用参数用） */
let bingTranslatorPage = '';
/** 收到过的有道请求（用来验证查词缓存：查过的词不再请求） */
const youdaoRequests = [];

/**
 * 模拟必应翻译接口：按目标语言加不同前缀，便于看出方向。
 * 整页翻译会把多段文字用空行拼成一次请求，真实接口按空行对齐返回，这里也逐段加前缀。
 */
const bingMock = (text, to) => text.split('\n\n').map((part) => (to === 'en' ? `[→EN] ${part}` : `[译] ${part}`)).join('\n\n');

async function readFixture(name) {
  try {
    return await readFile(path.join(root, 'tests/fixtures', name), 'utf8');
  } catch {
    return '';
  }
}

async function startServer() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || '{}');
      aiRequests.push(body);
      if (rateLimitPage) {
        res.writeHead(429);
        res.end('busy');
        return;
      }
      assert(body.stream === true, 'AI 请求应当是流式的');
      const text = replyFor(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      // 切成小块，验证流式拼接
      for (const piece of text.match(/[\s\S]{1,24}/g) || []) {
        res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
        await sleep(15);
      }
      res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (url.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: MODELS.map((id) => ({ id, object: 'model' })) }));
      return;
    }
    if (url.pathname === '/article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ARTICLE);
      return;
    }
    if (url.pathname === '/cookie-echo') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ cookie: req.headers.cookie || '' }));
      return;
    }
    if (url.pathname === '/zh-article') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ZH_ARTICLE);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {any} */ (server.address());
  return { server, base: `http://127.0.0.1:${port}` };
}

// ---------- 主流程 ----------

const { server, base } = await startServer();
const userDataDir = await mkdtemp(path.join(tmpdir(), 'litetrans-smoke-'));
await mkdir(shotsDir, { recursive: true });

/** @type {string[]} 页面里的报错（console.error / 未捕获异常） */
const problems = [];
const watch = (page) => {
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`[console] ${page.url()} :: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`[pageerror] ${page.url()} :: ${err.message}`));
};

let context = null;
let failed = false;
let stepName = '';

async function step(name, fn) {
  stepName = name;
  process.stdout.write(`• ${name} … `);
  const started = Date.now();
  try {
    await fn();
    process.stdout.write(`通过（${Date.now() - started} ms）\n`);
  } catch (err) {
    process.stdout.write(`失败\n    ${(err && err.message) || err}\n`);
    throw err;
  }
}

try {
  // 品牌版 Chrome 137+ 忽略 --load-extension（Playwright 默认还带 --disable-extensions），
  // 所以改用 CDP 的 Extensions.loadUnpacked，它需要 --enable-unsafe-extension-debugging。
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    viewport: { width: 1280, height: 800 },
    args: ['--enable-unsafe-extension-debugging', '--no-first-run', '--lang=zh-CN'],
  });
  context.on('page', watch);
  for (const page of context.pages()) watch(page);
  const cdp = await context.browser().newBrowserCDPSession();
  // 模拟扩展加载前已经打开的普通网页。
  const oldPage = await context.newPage();
  await oldPage.goto(base + '/article?before-install');
  await cdp.send('Extensions.loadUnpacked', { path: extensionPath });

  // 外部接口全部用假应答：词典用 tests/fixtures 里的样本，必应翻译按目标语言加前缀
  const fixtures = {
    'https://dict.youdao.com/**': ['youdao-hello.json', 'application/json'],
    'https://cn.bing.com/**': ['bing-hello.html', 'text/html'],
    'https://www.ldoceonline.com/**': ['longman-hello.html', 'text/html'],
    'https://www.iciba.com/**': ['iciba-hello.html', 'text/html'],
    'https://dict.cn/**': ['dictcn-hello.html', 'text/html'],
  };
  for (const [pattern, [file, contentType]] of Object.entries(fixtures)) {
    const body = await readFixture(file);
    if (!body) continue;
    await context.route(pattern, async (route) => {
      const request = route.request();
      if (pattern.includes('youdao')) youdaoRequests.push(request.url());
      // 样本都是 hello 这个词的；查别的词给空结果
      const hit = /hello/i.test(request.url());
      await route.fulfill({ status: 200, contentType, body: hit ? body : contentType.includes('json') ? '{}' : '<html><body></body></html>' });
    });
  }
  bingTranslatorPage = await readFixture('bing-translator.html');
  let routedBing = 0;
  await context.route('https://www.bing.com/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/translator') {
      await route.fulfill({ status: 200, contentType: 'text/html', body: bingTranslatorPage });
      return;
    }
    if (url.pathname !== '/ttranslatev3') {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    routedBing++;
    const form = new URLSearchParams(request.postData() || '');
    const text = form.get('text') || '';
    const to = form.get('to') || '';
    bingCalls.push({ text, to, from: form.get('fromLang') || '' });
    if (text.includes('Slow original paragraph')) await slowPageResponse;
    if (text === 'Hello from the panel') await slowPanelResponse;
    // 往返缓存用例：请求还在路上页面就被存进缓存，后台随后会中止这个请求，补发应答会失败，忽略即可
    const cached = text.includes('Cached page slow paragraph');
    if (cached) await sleep(800);
    await sleep(30);
    const response = {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ translations: [{ text: bingMock(text, to), to }], detectedLanguage: { language: /[一-鿿]/.test(text) ? 'zh-Hans' : 'en', score: 1 } }]),
    };
    if (cached) await route.fulfill(response).catch(() => {});
    else await route.fulfill(response);
  });

  /** @type {import('playwright-core').Worker | null} */
  let worker = null;
  /** @type {import('playwright-core').Page | null} */
  let waker = null;
  let hooked = false;

  /** 取扩展的 Service Worker（可能被 Chrome 回收，必要时用扩展页面把它唤醒）。 */
  async function sw() {
    for (let i = 0; i < 3; i++) {
      const found = context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'));
      if (found) {
        worker = found;
        break;
      }
      if (waker) await waker.evaluate(() => chrome.runtime.sendMessage({ type: 'smoke:ping' }).catch(() => null));
      await sleep(400);
    }
    assert(worker, '扩展的 Service Worker 没有启动');
    if (!hooked) {
      // 后台脚本里的未处理异常记到 storage，最后一起检查
      await worker.evaluate(() => {
        self.addEventListener('unhandledrejection', (event) => {
          chrome.storage.local.set({ 'smoke:sw-problems': [...(self.__problems || []), String(event.reason)] });
          self.__problems = [...(self.__problems || []), String(event.reason)];
        });
      });
      hooked = true;
    }
    return worker;
  }

  let extensionId = '';
  let tabId = 0;
  let windowId = 0;
  let article = null;
  let optionsPage = null;
  let profileId = '';
  let secondaryId = '';

  const storedSettings = () => sw().then((w) => w.evaluate(() => chrome.storage.local.get('settings'))).then((s) => s.settings || {});

  /** 读页面内各部件的状态。 */
  async function snapshot() {
    const res = await sw().then((w) => w.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'debug:state' }), tabId));
    assert(res?.ok, `内容脚本没有回应 debug:state：${JSON.stringify(res)}`);
    return res.data;
  }
  const toTab = (type, payload = {}) => sw().then((w) => w.evaluate(([id, message]) => chrome.tabs.sendMessage(id, message), [tabId, { type, ...payload }]));
  /** 对测试页里的翻译面板做一步操作（改下拉框 / 点按钮），返回操作后的状态快照。 */
  const panelAction = async (payload) => {
    const res = await toTab('debug:state', payload);
    assert(res?.ok, `面板操作失败：${JSON.stringify(payload)} → ${JSON.stringify(res)}`);
    return res.data;
  };
  /** 等整页翻译跑完（队列清空、没有在途请求，并且稳定一小会儿——两批之间的空档不算完）。 */
  const settled = async () => {
    const state = await snapshot();
    if (!(state.page.active && !state.page.translating && state.page.done === state.page.total)) return false;
    await sleep(400);
    const again = await snapshot();
    return again.page.active && !again.page.translating && again.page.done === state.page.done && again.page.total === state.page.done;
  };
  const waitPageDone = (minDone = 1) => until('整页翻译完成', async () => ((await snapshot()).page.done >= minDone && settled()) || false, 30000);
  const waitResult = (page, expected) => until('译文框显示结果', async () => {
    const value = await page.locator('.wb-result').inputValue({ timeout: 5000 });
    return typeof expected === 'string' ? value === expected : expected.test(value);
  }, 30000);
  const domOf = (page, fields) =>
    page.evaluate((names) => Object.fromEntries(names.map((name) => [name, document.getElementById(name)?.textContent ?? null])), fields);
  /** 选中某个元素的文字并模拟松开鼠标。 */
  const select = (page, id) =>
    page.evaluate((nodeId) => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById(nodeId));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, id);
  const settingsOf = (page, section, label) => page.locator(`#${section} .field`).filter({ has: page.locator('label', { hasText: new RegExp(`^${label}$`) }) });

  await step('扩展加载：Service Worker 启动，清单 / 右键菜单 / 快捷键注册（没有默认快捷键）', async () => {
    try {
      await until('Service Worker 启动', async () => Boolean(context.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://'))), 30000);
    } catch (err) {
      // 没启动：把 chrome://extensions 里的报错原样打出来
      const diag = await context.newPage();
      await diag.goto('chrome://extensions/');
      const info = await diag.evaluate(() => new Promise((resolve) => chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }, resolve)));
      await diag.close();
      throw new Error(`${err.message}\n    ${JSON.stringify(info.map((e) => ({ name: e.name, state: e.state, manifestErrors: (e.manifestErrors || []).map((r) => r.message), runtimeErrors: (e.runtimeErrors || []).map((r) => r.message) })), null, 2)}`);
    }
    const w = await sw();
    extensionId = new URL(w.url()).host;
    // 扩展 ID 由 manifest 里的 key 固定：各台电脑上一样，设置才能经 Chrome 同步对上
    const { key } = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8'));
    const pinned = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
      .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
    assert(extensionId === pinned, `扩展 ID 应当由 manifest.key 固定：实际 ${extensionId}，按 key 应为 ${pinned}`);
    const manifest = await w.evaluate(() => chrome.runtime.getManifest());
    assert(manifest.name === '轻译 LiteTrans', `扩展名不对：${manifest.name}`);
    const commands = await w.evaluate(() => chrome.commands.getAll());
    // getAll 里还有内置的 _execute_action
    const ours = commands.filter((c) => !c.name.startsWith('_'));
    assert(ours.length === 4, `快捷键数量不对：${commands.map((c) => c.name).join(', ')}`);
    assert(ours.every((c) => !c.shortcut), `默认不该占用任何快捷键：${JSON.stringify(ours.map((c) => [c.name, c.shortcut]))}`);
    await w.evaluate(() => chrome.contextMenus.update('lt-lookup', {}));
    await w.evaluate(() => chrome.contextMenus.update('lt-translate', {}));
    await w.evaluate(() => chrome.contextMenus.update('lt-image', {}));
  });

  await step('本地 OCR 冷启动：中英文混排识别且没有参数告警；折行的段落接成一段、标题和列表各成一段', async () => {
    // 自动化工具不会把后台 offscreen 文档当作普通标签页，单独加载同一入口捕获 Worker 输出。
    const ocrPage = await context.newPage();
    const warnings = [];
    ocrPage.on('console', message => {
      if (['error', 'warning'].includes(message.type())) warnings.push(message.text());
    });
    try {
      await ocrPage.goto(`chrome-extension://${extensionId}/pages/offscreen/index.html`);
      const result = await ocrPage.evaluate(async () => {
        const { localOcr, releaseOcr } = await import('./ocr.js');
        const draw = (lines) => {
          const canvas = document.createElement('canvas');
          canvas.width = 1300;
          canvas.height = lines.length * 70 + 40;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = 'white';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = 'black';
          ctx.textBaseline = 'top';
          lines.forEach(([text, y, font]) => { ctx.font = font; ctx.fillText(text, 28, y); });
          return canvas.toDataURL();
        };
        try {
          const mixed = await localOcr(draw([
            ['中文图片翻译测试', 20, '46px "Microsoft YaHei", sans-serif'],
            ['English translation 123', 95, '46px "Microsoft YaHei", sans-serif'],
          ]));
          const article = await localOcr(draw([
            ['部署优化实践', 20, 'bold 40px "Microsoft YaHei", sans-serif'],
            ['随着深度学习模型在各类业务场景中的广泛落地，如何把训练好的模型高效地部署到生产环境，', 100, '28px "Microsoft YaHei", sans-serif'],
            ['已经成为工程团队必须面对的问题。', 144, '28px "Microsoft YaHei", sans-serif'],
            ['• 量化：把浮点权重转换成低精度表示，显著减小模型体积。', 210, '28px "Microsoft YaHei", sans-serif'],
          ]));
          return { mixed, article };
        } finally {
          releaseOcr();
        }
      });
      assert(!warnings.length, 'OCR 初始化产生告警：' + warnings.join(' | '));
      assert(result.mixed.includes('中文图片翻译') && result.mixed.includes('English translation 123'), '混排识别异常：' + result.mixed);
      // 版式：标题单独一段，两行折行的正文接成一段（中间没有换行），列表项在最后
      const paras = result.article.split('\n\n');
      assert(paras.length === 3 && paras[0].includes('部署优化实践'), '标题没有单独成段：' + JSON.stringify(result.article));
      assert(!paras[1].includes('\n') && paras[1].includes('随着深度学习模型') && paras[1].includes('已经成为工程团队必须面对的问题'), '折行的段落没有接成一段：' + JSON.stringify(result.article));
      assert(/^[•。.“"*]?\s?量化\s*[:：]\s?把浮点权重/.test(paras[2]), '列表项识别异常：' + JSON.stringify(result.article));
    } finally {
      await ocrPage.close();
    }
  });

  /** 点左侧菜单切到某一段，并等那一段显示出来。 */
  const openSection = async (id) => {
    await optionsPage.locator('#menu a', { hasText: new RegExp(`^${SECTIONS_LABELS[id]}$`) }).click();
    await optionsPage.locator(`#${id}`).waitFor({ state: 'visible' });
  };

  await step('设置页：左侧菜单、点哪项只显示哪一段、默认值（免配置）、读取模型列表、测试连接、词典排序', async () => {
    optionsPage = await context.newPage();
    waker = optionsPage;
    await optionsPage.goto(`chrome-extension://${extensionId}/pages/options/index.html`);
    await optionsPage.getByRole('heading', { name: '轻译 · 设置' }).waitFor();
    const links = optionsPage.locator('#menu a');
    assert((await links.count()) === 9, `左侧菜单应当有 9 项，实际 ${await links.count()}`);
    for (const id of SECTION_IDS) {
      assert((await optionsPage.locator(`#${id}`).count()) === 1, `缺少段落 #${id}`);
    }
    // 菜单在左边，内容在右边
    const menuBox = await optionsPage.locator('#menu').boundingBox();
    const appBox = await optionsPage.locator('#app').boundingBox();
    assert(menuBox && appBox && menuBox.x + menuBox.width <= appBox.x, `菜单应当在内容左边：${JSON.stringify({ menuBox, appBox })}`);
    // 打开时只显示「通用」一段，其余收起来，页面不需要滚动
    const visibleSections = async () => optionsPage.evaluate(() => [...document.querySelectorAll('.section')].filter((el) => !el.hidden).map((el) => el.id));
    assert(JSON.stringify(await visibleSections()) === '["general"]', `初始应当只显示通用一段，实际 ${JSON.stringify(await visibleSections())}`);
    assert((await optionsPage.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 40)), `设置页不该出现整页滚动：${await optionsPage.evaluate(() => document.documentElement.scrollHeight)}`);
    assert(/#general$/.test(optionsPage.url()), `地址栏应当记着当前段落：${optionsPage.url()}`);

    // 点菜单只显示那一段，地址栏跟着变；前进 / 后退也能在段落之间切换
    await openSection('shortcuts');
    assert(JSON.stringify(await visibleSections()) === '["shortcuts"]' && /#shortcuts$/.test(optionsPage.url()), `点「快捷键」后应当只显示快捷键：${JSON.stringify(await visibleSections())} ${optionsPage.url()}`);
    assert((await optionsPage.locator('#menu a.active').allTextContents()).join() === '快捷键', '菜单高亮应当跟着变');
    await openSection('ai');
    await optionsPage.goBack();
    await until('后退回到快捷键', async () => (await optionsPage.evaluate(() => document.querySelector('#app').dataset.section)) === 'shortcuts', 5000);
    await optionsPage.goForward();
    await until('前进回到 AI 模型', async () => (await optionsPage.evaluate(() => document.querySelector('#app').dataset.section)) === 'ai', 5000);
    // 手输地址直接进某一段
    await optionsPage.goto(`chrome-extension://${extensionId}/pages/options/index.html#dictionaries`);
    await optionsPage.locator('#dictionaries').waitFor({ state: 'visible' });
    assert(JSON.stringify(await visibleSections()) === '["dictionaries"]', `带 hash 打开应当只显示那一段：${JSON.stringify(await visibleSections())}`);

    // 默认值：不配置就能用
    assert((await settingsOf(optionsPage, 'lookup', '划词查词').locator('select').inputValue()) === 'off', '划词默认应当关闭');
    assert((await settingsOf(optionsPage, 'lookup', '快速翻译引擎').locator('select').inputValue()) === 'bing', '快速翻译默认引擎应当是在线翻译');
    assert((await settingsOf(optionsPage, 'page', '翻译引擎').locator('select').inputValue()) === 'bing', '整页翻译默认引擎应当是在线翻译');
    assert((await settingsOf(optionsPage, 'workbench', '翻译引擎').locator('select').inputValue()) === 'bing', '翻译面板默认引擎应当是在线翻译');
    assert((await settingsOf(optionsPage, 'screenshot', '识别文字的方式').locator('select').inputValue()) === 'local', '截图识别默认应当是本地');
    assert((await optionsPage.locator('#lookup .faint').filter({ hasText: '默认关闭' }).count()) >= 1, '划词一栏应当说明默认关闭');
    assert((await optionsPage.locator('#workbench .muted').filter({ hasText: '打开独立标签页' }).count()) === 1, '翻译面板一栏应说明独立页面入口');
    assert((await optionsPage.locator('#shortcuts kbd').filter({ hasText: '未设置' }).count()) === 4, '快捷键一栏应当都显示未设置');
    assert((await optionsPage.locator('#dictionaries .dict-row').count()) === 7, '词典来源应当有 7 家');
    assert((await optionsPage.locator('#dictionaries a', { hasText: '登录' }).count()) === 0, '词典不应提供登录入口');
    await optionsPage.screenshot({ path: path.join(shotsDir, 'options.png') });

    // 添加 AI 模型：填接口地址后读取模型列表，自动选上第一个
    await openSection('ai');
    await optionsPage.getByRole('button', { name: '＋ 添加服务商' }).click();
    const card = optionsPage.locator('.profile').first();
    await card.getByPlaceholder('名称').fill('测试模型');
    await card.getByPlaceholder('https://api.example.com/v1').fill(`${base}/v1`);
    await card.getByPlaceholder(/sk-…/).fill('sk-test');
    await card.getByRole('button', { name: '读取模型' }).click();
    await card.locator('.result.ok', { hasText: '已读取 2 个模型' }).waitFor({ timeout: 15000 });
    const modelInput = card.locator(`input[list^="models-"]`);
    assert((await modelInput.inputValue()) === 'mock-model', `读取模型后应当自动选上第一个模型，实际「${await modelInput.inputValue()}」`);
    assert((await card.locator('datalist option').count()) === 2, '模型下拉列表应当有 2 项');
    await card.getByLabel('支持图片输入（可以用 AI 识别截图）').check();
    await card.getByRole('button', { name: '测试连接' }).click();
    await card.locator('.result.ok', { hasText: '连接正常' }).waitFor({ timeout: 15000 });

    const stored = await storedSettings();
    const profile = stored.ai?.profiles?.[0];
    assert(profile, '模型档案没有写入存储');
    assert(profile.name === '测试模型' && profile.model === 'mock-model' && profile.supportsVision === true && profile.baseUrl === `${base}/v1`, `档案内容不对：${JSON.stringify(profile)}`);
    assert(profile.models === undefined, '读到的模型列表不该存进档案');
    profileId = profile.id;
    const search = card.getByRole('searchbox', { name: '搜索或添加模型' });
    await search.fill('vision');
    await card.getByRole('checkbox', { name: 'mock-vision', exact: true }).check();
    await until('同一服务商启用第二个模型', async () => (await storedSettings()).ai.profiles[0].extraModels?.length === 1);
    await search.fill('custom/model');
    await card.getByRole('button', { name: '添加此模型' }).click();
    await until('手动添加模型', async () => (await storedSettings()).ai.profiles[0].extraModels.length === 2);
    await card.getByRole('checkbox', { name: 'custom/model', exact: true }).click();
    await until('取消启用手动模型', async () => (await storedSettings()).ai.profiles[0].extraModels.length === 1);
    await optionsPage.reload();
    await card.getByRole('checkbox', { name: 'mock-vision', exact: true }).waitFor();
    assert(await card.getByRole('checkbox', { name: 'mock-vision', exact: true }).isChecked(), '刷新后应保留已启用模型');
    assert((await storedSettings()).ai.profiles.length === 1, '同服务商只保存一份凭据');
    await optionsPage.screenshot({ path: path.join(shotsDir, 'options-models.png') });

    // 整页翻译和翻译面板改用这个模型；快速翻译保持在线引擎（后面分别验证）
    const engineLabel = `AI · 测试模型（mock-model）`;
    for (const section of ['page', 'workbench']) {
      await openSection(section);
      const select = settingsOf(optionsPage, section, '翻译引擎').locator('select');
      assert((await select.locator('option', { hasText: engineLabel }).count()) === 1, `「${section}」的引擎下拉里没有新加的模型`);
      const extra = select.locator('option', { hasText: 'AI · 测试模型（mock-vision）' });
      assert(await extra.count() === 1, '每个启用的模型应能单独选择');
      secondaryId = await extra.getAttribute('value');
      await select.selectOption({ label: engineLabel });
    }
    await until('引擎设置写入存储', async () => {
      const s = await storedSettings();
      return s.page?.engine === profileId && s.workbench?.engine === profileId && s.quick?.engine === 'bing';
    });
    // 截图识别的下拉里出现了这个模型
    assert((await settingsOf(optionsPage, 'screenshot', '识别文字的方式').locator(`option`, { hasText: '测试模型' }).count()) === 1, '截图识别的下拉里没有支持图片的模型');

    // 词典排序：把必应词典挪到最前面
    await openSection('dictionaries');
    const row = optionsPage.locator('#dictionaries .dict-row', { hasText: '必应词典' });
    await row.getByRole('button', { name: '↑' }).click();
    await until('词典顺序写入存储', async () => (await storedSettings()).dictionary?.sources?.[0] === 'bing');
    assert((await optionsPage.locator('#dictionaries .dict-row').first().textContent()).includes('必应词典'), '列表顺序应当跟着变');
    // 取消勾选金山词霸，再勾回来会排到最后
    const iciba = optionsPage.locator('#dictionaries .dict-row', { hasText: '金山词霸' });
    await iciba.locator('input[type=checkbox]').uncheck();
    await until('词典取消勾选', async () => !(await storedSettings()).dictionary.sources.includes('iciba'));
    await iciba.locator('input[type=checkbox]').check();
    await until('词典重新勾选', async () => (await storedSettings()).dictionary.sources.at(-1) === 'iciba');

    // 为了测试划词，临时打开“选中后显示小按钮”
    await openSection('lookup');
    await settingsOf(optionsPage, 'lookup', '划词查词').locator('select').selectOption({ label: '选中后显示小按钮，点击才查' });
    await until('划词方式写入存储', async () => (await storedSettings()).selection?.trigger === 'icon');
  });

  await step('内容脚本注入：测试页上各部件就位；设置变化后划词按钮可用', async () => {
    article = context.pages()[0] ?? (await context.newPage());
    await article.goto(`${base}/article`);
    const tab = await sw().then((w) => w.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], `${base}/article`));
    assert(tab?.id !== undefined, '找不到测试页标签');
    tabId = tab.id;
    windowId = tab.windowId;
    await until('内容脚本回应 debug:state', async () => {
      try {
        return (await snapshot())?.top === true;
      } catch {
        return false;
      }
    });
    const state = await snapshot();
    assert(state.card.open === false && state.overlayOpen === false && state.workbench?.open === false, `初始状态不对：${JSON.stringify(state)}`);
    assert(state.page.engine === 'bing' || state.page.engine === profileId, `整页引擎应当是设置的值：${state.page.engine}`);
  });

  await step('划词查词：选中单词出现按钮，卡片显示多家词典的释义与音标（折叠对比）', async () => {
    await select(article, 'word');
    await until('划词按钮出现', async () => (await snapshot()).selectionButtonVisible === true, 5000);
    const button = article.locator('[data-lt]:visible');
    assert((await button.count()) === 1, `可见的页面内元素应当只有划词按钮，实际 ${await button.count()}`);
    await button.click();
    await until('词典释义出现', async () => {
      const state = await snapshot();
      return state.card.open && state.card.mode === 'word' && /你好|n\.|int\./.test(state.card.text);
    }, 20000);
    // 所有查到的词典都要渲染出来（第一个展开，其余折叠成一行词典名）
    await until('各词典都渲染', async () => {
      const text = (await snapshot()).card.text;
      return ['必应词典', '有道词典', '柯林斯', '朗文', '海词'].every((label) => text.includes(label));
    }, 20000);
    const text = (await snapshot()).card.text;
    assert(/英.*\/.*\/|美.*\/.*\//.test(text), `卡片里没有音标：${text}`);
    assert(text.includes('朗文') && text.includes('柯林斯'), `卡片内容不全：${text}`);
    // 第二次查同一个词（右键菜单“查词”的路径）走缓存，不再请求
    const before = youdaoRequests.length;
    await article.keyboard.press('Escape');
    await until('Esc 关闭卡片', async () => (await snapshot()).card.open === false, 3000);
    await article.evaluate(() => window.getSelection().removeAllRanges());
    await article.mouse.click(1100, 700);
    const shown = await toTab('popup:show', { text: 'hello' });
    assert(shown?.ok && shown.data?.shown === true, `popup:show 没有显示卡片：${JSON.stringify(shown)}`);
    await until('缓存命中显示结果', async () => /你好|n\.|int\./.test((await snapshot()).card.text), 5000);
    assert(youdaoRequests.length === before, `查过的词不该再请求词典（之前 ${before}，之后 ${youdaoRequests.length}）`);
    await article.screenshot({ path: path.join(shotsDir, 'word-card.png') });
    await article.keyboard.press('Escape');
    await until('Esc 关闭卡片', async () => (await snapshot()).card.open === false, 3000);
  });

  await step('右键可独立查词或快速翻译，查词未命中也不自动翻译', async () => {
    const worker = await sw();
    const menu = (menuItemId, selectionText) => worker.evaluate(({ id, menuItemId, selectionText }) =>
      chrome.contextMenus.onClicked.dispatch({ menuItemId, selectionText }, { id }), { id: tabId, menuItemId, selectionText });
    const before = bingCalls.length;
    const aiBefore = aiRequests.length;
    const pages = context.pages().length;
    await menu('lt-lookup', '“Hello,”');
    await until('带标点的词命中词典', async () => (await snapshot()).card.text.includes('有道词典'), 5000);
    await menu('lt-lookup', 'zzzz unknown');
    await until('短语只查词典', async () => {
      const { card } = await snapshot();
      return card.mode === 'word' && card.text.includes('没有找到');
    }, 10000);
    assert(bingCalls.length === before && aiRequests.length === aiBefore, '查词不应该调用翻译');
    assert(context.pages().length === pages && !(await snapshot()).workbench.open, '查词不应打开面板');
    await menu('lt-translate', 'hello');
    await until('主动要求快速翻译时单词也显示译文', async () => {
      const { card } = await snapshot();
      return card.mode === 'text' && card.text.includes('[译] hello');
    }, 5000);
    await article.keyboard.press('Escape');
  });

  await step('划词翻译：选区是句子时走快速翻译卡片（默认在线引擎，自动判断方向）', async () => {
    const before = bingCalls.length;
    const aiBefore = aiRequests.length;
    await select(article, 'p1');
    await until('划词按钮出现', async () => (await snapshot()).selectionButtonVisible === true, 5000);
    await article.locator('[data-lt]:visible').click();
    await until('快速翻译出现', async () => {
      const state = await snapshot();
      return state.card.open && state.card.mode === 'text' && state.card.text.includes('[译] Hello wonderful world, this is the first paragraph.');
    }, 15000);
    assert(bingCalls.length > before && bingCalls.at(-1).to === 'zh-Hans', `在线翻译请求不对：${JSON.stringify(bingCalls.slice(before))}`);
    assert(aiRequests.length === aiBefore, '默认引擎不该调用 AI');
    assert((await snapshot()).card.text.includes('English → 简体中文'), '卡片应当显示识别到的方向');
    await article.screenshot({ path: path.join(shotsDir, 'sentence-card.png') });
    await article.keyboard.press('Escape');
    await until('Esc 关闭卡片', async () => (await snapshot()).card.open === false, 3000);
  });

  let bodyBefore = '';
  await step('整页翻译（在线引擎）：首屏各段合成一次请求，按叶子逐段翻译，链接 / 代码 / 不可翻译内容保留，事件监听不丢', async () => {
    bodyBefore = await article.evaluate(() => document.body.innerHTML);
    const bingBefore = bingCalls.length;
    const res = await toTab('page:toggle', { engineId: 'bing', mode: 'replace' });
    assert(res?.ok, `page:toggle 失败：${JSON.stringify(res)}`);
    await waitPageDone(12);

    const state = await snapshot();
    assert(state.page.granularity === 'leaf' && state.page.target === 'zh-Hans', `在线引擎应当按叶子翻译、目标中文：${JSON.stringify(state.page)}`);
    // 首屏 12 个叶子单位合并发送（后台每次最多 10 段一个请求、并发 4 路），而不是一段一次
    const merged = bingCalls.slice(bingBefore);
    assert(merged.length <= 2 && merged[0].text.split('\n\n').length >= 10, `首屏 12 段应当合并成尽量少的请求，实际 ${merged.length} 次：${JSON.stringify(merged.map((c) => c.text.split('\n\n').length))}`);
    const dom = await domOf(article, ['title', 'ocr', 'word', 'p1', 'p2', 'p4']);
    const link = await article.evaluate(() => ({ text: document.getElementById('link')?.textContent, mark: document.getElementById('link')?.dataset.mark }));
    assert(dom.title === '[译] Translation smoke test', `标题不对：${dom.title}`);
    assert(dom.ocr === '[译] Screenshot sample text for local OCR.', `首段不对：${dom.ocr}`);
    assert(dom.word === '[译] hello', `单词段落不对：${dom.word}`);
    assert(dom.p1.startsWith('[译] Hello') && dom.p1.trim().endsWith(', this is the first paragraph.'), `p1 不对：${JSON.stringify(dom.p1)}`);
    assert(link.text === '[译] wonderful world', `链接文字不对：${link.text}`);
    assert(link.mark === 'original', '链接应当是原来的元素（不是副本）');
    assert((await article.evaluate(() => document.querySelector('#p2 code')?.textContent)) === 'const x = 1', '行内代码被动了');
    assert((await article.evaluate(() => document.getElementById('no')?.textContent)) === 'Brand Name', 'translate="no" 的内容被动了');
    assert(dom.p2.includes('[译] Keep this code') && dom.p2.includes('[译] inline and') && dom.p2.includes('untouched.'), `p2 不对：${JSON.stringify(dom.p2)}`);
    assert((await article.evaluate(() => document.getElementById('bold')?.textContent)) === '[译] bold text', '加粗里的文字不对');
    assert(dom.p4 === 'Far below the fold, translated lazily.', `视口外的段落不该提前翻译：${dom.p4}`);

    // 链接原来是带点击监听的，翻译后要还能触发
    await article.evaluate(() => document.getElementById('link').click());
    assert((await article.evaluate(() => window.__clicked)) === 1, '翻译后链接的点击监听丢了');
    await article.screenshot({ path: path.join(shotsDir, 'page-replace.png') });
  });

  await step('整页翻译（在线引擎）：滚动到附近才翻译；新增内容自动翻译；切换显示方式不重新请求', async () => {
    await article.evaluate(() => document.getElementById('p4').scrollIntoView());
    await until('视口外的段落被翻译', async () => (await article.evaluate(() => document.getElementById('p4').textContent)).startsWith('[译]'), 15000);
    await until('新增段落被翻译', async () => {
      if (!(await article.evaluate(() => Boolean(document.getElementById('p5'))))) {
        await article.evaluate(() => {
          const p = document.createElement('p');
          p.id = 'p5';
          p.textContent = 'Freshly added paragraph.';
          document.body.appendChild(p);
        });
      }
      return (await article.evaluate(() => document.getElementById('p5')?.textContent || '')).startsWith('[译]');
    }, 15000);
    await waitPageDone();
    const done = (await snapshot()).page.done;
    // 首屏 12 个叶子单位（首段、标题、单词、p1 三段、p2 三段、p3 三段）+ 懒翻译的 p4 + 新增的 p5
    assert(done === 14, `翻译的段数应当是 14，实际 ${done}`);

    const before = bingCalls.length;
    await toTab('page:config', { mode: 'bilingual-below' });
    const below = await article.evaluate(() => ({ p1: document.getElementById('p1').textContent, spans: document.querySelectorAll('[data-lt-trans]').length, last: document.getElementById('p1').lastElementChild?.hasAttribute('data-lt-trans') }));
    assert(below.spans === done, `双语译文元素应当有 ${done} 个，实际 ${below.spans}`);
    assert(below.p1.startsWith('Hello ') && below.p1.includes('[译] wonderful world'), `原文在上模式的内容不对：${below.p1}`);
    await toTab('page:config', { mode: 'bilingual-above' });
    const above = await article.evaluate(() => document.getElementById('p1').textContent);
    assert(above.startsWith('[译] Hello') && above.trim().endsWith(', this is the first paragraph.'), `译文在上模式的内容不对：${above}`);
    await article.evaluate(() => document.getElementById('p1').scrollIntoView());
    await article.screenshot({ path: path.join(shotsDir, 'page-bilingual.png') });

    await toTab('page:config', { mode: 'replace' });
    await until('回到仅译文', async () => (await article.evaluate(() => document.getElementById('p1').textContent)).startsWith('[译]'), 5000);
    assert(bingCalls.length === before, '切换显示方式不该重新请求翻译');
    assert((await snapshot()).indicatorVisible === true, '翻译完成后悬浮球应当显示');
  });

  await step('整页翻译：还原后页面与翻译前完全一致', async () => {
    await article.evaluate(() => document.getElementById('p5').remove());
    await sleep(300);
    const res = await toTab('page:toggle');
    assert(res?.ok && res.data.active === false, `还原失败：${JSON.stringify(res)}`);
    const after = await article.evaluate(() => document.body.innerHTML);
    assert(after === bodyBefore, '还原后的页面与翻译前不一致');
    const state = await snapshot();
    assert(state.translatedNodes === 0 && state.indicatorVisible === false, `还原后还有残留：${JSON.stringify(state)}`);
  });

  await step('整页翻译（AI）：整段带占位符批量翻译，行内元素原样保留', async () => {
    await article.evaluate(() => {
      const extra = document.createElement('div');
      extra.id = 'extra-context';
      extra.innerHTML = '<p hidden>Hidden secret</p>' + Array.from({ length: 12 }, (_, i) => `<p>Additional paragraph ${i}</p>`).join('');
      document.querySelector('#p4').before(extra);
    });
    const before = aiRequests.length;
    const res = await toTab('page:toggle', { engineId: profileId, mode: 'replace' });
    assert(res?.ok, `page:toggle 失败：${JSON.stringify(res)}`);
    await waitPageDone(6);
    const state = await snapshot();
    assert(state.page.granularity === 'block', `AI 引擎应当按块翻译：${state.page.granularity}`);
    assert(aiRequests.length === before + 1, 'AI 短文应一次发送');
    const input = JSON.parse(aiRequests.at(-1).messages[1].content);
    assert(input.segments.length === 19 && !JSON.stringify(input).includes('Hidden secret'), '应合并超过八段的正文并排除隐藏段落');
    assert(input.context.title === 'LiteTrans smoke article' && input.segments.at(-1).text.startsWith('Far below'), '应携带标题并合并屏幕下方的正文');

    const dom = await domOf(article, ['title', 'p1', 'p2', 'p3', 'p4']);
    const link = await article.evaluate(() => ({ text: document.getElementById('link')?.textContent, mark: document.getElementById('link')?.dataset.mark }));
    const unitsInfo = state.units.map((u) => `${u.kind}:${u.source.slice(0, 16)}→${u.applied === null ? '∅' : '✓'}`).join(' | ');
    const lastAi = JSON.stringify(aiRequests.at(-1)?.messages?.at(-1)?.content).slice(0, 300);
    assert(dom.title === '译：Translation smoke test', `标题不对：${dom.title}（scrollY ${await article.evaluate(() => window.scrollY)}；${JSON.stringify(state.page)}；单位：${unitsInfo}；请求：${lastAi}）`);
    assert(dom.p1 === '译：Hello wonderful world, this is the first paragraph.', `p1 不对：${dom.p1}`);
    assert(link.text === 'wonderful world' && link.mark === 'original', `链接不对：${JSON.stringify(link)}`);
    assert((await article.evaluate(() => document.querySelector('#p2 code')?.textContent)) === 'const x = 1', '行内代码被动了');
    assert((await article.evaluate(() => document.getElementById('no')?.textContent)) === 'Brand Name', 'translate="no" 的内容被动了');
    assert(dom.p2 === '译：Keep this code const x = 1 inline and Brand Name untouched.', `p2 不对：${dom.p2}`);
    assert(dom.p4 === '译：Far below the fold, translated lazily.', `AI 应合并短文末段：${dom.p4}`);
    await article.evaluate(() => document.getElementById('link').click());
    assert((await article.evaluate(() => window.__clicked)) === 2, '翻译后链接的点击监听丢了');
    await article.evaluate(() => document.querySelector('#p3').insertAdjacentHTML('afterend', '<p id="added-context">It refers to the previous paragraph.</p>'));
    await until('AI 增量翻译', async () => (await domOf(article, ['added-context']))['added-context']?.startsWith('译：'));
    const added = JSON.parse(aiRequests.at(-1).messages[1].content);
    assert(added.segments.length === 1 && added.context.before.includes('The third paragraph') && added.context.after.includes('Additional paragraph 0'), '新增段落应引用相邻原文');
    await article.evaluate(() => document.querySelector('#added-context').remove());
    await toTab('page:toggle');
    await article.evaluate(() => document.querySelector('#extra-context').remove());
    assert((await article.evaluate(() => document.body.innerHTML)) === bodyBefore, 'AI 翻译还原后页面不一致');
  });

  await step('AI 信息流短帖一次请求，保留分组并统计实际请求', async () => {
    const before = aiRequests.length;
    await article.evaluate(() => {
      document.body.insertAdjacentHTML('afterbegin', '<main id="feed">' +
        Array.from({ length: 12 }, (_, i) => '<article><p>Short post ' + i + '</p></article>').join('') + '</main>');
    });
    await toTab('page:toggle', { engineId: secondaryId, mode: 'replace' });
    await waitPageDone(19);
    assert(aiRequests.slice(before).every(req => req.model === 'mock-vision'), '整页翻译应使用第二个模型');
    const inputs = aiRequests.slice(before).map(req => JSON.parse(req.messages[1].content));
    const feed = inputs.find(input => input.context.groups);
    assert(inputs.length === 2 && new Set(feed?.context.groups).size === 12, '12 条短帖应合批，普通正文单独发送');
    const { aiStats } = (await snapshot()).page;
    assert(aiStats.requests === 2 && aiStats.active === 0 && !aiStats.failed, 'AI 请求计数应与实际一致');
    await toTab('page:toggle');
    await article.evaluate(() => document.querySelector('#feed').remove());
  });

  await step('整页翻译（在线引擎）：中文页面自动改译成英文', async () => {
    article = await context.newPage();
    await article.goto(`${base}/zh-article`);
    const tab = await sw().then((w) => w.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], `${base}/zh-article`));
    assert(tab?.id !== undefined, '找不到中文测试页标签');
    tabId = tab.id;
    await until('内容脚本回应 debug:state', async () => {
      try {
        return (await snapshot())?.top === true;
      } catch {
        return false;
      }
    });
    const before = bingCalls.length;
    const res = await toTab('page:toggle', { engineId: 'bing', mode: 'replace' });
    assert(res?.ok, `page:toggle 失败：${JSON.stringify(res)}`);
    await waitPageDone(3);
    const state = await snapshot();
    assert(state.page.target === 'en', `中文页面应当改译成英文，实际目标 ${state.page.target}`);
    const calls = bingCalls.slice(before);
    assert(calls.length >= 1 && calls.every((c) => c.to === 'en' && c.from === 'auto-detect'), `请求的目标语言不对：${JSON.stringify(calls)}`);
    // 页面上的几段文字合成了一次请求（整页翻译提速的关键）
    assert(calls.length === 1 && calls[0].text.split('\n\n').length >= 3, `几段文字应当合并在一次请求里：${JSON.stringify(calls)}`);
    const dom = await domOf(article, ['t', 'z1', 'z2']);
    assert(dom.t === '[→EN] 整页翻译测试' && dom.z1 === '[→EN] 这是一段中文段落，用来验证翻译方向。', `中文页面译文不对：${JSON.stringify(dom)}`);
    assert((await article.evaluate(() => document.getElementById('zl')?.textContent)) === '[→EN] 链接', '链接文字不对');
    await article.screenshot({ path: path.join(shotsDir, 'page-zh.png') });
    await toTab('page:toggle');
    await article.close();
    // 回到英文测试页
    article = context.pages().find((p) => p.url().startsWith(`${base}/article`)) ?? (await context.newPage());
    if (!(await article.url()).startsWith(`${base}/article`)) await article.goto(`${base}/article`);
    const back = await sw().then((w) => w.evaluate(async (url) => (await chrome.tabs.query({ url }))[0], `${base}/article`));
    assert(back?.id !== undefined, '找不回英文测试页');
    tabId = back.id;
  });

  await step('整页翻译：Chrome 内置引擎不可用时给出明确提示（附“改用必应在线翻译”）而不是报错', async () => {
    await until('内容脚本就位', async () => {
      try {
        return (await snapshot())?.top === true;
      } catch {
        return false;
      }
    });
    const res = await toTab('page:toggle', { engineId: 'builtin' });
    assert(res?.ok, `page:toggle 失败：${JSON.stringify(res)}`);
    await sleep(1500);
    const state = await snapshot();
    if (state.page.active) {
      // 无头环境里居然能翻译：关掉即可
      await toTab('page:toggle');
      return;
    }
    assert(/不支持|语言包|引擎/.test(state.indicatorText), `内置引擎失败时应当有提示，实际：${state.indicatorText}`);
    await article.screenshot({ path: path.join(shotsDir, 'builtin-error.png') });
  });

  await step('内置翻译缺语言包时：提示条上的按钮能点，点「改用必应在线翻译」就换在线引擎翻译', async () => {
    assert(/下载语言包/.test((await snapshot()).indicatorText), '这一步要接着上一步的提示条来测');
    // 提示条在闭合 Shadow DOM 里：用 CDP 找到按钮的位置，再发真实的鼠标点击
    const session = await context.newCDPSession(article);
    try {
      const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
      /** @param {any} node */
      const findButton = (node) => {
        if (node?.nodeName === 'BUTTON' && (node.children || []).some((child) => child.nodeValue === '改用必应在线翻译')) return node;
        for (const key of ['children', 'shadowRoots']) {
          for (const child of node?.[key] || []) {
            const hit = findButton(child);
            if (hit) return hit;
          }
        }
        return null;
      };
      const button = findButton(root);
      assert(button, '没找到提示条上的「改用必应在线翻译」按钮');
      const { model } = await session.send('DOM.getBoxModel', { backendNodeId: button.backendNodeId });
      const c = model.content;
      const bingBefore = bingCalls.length;
      await article.mouse.click((c[0] + c[2]) / 2, (c[1] + c[5]) / 2);
      await waitPageDone(12);
      const state = await snapshot();
      assert(state.page.active && state.page.done >= 12, `点了「改用必应在线翻译」后应当开始翻译：${JSON.stringify(state.page)}`);
      assert(bingCalls.length > bingBefore, '应当改用必应在线翻译发请求');
      await toTab('page:toggle');
      assert((await snapshot()).translatedNodes === 0, '还原后不该有残留译文');
    } finally {
      await session.detach();
    }
  });

  await step('右键翻译图片：读取网页 blob 图片，独立页直接识别翻译，跨域原图复用同一页', async () => {
    await article.bringToFront();
    const { srcUrl, png } = await article.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 820;
      canvas.height = 120;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 820, 120);
      ctx.fillStyle = 'black';
      ctx.font = '42px Arial';
      ctx.fillText('Translation from the original image', 20, 75);
      const image = new Image();
      image.id = 'original-image';
      image.src = URL.createObjectURL(await new Promise(resolve => canvas.toBlob(resolve)));
      image.style.cssText = 'position:fixed;left:0;top:0;width:200px;z-index:2147483647';
      document.body.append(image);
      await image.decode();
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 820, 120);
      ctx.fillStyle = 'black';
      ctx.fillText('Translation from another website', 20, 75);
      return { srcUrl: image.src, png: canvas.toDataURL() };
    });
    await article.locator('#original-image').click({ button: 'right' });
    await article.keyboard.press('Escape');
    // 原生菜单不属于页面 DOM，在 Service Worker 中派发相同的点击事件。
    const worker = await sw();
    const invoke = (url) => worker.evaluate(({ id, url }) => {
      chrome.contextMenus.onClicked.dispatch({ mediaType: 'image', srcUrl: url, frameId: 0, menuItemId: 'lt-image' }, { id });
    }, { id: tabId, url });
    const next = context.waitForEvent('page', { timeout: 10000 });
    await invoke(srcUrl);
    const panel = await next;
    await waitResult(panel, /译：.*original image/i);
    assert(await panel.locator('.wb-shot img').evaluate(img => img.naturalWidth) === 820, '应读取原图尺寸');
    assert(!(await snapshot()).overlayOpen, '图片翻译不应触发框选');
    assert(await panel.locator('button', { hasText: '重新框选' }).isHidden(), '图片无需重新框选');
    await panel.screenshot({ path: path.join(shotsDir, 'image-translation.png') });
    const remote = 'https://image.example.test/original.png';
    await context.route(remote, route => route.fulfill({ contentType: 'image/png', body: Buffer.from(png.split(',')[1], 'base64') }));
    await invoke(remote);
    await waitResult(panel, /译：.*another website/i);
    assert(context.pages().filter(p => p.url().includes('/pages/workbench/')).length === 1, '第二次图片翻译应复用独立页');
    await panel.close();
    await article.evaluate(() => {
      const image = document.getElementById('original-image');
      URL.revokeObjectURL(image.src);
      image.remove();
    });
    await article.bringToFront();
  });

  let fallbackPage = null;
  await step('截图翻译：截图 → 框选 → 面板直接弹在页面里，本地离线识别（offscreen 文档，不调 AI）后翻译；重新框选可取消', async () => {
    const before = aiRequests.length;
    await article.evaluate(() => window.scrollTo(0, 0));
    await article.bringToFront();
    // 从扩展页面发消息，让后台对测试页截图
    const pagesBefore = context.pages().length;
    const response = await optionsPage.evaluate((tab) => chrome.runtime.sendMessage({ type: 'screenshot:start', tab }), { id: tabId, windowId, url: `${base}/article` });
    assert(response?.ok, `screenshot:start 失败：${JSON.stringify(response)}`);
    await until('框选界面出现', async () => (await snapshot()).overlayOpen === true, 10000);
    await article.screenshot({ path: path.join(shotsDir, 'screenshot-overlay.png') });
    await article.mouse.move(160, 34);
    await article.mouse.down();
    await article.mouse.move(1000, 300, { steps: 8 });
    await article.mouse.up();
    // 不开新标签页：面板弹在当前页面里，带着截图
    await until('翻译面板带着截图弹出', async () => {
      const p = (await snapshot()).workbench;
      return Boolean(p?.open && p.hasShot);
    }, 10000);
    assert(context.pages().length === pagesBefore, '截图翻译不该再打开新标签页');
    try {
      await until('本地识别并翻译完成', async () => {
        const p = (await snapshot()).workbench;
        return p.busy === false && p.stopHidden === true && Boolean(p.result) && p.result.startsWith('译：');
      }, 60000);
    } catch (err) {
      const contexts = await sw().then((w) => w.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })));
      throw new Error(`${err.message}\n    面板状态：${JSON.stringify((await snapshot()).workbench)}\n    offscreen：${JSON.stringify(contexts)}\n    页面报错：${problems.join(' | ')}`);
    }
    const panel = (await snapshot()).workbench;
    assert(/Screenshot/i.test(panel.source) && /local/i.test(panel.source) && /OCR/i.test(panel.source), `本地识别的文本不对：${JSON.stringify(panel.source)}`);
    assert(!aiRequests.slice(before).some((r) => Array.isArray(r.messages?.[1]?.content)), '本地识别不该调用 AI 识图');
    // 识别引擎在扩展自己的 offscreen 文档里
    const offscreen = await sw().then((w) => w.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).then((list) => list.map((c) => c.documentUrl))));
    assert(offscreen.some((url) => String(url).endsWith('/pages/offscreen/index.html')), `没有找到 offscreen 文档：${JSON.stringify(offscreen)}`);

    // “重新框选”：面板临时收起、出现框选界面；Esc 取消后面板原样回来
    await article.bringToFront();
    await panelAction({ action: 'reselect' });
    await until('框选界面出现', async () => (await snapshot()).overlayOpen === true, 10000);
    await article.keyboard.press('Escape');
    await until('取消框选', async () => (await snapshot()).overlayOpen === false, 5000);
    const again = (await snapshot()).workbench;
    assert(again.open && again.hasShot && again.source === panel.source, `取消框选后面板应当原样保留：${JSON.stringify(again)}`);
    await article.screenshot({ path: path.join(shotsDir, 'workbench-ocr.png') });
  });

  await step('截图翻译：改成 AI 识别后重新识别（可选，花额度）', async () => {
    const before = aiRequests.length;
    await article.bringToFront();
    await panelAction({ action: 'reocr', select: 'ocr', value: profileId });
    await until('AI 识别并翻译完成', async () => {
      const p = (await snapshot()).workbench;
      return p.busy === false && p.stopHidden === true && p.result === '译：Recognized text from the screenshot.\nSecond paragraph here.';
    }, 20000);
    const panel = (await snapshot()).workbench;
    assert(panel.source === 'Recognized text from the screenshot.\nSecond paragraph here.', `识别文本不对：${JSON.stringify(panel.source)}`);
    const ocrRequest = aiRequests.slice(before).find((r) => Array.isArray(r.messages?.[1]?.content) && r.messages[1].content.some((p) => p.type === 'image_url'));
    assert(ocrRequest, '没有带图片的识别请求');
    const stored = await storedSettings();
    assert(stored.ocr?.engine === 'ai' && stored.ocr.profileId === profileId, `识别方式应当存下来：${JSON.stringify(stored.ocr)}`);
    await panelAction({ select: 'ocr', value: 'local' });
    await until('识别方式保存为本地', async () => (await storedSettings()).ocr?.engine === 'local', 3000);
  });

  await step('翻译面板：页面里弹出、AI 流式翻译后不再有停止按钮、换引擎自动重译并标明来源、中英两个方向自动判断、Esc / 快捷键开关', async () => {
    await article.bringToFront();
    await panelAction({ action: 'remove-shot' });
    // 截图那一步留下的面板还开着：先关掉，从干净状态开始
    if ((await snapshot()).workbench.open) await toTab('workbench:toggle');
    await until('面板关闭', async () => (await snapshot()).workbench.open === false, 3000);
    // 快捷键（命令）走的就是这条消息：开
    const opened = await toTab('workbench:toggle');
    assert(opened?.ok && opened.data?.open === true, `workbench:toggle 没有打开面板：${JSON.stringify(opened)}`);
    let panel = (await snapshot()).workbench;
    assert(panel.open && panel.focused, `面板打开后焦点应当在原文框里：${JSON.stringify(panel)}`);
    // 上一步识别出的文字还留着（重新打开不丢内容）；全选后输入新的原文
    assert(panel.source === 'Recognized text from the screenshot.\nSecond paragraph here.', `重新打开应当保留上次的内容：${JSON.stringify(panel)}`);

    await article.keyboard.press('Control+A');
    await article.keyboard.type('Hello from the panel');
    await article.keyboard.press('Control+Enter');
    await until('AI 译文出现', async () => {
      const p = (await snapshot()).workbench;
      return p.busy === false && p.stopHidden === true && p.result === '译：Hello from the panel';
    }, 15000);
    panel = (await snapshot()).workbench;
    assert(panel.translateLabel === '重新翻译', `翻译过一次后按钮应当变成“重新翻译”，实际「${panel.translateLabel}」`);
    // AI 引擎自己不报告原文语种，没有 Chrome 语种识别（这里是无头环境）时只写目标语言
    assert(panel.lang === '→ 简体中文', `方向提示不对：${panel.lang}`);

    const model = 'AI · 测试模型（mock-model）';
    assert(panel.origin === model && panel.status === '已完成 · ' + model, 'AI 译文应显示实际档案和模型名');
    // 扣住必应响应，在它返回前切回 AI，不点击重新翻译。
    let release;
    slowPanelResponse = new Promise(resolve => { release = resolve; });
    const bingBefore = bingCalls.length;
    const aiBefore = aiRequests.length;
    try {
      panel = (await panelAction({ select: 'engine', value: 'bing' })).workbench;
      assert(panel.busy && !panel.result && panel.status === '翻译中 · 必应在线翻译', '切换后应清空旧译文并显示必应进度');
      await until('必应已收到重译请求', async () => bingCalls.length > bingBefore, 5000);
      panel = (await panelAction({ select: 'engine', value: profileId })).workbench;
      assert(panel.busy && panel.status === '翻译中 · ' + model && panel.origin === model, 'AI 进度应含模型名');
      await until('切换到 AI 后自动重译完成', async () => {
        const p = (await snapshot()).workbench;
        return !p.busy && p.result === '译：Hello from the panel' && p.status === '已完成 · ' + model;
      }, 5000);
    } finally {
      release();
      slowPanelResponse = undefined;
    }
    await sleep(200);
    panel = (await snapshot()).workbench;
    assert(panel.origin === model && panel.resultShown === '译：Hello from the panel' && panel.stopHidden, '迟到的必应结果不能覆盖 AI');
    assert(aiRequests.length === aiBefore + 1, '选择一次 AI 只能调用一次模型');
    await article.screenshot({ path: path.join(shotsDir, 'workbench-ai.png') });
    await panelAction({ select: 'engine', value: secondaryId });
    await until('同一服务商切换模型自动重译', async () => {
      const current = (await snapshot()).workbench;
      return !current.busy && current.origin === 'AI · 测试模型（mock-vision）' && current.result === '译：Hello from the panel';
    });
    assert(aiRequests.length === aiBefore + 2 && aiRequests.at(-1).model === 'mock-vision', '切换后只应调用一次第二个模型');
    assert((await storedSettings()).page.engine === profileId, '面板切换不应影响整页翻译');
    await panelAction({ select: 'engine', value: 'bing' });
    await until('切回必应自动重译', async () => {
      const p = (await snapshot()).workbench;
      return !p.busy && p.result === '[译] Hello from the panel' && p.origin === '必应在线翻译' && p.lang.includes('English → 简体中文');
    }, 5000);
    // 改了原文就变回“翻译”
    await article.keyboard.press('Control+A');
    await article.keyboard.type('你好，世界');
    panel = (await snapshot()).workbench;
    assert(panel.translateLabel === '翻译', `改了原文后按钮应当变回“翻译”，实际「${panel.translateLabel}」`);
    await article.keyboard.press('Control+Enter');
    await until('中文译成英文', async () => {
      const p = (await snapshot()).workbench;
      return p.busy === false && p.stopHidden === true && p.result === '[→EN] 你好，世界';
    }, 15000);
    panel = (await snapshot()).workbench;
    assert(panel.lang.includes('简体中文 → English'), `方向提示不对：${panel.lang}`);
    assert((await storedSettings()).workbench?.engine === 'bing', '翻译面板的引擎选择应当存下来');
    await article.screenshot({ path: path.join(shotsDir, 'workbench.png') });

    // Esc 关闭（焦点在页面别处时也行）；快捷键（消息）再打开时保留上次的内容
    await article.mouse.click(1180, 720);
    assert((await snapshot()).workbench.focused === false, '点页面别处后焦点应当离开面板');
    await article.keyboard.press('Escape');
    await until('Esc 关闭面板', async () => (await snapshot()).workbench.open === false, 3000);
    const reopened = await toTab('workbench:toggle');
    assert(reopened?.ok && reopened.data?.open === true, `workbench:toggle 没有重新打开面板：${JSON.stringify(reopened)}`);
    panel = (await snapshot()).workbench;
    assert(panel.source === '你好，世界' && panel.result === '[→EN] 你好，世界', `重新打开应当保留上次的内容：${JSON.stringify(panel)}`);

    // 划词卡片 / 右键菜单的路径：带着文字打开，直接翻译
    const cardPagePromise = context.waitForEvent('page');
    const viaOpen = await optionsPage.evaluate((id) => chrome.runtime.sendMessage({ type: 'workbench:open', text: 'Hello from the card', sourceTabId: id }), tabId);
    assert(viaOpen?.ok && viaOpen.data?.where === 'tab', '卡片应打开独立标签页');
    const cardPage = await cardPagePromise;
    await waitResult(cardPage, '[译] Hello from the card');
    await cardPage.close();
    await article.bringToFront();
    await toTab('workbench:toggle');
    await until('面板关闭', async () => (await snapshot()).workbench.open === false, 3000);
  });

  await step('长文阅读：译文全选、浮窗缩放记忆、新标签页保留结果与同步滚动', async () => {
    await article.bringToFront();
    await article.evaluate(() => window.getSelection().removeAllRanges());
    await toTab('workbench:toggle');
    const host = article.locator('[data-lt]:visible').filter({ visible: true });
    const box = async () => (await host.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()).sort((a,b) => b.width-a.width)))[0];
    const original = await box();
    await article.mouse.move(original.right - 6, original.bottom - 6);
    await article.mouse.down();
    await article.mouse.move(original.right + 84, original.bottom + 64, { steps: 8 });
    await article.mouse.up();
    const resized = await box();
    assert(resized.width === original.width + 90 && resized.height === original.height + 70, '拖动未生效 ' + JSON.stringify(resized));
    await toTab('workbench:toggle');
    await toTab('workbench:toggle');
    assert((await box()).width === resized.width && (await box()).height === resized.height, '重新打开后应保留大小');
    const source = Array.from({length: 60}, (_, i) => 'Line ' + i).join('\n');
    await article.keyboard.press('Control+A');
    await article.keyboard.insertText(source);
    await article.keyboard.press('Control+Enter');
    await until('长文翻译成功', async () => (await snapshot()).workbench.result === '[译] ' + source, 6000);
    await article.mouse.click(resized.right - 100, resized.top + 170);
    await article.keyboard.press('Control+A');
    const state = (await snapshot()).workbench;
    assert(state.selectedResult === state.result.length, 'Ctrl+A 应只选中全部译文');
    const calls = bingCalls.length + aiRequests.length;
    await article.screenshot({ path: path.join(shotsDir, 'resized.png') });
    const next = context.waitForEvent('page', { timeout: 5000 });
    await article.mouse.click(resized.right - 104, resized.top + 19);
    const view = await next;
    await waitResult(view, state.result);
    const input = view.locator('.wb-source');
    const output = view.locator('.wb-result');
    assert((await input.inputValue()) === source && (await view.locator('.wb-origin').textContent()) === state.origin, '新页需保留原文和引擎');
    assert(!(await snapshot()).workbench.open, '切换后原浮窗应关闭');
    await output.press('Control+A');
    assert(await output.evaluate(el => el.selectionEnd - el.selectionStart === el.value.length), '独立页译文应能全选');
    await input.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
    await until('两栏同步滚动', () => output.evaluate(el => Math.abs(el.scrollTop / (el.scrollHeight-el.clientHeight) - .5) < .02), 3000);
    await view.locator('.wb-sync input').uncheck();
    await input.evaluate(el => { el.scrollTop = 0; });
    await sleep(100);
    assert(await output.evaluate(el => el.scrollTop > 0), '关闭同步后可独立滚动');
    assert(bingCalls.length + aiRequests.length === calls, '切页不能重新请求翻译');
    await view.close();
    await article.bringToFront();
  });

  await step('弹窗：输入框 + 翻译面板 / 设置入口；单词查多家词典（折叠对比），句子用在线引擎给译文；面板在独立页打开', async () => {
    const popup = await context.newPage();
    // 生词本「清空」会弹确认框
    popup.on('dialog', (dialog) => void dialog.accept());
    await popup.goto(`chrome-extension://${extensionId}/pages/popup/index.html`);
    const query = popup.locator('#query');
    await query.waitFor();
    // 打开时只有输入框和两个入口按钮；输入框为空，下面是生词本：前面几步在网页里查过 3 次 hello
    assert((await query.inputValue()) === '', '弹窗初始输入框应当为空');
    assert((await popup.locator('#clear').isHidden()), '空输入框旁边不该有清空按钮');
    assert((await popup.locator('.search button:visible').count()) === 2, `输入框旁可见的按钮应当只有翻译面板和设置两个，实际 ${await popup.locator('.search button:visible').count()}`);
    assert((await popup.locator('#open-settings').isVisible()), '弹窗应当有设置入口');
    assert((await popup.locator('#open-settings').getAttribute('title')) === '设置', '设置入口应当有提示文字');
    assert((await popup.locator('#open-workbench').isVisible()), '弹窗应当有翻译面板入口');
    assert(/翻译面板/.test((await popup.locator('#open-workbench').getAttribute('title')) || ''), '翻译面板入口应当有提示文字');
    const vocabRow = popup.locator('.vocab-row');
    const vocabOf = () => sw().then((w) => w.evaluate(() => chrome.storage.local.get('vocab'))).then((s) => s.vocab);
    await vocabRow.first().waitFor({ timeout: 5000 });
    const vocabText = await popup.locator('.vocab').textContent();
    assert(/生词本 · 1 个单词/.test(vocabText) && /hello/.test(vocabText), `生词本应当只有网页里查过的 hello：${vocabText}`);
    // 查过 3 次（划词按钮、右键路径、带标点的右键查词）；没查到的「zzzz unknown」和快速翻译不记
    assert((await vocabRow.count()) === 1 && (await vocabRow.first().locator('.vocab-term').textContent()) === 'hello', '生词本第一行应当是 hello');
    assert((await vocabRow.first().locator('.vocab-count').textContent()) === '3 次', `hello 应当查过 3 次：${await popup.locator('.vocab').textContent()}`);
    assert(/你好/.test((await vocabRow.first().locator('.vocab-gloss').textContent()) || ''), '生词本应当带释义预览');

    // 停止输入后自动查询；查完一次，生词本里的次数加一
    await query.pressSequentially('hello', { delay: 40 });
    await popup.locator('.lt-word', { hasText: 'hello' }).waitFor({ timeout: 20000 });
    await until('各词典都渲染', async () => {
      const text = (await popup.locator('#result').textContent()) || '';
      return ['有道词典', '必应词典', '柯林斯', '朗文', '海词', '金山词霸'].every((label) => text.includes(label));
    }, 20000);
    const phonetics = await popup.locator('.lt-phon').allTextContents();
    assert(phonetics.length === 2 && phonetics.every((p) => /英|美/.test(p) && /\/.*\//.test(p)), `音标不对：${JSON.stringify(phonetics)}`);
    assert((await popup.locator('.lt-spk[title="朗读例句"]').count()) > 0, '例句旁应当有朗读按钮');
    // 第一个词典展开，其余折叠
    assert((await popup.locator('#result details.lt-src').count()) >= 1, '后面的词典应当折叠起来');
    assert((await popup.locator('#result section.lt-src').count()) === 1, '应当只有第一个词典展开');
    assert((await vocabRow.count()) === 0, '显示查词结果时不该同时显示生词本');
    await popup.screenshot({ path: path.join(shotsDir, 'popup-word.png') });

    // Esc 清空输入框：回到生词本，hello 变成 4 次
    await query.press('Escape');
    assert((await query.inputValue()) === '', 'Esc 应当清空输入框');
    await popup.locator('.vocab-row .vocab-count', { hasText: '4 次' }).waitFor({ timeout: 5000 });
    await popup.screenshot({ path: path.join(shotsDir, 'popup-vocab.png') });

    // 点生词本里的单词：填进输入框再查一次（5 次）
    await vocabRow.first().locator('.vocab-word').click();
    assert((await query.inputValue()) === 'hello', '点生词本里的单词应当填进输入框');
    await popup.locator('.lt-word', { hasText: 'hello' }).waitFor({ timeout: 20000 });
    await query.press('Escape');
    await popup.locator('.vocab-row .vocab-count', { hasText: '5 次' }).waitFor({ timeout: 5000 });

    // 单个移除
    await vocabRow.first().locator('.vocab-remove').click();
    await popup.locator('.vocab-empty').waitFor({ timeout: 5000 });
    let stored = await vocabOf();
    assert(stored && Object.keys(stored).length === 0, `移除后存储里的生词本应当为空：${JSON.stringify(stored)}`);
    // 再查一次又回到生词本（查词缓存命中，不重复请求）
    await query.fill('hello');
    await popup.locator('.lt-word', { hasText: 'hello' }).waitFor({ timeout: 5000 });
    await query.press('Escape');
    await popup.locator('.vocab-row .vocab-count', { hasText: '1 次' }).waitFor({ timeout: 5000 });
    // 清空（确认框自动接受）
    await popup.locator('.vocab-clear').click();
    await popup.locator('.vocab-empty').waitFor({ timeout: 5000 });
    stored = await vocabOf();
    assert(stored && Object.keys(stored).length === 0, `清空后存储里的生词本应当为空：${JSON.stringify(stored)}`);

    // 句子：回车立即查询，走在线引擎，方向自动判断（句子不进生词本）
    await query.fill('Hello wonderful world');
    await query.press('Enter');
    await popup.locator('.translation', { hasText: '[译] Hello wonderful world' }).waitFor({ timeout: 15000 });
    assert((await popup.locator('.source-head').textContent()).includes('English → 简体中文'), `方向提示不对：${await popup.locator('.source-head').textContent()}`);
    await popup.screenshot({ path: path.join(shotsDir, 'popup-sentence.png') });

    // 中文：自动改译成英文
    await query.fill('今天天气很好');
    await query.press('Enter');
    await popup.locator('.translation', { hasText: '[→EN] 今天天气很好' }).waitFor({ timeout: 15000 });

    // Esc 清空，回到只有输入框和空的生词本
    await query.press('Escape');
    assert((await query.inputValue()) === '', 'Esc 应当清空输入框');
    assert((await popup.locator('#result .translation').count()) === 0 && (await popup.locator('.vocab-empty').isVisible()), '清空后不该再有结果，生词本仍为空');

    // 齿轮打开设置页（设置页已经开着：应当切到那个标签页，而不是再开一个）
    const pagesBefore = context.pages().length;
    await popup.locator('#open-settings').click();
    await until(
      '设置页被激活',
      async () => {
        const url = await sw().then((w) => w.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url || ''));
        return url.includes('/pages/options/');
      },
      10000,
    );
    assert(context.pages().length === pagesBefore, '设置页已经开着时不该再开一个');
    await popup.bringToFront();

    // 快速翻译改成 AI 模型
    await settingsOf(optionsPage, 'lookup', '快速翻译引擎').locator('select').selectOption({ label: 'AI · 测试模型（mock-model）' });
    await until('快速翻译引擎写入存储', async () => (await storedSettings()).quick?.engine === profileId);
    await query.fill('Hello wonderful world');
    await query.press('Enter');
    await popup.locator('.translation', { hasText: '译：Hello wonderful world' }).waitFor({ timeout: 15000 });

    // 「翻译面板」按钮：打开独立标签页版，
    // 输入框里的文字带过去并直接翻译
    await query.fill('Hello from the fallback');
    const fallbackPromise = context.waitForEvent('page', { timeout: 15000 }).catch(() => null);
    await popup.locator('#open-workbench').click();
    fallbackPage = await fallbackPromise;
    assert(fallbackPage, '没有打开翻译面板的标签页');
    await fallbackPage.waitForLoadState();
    assert(fallbackPage.url().includes('/pages/workbench/'), `打开的不是翻译面板：${fallbackPage.url()}`);
    // 标签页版是 open Shadow DOM，可以直接操作
    const source = fallbackPage.locator('.wb-source');
    await until('带上了弹窗里的文字', async () => (await source.inputValue()) === 'Hello from the fallback', 10000);
    await until('自动翻译完成', async () => (await fallbackPage.locator('.wb-result').inputValue()) === '[译] Hello from the fallback', 15000);
    assert(await fallbackPage.locator('.wb button', { hasText: '停止' }).isHidden(), '翻译结束后不该再显示停止按钮');
    assert((await fallbackPage.locator('.wb button', { hasText: '重新翻译' }).count()) === 1, '翻译过一次后应当有“重新翻译”按钮');
    assert((await fallbackPage.locator('.wb button[aria-label="关闭"]').count()) === 0, '标签页版不该有关闭按钮');
    await fallbackPage.screenshot({ path: path.join(shotsDir, 'workbench-tab.png') });
    const engine = fallbackPage.getByLabel('翻译引擎');
    await engine.selectOption(profileId);
    await waitResult(fallbackPage, '译：Hello from the fallback');
    await fallbackPage.locator('.wb-status', { hasText: '已完成 · AI · 测试模型（mock-model）' }).waitFor({ timeout: 5000 });
    assert(await fallbackPage.locator('.wb-origin').textContent() === 'AI · 测试模型（mock-model）', '独立页应显示实际模型');
    await engine.selectOption('bing');
    await waitResult(fallbackPage, '[译] Hello from the fallback');
    await fallbackPage.close();
    await popup.close();
  });

  await step('扩展图标先查词，面板按钮打开独立页，快捷键只开关原网页浮窗', async () => {
    const worker = await sw();
    const openLookup = async () => {
      await until('前一个工具栏弹窗已关闭', () => optionsPage.evaluate(() =>
        chrome.extension.getViews({ type: 'popup' }).length === 0), 3000);
      await article.bringToFront();
      await until('Chrome 打开工具栏弹窗', () => worker.evaluate(() =>
        chrome.action.openPopup().then(() => true, () => false)), 3000);
      await until('工具栏查词框出现', () => optionsPage.evaluate(() =>
        Boolean(chrome.extension.getViews({ type: 'popup' })[0]?.document.querySelector('#query'))), 5000);
    };
    const clickPanel = () => optionsPage.evaluate(() =>
      chrome.extension.getViews({ type: 'popup' })[0].document.querySelector('#open-workbench').click());
    const command = (name, id) => worker.evaluate(async ([name, id]) => {
      chrome.commands.onCommand.dispatch(name, id ? await chrome.tabs.get(id) : undefined);
    }, [name, id]);
    const popup = await worker.evaluate(() => chrome.action.getPopup({}));
    assert(popup.endsWith('/pages/popup/index.html'), '图标应打开快速查词框');
    await article.bringToFront();
    await select(article, 'word');
    const beforeLookup = context.pages().length;
    await openLookup();
    await until('选中单词直接查词', () => optionsPage.evaluate(() => {
      const doc = chrome.extension.getViews({ type: 'popup' })[0]?.document;
      return doc?.querySelector('#query')?.value === 'hello' && doc.querySelector('.lt-word')?.textContent === 'hello';
    }), 5000);
    assert(context.pages().length === beforeLookup, '查词不应打开标签页');
    const next = context.waitForEvent('page', { timeout: 5000 });
    await clickPanel();
    const panel = await next;
    await waitResult(panel, '[译] hello');
    assert(panel.url().endsWith('/pages/workbench/index.html'), '面板按钮应进入独立页');
    assert(!(await snapshot()).workbench.open, '图标不应同时打开浮窗');
    const count = context.pages().length;
    await article.bringToFront();
    await article.evaluate(() => window.getSelection().removeAllRanges());
    const translateSelection = async (name, text) => {
      const before = bingCalls.length;
      await command(name, tabId);
      await until('选区直接进入页内面板并翻译', async () => {
        const { workbench, card } = await snapshot();
        return workbench.open && !card.open && workbench.source === text && workbench.result === '[译] ' + text;
      }, 5000);
      await command(name, tabId);
      await until('关闭面板不重复提交', async () => !(await snapshot()).workbench.open, 3000);
      assert(bingCalls.length === before + 1, '每次打开只应翻译一次');
      assert(context.pages().length === count, '选区翻译不应新增窗口或页面');
    };
    await select(article, 'word');
    // 模拟 X 加载完成后移除扩展节点，检查真实可见性，不能只依赖内部状态。
    const detachHosts = () => article.evaluate(() => document.querySelectorAll('html > [data-lt]').forEach(el => el.remove()));
    await detachHosts();
    const beforeWord = bingCalls.length;
    await command('lookup-selection', tabId);
    await until('查词快捷键选单词显示词典', async () => {
      const { card, workbench } = await snapshot();
      return card.mode === 'word' && card.text.includes('有道词典') && !workbench.open;
    }, 5000);
    await article.locator('[data-lt]:visible').first().waitFor({ timeout: 3000 });
    await detachHosts();
    assert(bingCalls.length === beforeWord, '查词快捷键不应翻译单词');
    await select(article, 'word');
    await translateSelection('open-workbench', 'hello');
    for (const name of ['lookup-selection', 'open-workbench']) {
      await select(article, 'p1');
      await translateSelection(name, 'Hello wonderful world, this is the first paragraph.');
    }
    await article.evaluate(() => {
      const field = document.createElement('textarea');
      field.id = 'shortcut-test';
      field.value = 'Only selected words here';
      document.body.append(field);
      field.focus();
      field.setSelectionRange(5, 19);
    });
    await translateSelection('lookup-selection', 'selected words');
    await article.evaluate(() => document.getElementById('shortcut-test').remove());
    await article.evaluate(src => {
      const frame = document.createElement('iframe');
      frame.src = src;
      frame.id = 'shortcut-frame';
      document.body.append(frame);
    }, base + '/article?shortcut-frame');
    const frame = article.frameLocator('#shortcut-frame');
    await frame.locator('[data-lt]').first().waitFor({ state: 'attached', timeout: 5000 });
    await frame.locator('#p1').evaluate(node => {
      const field = document.createElement('textarea');
      field.value = 'First line\nSecond line';
      node.append(field);
      field.focus();
      field.select();
    });
    await translateSelection('open-workbench', 'First line\nSecond line');
    await article.evaluate(() => document.getElementById('shortcut-frame').remove());
    await article.evaluate(() => window.getSelection().removeAllRanges());
    for (const [name, id] of [['open-workbench', tabId], ['open-workbench', undefined], ['lookup-selection', tabId]]) {
      await command(name, id);
      await until('快捷键弹出网页浮窗', async () => (await snapshot()).workbench.open, 3000);
      assert(await article.evaluate(() => !document.hidden), '快捷键不能切到独立翻译页');
      assert(context.pages().length === count, '快捷键不能新增页面');
      await command(name, id);
      await until('再次按键关闭浮窗', async () => !(await snapshot()).workbench.open, 3000);
    }
    await openLookup();
    assert(await article.evaluate(() => !document.hidden), '再次查词不应跳转到已有翻译页');
    await clickPanel();
    await until('再次点面板按钮复用已有翻译页', () => panel.evaluate(() => !document.hidden), 3000);
    assert(context.pages().length === count, '面板按钮重复点击应复用翻译页');
    const panelId = await panel.evaluate(async () => (await chrome.tabs.getCurrent()).id);
    await command('open-workbench', panelId);
    await sleep(350);
    assert(context.pages().length === count && !panel.isClosed(), '受限页快捷键不应另开窗口或标签页');
    await oldPage.bringToFront();
    const oldId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, oldPage.url());
    const oldState = () => worker.evaluate(id => chrome.tabs.sendMessage(id, { type: 'debug:state' })
      .then(r => r.data.workbench.open, () => null), oldId);
    assert(await oldState() === null, '旧网页应没有接收端');
    await oldPage.evaluate(() => { window.noReload = true; });
    await command('open-workbench', oldId);
    await until('旧网页自动补载后打开浮窗', async () => await oldState() === true, 4000);
    assert(await oldPage.evaluate(() => window.noReload && !document.hidden), '补载不能刷新或切走原网页');
    assert(context.pages().length === count, '旧网页快捷键不应另开窗口或标签页');
    await command('open-workbench', oldId);
    await until('再次按键关闭补载的浮窗', async () => await oldState() === false, 3000);
    await oldPage.close();
    await panel.close();
    await article.bringToFront();
  });

  await step('词典代理不携带浏览器 Cookie', async () => {
    await context.addCookies([
      { name: 'LT_LAX', value: '1', url: `${base}/cookie-echo`, sameSite: 'Lax' },
      { name: 'LT_STRICT', value: '1', url: `${base}/cookie-echo`, sameSite: 'Strict' },
    ]);
    const echoFetch = (w, url, credentials) => w.evaluate((params) => fetch(params.url, { credentials: params.credentials }).then((r) => r.json()), { url, credentials });
    const echo = await sw().then((w) => echoFetch(w, `${base}/cookie-echo`, 'include'));
    assert(echo.cookie.includes('LT_LAX') && echo.cookie.includes('LT_STRICT'), `后台请求没带上 cookie：${JSON.stringify(echo)}`);
    const worker = await sw();
    await worker.evaluate((url) => {
      const original = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        if (String(input) !== 'https://dict.youdao.com/jsonapi?q=privacy') return original(input, init);
        return original(url, init);
      };
      globalThis.restoreFetch = () => { globalThis.fetch = original; delete globalThis.restoreFetch; };
    }, base + '/cookie-echo');
    try {
      const response = await optionsPage.evaluate(() => chrome.runtime.sendMessage({
        type: 'proxy:fetch', url: 'https://dict.youdao.com/jsonapi?q=privacy', force: true,
      }));
      assert(response.ok && JSON.parse(response.data.body).cookie === '', '词典代理不应发送 Cookie');
    } finally {
      await worker.evaluate(() => globalThis.restoreFetch());
    }
    console.log(`    （有道请求 ${youdaoRequests.length} 次；必应翻译请求 ${bingCalls.length} 次）`);
  });

  await step('混元翻译：通用导航、正文合批与补译', async () => {
    const samplePage = await context.newPage();
    const url = base + '/translation-navigation';
    const body = '<!doctype html><html lang="en"><header><nav aria-label="Breadcrumbs"><ol>' +
      '<li><a href="/samplelib"><span>samplelib</span></a></li><li><a href="/samplelib/samplelib"><span>samplelib</span></a></li></ol></nav>' +
      '<nav><ul><li><a id="topic"><svg></svg><span>Topics</span><span>375</span><span hidden>Hidden</span></a></li></ul></nav></header>' +
      '<main><div id="tabs" role="tablist">' +
      ['Overview', 'History', 'Reports', 'More files'].map((name, i) =>
        '<a role="tab"><svg></svg>' + name + '<span>' + i + '</span></a>').join('') +
      '</div><article>' +
      Array.from({ length: 88 }, (_, i) => '<p style="margin:0">Review paragraph ' + i + ' with <b>formatting</b>.</p>').join('') + '</article></main></html>';
    await samplePage.route(url, route => route.fulfill({ contentType: 'text/html', body }));
    const w = await sw();
    const settings = await storedSettings();
    const mt = structuredClone(settings);
    mt.ai.profiles[0].model = 'tencent/Hunyuan-MT-7B';
    const save = settings => w.evaluate(settings => chrome.storage.local.set({ settings }), settings);
    try {
      await save(mt);
      await samplePage.goto(url);
      const id = await w.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, url);
      const message = type => w.evaluate(([id, type, engineId]) => chrome.tabs.sendMessage(id, { type, engineId, mode: 'replace' }), [id, type, profileId]);
      await until('测试页内容脚本就绪', () => message('debug:state').then(r => r?.ok, () => false));
      const before = aiRequests.length;
      await message('page:toggle');
      await until('混元批量翻译完成', async () => {
        const page = (await message('debug:state')).data.page;
        return page.done > 0 && !page.translating && !page.aiStats.active;
      });
      const page = (await message('debug:state')).data.page;
      const crumbs = await samplePage.locator('ol a').allTextContents();
      assert(crumbs.join('/') === 'samplelib/samplelib', '面包屑的路径标识符应保持原样');
      assert(await samplePage.locator('#topic').textContent() === '译：Topics375Hidden', '只翻译导航文字');
      const inputs = aiRequests.slice(before).map(req => req.messages[0].content);
      assert(inputs.every(text => !/samplelib|Hidden|375/.test(text)), '路径、辅助文字和计数不能发给模型');
      assert(inputs.some(text => text.includes('Topics')), '标签应使用模型实际译文');
      assert(page.aiStats.requests === inputs.length && !page.aiStats.retries && !page.aiStats.failed, '混元批量翻译请求异常');
      const tabs = await samplePage.locator('#tabs a').allTextContents();
      assert(tabs.join('|') === '译：Overview0|译：History1|译：Reports2|译：More files3', '页签文字和计数分开处理');
      assert(await samplePage.locator('#tabs svg').count() === 4, '保留图标');
      assert(page.done === 93 && inputs.filter(text => text.includes('Review paragraph')).length === 3, '88 段正文只需 3 个请求');
      assert(await samplePage.locator('p', { hasText: '译：Review' }).count() === 88, '混元译文应完整写回');
      await message('page:toggle');
      await samplePage.evaluate(() => { document.querySelector('header').remove(); document.querySelector('#tabs').remove(); });
      damagePage = true;
      await message('page:toggle');
      await until('漏段与行内标记补译', async () => {
        const state = (await message('debug:state')).data.page;
        return state.done === 88 && !state.translating;
      });
      const stats = (await message('debug:state')).data.page.aiStats;
      assert(stats.retries === 1 && stats.failed === 0, '仅补发两个缺失段落中的文字');
      assert(await samplePage.locator('p', { hasText: '译：Review' }).count() === 88, '漏段应得到补译');
      assert(await samplePage.locator('p b').count() === 88, '全部段落保留加粗元素');
      for (const i of [1, 2]) {
        assert(await samplePage.locator('p').nth(i).locator('b').textContent() === '译：formatting', '补译文字应放回对应的加粗元素');
      }
      await message('page:toggle');
      damagePage = false;
      collapsePage = true;
      await message('page:toggle');
      await until('合并空行后的补译', async () => {
        const state = (await message('debug:state')).data.page;
        return state.done === 88 && !state.translating;
      });
      const recovered = (await message('debug:state')).data.page.aiStats;
      assert(recovered.failed === 0 && recovered.requests === 3, '空行合并不应触发补发');
      const actual = await samplePage.locator('p').allTextContents();
      assert(actual.every((text, i) => text === '译：Review paragraph ' + i + ' with 译：formatting.'), '每段译文必须写入对应原文位置');
      await message('page:toggle');
      collapsePage = false;
      mergeAllRows = true;
      await message('page:toggle');
      await until('全部分隔符丢失后逐条补译', async () => {
        const state = (await message('debug:state')).data.page;
        return state.done === 88 && !state.translating;
      }, 30000);
      const fallback = (await message('debug:state')).data.page.aiStats;
      assert(fallback.failed === 0 && fallback.fallback === 91, '每批共享的加粗部分只补一次');
      const restored = await samplePage.locator('p').allTextContents();
      assert(restored.every((text, i) => text === actual[i]), '单独补译后的文字和顺序应与正常合批结果一致');
      await message('page:toggle');
      mergeAllRows = false;
      rateLimitPage = true;
      const limitedStart = aiRequests.length;
      await message('page:toggle');
      await until('HTTP 429 停止发起请求', async () => {
        const state = (await message('debug:state')).data.page;
        return !state.translating && state.aiStats.reason.includes('限流');
      });
      await sleep(700);
      assert(aiRequests.length - limitedStart <= 3, '限流时不能继续重试或发送后续批次');
      await message('page:toggle');
    } finally {
      rateLimitPage = false;
      await samplePage.close();
      await save(settings);
    }
  });

  await step('GitHub 单条发布页仅翻标题和正文，重复内容只发送一次', async () => {
    const release = await context.newPage();
    const url = 'https://github.com/example/app/releases/tag/v1';
    await release.route(url, (route) => route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><html lang="en"><main><nav>Issues</nav><h1>Mobile release</h1>
      <div class="markdown-body" data-test-selector="body-content"><p>Install the APK below.</p>
      <p>Install the APK below.</p></div><footer>Assets</footer></main></html>` }));
    await release.goto(url);
    const w = await sw();
    const id = await w.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].id, url);
    const before = bingCalls.length;
    await until('内容脚本就绪', () => w.evaluate((id) => chrome.tabs.sendMessage(id, {type:'debug:state'}).then(r => r?.ok, () => false), id));
    await w.evaluate((id) => chrome.tabs.sendMessage(id, {type:'page:toggle', engineId:'bing', mode:'replace'}), id);
    await release.locator('p').nth(1).filter({ hasText: '[译] Install' }).waitFor({ timeout: 5000 });
    assert(await release.locator('p', { hasText: '[译] Install' }).count() === 2, '重复原文应分别写回');
    assert(bingCalls.length === before + 1 && bingCalls[before].text === 'Mobile release\n\nInstall the APK below.', '应只发送一批标题和去重后的正文');
    await release.close();
  });

  await step('GitHub 发布页以英文为主、夹着两行中文：仍按英文页面译成中文', async () => {
    const release = await context.newPage();
    const url = 'https://github.com/example/app/releases/tag/v-mixed';
    await release.route(url, (route) => route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><html lang="en"><main><h1>OpenIDEA v0.1.64-nightly.20261227</h1>
      <div class="markdown-body" data-test-selector="body-content"><h2>What's Changed</h2><ul>
      <li>fix(core): satisfy clippy in the elevated launch wait on Windows</li>
      <li>feat(agents): 支持 Copilot 登录指定企业主机</li>
      <li>feat(debug): 支持发现并附加团结引擎编辑器进程</li>
      <li>fix(debugger): keep the IDE usable beside the Evaluate dialog</li></ul></div></main></html>` }));
    await release.goto(url);
    const w = await sw();
    const id = await w.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].id, url);
    const before = bingCalls.length;
    await until('内容脚本就绪', () => w.evaluate((id) => chrome.tabs.sendMessage(id, {type:'debug:state'}).then(r => r?.ok, () => false), id));
    await w.evaluate((id) => chrome.tabs.sendMessage(id, {type:'page:toggle', engineId:'bing', mode:'replace'}), id);
    await release.locator('li').filter({ hasText: '[译] fix(core)' }).waitFor({ timeout: 5000 });
    const state = (await w.evaluate((id) => chrome.tabs.sendMessage(id, {type:'debug:state'}), id)).data.page;
    assert(state.source === 'en' && state.target === 'zh-Hans', `两行中文不能把英文页面判成中文：${JSON.stringify(state)}`);
    const calls = bingCalls.slice(before);
    assert(calls.length >= 1 && calls.every((c) => c.to === 'zh-Hans'), `请求的目标语言不对：${JSON.stringify(calls)}`);
    await release.close();
  });

  await step('慢请求期间滚动、卸载并重建段落：新视口继续翻译，旧文只发一次', async () => {
    const list = await context.newPage();
    const url = base + '/scroll-test';
    await list.route(url, route => route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><html lang="en"><p id="first">Slow original paragraph.</p>
      <div style="height:5000px"></div><p id="last">Next viewport paragraph.</p></html>` }));
    await list.goto(url);
    const w = await sw();
    const id = await w.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, url);
    const message = type => w.evaluate(([id, type]) => chrome.tabs.sendMessage(id, {type, engineId:'bing', mode:'replace'}), [id, type]);
    await until('测试页就绪', () => message('debug:state').then(r => r?.ok, () => false));
    const before = bingCalls.length;
    let release;
    slowPageResponse = new Promise(resolve => { release = resolve; });
    try {
      await message('page:toggle');
      await until('首段请求已发出', async () => bingCalls.length > before);
      await list.evaluate(() => {
        document.getElementById('first').remove();
        window.scrollTo(0, document.body.scrollHeight);
      });
      await until('首段仍在等待时第二屏已有译文', async () => (await list.locator('#last').textContent()).startsWith('[译]'), 3000);
      await list.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<p id="again">Slow original paragraph.</p>');
      });
      await until('新节点注册', async () => (await message('debug:state')).data.units.some(u => u.source.startsWith('Slow original')));
      await list.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<p id="recycled">Slow original paragraph.</p>');
      });
      await until('同一请求关联两个节点', async () =>
        (await message('debug:state')).data.units.filter(u => u.source.startsWith('Slow original')).length === 2);
      await list.evaluate(() => { document.getElementById('recycled').textContent = 'Next viewport paragraph.'; });
      release();
      await list.locator('#again', { hasText: '[译] Slow original' }).waitFor({ timeout: 4000 });
      await list.locator('#recycled', { hasText: '[译] Next viewport' }).waitFor({ timeout: 4000 });
      await list.evaluate(() => { document.getElementById('recycled').firstChild.nodeValue = 'Slow original paragraph.'; });
      await list.locator('#recycled', { hasText: '[译] Slow original' }).waitFor({ timeout: 4000 });
      await list.evaluate(() => {
        document.getElementById('again').remove();
        document.body.insertAdjacentHTML('afterbegin', '<p id="first">Slow original paragraph.</p>');
        window.scrollTo(0, 0);
      });
      await list.locator('#first', { hasText: '[译] Slow original' }).waitFor({ timeout: 4000 });
      const state = (await message('debug:state')).data.page;
      assert(state.done === 2 && state.total === 2 && !state.translating, '滚动后进度异常 ' + JSON.stringify(state));
      assert(bingCalls.length === before + 2, '同一原文重复提交 ' + JSON.stringify(bingCalls.slice(before)));
      await message('page:toggle');
      assert(await list.locator('#first').textContent() === 'Slow original paragraph.', '缓存回填后还原失败');
    } finally {
      release();
      slowPageResponse = undefined;
      await list.close();
    }
  });

  await step('页面进往返缓存时在途请求被掐断：退回来后自动重发并翻完，不停也不报错', async () => {
    const page = await context.newPage();
    const url = base + '/bfcache-test';
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: `
      <!doctype html><html lang="en"><p id="slow">Cached page slow paragraph.</p><p id="fast">Fast paragraph.</p></html>` }));
    await page.goto(url);
    const w = await sw();
    const id = await w.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, url);
    const message = type => w.evaluate(([id, type]) => chrome.tabs.sendMessage(id, {type, engineId:'bing', mode:'replace'}), [id, type]);
    const lifecycle = (type) => page.evaluate((type) => window.dispatchEvent(new PageTransitionEvent(type, { persisted: true })), type);
    await until('内容脚本就绪', () => message('debug:state').then(r => r?.ok, () => false));
    try {
      const before = bingCalls.length;
      await message('page:toggle');
      await until('请求已发出', async () => bingCalls.length > before);
      // 往返缓存（Playwright 默认关着）用合成的 pagehide / pageshow 模拟：Chrome 会关掉端口，却只给网页派发 pagehide
      await lifecycle('pagehide');
      await sleep(300);
      const paused = (await message('debug:state')).data.page;
      assert(paused.active && paused.translating, `进缓存期间应保持翻译状态：${JSON.stringify(paused)}`);
      assert(bingCalls.length === before + 1, `进缓存期间不该重发请求：${JSON.stringify(bingCalls.slice(before))}`);
      await lifecycle('pageshow');
      await page.locator('#slow', { hasText: '[译] Cached page slow paragraph.' }).waitFor({ timeout: 5000 });
      await page.locator('#fast', { hasText: '[译] Fast paragraph.' }).waitFor({ timeout: 5000 });
      assert(bingCalls.length === before + 2, `应当只重发一次：${JSON.stringify(bingCalls.slice(before))}`);
      const done = (await message('debug:state')).data.page;
      assert(done.active && !done.translating && done.done === done.total, `应当翻译完成：${JSON.stringify(done)}`);
      // 翻译面板同理：被掐断的翻译在退回来后自动重跑
      await page.evaluate(() => {
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('slow'));
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      const opened = await message('workbench:toggle');
      assert(opened?.ok && opened.data?.open, `面板没有打开：${JSON.stringify(opened)}`);
      const panelBefore = bingCalls.length;
      await w.evaluate((id) => { void chrome.tabs.sendMessage(id, { type: 'debug:state', action: 'retranslate' }); }, id);
      await until('面板请求已发出', async () => bingCalls.length > panelBefore);
      await lifecycle('pagehide');
      await lifecycle('pageshow');
      await until('面板自动重跑并完成', async () => {
        const panel = (await message('debug:state')).data.workbench;
        return !panel.busy && panel.result.endsWith('Cached page slow paragraph.');
      }, 6000);
      assert(bingCalls.length === panelBefore + 2, `面板应当只重跑一次：${JSON.stringify(bingCalls.slice(panelBefore))}`);
    } finally {
      await page.close();
    }
  });

  await step('弹窗加载完立刻自关（Google 登录中转页的样子）：被取消的内容脚本加载不算失败，控制台没有提示', async () => {
    const src = await context.newPage();
    const popupUrl = base + '/self-closing';
    await src.route(base + '/popup-source', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><script>
      window.openPopup = () => window.open('${popupUrl}', '_blank', 'width=420,height=320');
    </script></body></html>` }));
    await context.route(popupUrl, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><p>done</p><script>
      addEventListener('load', () => window.close());
    </script></body></html>` }));
    await src.goto(base + '/popup-source');
    // 监听挂在 context 上：弹窗一创建就能收到控制台消息，赶得上它关闭前的输出
    const notes = [];
    const record = page => page.on('console', message => notes.push(`${message.type()}: ${message.text()}`));
    context.on('page', record);
    try {
      for (let i = 0; i < 3; i++) {
        const opened = context.waitForEvent('page');
        await src.evaluate(() => window.openPopup());
        const popup = await opened;
        await popup.waitForEvent('close', { timeout: 5000 });
      }
      assert(!notes.some(text => text.includes('内容脚本加载失败')), `弹窗自关时被取消的加载报了失败：${notes.join(' | ')}`);
    } finally {
      context.off('page', record);
      await src.close();
    }
  });

  await step('设置同步：本机改动镜像到 chrome.storage.sync，sync 里的改动写回本机', async () => {
    const w = await sw();
    const original = await storedSettings();
    const both = () => w.evaluate(() => Promise.all([chrome.storage.local.get('settings'), chrome.storage.sync.get(null)]));
    /** sync 里的设置和本次打包的 id（后台每推一次换一个 id） */
    const remote = async () => {
      const [, data] = await both();
      return { settings: unpackSettings(data), id: data['settings#0']?.id };
    };
    // 前面的步骤改过设置：后台已经把本机的设置镜像过去了
    await until('本机设置镜像到 sync', async () => JSON.stringify((await remote()).settings) === JSON.stringify(original));
    // 直接往 sync 里写，相当于另一台电脑推过来一份改动
    const [, data] = await both();
    const fromOther = { ...original, selection: { ...original.selection, maxChars: (original.selection.maxChars % 400) + 100 } };
    const pushed = packSettings(JSON.stringify(fromOther), data);
    await w.evaluate((items) => chrome.storage.sync.set(items), pushed);
    await until('采纳其他设备的改动', async () => (await storedSettings()).selection.maxChars === fromOther.selection.maxChars);
    await sleep(500);
    assert((await remote()).id === pushed['settings#0'].id, '采纳之后不该再往回推');
    // 本机再改一次：又镜像过去（这里顺便恢复成原来的设置）
    await w.evaluate((settings) => chrome.storage.local.set({ settings }), original);
    await until('本机改动镜像到 sync', async () => JSON.stringify((await remote()).settings) === JSON.stringify(original));
    assert(JSON.stringify(await storedSettings()) === JSON.stringify(original), '本机设置应当和原来一样');
  });

  await step('全程没有未捕获异常', async () => {
    const stored = await sw().then((w) => w.evaluate(() => chrome.storage.local.get('smoke:sw-problems')));
    for (const reason of stored['smoke:sw-problems'] || []) problems.push(`[sw] ${reason}`);
    // 仅忽略浏览器资源加载噪音，OCR 初始化错误必须暴露
    const real = problems.filter((p) => !/favicon|net::ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(p));
    assert(real.length === 0, `发现 ${real.length} 个报错：\n${real.join('\n')}`);
  });

  console.log(`\n冒烟测试全部通过。AI 请求 ${aiRequests.length} 次，必应翻译请求 ${bingCalls.length} 次，截图在 ${shotsDir}`);
} catch (err) {
  failed = true;
  console.error(`\n冒烟测试失败于「${stepName}」`);
  if (context) {
    for (const [index, page] of context.pages().entries()) {
      try {
        await page.screenshot({ path: path.join(shotsDir, `failure-${index}.png`) });
      } catch {
        // 页面已关闭
      }
    }
  }
  if (problems.length) console.error(`页面报错：\n${problems.join('\n')}`);
  console.error(err?.stack || err);
} finally {
  if (context) await context.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}

process.exit(failed ? 1 : 0);
