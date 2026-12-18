/* Service Worker 注册（离线能力的入口）：失败降级为纯在线模式。
   __librySW 供离线管理页提示——HTTP 等非安全上下文注册不上 SW，
   重启应用后将无法离线拉起（IndexedDB 里已下载的内容仍在）。
   本地模式（壳内 webapp/ 快照）：离线数据面在壳 origin 镜像库，不依赖 SW。
   本文件须在 local-mode.js 注入点之后加载，并保持外置以兼容严格 CSP。 */
(function () {
  'use strict';
  window.__librySW = 'pending';
  if (window.__libryLocalMode) {
    window.__librySW = 'local';
  } else if (!('serviceWorker' in navigator)) {
    window.__librySW = 'unavailable';
  } else {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').then(function () {
        window.__librySW = 'ok';
      }, function (err) {
        window.__librySW = 'unavailable';
        console.warn('Service Worker 注册失败，离线能力不可用：', err);
      });
    });
  }
})();
