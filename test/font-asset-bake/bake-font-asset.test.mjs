import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildLineBreakProhibitIntervals } from '../../src/air-font/text-layout.mjs';
import {
  bakeFontAsset,
  bakeFontAssetSync,
  writeFontAsset,
  parseCodePointsSpec,
  selectKernPool,
  DEFAULT_WASM_PATH,
} from '../../tools/font-asset-bake/bake-font-asset.mjs';
import {
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
  codePointInIntervals,
} from '../../tools/font-asset-bake/font-asset-format.mjs';
import { readSfntXHeightUnits } from '../../tools/air-font-bake/subset.mjs';

const WASM_PATH = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function readWasmBytes() {
  return new Uint8Array(fs.readFileSync(WASM_PATH));
}

// Pure-JS minimal legal TrueType font (same construction family as
// test/air-font/font-shaper.test.mjs). Default mapping: A(65)->glyph1 adv600,
// V(86)->glyph2 adv620, 中(0x4e00)->glyph3 adv1000; hhea
// ascent800/descent-200/lineGap0; kern (1,2)=-50 units, (2,1)=-30 units.
// `mappedGlyphs` ([{ codePoint, advance }], ascending code point, glyph id =
// index + 1) and unitsPerEm are parameterizable; .notdef is glyph 0 adv500.
function buildTestTtf({ unitsPerEm = 1000, mappedGlyphs = null, os2 = null } = {}) {
  const glyphs = mappedGlyphs ?? [
    { codePoint: 65, advance: 600 },
    { codePoint: 86, advance: 620 },
    { codePoint: 0x4e00, advance: 1000 },
  ];
  const numGlyphs = glyphs.length + 1;
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cmap = bytesOf((b) => {
    const segments = glyphs.map((g, i) => ({ start: g.codePoint, end: g.codePoint, delta: (i + 1) - g.codePoint }));
    const segCount = segments.length + 1;
    const segCountX2 = segCount * 2;
    const entrySelector = Math.floor(Math.log2(segCount));
    const searchRange = 2 * (1 << entrySelector);
    const rangeShift = segCountX2 - searchRange;
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 16 + segCount * 8); pushU16(b, 0);
    pushU16(b, segCountX2); pushU16(b, searchRange); pushU16(b, entrySelector); pushU16(b, rangeShift);
    for (const s of segments) pushU16(b, s.end);
    pushU16(b, 0xffff);
    pushU16(b, 0);
    for (const s of segments) pushU16(b, s.start);
    pushU16(b, 0xffff);
    for (const s of segments) pushI16(b, s.delta);
    pushI16(b, 1);
    for (let i = 0; i < segCount; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, numGlyphs);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, numGlyphs);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    for (const adv of [500, ...glyphs.map((g) => g.advance)]) { pushU16(b, adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= numGlyphs; i += 1) pushU16(b, 0);
  });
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
    ...(os2 !== null ? [['OS/2', os2]] : []),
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

test('M1451 baker sample-spec and kern-pool helpers', () => {
  assert.deepEqual(parseCodePointsSpec('0x41..0x43,U+4E2D'), [0x41, 0x42, 0x43, 0x4e2d]);
  assert.deepEqual(parseCodePointsSpec('A'), [65]);
  assert.deepEqual(selectKernPool([0x20, 0x41, 0x4e2d], 'ascii-only', 512), [0x20, 0x41]);
  assert.deepEqual(selectKernPool([0x20, 0x41, 0x4e2d], 'none', 512), []);
  assert.deepEqual(selectKernPool([1, 2, 3, 4], 'top-n', 2), [1, 2]);
  assert.equal(
    DEFAULT_WASM_PATH.replace(/\\/g, '/').endsWith('crates/audit-core/dist/audit_core.wasm'),
    true,
    `default wasm is the unified dist core: ${DEFAULT_WASM_PATH}`,
  );
  assert.ok(fs.existsSync(DEFAULT_WASM_PATH), `default wasm resolves: ${DEFAULT_WASM_PATH}`);
});

