import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { INITIAL_TREE_JSON, STYLE_KEYS } from '../../tools/air-dom-stress-fuzz/sequence-gen.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..', '..');
const FIXTURE_DIR = path.join(ROOT, 'tools', 'air-dom-stress-fuzz', 'fixture');

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

test('fixture: app.js embeds INITIAL_TREE_JSON byte-identically to sequence-gen', () => {
  const app = readFixture('app.js');
  const m = /var INITIAL_TREE = (\[.*?\]);\n/.exec(app);
  assert.ok(m, 'INITIAL_TREE declaration found in app.js');
  assert.equal(JSON.stringify(JSON.parse(m[1])), INITIAL_TREE_JSON);
});

test('fixture: app.js embeds the same 16 STYLE_KEYS as sequence-gen', () => {
  const app = readFixture('app.js');
  const m = /var STYLE_KEYS = (\[.*?\]);/.exec(app);
  assert.ok(m, 'STYLE_KEYS declaration found');
  assert.deepEqual(JSON.parse(m[1]), [...STYLE_KEYS]);
});

test('fixture: browser-side app.js has no node: imports and no TextEncoder/TextDecoder', () => {
  const app = readFixture('app.js');
  assert.equal(/\bnode:/.test(app), false);
  assert.equal(/TextEncoder|TextDecoder/.test(app), false);
  assert.equal(/import\s+Rx/.test(app), false);
});

test('fixture: index.html loads external app.js script and styles.css, no inline scripts', () => {
  const html = readFixture('index.html');
  assert.match(html, /<script src="app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="styles\.css">/);
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/.test(html), false, 'no inline scripts');
});

test('fixture: app.js exposes the __fuzz* API surface and emits the bind line', () => {
  const app = readFixture('app.js');
  for (const fn of ['__fuzzReset', '__fuzzLoadSteps', '__fuzzRunRange', '__fuzzCollect', '__fuzzRunBatches', '__fuzzPing']) {
    assert.ok(app.includes(`win.${fn}`), `binding for ${fn}`);
  }
  assert.ok(app.includes("console.info('__DOMFUZZ_BIND__'"));
});

test('fixture: styles.css defines every c-* class and c-office base reset', () => {
  const css = readFixture('styles.css');
  for (const cls of ['c-red', 'c-wide', 'c-flex-col', 'c-pad', 'c-hide', 'c-border', 'c-rounded', 'c-abs', 'c-op']) {
    assert.ok(css.includes(`.${cls}`), `missing .${cls}`);
  }
  assert.ok(css.includes('font-family: DengXian'));
  assert.ok(css.includes('#fuzz-root'));
  assert.ok(css.includes('width: 720px'));
});
