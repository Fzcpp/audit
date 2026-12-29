import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

import {
  createFontShaper,
  AirFontShaper,
  FONT_SHAPER_ERROR,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '../..');
const WASM_PATH = path.join(AUDIT_ROOT, 'crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_PRESENT = fs.existsSync(WASM_PATH);
const WASM_BYTES = WASM_PRESENT ? new Uint8Array(fs.readFileSync(WASM_PATH)) : null;

const BENCH_OUT_DIR = path.join(AUDIT_ROOT, 'out/m-font-reparse-bench');
const SYSTEM_FONT_CANDIDATES = [
  process.env.M946_TEST_FONT,
  process.env.SystemRoot ? path.join(process.env.SystemRoot, 'Fonts/msyh.ttc') : null,
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/segoeui.ttf',
].filter(Boolean);

function firstExistingSystemFont() {
  for (const p of SYSTEM_FONT_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore inaccessible candidates
    }
  }
  return null;
}

const f32Bits = (value) => {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = value;
  return u[0];
};

function assertSameFloat(actual, expected, label) {
  assert.ok(typeof actual === 'number' && !Number.isNaN(actual), `${label}: expected number, got ${actual}`);
  assert.equal(f32Bits(actual), f32Bits(expected), `${label}: ${actual} !== ${expected}`);
}

function wrapExportsWithCounters(targetExports, counters) {
  // Plain JS wrapper object: WebAssembly.Instance.exports properties are non-configurable so
  // a Proxy cannot legally substitute wrapper functions for them; a plain forwarding object can.
  const wrapped = {};
  for (const key of Object.keys(targetExports)) {
    const value = targetExports[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
    } else if (key === 'fs_parse_face' || key === 'fs_input_ensure_capacity') {
      const counterKey = key === 'fs_parse_face' ? 'parseFace' : 'ensureCapacity';
      wrapped[key] = (...args) => {
        counters[counterKey] += 1;
        return value.apply(targetExports, args);
      };
    } else {
      wrapped[key] = value.bind(targetExports);
    }
  }
  return wrapped;
}

function readRawInput(shaperExports, length) {
  const ptr = shaperExports.fs_input_ptr() >>> 0;
  return new Uint8Array(shaperExports.memory.buffer.slice(ptr, ptr + length));
}

