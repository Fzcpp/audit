// M331 regressions: style-font-id cold-path fast paths (default key/id, fontSize-only
// template, single-pass string reads, unrolled FNV) must produce the canonical
// L2FS1 key / FNV-1a32 id, keep filterFontSignatureInputs accessor semantics, and
// stay accepted by the Rust layout kernel's typed style decoder.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  computeFontMetricsId,
  computeFontMetricsKey,
  filterFontSignatureInputs,
  normalizeFamilyList,
} from '../../src/lk2/style-font-id.mjs';
import { styleFontMetricsCacheKey } from '../../src/lk2/frame.mjs';
import { readOwnWasm } from './helpers.mjs';

const DEFAULT_KEY = '["L2FS1",["sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]';
const DEFAULT_ID = 1908394347;

function f32BitsOf(value) {
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  dv.setFloat32(0, Math.fround(value), true);
  const bits = dv.getUint32(0, true);
  return bits === 0x80000000 ? 0 : bits;
}

function fontSizeKey(bits) {
  return '["L2FS1",["sans-serif"],["px",' + bits + '],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]';
}

function fnv1a32Ascii(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ (text.charCodeAt(i) & 0x7f), 0x01000193);
  }
  return hash >>> 0;
}

function freshSession() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(readOwnWasm()));
  return createAuditKernelSessionSync(instance.exports);
}

test('M331: default and fontSize-only fast paths match the canonical L2FS1 key and FNV id', () => {
  assert.equal(computeFontMetricsKey({}), DEFAULT_KEY);
  assert.equal(computeFontMetricsId({}), DEFAULT_ID);
  assert.equal(fnv1a32Ascii(DEFAULT_KEY), DEFAULT_ID);
  // Non-signature fields (including lineHeight and non-string font values) hash as default.
  for (const style of [
    null, undefined, 42, 'x', [],
    { display: 'block', color: 'red', lineHeight: '20px', width: 10 },
    { fontSize: 14, fontWeight: 700, letterSpacing: 2, fontKerning: true, fontFamily: 42 },
    { fontWeight: null, lang: 5, writingMode: 1, fontFeatureSettings: 123 },
  ]) {
    assert.equal(computeFontMetricsKey(style), DEFAULT_KEY, `default key drift for ${String(style)}`);
    assert.equal(computeFontMetricsId(style), DEFAULT_ID, `default id drift for ${String(style)}`);
  }

  const cases = [
    ['16px', 16], ['14px', 14], ['14PX', 14], [' 14px ', 14], ['14', 14], ['14.', 14],
    ['.5px', 0.5], ['+2e1px', 20], ['1e39px', 1e39], ['0px', 0], ['-0px', -0],
    ['1.0000000596046448px', 1.0000000596046448],
  ];
  for (const [fontSize, numeric] of cases) {
    const style = { fontSize };
    const expectedKey = fontSizeKey(f32BitsOf(numeric));
    assert.equal(computeFontMetricsKey(style), expectedKey, `fontSize fast key drift for ${String(fontSize)}`);
    assert.equal(computeFontMetricsId(style), fnv1a32Ascii(expectedKey), `fontSize fast id drift for ${String(fontSize)}`);
    assert.equal(computeFontMetricsKey({ fontSize, lineHeight: '20px', display: 'flex' }), expectedKey, 'non-signature fields must not change the fast key');
  }
  // Non-string fontSize values are filtered out by filterFontSignatureInputs, like numbers/booleans.
  for (const numeric of [16, 0, -0, 14.5, NaN, Infinity]) {
    assert.equal(computeFontMetricsKey({ fontSize: numeric }), DEFAULT_KEY);
    assert.equal(computeFontMetricsId({ fontSize: numeric }), DEFAULT_ID);
  }
  // Empty/whitespace fontSize strings resolve to the default 16px bits, like canonicalPx().
  assert.equal(computeFontMetricsKey({ fontSize: '' }), fontSizeKey(f32BitsOf(16)));
  assert.equal(computeFontMetricsKey({ fontSize: '   ' }), fontSizeKey(f32BitsOf(16)));
  // Unresolved raw values fall back to the general builder and keep the raw size rep.
  for (const raw of ['abc', '14em', 'px']) {
    const key = computeFontMetricsKey({ fontSize: raw });
    assert.ok(key.includes(`["raw","${raw}"]`), `raw fontSize must keep the raw rep: ${key}`);
    assert.equal(computeFontMetricsId({ fontSize: raw }), fnv1a32Ascii(key));
  }
  // The non-fast general path still matches a small set of canonical keys.
  assert.equal(
    computeFontMetricsKey({ fontFamily: 'Arial, sans-serif' }),
    '["L2FS1",["Arial","sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]',
  );
  assert.equal(
    computeFontMetricsKey({ fontWeight: '700' }),
    '["L2FS1",["sans-serif"],["px",1098907648],["w",700],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]',
  );
});

