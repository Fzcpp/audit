// M1323: wasm `memory.grow` replaces `memory.buffer` with a fresh ArrayBuffer
// and detaches the old one (the mock detaches via structuredClone transfer, the
// same observable state a real WebAssembly.Memory.grow produces for JS).
// Cached TypedArray/DataView views over the old buffer become length 0 or
// throw; anything reading wasm memory through a stale view would emit zeros or
// TypeError. These tests drive FontShaper (re-exported by l1-bridge) and the
// l1-bridge provider against a mock wasm engine whose memory grows and
// detaches both between calls and inside export calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FontShaper,
  createFontShaperAdvanceProvider,
} from '../../src/font-shaper-rs/l1-bridge.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const PAGE_SIZE = 65536;
const METRICS_BASE = 0;
const METRICS = {
  size: 36,
  unitsPerEm: 0,
  fontHash: 4,
  ascenderPx: 8,
  descenderPx: 12,
  lineHeightPx: 16,
  fontSizePx: 20,
  faceIndex: 24,
  glyph0AdvanceUnits: 32,
};
const INPUT_BASE = 1024;
const MAX_INPUT_CAPACITY = 16384;
const OUTPUT_BASE = 32768;
const GLYPH_TABLE_BASE = 65536;
const GLYPH_STRIDE = 16;
const GLYPH_FIELDS = { codePoint: 0, advanceUnits: 4, glyphId: 8, flags: 12 };
const KERN_TABLE_BASE = 81920;
const KERN_STRIDE = 12;
const KERN_FIELDS = { left: 0, right: 4, kernUnits: 8 };
const SENTINEL_F32 = 12345.5;

const GLYPH_RECORDS = [
  { codePoint: 32, advanceUnits: 250, glyphId: 5, flags: 1 },
  { codePoint: 65, advanceUnits: 700, glyphId: 1, flags: 1 },
  { codePoint: 86, advanceUnits: 750, glyphId: 2, flags: 1 },
  { codePoint: 102, advanceUnits: 300, glyphId: 4, flags: 1 },
  { codePoint: 0x4e2d, advanceUnits: 1000, glyphId: 3, flags: 1 },
];
const KERN_RECORDS = [
  { left: 65, right: 86, kernUnits: -100 },
  { left: 86, right: 65, kernUnits: -50 },
];
const GLYPH0_ADVANCE_UNITS = 400;
const MOCK_UNITS_PER_EM = 1000;

