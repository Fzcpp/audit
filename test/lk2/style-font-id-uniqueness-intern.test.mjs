// M1350 uniqueness + collision-safe interning for src/lk2/style-font-id.mjs.
// computeFontMetricsId() is a 32-bit FNV-1a over the canonical L2FS1 key, so
// distinct descriptors must get distinct keys, and the intern layer must key
// by the full canonical string rather than the short hash so colliding
// hashes never merge two different fonts into one record. Synthetically
// forced hash collisions prove the resolution path; the >2000-combination
// sweep proves key injectivity on real descriptors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeFontMetricsId,
  computeFontMetricsKey,
  createFontMetricsInterner,
  defaultFontMetricsInterner,
  internFontMetricsKey,
  internFontMetricsStyle,
  lookupFontMetricsKey,
} from '../../src/lk2/style-font-id.mjs';

test('distinct named descriptors get distinct keys and distinct FNV ids', () => {
  const cases = [
    ['baseline', {}],
    ['family Arial', { fontFamily: 'Arial' }],
    ['family Times New Roman', { fontFamily: 'Times New Roman' }],
    ['family serif', { fontFamily: 'serif' }],
    ['family monospace', { fontFamily: 'monospace' }],
    ['size 14px', { fontSize: '14px' }],
    ['size 16px', { fontSize: '16px' }],
    ['size 20px', { fontSize: '20px' }],
    ['weight 400', { fontWeight: '400' }],
    ['weight 700', { fontWeight: '700' }],
    ['style italic', { fontStyle: 'italic' }],
    ['style normal', { fontStyle: 'normal' }],
    ['style oblique', { fontStyle: 'oblique' }],
    ['stretch 75%', { fontStretch: '75%' }],
    ['stretch 125%', { fontStretch: '125%' }],
    ['letterSpacing 1px', { letterSpacing: '1px' }],
    ['wordSpacing 2px', { wordSpacing: '2px' }],
    ['textTransform uppercase', { textTransform: 'uppercase' }],
    ['kerning none', { fontKerning: 'none' }],
    ['direction rtl', { direction: 'rtl' }],
    [
      'full combo',
      { fontFamily: 'Arial', fontSize: '20px', fontWeight: '700', fontStyle: 'italic' },
    ],
  ];
  const keys = cases.map(([, style]) => computeFontMetricsKey(style));
  const ids = cases.map(([, style]) => computeFontMetricsId(style));
  // Canonical-equivalent spellings collapse to the default signature.
  assert.equal(computeFontMetricsKey({ fontSize: '16px' }), computeFontMetricsKey({}));
  assert.equal(computeFontMetricsKey({ fontWeight: '400' }), computeFontMetricsKey({}));
  assert.equal(computeFontMetricsKey({ fontWeight: 'normal' }), computeFontMetricsKey({}));
  assert.equal(computeFontMetricsKey({ fontSize: '16px' }), keys[0]);
  assert.equal(computeFontMetricsKey({ fontWeight: '400' }), keys[0]);
  assert.equal(computeFontMetricsId({ fontWeight: 'bold' }), computeFontMetricsId({ fontWeight: '700' }));
  // The semantically distinct rows above still all differ from the baseline
  // except the three canonical-default spellings checked explicitly.
  for (let i = 1; i < cases.length; i += 1) {
    if (cases[i][0] === 'size 16px' || cases[i][0] === 'weight 400' || cases[i][0] === 'style normal') continue;
    assert.notEqual(keys[i], keys[0], `${cases[i][0]} must differ from baseline key`);
    assert.notEqual(ids[i], ids[0], `${cases[i][0]} must differ from baseline id`);
  }
  assert.equal(new Set(keys).size, keys.length - 3, 'only 16px/400/normal spellings merge with baseline');
  assert.equal(new Set(ids).size, ids.length - 3, 'only 16px/400/normal spellings merge with baseline id');
  // Pairwise: the brief's four axes each separate.
  assert.notEqual(computeFontMetricsId({ fontFamily: 'Arial' }), computeFontMetricsId({ fontFamily: 'Georgia' }));
  assert.notEqual(computeFontMetricsId({ fontSize: '16px' }) === computeFontMetricsId({}), false);
  assert.notEqual(computeFontMetricsId({ fontSize: '16px' }), computeFontMetricsId({ fontSize: '20px' }));
  assert.notEqual(computeFontMetricsId({ fontWeight: '400' }), computeFontMetricsId({ fontWeight: '700' }));
  assert.notEqual(computeFontMetricsId({ fontStyle: 'normal' }), computeFontMetricsId({ fontStyle: 'italic' }));
});

test('identical descriptors return the same stable id and round-trip through the interner', () => {
  const first = { fontFamily: 'Arial', fontSize: '20px', fontWeight: '700', fontStyle: 'italic' };
  const second = { fontStyle: 'italic', fontWeight: '700', fontSize: '20px', fontFamily: 'Arial' };
  assert.equal(computeFontMetricsKey(first), computeFontMetricsKey(second));
  assert.equal(computeFontMetricsId(first), computeFontMetricsId(second));
  assert.equal(computeFontMetricsId(first), computeFontMetricsId(first));

  const interner = createFontMetricsInterner();
  const idA = interner.internStyle(first);
  const idB = interner.internStyle(second);
  assert.equal(idA, idB, 'key order in the style object must not matter');
  assert.equal(typeof idA, 'number');
  assert.ok(Number.isInteger(idA) && idA >= 1);
  assert.equal(interner.lookupKey(idA), computeFontMetricsKey(first));
  assert.equal(interner.size, 1);

  // Canonical-equivalent spellings intern to the same id.
  assert.equal(interner.internStyle({ fontSize: '16px' }), interner.internStyle({}));
  assert.equal(interner.internStyle({ fontWeight: 'normal' }), interner.internStyle({ fontWeight: '400' }));
  assert.equal(interner.internStyle({ fontWeight: 'bold' }), interner.internStyle({ fontWeight: '700' }));
  assert.equal(interner.lookupKey(interner.internStyle({})), computeFontMetricsKey({}));
});

