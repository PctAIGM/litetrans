/**
 * 把本地 OCR（Tesseract）需要的文件从 node_modules 拷进扩展目录。
 *
 *   node tools/vendor-tesseract.mjs
 *
 * 扩展是零构建、直接“加载已解压”的，所以第三方文件必须放在 extension/ 里；
 * 升级 tesseract.js 或语言模型后重跑一次即可。
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modules = path.join(root, 'node_modules');
const target = path.join(root, 'extension', 'vendor', 'tesseract');

/** [源文件, 扩展内的相对路径, 用途] */
const FILES = [
  ['tesseract.js/dist/tesseract.min.js', 'tesseract.min.js', '主库（浏览器版，自包含）'],
  ['tesseract.js/dist/worker.min.js', 'worker.min.js', '识别线程脚本（直接以扩展地址加载，不用 blob）'],
  ['tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'core/tesseract-core-simd-lstm.wasm.js', '识别核心（内嵌 wasm，需 SIMD，桌面 Chrome 138+ 都支持）'],
  ['@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'lang/eng.traineddata.gz', '英文模型'],
  ['@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz', 'lang/chi_sim.traineddata.gz', '简体中文模型'],
  ['tesseract.js/LICENSE.md', 'LICENSE.tesseract.js.md', '许可证'],
  ['tesseract.js-core/LICENSE', 'LICENSE.tesseract.js-core', '许可证'],
];

// chi_sim 的配置包含旧识别器参数，当前 SIMD LSTM 核心会为每一项输出错误日志。
const legacyOptions = new Set([
  'language_model_ngram_on',
  'segsearch_max_char_wh_ratio',
  'language_model_ngram_space_delimited_language',
  'language_model_use_sigmoidal_certainty',
  'language_model_ngram_nonmatch_score',
  'classify_integer_matcher_multiplier',
  'assume_fixed_pitch_char_segment',
  'allow_blob_division',
]);

function prepareChineseModel(compressed) {
  const data = gunzipSync(compressed);
  // traineddata 的目录为 32 位条目数和若干 64 位偏移。第 0 项为配置，第 17 项为 LSTM。
  const offset = (index) => Number(data.readBigInt64LE(4 + index * 8));
  const start = offset(0);
  const end = offset(17);
  if (data.readInt32LE(0) !== 24 || start !== 196 || end <= start || end >= data.length ||
      Array.from({ length: 16 }, (_, i) => offset(i + 1)).some(value => value !== -1)) {
    throw new Error('chi_sim 模型结构已变化，请核对配置区和识别核心的兼容性');
  }
  // 用等长注释替换不支持的配置行，保留其他参数、目录偏移及所有模型数据。
  const config = data.toString('utf8', start, end).replace(/^[^\r\n]+/gm, line => {
    const name = line.trim().split(/\s+/)[0];
    if (!legacyOptions.has(name)) return line;
    return ('# ' + name).padEnd(Buffer.byteLength(line));
  });
  if (Buffer.byteLength(config) !== end - start) throw new Error('chi_sim 配置区长度异常');
  data.write(config, start, 'utf8');
  return gzipSync(data, { level: 9 });
}

await mkdir(target, { recursive: true });

let total = 0;
for (const [from, to, note] of FILES) {
  const source = path.join(modules, from);
  await mkdir(path.dirname(path.join(target, to)), { recursive: true });
  const input = await readFile(source);
  const output = to === 'lang/chi_sim.traineddata.gz' ? prepareChineseModel(input) : input;
  await writeFile(path.join(target, to), output);
  const size = output.byteLength;
  total += size;
  console.log(`${(size / 1024 / 1024).toFixed(2)} MB  ${to}  —— ${note}`);
}
await writeFile(
  path.join(target, 'README.md'),
  `本地 OCR（Tesseract）的运行文件，由 tools/vendor-tesseract.mjs 从 npm 包拷贝生成，不要手改。

- tesseract.js ${JSON.parse(await readFile(path.join(modules, 'tesseract.js/package.json'), 'utf8')).version}（Apache-2.0）
- tesseract.js-core ${JSON.parse(await readFile(path.join(modules, 'tesseract.js-core/package.json'), 'utf8')).version}（Apache-2.0）
- 语言模型 @tesseract.js-data：英文、简体中文，best 模型的整数量化版（best_int，Apache-2.0）

- 简体中文包仅注释掉 LSTM 核心不支持的旧版参数，模型权重和字典不变。

升级后重跑 \`npm run vendor:ocr\`。
`,
);
console.log(`共 ${(total / 1024 / 1024).toFixed(1)} MB → ${path.relative(root, target)}`);
