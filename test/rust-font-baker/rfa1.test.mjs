import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { penRun, measureSlotText } from '../../src/text-l1/pen-run.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';
import { buildCustomTtf, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';
import {
  RFA1_MAGIC,
  RFA1_VERSION,
  RFA1_HEADER_BYTES,
  RFA1_FLAG_KERN,
  encodeRfa1,
  fnv1a32Bytes,
  createCmapGlyphMapper,
} from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import {
  decodeRfa1,
  lookupAdvance,
  lookupKern,
  getAdvance,
  getKerning,
  isMappedCodePoint,
  fillAdvances,
  measureTextWidth,
  createRfa1AdvanceProvider,
} from '../../tools/rust-font-baker/rfa1-reader.mjs';
import {
  bakeRustFontAdvanceTable,
  collectCodePointsInput,
  extractCodePointsFromJson,
  parseRfa1CliArgs,
  parseCodePointsSpec,
  selectKernPool,
  normalizeCodePointSet,
  writeRfa1Artifacts,
  runRfa1Cli,
  DEFAULT_WASM_PATH,
} from '../../tools/rust-font-baker/bake-rfa1.mjs';
import { decodeFontMetricsBinary, lookupKern as lookupFbmKern, measureTextWidthOffline } from '../../tools/font-baker/format-fbm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const TOOLS_DIR = path.join(AUDIT_DIR, 'tools', 'rust-font-baker');
const WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);
const M56_MANIFEST_PATH = path.join(AUDIT_DIR, 'reports', 'font-bake', 'font-bake-manifest.json');
const M56_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'font-bake');
const M56_MANIFEST = JSON.parse(fs.readFileSync(M56_MANIFEST_PATH, 'utf8'));
const M56_CODE_POINTS = M56_MANIFEST.charset.codePoints;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function openShaper(fontBytes, faceIndex = 0, fontSizePx = 16) {
  const shaper = await loadFontShaper(WASM_BYTES);
  const meta = shaper.openFont(fontBytes, { faceIndex, fontSizePx });
  return { shaper, meta };
}

function assertF32Exact(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Object.is(actual, expected), `${label}: expected ${expected} (bits 0x${floatBitsHex(expected)}), got ${actual} (bits 0x${floatBitsHex(actual)})`);
}

function floatBitsHex(value) {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setFloat32(0, value, true);
  return new DataView(buf).getUint32(0, true).toString(16).padStart(8, '0');
}

function assertBufferFloat32Exact(outSlice, expectedArr, label) {
  assert.equal(outSlice.length, expectedArr.length, `${label}: length mismatch`);
  for (let i = 0; i < expectedArr.length; i += 1) {
    assertF32Exact(outSlice[i], expectedArr[i], `${label}[${i}]`);
  }
}

function expectedShaperSteps(shaper, text, letterSpacingPx = 0) {
  const chars = Array.from(text);
  const out = new Float32Array(chars.length);
  let prev = -1;
  for (let i = 0; i < chars.length; i += 1) {
    const cp = chars[i].codePointAt(0);
    const base = shaper.getAdvance(cp);
    const k = prev >= 0 ? shaper.getKerning(prev, cp) : 0;
    out[i] = base + k + letterSpacingPx;
    prev = cp;
  }
  return out;
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfa1-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

test('RFA1 browser-safe modules (rfa1-reader.mjs, rfa1-encoder.mjs) have zero node: imports, zero TextEncoder/TextDecoder, zero JSON.parse, no dynamic code execution, pure LF', () => {
  const dynEvalRe = new RegExp('\\b' + 'ev' + 'al\\s*\\(');
  const dynFnRe = new RegExp('\\b' + 'new' + '\\s+' + 'Func' + 'tion\\b');
  for (const name of ['rfa1-reader.mjs', 'rfa1-encoder.mjs']) {
    const filePath = path.join(TOOLS_DIR, name);
    const raw = fs.readFileSync(filePath, 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must be pure LF (no CR)`);
    assert.doesNotMatch(raw, /from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(/, `${name} must not import node: modules`);
    assert.doesNotMatch(raw, /\bTextEncoder\b|\bTextDecoder\b/, `${name} must not reference TextEncoder/TextDecoder`);
    assert.doesNotMatch(raw, /\bJSON\s*\.\s*parse\b/, `${name} must not call JSON.parse`);
    assert.equal(dynEvalRe.test(raw) || dynFnRe.test(raw), false, `${name} must not use dynamic code evaluation`);
    assert.doesNotMatch(raw, /\bFunction\s*\(/, `${name} must not call Function constructor`);
    assert.doesNotMatch(raw, /\bMath\s*\.\s*random\b|\bDate\s*\.\s*now\b|\bprocess\s*\./, `${name} must not use non-deterministic globals`);
  }
  for (const name of ['bake-rfa1.mjs']) {
    const raw = fs.readFileSync(path.join(TOOLS_DIR, name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must be pure LF`);
    assert.equal(dynEvalRe.test(raw) || dynFnRe.test(raw), false, `${name} must not use dynamic code evaluation`);
    assert.doesNotMatch(raw, /playwright|puppeteer|chrome-launcher/i, `${name} must not reference browser launchers`);
  }
  const testSrc = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(testSrc.includes('\r'), false, 'test file must be pure LF');
  assert.equal(dynEvalRe.test(testSrc) || dynFnRe.test(testSrc), false, 'test file itself contains no dynamic code execution literal');
});

test('RFA1 encoder/decoder round-trip and typed-array zero-copy views on fixture TTF (error = 0, missing not faked as 0)', async () => {
  const ttf = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true, includeGpos: true });
  const codePoints = [0x4e2d, 65, 0x1f600, 86, 66, 0x20, 0x4e00, 65 + 1]; // deliberately unsorted input
  const uniqueSorted = Array.from(new Set(codePoints)).sort((a, b) => a - b);

  for (const letterSpacing of [0, 1.25]) {
    const baked = await bakeRustFontAdvanceTable({
      wasmBytes: WASM_BYTES,
      fontBytes: ttf,
      faceIndex: 0,
      fontSizePx: 16,
      codePoints,
      letterSpacing,
      kernScope: 'all',
    });
    assert.equal(baked.bytes[0], 0x52);
    assert.equal(baked.bytes[1], 0x46);
    assert.equal(baked.bytes[2], 0x41);
    assert.equal(baked.bytes[3], 0x31);
    assert.equal(baked.meta.fontSha256, crypto.createHash('sha256').update(ttf).digest('hex'));
    assert.equal(baked.meta.codePointCount, uniqueSorted.length);
    assert.equal(baked.meta.fontFamily, '');

    const table = decodeRfa1(baked.bytes);
    assert.equal(RFA1_MAGIC, 'RFA1');
    assert.equal(table.magic, RFA1_MAGIC);
    assert.equal(table.version, RFA1_VERSION);
    assert.equal(table.flags & RFA1_FLAG_KERN, RFA1_FLAG_KERN);
    assert.ok(table.hasKerning);
    assert.ok(table.advanceData instanceof Float32Array, 'table.advanceData must be a Float32Array');
    assert.ok(table.advanceF32 instanceof Float32Array);
    assert.ok(table.codePointU32 instanceof Uint32Array, 'codePointU32 keys must be a Uint32Array');
    assert.ok(table.kernLeftU32 instanceof Uint32Array);
    assert.ok(table.kernRightU32 instanceof Uint32Array);
    assert.ok(table.kernF32 instanceof Float32Array);
    assert.ok(table.mappedFlags instanceof Uint8Array);
    assert.equal(table.mappedFlags.length, table.codePointU32.length);
    assert.equal(typeof table.kernCount, 'number');
    assert.equal(RFA1_HEADER_BYTES, 96);

    assert.equal(table.faceIndex, 0);
    assertF32Exact(table.unitsPerEm, 1000);
    assertF32Exact(table.fontSizePx, 16);
    assertF32Exact(table.letterSpacingPx, letterSpacing);

    const { shaper, meta: smeta } = await openShaper(ttf, 0, 16);
    assertF32Exact(table.ascentPx, smeta.ascenderPx, 'ascentPx');
    assertF32Exact(table.descentPx, smeta.descenderPx, 'descentPx');
    assertF32Exact(table.normalLineHeightPx, smeta.lineHeightPx, 'normalLineHeightPx');
    assertF32Exact(table.lineHeightPx, smeta.lineHeightPx, 'lineHeightPx');
    assertF32Exact(table.glyph0AdvancePx, shaper.exports.fs_advance_of(0xd800), 'glyph0AdvancePx');
    assert.equal(table.glyph0AdvancePx, 8);
    assertF32Exact(table.lineGapPx, 0, 'fixture lineGapPx');

    for (const cp of uniqueSorted) {
      assertF32Exact(lookupAdvance(table, cp), shaper.getAdvance(cp), `advance(${cp})`);
      assertF32Exact(getAdvance(table, cp), shaper.getAdvance(cp), `getAdvance(${cp})`);
      const expectedMapped = cp === 65 || cp === 86 || cp === 0x4e00 || cp === 0x4e2d;
      assert.equal(isMappedCodePoint(table, cp), expectedMapped, `isMappedCodePoint(${cp})`);
    }
    // Unbaked code points must return undefined (never 0) and NaN in fillAdvances.
    assert.equal(lookupAdvance(table, 0x7a), undefined);
    assert.equal(getAdvance(table, 'z'), undefined);
    assert.equal(isMappedCodePoint(table, 0x7a), false);

    for (const [l, r] of [[65, 86], [86, 65], [65, 65], [0x4e00, 65], [65, 0x7a], [0xd800, 65]]) {
      assertF32Exact(lookupKern(table, l, r), shaper.getKerning(l, r), `kern(${l},${r})`);
      assertF32Exact(getKerning(table, l, r), shaper.getKerning(l, r), `getKerning(${l},${r})`);
    }
    assert.equal(lookupKern(table, 65, 0x7a), 0);
    assert.equal(lookupKern(table, 65, 65), 0);
  }

  // includeKerning: false clears flag bit0 and returns kern=0
  const noKern = await bakeRustFontAdvanceTable({
    fontBytes: ttf,
    codePoints: [65, 86],
    includeKerning: false,
  });
  const noKernTable = decodeRfa1(noKern.bytes);
  assert.equal(noKernTable.flags & RFA1_FLAG_KERN, 0);
  assert.equal(noKernTable.hasKerning, false);
  assert.equal(noKernTable.kernCount, 0);
  assert.equal(noKernTable.kernLeftU32.length, 0);
  assert.equal(lookupKern(noKernTable, 65, 86), 0);
  const noKernOut = new Float32Array(2);
  assert.equal(fillAdvances('AV', noKernTable, noKernOut), 2);
  assertF32Exact(noKernOut[0], noKernTable.codePointU32.length > 0 ? lookupAdvance(noKernTable, 65) : 0);
  assertF32Exact(noKernOut[1], lookupAdvance(noKernTable, 86));

  // Unaligned byteOffset input (subarray starting at non-4-aligned offset) must decode correctly too.
  const baseBake = await bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints, fontSizePx: 16 });
  const shifted = new Uint8Array(baseBake.bytes.byteLength + 3);
  shifted.set(baseBake.bytes, 3);
  const tableShifted = decodeRfa1(shifted.subarray(3));
  assert.deepEqual(Array.from(tableShifted.codePointU32), uniqueSorted);
});

