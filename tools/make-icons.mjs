/**
 * 生成扩展图标：用本机 Chrome 的无头模式把 SVG 渲染成 16/32/48/128 四个尺寸的 PNG。
 * 用法：node tools/make-icons.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SIZES = [16, 32, 48, 128];
const ROOT = resolve(import.meta.dirname, '..');
const OUT_DIR = join(ROOT, 'extension', 'icons');

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('找不到 Chrome，可设置环境变量 CHROME_PATH 指向 chrome.exe');
  process.exit(1);
}

const page = (size) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}svg{display:block}
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#4F6BF5"/><stop offset="1" stop-color="#7C4DF0"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="120" height="120" rx="30" fill="url(#g)"/>
  <text x="66" y="68" text-anchor="middle" dominant-baseline="central"
        font-family="Microsoft YaHei, PingFang SC, Noto Sans SC, sans-serif"
        font-weight="700" font-size="80" fill="#fff">译</text>
</svg></body></html>`;

/** 读 PNG 头里的宽高（字节 16-23）。 */
function pngSize(file) {
  const buf = readFileSync(file);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

const profile = mkdtempSync(join(tmpdir(), 'lt-icons-'));
try {
  for (const size of SIZES) {
    const html = join(profile, `icon${size}.html`);
    const out = join(OUT_DIR, `icon${size}.png`);
    writeFileSync(html, page(size));
    execFileSync(
      chromePath,
      [
        '--headless=new',
        `--screenshot=${out}`,
        `--window-size=${size},${size}`,
        '--force-device-scale-factor=1',
        '--default-background-color=00000000',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${join(profile, 'profile')}`,
        pathToFileURL(html).href,
      ],
      { stdio: 'ignore', timeout: 60000 },
    );
    const { width, height } = pngSize(out);
    console.log(`icon${size}.png  ${width}x${height}${width === size && height === size ? '' : '  ← 尺寸不符'}`);
  }
} finally {
  rmSync(profile, { recursive: true, force: true });
}
