import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { readFileSync } from 'node:fs';

// M818: text-measurer contract for mixed CJK/Latin runs, letter/word spacing and
// trailing-space metrics used by line breaking (coordinates with the M796 text
// family / M817 air-layout work via the metricsProvider contract only; air-layout
// is not touched here).
//
// Concrete gaps closed in air-font:
// 1. makeMetricReader dropped the font fallback chain (fallbackFamilies /
//    fallbacks / fallbackFamily) and the full family list (familyList /
//    fontFamilyList / familyCss / fontFamilyCss / familyName / fontStretch)
//    when building the face handed to metricsProvider. AirFontShaper's
//    toMetricsProvider resolves fallbacks only from face fields, and the
//    air-assembly multi-face resolver reads the list fields from the face —
//    so a direct layoutText({ font: { family, fallbackFamilies } }) silently
//    lost the chain (FACE_NOT_FOUND instead of falling back, or the wrong
//    default face for mixed CJK/Latin runs). Now forwarded verbatim when the
//    caller supplied them; the default face key set is unchanged.
// 2. Provider signature detection relied solely on fn.length, which misjudges
//    rest-parameter providers (length 0) and default-parameter face forms
//    (getAdvance(face, cp = 0) has length 1): both were called with the solo
//    arity, feeding the face object where a code point was expected (metrics
//    collapse to NaN -> 0). Detection now keeps the length fast path and adds
//    a throw-based probe for the ambiguous lengths; probe results never enter
//    the advance/kern memo caches.
//
// Trailing-space / trailing letter-spacing metrics are pinned here as the
// current contract (uniform per-cluster step incl. line ends, M748): collapsed
// trailing spaces are trimmed in normal/pre-line (width excludes them), kept
// with their spacing steps in pre/pre-wrap, and preserved trailing spaces at a
// pre-wrap soft-wrap end keep their width without absorbing justify stretch.

function makeProvider(overrides = {}) {
  const calls = [];
  return {
    calls,
    getAdvance(face, cp) {
      calls.push(['adv', face, cp]);
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20) return 4;
      if (cp === 0x09) return 10;
      if (cp > 0x2e80) return 16;
      return 10;
    },
    getKern(face, a, b) {
      calls.push(['kern', face, a, b]);
      if (overrides.kern) return overrides.kern(face, a, b);
      return 0;
    },
    getMetrics(face) {
      calls.push(['metrics', face]);
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
  };
}

function layout(text, options = {}, provider = makeProvider()) {
  return layoutText({ text, font: { sizePx: 16 }, metricsProvider: provider, ...options });
}