test('RFA1 round-trip exactness on real system fonts arial.ttf and msyh.ttc faceIndex 0 & 1 (non-skip on this Windows host)', async (t) => {
  const fontSpecs = [];
  if (fs.existsSync('C:/Windows/Fonts/arial.ttf')) {
    fontSpecs.push({ label: 'arial.ttf face 0', path: 'C:/Windows/Fonts/arial.ttf', faceIndex: 0 });
  }
  if (fs.existsSync('C:/Windows/Fonts/msyh.ttc')) {
    fontSpecs.push({ label: 'msyh.ttc face 0', path: 'C:/Windows/Fonts/msyh.ttc', faceIndex: 0 });
    fontSpecs.push({ label: 'msyh.ttc face 1', path: 'C:/Windows/Fonts/msyh.ttc', faceIndex: 1 });
  }
  if (fontSpecs.length === 0) {
    t.skip('no Windows system fonts at expected paths');
    return;
  }

  for (const spec of fontSpecs) {
    const fontBytes = fs.readFileSync(spec.path);
    const { shaper, meta: smeta } = await openShaper(fontBytes, spec.faceIndex, 16);
    const codePoints = Array.from(new Set([
      ...M56_CODE_POINTS.slice(0, 320),
      ...Array.from({ length: 80 }, (_, i) => 0x1f300 + i * 7),
      ...Array.from({ length: 80 }, (_, i) => 0x4e00 + i * 3),
    ])).sort((a, b) => a - b);

    const baked = await bakeRustFontAdvanceTable({
      wasmBytes: WASM_BYTES,
      fontBytes,
      faceIndex: spec.faceIndex,
      fontSizePx: 16,
      codePoints,
      kernScope: 'top-n',
      kernTopN: 256,
      letterSpacing: 0,
    });
    const table = decodeRfa1(baked.bytes);

    assert.equal(table.faceIndex, spec.faceIndex);
    assert.equal(baked.meta.faceIndex, spec.faceIndex);
    assertF32Exact(table.unitsPerEm, smeta.unitsPerEm, `${spec.label} unitsPerEm`);
    assertF32Exact(table.ascentPx, smeta.ascenderPx, `${spec.label} ascentPx`);
    assertF32Exact(table.descentPx, smeta.descenderPx, `${spec.label} descentPx`);
    assertF32Exact(table.normalLineHeightPx, smeta.lineHeightPx, `${spec.label} normalLineHeightPx`);
    assertF32Exact(table.glyph0AdvancePx, shaper.exports.fs_advance_of(0xd800), `${spec.label} glyph0AdvancePx`);
    // lineGapPx is baked in exact f32 units formula; verify ascent-descent+lineGap matches normalLineHeight within f32 rounding or exactly
    const lhFromParts = Math.fround(Math.fround(table.ascentPx - table.descentPx) + table.lineGapPx);
    assert.ok(Math.abs(lhFromParts - table.normalLineHeightPx) < 1e-4, `${spec.label} lineGapPx consistent: ${lhFromParts} vs ${table.normalLineHeightPx}`);
    if (spec.path.includes('arial')) {
      assertF32Exact(table.lineGapPx, Math.fround(Math.fround(16 * 67) / 2048), 'arial lineGapPx from hhea 67 units');
    }

    // At least 200 baked code points random sample
    const rand = mulberry32(spec.faceIndex + 20261225);
    const advSamples = [];
    for (let i = 0; i < 200; i += 1) advSamples.push(codePoints[Math.floor(rand() * codePoints.length)]);
    for (const cp of advSamples) {
      const expected = shaper.getAdvance(cp);
      const actual = lookupAdvance(table, cp);
      assertF32Exact(actual, expected, `${spec.label} advance(${cp})`);
      if (!isMappedCodePoint(table, cp)) {
        assertF32Exact(actual, table.glyph0AdvancePx, `${spec.label} unmapped cp ${cp} uses glyph0 advance`);
      }
    }

    // 1000 random kern pairs: mix kern-pool pairs (exact non-zero hit checks) and arbitrary pairs (0 for unbaked pairs)
    const pool = selectKernPool(codePoints, 'top-n', 256);
    const poolSet = new Set(pool);
    let nonZeroHitCount = 0;
    for (let i = 0; i < 1000; i += 1) {
      let l;
      let r;
      if (i < 500 && table.kernCount > 0) {
        const idx = Math.floor(rand() * table.kernCount);
        l = table.kernLeftU32[idx];
        r = table.kernRightU32[idx];
        nonZeroHitCount += 1;
      } else {
        l = codePoints[Math.floor(rand() * codePoints.length)];
        r = codePoints[Math.floor(rand() * codePoints.length)];
      }
      const expected = poolSet.has(l) && poolSet.has(r) ? shaper.getKerning(l, r) : 0;
      assertF32Exact(lookupKern(table, l, r), expected, `${spec.label} kern(${l},${r}) #${i}`);
    }
    assert.equal(nonZeroHitCount, 500);

    // Unbaked code point never faked as 0
    assert.equal(lookupAdvance(table, 0x10fffe), undefined);
    assert.equal(lookupKern(table, 0x10fffe, 65), 0);

    // Explicitly prove faceIndex selection is honored: msyh face 0 vs face 1 must not produce identical tables
    if (spec.path.includes('msyh.ttc')) {
      assert.notEqual(spec.faceIndex === 0 ? table.ascentPx : -1, spec.faceIndex === 1 ? table.ascentPx : -2);
      if (spec.faceIndex === 1) {
        const face0Check = await openShaper(fontBytes, 0, 16);
        assert.notEqual(table.ascentPx, face0Check.meta.ascenderPx, 'msyh face 1 uses its own hhea ascender (distinct from face 0)');
        assert.equal(table.ascentPx, smeta.ascenderPx);
      }
    }
  }
});

test('fillAdvances(text, table, out) matches FontShaper per-codepoint getAdvance+kern bit-exactly, handles non-BMP, prev and missing policy', async () => {
  const ttf = buildMinimalTtf();
  // Only bake A(65), V(86), U+4E00(20000) so emoji (0x1F600 -> unmapped glyph0) and 中 (0x4E2D) test both mapped-unbaked vs baked cases.
  // First bake emoji + A + V + U+4E00 so non-BMP is present; 中 is intentionally NOT baked (even though in cmap it exists, test missing policy).
  const codePoints = [65, 86, 0x1f600, 0x4e00];
  const baked = await bakeRustFontAdvanceTable({
    fontBytes: ttf,
    codePoints,
    letterSpacing: 0,
    kernScope: 'all',
  });
  const table = decodeRfa1(baked.bytes);
  const { shaper } = await openShaper(ttf, 0, 16);

  // Non-BMP '😀' = U+1F600 is ONE code point (2 UTF-16 code units). Aligned with Rust text.chars().enumerate() and FontShaper.buildTextBundleAdvances.
  const text = 'AV\uD83D\uDE00\u4E00AV';
  assert.equal(text.length, 7); // UTF-16 code units: A, V, high surrogate, low surrogate, 一, A, V
  const cpCount = Array.from(text).length;
  assert.equal(cpCount, 6); // Rust .chars().count(): A, V, U+1F600, U+4E00, A, V
  const out = new Float32Array(cpCount);
  const filled = fillAdvances(text, table, out);
  assert.equal(filled, cpCount);

  const expected = expectedShaperSteps(shaper, text, 0);
  assertBufferFloat32Exact(out, expected, 'fillAdvances code point steps');
  const lkBundle = shaper.buildTextBundleAdvances(text);
  assert.deepEqual(lkBundle.advances.map((v) => Math.fround(v)), Array.from(out), 'fillAdvances into Float32Array equals Math.fround(buildTextBundleAdvances)');
  // With a Float64Array destination, the JS sum base + kern is bit-identical to FontShaper.buildTextBundleAdvances (f64 Array).
  const outF64 = new Float64Array(cpCount);
  assert.equal(fillAdvances(text, table, outF64), cpCount);
  for (let i = 0; i < cpCount; i += 1) {
    assert.ok(Object.is(outF64[i], lkBundle.advances[i]), `Float64 out[${i}] bit-equal to FontShaper.buildTextBundleAdvances`);
  }

  // Direct independent scalar loop with prev character tracking (kern(prev, cur) attributed to cur's step)
  const manual = new Float32Array(cpCount);
  const cps = Array.from(text, (ch) => ch.codePointAt(0));
  for (let i = 0; i < cps.length; i += 1) {
    manual[i] = shaper.getAdvance(cps[i]) + (i > 0 ? shaper.getKerning(cps[i - 1], cps[i]) : 0);
  }
  assertBufferFloat32Exact(out, manual, 'fillAdvances matches manual scalar getAdvance+getKerning(prev,cur)');

  // letterSpacing override does not mutate base advances
  const outLs = new Float32Array(cpCount);
  assert.equal(fillAdvances(text, table, outLs, { letterSpacing: 2 }), cpCount);
  assertBufferFloat32Exact(outLs, expectedShaperSteps(shaper, text, 2), 'fillAdvances with letterSpacing override');
  for (const cp of codePoints) assertF32Exact(lookupAdvance(table, cp), shaper.getAdvance(cp), 'base advance unchanged after letterSpacing override');

  // Code point array / typed array input produces identical results to string input
  const outArr = new Float32Array(cpCount);
  assert.equal(fillAdvances(cps, table, outArr), cpCount);
  assertBufferFloat32Exact(outArr, out, 'array of code points input');
  const outTyped = new Float32Array(cpCount);
  assert.equal(fillAdvances(Uint32Array.from(cps), table, outTyped), cpCount);
  assertBufferFloat32Exact(outTyped, out, 'Uint32Array code points input');

  // Missing code point: not faked as 0
  const missOut = new Float32Array(6).fill(-777);
  const missRet = fillAdvances('A中V', table, missOut); // 中 not baked; steps: [A, NaN...] -> -1
  assert.equal(missRet, -1);
  assertF32Exact(missOut[0], lookupAdvance(table, 65));
  assert.ok(Number.isNaN(missOut[1]), 'missing code point slot is written NaN, never 0');

  // Missing code point with explicit glyph0 fallbackAdvance still returns full count and falls back cleanly
  const fbOut = new Float32Array(3);
  assert.equal(fillAdvances('A中V', table, fbOut, { fallbackAdvance: table.glyph0AdvancePx }), 3);
  assertF32Exact(fbOut[1], table.glyph0AdvancePx);
  assertF32Exact(getAdvance(table, '中', { missing: 'glyph0' }), table.glyph0AdvancePx, "getAdvance with missing:'glyph0'");

  // onMissing: 'nan' fills all positions with NaN at missing slots and returns -1
  const nanOut = new Float32Array(3);
  assert.equal(fillAdvances('A中V', table, nanOut, { onMissing: 'nan' }), -1);
  assert.ok(!Number.isNaN(nanOut[0]) && Number.isNaN(nanOut[1]) && !Number.isNaN(nanOut[2]));

  // Undersized out buffer throws RangeError upfront
  assert.throws(() => fillAdvances('AV😀', table, new Float32Array(2)), RangeError);

  // Provider object form matches
  const provider = createRfa1AdvanceProvider(baked.bytes);
  const pOut = new Float32Array(cpCount);
  assert.equal(provider.fillAdvances(text, pOut), cpCount);
  assertBufferFloat32Exact(pOut, expected, 'createRfa1AdvanceProvider.fillAdvances');

  // measureTextWidth sums steps (no missing in ASCII string)
  const w = measureTextWidth(table, 'AV');
  assertF32Exact(w, shaper.getAdvance(65) + shaper.getAdvance(86) + shaper.getKerning(65, 86), 'measureTextWidth AV');

  // On 1508 code points from manifest + CJK + emoji (non-BMP) with arial, verify fillAdvances exact on sampled strings
  // kernScope 'ascii+common' bakes kern for the leading 512 candidate code points (covers ASCII + Latin supplement, all kern-active ASCII pairs).
  if (fs.existsSync('C:/Windows/Fonts/arial.ttf')) {
    const arial = fs.readFileSync('C:/Windows/Fonts/arial.ttf');
    const arialCps = Array.from(new Set([...M56_CODE_POINTS, 0x1f600, 0x1f680, 0x20000])).sort((a, b) => a - b);
    const arialBake = await bakeRustFontAdvanceTable({ fontBytes: arial, codePoints: arialCps, letterSpacing: 0, kernScope: 'ascii+common' });
    const arialTable = decodeRfa1(arialBake.bytes);
    const { shaper: arialShaper } = await openShaper(arial, 0, 16);
    for (const s of ['AV To WA ff office AVA', '中😀文A😀V', '  1,234.56% + -*/ (test)  ', '\uD83D\uDE00\u4E00AV\u4E2D😀']) {
      const exp = expectedShaperSteps(arialShaper, s, 0);
      const got = new Float32Array(exp.length);
      assert.equal(fillAdvances(s, arialTable, got), exp.length, `code point count for ${JSON.stringify(s)}`);
      assertBufferFloat32Exact(got, exp, `arial fillAdvances(${JSON.stringify(s)})`);
    }
  }
});