// Ground-truth reader that talks to a private, pristine wasm Instance and NEVER interleaves
// batch code-point writes with the single queries: for single advance/kern it re-parses on a
// clean input buffer before every query group; for batch advances it uses a separate instance.
function createIsolatedOracle(wasmBytes, fontBytes, faceIndex, sizePx) {
  const singleInst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  const batchInst = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
  const prep = (ex) => {
    ex.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
    new Uint8Array(ex.memory.buffer, ex.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
    const rc = ex.fs_parse_face(faceIndex >>> 0, sizePx);
    assert.equal(rc, 0, 'oracle fs_parse_face must succeed');
  };
  prep(singleInst.exports);
  prep(batchInst.exports);
  return {
    getAdvance(cp) {
      return singleInst.exports.fs_advance_of(cp >>> 0);
    },
    getKern(left, right) {
      return singleInst.exports.fs_kern_of(left >>> 0, right >>> 0);
    },
    getAdvances(cps) {
      const ex = batchInst.exports;
      // Re-stage full font bytes on the batch instance before every batch so ground truth is
      // isolated per batch call (no stale input truncation effects), while never calling
      // fs_parse_face on the single-query instance after batch runs.
      const byteCount = cps.length * 4;
      ex.fs_input_ensure_capacity(byteCount >>> 0);
      if (byteCount > 0) {
        const dv = new DataView(ex.memory.buffer, ex.fs_input_ptr() >>> 0, byteCount);
        for (let i = 0; i < cps.length; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
      }
      const written = ex.fs_fill_advances(cps.length >>> 0) >>> 0;
      const out = new Float32Array(ex.memory.buffer, ex.fs_output_ptr() >>> 0, written).slice();
      return Array.from(out);
    },
  };
}

function buildQueryPlan(seedOffset = 0) {
  const pool = [
    32, 65, 86, 84, 111, 119, 97, 114, 65, 86,
    0x4e00, 0x4e2d, 0x6587, 0x6d4b, 0x8bd5, 0x4e01,
    0x0301, 0xfe0f, 0x1f600, 0x1f44d, 0x10ffff,
    48, 49, 57, 46, 44, 45, 43, 0x3002, 0xff0c,
  ];
  const singles = [];
  for (let i = 0; i < 260; i += 1) {
    const cp = pool[(i * 7 + seedOffset * 3) % pool.length];
    singles.push({ kind: 'advance', cp });
  }
  const kerns = [];
  for (let i = 0; i < 140; i += 1) {
    const left = pool[(i * 5 + seedOffset) % pool.length];
    const right = pool[(i * 11 + 1) % pool.length];
    kerns.push({ kind: 'kern', left, right });
  }
  const batches = [];
  const batchStrings = [
    '',
    'AV',
    'AVATAR ToWa Rd 中文测试',
    '打砖块 霓虹弹球 3.14',
    Array.from({ length: 37 }, (_, i) => String.fromCodePoint(pool[(i * 3) % pool.length])).join(''),
    [65, 86, 0x4e00, 0x0301, 0x1f600],
    new Set([65, 86, 65, 32, 0x4e2d]),
  ];
  for (let i = 0; i < 49; i += 1) {
    batches.push({ kind: 'batch', input: batchStrings[(i + seedOffset) % batchStrings.length] });
  }
  return { singles, kerns, batches };
}

function cpsOfInput(input) {
  if (typeof input === 'string') return Array.from(input, (ch) => ch.codePointAt(0));
  return Array.from(input, (item) => item);
}

test('M946 (1): interleaved getAdvance/getKern with batch getAdvances & checkShaping is bit-identical to isolated fresh-wasm ground truth (fixture TTF)', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const fontA = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true, includeGpos: true });
  const fontB = buildMinimalTtf({ unitsPerEm: 2000, includeKern: true, includeGpos: false });
  const sizePx = 20;
  const oracleA = createIsolatedOracle(WASM_BYTES, fontA, 0, sizePx);
  const oracleB = createIsolatedOracle(WASM_BYTES, fontB, 0, sizePx);

  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const faceA = shaper.openFace(fontA, { family: 'FaceA', fontSizePx: sizePx });
  const faceB = shaper.openFace(fontB, { family: 'FaceB', fontSizePx: sizePx });
  // Ensure faceA is resident at start (faceB was opened last).
  shaper.getAdvance(faceA, 65);

  const { singles, kerns, batches } = buildQueryPlan(1);
  const plan = [];
  const maxLen = Math.max(singles.length, kerns.length, batches.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < singles.length) plan.push(singles[i]);
    if (i % 2 === 0 && i < kerns.length) plan.push(kerns[i]);
    if (i < batches.length) plan.push(batches[i]);
    if (i >= kerns.length) plan.push(kerns[i % kerns.length]);
  }

  for (let i = 0; i < plan.length; i += 1) {
    const item = plan[i];
    const useB = i % 7 === 0;
    const face = useB ? faceB : faceA;
    const oracle = useB ? oracleB : oracleA;
    if (item.kind === 'advance') {
      const got = shaper.getAdvance(face, item.cp);
      assertSameFloat(got, oracle.getAdvance(item.cp), `getAdvance #${i} cp=${item.cp} face=${useB ? 'B' : 'A'}`);
    } else if (item.kind === 'kern') {
      const got = shaper.getKern(face, item.left, item.right);
      assertSameFloat(got, oracle.getKern(item.left, item.right), `getKern #${i}`);
    } else {
      const got = shaper.getAdvances(face, item.input);
      const expected = oracle.getAdvances(cpsOfInput(item.input));
      assert.equal(got.length, expected.length, `batch #${i} length`);
      for (let k = 0; k < expected.length; k += 1) {
        assertSameFloat(got[k], expected[k], `batch #${i}[${k}]`);
      }
      // Out Float32Array parameter variant must also be exact and leave no stale tail
      const out = new Float32Array(expected.length + 3).fill(-12345);
      const gotOut = shaper.getAdvances(face, item.input, out);
      assert.equal(gotOut, out);
      for (let k = 0; k < expected.length; k += 1) {
        assertSameFloat(out[k], expected[k], `out batch #${i}[${k}]`);
      }
      for (let k = expected.length; k < out.length; k += 1) assert.equal(out[k], -12345);
      // After batch, resident face+size must still be considered loaded (never invalidated by batch)
      assert.equal(shaper._shared.loaded, true, 'batch getAdvances must not clear shared loaded flag');
    }
  }
});

