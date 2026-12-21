// 静态加载与快捷键补载共用同一个 Promise。executeScript 会等到监听器注册完成。
(() => {
  if (!globalThis.__ltContentReady) {
    globalThis.__ltContentReady = import(chrome.runtime.getURL('content/main.js')).then(
      () => true,
      (err) => {
        delete globalThis.__ltContentReady;
        console.warn('[轻译] 内容脚本加载失败', err);
        return false;
      },
    );
  }
  return globalThis.__ltContentReady;
})();