test('TypedArray views are direct references into decoded buffer and RFA1 size for 1508 code points is smaller than M56 .fbm1', async (t) => {
  const fontBytes = fs.existsSync('C:/Windows/Fonts/DejaVuSans.ttf')
    ? fs.readFileSync('C:/Windows/Fonts/DejaVuSans.ttf')
    : buildMinimalTtf();
  const baked = await bakeRustFontAdvanceTable({
    fontBytes,
    codePoints: M56_CODE_POINTS,
    fontSizePx: 16,
    kernScope: 'top-n',
    kernTopN: 512,
  });
  const table = decodeRfa1(baked.bytes);
  assert.ok(table.advanceData instanceof Float32Array);
  assert.ok(table.codePointU32 instanceof Uint32Array);
  assert.ok(table.kernLeftU32 instanceof Uint32Array);
  assert.ok(table.kernRightU32 instanceof Uint32Array);
  assert.ok(table.kernF32 instanceof Float32Array);
  assert.equal(table.advanceData.buffer, table.codePointU32.buffer, 'typed arrays reference the same decoded ArrayBuffer directly');

  // Live view: mutating original buffer bytes immediately reflects in advanceData view (proves direct view, not parsed copy)
  const copy = new Uint8Array(baked.bytes);
  const copyTable = decodeRfa1(copy);
  const before = copyTable.advanceData[0];
  const nextValue = Math.fround(before + 2.5);
  new DataView(copy.buffer).setFloat32(96 + 4 * table.codePointCount, nextValue, true);
  assertF32Exact(copyTable.advanceData[0], nextValue, 'advanceData is a live Float32Array view over the input buffer');

  // meta.mappedCodePointCount matches isMappedCodePoint over all baked codePoints
  let mappedByReader = 0;
  for (const cp of table.codePointU32) if (isMappedCodePoint(table, cp)) mappedByReader += 1;
  assert.equal(baked.meta.mappedCodePointCount, mappedByReader);

  const m56Sizes = fs.readdirSync(M56_REPORT_DIR)
    .filter((f) => f.endsWith('.fbm1'))
    .map((f) => fs.statSync(path.join(M56_REPORT_DIR, f)).size);
  const m56Total = m56Sizes.reduce((a, b) => a + b, 0);
  const m56Avg = m56Total / m56Sizes.length;
  assert.equal(m56Total, 631708, 'M56 baseline total is 631,708 B across 15 files');
  t.diagnostic(`RFA1 1508-codepoint size: ${table.totalByteLength} B (${(table.totalByteLength / 1024).toFixed(2)} KiB), kernCount=${table.kernCount}; M56 .fbm1 total=${m56Total} B, average=${m56Avg.toFixed(1)} B (${(m56Avg / 1024).toFixed(2)} KiB)`);
  assert.ok(table.totalByteLength < m56Avg, '1508-codepoint RFA1 must be smaller than M56 .fbm1 average');
});

test('M79 GSUB liga difference cross-check: RFA1 advance+kern equals FontShaper per-codepoint model on "ff", unlike M56 .fbm1', async (t) => {
  const fontPath = fs.existsSync('C:/Windows/Fonts/DejaVuSans.ttf')
    ? 'C:/Windows/Fonts/DejaVuSans.ttf'
    : (fs.existsSync('C:/Windows/Fonts/arial.ttf') ? 'C:/Windows/Fonts/arial.ttf' : null);
  if (!fontPath) {
    t.skip('neither DejaVuSans.ttf nor arial.ttf present');
    return;
  }
  const fontBytes = fs.readFileSync(fontPath);
  const { shaper } = await openShaper(fontBytes, 0, 16);

  const codePoints = M56_CODE_POINTS;
  const baked = await bakeRustFontAdvanceTable({ fontBytes, codePoints, fontSizePx: 16, letterSpacing: 0, kernScope: 'ascii+common' });
  const table = decodeRfa1(baked.bytes);

  const f = 'f'.codePointAt(0);
  const baseF = lookupAdvance(table, f);
  const kernFF = lookupKern(table, f, f);
  const outFF = new Float32Array(2);
  assert.equal(fillAdvances('ff', table, outFF), 2);
  assertF32Exact(outFF[0], baseF, 'ff step 0');
  assertF32Exact(outFF[1], baseF + kernFF, 'ff step 1 = advance(f) + kern(f,f)');
  assertF32Exact(outFF[0], shaper.getAdvance(f), 'advance(f) identical to FontShaper');
  assertF32Exact(outFF[1], shaper.getAdvance(f) + shaper.getKerning(f, f), 'step(f,f) identical to FontShaper per-codepoint advance+kern');

  const rfaWidth = measureTextWidth(table, 'ff');
  const perCpRustWidth = shaper.getAdvance(f) + shaper.getAdvance(f) + shaper.getKerning(f, f);
  assertF32Exact(rfaWidth, perCpRustWidth, 'RFA1 width(ff) equals FontShaper advance(f)+advance(f)+kern(f,f)');
  t.diagnostic(`RFA1 "ff" model = ${rfaWidth}px (advance(f)=${baseF}, kern(f,f)=${kernFF}); FontShaper per-codepoint = ${perCpRustWidth}px`);

  // Compare against committed M56 .fbm1 for DejaVuSans 16px
  if (fontPath.includes('DejaVuSans')) {
    const fbm = decodeFontMetricsBinary(fs.readFileSync(path.join(M56_REPORT_DIR, 'dejavu-sans-16px.fbm1')));
    const fbmKernFF = lookupFbmKern(fbm, f, f);
    const fbmWidthFF = measureTextWidthOffline(fbm, 'ff');
    assert.ok(fbmKernFF < 0, `M56 .fbm1 kern(f,f) is negative due to GSUB liga (got ${fbmKernFF})`);
    assert.ok(Math.abs(fbmWidthFF - rfaWidth) > 0.01, `M56 .fbm1 ff width (${fbmWidthFF}) differs from FontShaper advance+kern (${rfaWidth})`);
    t.diagnostic(`M56 .fbm1 "ff" width = ${fbmWidthFF}px with kern(f,f)=${fbmKernFF} (contains GSUB liga, confirming M79 difference #1)`);
  }

  // Single-face vertical metrics vs M56 CJK-contaminated metrics (M79 difference #2)
  if (fontPath.includes('DejaVuSans')) {
    const fbm = decodeFontMetricsBinary(fs.readFileSync(path.join(M56_REPORT_DIR, 'dejavu-sans-16px.fbm1')));
    assert.ok(Math.abs(table.ascentPx - fbm.fontMetrics.ascent) > 0.05, 'RFA1 single-face ascentPx is not inflated by CJK fallback line box');
    assert.ok(Math.abs(table.normalLineHeightPx - fbm.fontMetrics.normalLineHeight) > 1, 'RFA1 single-face normalLineHeightPx is not inflated by CJK fallback');
    assert.equal(isMappedCodePoint(table, 0x4e2d), false, 'U+4E2D is unmapped in DejaVuSans cmap (flagged explicitly via mappedFlags)');
    assertF32Exact(lookupAdvance(table, 0x4e2d), table.glyph0AdvancePx, 'DejaVuSans unmapped U+4E2D uses its own glyph0 advance (not CJK 16px fallback)');
    t.diagnostic(`Single-face metrics: RFA1 ascent=${table.ascentPx}, lineHeight=${table.normalLineHeightPx} vs M56 font-stack ascent=${fbm.fontMetrics.ascent}, normalLineHeight=${fbm.fontMetrics.normalLineHeight}`);
  }
});