function closeTo(actual, expected, eps = 1e-4, msg = '') {
  assert.ok(Math.abs(actual - expected) < eps, `${msg || 'closeTo'}: expected ${actual} close to ${expected} (eps ${eps})`);
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function bboxFieldsFor(codePoint) {
  const idx = GLYPH_RECORDS.findIndex((r) => r.codePoint === codePoint);
  if (idx < 0) return null;
  return {
    xMin: Math.fround(-0.5 - (codePoint % 17)),
    yMin: Math.fround(-0.25 - idx * 3),
    xMax: Math.fround(0.75 + (codePoint % 23)),
    yMax: Math.fround(0.9 + idx * 5),
  };
}

function advanceFor(codePoint, sizePx) {
  const record = GLYPH_RECORDS.find((r) => r.codePoint === codePoint);
  const units = record ? record.advanceUnits : GLYPH0_ADVANCE_UNITS;
  return Math.fround((sizePx * units) / MOCK_UNITS_PER_EM);
}

function kernFor(left, right, sizePx) {
  const record = KERN_RECORDS.find((k) => k.left === left && k.right === right);
  if (!record) return 0;
  return Math.fround((sizePx * record.kernUnits) / MOCK_UNITS_PER_EM);
}

function createMockShaperEnv(options = {}) {
  const config = {
    growOnParse: false,
    growOnFill: false,
    growOnBbox: false,
    growOnCheckShaping: false,
    ...options,
  };

  let pages = 2;
  let buffer = new ArrayBuffer(pages * PAGE_SIZE);
  let growCount = 0;
  let parseCount = 0;
  let faceOpen = false;
  let inputCapacity = 0;
  let inputLength = 0;
  let lastParsedFontHash = 0;
  const detachedBuffers = [];

  const mem = {
    get buffer() { return buffer; },
    grow(deltaPages) {
      if (!Number.isInteger(deltaPages) || deltaPages <= 0) {
        throw new RangeError(`mock memory.grow requires positive pages, got ${deltaPages}`);
      }
      const old = buffer;
      const nextPages = pages + deltaPages;
      const next = new ArrayBuffer(nextPages * PAGE_SIZE);
      new Uint8Array(next).set(new Uint8Array(old));
      structuredClone(old, { transfer: [old] });
      detachedBuffers.push(old);
      buffer = next;
      pages = nextPages;
      growCount += 1;
      return pages - deltaPages;
    },
  };

  const setU32 = (offset, value) => new DataView(buffer).setUint32(offset, value >>> 0, true);
  const setI32 = (offset, value) => new DataView(buffer).setInt32(offset, value | 0, true);
  const getU32 = (offset) => new DataView(buffer).getUint32(offset, true) >>> 0;
  const getI32 = (offset) => new DataView(buffer).getInt32(offset, true);
  const setF32 = (offset, value) => { new Float32Array(buffer, offset, 1)[0] = Math.fround(value); };
  const getF32 = (offset) => new Float32Array(buffer, offset, 1)[0];

  for (let i = 0; i < GLYPH_RECORDS.length; i += 1) {
    const rec = GLYPH_TABLE_BASE + i * GLYPH_STRIDE;
    setU32(rec + GLYPH_FIELDS.codePoint, GLYPH_RECORDS[i].codePoint);
    setU32(rec + GLYPH_FIELDS.advanceUnits, GLYPH_RECORDS[i].advanceUnits);
    setU32(rec + GLYPH_FIELDS.glyphId, GLYPH_RECORDS[i].glyphId);
    setU32(rec + GLYPH_FIELDS.flags, GLYPH_RECORDS[i].flags);
  }
  for (let i = 0; i < KERN_RECORDS.length; i += 1) {
    const rec = KERN_TABLE_BASE + i * KERN_STRIDE;
    setU32(rec + KERN_FIELDS.left, KERN_RECORDS[i].left);
    setU32(rec + KERN_FIELDS.right, KERN_RECORDS[i].right);
    setI32(rec + KERN_FIELDS.kernUnits, KERN_RECORDS[i].kernUnits);
  }

  function writeMetrics(faceIndex, fontSizePx, fontHash) {
    setU32(METRICS_BASE + METRICS.unitsPerEm, MOCK_UNITS_PER_EM);
    setU32(METRICS_BASE + METRICS.fontHash, fontHash);
    setF32(METRICS_BASE + METRICS.ascenderPx, fontSizePx * 0.8);
    setF32(METRICS_BASE + METRICS.descenderPx, -fontSizePx * 0.2);
    setF32(METRICS_BASE + METRICS.lineHeightPx, fontSizePx);
    setF32(METRICS_BASE + METRICS.fontSizePx, fontSizePx);
    setU32(METRICS_BASE + METRICS.faceIndex, faceIndex);
    setU32(METRICS_BASE + METRICS.glyph0AdvanceUnits, GLYPH0_ADVANCE_UNITS);
  }

  function ensureInputCapacity(bytes) {
    if (!Number.isInteger(bytes) || bytes < 0) throw new RangeError(`bad input bytes ${bytes}`);
    inputLength = bytes;
    if (bytes > inputCapacity) {
      const nextCap = Math.min(MAX_INPUT_CAPACITY, Math.max(4096, 2 ** Math.ceil(Math.log2(Math.max(16, bytes)))));
      if (bytes > nextCap) throw new RangeError(`mock input buffer cannot hold ${bytes} bytes`);
      mem.grow(1);
      inputCapacity = nextCap;
    }
  }

  function parseFace(faceIndex, fontSizePx) {
    parseCount += 1;
    if (config.growOnParse) mem.grow(1);
    if (faceIndex !== 0) return 2;
    if (inputLength < 4) return 7;
    const input = new Uint8Array(buffer, INPUT_BASE, inputLength);
    if (!(input[0] === 0x00 && input[1] === 0x01 && input[2] === 0x00 && input[3] === 0x00)) return 7;
    lastParsedFontHash = fnv1a32(input);
    writeMetrics(faceIndex, fontSizePx, lastParsedFontHash);
    faceOpen = true;
    return 0;
  }

  function advanceOf(codePoint) {
    const upem = getU32(METRICS_BASE + METRICS.unitsPerEm);
    const fontSizePx = getF32(METRICS_BASE + METRICS.fontSizePx);
    for (let i = 0; i < GLYPH_RECORDS.length; i += 1) {
      const rec = GLYPH_TABLE_BASE + i * GLYPH_STRIDE;
      if (getU32(rec + GLYPH_FIELDS.codePoint) === (codePoint >>> 0)) {
        return Math.fround((fontSizePx * getU32(rec + GLYPH_FIELDS.advanceUnits)) / upem);
      }
    }
    return Math.fround((fontSizePx * getU32(METRICS_BASE + METRICS.glyph0AdvanceUnits)) / upem);
  }

  function kernOf(left, right) {
    const upem = getU32(METRICS_BASE + METRICS.unitsPerEm);
    const fontSizePx = getF32(METRICS_BASE + METRICS.fontSizePx);
    for (let i = 0; i < KERN_RECORDS.length; i += 1) {
      const rec = KERN_TABLE_BASE + i * KERN_STRIDE;
      if (getU32(rec + KERN_FIELDS.left) === (left >>> 0) && getU32(rec + KERN_FIELDS.right) === (right >>> 0)) {
        return Math.fround((fontSizePx * getI32(rec + KERN_FIELDS.kernUnits)) / upem);
      }
    }
    return 0;
  }

  function fillAdvances(count) {
    if (config.growOnFill) mem.grow(1);
    if (count === 0) return 0;
    if (count * 4 > inputLength) return 0;
    for (let i = 0; i < count; i += 1) {
      const cp = getU32(INPUT_BASE + i * 4);
      setF32(OUTPUT_BASE + i * 4, advanceOf(cp));
    }
    return count;
  }

  function checkShaping(count) {
    if (config.growOnCheckShaping) mem.grow(1);
    if (count * 4 > inputLength) return 41;
    const cps = [];
    for (let i = 0; i < count; i += 1) cps.push(getU32(INPUT_BASE + i * 4));
    for (let i = 0; i + 1 < cps.length; i += 1) {
      if (cps[i] === 102 && cps[i + 1] === 102) return 41;
    }
    return 0;
  }

  function glyphBBox(codePoint) {
    if (config.growOnBbox) mem.grow(1);
    if (!faceOpen) return 1;
    const fields = bboxFieldsFor(codePoint);
    if (!fields) return 2;
    setF32(OUTPUT_BASE + 0, fields.xMin);
    setF32(OUTPUT_BASE + 4, fields.yMin);
    setF32(OUTPUT_BASE + 8, fields.xMax);
    setF32(OUTPUT_BASE + 12, fields.yMax);
    return 0;
  }

  const exports = {
    memory: mem,
    fs_input_capacity: () => inputCapacity >>> 0,
    fs_input_ensure_capacity: ensureInputCapacity,
    fs_input_ptr: () => INPUT_BASE,
    fs_parse_face: parseFace,
    fs_units_per_em: () => getU32(METRICS_BASE + METRICS.unitsPerEm),
    fs_font_hash: () => getU32(METRICS_BASE + METRICS.fontHash),
    fs_ascender_px: () => getF32(METRICS_BASE + METRICS.ascenderPx),
    fs_descender_px: () => getF32(METRICS_BASE + METRICS.descenderPx),
    fs_line_height_px: () => getF32(METRICS_BASE + METRICS.lineHeightPx),
    fs_advance_of: advanceOf,
    fs_kern_of: kernOf,
    fs_output_ptr: () => OUTPUT_BASE,
    fs_fill_advances: fillAdvances,
    fs_check_shaping: checkShaping,
    fs_glyph_bbox: glyphBBox,
  };

  return {
    exports,
    memory: mem,
    detachedBuffers,
    get growCount() { return growCount; },
    get parseCount() { return parseCount; },
    get lastParsedFontHash() { return lastParsedFontHash; },
    advanceFor,
    kernFor,
    bboxFieldsFor,
    assertAllDetached() {
      for (const old of detachedBuffers) {
        assert.equal(old.byteLength, 0, 'old wasm memory buffer must be detached after grow');
        assert.throws(() => new DataView(old), TypeError, 'DataView over detached buffer must throw TypeError');
      }
    },
    readOutputF32(index) { return getF32(OUTPUT_BASE + index * 4); },
    writeOutputF32(index, value) { setF32(OUTPUT_BASE + index * 4, value); },
    zeroOutput(count) {
      for (let i = 0; i < count; i += 1) setF32(OUTPUT_BASE + i * 4, 0);
    },
  };
}

test('FontShaper refreshes views after wasm memory.grow swaps and detaches memory.buffer between calls', () => {
  const env = createMockShaperEnv();
  const shaper = new FontShaper(env.exports);
  const ttf = buildMinimalTtf();

  const meta = shaper.openFont(ttf, { fontSizePx: 16 });
  assert.ok(env.growCount >= 1, 'input capacity allocation must have grown the block');
  env.assertAllDetached();
  assert.equal(meta.unitsPerEm, MOCK_UNITS_PER_EM);
  assert.equal(meta.fontHash, fnv1a32(ttf));
  closeTo(meta.ascenderPx, 12.8);
  closeTo(meta.descenderPx, -3.2);
  closeTo(meta.lineHeightPx, 16);

  closeTo(shaper.getAdvance(65), 11.2);
  closeTo(shaper.getAdvance(86), 12.0);
  closeTo(shaper.getAdvance(0x4e2d), 16.0);
  closeTo(shaper.getAdvance(0x1f600), env.advanceFor(0x1f600, 16));
  closeTo(shaper.getKerning(65, 86), -1.6);
  closeTo(shaper.getKerning(86, 65), -0.8);
  assert.equal(shaper.getKerning(65, 65), 0);

  // A view captured before a grow is exactly the hazard: it goes dead when the
  // old buffer is detached, so any retained view would read undefined/zeros.
  const staleBuffer = env.memory.buffer;
  const staleView = new Float32Array(env.memory.buffer, OUTPUT_BASE, 4);
  staleView[0] = 7.5;
  env.memory.grow(1);
  env.assertAllDetached();
  assert.notEqual(env.memory.buffer, staleBuffer);
  assert.equal(staleBuffer.byteLength, 0);
  assert.throws(() => new DataView(staleBuffer), TypeError);
  assert.equal(staleView.length, 0);
  assert.equal(staleView[0], undefined);

  // Calls after the grow must read the relocated buffer, not stale views.
  const advances = shaper.getAdvances([65, 86, 0x4e2d, 0x1f600]);
  assert.deepEqual(Array.from(advances), [65, 86, 0x4e2d, 0x1f600].map((cp) => env.advanceFor(cp, 16)));
  closeTo(shaper.getKerning(65, 86), -1.6);
  const box = shaper.glyphBoundingBox(65);
  assert.deepEqual(box, env.bboxFieldsFor(65));

  // Re-open after another grow at a new size refreshes the metrics struct too.
  env.memory.grow(1);
  env.assertAllDetached();
  const meta20 = shaper.openFont(ttf, { fontSizePx: 20 });
  assert.equal(meta20.fontHash, fnv1a32(ttf));
  closeTo(meta20.ascenderPx, 16);
  closeTo(shaper.getAdvance(65), 14);
  closeTo(shaper.getAdvance(86), 15);
  closeTo(shaper.getAdvance(0x4e2d), 20);
});

test('output struct stride and field offsets stay exact when memory grows inside fs_fill_advances and fs_glyph_bbox', () => {
  const env = createMockShaperEnv({ growOnFill: true, growOnBbox: true });
  const shaper = new FontShaper(env.exports);
  const ttf = buildMinimalTtf();
  shaper.openFont(ttf, { fontSizePx: 16 });
  env.assertAllDetached();

  // Advance array: contiguous f32 records, stride 4 bytes, written at fs_output_ptr().
  env.writeOutputF32(-1, SENTINEL_F32);
  env.writeOutputF32(4, SENTINEL_F32);
  shaper.getAdvances([65, 86, 0x4e2d, 0x1f600]);
  const growsBeforeFill = env.growCount;
  const out = shaper.getAdvances([65, 86, 0x4e2d, 0x1f600]);
  assert.equal(env.growCount, growsBeforeFill + 1, 'fs_fill_advances must have grown memory mid-call');
  env.assertAllDetached();
  assert.equal(out.length, 4);
  const expected = [65, 86, 0x4e2d, 0x1f600].map((cp) => env.advanceFor(cp, 16));
  assert.deepEqual(Array.from(out), expected);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(out[i] > 0, `advance ${i} must not be an all-zero glyph`);
    assert.equal(env.readOutputF32(i), expected[i], `advance ${i} sits at output_ptr + ${i * 4}`);
  }
  assert.equal(env.readOutputF32(-1), SENTINEL_F32, 'sentinel before the output range must not be touched');
  assert.equal(env.readOutputF32(4), SENTINEL_F32, 'sentinel right after the output range must not be touched');

  // Glyph bbox struct: 4 f32 fields at byte offsets 0, 4, 8, 12 (stride 16). The
  // grow happens inside fs_glyph_bbox, so the pointer must be resolved from the
  // fresh buffer after the call returns.
  const sentinelBefore = env.readOutputF32(4);
  const growsBeforeBbox = env.growCount;
  const box = shaper.glyphBoundingBox(65);
  assert.equal(env.growCount, growsBeforeBbox + 1, 'fs_glyph_bbox must have grown memory mid-call');
  env.assertAllDetached();
  const want = env.bboxFieldsFor(65);
  assert.equal(box.xMin, want.xMin);
  assert.equal(box.yMin, want.yMin);
  assert.equal(box.xMax, want.xMax);
  assert.equal(box.yMax, want.yMax);
  assert.equal(env.readOutputF32(0), want.xMin, 'xMin is field offset 0');
  assert.equal(env.readOutputF32(1), want.yMin, 'yMin is field offset 4');
  assert.equal(env.readOutputF32(2), want.xMax, 'xMax is field offset 8');
  assert.equal(env.readOutputF32(3), want.yMax, 'yMax is field offset 12');
  assert.equal(env.readOutputF32(4), sentinelBefore, 'sentinel after the 16-byte bbox struct must not be touched');

  // Explicit grow between calls keeps getAdvances/bbox correct and detached-safe.
  env.memory.grow(1);
  env.assertAllDetached();
  const afterGrow = shaper.getAdvances([65, 86]);
  const expectedAfterGrow = [65, 86].map((cp) => env.advanceFor(cp, 16));
  assert.deepEqual(Array.from(afterGrow), expectedAfterGrow);
  assert.deepEqual(shaper.glyphBoundingBox(86), env.bboxFieldsFor(86));

  // Returned arrays are copies, never views into wasm output memory.
  env.zeroOutput(4);
  assert.deepEqual(Array.from(afterGrow), expectedAfterGrow, 'zeroing wasm output must not rewrite returned advances');
});