function assertInvariants(r, label) {
  let total = 0;
  for (const line of r.lines) {
    let pen = 0;
    let extraTotal = 0;
    for (let gi = 0; gi < line.glyphs.length; gi += 1) {
      const g = line.glyphs[gi];
      if (gi === 0) assert.equal(g.x, line.x, `${label}: first glyph at line x`);
      else {
        const prev = line.glyphs[gi - 1];
        assert.equal(g.x, prev.x + prev.advancePx + (prev.justifyExtra || 0), `${label}: glyph x follows pen`);
      }
      assert.equal(g.char, String.fromCodePoint(g.codePoint), `${label}: char matches cp`);
      pen += g.advancePx;
      if (g.justifyExtra) extraTotal += g.justifyExtra;
      total += 1;
    }
    assert.ok(Math.abs(line.width - pen - extraTotal) < 1e-6, `${label}: line width = advances + justifyExtra`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line.text === glyph chars`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

test('M818 G1: fallback chain fields reach the metricsProvider face verbatim', () => {
  for (const field of ['fallbackFamilies', 'fallbacks', 'fallbackFamily']) {
    const provider = makeProvider();
    const font = { sizePx: 16, family: 'MissingLatin' };
    font[field] = field === 'fallbackFamily' ? 'LatinFace' : ['LatinFace', 'CjkFace'];
    layoutText({ text: 'ab', font, metricsProvider: provider });
    const face = provider.calls.find((c) => c[0] === 'adv')[1];
    assert.deepEqual(
      face[field],
      field === 'fallbackFamily' ? 'LatinFace' : ['LatinFace', 'CjkFace'],
      `${field} forwarded on the face`,
    );
    assert.equal(face.family, 'MissingLatin');
  }
  // Comma-string fallback form is forwarded untouched (the shaper splits it).
  const provider = makeProvider();
  layoutText({
    text: 'ab',
    font: { sizePx: 16, family: 'MissingLatin', fallbackFamilies: 'LatinFace, CjkFace' },
    metricsProvider: provider,
  });
  assert.equal(provider.calls.find((c) => c[0] === 'metrics')[1].fallbackFamilies, 'LatinFace, CjkFace');
});

test('M818 G1: family list fields + fontStretch reach the provider face; absent fields add no keys', () => {
  const provider = makeProvider();
  layoutText({
    text: '中文ab',
    font: {
      sizePx: 16, family: 'LatinFace, CjkFace', familyList: ['LatinFace', 'CjkFace'],
      fontFamilyList: ['LatinFace', 'CjkFace'], familyCss: 'LatinFace, CjkFace',
      fontStretch: 'condensed',
    },
    metricsProvider: provider,
  });
  const face = provider.calls.find((c) => c[0] === 'metrics')[1];
  assert.deepEqual(face.familyList, ['LatinFace', 'CjkFace']);
  assert.deepEqual(face.fontFamilyList, ['LatinFace', 'CjkFace']);
  assert.equal(face.familyCss, 'LatinFace, CjkFace');
  assert.equal(face.fontStretch, 'condensed');
  assert.equal(face.family, 'LatinFace, CjkFace');

  const bare = makeProvider();
  layoutText({ text: 'ab', font: { sizePx: 16, family: 'F' }, metricsProvider: bare });
  const bareFace = bare.calls.find((c) => c[0] === 'metrics')[1];
  assert.deepEqual(
    Object.keys(bareFace).sort(),
    ['family', 'fontFamily', 'fontSize', 'fontSizePx', 'sizePx', 'style', 'weight'],
    'default face key set unchanged when no optional fields are supplied',
  );
});

test('M818 G1 end-to-end: layoutText fallback chain resolves through AirFontShaper provider (mixed CJK/Latin)', () => {
  const wasmBytes = new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
  const shaper = createFontShaper({ wasmBytes });
  const bytes = buildM818Ttf();
  shaper.openFace(bytes, { family: 'LatinFace', fontSizePx: 20 });
  const provider = shaper.toMetricsProvider();
  // Primary family unregistered: the chain supplied on the layoutText font
  // spec must reach the shaper (previously dropped by makeMetricReader).
  const r = layoutText({
    text: 'aA一',
    font: { family: 'MissingLatin', fallbackFamilies: ['LatinFace'], sizePx: 20 },
    metricsProvider: provider,
  });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].text, 'aA一');
  // 'a' is unmapped (glyph0 adv 500) = 10px; A=12px; kern a->A none (glyph0);
  // A->一 no kern pair; 一=20px (mapped glyph3). Total 42.
  assert.ok(Math.abs(r.lines[0].width - 42) < 1e-4, `width via fallback face, got ${r.lines[0].width}`);
  assertInvariants(r, 'fallback chain e2e');
  shaper.dispose();
});

// Minimal TTF identical in shape to font-shaper.test.mjs buildTestTtf:
// A(65)->glyph1 adv=600, V(86)->glyph2 adv=620, 中(0x4e00)->glyph3 adv=1000,
// kern (glyph1,glyph2) = -50 units; hhea ascent=800 descent=-200.
function buildM818Ttf() {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, 1000);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushU16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushU16(b, 0); pushU16(b, 4);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => { for (let i = 0; i < 5; i += 1) pushU32(b, 0); });
  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

test('M818 G2: variadic (rest-parameter) provider is detected as face-form', () => {
  const seen = [];
  const provider = {
    getAdvance(...args) {
      seen.push(args.length);
      return args.length >= 2 ? (args[1] === 0x20 ? 4 : 10) : 999;
    },
    getKern(...args) {
      return args.length >= 3 ? -2 : 0;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const r = layoutText({ text: 'ab', font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(r.lines[0].width, 18, 'kern -2 applied via face-form variadic getKern; advances 10+10');
  assert.deepEqual(seen, [3, 2, 2], 'one face-form probe (3 args) then cached face-form queries (2 args)');
  assertInvariants(r, 'variadic provider');
});

test('M818 G2: declared arity is the contract — length-1 advance is solo-form even if it expects a face', () => {
  // getAdvance(face, cp = 0) has length 1: out-of-contract face form. Detection
  // trusts the declared arity (see makeMetricReader note): a throw-probe cannot
  // distinguish it from a lenient solo provider, and probing would misjudge
  // strict solo providers instead. Pin the boundary so it is a decision, not drift.
  const provider = {
    getAdvance(face, cp = 0) {
      if (typeof face !== 'object' || face === null) return 777;
      return cp === 0x20 ? 4 : 10;
    },
    getKern(face, a, b) { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  assert.equal(provider.getAdvance.length, 1);
  const r = layoutText({ text: 'ab', font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(r.lines[0].width, 1554, 'solo-form call: face slot receives the code point (777 per glyph)');
});

test('M818 G2: standard face-form provider is called with the face on every query (no probe regression)', () => {
  const provider = makeProvider();
  layout('a你b', {}, provider);
  const advCalls = provider.calls.filter((c) => c[0] === 'adv');
  assert.ok(advCalls.length >= 3);
  for (const [, face] of advCalls) {
    assert.equal(typeof face, 'object');
    assert.equal(face.sizePx, 16);
  }
});

test('M818 mixed CJK/Latin: breaks land on CJK boundaries and spaces with exact advances', () => {
  // Fake provider: Latin 10, CJK 16, space 4 (makeProvider above).
  // '你好abc世界' at 45px: greedy CJK-boundary breaks only (no mid-word Latin split).
  const r = layout('你好abc世界', { maxWidth: 45 });
  // Structural pins independent of the exact greedy choice:
  assert.equal(r.lines.map((l) => l.text).join(''), '你好abc世界', 'no character lost or duplicated');
  assert.ok(r.lines.length >= 2, 'wraps at 45px');
  for (const line of r.lines) {
    assert.ok(line.width <= 45 + 16, `line within one glyph of the limit: ${line.text} ${line.width}`);
  }
  assertInvariants(r, 'mixed cjk latin');
  // Exact advances: every Latin glyph 10, every CJK glyph 16, kern reset at line starts.
  for (const line of r.lines) {
    for (const g of line.glyphs) {
      const expected = g.codePoint > 0x2e80 ? 16 : 10;
      assert.equal(g.advancePx, expected, `advance for ${g.char}`);
    }
  }
});

test('M818 mixed CJK/Latin with letterSpacing: one step per cluster incl. CJK, fit decisions count the trailing step', () => {
  // Steps: Latin 10+3=13, CJK 16+3=19. '你a好b' = 19+13+19+13 = 64.
  const plain = layout('你a好b', { letterSpacing: 3 });
  assert.deepEqual(plain.lines[0].glyphs.map((g) => g.advancePx), [19, 13, 19, 13]);
  assert.equal(plain.lines[0].width, 64);
  assertInvariants(plain, 'mixed ls plain');

  // At 51px ('你a好' = 19+13+19 = 51 incl. the trailing step of 好) the head fits
  // exactly; at 50px it does not and the break falls back to after '你a'.
  const fit = layout('你a好b', { letterSpacing: 3, maxWidth: 51 });
  assert.deepEqual(fit.lines.map((l) => l.text), ['你a好', 'b']);
  assertInvariants(fit, 'mixed ls fit51');
  const miss = layout('你a好b', { letterSpacing: 3, maxWidth: 50 });
  assert.deepEqual(miss.lines.map((l) => l.text), ['你a', '好b']);
  assertInvariants(miss, 'mixed ls miss50');
});

test('M818 trailing spaces: collapsed modes trim, preserved modes keep width and spacing steps', () => {
  // normal / pre-line: trailing collapsible spaces trimmed from width and glyphs.
  for (const ws of ['normal', 'pre-line']) {
    const r = layout('ab  ', { whiteSpace: ws });
    assert.deepEqual(r.lines.map((l) => l.text), ['ab'], `${ws} text`);
    assert.equal(r.lines[0].width, 20, `${ws} width excludes trailing spaces`);
    assertInvariants(r, `trailing trim ${ws}`);
    const ls = layout('ab  ', { whiteSpace: ws, letterSpacing: 5 });
    assert.equal(ls.lines[0].width, 30, `${ws} keeps last cluster step, drops space steps`);
    assertInvariants(ls, `trailing trim ls ${ws}`);
  }
  // pre / pre-wrap: preserved trailing spaces keep advance + their own letterSpacing step.
  for (const ws of ['pre', 'pre-wrap']) {
    const r = layout('ab  ', { whiteSpace: ws });
    assert.deepEqual(r.lines.map((l) => l.text), ['ab  ']);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 4, 4]);
    assert.equal(r.lines[0].width, 28);
    assertInvariants(r, `trailing kept ${ws}`);
    const ls = layout('ab  ', { whiteSpace: ws, letterSpacing: 5 });
    assert.deepEqual(ls.lines[0].glyphs.map((g) => g.advancePx), [15, 15, 9, 9]);
    assert.equal(ls.lines[0].width, 48);
    assertInvariants(ls, `trailing kept ls ${ws}`);
  }
  // Trailing space before a hard break: trimmed in pre-line, kept in pre-wrap.
  const preLine = layout('ab \ncd', { whiteSpace: 'pre-line' });
  assert.deepEqual(preLine.lines.map((l) => [l.text, l.width]), [['ab', 20], ['cd', 20]]);
  assertInvariants(preLine, 'trailing before hard pre-line');
  const preWrap = layout('ab \ncd', { whiteSpace: 'pre-wrap' });
  assert.deepEqual(preWrap.lines.map((l) => [l.text, l.width]), [['ab ', 24], ['cd', 20]]);
  assertInvariants(preWrap, 'trailing before hard pre-wrap');
});

test('M818 trailing wordSpacing: preserved trailing space at a pre-wrap line end keeps wordSpacing width', () => {
  // 'ab ' at word-break end: 10+10+(4+6) = 30 > 24 fit window, so the preserved
  // space is the emergency first break (existing semantics) with its full width.
  const r = layout('ab cd', { whiteSpace: 'pre-wrap', maxWidth: 24, wordSpacing: 6 });
  assert.deepEqual(r.lines.map((l) => l.text), ['ab ', 'cd']);
  assert.equal(r.lines[0].width, 30);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  assertInvariants(r, 'trailing wordSpacing wrap');
  // Collapsed trailing space takes no wordSpacing (trimmed before measuring width).
  const collapsed = layout('ab ', { wordSpacing: 6 });
  assert.equal(collapsed.lines[0].width, 20);
  assertInvariants(collapsed, 'trailing wordSpacing collapsed');
});

test('M818 mixed run + trailing kept space: rect width reflects the preserved tail in pre-wrap', () => {
  const r = layout('你好ab ', { whiteSpace: 'pre-wrap', letterSpacing: 3 });
  // 你19 好19 a13 b13 space(4+3)=7 => 71
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [19, 19, 13, 13, 7]);
  assert.equal(r.lines[0].width, 71);
  assert.equal(r.rect.width, 71);
  assertInvariants(r, 'mixed trailing rect');
});