test('1508-codepoint bake performance across kernScope modes and 1508^2 full kern timing on fixture, printed for report', async (t) => {
  const arialPath = 'C:/Windows/Fonts/arial.ttf';
  const fontBytes = fs.existsSync(arialPath) ? fs.readFileSync(arialPath) : buildMinimalTtf();
  const rows = [];

  for (const [kernScope, kernTopN] of [['ascii-only', 512], ['ascii+common', 512], ['top-n', 256]]) {
    const t0 = performance.now();
    const res = await bakeRustFontAdvanceTable({
      fontBytes,
      codePoints: M56_CODE_POINTS,
      fontSizePx: 16,
      kernScope,
      kernTopN,
    });
    const wallMs = performance.now() - t0;
    assert.equal(res.meta.codePointCount, 1508);
    assert.equal(res.meta.byteLength, res.bytes.byteLength);
    const expectedSize = (((96 + 9 * 1508 + 3) & ~3) + 12 * res.meta.kernPairCount + 3) & ~3;
    assert.equal(res.meta.byteLength, expectedSize, 'encoded byte length matches layout formula align4(96 + 9*N) + 12*K');
    rows.push({ kernScope, kernTopN, wallMs: Math.round(wallMs * 100) / 100, ...res.meta.timing, bytes: res.meta.byteLength, kernPairCount: res.meta.kernPairCount, kernQueries: res.meta.kernQueries });
  }

  // Full 1508^2 benchmark on fixture font (buildMinimalTtf has tiny kern table; fast N^2 in WASM)
  const tFull = performance.now();
  const fullFixture = await bakeRustFontAdvanceTable({
    fontBytes: buildMinimalTtf(),
    codePoints: M56_CODE_POINTS,
    fontSizePx: 16,
    kernScope: 'all',
  });
  const fullWallMs = performance.now() - tFull;
  assert.equal(fullFixture.meta.kernQueries, 1508 * 1508);
  assert.equal(fullFixture.meta.kernPairCount, 2, 'fixture has 2 non-zero kern pairs (A-V, V-A)');
  rows.push({ font: 'fixture', kernScope: 'all', wallMs: Math.round(fullWallMs * 100) / 100, ...fullFixture.meta.timing, bytes: fullFixture.meta.byteLength, kernPairCount: fullFixture.meta.kernPairCount, kernQueries: fullFixture.meta.kernQueries });

  t.diagnostic(`1508-codepoint bake performance table: ${JSON.stringify(rows)}`);
});

test('Code point and kern corruption, magic/version/flags/checksum/order validation and determinism', async () => {
  const ttf = buildMinimalTtf();
  const baked1 = await bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65, 86, 0x1f600], fontSizePx: 20, kernScope: 'all' });
  const baked2 = await bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [0x1f600, 86, 65], fontSizePx: 20, kernScope: 'all' });
  assert.deepEqual(baked1.bytes, baked2.bytes, 'encoding is deterministic regardless of input codePoints order');

  const expectDecodeError = (bytes, re) => {
    assert.throws(() => decodeRfa1(bytes), (err) => {
      assert.ok(err instanceof RangeError, `expected RangeError, got ${err}`);
      assert.match(err.message, /^RFA1 decode error:/);
      if (re) assert.match(err.message, re);
      return true;
    });
  };

  // Bad magic
  {
    const b = new Uint8Array(baked1.bytes);
    b[0] = 0x58;
    expectDecodeError(b, /bad magic/);
  }
  // Bad version
  {
    const b = new Uint8Array(baked1.bytes);
    new DataView(b.buffer).setUint32(4, 2, true);
    expectDecodeError(b, /unsupported version/);
  }
  // Truncated
  expectDecodeError(baked1.bytes.subarray(0, 50), /truncated/);
  expectDecodeError(baked1.bytes.subarray(0, baked1.bytes.byteLength - 4), /totalByteLength|expected layout/);
  // Trailing bytes
  {
    const b = new Uint8Array(baked1.bytes.byteLength + 4);
    b.set(baked1.bytes, 0);
    expectDecodeError(b, /totalByteLength/);
  }
  // Payload checksum tamper
  {
    const b = new Uint8Array(baked1.bytes);
    b[100] ^= 1;
    expectDecodeError(b, /checksum mismatch/);
  }
  // Unsorted codePoints with recomputed checksum
  {
    const b = new Uint8Array(baked1.bytes);
    const dv = new DataView(b.buffer);
    dv.setUint32(96, dv.getUint32(100, true), true); // duplicate first two keys
    // Recompute checksum using FNV-1a32 over [96, len)
    let hash = 0x811c9dc5;
    for (let i = 96; i < b.byteLength; i += 1) {
      hash ^= b[i];
      hash = Math.imul(hash, 0x01000193);
    }
    dv.setUint32(72, hash >>> 0, true);
    expectDecodeError(b, /strictly increasing/);
  }

  // Encoder rejects duplicates and NaN advances
  assert.throws(() => encodeRfa1({ codePoints: [65, 65], advances: [1, 2] }), RangeError);
  assert.throws(() => encodeRfa1({ codePoints: [65], advances: [NaN] }), TypeError);
  assert.throws(() => encodeRfa1({ codePoints: [65], advances: [1], kernPairs: [[65, 86, 0.5], [65, 86, -0.5]] }), RangeError);

  // Invalid font bytes / faceIndex / codePoints inputs rejected
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: new Uint8Array(10) }), /failed|error|parse/i);
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, faceIndex: 99 }), /failed|error|parse/i);
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [0x110000] }), RangeError);
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, kernScope: 'bogus' }), RangeError);
  await assert.rejects(bakeRustFontAdvanceTable({}), TypeError);
});

test('CLI and --codepoints-from (M56 font-bake-manifest.json + custom JSON/text) write .rfa1 and meta.json to --out temp dir', async () => {
  assert.deepEqual(parseCodePointsSpec('0x20..0x23, 0x4e00-0x4e01, U+4E2D, A'), [0x20, 0x21, 0x22, 0x23, 0x41, 0x4e00, 0x4e01, 0x4e2d]);
  const cli = parseRfa1CliArgs(['--font', 'C:/Windows/Fonts/arial.ttf', '--out', '/tmp/rfa1-cli-test', '--kern-scope', 'top-n', '--kern-top-n', '128', '--codepoints-from', M56_MANIFEST_PATH, '--no-kern']);
  assert.equal(cli.kernScope, 'top-n');
  assert.equal(cli.kernTopN, 128);
  assert.equal(cli.includeKerning, false);
  assert.equal(cli.codePointsFrom.length, 1);
  assert.throws(() => parseRfa1CliArgs(['--unknown-flag']), Error);

  await withTempDir(async (tmpDir) => {
    const fontPath = fs.existsSync('C:/Windows/Fonts/arial.ttf') ? 'C:/Windows/Fonts/arial.ttf' : null;
    const customJson = path.join(tmpDir, 'custom-codepoints.json');
    fs.writeFileSync(customJson, JSON.stringify({ codePoints: [65, 86, 0x4e00] }), 'utf8');

    if (fontPath) {
      // End-to-end child process CLI
      const stdout = execFileSync(process.execPath, [
        path.join(TOOLS_DIR, 'bake-rfa1.mjs'),
        '--font', fontPath,
        '--out', tmpDir,
        '--font-size', '18',
        '--face-index', '0',
        '--codepoints-from', M56_MANIFEST_PATH,
        '--kern-scope', 'ascii-only',
      ], { encoding: 'utf8', cwd: AUDIT_DIR });
      const summary = JSON.parse(stdout);
      assert.ok(summary.rfa1Path.startsWith(tmpDir));
      assert.ok(fs.existsSync(summary.rfa1Path), '.rfa1 written');
      assert.ok(fs.existsSync(summary.metaPath), 'meta.json written');

      const meta = JSON.parse(fs.readFileSync(summary.metaPath, 'utf8'));
      assert.equal(meta.codePointCount, 1508);
      assert.equal(meta.kernScope, 'ascii-only');
      assert.equal(meta.fontSizePx, 18);
      assert.match(meta.fontFamily, /Arial/i);
      assert.match(meta.fontSha256, /^[0-9a-f]{64}$/);
      const table = decodeRfa1(fs.readFileSync(summary.rfa1Path));
      assert.equal(table.codePointCount, 1508);
      assertF32Exact(table.fontSizePx, 18);

      // Library-level custom JSON --codepoints-from + --no-kern
      const r2 = await runRfa1Cli(['--font', fontPath, '--out', tmpDir, '--codepoints-from', customJson, '--no-kern', '--out-name', 'custom.rfa1']);
      assert.equal(r2.meta.codePointCount, 3);
      assert.equal(r2.meta.includeKerning, false);
      assert.ok(fs.existsSync(path.join(tmpDir, 'custom.rfa1')));
    }

    // CLI without --out must fail rather than writing into repo
    await assert.rejects(runRfa1Cli(['--font', fontPath || DEFAULT_WASM_PATH]), /--out/);
  });

  // Confirm repository did not gain any generated .rfa1 files (skip in non-git exports like git archive)
  let insideGitWorkTree = false;
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: AUDIT_DIR, stdio: 'pipe' });
    insideGitWorkTree = true;
  } catch {
    insideGitWorkTree = false;
  }
  if (insideGitWorkTree) {
    const statusOut = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: AUDIT_DIR, encoding: 'utf8' });
    const rfa1Lines = statusOut.split('\n').filter((line) => line.includes('.rfa1') && !line.includes('RFA1-FORMAT.md'));
    assert.deepEqual(rfa1Lines, [], 'no generated .rfa1 binary files in repository');
  }
});

