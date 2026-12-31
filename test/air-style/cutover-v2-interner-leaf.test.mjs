import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createSideTables,
  getStyleRecordV2Interner,
  styleRecordV2TablesState,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const CORE_URL = new URL('../../src/air-contracts/style-side-tables-core.mjs', import.meta.url);
const EMIT_URL = new URL('../../src/air-style/style-record-v2-emit.mjs', import.meta.url);
const RUST_STYLE_URL = new URL('../../crates/audit-layout-kernel/src/style.rs', import.meta.url);

const IMPORTER_URLS = [
  new URL('../../src/air-assembly/layout-options.mjs', import.meta.url),
  new URL('../../src/air-assembly/pseudo-elements.mjs', import.meta.url),
  new URL('../../src/air-layout/rust-layout.mjs', import.meta.url),
  new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url),
  new URL('../../src/air-runtime/style-record-v2-normalize.mjs', import.meta.url),
  new URL('../../src/air-webhost/computed-style.mjs', import.meta.url),
];

const EXPECTED_PAINT_WORDS = {
  BORDER_STYLE: 86,
  VISIBILITY: 87,
  POINTER_EVENTS: 88,
  BACKGROUND_COLOR_R: 89,
  BACKGROUND_COLOR_G: 90,
  BACKGROUND_COLOR_B: 91,
  BACKGROUND_COLOR_A: 92,
  COLOR_R: 93,
  COLOR_G: 94,
  COLOR_B: 95,
  COLOR_A: 96,
  BORDER_COLOR_R: 97,
  BORDER_COLOR_G: 98,
  BORDER_COLOR_B: 99,
  BORDER_COLOR_A: 100,
  BORDER_RADIUS_TOP_LEFT: 101,
  BORDER_RADIUS_TOP_RIGHT: 102,
  BORDER_RADIUS_BOTTOM_RIGHT: 103,
  BORDER_RADIUS_BOTTOM_LEFT: 104,
  LETTER_SPACING: 105,
  FONT_WEIGHT: 106,
  TEXT_TRANSFORM: 107,
};

const INTERNER_KEYS = ['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames'];

test('emit re-exports the exact same STYLE_V2_PAINT_WORD object and getStyleRecordV2Interner function as core', async () => {
  const [coreMod, emitMod] = await Promise.all([
    import(CORE_URL.href),
    import(EMIT_URL.href),
  ]);
  assert.equal(emitMod.STYLE_V2_PAINT_WORD, coreMod.STYLE_V2_PAINT_WORD);
  assert.equal(emitMod.STYLE_V2_PAINT_WORD, STYLE_V2_PAINT_WORD);
  assert.equal(emitMod.getStyleRecordV2Interner, coreMod.getStyleRecordV2Interner);
  assert.equal(emitMod.getStyleRecordV2Interner, getStyleRecordV2Interner);
});

test('interner accessor validates input and shares one per-container Map set between core and emit path', async () => {
  const coreMod = await import(CORE_URL.href);
  const emitMod = await import(EMIT_URL.href);

  for (const bad of [null, undefined, 0, 'tables']) {
    assert.throws(() => coreMod.getStyleRecordV2Interner(bad), TypeError);
    assert.throws(() => emitMod.getStyleRecordV2Interner(bad), TypeError);
  }

  const t1 = createSideTables();
  const t2 = createSideTables();
  const i1 = getStyleRecordV2Interner(t1);
  const i2 = getStyleRecordV2Interner(t2);

  assert.equal(getStyleRecordV2Interner(t1), i1);
  assert.equal(styleRecordV2TablesState(t1), i1);
  assert.notEqual(i1, i2);
  assert.deepEqual(Object.keys(i1).sort(), [...INTERNER_KEYS].sort());
  for (const key of INTERNER_KEYS) {
    assert.ok(i1[key] instanceof Map, `${key} is a Map`);
    assert.ok(i2[key] instanceof Map, `${key} on t2 is a Map`);
    assert.equal(i1[key].size, 0);
    assert.equal(i2[key].size, 0);
  }

  const ctx1 = emitMod.createStyleRecordV2EmitContext({ tables: t1 });
  const bag1 = emitMod.createComputedFieldBag();
  bag1.fontFamily = 'M569SharedFamily';
  bag1.image = 'https://example.com/m569-image.png';
  const words1 = emitMod.buildStyleRecordV2FromComputed(bag1, ctx1);
  assert.ok(words1 instanceof Uint32Array);
  assert.equal(words1.length, 128);

  assert.equal(i1.fontFamilies.get('M569SharedFamily'), 1);
  assert.equal(i1.resources.get('https://example.com/m569-image.png'), 1);
  assert.equal(emitMod.getStyleRecordV2Interner(t1), i1);
  assert.equal(emitMod.getStyleRecordV2Interner(t1).fontFamilies, i1.fontFamilies);
  assert.equal(emitMod.getStyleRecordV2Interner(t1).resources, i1.resources);

  const bag2 = emitMod.createComputedFieldBag();
  bag2.fontFamily = 'M569SharedFamily';
  bag2.image = 'https://example.com/m569-image.png';
  emitMod.buildStyleRecordV2FromComputed(bag2, ctx1);
  assert.equal(i1.fontFamilies.size, 1, 'existing interned id is reused, not duplicated');
  assert.equal(i1.resources.size, 1, 'existing resource id is reused, not duplicated');

  for (const key of INTERNER_KEYS) {
    assert.equal(i2[key].size, 0, `t2 ${key} stays untouched`);
  }
});

test('STYLE_V2_PAINT_WORD has the exact 20 Rust TYPED_STYLE_WORD_* entries', () => {
  assert.ok(Object.isFrozen(STYLE_V2_PAINT_WORD));
  assert.deepEqual(STYLE_V2_PAINT_WORD, EXPECTED_PAINT_WORDS);
  assert.deepEqual(Object.keys(STYLE_V2_PAINT_WORD).sort(), Object.keys(EXPECTED_PAINT_WORDS).sort());
  for (const [key, value] of Object.entries(EXPECTED_PAINT_WORDS)) {
    assert.equal(typeof STYLE_V2_PAINT_WORD[key], 'number');
  }

  const rustSource = readFileSync(RUST_STYLE_URL, 'utf8');
  for (const [key, value] of Object.entries(EXPECTED_PAINT_WORDS)) {
    const match = rustSource.match(new RegExp(`pub const TYPED_STYLE_WORD_${key}: usize = (\\d+);`));
    assert.ok(match, `Rust TYPED_STYLE_WORD_${key} constant found`);
    assert.equal(STYLE_V2_PAINT_WORD[key], Number(match[1]), `STYLE_V2_PAINT_WORD.${key} matches Rust`);
    assert.equal(STYLE_V2_PAINT_WORD[key], value);
  }
});

test('all 6 former importers have zero style-record-v2-emit.mjs imports and a single style-side-tables-core import', () => {
  for (const url of IMPORTER_URLS) {
    const source = readFileSync(url, 'utf8');
    const label = url.pathname.split('/').pop();
    assert.ok(!source.includes('style-record-v2-emit'), `${label} has zero references to style-record-v2-emit`);
    const fromCore = source.match(/from\s+['"][^'"]*style-side-tables-core\.mjs['"]/g) || [];
    assert.equal(fromCore.length, 1, `${label} has exactly one style-side-tables-core.mjs import`);
  }
});

test('all 6 importer modules dynamically import with non-empty named exports', async () => {
  for (const url of IMPORTER_URLS) {
    const mod = await import(url.href);
    assert.ok(Object.keys(mod).length > 0, `${url.pathname} exports names`);
  }
});
