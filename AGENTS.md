# 轻译 LiteTrans

- Chrome Manifest V3 扩展，使用原生 JavaScript 和 JSDoc。直接加载 `extension/`，无需构建。
- `background/` 处理菜单、快捷键和网络请求，`content/` 负责网页交互，`pages/` 放扩展页面，`shared/` 放公共逻辑。以上路径均相对 `extension/`。

## 保持现有行为

- 点击扩展图标打开查词框，框内的翻译面板按钮打开或复用独立标签页。面板快捷键只开关页内浮窗，旧页面缺少脚本时自动补载。
- 词典查询和发音请求不携带登录 Cookie。API 密钥留在扩展后台，不传给网页或内容脚本。
- 设置（含 API 密钥）经 `chrome.storage.sync` 在登录同一 Chrome 账号的设备间同步：`chrome.storage.local` 是唯一读写入口，后台只做镜像和采纳。`manifest.json` 的 `key` 固定扩展 ID，改动它会让各设备的数据对不上。
- 整页翻译时，滚动不取消在途请求，同一轮复用相同原文的请求和译文。
- 生词本只记词典查到且结果已显示的单词，存在 `chrome.storage.local`，不参与同步。写入一律经后台排队（`shared/vocab.js`），页面和内容脚本不要直接改这个键，否则并发查词会丢计数。
- OCR 默认本地运行。通过 `npm run vendor:ocr` 更新 `extension/vendor/tesseract/`，避免手改生成文件。

## 验证

首次开发运行 `npm ci`。修改代码后运行 `npm test` 和 `npm run typecheck`。涉及扩展交互、权限或 OCR 时再运行 `npm run smoke`，需要本机 Chrome，外部服务使用模拟响应。