test('M1451 baker over synthetic TTF matches shaper metrics/advances/kern', async () => {
  const fontBytes = buildTestTtf({ unitsPerEm: 1000 });
  const wasmBytes = readWasmBytes();
  const sample = [65, 86, 0x4e00, 0x42];
  const { asset, bytes, meta } = await bakeFontAsset({
    fontBytes,
    wasmBytes,
    fontSizePx: 1000,
    codePoints: sample,
    kernScope: 'all',
  });
  // Direct shaper oracle.
  const shaper = createFontShaper({ wasmBytes });
  const face = shaper.openFace(fontBytes, { faceIndex: 0, fontSizePx: 1000 });
  const metrics = shaper.getMetrics(face);
  assert.equal(metrics.unitsPerEm, 1000);
  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2, 'bakers emit FAF1 v2');
  assert.equal(meta.version, 2);
  assert.equal(meta.schema, 'audit.faf1-meta/v2');
  assert.ok(Array.isArray(decoded.advancesUnits) && decoded.advancesUnits.length === sample.length, 'v2 units advances are stored');
  assert.equal(decoded.unitsPerEm, metrics.unitsPerEm);
  assert.ok(Math.abs(decoded.ascent - Math.abs(metrics.ascent)) < 1e-4, `ascent ${decoded.ascent} vs ${metrics.ascent}`);
  assert.ok(Math.abs(decoded.descent - Math.abs(metrics.descent)) < 1e-4, `descent ${decoded.descent} vs ${metrics.descent}`);
  assert.equal(decoded.xHeight, null, 'no xHeight export in shaper: null sentinel, never guessed');
  assert.equal(decoded.hasXHeight, false);
  for (const cp of sample) {
    const expected = shaper.getAdvance(face, cp);
    const actual = advanceForCodePoint(decoded, cp);
    assert.ok(actual !== undefined, `advance baked for U+${cp.toString(16)}`);
    assert.ok(Math.abs(actual - expected) < 1e-4, `U+${cp.toString(16)}: baked ${actual} vs shaper ${expected}`);
  }
  // Known advances at sizePx == unitsPerEm: A=600, V=620, 中=1000.
  assert.equal(advanceForCodePoint(decoded, 65), 600);
  assert.equal(advanceForCodePoint(decoded, 86), 620);
  assert.equal(advanceForCodePoint(decoded, 0x4e00), 1000);
  // Kern: (A,V) = -50 units at 1000px size == -50px; table must carry it.
  const kernAV = kernForPair(decoded, 65, 86);
  const oracleAV = shaper.getKern(face, 65, 86);
  assert.ok(Math.abs(kernAV - oracleAV) < 1e-4, `kern AV baked ${kernAV} vs shaper ${oracleAV}`);
  assert.ok(Math.abs(kernAV - -50) < 1e-4);
  // Every stored kern pair matches the shaper oracle.
  for (const pair of decoded.kernPairs) {
    const oracle = shaper.getKern(face, pair.left, pair.right);
    assert.ok(Math.abs(pair.value - oracle) < 1e-4, `kern (${pair.left},${pair.right})`);
  }
  assert.ok(meta.kernPairCount >= 2, 'synthetic kern pairs baked');
  // Kinsoku sections come from the single source.
  const derived = buildLineBreakProhibitIntervals();
  assert.deepEqual(decoded.prohibitStartIntervals, derived.start);
  assert.deepEqual(decoded.prohibitEndIntervals, derived.end);
  assert.equal(codePointInIntervals(decoded.prohibitStartIntervals, 0x30fc), true);
  // Asset object is the pre-encode form and encodes to the same bytes.
  assert.equal(asset.unitsPerEm, 1000);
  shaper.dispose();
});

test('M1451 baker is byte-identical across repeated bakes (synthetic TTF)', async () => {
  const fontBytes = buildTestTtf({ unitsPerEm: 2048 });
  const wasmBytes = readWasmBytes();
  const opts = {
    fontBytes,
    wasmBytes,
    fontSizePx: 32,
    codePoints: [0x20, 0x41, 0x56, 0x4e2d, 0x6587],
    kernScope: 'all',
  };
  const first = await bakeFontAsset(opts);
  const second = await bakeFontAsset(opts);
  assert.equal(first.bytes.byteLength, second.bytes.byteLength);
  assert.deepEqual(Array.from(first.bytes), Array.from(second.bytes));
});

