// 静态加载与快捷键补载共用同一个 Promise。executeScript 会等到监听器注册完成。
(() => {
  if (!globalThis.__ltContentReady) {
    // 页面正在关闭或跳走时，在途的加载会被取消（Google 登录弹窗一加载完就自己关掉），这不算加载失败
    let leaving = false;
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) leaving = true;
    });
    globalThis.__ltContentReady = import(chrome.runtime.getURL('content/main.js')).then(
      () => true,
      (err) => {
        delete globalThis.__ltContentReady;
        // 关窗口时 Chrome 先取消加载、后派发 pagehide，所以还要看 window.closed
        if (!leaving && !window.closed) console.warn('[轻译] 内容脚本加载失败', err);
        return false;
      },
    );
  }
  return globalThis.__ltContentReady;
})();