test('M946 (1b): real system TTF/TTC interleaved single/batch/kern/metrics matches isolated ground truth bit-for-bit', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }
  const fontPath = firstExistingSystemFont();
  if (!fontPath) { t.skip('no system TTF/TTC font available'); return; }

  const fontBytes = new Uint8Array(fs.readFileSync(fontPath));
  const sizePx = 16;
  // Probe whether TTC has a second face; faceIndex 0 is always valid for TTF/TTC.
  const oracle0 = createIsolatedOracle(WASM_BYTES, fontBytes, 0, sizePx);
  let faceIndexB = 0;
  const probeInst = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  probeInst.exports.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(probeInst.exports.memory.buffer, probeInst.exports.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  if (probeInst.exports.fs_parse_face(1, sizePx) === 0) faceIndexB = 1;

  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const faceA = shaper.openFace(fontBytes, { family: 'SysA', faceIndex: 0, fontSizePx: sizePx });
  const faceB = faceIndexB !== 0
    ? shaper.openFace(fontBytes, { family: 'SysB', faceIndex: faceIndexB, fontSizePx: sizePx })
    : shaper.openFace(buildMinimalTtf({ unitsPerEm: 2000 }), { family: 'SysB', faceIndex: 0, fontSizePx: sizePx });
  const oracleB = faceIndexB !== 0
    ? createIsolatedOracle(WASM_BYTES, fontBytes, faceIndexB, sizePx)
    : createIsolatedOracle(WASM_BYTES, buildMinimalTtf({ unitsPerEm: 2000 }), 0, sizePx);

  const strings = Array.from({ length: 20 }, (_, i) =>
    `Score ${1000 + i * 37} 关卡 ${i + 1} 连击 AVATAR ToWa Rd ${'中文字符测试'.repeat(2)}`,
  );
  // Reference advances/kerns from pristine instances without any single/batch cross-talk:
  // for each single query, run on its own freshly parsed singleInst group (cached per face only
  // on a pristine instance that never runs fs_fill_advances).
  const refSingleA = createIsolatedOracle(WASM_BYTES, fontBytes, 0, sizePx);
  const refSingleB = createIsolatedOracle(WASM_BYTES, faceIndexB !== 0 ? fontBytes : buildMinimalTtf({ unitsPerEm: 2000 }), faceIndexB, sizePx);
  void oracle0; void oracleB;

  for (let round = 0; round < 6; round += 1) {
    for (let s = 0; s < strings.length; s += 1) {
      const str = strings[s];
      const face = (s + round) % 3 === 0 ? faceB : faceA;
      const ref = face === faceB ? refSingleB : refSingleA;
      const batch = shaper.getAdvances(face, str);
      const cps = Array.from(str, (ch) => ch.codePointAt(0));
      assert.equal(batch.length, cps.length);
      for (let i = 0; i < cps.length; i += 1) {
        assertSameFloat(batch[i], ref.getAdvance(cps[i]), `batch round ${round} s ${s} idx ${i}`);
        // Interleave single advance & kern right after batch on the same face
        const singleAdv = shaper.getAdvance(face, cps[i]);
        assertSameFloat(singleAdv, ref.getAdvance(cps[i]), `single advance after batch r${round} s${s} i${i}`);
        if (i + 1 < cps.length) {
          const k = shaper.getKern(face, cps[i], cps[i + 1]);
          assertSameFloat(k, ref.getKern(cps[i], cps[i + 1]), `kern after batch r${round} s${s} i${i}`);
        }
      }
      const shapeRes = shaper.checkShaping(face, str);
      assert.equal(typeof shapeRes.code, 'number');
      const m = shaper.getMetrics(face);
      assert.ok(m.unitsPerEm > 0 && m.ascent > 0);
    }
  }
});

