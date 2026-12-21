// 内容脚本入口（经典脚本）。静态内容脚本不支持 import，这里只负责动态加载主模块。
(() => {
  if (globalThis.__ltContentLoaded) return;
  globalThis.__ltContentLoaded = true;
  import(chrome.runtime.getURL('content/main.js')).catch((err) => {
    // 扩展更新后旧模块地址会失效：放开标记，下次注入时重新加载
    globalThis.__ltContentLoaded = false;
    console.warn('[轻译] 内容脚本加载失败', err);
  });
})();