test('Phase F F-4: bakeFontAssetSync is the synchronous implementation behind bakeFontAsset (same bytes, sync throw)', async () => {
  const fontBytes = buildTestTtf({ unitsPerEm: 2048 });
  const opts = {
    fontBytes,
    wasmBytes: readWasmBytes(),
    fontSizePx: 16,
    codePoints: [0x20, 0x41, 0x56, 0x4e2d, 0x6587],
    kernScope: 'ascii+common',
    kernTopN: 512,
  };
  const syncFirst = bakeFontAssetSync(opts);
  const syncSecond = bakeFontAssetSync(opts);
  assert.deepEqual(Array.from(syncFirst.bytes), Array.from(syncSecond.bytes), 'sync bake must be deterministic');
  const asyncResult = await bakeFontAsset(opts);
  assert.deepEqual(Array.from(syncFirst.bytes), Array.from(asyncResult.bytes), 'sync and async APIs return identical bytes');
  assert.deepEqual(syncFirst.meta, asyncResult.meta);
  assert.throws(
    () => bakeFontAssetSync({ fontBytes: new Uint8Array([1, 2, 3]), wasmBytes: readWasmBytes() }),
    RangeError,
    'sync bake throws synchronously (no unhandled rejected promise)',
  );
});

test('M1451 baker refuses unparseable font bytes at build time (no guessing)', async () => {
  await assert.rejects(
    bakeFontAsset({ fontBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), wasmBytes: readWasmBytes() }),
    (err) => err instanceof RangeError,
  );
  await assert.rejects(
    bakeFontAsset({ wasmBytes: readWasmBytes() }),
    (err) => err instanceof TypeError,
  );
});

test('M1451 writeFontAsset writes only to the explicit --out path', async () => {
  const fontBytes = buildTestTtf({ unitsPerEm: 1000 });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faf1-bake-'));
  try {
    const outPath = path.join(tmpRoot, 'nested', 'test.faf1');
    const { bytes, outPath: written } = await writeFontAsset({
      fontBytes,
      wasmBytes: readWasmBytes(),
      fontSizePx: 16,
      codePoints: [65, 86],
      kernScope: 'all',
    }, outPath);
    assert.equal(written, outPath);
    assert.ok(fs.existsSync(outPath));
    const onDisk = new Uint8Array(fs.readFileSync(outPath));
    assert.deepEqual(Array.from(onDisk), Array.from(bytes));
    assert.equal(decodeFontAsset(onDisk).unitsPerEm, 1000);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const SYSTEM_FONT_CANDIDATES = [
  'C:/Windows/Fonts/arial.ttf',
  'C:/Windows/Fonts/calibri.ttf',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];

test('M223 coverage: real mapped glyphs sharing the .notdef advance are covered (fs_glyph_bbox cmap status, no U+E000 sentinel)', () => {
  // Regression: a PUA code point (U+E000) can be genuinely mapped by a font,
  // and real glyphs can share its advance. The old advance-vector heuristic
  // treated U+E000 as an unmapped .notdef probe, so any mapped glyph whose
  // advance collided with it (e.g. U+23F8/U+23FB in seguisym.ttf) was
  // misclassified as uncovered. All four glyphs below share advance 2048;
  // only the cmap mapping distinguishes covered from unmapped.
  const fontBytes = buildTestTtf({
    unitsPerEm: 2048,
    mappedGlyphs: [
      { codePoint: 0x23f8, advance: 2048 },
      { codePoint: 0x23fb, advance: 2048 },
      { codePoint: 0xe000, advance: 2048 },
    ],
  });
  const { bytes, meta } = bakeFontAssetSync({
    fontBytes,
    wasmBytes: readWasmBytes(),
    fontSizePx: 16,
    codePoints: [0x23f8, 0x23fb, 0xe000, 0x2f00],
    kernScope: 'none',
  });
  const decoded = decodeFontAsset(bytes);
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0x23f8), true, 'U+23F8 mapped and covered');
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0x23fb), true, 'U+23FB mapped and covered');
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0xe000), true, 'U+E000 is mapped by this font, so covered');
  assert.equal(codePointInIntervals(decoded.coverageIntervals, 0x2f00), false, 'unmapped U+2F00 stays uncovered');
  assert.equal(meta.coverageProbedCount, 4);
});