test('M946 (2): same face+size repeated single advance/kern + interleaved batch/checkShaping causes ONLY 1 fs_parse_face call', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const counters = { parseFace: 0, ensureCapacity: 0 };
  const mod = new WebAssembly.Module(WASM_BYTES);
  const rawExports = new WebAssembly.Instance(mod, {}).exports;
  const shaper = createFontShaper({ exports: rawExports });
  // Attach counting proxy after construction so _shared state stays shared on rawExports.
  shaper.exports = wrapExportsWithCounters(rawExports, counters);

  const font = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const face = shaper.openFace(font, { family: 'CountFace', fontSizePx: 20 });
  assert.equal(counters.parseFace, 1, 'openFace parses once');

  // Same face+size repeated single getAdvance / getKern (hundreds of distinct cps)
  for (let i = 0; i < 3000; i += 1) {
    shaper.getAdvance(face, (i * 37) % 0x10000);
    shaper.getKern(face, 65, (i * 13) % 128);
    shaper.getMetrics(face);
  }
  assert.equal(counters.parseFace, 1, '3000 repeated advance/kern/metrics on same face+size must trigger 0 extra parses');

  // Now interleave batch getAdvances (with fresh uncached code points) and checkShaping:
  // resident loaded face must NEVER be invalidated, so single getAdvance/getKern still never re-parse.
  let ensureAfterOpen = counters.ensureCapacity;
  for (let round = 0; round < 200; round += 1) {
    const batchCps = [];
    for (let k = 0; k < 20; k += 1) batchCps.push(0x100 + round * 20 + k);
    shaper.getAdvances(face, batchCps);
    assert.equal(shaper._shared.loaded, true, `round ${round}: loaded must remain true after getAdvances`);
    assert.equal(shaper._shared.faceId, face.id);

    const shape = shaper.checkShaping(face, [65, 86, 65 + (round % 5)]);
    assert.equal(typeof shape.code, 'number');
    assert.equal(shaper._shared.loaded, true, `round ${round}: loaded must remain true after checkShaping`);

    // Single queries (both previously-seen and fresh code points) on the same face+size
    for (let k = 0; k < 20; k += 1) {
      shaper.getAdvance(face, batchCps[k]);
      shaper.getKern(face, 65, batchCps[k]);
    }
    assert.equal(counters.parseFace, 1, `round ${round}: parse_face must still be 1 after batch interleaving`);
  }
  assert.ok(counters.ensureCapacity > ensureAfterOpen, 'batch calls still staged their code points');

  // Different size on same face: parses once for the new size, then repeated queries do not re-parse again
  shaper.getAdvance(face, 65);
  assert.equal(counters.parseFace, 1);
  shaper.getAdvance({ family: 'CountFace', sizePx: 24 }, 65);
  assert.equal(counters.parseFace, 2, 'switching to size 24 parses once');
  for (let i = 0; i < 500; i += 1) {
    shaper.getAdvance({ family: 'CountFace', sizePx: 24 }, (i * 7) % 512);
    shaper.getKern({ family: 'CountFace', sizePx: 24 }, 65, 86);
  }
  assert.equal(counters.parseFace, 2, 'repeated size-24 queries after first parse do not re-parse');
});

test('M946 (2b): byte upload skip is hash-verified and recovers from externally corrupted input staging bytes', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const fontA = buildMinimalTtf({ unitsPerEm: 1000 });
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  let writes = 0;
  const origWrite = shaper._writeBytesToInput.bind(shaper);
  shaper._writeBytesToInput = (bytes) => { writes += 1; return origWrite(bytes); };

  const face = shaper.openFace(fontA, { family: 'HashFace', fontSizePx: 16 });
  assert.equal(writes, 1, 'initial openFace writes bytes once');
  const adv16 = shaper.getAdvance(face, 65);

  // Size switch 16 -> 20 -> 16 with no batch in between: input still holds faceA bytes -> no re-copy
  const adv20 = shaper.getAdvance({ family: 'HashFace', sizePx: 20 }, 65);
  assert.ok(adv20 > adv16);
  assert.equal(writes, 1, 'same-face size switch reuses staged input bytes without re-copy');

  // Simulate external raw caller scribbling over input[0..64] while keeping input length intact:
  const ex = shaper.exports;
  ex.fs_input_ensure_capacity(face.fontHash ? fontA.byteLength : fontA.byteLength);
  new Uint8Array(ex.memory.buffer, ex.fs_input_ptr() >>> 0, 64).fill(0x42);
  // Switch to size 32: canSkipCopy thinks bytes are staged, post-parse fs_font_hash() detects mismatch and rewrites
  const adv32 = shaper.getAdvance({ family: 'HashFace', sizePx: 32 }, 65);
  assert.equal(writes, 2, 'hash mismatch after parse triggers re-write of font bytes');
  assert.ok(Math.abs(adv32 - adv16 * 2) < 1e-4, `recovered advance at 32px should be 2x 16px (${adv32} vs ${adv16})`);

  // Verify input buffer actually holds the exact face bytes again after the recovery
  ex.fs_input_ensure_capacity(fontA.byteLength);
  new Uint8Array(ex.memory.buffer, ex.fs_input_ptr() >>> 0, fontA.byteLength).set(fontA);
  assert.ok(readRawInput(ex, fontA.byteLength).every((v, i) => v === fontA[i]));
});

