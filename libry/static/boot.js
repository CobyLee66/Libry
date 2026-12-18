/* 首帧前预设界面语言（i18n/core.js 检测逻辑的简化副本，避免非中文环境闪现中文）。
   独立文件而非内联脚本，兼容 script-src 'self' 的 CSP。 */
(function () {
  'use strict';
  let saved = null;
  try { saved = localStorage.getItem('kb-lang'); } catch (e) { /* 存储不可用时跟随浏览器 */ }
  const zh = saved === 'zh-CN' || (!saved && (navigator.languages || [navigator.language || ''])
    .some(function (l) { return /^zh/i.test(l); }));
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = zh ? 'Libry · 书阁' : 'Libry';
})();
