import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

import * as inputTransform from '../../src/air-platform/input-transform.mjs';
import * as glStateGuard from '../../src/air-platform/gl-state-guard.mjs';
import * as glyphRasterizer from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import * as scriptLoader from '../../src/air-platform/browser-script-loader.mjs';
import * as browserHost from '../../src/air-platform/browser-host.mjs';

const platform = {
  ...inputTransform,
  ...glStateGuard,
  ...glyphRasterizer,
  ...scriptLoader,
  ...browserHost,
};

const root = new URL('../../', import.meta.url);
const LEGACY_PATH = new URL('src/air-platform/hit-test.mjs', root);
const INDEX_PATH = new URL('src/air-platform/index.mjs', root);

test('legacy air-platform hit-test module is retired from the source tree', () => {
  assert.equal(existsSync(LEGACY_PATH), false, 'src/air-platform/hit-test.mjs must stay deleted');
});

test('air-platform modules no longer export legacy hit-test symbols and the index barrel is retired', () => {
  assert.equal(existsSync(INDEX_PATH), false, 'src/air-platform/index.mjs barrel must stay deleted');
  for (const name of ['hitTest', 'buildEventPath', 'normalizeRect', 'rectContainsPoint', 'intersectRects']) {
    assert.equal(name in platform, false, `${name} must not be exported from air-platform modules`);
  }
});

test('air-platform modules keep the surviving browser shell exports', () => {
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
  assert.ok(files.length >= 5, 'air-platform sources unexpectedly missing');
  for (const file of files) {
    const text = readFileSync(new URL(file, dir), 'utf8');
    assert.equal(/hit-test\.mjs/.test(text), false, `${file} still references legacy hit-test.mjs`);
  }
});
