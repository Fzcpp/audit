// M1004 (NORMDUPHASHBUCKET): hash-indexed content buckets for
// `memoizeNormalizeRowForKernel` in `src/air-runtime/render-plan-core.mjs`.
// Verifies hash collisions never cause cross-value reuse, both container
// branches share the hash lookup helper with full 128-word verification,
// capacity eviction still works, and results match the pinned baseline
// commit e240b898fa2b58c4c6ee345f17d6678854a08697.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  STYLE_STRIDE_U32,
  normalizeStyleRowForKernel,
} from '../../src/air-runtime/render-plan-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const BASE_COMMIT = 'e240b898fa2b58c4c6ee345f17d6678854a08697';
const EXPECTED_EXPORT_COUNT = 99;
const CACHE_MAX = 1024;

const tempDirs = [];

function materializeModule(source, tag) {
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, `${tag}: relative imports rewritten`);
  const dir = mkdtempSync(path.join(tmpdir(), `m1004-${tag}-`));
  const file = path.join(dir, 'index.mjs');
  writeFileSync(file, rewritten, 'utf8');
  tempDirs.push(dir);
  return pathToFileURL(file).href;
}

const baselineSource = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
  cwd: WORKTREE_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const baselineModule = await import(materializeModule(baselineSource, 'baseline'));

const prodModule = await import('../../src/air-runtime/render-plan-core.mjs');
const currentSource = readFileSync(path.join(WORKTREE_ROOT, MODULE_REL), 'utf8');
const HASH_FN_NEEDLE = 'function hashStyleWords32(words) {';
assert.ok(currentSource.includes(HASH_FN_NEEDLE), 'hashStyleWords32 module-internal helper exists');
const instrumentedSource = currentSource.replace(
  HASH_FN_NEEDLE,
  `let __forcedHash32 = null;
function __setForcedHash32(h) { __forcedHash32 = h; }
function __getContentCount() { return normalizeRowForKernelContentCount; }
function hashStyleWords32(words) {
  if (__forcedHash32 !== null) return __forcedHash32 >>> 0;`,
) + '\nexport { hashStyleWords32 as __hashStyleWords32, __setForcedHash32 as __setForcedHash32, __getContentCount as __getContentCount, normalizeRowForKernelContentCache as __contentCache };\n';
const instrumented = await import(materializeModule(instrumentedSource, 'instrumented'));

test.after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
  }
});

function f32Bits(v) {
  return new Uint32Array(new Float32Array([v]).buffer)[0] >>> 0;
}

function makeBaseRow(rev = 2) {
  const row = new Uint32Array(STYLE_STRIDE_U32);
  row[0] = rev;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[89] = f32Bits(0.2);
  row[90] = f32Bits(0.3);
  row[91] = f32Bits(0.4);
  row[92] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = f32Bits(400);
  return row;
}

function captureResult(fn) {
  try {
    return { threw: null, value: fn() };
  } catch (err) {
    return {
      threw: {
        code: err && err.code,
        reason: err && err.reason,
        name: err && err.name,
      },
    };
  }
}

function assertFreshContract(actual, input, label) {
  const v = actual.value;
  assert.deepEqual(Object.keys(v), ['row', 'original', 'stripped', 'revDowngraded'], `${label}: field order`);
  assert.equal(v.revDowngraded, false, `${label}: revDowngraded false`);
  assert.equal(v.row.constructor, Uint32Array, `${label}: row constructor`);
  assert.equal(v.row.length, STYLE_STRIDE_U32, `${label}: row length`);
  assert.equal(v.original.constructor, Uint32Array, `${label}: original constructor`);
  assert.equal(v.original.length, STYLE_STRIDE_U32, `${label}: original length`);
  assert.notEqual(v.row, v.original, `${label}: row and original distinct objects`);
  if (input instanceof Uint32Array && input.length === STYLE_STRIDE_U32) {
    assert.notEqual(v.original, input, `${label}: Uint32 original is a fresh view`);
    assert.equal(v.original.buffer, input.buffer, `${label}: Uint32 original shares buffer`);
    assert.equal(v.original.byteOffset, input.byteOffset, `${label}: Uint32 original byteOffset`);
  } else {
    assert.notEqual(v.original, input, `${label}: non-Uint32 original is a fresh copy`);
  }
  for (const w of [115, 116, 118]) {
    assert.equal(v.row[w], 0, `${label}: host word ${w} stripped in row`);
  }
}