test('shaperFactory bridge provider survives memory.grow between calls: input reopen, shaping, kerning, metrics', () => {
  const env = createMockShaperEnv({ growOnParse: true, growOnCheckShaping: true });
  const ttf = buildMinimalTtf();
  const provider = createFontShaperAdvanceProvider({
    shaperFactory: () => new FontShaper(env.exports),
    fontBytes: ttf,
    fontSizePx: 16,
    fontKeyId: 7,
  });
  try {
    assert.ok(env.growCount >= 1, 'openFont input allocation must have grown the mock memory');
    env.assertAllDetached();
    const registered = provider.listFonts()[0];
    assert.equal(registered.fontHash, fnv1a32(ttf), 'fontHash must be computed from bytes written into the live buffer');

    // Grow strictly between bridge calls.
    env.memory.grow(2);
    env.assertAllDetached();
    closeTo(provider.resolveBaseAdvance(7, 65), 11.2, 1e-4, 'advance read after grow');

    env.memory.grow(1);
    env.assertAllDetached();
    closeTo(provider.resolveBaseAdvance(7, 86), 12.0, 1e-4, 'uncached advance read after second grow');
    closeTo(provider.getKernForFont(7, 65, 86), -1.6, 1e-4, 'kern read after grow');

    env.memory.grow(1);
    env.assertAllDetached();
    const run = provider.measureRun('AV', { fontKeyId: 7, fontSizePx: 16 });
    assert.equal(run.ok, true);
    closeTo(run.width, 21.6, 1e-4);
    assert.ok(run.advancesF32[0] > 0 && run.advancesF32[1] > 0, 'no all-zero glyphs');
    env.zeroOutput(4);
    assert.ok(run.advancesF32[0] > 0 && run.advancesF32[1] > 0, 'reported advances are copies, not wasm views');

    // checkShaping writes the cp sequence into the post-grow input buffer; the
    // mock only returns 41 when it actually reads [f, f] back.
    env.memory.grow(1);
    env.assertAllDetached();
    const growsBeforeShaping = env.growCount;
    const ff = provider.measureRun('ff', { fontKeyId: 7, fontSizePx: 16 });
    assert.equal(ff.ok, false);
    assert.equal(ff.reason, 'unsupported-shaping');
    assert.equal(ff.shapingCode, 41);
    assert.equal(ff.shapingReason, 'unsupported-ligature');
    assert.ok(env.growCount > growsBeforeShaping, 'fs_check_shaping grew memory mid-call');

    // A size change re-opens the face: openFont rewrites the font bytes into the
    // current buffer and fs_parse_face validates them after another grow.
    env.memory.grow(1);
    env.assertAllDetached();
    const parsesBefore = env.parseCount;
    const run20 = provider.measureRun('A中', { fontKeyId: 7, fontSizePx: 20 });
    assert.equal(run20.ok, true);
    assert.ok(env.parseCount > parsesBefore, 're-open at a new size must re-parse the font');
    assert.equal(env.lastParsedFontHash, fnv1a32(ttf), 're-open must write intact font bytes into the live buffer');
    closeTo(run20.width, 14 + 20, 1e-4);

    env.memory.grow(1);
    env.assertAllDetached();
    const bundle = provider.buildTextBundle('AV', { fontKeyId: 7, fontSizePx: 16 });
    assert.equal(bundle.advances.length, 2);
    closeTo(bundle.advances[0], 9.6, 1e-4);
    closeTo(bundle.advances[1], 12.0, 1e-4);
    closeTo(bundle.width, 21.6, 1e-4);
    env.zeroOutput(4);
    assert.ok(bundle.advances[0] > 0 && bundle.advances[1] > 0, 'bundle advances survive wasm output zeroing');

    env.memory.grow(1);
    env.assertAllDetached();
    const metrics = provider.getFontMetrics({ fontKeyId: 7, fontSizePx: 16 });
    closeTo(metrics.ascent, 12.8, 1e-4);
    closeTo(metrics.descent, 3.2, 1e-4);
    closeTo(metrics.normalLineHeight, 16, 1e-4);

    env.memory.grow(1);
    env.assertAllDetached();
    closeTo(provider.forFontSize(24).resolveBaseAdvance(7, 86), 18.0, 1e-4, 'forFontSize view after grow');
    env.assertAllDetached();
  } finally {
    provider.dispose();
  }
});

