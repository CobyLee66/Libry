/* Libry 离线库 — IndexedDB 封装 + 增量下载队列 + 离线写队列（outbox）。
   同一份文件在页面与 Service Worker 两个上下文使用（sw.js 经 importScripts 加载），
   因此不得引用 window/document，统一走 globalThis；DOMParser 只在页面侧的
   syncContent 内使用（SW 不会调用）。无构建、无外部依赖。

   数据模型（DB: libry-offline）：
   - docs   keyPath ['user','file'] → {user, file, hash, payload, size, fetched_at}
     payload 为 /api/offline/doc 的完整 JSON（服务端渲染 HTML，客户端不复刻渲染管线）
   - meta   keyPath 'key' → current-user / manifest-<user> 等单值记录
   - outbox keyPath 'id' 自增 → {id, op_id, url, method, body, ts, user}
     离线写操作；op_id 跨壳 origin 与服务器 origin 去重，恢复在线按序回放
   - assets keyPath ['user','path'] → {user, path, dataURL, saved_at}
     站内图片素材的 dataURL 副本：供壳内离线阅读器断网渲染（v2 新增） */
(function () {
  const DB_NAME = 'libry-offline';
  const DB_VERSION = 2;
  const ST_DOCS = 'docs';
  const ST_META = 'meta';
  const ST_OUTBOX = 'outbox';
  const ST_ASSETS = 'assets';
  const DOWNLOAD_CONCURRENCY = 3;  // 对服务器友好；移动端弱网下也不至于打满

  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      let settled = false;
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(ST_DOCS)) {
          db.createObjectStore(ST_DOCS, { keyPath: ['user', 'file'] });
        }
        if (!db.objectStoreNames.contains(ST_META)) {
          db.createObjectStore(ST_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(ST_OUTBOX)) {
          db.createObjectStore(ST_OUTBOX, { keyPath: 'id', autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(ST_ASSETS)) {
          db.createObjectStore(ST_ASSETS, { keyPath: ['user', 'path'] });
        }
      };
      req.onsuccess = () => {
        if (settled) { try { req.result.close(); } catch (e) { /* 已让位 */ } return; }
        settled = true;
        const db = req.result;
        // 旧版本上下文（如更新前的 Service Worker 代码）请求升级版本时主动让位，
        // 否则它持有的旧连接会把这里的新版本打开请求无限阻塞
        db.onversionchange = () => {
          try { db.close(); } catch (e) { /* 已关闭 */ }
          if (dbPromise === p) dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (settled) return;
        settled = true;
        dbPromise = null;
        reject(req.error);
      };
      // 阻塞可见化：旧连接不肯让位时不能让所有本地库操作静默挂起——
      // 超时报错并复位缓存，占用释放后下一次调用重试即自愈
      setTimeout(() => {
        if (settled) return;
        settled = true;
        dbPromise = null;
        try { if (req.result) req.result.close(); } catch (e) { /* 未就绪 */ }
        reject(new Error('idb_blocked'));
      }, 10000);
    });
    const p = dbPromise;
    return p;
  }

  function reqAsPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(store, key) {
    const db = await openDb();
    return reqAsPromise(db.transaction(store).objectStore(store).get(key));
  }

  async function idbPut(store, value) {
    const db = await openDb();
    return reqAsPromise(db.transaction(store, 'readwrite').objectStore(store).put(value));
  }

  async function idbDelete(store, key) {
    const db = await openDb();
    return reqAsPromise(db.transaction(store, 'readwrite').objectStore(store).delete(key));
  }

  async function idbGetAll(store, range) {
    const db = await openDb();
    return reqAsPromise(db.transaction(store).objectStore(store).getAll(range));
  }

  function userRange(user) {
    // file 路径不会包含 U+FFFF，bound 前闭后闭即覆盖该用户全部记录
    return IDBKeyRange.bound([user, ''], [user, '\uffff']);
  }

  /* Blob → dataURL：素材镜像到壳内离线阅读器时经 postMessage 传输用 */
  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  /* 从渲染 HTML 中提取站内素材路径（raw/assets/ 下，SW 的素材策略会顺手写缓存） */
  function extractAssetPaths(html) {
    if (!html || typeof DOMParser === 'undefined') return [];
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const out = new Set();
      doc.querySelectorAll('img[src]').forEach((img) => {
        try {
          const u = new URL(img.getAttribute('src'), location.origin + '/');
          if (u.origin === location.origin && u.pathname.startsWith('/raw/assets/')) {
            out.add(u.pathname + u.search);
          }
        } catch (e) { /* 非法 src 忽略 */ }
      });
      return [...out];
    } catch (e) {
      return [];
    }
  }

  function makeOperationId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function notifyOutboxChange() {
    if (typeof globalThis.dispatchEvent === 'function' && typeof Event === 'function') {
      globalThis.dispatchEvent(new Event('libry-outbox-change'));
    }
  }

  function normalizeBookmarkTags(tags) {
    const out = [];
    const seen = new Set();
    for (const raw of (Array.isArray(tags) ? tags : [])) {
      for (const part of String(raw).replace(/[，、]/g, ',').split(',')) {
        const tag = part.trim().slice(0, 40);
        if (tag && !seen.has(tag)) { seen.add(tag); out.push(tag); }
      }
    }
    return out;
  }

  function forEachMeta(snapshot, payloads, file, fn) {
    const seen = new Set();
    const items = snapshot && snapshot.docs && Array.isArray(snapshot.docs.items)
      ? snapshot.docs.items : [];
    for (const meta of [...items, ...payloads.map((p) => p && p.meta).filter(Boolean)]) {
      if (meta.file !== file || seen.has(meta)) continue;
      seen.add(meta);
      fn(meta);
    }
  }

  function snapshotDoc(snapshot, payloads, file) {
    const items = snapshot && snapshot.docs && Array.isArray(snapshot.docs.items)
      ? snapshot.docs.items : [];
    return items.find((d) => d.file === file)
      || (payloads.map((p) => p && p.meta).find((m) => m && m.file === file))
      || { file, title: file, tags: [] };
  }

  function refreshSnapshotDerived(snapshot) {
    if (!snapshot) return;
    const items = snapshot.docs && Array.isArray(snapshot.docs.items) ? snapshot.docs.items : [];
    const read = items.filter((d) => d.read).length;
    const fresh = items.filter((d) => d.is_new).length;
    if (snapshot.docs) {
      snapshot.docs.counts = { all: items.length, new: fresh, unread: items.length - read, read };
    }
    if (snapshot.meta) {
      snapshot.meta.stats = { total: items.length, unread: items.length - read, new: fresh };
    }
    if (snapshot.bookmarks) {
      const facet = {};
      for (const item of snapshot.bookmarks.items || []) {
        for (const tag of item.bookmark_tags || []) facet[tag] = (facet[tag] || 0) + 1;
      }
      snapshot.bookmarks.facet = facet;
      snapshot.bookmarks.total = (snapshot.bookmarks.items || []).length;
    }
    if (snapshot.marks) {
      for (const key of ['progress', 'marks']) {
        if (!Array.isArray(snapshot.marks[key])) snapshot.marks[key] = [];
        snapshot.marks[key].sort((a, b) =>
          String(b.pos_updated_at || '').localeCompare(String(a.pos_updated_at || '')));
      }
      if (snapshot.meta) {
        const latest = snapshot.marks.progress[0];
        snapshot.meta.continue_reading = latest
          ? { file: latest.file, title: latest.title, pct: latest.pct } : null;
      }
    }
  }

  /* 离线写操作的本地 reducer：同时更新状态快照与已下载正文 payload，让当前 UI、
     下次冷启动和壳内镜像看到同一份结果。只修改传入的普通对象，IndexedDB IO 在
     applyLocalWrite 中完成；独立导出便于无浏览器依赖地测试合并语义。 */
  function reduceLocalWrite(snapshot, payloads, entry) {
    const body = entry.body || {};
    const file = String(body.file || '');
    const path = entry.url.split('?')[0];
    const method = String(entry.method || 'GET').toUpperCase();
    const ts = entry.ts;
    let result = { ok: true };

    if (path === '/api/state/read' || path === '/api/state/unread') {
      const files = Array.isArray(body.files) ? body.files : [];
      const read = path.endsWith('/read');
      for (const f of files) {
        forEachMeta(snapshot, payloads, f, (meta) => {
          meta.read = read;
          meta.is_new = false;
        });
      }
      result = { ok: true, count: files.length };
    } else if (path === '/api/bookmarks') {
      const items = snapshot && snapshot.bookmarks
        ? (snapshot.bookmarks.items = snapshot.bookmarks.items || []) : null;
      let existing = items ? items.find((d) => d.file === file) : null;
      if (method === 'DELETE') {
        forEachMeta(snapshot, payloads, file, (meta) => { meta.bookmarked = false; });
        for (const p of payloads) if (p && p.meta && p.meta.file === file) p.bookmark_tags = [];
        if (items) snapshot.bookmarks.items = items.filter((d) => d.file !== file);
        result = { ok: true, bookmarked: false, removed: !!existing };
      } else {
        const tags = normalizeBookmarkTags(body.tags);
        forEachMeta(snapshot, payloads, file, (meta) => { meta.bookmarked = true; });
        for (const p of payloads) if (p && p.meta && p.meta.file === file) p.bookmark_tags = tags;
        if (items) {
          if (!existing) {
            existing = { ...snapshotDoc(snapshot, payloads, file) };
            items.unshift(existing);
          }
          existing.bookmarked = true;
          existing.bookmark_tags = tags;
          existing.added = existing.added || ts;
          existing.updated_at = ts;
        }
        result = method === 'PUT'
          ? { ok: true, bookmark_tags: tags }
          : { ok: true, bookmarked: true, bookmark_tags: tags,
              added: existing ? existing.added : ts };
      }
    } else if (path === '/api/visibility' && method === 'POST') {
      const visibility = body.visibility === 'personal' ? 'personal' : 'shared';
      const owner = visibility === 'personal' ? entry.user : '';
      forEachMeta(snapshot, payloads, file, (meta) => {
        meta.visibility = visibility;
        meta.owner = owner;
      });
      result = { ok: true, file, visibility, owner };
    } else if (path === '/api/marks') {
      const lists = snapshot && snapshot.marks ? snapshot.marks : null;
      if (lists) lists.marks = lists.marks || [];
      if (method === 'DELETE') {
        for (const p of payloads) if (p && p.meta && p.meta.file === file) p.marked = false;
        if (lists) lists.marks = lists.marks.filter((d) => d.file !== file);
        result = { ok: true, marked: false, removed: true };
      } else {
        const pct = Math.min(1, Math.max(0, Number(body.pct) || 0));
        const scroll = Math.max(0, Math.trunc(Number(body.scroll) || 0));
        for (const p of payloads) if (p && p.meta && p.meta.file === file) p.marked = true;
        if (lists) {
          const mark = { ...snapshotDoc(snapshot, payloads, file), pct, scroll, pos_updated_at: ts };
          lists.marks = [mark, ...lists.marks.filter((d) => d.file !== file)];
        }
        result = { ok: true, marked: true, updated_at: ts };
      }
    } else if (path === '/api/state/progress') {
      const lists = snapshot && snapshot.marks ? snapshot.marks : null;
      if (lists) lists.progress = lists.progress || [];
      const remove = method === 'DELETE' || Number(body.pct) >= 0.98;
      if (remove) {
        for (const p of payloads) if (p && p.meta && p.meta.file === file) p.progress = null;
        if (lists) lists.progress = lists.progress.filter((d) => d.file !== file);
      } else if (method === 'POST') {
        const pct = Math.min(1, Math.max(0, Number(body.pct) || 0));
        const scroll = Math.max(0, Math.trunc(Number(body.scroll) || 0));
        for (const p of payloads) {
          if (p && p.meta && p.meta.file === file) {
            p.progress = { pct, scroll, updated_at: ts };
          }
        }
        if (lists) {
          const progress = { ...snapshotDoc(snapshot, payloads, file), pct, scroll, pos_updated_at: ts };
          lists.progress = [progress, ...lists.progress.filter((d) => d.file !== file)];
        }
      }
    } else if (path === '/api/deletions') {
      forEachMeta(snapshot, payloads, file, (meta) => { meta.marked_deleted = method !== 'DELETE'; });
    }

    refreshSnapshotDerived(snapshot);
    return { status: 200, body: result };
  }

  const API = {
    /* ---------------- 当前用户（页面登录后写入；SW 缓存/回放时读取） ---------------- */

    async setCurrentUser(user) {
      if (user) await idbPut(ST_META, { key: 'current-user', value: user });
      else await idbDelete(ST_META, 'current-user');
    },

    async currentUser() {
      const r = await idbGet(ST_META, 'current-user');
      return r ? r.value : '';
    },

    /* ---------------- 离线文档库 ---------------- */

    async saveDoc(user, file, hash, payload) {
      const size = JSON.stringify(payload).length;
      await idbPut(ST_DOCS, {
        user, file, hash: hash || '', payload, size,
        fetched_at: new Date().toISOString(),
      });
    },

    async getDoc(user, file) {
      const r = await idbGet(ST_DOCS, [user, file]);
      return r || null;
    },

    async deleteDoc(user, file) {
      await idbDelete(ST_DOCS, [user, file]);
    },

    async listDocs(user) {
      return idbGetAll(ST_DOCS, userRange(user));
    },

    async dropDocs(user) {
      const db = await openDb();
      const keys = await reqAsPromise(
        db.transaction(ST_DOCS).objectStore(ST_DOCS).getAllKeys(userRange(user)));
      if (!keys.length) return;
      const t = db.transaction(ST_DOCS, 'readwrite');
      const s = t.objectStore(ST_DOCS);
      keys.forEach((k) => s.delete(k));
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    },

    async docStats(user) {
      const rows = await this.listDocs(user);
      return {
        count: rows.length,
        bytes: rows.reduce((a, r) => a + (r.size || 0), 0),
      };
    },

    /* ---------------- 素材镜像（壳内离线阅读器断网渲染图片用） ---------------- */

    async saveAsset(user, path, dataURL) {
      await idbPut(ST_ASSETS, { user, path, dataURL, saved_at: new Date().toISOString() });
    },

    async getAsset(user, path) {
      const r = await idbGet(ST_ASSETS, [user, path]);
      return r ? r.dataURL : null;
    },

    async dropAssets(user) {
      const db = await openDb();
      const keys = await reqAsPromise(
        db.transaction(ST_ASSETS).objectStore(ST_ASSETS).getAllKeys(userRange(user)));
      if (!keys.length) return;
      const t = db.transaction(ST_ASSETS, 'readwrite');
      const s = t.objectStore(ST_ASSETS);
      keys.forEach((k) => s.delete(k));
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    },

    /* 空间真实回收：LevelDB 删除行不会缩文件（占用数字长期不回落），
       只有整库删除才能立即释放。安全门槛：没有其他账户的数据、且 outbox
       为空（无待同步写入）时才允许整库删除；返回 true 表示已整库删除。 */
    async destroyIfOnlyUser(user) {
      const db = await openDb();
      const allDocs = await idbGetAll(ST_DOCS);
      if (allDocs.some((r) => r.user !== user)) return false;
      const allOutbox = await idbGetAll(ST_OUTBOX);
      if (allOutbox.length) return false;
      if (dbPromise) {
        try { (await dbPromise).close(); } catch (e) { /* 已关闭 */ }
        dbPromise = null;
      }
      return await new Promise((resolve) => {
        const req = indexedDB.deleteDatabase(DB_NAME);
        // 阻塞时放弃整库删除（行级删除已生效，占用待惰性回收）
        const timer = setTimeout(() => resolve(false), 8000);
        req.onsuccess = () => { clearTimeout(timer); resolve(true); };
        req.onerror = () => { clearTimeout(timer); resolve(false); };
        req.onblocked = () => { /* 等 versionchange 让位；超时兜底 */ };
      });
    },

    /* ---------------- 清单快照（上次同步的服务器状态） ---------------- */

    async saveManifest(user, manifest) {
      const key = 'manifest-' + user;
      if (manifest) await idbPut(ST_META, { key, value: manifest });
      else await idbDelete(ST_META, key);
    },

    async getManifest(user) {
      const r = await idbGet(ST_META, 'manifest-' + user);
      return r ? r.value : null;
    },

    /* ---------------- 本地模式状态快照（完整 UI 垫片的数据源） ---------------- */

    async saveSnapshot(user, snapshot) {
      const key = 'snapshot-' + user;
      if (snapshot) await idbPut(ST_META, { key, value: snapshot });
      else await idbDelete(ST_META, key);
    },

    async getSnapshot(user) {
      const r = await idbGet(ST_META, 'snapshot-' + user);
      return r ? r.value : null;
    },

    /* ---------------- 内容增量下载（页面上下文调用） ---------------- */

    async syncContent(user, opts = {}) {
      const onProgress = opts.onProgress || (() => {});
      // onAsset(path, dataURL)：抓到的站内素材交给调用方（镜像到壳内离线阅读器用）；
      // 未提供时仅预热 HTTP 缓存（在线 SW 的素材策略会顺手写缓存）
      const onAsset = opts.onAsset || null;
      const signal = opts.signal || null;
      const check = () => { if (signal && signal.aborted) throw new Error('aborted'); };
      check();

      let fatal = null;
      let done = 0;
      let total = 0;
      const emit = (ctx) => {
        onProgress({ done, total, file: (ctx && ctx.file) || '' });
      };

      let res;
      try {
        res = await fetch('/api/offline/manifest', { cache: 'no-store' });
      } catch (e) {
        if (e.message === 'aborted') throw e;
        throw new Error('network_failed');
      }
      if (res.status === 401) throw new Error('auth_required');
      if (!res.ok) throw new Error('manifest_failed');
      let manifest;
      try { manifest = await res.json(); } catch (e) { throw new Error('manifest_failed'); }
      const serverDocs = manifest.docs || {};

      const existing = await this.listDocs(user);
      const removed = existing.filter((r) => !serverDocs[r.file]).map((r) => r.file);
      for (const file of removed) await this.deleteDoc(user, file);

      const toFetch = [];
      for (const [file, info] of Object.entries(serverDocs)) {
        const local = existing.find((r) => r.file === file);
        // 本地无、hash 不同、或 hash 为空（访问即缓存的记录未验证过清单）都需要拉取
        if (!local || !local.hash || local.hash !== info.hash) {
          toFetch.push({ file, hash: info.hash });
        }
      }

      const failed = [];
      total = toFetch.length;
      emit({ file: '' });
      let cursor = 0;
      const worker = async () => {
        while (cursor < toFetch.length) {
          if (fatal) break;
          check();
          const job = toFetch[cursor++];
          const ctx = { file: job.file };
          try {
            const r = await fetch(
              '/api/offline/doc?file=' + encodeURIComponent(job.file), { cache: 'no-store' });
            if (r.status === 401) throw new Error('auth_required');
            if (!r.ok) throw new Error('doc_fetch_failed');
            const payload = await r.json();
            await this.saveDoc(user, job.file, job.hash, payload);
            for (const asset of extractAssetPaths(payload.html || '')) {
              check();
              if (onAsset) {
                // 素材镜像：读成 dataURL 交给调用方；失败退化为仅预热缓存
                try {
                  const imgRes = await fetch(asset, { cache: 'no-store' });
                  if (imgRes.ok) {
                    await onAsset(asset, await blobToDataURL(await imgRes.blob()));
                    continue;
                  }
                } catch (e) { /* 网络瞬断：走下方预热兜底 */ }
              }
              await fetch(asset).catch(() => { /* 素材缺失离线时显示裂图，不阻塞 */ });
            }
          } catch (e) {
            if (signal && signal.aborted) { fatal = fatal || new Error('aborted'); break; }
            if (e.message === 'auth_required') {
              fatal = fatal || e;
              break;
            }
            failed.push(job.file);  // 单篇失败不拖垮整库，结果里上报
          }
          done++;
          emit(ctx);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, toFetch.length) }, worker));
      if (fatal) throw fatal;

      await this.saveManifest(user, manifest);
      return {
        downloaded: done - failed.length,
        failed,
        removed: removed.length,
        total: Object.keys(serverDocs).length,
        generated_at: manifest.generated_at,
      };
    },

    /* ---------------- 离线写队列（outbox）与本地状态 ---------------- */

    /* 将一次离线变更同时落到快照和正文缓存。payload 与在线 /api/doc 同构，
       因而当前页面与下次离线冷启动都直接消费更新后的状态。 */
    async applyLocalWrite(user, entry, snapshot) {
      const body = entry.body || {};
      const files = Array.isArray(body.files) ? body.files : (body.file ? [body.file] : []);
      const rows = [];
      for (const file of files) {
        const rec = await this.getDoc(user, file).catch(() => null);
        if (rec) rows.push(rec);
      }
      const payloads = rows.map((r) => r.payload).filter(Boolean);
      const result = reduceLocalWrite(snapshot, payloads, { ...entry, user });
      for (const rec of rows) await this.saveDoc(user, rec.file, rec.hash, rec.payload);
      if (snapshot) await this.saveSnapshot(user, snapshot);
      return result;
    },

    async queueWrite(entry, snapshot) {
      entry.user = entry.user || '';
      entry.ts = entry.ts || new Date().toISOString();
      const localSnapshot = snapshot === undefined
        ? await this.getSnapshot(entry.user).catch(() => null) : snapshot;
      await this.enqueueWrite(entry);
      return this.applyLocalWrite(entry.user, entry, localSnapshot);
    },

    async enqueueWrite(entry) {
      entry.user = entry.user || '';
      entry.op_id = entry.op_id || makeOperationId();
      // 阅读进度是高频 LWW 写：同一文档的待回放条目只保留最新一条。
      if (entry.url === '/api/state/progress') {
        const all = await idbGetAll(ST_OUTBOX);
        const file = entry.body && entry.body.file;
        const prev = all.find((e) => e.url === entry.url && e.user === entry.user
          && (!file || (e.body && e.body.file === file)));
        if (prev) {
          prev.body = entry.body;
          prev.ts = entry.ts;
          prev.method = entry.method;
          prev.op_id = entry.op_id;
          const key = await idbPut(ST_OUTBOX, prev);
          notifyOutboxChange();
          return key;
        }
      }
      const key = await idbPut(ST_OUTBOX, entry);
      notifyOutboxChange();
      return key;
    },

    async listOutbox(user) {
      const all = await idbGetAll(ST_OUTBOX);
      const mine = all.filter((e) => !user || e.user === user).sort((a, b) => a.id - b.id);
      // 旧版本条目补稳定操作 ID，供壳 → 服务器 origin 交接去重。
      for (const item of mine) {
        if (!item.op_id) {
          item.op_id = makeOperationId();
          await idbPut(ST_OUTBOX, item);
        }
      }
      return mine;
    },

    async importOutbox(user, items) {
      const existing = await this.listOutbox(user);
      const seen = new Set(existing.map((e) => e.op_id));
      let imported = 0;
      for (const source of items || []) {
        if (!source || source.user !== user || !source.url || !source.method) continue;
        if (source.op_id && seen.has(source.op_id)) continue;
        const entry = {
          op_id: source.op_id || makeOperationId(),
          url: source.url,
          method: source.method,
          body: source.body || {},
          ts: source.ts || new Date().toISOString(),
          user,
        };
        await this.enqueueWrite(entry);
        seen.add(entry.op_id);
        imported++;
      }
      return imported;
    },

    async deleteOutboxBatch(user, ids) {
      const doomed = new Set(ids || []);
      const mine = await this.listOutbox(user);
      for (const item of mine) {
        if (doomed.has(item.id)) await idbDelete(ST_OUTBOX, item.id);
      }
      notifyOutboxChange();
    },

    async outboxCount(user) {
      const all = await idbGetAll(ST_OUTBOX);
      return all.filter((e) => !user || !e.user || e.user === user).length;
    },

    async clearOutbox(user) {
      const all = await idbGetAll(ST_OUTBOX);
      const doomed = all.filter((e) => !user || e.user === user);
      for (const e of doomed) await idbDelete(ST_OUTBOX, e.id);
      notifyOutboxChange();
    },

    /* 按入队顺序逐条回放当前用户的离线写；401 停下等重登录，429/5xx/断网留待下轮。
       fetchItem(item) 由调用方注入（app.js 负责给 LWW 端点注入 updated_at）。 */
    async replayOutbox(user, fetchItem) {
      const mine = await this.listOutbox(user);
      let replayed = 0;
      const result = { replayed, remaining: mine.length, auth_expired: false, stalled: false };
      for (const item of mine) {
        try {
          const res = await fetchItem(item);
          if (res.status === 401) { result.auth_expired = true; break; }
          if (res.ok || res.status === 404) {  // 404 = 目标文档已不存在，回放无意义，出队
            await idbDelete(ST_OUTBOX, item.id);
            replayed++;
          } else {
            result.stalled = true;  // 429/5xx：保留队列，等下次在线事件重试
            break;
          }
        } catch (e) {
          result.stalled = true;  // 网络再次不可达
          break;
        }
      }
      result.replayed = replayed;
      result.remaining = await this.outboxCount(user);
      if (replayed) notifyOutboxChange();
      return result;
    },

    /* 供页面侧镜像流程从 payload 提取素材路径（sw.js 的 docStrategy 亦内部使用） */
    extractAssetPaths,
    reduceLocalWrite,
  };

  globalThis.LibryOffline = API;
})();
