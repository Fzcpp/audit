import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import * as platform from '../../src/air-platform/index.mjs';

const root = new URL('../../', import.meta.url);
const LEGACY_PATH = new URL('src/air-platform/hit-test.mjs', root);

test('legacy air-platform hit-test module is retired from the source tree', () => {
  assert.equal(existsSync(LEGACY_PATH), false, 'src/air-platform/hit-test.mjs must stay deleted');
});

test('air-platform barrel no longer re-exports legacy hit-test symbols', () => {
  for (const name of ['hitTest', 'buildEventPath', 'normalizeRect', 'rectContainsPoint', 'intersectRects']) {
    assert.equal(name in platform, false, `${name} must not be exported from air-platform/index.mjs`);
  }
  const indexSource = readFileSync(new URL('src/air-platform/index.mjs', root), 'utf8');
  assert.equal(/hit-test/.test(indexSource), false, 'index.mjs must not reference hit-test.mjs');
});

test('air-platform barrel keeps the surviving browser shell exports', () => {
  for (const name of [
    'createBrowserHost',
    'createGlStateGuard',
    'createGlyphRasterizer',
    'loadScriptsSequentially',
    'normalizePointerLike',
  ]) {
    assert.equal(typeof platform[name], 'function', `missing platform export ${name}`);
  }
});

test('air-platform sources contain zero references to the legacy hit-test module', () => {
  const dir = new URL('src/air-platform/', root);
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 6, 'air-platform sources unexpectedly missing');
  for (const file of files) {
    const text = readFileSync(new URL(file, dir), 'utf8');
    assert.equal(/hit-test\.mjs/.test(text), false, `${file} still references legacy hit-test.mjs`);
  }
});
