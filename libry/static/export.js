(function () {
  const MATHJAX_URL = 'vendor/mathjax-tex-svg.js';
  let mathJaxPromise = null;

  function loadMathJax() {
    if (window.MathJax && window.MathJax.startup) {
      return window.MathJax.startup.promise.then(() => window.MathJax);
    }
    if (mathJaxPromise) return mathJaxPromise;
    window.MathJax = {
      tex: {
        inlineMath: [['\\(', '\\)']],
        displayMath: [['\\[', '\\]']],
      },
      svg: { fontCache: 'local' },
      options: { enableMenu: false },
      startup: { typeset: false },
    };
    mathJaxPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = MATHJAX_URL;
      script.async = true;
      script.onload = () => {
        window.MathJax.startup.promise.then(() => resolve(window.MathJax), reject);
      };
      script.onerror = () => {
        script.remove();
        mathJaxPromise = null;
        reject(new Error('math_renderer_unavailable'));
      };
      document.head.appendChild(script);
    });
    return mathJaxPromise;
  }

  async function typeset(root) {
    if (!root) return;
    const pending = [...root.querySelectorAll('.arithmatex')]
      .some((node) => !node.querySelector('mjx-container'));
    if (!pending) return;
    const mathJax = await loadMathJax();
    mathJax.typesetClear([root]);
    await mathJax.typesetPromise([root]);
  }

  function exportFileName(title) {
    let name = String(title || 'article')
      .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    if (name.length > 120) name = name.slice(0, 120).trim();
    if (!name) name = 'article';
    return /\.html?$/i.test(name) ? name.replace(/\.html?$/i, '.html') : name + '.html';
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch]);
  }

  function unwrap(link) {
    link.replaceWith(...link.childNodes);
  }

  function cleanLinks(root) {
    root.querySelectorAll('a').forEach((link) => {
      const href = (link.getAttribute('href') || '').trim();
      if (link.classList.contains('wikilink') || href.startsWith('#/doc/')
          || /^javascript:/i.test(href) || /\.md(?:[?#].*)?$/i.test(href)) {
        unwrap(link);
        return;
      }
      if (href && !href.startsWith('#')) {
        try {
          const url = new URL(href, location.href);
          if (url.origin === location.origin) unwrap(link);
        } catch (e) {
          unwrap(link);
        }
      }
    });
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('image_read_failed'));
      reader.readAsDataURL(blob);
    });
  }

  function imageMime(path, fallback) {
    if (fallback && fallback.startsWith('image/')) return fallback;
    const ext = path.split('.').pop().toLowerCase();
    return ({
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
      svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
      ico: 'image/x-icon',
    })[ext] || fallback || 'application/octet-stream';
  }

  async function cachedAsset(path) {
    if (!window.LibryOffline) return null;
    const user = await window.LibryOffline.currentUser().catch(() => '');
    if (!user) return null;
    return window.LibryOffline.getAsset(user, path).catch(() => null);
  }

  async function embedImage(image) {
    const raw = (image.getAttribute('src') || '').trim();
    if (!raw) {
      image.replaceWith(document.createTextNode(image.getAttribute('alt') || ''));
      return;
    }
    if (/^data:image\//i.test(raw)) return;
    if (raw.startsWith('data:')) throw new Error('image_embed_failed');

    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/raw/assets/')) {
      throw new Error('image_embed_failed');
    }
    const assetPath = url.pathname + url.search;
    if (!navigator.onLine || window.__libryLocalMode) {
      const cached = await cachedAsset(assetPath);
      if (cached) {
        image.setAttribute('src', cached);
        return;
      }
    }
    try {
      const response = await fetch(url.href, { credentials: 'same-origin' });
      if (!response.ok) throw new Error('image_fetch_failed');
      const blob = await response.blob();
      const typed = new Blob([blob], { type: imageMime(url.pathname, blob.type) });
      image.setAttribute('src', await blobToDataURL(typed));
    } catch (e) {
      const cached = await cachedAsset(assetPath);
      if (!cached) throw new Error('image_embed_failed');
      image.setAttribute('src', cached);
    }
  }

  function wrapTables(root, label) {
    root.querySelectorAll('table').forEach((table, index) => {
      if (table.parentElement.classList.contains('table-wrapper')) return;
      const wrapper = document.createElement('div');
      wrapper.className = 'table-wrapper';
      wrapper.setAttribute('role', 'region');
      wrapper.setAttribute('tabindex', '0');
      const caption = table.querySelector('caption');
      wrapper.setAttribute('aria-label', (caption && caption.textContent.trim()) || `${label} ${index + 1}`);
      table.parentNode.insertBefore(wrapper, table);
      wrapper.appendChild(table);
    });
  }

  const EXPORT_CSS = `
    :root { --bg: #f6f7f9; --card: #fff; --text: #1f2329; --border: #e5e7eb; --primary: #2563eb; }
    * { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; font-size: 100%; line-height: 1.75; }
    main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
    article { padding: 28px 36px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; overflow-wrap: break-word; }
    h1, h2, h3 { line-height: 1.35; text-wrap: balance; }
    h1 { margin: 0 0 1.25rem; font-size: 1.875rem; letter-spacing: -0.02em; }
    h2 { margin: 2rem 0 .75rem; font-size: 1.375rem; }
    h3 { margin: 1.5rem 0 .5rem; font-size: 1.125rem; }
    p { margin: .75rem 0; text-wrap: pretty; }
    a { color: var(--primary); text-decoration: none; }
    a:hover, a:focus-visible { text-decoration: underline; }
    img { max-width: 100%; height: auto; }
    blockquote { margin: 1.25rem 0; padding: .25rem 0 .25rem 1rem; border-left: 3px solid var(--border); color: #626874; }
    pre { margin: 1rem 0; padding: 14px 16px; overflow-x: auto; background: var(--bg); border-radius: 8px; line-height: 1.6; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .875em; }
    p code, li code { padding: .1em .35em; background: var(--bg); border-radius: 4px; }
    .table-wrapper { max-width: 100%; margin: 1rem 0; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { width: 100%; border-collapse: collapse; }
    caption { margin-bottom: .5rem; color: #626874; text-align: left; }
    th, td { padding: 7px 12px; border: 1px solid var(--border); text-align: left; white-space: nowrap; }
    th { background: var(--bg); font-weight: 600; }
    mjx-container[jax="SVG"][display="true"] { max-width: 100%; margin: 1.25rem 0 !important; overflow-x: auto; overflow-y: hidden; padding: .25rem 0; }
    mjx-container[jax="SVG"] svg { max-width: none; }
    @media (max-width: 640px) {
      main { padding: 10px 10px 40px; }
      article { padding: 20px 16px; border: 0; border-radius: 0; }
      h1 { font-size: 1.625rem; }
      h2 { font-size: 1.25rem; }
    }
    @media print {
      body { background: white; }
      main { max-width: none; padding: 0; }
      article { padding: 0; border: 0; }
      pre, blockquote, tr { break-inside: avoid; }
      h1, h2, h3 { break-after: avoid; }
      a { color: inherit; text-decoration: none; }
    }
  `;

  async function buildHtml(options) {
    const article = options.article;
    await typeset(article);
    const clone = article.cloneNode(true);
    clone.querySelectorAll('script, iframe, object, embed').forEach((node) => node.remove());
    clone.querySelectorAll('*').forEach((node) => {
      [...node.attributes].forEach((attr) => {
        if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
      });
    });
    cleanLinks(clone);
    wrapTables(clone, options.tableLabel || 'Table');
    for (const image of clone.querySelectorAll('img')) await embedImage(image);
    const mathStyles = [...document.head.querySelectorAll('style')]
      .filter((style) => style.id.startsWith('MJX-') || style.textContent.includes('mjx-container'))
      .map((style) => style.textContent).join('\n');
    const lang = escapeHtml(options.lang || document.documentElement.lang || 'zh-CN');
    const title = escapeHtml(options.title || 'article');
    return '<!doctype html>\n<html lang="' + lang + '">\n<head>\n'
      + '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n'
      + '<meta name="color-scheme" content="light">\n<title>' + title + '</title>\n'
      + '<style>' + mathStyles + '\n' + EXPORT_CSS + '</style>\n</head>\n<body>\n<main>\n'
      + clone.outerHTML + '\n</main>\n</body>\n</html>\n';
  }

  function isCancellation(error) {
    return error && (error.name === 'AbortError' || error.message === 'export_cancelled');
  }

  async function saveWithPicker(fileName, build) {
    let handle;
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: fileName,
        startIn: 'documents',
        types: [{ description: 'HTML', accept: { 'text/html': ['.html'] } }],
      });
    } catch (e) {
      if (isCancellation(e)) return false;
      throw e;
    }
    const html = await build();
    const writable = await handle.createWritable();
    try {
      await writable.write(new Blob([html], { type: 'text/html;charset=utf-8' }));
      await writable.close();
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
    return true;
  }

  function download(fileName, html) {
    const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function shareOrDownload(fileName, title, html) {
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const file = new File([blob], fileName, { type: 'text/html' });
    if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
      try {
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title });
          return true;
        }
      } catch (e) {
        if (isCancellation(e)) return false;
      }
    }
    download(fileName, html);
    return true;
  }

  async function exportArticle(options) {
    const fileName = exportFileName(options.title);
    const build = () => buildHtml(options);
    const tauri = window.__TAURI__ && window.__TAURI__.core;
    if (tauri && typeof tauri.invoke === 'function') {
      const html = await build();
      return tauri.invoke('export_html', { fileName, html });
    }
    if (window.isSecureContext && typeof window.showSaveFilePicker === 'function') {
      return saveWithPicker(fileName, build);
    }
    const html = await build();
    return shareOrDownload(fileName, options.title, html);
  }

  window.LibryHtmlExport = { exportArticle, buildHtml, exportFileName, typeset };
})();