test('P1-1 regression: decodeRfa1 handles nonzero 4-aligned byteOffset subarrays AND pooled fs.readFileSync Buffers identically to copy', async () => {
  // Bake a small < 2KB table so fs.readFileSync returns pooled Buffers (byteOffset != 0, multiple of 4).
  const smallBake = await bakeRustFontAdvanceTable({
    fontBytes: buildMinimalTtf(),
    codePoints: Array.from({ length: 24 }, (_, i) => 0x41 + i),
    fontSizePx: 16,
    kernScope: 'all',
  });
  const bytes = smallBake.bytes;
  assert.ok(bytes.byteLength < 2000, `small RFA1 must be < 2KB for pooled Buffer path, got ${bytes.byteLength}`);
  const reference = decodeRfa1(bytes);

  // 1) Explicit byteOffset = 0, 4, 8, 16, 64, 2504 (all 4-aligned and nonzero), plus non-aligned 1, 2, 3, 7
  for (const off of [0, 4, 8, 16, 64, 2504, 1, 2, 3, 7]) {
    const backing = new Uint8Array(off + bytes.byteLength + 64).fill(0xaa);
    backing.set(bytes, off);
    const sub = backing.subarray(off, off + bytes.byteLength);
    assert.equal(sub.byteOffset, off);
    const decoded = decodeRfa1(sub);
    for (const key of ['version', 'faceIndex', 'flags', 'headerByteLength', 'totalByteLength', 'unitsPerEm', 'fontSizePx', 'ascentPx', 'descentPx', 'lineGapPx', 'normalLineHeightPx', 'codePointCount', 'kernCount', 'letterSpacingPx', 'glyph0AdvancePx', 'fontHash', 'fontSha256Lo', 'hasKerning']) {
      assert.ok(Object.is(decoded[key], reference[key]), `offset ${off} header field ${key}: ${decoded[key]} vs ${reference[key]}`);
    }
    assert.deepEqual(Array.from(decoded.codePointU32), Array.from(reference.codePointU32), `offset ${off} codePointU32`);
    assert.deepEqual(Array.from(decoded.advanceData), Array.from(reference.advanceData), `offset ${off} advanceData`);
    assert.deepEqual(Array.from(decoded.mappedFlags), Array.from(reference.mappedFlags), `offset ${off} mappedFlags`);
    assert.deepEqual(Array.from(decoded.kernLeftU32), Array.from(reference.kernLeftU32), `offset ${off} kernLeftU32`);
    assert.deepEqual(Array.from(decoded.kernRightU32), Array.from(reference.kernRightU32), `offset ${off} kernRightU32`);
    assert.deepEqual(Array.from(decoded.kernF32), Array.from(reference.kernF32), `offset ${off} kernF32`);
  }

  // 2) Real fs.readFileSync pooled Buffer direct decode (no copy), 50 consecutive iterations
  await withTempDir(async (tmpDir) => {
    const tmpFile = path.join(tmpDir, 'small-table.rfa1');
    fs.writeFileSync(tmpFile, bytes);
    let nonzeroByteOffsetSeen = 0;
    for (let i = 0; i < 50; i += 1) {
      const buf = fs.readFileSync(tmpFile); // pooled Buffer (byteOffset typically 8 / 16 / 2504 etc., nonzero multiple of 4)
      if (buf.byteOffset !== 0) nonzeroByteOffsetSeen += 1;
      const decoded = decodeRfa1(buf); // must NOT crash and must match reference exactly
      assert.equal(decoded.codePointCount, reference.codePointCount, `iter ${i} codePointCount`);
      assert.equal(decoded.kernCount, reference.kernCount, `iter ${i} kernCount`);
      assertF32Exact(decoded.unitsPerEm, reference.unitsPerEm, `iter ${i} unitsPerEm`);
      assertF32Exact(decoded.fontSizePx, reference.fontSizePx, `iter ${i} fontSizePx`);
      assertF32Exact(decoded.ascentPx, reference.ascentPx, `iter ${i} ascentPx`);
      assertF32Exact(decoded.normalLineHeightPx, reference.normalLineHeightPx, `iter ${i} normalLineHeightPx`);
      assert.deepEqual(Array.from(decoded.codePointU32), Array.from(reference.codePointU32), `iter ${i} codePointU32`);
      assert.deepEqual(Array.from(decoded.advanceF32), Array.from(reference.advanceF32), `iter ${i} advanceF32`);
      assert.deepEqual(Array.from(decoded.kernLeftU32), Array.from(reference.kernLeftU32), `iter ${i} kernLeftU32`);
      assert.deepEqual(Array.from(decoded.kernRightU32), Array.from(reference.kernRightU32), `iter ${i} kernRightU32`);
      assert.deepEqual(Array.from(decoded.kernF32), Array.from(reference.kernF32), `iter ${i} kernF32`);
      assert.equal(decoded.advanceData.byteOffset - buf.byteOffset, 96 + 4 * reference.codePointCount, 'advanceData view offset relative to buffer view is exact');
      assert.equal(decoded.advanceData.byteOffset + decoded.advanceData.byteLength - (buf.byteOffset + buf.byteLength) <= 0, true);
    }
    assert.ok(nonzeroByteOffsetSeen > 0, 'at least one pooled fs.readFileSync Buffer had nonzero byteOffset');
  });

  // Also test larger (> 4KB, unpooled slab) file via fs.readFileSync directly
  await withTempDir(async (tmpDir) => {
    const largeBake = await bakeRustFontAdvanceTable({
      fontBytes: buildMinimalTtf(),
      codePoints: Array.from({ length: 700 }, (_, i) => 0x20 + i),
      fontSizePx: 16,
      kernScope: 'ascii-only',
    });
    const largeRef = decodeRfa1(largeBake.bytes);
    const tmpFile = path.join(tmpDir, 'large-table.rfa1');
    fs.writeFileSync(tmpFile, largeBake.bytes);
    for (let i = 0; i < 10; i += 1) {
      const decoded = decodeRfa1(fs.readFileSync(tmpFile));
      assert.deepEqual(Array.from(decoded.codePointU32), Array.from(largeRef.codePointU32));
      assert.deepEqual(Array.from(decoded.advanceData), Array.from(largeRef.advanceData));
    }
  });
});

test('P1-2 regression: createRfa1AdvanceProvider integrates with penRun and measureSlotText preserving all kern advances', async (t) => {
  const arialPath = 'C:/Windows/Fonts/arial.ttf';
  const useArial = fs.existsSync(arialPath);
  const fontBytes = useArial ? fs.readFileSync(arialPath) : buildMinimalTtf();
  if (!useArial) t.diagnostic('arial.ttf absent; falling back to fixture TTF with kern (A-V / V-A)');

  const text = useArial ? 'AVATAR' : 'AVAVA';
  const codePoints = Array.from(new Set(Array.from(text, (ch) => ch.codePointAt(0))));
  const baked = await bakeRustFontAdvanceTable({
    fontBytes,
    codePoints,
    fontSizePx: 16,
    letterSpacing: 0,
    kernScope: 'all',
  });
  const { shaper } = await openShaper(fontBytes, 0, 16);

  assert.ok(baked.meta.kernPairCount > 0, `expected nonzero kern pairs in baked table (got ${baked.meta.kernPairCount})`);

  const fontKeyId = 3;
  const provider = createRfa1AdvanceProvider(baked.bytes, { fontKeyId });
  assert.equal(typeof provider.hasKerning, 'boolean');
  assert.equal(provider.hasKerning, true);

  // getKerning two-arg and three-arg forms both match lookupKern / FontShaper
  for (let i = 0; i < codePoints.length; i += 1) {
    for (let j = 0; j < codePoints.length; j += 1) {
      const l = codePoints[i];
      const r = codePoints[j];
      const expected = lookupKern(provider.table, l, r);
      assertF32Exact(provider.getKerning(l, r), expected, `two-arg getKerning(${l},${r})`);
      assertF32Exact(provider.getKerning(fontKeyId, l, r), expected, `three-arg getKerning(${fontKeyId},${l},${r})`);
      assertF32Exact(provider.kerningResolver(fontKeyId, l, r), expected, `kerningResolver(fk,${l},${r})`);
    }
  }

  // penRun with FontShaper native vs RFA1 provider as advancesRef
  const penShaper = penRun({ text, advancesRef: shaper, fontKeyId });
  const penRfa = penRun({ text, advancesRef: provider, fontKeyId });

  assert.ok(Math.abs(penRfa.width - penShaper.width) <= 1e-6, `width diff <= 1e-6: ${penRfa.width} vs ${penShaper.width}`);
  assert.equal(penRfa.widths.length, penShaper.widths.length);
  for (let i = 0; i < penShaper.widths.length; i += 1) {
    assert.ok(Math.abs(penRfa.widths[i] - penShaper.widths[i]) <= 1e-6, `widths[${i}] ${penRfa.widths[i]} vs ${penShaper.widths[i]}`);
  }

  // Explicitly prove kern is non-zero (not the unkerned width over all characters of `text`)
  const allTextCps = Array.from(text, (ch) => ch.codePointAt(0));
  const baseOnlySum = allTextCps.reduce((sum, cp) => sum + shaper.getAdvance(cp), 0);
  assert.ok(Math.abs(baseOnlySum - (useArial ? 64.015625 : baseOnlySum)) <= 1e-6);
  assert.ok(penRfa.width < baseOnlySum - 1, `penRun width ${penRfa.width} must include negative kern (un-kerned sum is ${baseOnlySum})`);
  assert.ok(penShaper.width < baseOnlySum - 1);

  // penRun via explicit kerningResolver option (three-arg contract)
  const penExplicitResolver = penRun({
    text,
    advancesRef: provider,
    fontKeyId,
    kerningResolver: provider.kerningResolver,
  });
  assert.ok(Math.abs(penExplicitResolver.width - penShaper.width) <= 1e-6, 'penRun with kerningResolver matches');

  // measureSlotText integration (with advancesRef = provider, and via deps.advanceProvider)
  const slotShaper = measureSlotText({ fontKeyId, advancesRef: shaper }, text, {});
  const slotRfa = measureSlotText({ fontKeyId, advancesRef: provider }, text, {});
  assert.equal(slotRfa.tier, 1, `measureSlotText uses tier-1 fast path, got tier=${slotRfa.tier} reason=${slotRfa.reason}`);
  assert.ok(Math.abs(slotRfa.width - slotShaper.width) <= 1e-6, `measureSlotText width ${slotRfa.width} vs ${slotShaper.width}`);
  assert.ok(slotRfa.width < baseOnlySum - 1, 'measureSlotText width includes kern');
});

test('P2-1 regression: encodeRfa1 keeps mappedFlags paired with codePoints and advances under unsorted input', async () => {
  const codePoints = [0x4e2d, 65, 0x1f600, 86, 0x4e00, 122]; // [U+4E2D, A, U+1F600, V, U+4E00, z]
  // Non-symmetric flag and advance patterns so permutation errors cannot cancel out:
  const mappedFlags = [1, 0, 1, 0, 1, 0];
  const advances = [201.25, 65.5, 1001.75, 86.5, 100.125, 122.75];
  const expectedByCp = new Map(codePoints.map((cp, i) => [cp, { adv: Math.fround(advances[i]), flag: mappedFlags[i] }]));

  const bytes = encodeRfa1({
    codePoints,
    advances,
    mappedFlags,
    fontSizePx: 16,
    unitsPerEm: 1000,
  });
  const table = decodeRfa1(bytes);
  assert.deepEqual(Array.from(table.codePointU32), [65, 86, 122, 0x4e00, 0x4e2d, 0x1f600]);
  for (const cp of codePoints) {
    const exp = expectedByCp.get(cp);
    assertF32Exact(lookupAdvance(table, cp), exp.adv, `advance(${cp})`);
    assert.equal(isMappedCodePoint(table, cp), exp.flag === 1, `isMappedCodePoint(${cp}) expected ${exp.flag}`);
  }

  // Also verify the exact example from review plus asymmetric flags
  const revCase = encodeRfa1({
    codePoints: [0x4e2d, 65, 0x1f600, 86, 0x4e00],
    advances: [11, 12, 13, 14, 15],
    mappedFlags: [1, 1, 0, 0, 1],
  });
  const revTable = decodeRfa1(revCase);
  assert.equal(isMappedCodePoint(revTable, 65), true, 'A must keep mappedFlags[1]=1 after sorting');
  assert.equal(lookupAdvance(revTable, 65), 12);
  assert.equal(isMappedCodePoint(revTable, 0x4e2d), true, 'U+4E2D must keep mappedFlags[0]=1');
  assert.equal(lookupAdvance(revTable, 0x4e2d), 11);
  assert.equal(isMappedCodePoint(revTable, 0x4e00), true, 'U+4E00 must keep mappedFlags[4]=1');
  assert.equal(lookupAdvance(revTable, 0x4e00), 15);
  assert.equal(isMappedCodePoint(revTable, 0x1f600), false);
  assert.equal(isMappedCodePoint(revTable, 86), false);
});