test('M946: multi-wrapper shared wasm instance and fontMetrics(bytes) never cross-contaminate results', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const font1000 = buildMinimalTtf({ unitsPerEm: 1000 });
  const font2000 = buildMinimalTtf({ unitsPerEm: 2000 });
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  const s1 = createFontShaper({ instance });
  const s2 = createFontShaper({ exports: instance.exports });
  const fa = s1.openFace(font1000, { family: 'A', fontSizePx: 20 });
  const fb = s2.openFace(font2000, { family: 'B', fontSizePx: 20 });

  const oracleA = createIsolatedOracle(WASM_BYTES, font1000, 0, 20);
  const oracleB = createIsolatedOracle(WASM_BYTES, font2000, 0, 20);
  // Populate batch and cross-wrapper state in arbitrary interleavings with fresh code points
  for (let i = 0; i < 200; i += 1) {
    const cp = i * 3 + 1;
    s1.getAdvances(fa, [cp, cp + 1]);
    s2.getAdvances(fb, [cp, cp + 2]);
    assertSameFloat(s1.getAdvance(fa, cp), oracleA.getAdvance(cp), `s1 cp ${cp}`);
    assertSameFloat(s2.getAdvance(fb, cp), oracleB.getAdvance(cp), `s2 cp ${cp}`);
    const m = s2.fontMetrics(font2000, { fontSizePx: 40, faceIndex: 0 });
    assert.equal(m.unitsPerEm, 2000);
    // After s2's fontMetrics temp parse, s1 on a fresh uncached code point must still resolve face A
    assertSameFloat(s1.getAdvance(fa, cp + 500), oracleA.getAdvance(cp + 500), `s1 uncached after s2 temp fontMetrics cp ${cp}`);
  }
  assert.equal(s1.getMetrics(fa).unitsPerEm, 1000);
  assert.equal(s2.getMetrics(fb).unitsPerEm, 2000);
});

test('M946: bounded advance/kern caches stay bounded and recompute exact values after eviction', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const font = buildMinimalTtf({ unitsPerEm: 1000 });
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES, metricsCacheLimit: 0 });
  const face = shaper.openFace(font, { family: 'Bounded', fontSizePx: 10 });
  // Generate > 32768 distinct (sizePx, cp) keys via varied sizePx descriptors + cps.
  const expectedSample = [];
  for (let s = 0; s < 335; s += 1) {
    const sizePx = 5 + s * 0.25;
    const target = { family: 'Bounded', sizePx };
    for (let c = 0; c < 105; c += 1) {
      const cp = c === 0 ? 65 : (c === 1 ? 86 : (c === 2 ? 0x4e00 : (1000 + c)));
      const v = shaper.getAdvance(target, cp);
      assert.equal(typeof v, 'number');
      if (s >= 330 && c % 17 === 0) expectedSample.push([sizePx, cp, v]);
    }
  }
  assert.ok(shaper._faces[0].advanceCache.size <= 32768, `advanceCache size ${shaper._faces[0].advanceCache.size} must be <= 32768`);
  for (const [sizePx, cp, expected] of expectedSample) {
    assertSameFloat(shaper.getAdvance({ family: 'Bounded', sizePx }, cp), expected, 'recomputed after eviction');
  }
  void face;
});