test('>2000 varied combinations produce injective keys and no FNV id collisions', () => {
  const families = [
    'Arial', 'Times New Roman', 'Helvetica', 'Georgia', 'Verdana',
    'Courier New', 'Noto Sans SC', 'serif', 'sans-serif', 'monospace',
  ];
  const sizes = ['10px', '12px', '13px', '14px', '15.5px', '16px', '18px', '20px', '24px', '32px'];
  const weights = ['300', '400', '500', '700', '900'];
  const styles = ['normal', 'italic', 'oblique'];
  const stretches = ['50%', '75%', '100%', '125%', '150%'];
  const keyToDescriptor = new Map();
  const idToKey = new Map();
  let combos = 0;
  for (const fontFamily of families) {
    for (const fontSize of sizes) {
      for (const fontWeight of weights) {
        for (const fontStyle of styles) {
          for (const fontStretch of stretches) {
            const style = { fontFamily, fontSize, fontWeight, fontStyle, fontStretch };
            const key = computeFontMetricsKey(style);
            const id = computeFontMetricsId(style);
            combos += 1;
            if (keyToDescriptor.has(key)) {
              assert.fail(`key collision: ${JSON.stringify(style)} vs ${keyToDescriptor.get(key)}`);
            }
            keyToDescriptor.set(key, JSON.stringify(style));
            if (idToKey.has(id)) {
              assert.equal(idToKey.get(id), key, `FNV id collision at combo ${combos}: ${JSON.stringify(style)}`);
            }
            idToKey.set(id, key);
          }
        }
      }
    }
  }
  assert.ok(combos > 2000, `expected >2000 combos, got ${combos}`);
  assert.equal(keyToDescriptor.size, combos, 'every combination yields a distinct canonical key');
  assert.equal(idToKey.size, combos, 'every combination yields a distinct FNV id in this sweep');
});

test('forced hash collisions still intern distinct keys under distinct ids', () => {
  // Every key hashes into the same bucket: bucketing by hash alone would
  // merge all of these; full-string resolution must keep them apart.
  const interner = createFontMetricsInterner({ hash: () => 0 });
  const descriptors = [
    {},
    { fontFamily: 'Arial' },
    { fontSize: '20px' },
    { fontWeight: '700' },
    { fontStyle: 'italic' },
    { fontFamily: 'Georgia', fontSize: '12px', fontWeight: '300' },
  ];
  const interned = descriptors.map((style) => interner.internStyle(style));
  assert.equal(new Set(interned).size, descriptors.length, 'colliding hashes must not merge distinct keys');
  for (let i = 0; i < descriptors.length; i += 1) {
    assert.equal(interner.internStyle(descriptors[i]), interned[i], 're-interning is stable');
    assert.equal(interner.lookupKey(interned[i]), computeFontMetricsKey(descriptors[i]));
  }
  assert.equal(interner.size, descriptors.length);
  assert.equal(interner.hasKey(computeFontMetricsKey(descriptors[0])), true);
  assert.equal(interner.hasKey(computeFontMetricsKey({ fontFamily: 'NeverInterned' })), false);
});

test('default interner round-trips every sampled descriptor and rejects unknown ids', () => {
  const samples = [
    {},
    { fontSize: '14px' },
    { fontFamily: 'Arial, sans-serif', fontWeight: '700', fontStyle: 'italic', fontSize: '20px' },
    { fontStretch: '125%', letterSpacing: '0.5px', textTransform: 'uppercase' },
    { fontVariantNumeric: 'tnum', fontFeatureSettings: '"liga" 0', fontKerning: 'none', direction: 'rtl' },
    { writingMode: 'vertical-rl', lang: 'zh-CN', synthesis: 'none' },
    { fontFamily: '"Noto Sans SC", serif', fontSize: '15.5px' },
  ];
  const seen = new Map();
  for (const style of samples) {
    const key = computeFontMetricsKey(style);
    const id = internFontMetricsStyle(style);
    assert.equal(internFontMetricsStyle(style), id, 'default interner is stable');
    assert.equal(internFontMetricsKey(key), id, 'key-level and style-level interning agree');
    assert.equal(lookupFontMetricsKey(id), key, 'lookup returns the exact canonical key');
    assert.equal(defaultFontMetricsInterner.hasKey(key), true);
    if (seen.has(key)) assert.equal(seen.get(key), id);
    seen.set(key, id);
  }
  assert.equal(new Set(seen.values()).size, seen.size, 'distinct keys hold distinct default ids');
  for (const bogus of [0, -1, 1.5, NaN, Infinity, '1', null, undefined, {}, 10 ** 9]) {
    assert.equal(lookupFontMetricsKey(bogus), undefined, `unknown id ${String(bogus)} must not resolve`);
  }
});

test('computeFontMetricsId stays the pinned wire-stable FNV-1a32', () => {
  // Regression pin: interning must not perturb the canonical hash ids that
  // typed StyleRecords carry on the wire.
  assert.equal(computeFontMetricsId({}), 1908394347);
  assert.equal(computeFontMetricsId({ fontSize: '14px' }), 1276101545);
  assert.equal(computeFontMetricsId({ fontFamily: 'Arial' }), 3886300177);
  assert.equal(computeFontMetricsId({ fontWeight: '700' }), 2106978562);
  assert.equal(computeFontMetricsId({ fontStyle: 'italic' }), 905378504);
  assert.equal(typeof computeFontMetricsId({}), 'number');
});