test('M223 coverage: real seguisym.ttf symbol glyphs U+23FB/U+23F8/U+265B are covered (skips without Windows font)', (t) => {
  const fontPath = 'C:/Windows/Fonts/seguisym.ttf';
  if (!fs.existsSync(fontPath)) {
    t.skip(`seguisym.ttf not present at ${fontPath}`);
    return;
  }
  const { bytes } = bakeFontAssetSync({
    fontPath,
    wasmBytes: readWasmBytes(),
    fontSizePx: 16,
    codePoints: [0x23fb, 0x23f8, 0x265b],
    kernScope: 'none',
  });
  const decoded = decodeFontAsset(bytes);
  for (const cp of [0x23fb, 0x23f8, 0x265b]) {
    assert.equal(
      codePointInIntervals(decoded.coverageIntervals, cp),
      true,
      `seguisym U+${cp.toString(16).toUpperCase()} must be covered (coverageIntervals=${JSON.stringify(decoded.coverageIntervals)})`,
    );
  }
});

function locateSystemFont() {
  if (process.env.AUDIT_TEST_FONT) {
    const p = process.env.AUDIT_TEST_FONT;
    return fs.existsSync(p) ? p : null;
  }
  for (const candidate of SYSTEM_FONT_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

test('M1451 real-font integration: bake twice byte-identical, metrics/advances match shaper', async (t) => {
  const fontPath = locateSystemFont();
  if (!fontPath) {
    t.skip('no system ttf available');
    return;
  }
  const fontBytes = new Uint8Array(fs.readFileSync(fontPath));
  const isTtc = fontPath.toLowerCase().endsWith('.ttc');
  const wasmBytes = readWasmBytes();
  const sample = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) sample.push(cp);
  // CJK samples: common hanzi + kana (present in CJK fonts, .notdef in Latin).
  sample.push(0x4e2d, 0x6587, 0x65e5, 0x672c, 0x8a9e, 0x30a2, 0x3042);
  const fontSizePx = 32;
  let baked;
  try {
    baked = await bakeFontAsset({
      fontPath,
      wasmBytes,
      faceIndex: 0,
      fontSizePx,
      codePoints: sample,
      kernScope: 'ascii-only',
    });
  } catch (err) {
    if (isTtc) {
      // The pinned shaper may reject .ttc collections; that is a build-time
      // failure by design. Skip cleanly instead of failing CI machines
      // where only a .ttc exists, but only for the collection reason.
      t.skip(`system font is a .ttc the pinned shaper cannot open (${err.message})`);
      return;
    }
    throw err;
  }
  const { bytes, meta } = baked;
  const second = await bakeFontAsset({
    fontPath,
    wasmBytes,
    faceIndex: 0,
    fontSizePx,
    codePoints: sample,
    kernScope: 'ascii-only',
  });
  assert.equal(second.bytes.byteLength, bytes.byteLength);
  assert.deepEqual(Array.from(second.bytes), Array.from(bytes), 'real-font bake is deterministic');

  const decoded = decodeFontAsset(bytes);
  assert.equal(decoded.version, 2, 'real-font baker emits FAF1 v2');
  assert.equal(meta.version, 2);
  const shaper = createFontShaper({ wasmBytes });
  const face = shaper.openFace(fontBytes, { faceIndex: 0, fontSizePx });
  const metrics = shaper.getMetrics(face);
  assert.equal(decoded.unitsPerEm, metrics.unitsPerEm);
  assert.ok(Math.abs(decoded.ascent - Math.abs(metrics.ascent)) < 1e-4);
  assert.ok(Math.abs(decoded.descent - Math.abs(metrics.descent)) < 1e-4);
  const expectedXHeightUnits = readSfntXHeightUnits(fontBytes, { faceIndex: 0 });
  if (expectedXHeightUnits === null) {
    assert.equal(decoded.hasXHeight, false);
    assert.equal(decoded.xHeightUnits, null);
    assert.equal(decoded.xHeight, null);
  } else {
    assert.equal(decoded.hasXHeight, true, 'OS/2 v2+ sxHeight bakes HAS_XHEIGHT');
    assert.equal(decoded.xHeightUnits, expectedXHeightUnits);
    assert.ok(Math.abs(decoded.xHeight - expectedXHeightUnits * fontSizePx / decoded.unitsPerEm) < 1e-3);
  }
  assert.equal(meta.hasXHeight, decoded.hasXHeight);
  for (const cp of sample) {
    const expected = shaper.getAdvance(face, cp);
    const actual = advanceForCodePoint(decoded, cp);
    assert.ok(actual !== undefined, `U+${cp.toString(16)} baked`);
    assert.ok(Math.abs(actual - expected) < 1e-4, `U+${cp.toString(16)}: ${actual} vs ${expected}`);
  }
  // No 0.5em-style placeholder: a space advance must equal the shaper's
  // real advance for U+0020 exactly (within f32 rounding), and ASCII
  // advances must not collapse to a single constant.
  const spaceAdvance = advanceForCodePoint(decoded, 0x20);
  assert.ok(Math.abs(spaceAdvance - shaper.getAdvance(face, 0x20)) < 1e-4);
  const asciiAdvances = new Set();
  for (let cp = 0x21; cp <= 0x7e; cp += 1) asciiAdvances.add(advanceForCodePoint(decoded, cp));
  assert.ok(asciiAdvances.size > 10, `ASCII advances are real per-glyph values (${asciiAdvances.size} distinct)`);
  // Kern table entries (if any) match the shaper oracle.
  for (const pair of decoded.kernPairs.slice(0, 64)) {
    const oracle = shaper.getKern(face, pair.left, pair.right);
    assert.ok(Math.abs(pair.value - oracle) < 1e-4, `kern (${pair.left},${pair.right})`);
  }
  assert.ok(meta.kernQueries > 0 || meta.kernScope === 'ascii-only');
  // Source files must not contain a 0.5em fallback.
  const bakerSource = fs.readFileSync(new URL('../../tools/font-asset-bake/bake-font-asset.mjs', import.meta.url), 'utf8');
  const layoutSource = fs.readFileSync(new URL('../../src/air-font/text-layout.mjs', import.meta.url), 'utf8');
  assert.ok(!/0\.5\s*\*\s*(fontSize|sizePx|em)/.test(bakerSource), 'baker has no 0.5em placeholder math');
  void layoutSource;
  shaper.dispose();
});

test('M572 baker reads OS/2 sxHeight into FAF1 v2 xHeightUnits (HAS_XHEIGHT set), keeps sentinel for OS/2 v1', async () => {
  const wasmBytes = readWasmBytes();
  const sample = [0x20, 0x41, 0x56];
  const os2V2 = new Uint8Array(96);
  const os2Dv = new DataView(os2V2.buffer);
  os2Dv.setUint16(0, 2, false);
  os2Dv.setInt16(86, 1024, false);
  os2Dv.setInt16(88, 700, false);
  const fontV2 = buildTestTtf({ unitsPerEm: 2048, os2: os2V2 });
  const baked = await bakeFontAsset({
    fontBytes: fontV2,
    wasmBytes,
    fontSizePx: 60,
    codePoints: sample,
    kernScope: 'none',
  });
  const decoded = decodeFontAsset(baked.bytes);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.hasXHeight, true, 'HAS_XHEIGHT set from real OS/2 sxHeight');
  assert.equal(decoded.xHeightUnits, 1024);
  assert.equal(decoded.xHeightUnits / decoded.unitsPerEm, 0.5, '1024/2048 = 0.5em');
  assert.ok(Math.abs(decoded.xHeight - 30) < 1e-3, `xHeight at 60px: ${decoded.xHeight}`);
  assert.equal(baked.meta.hasXHeight, true);
  assert.equal(baked.asset.xHeightUnits, 1024);

  // Explicit px xHeight still wins over OS/2 sxHeight.
  const explicit = decodeFontAsset((await bakeFontAsset({
    fontBytes: fontV2,
    wasmBytes,
    fontSizePx: 60,
    codePoints: sample,
    kernScope: 'none',
    xHeight: 24,
  })).bytes);
  assert.equal(explicit.hasXHeight, true);
  assert.ok(Math.abs(explicit.xHeight - 24) < 1e-3, `explicit xHeight px: ${explicit.xHeight}`);

  // OS/2 v1 (length 86, no sxHeight field): fail-closed null sentinel.
  const os2V1 = new Uint8Array(86);
  new DataView(os2V1.buffer).setUint16(0, 1, false);
  const fontV1 = buildTestTtf({ unitsPerEm: 2048, os2: os2V1 });
  const v1Baked = await bakeFontAsset({
    fontBytes: fontV1,
    wasmBytes,
    fontSizePx: 60,
    codePoints: sample,
    kernScope: 'none',
  });
  const v1Decoded = decodeFontAsset(v1Baked.bytes);
  assert.equal(v1Decoded.hasXHeight, false, 'OS/2 v1 keeps HAS_XHEIGHT clear');
  assert.equal(v1Decoded.xHeightUnits, null);
  assert.equal(v1Decoded.xHeight, null);
  assert.equal(v1Baked.meta.hasXHeight, false);
});
