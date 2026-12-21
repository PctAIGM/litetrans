本地 OCR（Tesseract）的运行文件，由 tools/vendor-tesseract.mjs 从 npm 包拷贝生成，不要手改。

- tesseract.js 7.0.0（Apache-2.0）
- tesseract.js-core 7.0.0（Apache-2.0）
- 语言模型 @tesseract.js-data：英文、简体中文，best 模型的整数量化版（best_int，Apache-2.0）

- 简体中文包仅注释掉 LSTM 核心不支持的旧版参数，模型权重和字典不变。

升级后重跑 `npm run vendor:ocr`。