test('registerFont snapshots a fontBytes view over wasm memory so a later memory.grow detach cannot break the bridge', () => {
  const env = createMockShaperEnv();
  const ttf = buildMinimalTtf();
  const viewOffset = 98304;
  assert.ok(viewOffset + ttf.byteLength <= env.memory.buffer.byteLength, 'mock scratch region must fit in initial memory');
  const fontBytesView = new Uint8Array(env.memory.buffer, viewOffset, ttf.byteLength);
  fontBytesView.set(ttf);

  const provider = createFontShaperAdvanceProvider({
    shaperFactory: () => new FontShaper(env.exports),
    fontBytes: fontBytesView,
    fontSizePx: 16,
    fontKeyId: 9,
  });
  try {
    env.assertAllDetached();
    env.memory.grow(1);
    env.assertAllDetached();
    assert.equal(fontBytesView.length, 0, 'caller view over old wasm memory is detached');
    assert.throws(() => new DataView(fontBytesView.buffer), TypeError);

    const entry = provider._bridgeCore.entries[0];
    assert.notEqual(entry.fontBytes, fontBytesView, 'bridge must own a copy, not a view over wasm memory');
    assert.equal(entry.fontBytes.byteLength, ttf.byteLength);
    assert.deepEqual(Array.from(entry.fontBytes.subarray(0, 4)), [0x00, 0x01, 0x00, 0x00]);

    const run = provider.measureRun('AV', { fontKeyId: 9, fontSizePx: 16 });
    assert.equal(run.ok, true);
    closeTo(run.width, 21.6, 1e-4, 'measureRun after caller fontBytes view was detached');

    // Burst path probes fontHasGsubTable/checkShaping on the post-grow state.
    const windowCps = [65, 86, 32, 102, 65, 86, 32, 102, 65];
    for (const cp of windowCps) {
      const adv = provider.advancesRef.resolveBaseAdvance(9, cp);
      assert.ok(Number.isFinite(adv) && adv > 0, `advance for U+${cp.toString(16)} stays positive after grow`);
    }
    env.assertAllDetached();
  } finally {
    provider.dispose();
  }
});