function assertSameOutcome(actual, expected, input, label) {
  assert.deepEqual(actual.threw, expected.threw, `${label}: error parity`);
  if (expected.threw) return;
  const a = actual.value;
  const b = expected.value;
  assert.deepEqual(Array.from(a.row), Array.from(b.row), `${label}: row words`);
  assert.deepEqual(Array.from(a.original), Array.from(b.original), `${label}: original words`);
  assert.equal(a.stripped, b.stripped, `${label}: stripped count`);
  assert.equal(a.revDowngraded, b.revDowngraded, `${label}: revDowngraded`);
  assertFreshContract(actual, input, label);
}

test('M1004 export surface unchanged and hashStyleWords32 pure 32-bit value hash', () => {
  const prodExports = Object.keys(prodModule).sort();
  const baseExports = Object.keys(baselineModule).sort();
  assert.deepEqual(prodExports, baseExports, 'export names identical to baseline');
  assert.equal(prodExports.length, EXPECTED_EXPORT_COUNT, 'export count remains 99');
  assert.equal(typeof prodModule.hashStyleWords32, 'undefined', 'hashStyleWords32 not exported publicly');

  const hash = instrumented.__hashStyleWords32;
  const a = makeBaseRow(2);
  const b = a.slice();
  assert.notEqual(a, b);
  assert.equal(hash(a), hash(b), 'equal values hash equal across distinct references');
  assert.equal(hash(a) >>> 0, hash(a), 'hash is uint32');
  for (const idx of [0, 1, 2, 76, 99, 115, 119, 124, 127]) {
    const mutated = a.slice();
    mutated[idx] = (mutated[idx] ^ 0x5bd1e995) >>> 0;
    assert.notEqual(hash(mutated), hash(a), `word ${idx} participates in hash`);
  }
  // Order sensitivity (FNV-1a sequential mixing, not commutative sum).
  const swapped = a.slice();
  swapped[89] = a[90];
  swapped[90] = a[89];
  assert.notEqual(hash(swapped), hash(a), 'word order matters');
});

test('M1004 real FNV-1a collision pair never cross-reuses values on either container branch', () => {
  // Pair found by birthday search over strictly-valid rev2 rows; both collide
  // at 3466560623 while differing in words 124 and 119 (neither is host-owned).
  const rowA = makeBaseRow(2);
  rowA[124] = 202898607;
  rowA[119] = 508590517;
  const rowB = makeBaseRow(2);
  rowB[124] = 2209549487;
  rowB[119] = 3673631157;

  const hash = instrumented.__hashStyleWords32;
  assert.equal(hash(rowA), hash(rowB), 'fixture rows genuinely collide under hashStyleWords32');
  assert.equal(hash(rowA), 3466560623);
  assert.notDeepEqual(Array.from(rowA), Array.from(rowB), 'fixture rows are distinct');

  for (let round = 0; round < 64; round += 1) {
    for (const [which, canonical] of [[0, rowA], [1, rowB]]) {
      const asU32 = canonical.slice();
      asU32[115] = round % 5;
      asU32[116] = (round * 3) % 7;
      const u32Res = captureResult(() => prodModule.normalizeStyleRowForKernel(asU32, 5, 100 + which));
      const u32Exp = captureResult(() => baselineModule.normalizeStyleRowForKernel(asU32.slice(), 5, 100 + which));
      assertSameOutcome(u32Res, u32Exp, asU32, `u32 collision round ${round} which ${which}`);
      assert.equal(u32Res.value.row[119], canonical[119], 'collision peer word 119 preserved');
      assert.equal(u32Res.value.row[124], canonical[124], 'collision peer word 124 preserved');

      const asArray = Array.from(asU32);
      const arrRes = captureResult(() => prodModule.normalizeStyleRowForKernel(asArray, 5, 200 + which));
      const arrExp = captureResult(() => baselineModule.normalizeStyleRowForKernel(Array.from(asU32), 5, 200 + which));
      assertSameOutcome(arrRes, arrExp, asArray, `array collision round ${round} which ${which}`);

      const asI32 = new Int32Array(asU32);
      const i32Res = captureResult(() => prodModule.normalizeStyleRowForKernel(asI32, 5, 300 + which));
      const i32Exp = captureResult(() => baselineModule.normalizeStyleRowForKernel(new Int32Array(asU32), 5, 300 + which));
      assertSameOutcome(i32Res, i32Exp, asI32, `int32 collision round ${round} which ${which}`);
    }
  }
});