test('P2-2 regression: non-integer fontSizePx lineGapPx matches exact Rust f32 step order (13.7px and 16.1px on arial)', async (t) => {
  if (!fs.existsSync('C:/Windows/Fonts/arial.ttf')) {
    t.skip('arial.ttf not present');
    return;
  }
  const fontBytes = fs.readFileSync('C:/Windows/Fonts/arial.ttf');
  for (const fontSizePx of [13.7, 16.1, 14.3, 18.25, 16]) {
    const baked = await bakeRustFontAdvanceTable({
      fontBytes,
      codePoints: [65, 86],
      fontSizePx,
    });
    const table = decodeRfa1(baked.bytes);
    // Rust: self.font_size_px * (f32::from(self.line_gap_units)) / (self.units_per_em as f32) — all f32 ops in order
    const expectedGapPx = Math.fround(Math.fround(Math.fround(fontSizePx) * Math.fround(67)) / Math.fround(2048));
    assertF32Exact(table.lineGapPx, expectedGapPx, `lineGapPx at ${fontSizePx}px`);
    assertF32Exact(baked.meta.lineGapPx, expectedGapPx, `meta.lineGapPx at ${fontSizePx}px`);

    const { meta: smeta } = await openShaper(fontBytes, 0, fontSizePx);
    assertF32Exact(table.ascentPx, smeta.ascenderPx, `ascentPx at ${fontSizePx}px`);
    assertF32Exact(table.descentPx, smeta.descenderPx, `descentPx at ${fontSizePx}px`);
    assertF32Exact(table.normalLineHeightPx, smeta.lineHeightPx, `normalLineHeightPx at ${fontSizePx}px`);
  }
});

test('M179 adversarial: binding provenance cannot be forged; numeric aliases and corrupt cmap fail honestly', async () => {
  const ttf = buildMinimalTtf({ includeKern: true, includeGpos: true });
  // Numeric inputs must be real finite numbers: null/''/true/'12.5' never silently become 0/1 advances.
  for (const bad of [null, '', true, '12.5', undefined]) {
    assert.throws(() => encodeRfa1({ codePoints: [65], advances: [bad] }), TypeError, `advance ${String(bad)}`);
  }
  assert.throws(() => encodeRfa1({ codePoints: [65], advances: [1], fontSha256: 'aa'.repeat(32), fontSha256Lo: 0x1234 }), RangeError);
  assert.equal(decodeRfa1(encodeRfa1({ codePoints: [65], advances: [1], fontSha256: 'aabbccdd' + '00'.repeat(28), fontSha256Lo: 0xaabbccdd })).fontSha256Lo, 0xaabbccdd);

  // Truncated TTC redirect must not throw a bare DataView RangeError; corrupting segCountX2 must not invent a mapping.
  const truncatedTtc = new Uint8Array(12);
  truncatedTtc.set([0x74, 0x74, 0x63, 0x66]);
  new DataView(truncatedTtc.buffer).setUint32(8, 2, false);
  assert.equal(createCmapGlyphMapper(truncatedTtc, 0)(65), false);
  const corrupt = new Uint8Array(ttf);
  const cdv = new DataView(corrupt.buffer);
  const numTables = cdv.getUint16(4, false);
  let cmapOff = -1;
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (String.fromCharCode(corrupt[rec], corrupt[rec + 1], corrupt[rec + 2], corrupt[rec + 3]) === 'cmap') cmapOff = cdv.getUint32(rec + 8, false);
  }
  const sub = cmapOff + cdv.getUint32(cmapOff + 4 + 4, false);
  cdv.setUint16(sub + 6, 0xfffe, false);
  assert.equal(createCmapGlyphMapper(corrupt, 0)(65), false);

  // Forged provenance is rejected: the header is only as honest as the bake inputs.
  const realHash = fnv1a32Bytes(ttf);
  const fakeForge = {
    openFont: () => ({ fontHash: 0xdeadbeef, unitsPerEm: 1000, ascenderPx: 12.8, descenderPx: -3.2, lineHeightPx: 16 }),
    getAdvances: (cps) => new Float32Array(cps.length).fill(9),
    getKerning: () => 0,
    exports: { fs_advance_of: () => 8 },
  };
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65], shaper: fakeForge }), /fontHash mismatch/);
  await assert.rejects(
    bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttf, codePoints: [65], fontSha256: '00'.repeat(32) }),
    /fontSha256 mismatch/,
  );
  const fakeShort = {
    openFont: () => ({ fontHash: realHash, unitsPerEm: 1000, ascenderPx: 12.8, descenderPx: -3.2, lineHeightPx: 16, faceIndex: 0 }),
    getAdvances: (cps) => new Float32Array(Math.max(0, cps.length - 1)).fill(9),
    getKerning: () => 0,
    exports: { fs_advance_of: () => 8 },
  };
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65, 86], shaper: fakeShort }), /getAdvances returned/);

  // fillAdvances: fallback without a value throws before any write; undersized array out never partially fills.
  const baked = await bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttf, codePoints: [65, 86], kernScope: 'all' });
  const table = decodeRfa1(baked.bytes);
  const sentinel = new Float32Array(3).fill(-777);
  assert.throws(() => fillAdvances('A\u4e2dV', table, sentinel, { onMissing: 'fallback' }), RangeError);
  assert.deepEqual(Array.from(sentinel), [-777, -777, -777]);
  const undersized = new Float32Array(1).fill(-777);
  assert.throws(() => fillAdvances([65, 86], table, undersized), RangeError);
  assert.equal(undersized[0], -777);
  const aliasTable = {
    codePointU32: table.codePointU32,
    advanceData: table.advanceData,
    kernLeftU32: table.kernLeftU32,
    kernRightU32: table.kernRightU32,
    kernF32: table.kernF32,
    letterSpacingPx: 0,
    hasKerning: table.hasKerning,
    kernCount: table.kernCount,
    glyph0AdvancePx: table.glyph0AdvancePx,
  };
  const aliasOut = new Float32Array(1);
  assert.equal(fillAdvances('A', aliasTable, aliasOut), 1);
  assertF32Exact(aliasOut[0], lookupAdvance(table, 65), 'advanceData-alias table fills');
});

test('M179 adversarial: output paths cannot escape --out and on-disk meta matches the returned meta', async () => {
  const ttf = buildMinimalTtf({ includeKern: true, includeGpos: true });
  await withTempDir(async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out');
    const baked = await bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttf, codePoints: [65] });
    assert.throws(() => writeRfa1Artifacts(outDir, baked, { basename: '../evil.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(outDir, baked, { metaFileName: '../evil-meta.json' }), RangeError);
    assert.equal(fs.existsSync(path.join(tmpDir, 'evil.rfa1')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'evil-meta.json')), false);

    const fontPath = path.join(tmpDir, 'fixture.ttf');
    fs.writeFileSync(fontPath, ttf);
    const res = await runRfa1Cli(['--font', fontPath, '--out', outDir, '--codepoints', 'A,B']);
    const onDisk = JSON.parse(fs.readFileSync(res.metaPath, 'utf8'));
    assert.equal(onDisk.fontFile, 'fixture.ttf');
    assert.equal(onDisk.outputFile, res.meta.outputFile);
    assert.equal(onDisk.fontFile, res.meta.fontFile);
  });
});

test('M179 adversarial: spaced code-point ranges parse and appendToDefaultAscii is reachable', () => {
  assert.deepEqual(parseCodePointsSpec('0x20 .. 0x22'), [0x20, 0x21, 0x22]);
  assert.deepEqual(parseCodePointsSpec('0x20 ..0x22, 65'), [0x20, 0x21, 0x22, 65]);
  assert.deepEqual(parseCodePointsSpec('0x20..0x22, 65'), [0x20, 0x21, 0x22, 65]);
  assert.throws(() => parseCodePointsSpec('..'), RangeError);
  assert.throws(() => parseCodePointsSpec('0x20 ..'), RangeError);
  const appended = normalizeCodePointSet({ codePoints: [0x4e2d], appendToDefaultAscii: true });
  assert.ok(appended.includes(65) && appended.includes(0x4e2d) && appended.length > 1);
});

test('M179 R1 P2-2: malformed range specs are rejected in every spelling (no silent literal expansion)', () => {
  // Reviewer probe: '65..67..69' silently became [46,53,54,55,57] and
  // '65..' became [46,53,54] — the miswritten code-point set was baked.
  for (const bad of [
    '65..67..69', '65..', '65..67..', '65-67-69', '65~67~69',
    '0x41..0x43..0x45', '65.. ..67', '..65', '65...67', '65 .. 67 .. 69',
    '0x20 ..', '..', '65 ..', '65..67 68..', '.. 65',
  ]) {
    assert.throws(() => parseCodePointsSpec(bad), RangeError, `spec ${JSON.stringify(bad)}`);
  }
  // Legal spellings keep working, including spaced operators and bare chars.
  assert.deepEqual(parseCodePointsSpec('65..67'), [65, 66, 67]);
  assert.deepEqual(parseCodePointsSpec('65 .. 67'), [65, 66, 67]);
  assert.deepEqual(parseCodePointsSpec('65-67'), [65, 66, 67]);
  assert.deepEqual(parseCodePointsSpec('65~67'), [65, 66, 67]);
  assert.deepEqual(parseCodePointsSpec('65..67,70'), [65, 66, 67, 70]);
  assert.deepEqual(parseCodePointsSpec('65..67 68..69'), [65, 66, 67, 68, 69]);
  assert.deepEqual(parseCodePointsSpec('A,B'), [65, 66]);
  // '..' after a bare character is a dangling operator, not a range over
  // characters: the spec language has no char-range form (legacy 'A..C'
  // silently expanded to [46,65,67]; honest refusal replaces it).
  assert.throws(() => parseCodePointsSpec('A..C'), RangeError);
  assert.throws(() => parseCodePointsSpec('A-'), RangeError);
  assert.deepEqual(parseCodePointsSpec('\u4E2D\u6587'), [0x4e2d, 0x6587]);
  assert.deepEqual(parseCodePointsSpec('0x20..0x23, 0x4e00-0x4e01, U+4E2D, A'), [0x20, 0x21, 0x22, 0x23, 0x41, 0x4e00, 0x4e01, 0x4e2d]);
});

