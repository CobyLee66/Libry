const test = require('node:test');
const assert = require('node:assert/strict');

global.window = globalThis;
require('../libry/static/export.js');

const { exportFileName } = globalThis.LibryHtmlExport;

test('export filename keeps Unicode and appends html', () => {
  assert.equal(exportFileName('贝叶斯更新：从观察到判断'), '贝叶斯更新：从观察到判断.html');
  assert.equal(exportFileName('Already.HTML'), 'Already.html');
});

test('export filename removes paths, controls and trailing dots', () => {
  assert.equal(exportFileName('../../a/b\\c:*?"<>|'), '.._.._a_b_c_______.html');
  assert.equal(exportFileName('name\u0000.  '), 'name_.html');
  assert.equal(exportFileName(''), 'article.html');
});

test('export filename bounds long titles', () => {
  const name = exportFileName('长'.repeat(200));
  assert.equal(name, '长'.repeat(120) + '.html');
});