test('pre-opened shaper provider reads post-grow memory and never aliases wasm output', () => {
  const env = createMockShaperEnv({ growOnParse: true });
  const ttf = buildMinimalTtf();
  const shaper = new FontShaper(env.exports);
  shaper.openFont(ttf, { fontSizePx: 16 });
  const provider = createFontShaperAdvanceProvider(shaper);
  try {
    env.assertAllDetached();
    const staleBuffer = env.memory.buffer;
    env.memory.grow(1);
    env.assertAllDetached();
    assert.equal(staleBuffer.byteLength, 0);
    assert.throws(() => new DataView(staleBuffer), TypeError);

    const run = provider.measureRun('AV', { fontSizePx: 16 });
    assert.equal(run.ok, true);
    closeTo(run.width, 21.6, 1e-4, 'width after grow via pre-opened shaper');
    assert.ok(run.advancesF32[0] > 0 && run.advancesF32[1] > 0);
    closeTo(provider.resolveBaseAdvance(0, 0x4e2d), 16.0, 1e-4);

    env.memory.grow(1);
    env.assertAllDetached();
    closeTo(provider('A', { fontSizePx: 16 }), 11.2, 1e-4);
    closeTo(provider('V', { fontSizePx: 16 }), 12.0, 1e-4);
    env.assertAllDetached();
  } finally {
    provider.dispose();
  }
});