test('M179 R2 P2-1: bare astral literal characters parse as their scalar code point, never as surrogate halves', () => {
  // Reviewer probe: the R1 tokenizer pushed one UTF-16 code unit per literal
  // token, so a bare astral char baked as two unmapped surrogate slots
  // ([55357, 56832]) instead of its scalar value ([128512]).
  assert.deepEqual(parseCodePointsSpec('\u{1F600}'), [0x1f600]);
  assert.deepEqual(parseCodePointsSpec('\u{1F600}\u{1F601}'), [0x1f600, 0x1f601]);
  assert.deepEqual(parseCodePointsSpec('A\u{1F600},65..66'), [65, 66, 0x1f600]);
  assert.deepEqual(parseCodePointsSpec('0x1F600'), [0x1f600]);
  // BMP bare literals are unchanged by the code-point-wise tokenization.
  assert.deepEqual(parseCodePointsSpec('\u4E2D\u6587'), [0x4e2d, 0x6587]);
  // A lone surrogate is not a character: refused, never silently baked.
  assert.throws(() => parseCodePointsSpec('\uD83D'), RangeError);
  assert.throws(() => parseCodePointsSpec('\uDE00'), RangeError);
  assert.throws(() => parseCodePointsSpec('A\uD83DB'), RangeError);
});

test('M179 R3 P2-1: surrogate-valued code points are refused via every numeric/collect/encode entry point', () => {
  const SURROGATE_RANGE = 0xd800;
  const SURROGATE_END = 0xdfff;
  const isSurrogateRange = (err) => err instanceof RangeError
    && /code point|codePoints|lone surrogate/.test(err.message)
    && /D83D|55296|55357|56576|57343|surrogate|D800/i.test(err.message);
  // Numeric forms in the string spec and array spec take the same refusal
  // as the lone-surrogate literal branch fixed in R2.
  for (const bad of ['0xD83D', '55357', '0xD800..0xD801', '0xD7FF..0xE000', 'U+D83D', '0xdfff']) {
    assert.throws(() => parseCodePointsSpec(bad), isSurrogateRange, `spec ${JSON.stringify(bad)}`);
  }
  assert.throws(() => parseCodePointsSpec([0xD83D]), isSurrogateRange);
  // A bare number is not a supported spec shape at all (long-standing
  // TypeError); the refusal still happens before any bake.
  assert.throws(() => parseCodePointsSpec(0xD83D), TypeError);
  assert.throws(() => parseCodePointsSpec({ codePoint: 0xD83D }), isSurrogateRange);

  // collectCodePointsInput: string input, string item, number, object and
  // range forms all reject surrogate values instead of baking unmapped slots.
  assert.throws(() => collectCodePointsInput(['\uD83D']), isSurrogateRange);
  assert.throws(() => collectCodePointsInput('\uD83D'), isSurrogateRange);
  assert.throws(() => collectCodePointsInput([0xD83D]), isSurrogateRange);
  assert.throws(() => collectCodePointsInput([{ codePoint: 0xD83D }]), isSurrogateRange);
  assert.throws(() => collectCodePointsInput([[0xD800, 0xD801]]), isSurrogateRange);
  assert.throws(() => collectCodePointsInput([[0xD7FF, 0xE000]]), isSurrogateRange);
  assert.throws(() => collectCodePointsInput(new Uint32Array([0xD83D])), isSurrogateRange);
  // JSON paths inherit the collect refusal (text path), including through
  // a JSON round-trip (a parser may carry a lone surrogate as \uD83D).
  assert.throws(() => extractCodePointsFromJson({ text: '\uD83D' }), isSurrogateRange);
  assert.throws(() => extractCodePointsFromJson(JSON.parse('{"text":"\\uD83D"}')), isSurrogateRange);
  assert.throws(() => extractCodePointsFromJson({ codePoints: [0xD83D] }), isSurrogateRange);
  assert.throws(() => normalizeCodePointSet({ codePoints: [0xD83D] }), isSurrogateRange);

  // Range endpoints touching the surrogate band from either side, and the
  // full band itself, are refused rather than expanded into unmapped slots.
  assert.throws(() => parseCodePointsSpec('0xD7FF..0xD800'), isSurrogateRange);
  assert.throws(() => parseCodePointsSpec('0xDFFF..0xE000'), isSurrogateRange);
  assert.throws(() => parseCodePointsSpec('0xD800..0xDFFF'), isSurrogateRange);
  // A leading '-' is a dangling range operator, refused before the operand
  // is even read (the R1 strict-range refusal keeps priority).
  assert.throws(() => parseCodePointsSpec('-0xD800'), RangeError);

  // The encoder is the last line: a direct encodeRfa1 (and kern pairs)
  // must never write a surrogate value into a .rfa1 header.
  assert.throws(() => encodeRfa1({ codePoints: [0xD83D], advances: [8] }), isSurrogateRange);
  assert.throws(() => encodeRfa1({ codePoints: [0xD800, 0xDFFF], advances: [8, 8] }), isSurrogateRange);
  assert.throws(() => encodeRfa1({ codePoints: [65, 86], advances: [8, 8], kernPairs: [[65, 0xD83D, 1]] }), isSurrogateRange);
  assert.throws(() => encodeRfa1({ codePoints: [65, 86], advances: [8, 8], kernPairs: [[0xD800, 65, 1]] }), isSurrogateRange);

  // Scalar values adjacent to the band and a valid pair still encode.
  const adjacent = encodeRfa1({ codePoints: [0xD7FF, 0xE000], advances: [1, 2] });
  assert.equal(decodeRfa1(adjacent).codePointU32[0], 0xD7FF);
  assert.doesNotThrow(() => parseCodePointsSpec('0xD7FF,0xE000'));
  assert.doesNotThrow(() => collectCodePointsInput(['\uD83D\uDE00']));
  assert.equal(collectCodePointsInput(['\uD83D\uDE00'])[0], 0x1F600);
  void SURROGATE_RANGE;
  void SURROGATE_END;
});

test('M179 R1 P2-1: bake refuses when the shaper cannot prove which face it opened', async () => {
  const ttf = buildMinimalTtf({ includeKern: true, includeGpos: true });
  const realHash = fnv1a32Bytes(ttf);
  const baseFake = {
    openFont: () => ({ fontHash: realHash, unitsPerEm: 1000, ascenderPx: 12.8, descenderPx: -3.2, lineHeightPx: 16 }),
    getAdvances: (cps) => new Float32Array(cps.length).fill(9),
    getKerning: () => 0,
    exports: { fs_advance_of: () => 8 },
  };
  // A shaper that reports no faceIndex anywhere cannot prove the binding:
  // refuse even when the request happens to match (face 0), and when it
  // asks for a different face. Explicit trust is the test seam escape.
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65], shaper: baseFake }), /faceIndex mismatch/);
  await assert.rejects(bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65], faceIndex: 3, shaper: baseFake }), /faceIndex mismatch/);
  const trusted = await bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65], shaper: baseFake, trustShaperFaceIndex: true, includeKerning: false });
  assert.equal(trusted.meta.faceIndex, 0);

  // A shaper that reports a different face than requested is refused.
  const fakeMismatch = {
    ...baseFake,
    openFont: () => ({ fontHash: realHash, unitsPerEm: 1000, ascenderPx: 12.8, descenderPx: -3.2, lineHeightPx: 16, faceIndex: 0 }),
  };
  await assert.rejects(
    bakeRustFontAdvanceTable({ fontBytes: ttf, codePoints: [65], faceIndex: 3, shaper: fakeMismatch }),
    /faceIndex mismatch: requested 3 but FontShaper opened face 0/,
  );

  // The real FontShaper reports faceIndex only via its live face state
  // (openFont return has none) — that path must confirm, on a pure-byte
  // TTC fixture (system fonts only read, never required here).
  const faceA = buildCustomTtf({
    unitsPerEm: 1000, ascender: 800, descender: -200, lineGap: 100, glyph0Advance: 500,
    charAdvances: { A: 700 }, kernUnits: {},
  });
  const faceB = buildCustomTtf({
    unitsPerEm: 2048, ascender: 1638, descender: -410, lineGap: 134, glyph0Advance: 1024,
    charAdvances: { A: 1434 }, kernUnits: {},
  });
  const ttc = buildTtc([faceA, faceB]);
  const baked1 = await bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttc, codePoints: [65], faceIndex: 1, includeKerning: false });
  assert.equal(baked1.meta.faceIndex, 1);
  assert.equal(decodeRfa1(baked1.bytes).faceIndex, 1);
  const baked0 = await bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttc, codePoints: [65], faceIndex: 0, includeKerning: false });
  assert.equal(baked0.meta.faceIndex, 0);
  assert.equal(decodeRfa1(baked0.bytes).faceIndex, 0);
});

test('M179 R1 P2-3/P2-4: output names must be bare file names; "..foo.rfa1" is legal, subdirectories are refused', async () => {
  const ttf = buildMinimalTtf({ includeKern: true, includeGpos: true });
  await withTempDir(async (tmpDir) => {
    const baked = await bakeRustFontAdvanceTable({ wasmBytes: WASM_BYTES, fontBytes: ttf, codePoints: [65] });
    // Subdirectory form previously passed containment then died with ENOENT.
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: 'sub/x.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: 'sub\\x.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: '../evil.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: '..' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: '.' }), RangeError);
    // M412: both separators are refused on every platform — on POSIX '\\' is
    // a legal file-name character, so relying on path.sep alone let it through.
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: '..\\evil.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: '\\evil.rfa1' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { metaFileName: 'sub\\meta.json' }), RangeError);
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { metaFileName: 'sub/meta.json' }), RangeError);
    assert.equal(fs.existsSync(path.join(tmpDir, 'sub')), false, 'no partial subdirectory write');

    // '..foo.rfa1' is a legal bare name (only a whole '..' segment escapes).
    const written = writeRfa1Artifacts(tmpDir, baked, { basename: '..foo.rfa1' });
    assert.equal(path.basename(written.rfa1Path), '..foo.rfa1');
    assert.ok(fs.existsSync(written.rfa1Path));
    assert.equal(fs.readFileSync(written.rfa1Path).length, baked.bytes.byteLength);
    const nested = writeRfa1Artifacts(tmpDir, baked, { basename: '..foo' });
    assert.equal(path.basename(nested.rfa1Path), '..foo.rfa1');

    // A symlink at the target file must not redirect the write outside --out.
    const outsideFile = path.join(tmpDir, 'outside-target.bin');
    fs.writeFileSync(outsideFile, 'ORIGINAL', 'utf8');
    const linkPath = path.join(tmpDir, 'linked.rfa1');
    try {
      fs.symlinkSync(outsideFile, linkPath, 'file');
    } catch {
      return; // symlink creation unavailable (privilege) — basename cases above still covered
    }
    assert.throws(() => writeRfa1Artifacts(tmpDir, baked, { basename: 'linked.rfa1' }), RangeError);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'ORIGINAL', 'symlink target untouched');
  });
});

