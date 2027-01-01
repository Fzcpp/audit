/**
 * M579 SHAPEROPT: hot-path regression test for the fs_* JS marshaling in
 * font-shaper.mjs. Asserts that the optimized batch/checkShaping paths
 * (code-point scratch reuse, cached export refs, buffer-keyed DataView /
 * Float32Array views refreshed after memory.grow, bounded cache-key memo)
 * produce bit-identical advances, glyph ids (through checkShaping) and kern
 * values to a pristine direct wasm oracle for ASCII, CJK, surrogate pairs and
 * repeated calls, and that repeated shaping of the same string is stable.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createFontShaper,
  AirFontShaper,
  FONT_SHAPER_ERROR,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_PRESENT = fs.existsSync(WASM_URL);
const WASM_BYTES = WASM_PRESENT ? new Uint8Array(fs.readFileSync(WASM_URL)) : null;

const STRINGS = [
  'Hello AV ToWaRd',
  '中文测试中文字符',
  '😀A中V😀',
  'AVAVAV',
  'A中😀VAV中文😀',
];

function codePointsOf(str) {
  const out = [];
  for (const ch of str) out.push(ch.codePointAt(0));
  return out;
}

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function assertSameFloat(actual, expected, label) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${String(actual)}`);
  assert.equal(actual, expected, `${label}: bit-identical float expected`);
}

test('M579: optimized getAdvances / checkShaping / getKern match pristine direct wasm oracle bit-for-bit', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const sizePx = 20;

  // Optimized shaper instance.
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M579', fontSizePx: sizePx });

  // Pristine oracle: one wasm instance, direct fs_* calls only, never through
  // any JS cache or scratch path.
  const oracle = freshExports();
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, sizePx), 0, 'oracle parses fixture face');
  const oracleAdvance = (cp) => oracle.fs_advance_of(cp >>> 0);
  const oracleKern = (a, b) => oracle.fs_kern_of(a >>> 0, b >>> 0);
  const oracleCheck = (cps) => {
    const ptr = oracle.fs_input_ensure_capacity((cps.length * 4) >>> 0) >>> 0;
    const dv = new DataView(oracle.memory.buffer, ptr, cps.length * 4);
    for (let i = 0; i < cps.length; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
    return oracle.fs_check_shaping(cps.length >>> 0);
  };

  for (let round = 0; round < 4; round += 1) {
    for (const str of STRINGS) {
      const cps = codePointsOf(str);

      const batch = shaper.getAdvances(face, str);
      assert.equal(batch.length, cps.length, `batch length round ${round} "${str}"`);
      for (let i = 0; i < cps.length; i += 1) {
        assertSameFloat(batch[i], oracleAdvance(cps[i]), `getAdvances round ${round} "${str}"[${i}]`);
      }

      // Glyph ids via per-code-point direct calls agree with batch values.
      for (let i = 0; i < cps.length; i += 1) {
        assertSameFloat(shaper.getAdvance(face, cps[i]), oracleAdvance(cps[i]), `getAdvance round ${round} "${str}"[${i}]`);
      }

      // Kerning pairs match direct wasm.
      for (let i = 0; i + 1 < cps.length; i += 1) {
        assertSameFloat(shaper.getKern(face, cps[i], cps[i + 1]), oracleKern(cps[i], cps[i + 1]), `getKern round ${round} "${str}"[${i}]`);
      }

      // checkShaping code equals direct wasm call on the same code points.
      const shaped = shaper.checkShaping(face, str);
      assert.equal(shaped.code, oracleCheck(cps), `checkShaping code round ${round} "${str}"`);
      assert.equal(shaped.ok, shaped.code === 0);
    }
  }
});

test('M579: repeated identical shaping is stable and cached/fresh paths agree after memory growth', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000, includeKern: true });
  const sizePx = 16;

  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M579-stable', fontSizePx: sizePx });

  // First cold pass populates the caches; then repeated passes must be stable.
  const firstPass = STRINGS.map((s) => Array.from(shaper.getAdvances(face, s)));
  const firstCodes = STRINGS.map((s) => shaper.checkShaping(face, s).code);
  for (let round = 0; round < 25; round += 1) {
    for (let s = 0; s < STRINGS.length; s += 1) {
      const again = Array.from(shaper.getAdvances(face, STRINGS[s]));
      assert.deepEqual(again, firstPass[s], `repeat round ${round} string ${s} stable`);
      assert.equal(shaper.checkShaping(face, STRINGS[s]).code, firstCodes[s], `repeat round ${round} checkShaping stable`);
    }
  }

  // Force memory.grow through the input arena and verify views are refreshed
  // (stale DataView / Float32Array views after growth would throw or read wrong).
  const big = new Uint8Array(1 << 20);
  shaper.exports.fs_input_ensure_capacity(big.byteLength >>> 0);
  for (let i = 0; i < big.byteLength; i += 4096) big[i] = i & 0xff;
  const grown = shaper.getAdvances(face, 'AV中😀');
  assert.equal(grown.length, 4);
  assert.deepEqual(Array.from(shaper.getAdvances(face, 'AV中😀')), Array.from(grown), 'stable after arena growth');
  assert.equal(shaper.checkShaping(face, 'AV中😀').code, firstCodes[2], 'checkShaping stable after arena growth');

  // Uncached fresh code points after growth still match a pristine oracle.
  const oracle = freshExports();
  oracle.fs_input_ensure_capacity(fontBytes.byteLength >>> 0);
  new Uint8Array(oracle.memory.buffer, oracle.fs_input_ptr() >>> 0, fontBytes.byteLength).set(fontBytes);
  assert.equal(oracle.fs_parse_face(0, sizePx), 0);
  for (const cp of [0x41, 0x56, 0x4e2d, 0x1f600, 0x4e00]) {
    assertSameFloat(shaper.getAdvance(face, cp), oracle.fs_advance_of(cp >>> 0), `post-growth getAdvance U+${cp.toString(16)}`);
  }
});

test('M579: hot-path input validation and out-array contract still fail closed', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const fontBytes = buildMinimalTtf();
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(fontBytes, { family: 'M579-contract', fontSizePx: 16 });

  assert.throws(
    () => shaper.getAdvance(face, 'AV'),
    (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT,
  );
  assert.throws(
    () => shaper.getAdvance(face, '😀A'),
    (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT,
  );
  assert.throws(
    () => shaper.getAdvances(face, 'AV', new Float32Array(1)),
    (e) => e.code === FONT_SHAPER_ERROR.INVALID_CODE_POINT,
  );
  const out = new Float32Array(8).fill(-1);
  const ret = shaper.getAdvances(face, 'AV', out);
  assert.equal(ret, out);
  assert.equal(ret.length, 8);
  assert.deepEqual(Array.from(shaper.getAdvances(face, 'AV')), [ret[0], ret[1]]);
});

test('M579: cache-key memo stays bounded and keeps keys identical after churn', (t) => {
  if (!WASM_PRESENT) { t.skip('committed audit_core.wasm not present'); return; }
  const shaper = createFontShaper({ wasmBytes: WASM_BYTES });
  const face = shaper.openFace(buildMinimalTtf(), { family: 'M579-memo', fontSizePx: 16 });
  const rec = face[Object.getOwnPropertySymbols(face).find((s) => s.toString().includes('airFontFaceRecord'))];

  const expectedKey = `16|65`;
  assert.equal(shaper.getAdvance(face, 65), shaper.getAdvance(face, 65));
  // Churn the code-point key memo with >4096 distinct code points; the memo
  // must stay bounded and still produce the exact legacy key format.
  for (let i = 0; i < 5000; i += 1) shaper.getAdvances(face, [0x10000 + i]);
  assert.ok(rec.advanceKeyMemo.map.size <= 4096, `key memo size ${rec.advanceKeyMemo.map.size} must stay <= 4096`);
  shaper.getAdvance(face, 65);
  assert.ok(rec.advanceCache.has(expectedKey), 'legacy cache key format preserved after memo churn');
  assert.ok(rec.advanceCache.size <= 32768, 'advance cache bounded');
});