test('M331: filterFontSignatureInputs/font signature getter read counts match the canonical projection', () => {
  // String-valued font getter: read once by typeof, once by assignment; second read wins.
  let reads = 0;
  const getterStyle = { display: 'block' };
  Object.defineProperty(getterStyle, 'fontSize', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads === 1 ? '14px' : '20px';
    },
  });
  assert.equal(computeFontMetricsKey(getterStyle), computeFontMetricsKey({ fontSize: '20px' }));
  assert.equal(reads, 2, 'string getter must be read twice like filterFontSignatureInputs');

  reads = 0;
  const numericGetter = {};
  Object.defineProperty(numericGetter, 'fontSize', {
    enumerable: true,
    get() {
      reads += 1;
      return 14;
    },
  });
  assert.equal(computeFontMetricsKey(numericGetter), DEFAULT_KEY);
  assert.equal(reads, 1, 'non-string getter is only read by the typeof probe');

  // Non-font string getters are still read (filter projects every string key) but ignored.
  reads = 0;
  const extraGetter = { fontSize: '14px' };
  Object.defineProperty(extraGetter, 'color', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 'red' : 'blue';
    },
  });
  assert.equal(computeFontMetricsKey(extraGetter), computeFontMetricsKey({ fontSize: '14px' }));
  assert.equal(reads, 2);

  let throwReads = 0;
  const throwing = {};
  Object.defineProperty(throwing, 'fontSize', {
    enumerable: true,
    get() {
      throwReads += 1;
      throw new Error('font-getter-boom');
    },
  });
  assert.throws(() => computeFontMetricsKey(throwing), /font-getter-boom/);
  assert.equal(throwReads, 1);

  // Own enumerable string values only: inherited / non-enumerable / symbol / toStringTag ignored.
  const inherited = Object.create({ fontSize: '20px', fontFamily: 'Arial' });
  assert.equal(computeFontMetricsKey(inherited), DEFAULT_KEY);
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'fontSize', { value: '20px', enumerable: false });
  assert.equal(computeFontMetricsKey(nonEnumerable), DEFAULT_KEY);
  let tagReads = 0;
  const tagStyle = { fontSize: '14px' };
  Object.defineProperty(tagStyle, Symbol.toStringTag, {
    get() {
      tagReads += 1;
      return 'Object';
    },
  });
  assert.equal(computeFontMetricsKey(tagStyle), computeFontMetricsKey({ fontSize: '14px' }));
  assert.equal(tagReads, 0, 'Symbol.toStringTag must not be consulted');
  const nullProto = Object.create(null);
  nullProto.fontSize = '14px';
  assert.equal(computeFontMetricsKey(nullProto), computeFontMetricsKey({ fontSize: '14px' }));
  // Property order does not matter for the key.
  assert.equal(
    computeFontMetricsKey({ fontSize: '14px', fontFamily: 'Arial', fontWeight: '700' }),
    computeFontMetricsKey({ fontWeight: '700', fontFamily: 'Arial', fontSize: '14px' }),
  );
  assert.deepEqual(
    filterFontSignatureInputs({ fontSize: 14, fontFamily: 'Arial', fontWeight: true, fontWeightString: 'x' }),
    { fontFamily: 'Arial', fontWeightString: 'x' },
  );
});

test('M331: normalizeFamilyList fast/slow paths keep split, trim, quote and generic-family semantics', () => {
  const cases = [
    [undefined, ['sans-serif']],
    [null, ['sans-serif']],
    ['', ['sans-serif']],
    ['   ', ['sans-serif']],
    ['Arial', ['Arial']],
    ['System-UI', ['system-ui']],
    ['SANS-SERIF', ['sans-serif']],
    ['Arial, sans-serif', ['Arial', 'sans-serif']],
    ['Arial ,  B', ['Arial', 'B']],
    ['"Noto Sans SC", serif', ['Noto Sans SC', 'serif']],
    ["'Times New Roman', serif", ['Times New Roman', 'serif']],
    ['"A\\"B"', ['A"B']],
    ['A  B', ['A B']],
    ['  A   B  ', ['A B']],
    ['A\u00a0B', ['A B']],
    ['日本語フォント', ['日本語フォント']],
    [123, ['123']],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(normalizeFamilyList(input), expected, `family list drift for ${JSON.stringify(input)}`);
  }
});