test('M1004 forced constant-hash collisions still require exact 128-word equality and validate misses', () => {
  const api = instrumented;
  api.__setForcedHash32(0xdeadbeef);
  try {
    const pool = [];
    const expectedByKey = new Map();
    for (let i = 0; i < 96; i += 1) {
      const r = makeBaseRow(i % 3 === 0 ? 1 : 2);
      r[1] = i % 4 === 0 ? 2 : 9;
      r[76] = f32Bits(16 + (i % 8));
      r[99] = (i * 2654435761) >>> 0;
      r[108 + (i % 7)] = (i + 11) >>> 0;
      r[119] = (i * 17 + 3) >>> 0;
      r[115] = i % 6;
      r[116] = (i * 5) % 7;
      r[118] = (i % 3);
      pool.push(r);
      const key = Array.from(r).join(',');
      const exp = baselineModule.normalizeStyleRowForKernel(r.slice(), 5, 50 + i);
      expectedByKey.set(key, exp);
    }

    const containersFor = (r) => {
      const backing = new Uint32Array(STYLE_STRIDE_U32 + 4);
      backing.fill(0xcccccccc);
      backing.set(r, 2);
      return [
        r.slice(),
        backing.subarray(2, 2 + STYLE_STRIDE_U32),
        Array.from(r),
        new Int32Array(r),
        new Float32Array(r),
      ];
    };

    for (let pass = 0; pass < 5; pass += 1) {
      for (let i = 0; i < pool.length; i += 1) {
        const r = pool[(i * 37 + pass * 13) % pool.length];
        for (const c of containersFor(r)) {
          const res = captureResult(() => api.normalizeStyleRowForKernel(c, 5, 77));
          const exp = captureResult(() => baselineModule.normalizeStyleRowForKernel(c, 5, 77));
          assertSameOutcome(res, exp, c, `forced-hash pool ${i} pass ${pass}`);
          const expectedWords = new Uint32Array(STYLE_STRIDE_U32);
          for (let w = 0; w < STYLE_STRIDE_U32; w += 1) expectedWords[w] = Number(c[w]) >>> 0;
          assert.equal(res.value.row[99], expectedWords[99], 'forced-hash lookup returns own word 99');
        }
      }
    }

    // Uncached invalid rows colliding into the populated hash bucket must still throw.
    for (const badRev of [7, 0xffffffff]) {
      const bad = makeBaseRow(2);
      bad[0] = badRev;
      bad[99] = 12345;
      const res = captureResult(() => api.normalizeStyleRowForKernel(bad, 5, 909));
      const exp = captureResult(() => baselineModule.normalizeStyleRowForKernel(bad.slice(), 5, 909));
      assert.ok(res.threw, 'invalid rev throws despite forced hash collision');
      assertSameOutcome(res, exp, bad, `invalid rev ${badRev}`);
    }
    const badShape = Array.from(makeBaseRow(2));
    badShape[10] = NaN;
    const badShapeRes = captureResult(() => api.normalizeStyleRowForKernel(badShape, 5, 910));
    assert.ok(badShapeRes.threw, 'NaN shape error still thrown under forced hash');
    assert.equal(badShapeRes.threw.reason, 'style-row-shape');

    // Content count cap and clear remain effective inside hash buckets.
    api.__setForcedHash32(1234);
    api.__contentCache.clear();
    for (let i = 0; i < CACHE_MAX + 50; i += 1) {
      const r = makeBaseRow(2);
      r[99] = (i + 900000) >>> 0;
      api.normalizeStyleRowForKernel(r, 5, 5);
      const count = api.__getContentCount();
      assert.ok(count <= CACHE_MAX, `content count ${count} never exceeds ${CACHE_MAX}`);
      if (count === 0) {
        assert.equal(api.__contentCache.size, 0, 'content cache cleared when cap exceeded');
      }
    }
    assert.ok(api.__contentCache.size >= 1, 'buckets repopulate after clear');
  } finally {
    api.__setForcedHash32(null);
  }
});