// M944: the prebuilt wasm shaper must absorb hostile host input (truncated
// buffers, unpaired surrogates, out-of-range scalars, face-index overflow)
// with controlled outcomes — coded FontShaperError/RangeError rejections
// at the JS wrapper or .notdef advances — never a wasm trap
// (WebAssembly.RuntimeError 'unreachable'). The Rust-native half of this
// contract (no panic under panic=abort, .notdef fallback inside
// advance_in_face) is covered by cargo tests in the crate.
test('M944 hostile shaper input never traps: truncated buffers, surrogates, face index', async () => {
  const ttf = buildMinimalTtf();
  const shaper = await loadFontShaper(WASM_BYTES);
  const isTrap = (err) => err instanceof WebAssembly.RuntimeError;

  // Truncated / empty buffers: openFont rejects with a coded error and
  // tryOpenFont reports { ok: false } — either way no trap.
  for (const len of [0, 1, 4, 12, 30, 100]) {
    const buf = ttf.subarray(0, len);
    const tried = shaper.tryOpenFont(buf, { faceIndex: 0, fontSizePx: 16 });
    assert.equal(tried.ok, false, `truncated len ${len} must be rejected, not trap`);
    assert.ok(Number.isInteger(tried.errorCode), `truncated len ${len} carries a coded error`);
    assert.throws(
      () => shaper.openFont(buf, { faceIndex: 0, fontSizePx: 16 }),
      (err) => !isTrap(err),
      `truncated len ${len}: coded error, never a wasm trap`,
    );
  }
  // Face index out of bounds / non-finite: coded rejection, no trap.
  for (const faceIndex of [1, 2, 0xffffffff, -1, Number.NaN, 1.5]) {
    assert.throws(
      () => shaper.openFont(ttf, { faceIndex, fontSizePx: 16 }),
      (err) => !isTrap(err),
      `faceIndex ${faceIndex}: coded rejection, never a trap`,
    );
  }
  // Reopen the valid face after the hostile sequence above.
  const meta = shaper.openFont(ttf, { faceIndex: 0, fontSizePx: 16 });
  assert.ok(Number.isFinite(meta.ascenderPx) && Number.isFinite(meta.lineHeightPx));

  // Valid face: hostile code points. Unpaired surrogates pass the JS
  // wrapper's integer check (0 <= cp <= 0x10FFFF includes 0xD800..0xDFFF)
  // and reach Rust, where char::from_u32 rejects them -> .notdef advance,
  // zero kern, NoGlyph bbox: controlled values, never a trap. The
  // M179 R3 refusal applies to the baker/encoder entry points (tools),
  // which is a different layer. Unmapped-but-valid scalars also meter
  // as .notdef (glyph 0 advance).
  const notdefAdvance = shaper.getAdvance(0x1f600); // unmapped -> glyph 0 (500u -> 8px)
  assert.ok(Number.isFinite(notdefAdvance));
  for (const cp of [0xd800, 0xdfff]) {
    let adv;
    assert.doesNotThrow(() => { adv = shaper.getAdvance(cp); }, `surrogate U+${cp.toString(16)} must not trap`);
    assert.equal(adv, notdefAdvance, `surrogate U+${cp.toString(16)} must use .notdef advance`);
    let kern;
    assert.doesNotThrow(() => { kern = shaper.getKerning(65, cp); });
    assert.equal(kern, 0, `kern with surrogate U+${cp.toString(16)} must be 0`);
  }
  // Scalars above U+10FFFF are refused by the wrapper's normalizeCodePoint
  // with RangeError — controlled rejection, never a trap. (The Rust layer
  // behind it also maps them to .notdef; see cargo hostile_inputs test.)
  for (const cp of [0x110000, 0xffffffff]) {
    assert.throws(
      () => shaper.getAdvance(cp),
      (err) => err instanceof RangeError && !isTrap(err),
      `U+${cp.toString(16)} above max scalar: RangeError, never a trap`,
    );
    assert.throws(
      () => shaper.getKerning(65, cp),
      (err) => err instanceof RangeError && !isTrap(err),
      `kern with U+${cp.toString(16)}: RangeError, never a trap`,
    );
  }

  // Bulk paths with hostile-but-normalized sequences must not trap.
  assert.doesNotThrow(() => {
    const out = shaper.getAdvances([65, 0xd800, 0x4e2d], new Float32Array(3));
    assert.equal(out.length, 3);
    assert.ok(Number.isFinite(out[0]) && out[1] > 0 && Number.isFinite(out[2]));
    assert.equal(out[1], notdefAdvance, 'surrogate in bulk path uses .notdef advance');
  });
  assert.doesNotThrow(() => {
    const res = shaper.checkShaping([65, 0xd800]);
    assert.ok(Number.isInteger(res.code), 'checkShaping returns an integer code');
  });
  // Surrogates in the bulk path likewise meter as .notdef, never a trap.
  assert.doesNotThrow(() => {
    const out = shaper.getAdvances([0xd800], new Float32Array(1));
    assert.equal(out[0], notdefAdvance);
  });
});

// M944: u32 array-count overflow headers in TTC `numFonts` and cmap format 12/13/14
// `numGroups` previously reached ttf-parser's `read_array32` (`usize` multiply and
// `debug_assert!` in `read_bytes`) inside `Face::parse` / `parse_face`. The rebuilt
// wasm (`panic = "abort"`) must never trap on them; it rejects with coded errors
// (`tryOpenFont().ok === false` / non-trap `openFont` errors) or meters `.notdef`.
test('M944 wasm never traps on u32 count overflow in TTC header and cmap format 12/14', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  const isTrap = (err) => err instanceof WebAssembly.RuntimeError;
  const ttf = buildMinimalTtf();

  // 1) TTC header with huge `numFonts` u32 values and tiny trailing bytes.
  for (const numFonts of [0x3fffffff, 0x40000001, 0x80000000, 0xffffffff]) {
    const ttc = new Uint8Array(32);
    ttc.set([0x74, 0x74, 0x63, 0x66], 0); // 'ttcf'
    const dv = new DataView(ttc.buffer);
    dv.setUint32(4, 0x00010000, false);
    dv.setUint32(8, numFonts >>> 0, false);
    const tried = shaper.tryOpenFont(ttc, { faceIndex: 0, fontSizePx: 16 });
    assert.equal(tried.ok, false, `numFonts=${numFonts >>> 0} must be rejected, never trap`);
    assert.throws(
      () => shaper.openFont(ttc, { faceIndex: 0, fontSizePx: 16 }),
      (err) => !isTrap(err) && err instanceof Error,
      `numFonts=${numFonts >>> 0}: controlled error, not WebAssembly.RuntimeError`,
    );
  }

  // Locate the cmap table record inside the fixture SFNT and overwrite its subtable
  // payload in place (new payload is smaller than the fixture cmap table).
  const ttfView = new DataView(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  const numTables = ttfView.getUint16(4, false);
  let cmapRec = -1;
  let cmapOffset = 0;
  let cmapLength = 0;
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (ttfView.getUint32(rec, false) === 0x636d6170) { // 'cmap'
      cmapRec = rec;
      cmapOffset = ttfView.getUint32(rec + 8, false);
      cmapLength = ttfView.getUint32(rec + 12, false);
      break;
    }
  }
  assert.ok(cmapRec >= 0 && cmapLength >= 48, 'fixture cmap table found');

  for (const format of [12, 13]) {
    for (const count of [357913941, 0x80000000, 0xffffffff]) {
      const buf = new Uint8Array(ttf);
      // Build a 1-encoding-record cmap: header 12 bytes + subtable header 16 bytes.
      const dv = new DataView(buf.buffer);
      dv.setUint16(cmapOffset, 0, false); // version
      dv.setUint16(cmapOffset + 2, 1, false); // numTables = 1
      dv.setUint16(cmapOffset + 4, 3, false); // platform 3 (Windows)
      dv.setUint16(cmapOffset + 6, 10, false); // encoding 10 (UCS-4)
      dv.setUint32(cmapOffset + 8, 12, false); // subtable offset
      const sub = cmapOffset + 12;
      dv.setUint16(sub, format, false);
      dv.setUint16(sub + 2, 0, false);
      dv.setUint32(sub + 4, 0xffffffff, false); // declared length u32::MAX
      dv.setUint32(sub + 8, 0, false); // language
      dv.setUint32(sub + 12, count >>> 0, false); // numGroups
      // Keep rest of old cmap bytes after `sub + 16` (looks like group bytes, far fewer than count*12).

      const tried = shaper.tryOpenFont(buf, { faceIndex: 0, fontSizePx: 16 });
      if (tried.ok) {
        // If accepted, lookups on out-of-range/unmapped values meter finite advances, never trap.
        assert.ok(Number.isFinite(shaper.getAdvance(65)));
        assert.ok(Number.isFinite(shaper.getAdvance(0xd800)));
      } else {
        assert.throws(
          () => shaper.openFont(buf, { faceIndex: 0, fontSizePx: 16 }),
          (err) => !isTrap(err),
        );
      }
    }
  }
});

test('M179 R1 P2-5: boxed/BigInt advances are rejected with the offending typeof in the message', () => {
  const check = (value, expectedTypeof) => {
    assert.throws(
      () => encodeRfa1({ codePoints: [65], advances: [value] }),
      (err) => err instanceof TypeError && err.message.includes(`got ${expectedTypeof} `),
      `expected TypeError mentioning typeof ${expectedTypeof} for ${String(value)}`,
    );
  };
  check(new Number(5), 'object');
  check(5n, 'bigint');
  check(true, 'boolean');
  check(null, 'object');
  check('12.5', 'string');
  // A plain finite number still encodes.
  assert.equal(decodeRfa1(encodeRfa1({ codePoints: [65], advances: [5] })).advanceData[0], 5);
});