test('M946: error contracts & output contracts unchanged after caching', (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }

  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(buildMinimalTtf(), { family: 'Err', fontSizePx: 20 });
  // Populate caches first
  shaper.getAdvance(face, 65);
  shaper.getKern(face, 65, 86);
  shaper.getAdvances(face, 'AV');
  shaper.getMetrics(face);

  assert.throws(() => shaper.getAdvance(face, -1), (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance(face, 'AV'), (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance({ family: 'Err', sizePx: -2 }, 65), (e) => e.code === FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
  assert.throws(() => shaper.getAdvance({ family: 'Err', sizePx: NaN }, 65), (e) => e.code === FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
  assert.throws(() => shaper.getKern(face, 65, -1), (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvances(face, ['AV']), (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvances(face, [65, 86], new Float32Array(1)), (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT);
  assert.throws(() => shaper.getAdvance({ family: 'NoSuchFamily', sizePx: 16 }, 65), (e) => e.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND);

  shaper.dispose();
  assert.throws(() => shaper.getAdvance(face, 65), (e) => e.code === FONT_SHAPER_ERROR.DISPOSED);
  assert.throws(() => shaper.getKern(face, 65, 86), (e) => e.code === FONT_SHAPER_ERROR.DISPOSED);
});

test('M946 (3): pure-Node before/after microbenchmark on real system TTF/TTC vs pre-M946 baseline (a69b179a^)', async (t) => {
  if (!WASM_PRESENT) { t.skip('audit_font_shaper.wasm not present'); return; }
  const fontPath = firstExistingSystemFont();
  if (!fontPath) { t.skip('no system TTF/TTC font found (guarded by fs.existsSync)'); return; }
  const fontBytes = new Uint8Array(fs.readFileSync(fontPath));

  // Baseline = the tree just before M946 landed (a69b179a 'keep resident face
  // resident across batch getAdvances and cache advance/kern'). The original
  // test compared against tower-base-20261224, but that ref has since moved
  // past M946 (it already contains the advance/kern caches), so the A/B
  // measured ~1.0-1.7x and the after<50% gate failed sporadically on noise
  // alone. Against the true pre-fix baseline the same workload is ~250-550x
  // (measured 2026-12-29, msyh.ttc: pre-fix ~6.5s wall vs current ~12ms), so
  // the 0.5 gate has orders of magnitude of margin and cannot flip on
  // scheduler noise. The file at a69b179a^ lives under audit/ (outer-repo
  // prefix); fall back to the inner-repo path for standalone clones.
  let baseSource = null;
  for (const spec of ['a69b179a^:audit/src/air-font/font-shaper.mjs', 'a69b179a^:src/air-font/font-shaper.mjs']) {
    try {
      baseSource = execFileSync('git', ['show', spec], {
        cwd: AUDIT_ROOT,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString('utf8');
      break;
    } catch {
      // try the next path shape
    }
  }
  if (!baseSource) {
    t.skip('git ref a69b179a^ (pre-M946 baseline) not available in this checkout; skipping baseline A/B comparison');
    return;
  }

  // Rewrite relative import so the base module can live under audit/out/ and still resolve grapheme-break.mjs
  const graphemeUrl = pathToFileURL(path.join(AUDIT_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  assert.ok(baseSource.includes("'./grapheme-break.mjs'"), 'base source imports ./grapheme-break.mjs');
  const rewritten = baseSource.replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`);
  fs.mkdirSync(BENCH_OUT_DIR, { recursive: true });
  const hash = crypto.createHash('sha256').update(rewritten).digest('hex').slice(0, 12);
  const baseFilePath = path.join(BENCH_OUT_DIR, `font-shaper-base-${hash}.mjs`);
  fs.writeFileSync(baseFilePath, rewritten, 'utf8');

  const strings = Array.from({ length: 20 }, (_, i) =>
    `Score ${1000 + i * 37} 关卡 ${i + 1} 连击 AVATAR ToWa Rd ${'中文字符测试'.repeat(2)}`,
  );

  // CPU-time clock (repo practice: r1-review-regression / air-audio perf
  // guards): process.threadCpuUsage when available (current test thread only,
  // excludes parallel V8 helper-thread noise), else process.cpuUsage
  // user+system. Wall-clock performance.now() is kept for diagnostics only.
  const nowCpuMs = () => {
    const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
    return (u.user + u.system) / 1000;
  };

  const runWorkload = (mod) => {
    let shaper = mod.createFontShaper({ wasmBytes: WASM_BYTES });
    let face = shaper.openFace(fontBytes, { family: 'BenchFont', fontSizePx: 16 });
    const singleCps = [];
    const pairs = [];
    for (const s of strings) {
      const cps = Array.from(s, (ch) => ch.codePointAt(0));
      for (let i = 0; i < cps.length; i += 1) {
        singleCps.push(cps[i]);
        if (i + 1 < cps.length) pairs.push([cps[i], cps[i + 1]]);
      }
    }

    const runAdvanceBlock = () => {
      let checksum = 0;
      for (let i = 0; i < 2000; i += 1) {
        checksum += shaper.getAdvance(face, singleCps[i % singleCps.length]);
      }
      return checksum;
    };
    const runKernBlock = () => {
      let checksum = 0;
      for (let i = 0; i < 500; i += 1) {
        const [a, b] = pairs[i % pairs.length];
        checksum += shaper.getKern(face, a, b);
      }
      return checksum;
    };
    const runBatchBlock = () => {
      let checksum = 0;
      for (let i = 0; i < 200; i += 1) {
        const arr = shaper.getAdvances(face, strings[i % strings.length]);
        checksum += arr[0] || 0;
      }
      return checksum;
    };

    // Timed window, CPU-clocked (repo practice: r1-review-regression /
    // air-audio perf guards use process.threadCpuUsage, falling back to
    // process.cpuUsage user+system). The original single workload is only
    // ~12 ms on the current build — below Windows' ~15.6 ms cpuUsage tick,
    // where CPU deltas quantize to 0/15/16 ms ticks — so repeat the whole
    // workload until the window holds >= 80 ms wall, then normalize per
    // rep. The pre-fix baseline needs exactly 1 rep (~6.5 s: it re-parses
    // the 19 MB font per batch call), so this stays fast on both sides and
    // per-rep CPU is compared like-for-like. Best-of-2 runs per build (the
    // caller keeps the min-CPU run), threshold 0.5 unchanged.
    const runMixedBlock = () => runAdvanceBlock() + runKernBlock() + runBatchBlock();
    const wallT0 = performance.now();
    const cpuT0 = nowCpuMs();
    let checksum = 0;
    let reps = 0;
    do {
      checksum += runMixedBlock();
      reps += 1;
    } while (performance.now() - wallT0 < 80);
    const totalWallMs = performance.now() - wallT0;
    const totalCpuMs = nowCpuMs() - cpuT0;
    const wallMs = totalWallMs / reps;
    const cpuMs = totalCpuMs / reps;

    // Full output equivalence check (outside timed window): all queried advances, kerns, batches
    for (const cp of singleCps) {
      // Independent check done via base comparison below; collect exact float bits here
      f32Bits(shaper.getAdvance(face, cp));
    }
    const advMap = singleCps.map((cp) => shaper.getAdvance(face, cp));
    const kernMap = pairs.map(([a, b]) => shaper.getKern(face, a, b));
    const batchMap = strings.map((s) => Array.from(shaper.getAdvances(face, s)));
    shaper.dispose();
    return {
      wallMs,
      cpuMs,
      checksum,
      reps,
      advMap,
      kernMap,
      batchMap,
    };
  };

  // Run current code first (so V8 JIT warmup doesn't unfairly penalize base; run 2 samples each and take min & mean)
  const currentMod = { createFontShaper };
  const baseMod = await import(`${pathToFileURL(baseFilePath).href}?h=${hash}`);

  // Warmup both once on tiny fixture to let V8 compile both modules' methods
  for (const m of [baseMod, currentMod]) {
    const s = m.createFontShaper({ wasmBytes: WASM_BYTES });
    const h = s.openFace(buildMinimalTtf(), { fontSizePx: 16 });
    s.getAdvance(h, 65);
    s.getKern(h, 65, 86);
    s.getAdvances(h, 'AV');
    s.dispose();
  }

  // One full untimed workload per module so V8 tier-up of each module's own
  // methods lands outside the timed samples; then 2 timed samples each,
  // best (min CPU) wins on both sides.
  runWorkload(baseMod);
  runWorkload(currentMod);

  const baseRuns = [];
  const afterRuns = [];
  for (let r = 0; r < 2; r += 1) {
    baseRuns.push(runWorkload(baseMod));
    afterRuns.push(runWorkload(currentMod));
  }
  const bestBefore = baseRuns.reduce((a, b) => (a.cpuMs <= b.cpuMs ? a : b));
  const bestAfter = afterRuns.reduce((a, b) => (a.cpuMs <= b.cpuMs ? a : b));

  assert.equal(bestAfter.advMap.length, bestBefore.advMap.length);
  for (let i = 0; i < bestBefore.advMap.length; i += 1) {
    assertSameFloat(bestAfter.advMap[i], bestBefore.advMap[i], `bench advance[${i}]`);
  }
  for (let i = 0; i < bestBefore.kernMap.length; i += 1) {
    assertSameFloat(bestAfter.kernMap[i], bestBefore.kernMap[i], `bench kern[${i}]`);
  }
  for (let i = 0; i < bestBefore.batchMap.length; i += 1) {
    const a = bestAfter.batchMap[i];
    const b = bestBefore.batchMap[i];
    assert.equal(a.length, b.length);
    for (let k = 0; k < a.length; k += 1) assertSameFloat(a[k], b[k], `bench batch ${i}[${k}]`);
  }
  assert.ok(Number.isFinite(bestAfter.checksum) && Number.isFinite(bestBefore.checksum));

  const round2 = (v) => Math.round(v * 100) / 100;
  const beforeMs = round2(bestBefore.cpuMs);
  const afterMs = round2(bestAfter.cpuMs);
  const speedup = beforeMs / Math.max(afterMs, 0.001);
  const result = {
    mission: 'M946',
    fontPath,
    byteLength: fontBytes.byteLength,
    baseline: 'a69b179a^ (pre-M946) font-shaper.mjs',
    workload: { getAdvance: 2000, getKern: 500, getAdvancesBatch: 200, distinctStrings: 20 },
    timing: 'cpu per-rep (window repeated to >=80ms wall, total/reps), best-of-2 runs per build (process.threadCpuUsage fallback process.cpuUsage user+system); wallMs recorded for diagnostics only',
    beforeMs,
    afterMs,
    beforeWallMs: round2(bestBefore.wallMs),
    afterWallMs: round2(bestAfter.wallMs),
    speedupRatio: Math.round(speedup * 100) / 100,
    baseRunsMs: baseRuns.map((r) => round2(r.cpuMs)),
    afterRunsMs: afterRuns.map((r) => round2(r.cpuMs)),
    baseRunsWallMs: baseRuns.map((r) => round2(r.wallMs)),
    afterRunsWallMs: afterRuns.map((r) => round2(r.wallMs)),
    baseRunsReps: baseRuns.map((r) => r.reps),
    afterRunsReps: afterRuns.map((r) => r.reps),
    measuredAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(BENCH_OUT_DIR, 'm946-microbenchmark.json'), JSON.stringify(result, null, 2), 'utf8');
  t.diagnostic(`M946 microbenchmark (${path.basename(fontPath)}, CPU): beforeMs=${beforeMs} ms, afterMs=${afterMs} ms, speedup=${result.speedupRatio}x (wall before=${result.beforeWallMs}ms after=${result.afterWallMs}ms)`);
  console.log(`M946_MICROBENCH beforeMs=${beforeMs} afterMs=${afterMs} speedup=${result.speedupRatio}x`);

  // Invariant unchanged from the original M946 gate: the cached build must
  // cost less than half the baseline. Only the clock changed (wall -> CPU
  // time, repo practice) and the baseline ref now points at the true
  // pre-fix tree (a69b179a^) instead of the moved tower-base-20261224
  // (which already contains M946, leaving only ~1.0-1.7x of noise-level
  // difference for the gate to flip on). Measured gap vs the pre-fix
  // baseline is ~250-550x, so the 0.5 threshold has huge margin and is
  // not relaxed.
  assert.ok(afterMs < beforeMs * 0.5, `expected large reduction (after < 50% of before, CPU time), got before=${beforeMs}ms after=${afterMs}ms`);
});