test('M1004 wide same-(w1,w76) buckets, host-word-only differences and eviction match pinned baseline', () => {
  const shared = makeBaseRow(2);
  shared[1] = 11;
  shared[76] = f32Bits(28);
  const pool = [];
  for (let k = 0; k < 600; k += 1) {
    const r = shared.slice();
    r[108 + (k % 10)] = (Math.imul(k, 31) + 5) >>> 0;
    r[117] = (Math.imul(k, 13) + 1) >>> 0;
    r[119] = (Math.imul(k, 97) + 3) >>> 0;
    r[99] = (k % 50) >>> 0;
    r[115] = k % 4;
    r[116] = (k >> 2) % 3;
    r[118] = (k >> 4) % 2;
    pool.push(r);
  }
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < pool.length; i += 1) {
      const src = pool[(i * 73 + round * 19) % pool.length];
      const input = i % 2 === 0 ? src.slice() : Array.from(src);
      const actual = captureResult(() => prodModule.normalizeStyleRowForKernel(input, 5, 40));
      const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(input, 5, 40));
      assertSameOutcome(actual, expected, input, `wide bucket round ${round} i ${i}`);
    }
  }

  // In-place mutation of a cached identity must fall through to content lookup / miss.
  const live = pool[0].slice();
  const first = prodModule.normalizeStyleRowForKernel(live, 5, 60);
  const firstRowWords = Array.from(first.row);
  live[119] = (live[119] + 1) >>> 0;
  const afterEdit = prodModule.normalizeStyleRowForKernel(live, 5, 60);
  const afterEditExp = baselineModule.normalizeStyleRowForKernel(live.slice(), 5, 60);
  assert.deepEqual(Array.from(afterEdit.row), Array.from(afterEditExp.row), 'in-place mutation not served stale identity row');
  assert.notDeepEqual(Array.from(afterEdit.row), firstRowWords, 'mutated word changed output row');

  // Capacity eviction: >1024 distinct contents clear the cache, revisit still matches baseline.
  for (let i = 0; i < CACHE_MAX + 200; i += 1) {
    const r = shared.slice();
    r[99] = (i * 7919) >>> 0;
    const input = i % 2 === 0 ? r : Array.from(r);
    const actual = captureResult(() => prodModule.normalizeStyleRowForKernel(input, 5, 3));
    const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(input, 5, 3));
    assertSameOutcome(actual, expected, input, `eviction fill ${i}`);
  }
  for (let i = 0; i < 60; i += 1) {
    const r = pool[i].slice();
    const actual = captureResult(() => prodModule.normalizeStyleRowForKernel(r, 5, 3));
    const expected = captureResult(() => baselineModule.normalizeStyleRowForKernel(r, 5, 3));
    assertSameOutcome(actual, expected, r, `eviction revisit ${i}`);
  }

  // Production normalizeStyleRowForKernel import identity sanity.
  assert.equal(typeof normalizeStyleRowForKernel, 'function');
});
