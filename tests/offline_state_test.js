const test = require('node:test');
const assert = require('node:assert/strict');

require('../libry/static/offline.js');

const FILE = 'wiki/concepts/offline.md';
const TS = '2026-12-01T01:02:03.000Z';

function fixture() {
  const meta = {
    file: FILE, title: 'Offline', type: 'concepts', tags: ['知识'],
    created: '2026-01-01', updated: '2026-01-02',
    read: false, is_new: true, bookmarked: false,
    visibility: 'shared', owner: '', can_toggle: true,
  };
  const snapshot = {
    docs: { items: [{ ...meta }], counts: {} },
    meta: { stats: {}, continue_reading: null },
    bookmarks: { items: [], facet: {}, total: 0 },
    marks: { progress: [], marks: [] },
  };
  const payload = { meta: { ...meta }, bookmark_tags: [], marked: false, progress: null };
  return { snapshot, payload };
}

function write(fixture, url, method, body, ts = TS) {
  return globalThis.LibryOffline.reduceLocalWrite(
    fixture.snapshot, [fixture.payload], { url, method, body, ts, user: 'alice' });
}

test('read/unread updates document, snapshot and all derived counts', () => {
  const f = fixture();
  let result = write(f, '/api/state/read', 'POST', { files: [FILE] });
  assert.deepEqual(result.body, { ok: true, count: 1 });
  assert.equal(f.snapshot.docs.items[0].read, true);
  assert.equal(f.snapshot.docs.items[0].is_new, false);
  assert.equal(f.payload.meta.read, true);
  assert.deepEqual(f.snapshot.docs.counts, { all: 1, new: 0, unread: 0, read: 1 });
  assert.deepEqual(f.snapshot.meta.stats, { total: 1, unread: 0, new: 0 });

  write(f, '/api/state/unread', 'POST', { files: [FILE] });
  assert.equal(f.snapshot.docs.items[0].read, false);
  assert.equal(f.payload.meta.read, false);
  assert.deepEqual(f.snapshot.docs.counts, { all: 1, new: 0, unread: 1, read: 0 });
});

test('favorite add, tag edit and remove stay consistent in list and reader', () => {
  const f = fixture();
  let result = write(f, '/api/bookmarks', 'POST', { file: FILE, tags: ['稍后读'] });
  assert.equal(result.body.bookmarked, true);
  assert.equal(result.body.added, TS);
  assert.equal(f.snapshot.bookmarks.items.length, 1);
  assert.deepEqual(f.snapshot.bookmarks.facet, { '稍后读': 1 });
  assert.deepEqual(f.payload.bookmark_tags, ['稍后读']);
  assert.equal(f.payload.meta.bookmarked, true);

  result = write(f, '/api/bookmarks', 'PUT', { file: FILE, tags: ['重点，稍后读、重点'] });
  assert.deepEqual(result.body.bookmark_tags, ['重点', '稍后读']);
  assert.deepEqual(f.snapshot.bookmarks.items[0].bookmark_tags, ['重点', '稍后读']);
  assert.deepEqual(f.snapshot.bookmarks.facet, { '重点': 1, '稍后读': 1 });
  assert.equal(f.snapshot.bookmarks.items[0].added, TS);

  write(f, '/api/bookmarks', 'DELETE', { file: FILE });
  assert.equal(f.snapshot.bookmarks.items.length, 0);
  assert.equal(f.snapshot.bookmarks.total, 0);
  assert.deepEqual(f.snapshot.bookmarks.facet, {});
  assert.equal(f.payload.meta.bookmarked, false);
  assert.deepEqual(f.payload.bookmark_tags, []);
});

test('visibility toggle preserves personal owner and clears it when shared', () => {
  const f = fixture();
  let result = write(f, '/api/visibility', 'POST', { file: FILE, visibility: 'personal' });
  assert.equal(result.body.owner, 'alice');
  assert.equal(f.snapshot.docs.items[0].visibility, 'personal');
  assert.equal(f.payload.meta.owner, 'alice');

  result = write(f, '/api/visibility', 'POST', { file: FILE, visibility: 'shared' });
  assert.equal(result.body.owner, '');
  assert.equal(f.snapshot.docs.items[0].visibility, 'shared');
  assert.equal(f.payload.meta.owner, '');
});

test('position bookmark and progress support update, removal and completion', () => {
  const f = fixture();
  write(f, '/api/marks', 'POST', { file: FILE, scroll: 120, pct: 0.25 });
  assert.equal(f.payload.marked, true);
  assert.equal(f.snapshot.marks.marks.length, 1);
  assert.equal(f.snapshot.marks.marks[0].pct, 0.25);
  assert.equal(f.snapshot.marks.marks[0].pos_updated_at, TS);

  write(f, '/api/marks', 'POST', { file: FILE, scroll: 360, pct: 0.5 });
  assert.equal(f.snapshot.marks.marks.length, 1);
  assert.equal(f.snapshot.marks.marks[0].scroll, 360);

  write(f, '/api/state/progress', 'POST', { file: FILE, scroll: 360, pct: 0.5 });
  assert.deepEqual(f.payload.progress, { scroll: 360, pct: 0.5, updated_at: TS });
  assert.deepEqual(f.snapshot.meta.continue_reading, { file: FILE, title: 'Offline', pct: 0.5 });

  write(f, '/api/state/progress', 'POST', { file: FILE, scroll: 800, pct: 0.99 });
  assert.equal(f.payload.progress, null);
  assert.equal(f.snapshot.marks.progress.length, 0);
  assert.equal(f.snapshot.meta.continue_reading, null);

  write(f, '/api/marks', 'DELETE', { file: FILE });
  assert.equal(f.payload.marked, false);
  assert.equal(f.snapshot.marks.marks.length, 0);
});