test('M331: Rust layout kernel accepts every fast-path fontMetricsId (fcSS parity)', async () => {
  const session = freshSession();
  try {
    const base = { display: 'block', width: '200px', height: '100px' };
    const child = { display: 'block', width: '50px', height: '20px' };
    const styles = [
      { ...base },
      { ...base, fontSize: '14px' },
      { ...base, fontSize: '16px', lineHeight: '24px' },
      { ...base, fontSize: '14.5px' },
      { ...base, fontSize: '1.0000000596046448px' },
      { ...base, fontSize: '1e39px' },
      { ...base, fontSize: '0px' },
      { ...base, fontSize: '-0px' },
      { ...base, fontSize: ' 24PX ' },
      { ...base, fontSize: '16' },
      { ...base, fontSize: '.5px' },
      { ...base, fontSize: '1.e2px' },
      { ...base, fontSize: 14 },
      { ...base, fontSize: 0 },
      { ...base, fontFamily: 'Arial, sans-serif' },
      { ...base, fontFamily: '"Noto Sans SC", serif', fontWeight: '700' },
      { ...base, fontWeight: '700', letterSpacing: '0.5px', wordSpacing: '2px' },
      { ...base, textTransform: 'uppercase', fontVariantNumeric: 'tnum slashed-zero' },
      { ...base, fontFeatureSettings: '"liga" 0, "kern" on' },
      { ...base, fontStyle: 'oblique 0.3turn' },
      { ...base, fontStretch: '112.5%', fontKerning: 'none', direction: 'rtl' },
      { ...base, writingMode: 'vertical-rl', textOrientation: 'upright', unicodeBidi: 'embed', lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700', synthesis: 'none' },
    ];
    for (let i = 0; i < styles.length; i += 1) {
      const jsId = computeFontMetricsId(styles[i]);
      assert.equal(typeof jsId, 'number');
      const res = session.mountTree(`fast-font-${i}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style: styles[i] },
          { key: 'child', parentKey: 'root', tag: 'div', style: child },
        ],
      });
      assert.notEqual(res.status, AUDIT_STATUS_PROTOCOL_ERROR, `style ${i}: Rust rejected JS fontMetricsId (${jsId})`);
      assert.equal(res.status, AUDIT_STATUS_OK, `style ${i}: status=${res.status} jsFontMetricsId=${jsId}`);
      assert.equal(res.boxCount, 2);
    }
  } finally {
    session.disposeAll();
  }
});

test('M331: session _styleFontMetricsId memo partition matches frame styleFontMetricsCacheKey', () => {
  const session = freshSession();
  try {
    const inherited = Object.create({ fontSize: '14px' });
    inherited.display = 'block';
    const nonEnum = { display: 'block' };
    Object.defineProperty(nonEnum, 'fontSize', { value: '14px', enumerable: false });
    const nullProto = Object.create(null);
    nullProto.fontSize = '14px';
    nullProto.display = 'block';
    const styleList = [
      { display: 'block' },
      { fontSize: '14px' },
      { fontSize: '14px', fontWeight: 700 }, // non-string weight ignored in font signature
      { fontSize: '14px', color: 'red' },
      { fontSize: '14px', fontWeight: '700' },
      { fontFamily: '14px' },
      { fontSize: '16px', fontFamily: 'Arial' },
      { fontSize: '16px', fontFamily: 'Arial', lineHeight: '20px' },
      { fontSize: '14px', fontFeatureSettings: '"tnum" 1' },
      { fontSize: '14px', opaque: 'x' },
    ];
    for (const style of styleList) session._registerStyle(style);
    // Directly registered exotic shapes also participate in the same cache.
    const exoticIds = [inherited, nonEnum, nullProto].map((style) => session._registerStyle(style).id);
    const ids = Array.from(session._stylesById.keys());
    const styles = Array.from(session._stylesById.values());
    const len = session._writeStyleBuffer(ids);
    assert.ok(len > 4);
    const expectedFontKeys = new Set(styles.map((style) => styleFontMetricsCacheKey(style))).size;
    assert.equal(session._cacheStats.fontMetricsIdComputes, expectedFontKeys, 'compute count must equal distinct frame cache keys');
    assert.equal(session._fontMetricsIdCache.size, expectedFontKeys, 'font metrics cache size must equal distinct frame cache keys');
    assert.equal(session._cacheStats.styleRecordEncodes, styles.length);

    // Each encoded style record carries the canonical computeFontMetricsId(style).
    const dv = new DataView(session._styleScratch.buffer, session._styleScratch.byteOffset, session._styleScratch.byteLength);
    let pos = 4;
    for (let i = 0; i < ids.length; i += 1) {
      const id = dv.getUint32(pos, true);
      const byteLength = dv.getUint32(pos + 4, true);
      const fmId = dv.getUint32(pos + 8 + 2, true);
      assert.equal(id, ids[i]);
      assert.equal(fmId, computeFontMetricsId(session._stylesById.get(id)), `wire fontMetricsId drift for style ${id}`);
      pos += 8 + byteLength;
    }
    assert.equal(pos, len);

    // Equal-content fresh objects reuse the cached id.
    const computesBefore = session._cacheStats.fontMetricsIdComputes;
    session._registerStyle({ display: 'flex', fontSize: '14px', color: 'blue' });
    assert.equal(session._cacheStats.fontMetricsIdComputes, computesBefore);
    assert.equal(session._fontMetricsIdCache.size, expectedFontKeys);
    // Inherited / non-enumerable fontSize fields normalize away -> default signature;
    // null-prototype fontSize is kept and shares the canonical 14px signature.
    assert.equal(computeFontMetricsId(session._stylesById.get(exoticIds[0])), DEFAULT_ID);
    assert.equal(computeFontMetricsId(session._stylesById.get(exoticIds[1])), DEFAULT_ID);
    assert.equal(computeFontMetricsId(session._stylesById.get(exoticIds[2])), computeFontMetricsId({ fontSize: '14px' }));
    assert.deepEqual(session._stylesById.get(exoticIds[2]), { display: 'block', fontSize: '14px' });
  } finally {
    session.disposeAll();
  }
});
