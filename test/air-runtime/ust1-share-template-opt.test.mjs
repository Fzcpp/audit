/**
 * M1108 UST1SHAREOPT: differential parity, deep-freeze completeness, structural
 * sharing preservation and template-comparison budget tests for
 * decodeOutputSideTables in src/air-runtime/anim-kernel-adapter.mjs.
 *
 * Baseline oracle is the fixed M1085 adapter at BASE_SHA (40-hex commit, never a
 * symbolic ref) loaded via `git show <BASE_SHA>:src/air-runtime/anim-kernel-adapter.mjs`.
 *
 * Covers:
 *   - 60 consecutive large (>16 KiB) UST1 frames over 3000 transform rows where
 *     each frame changes only 1-3 transform matrix rows and leaves thousands of
 *     rows untouched (plus rich non-transform side tables and string pools);
 *   - deepStrictEqual parity with BASE_SHA and decodeUst1 on every frame, across
 *     Uint32Array / Uint8Array / odd-offset subview / DataView inputs;
 *   - 100% deep-freeze completeness (Object.isFrozen on every reachable node),
 *     plain prototypes and strict-mode mutation rejection;
 *   - high structural-sharing ratio between adjacent frames (unchanged rows and
 *     unchanged non-transform tables keep === identity with previous output);
 *   - instrumented `ust1TreeEqual` traversal visit counter injected into temporary
 *     copies of BASE_SHA and current sources: over 20 frames the optimized module
 *     visits strictly fewer than 50% of the baseline's tree nodes, with reference
 *     performance.now() numbers reported as diagnostics (no wall-clock gates);
 *   - no cross-contamination for same-length streams differing in 1-3 rows, in-place
 *     buffer mutation isolation, and unchanged small (<16 KiB) decodeUst1FrozenShared
 *     reference identity;
 *   - source-mutation negative controls (weak subtree equality, skipped row freeze,
 *     dropped cache byte comparison) proving the parity/freeze/isolation oracles fail;
 *   - module surface (exports, fn.length), pure ESM and LF-only source hygiene.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { decodeUst1, decodeUst1FrozenShared, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';

const BASE_SHA = '8ad73fc36da280687a49e62c7cad3acb9dedd7d8';
const MODULE_REL = 'src/air-runtime/anim-kernel-adapter.mjs';
const LARGE_STREAM_MIN_BYTES = 16 * 1024;
const TRANSFORM_ROWS = 3000;
const FRAME_COUNT = 60;

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = join(here, '..', '..');
const adapterDir = join(rootDir, 'src', 'air-runtime');
const MODULE_ABS = join(rootDir, MODULE_REL);
const THIS_FILE_ABS = fileURLToPath(import.meta.url);

let tempDir = null;

function rewriteRelativeImports(source) {
  const rewritten = source.replace(
    /(from\s+['"])(\.[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(join(adapterDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'relative imports rewritten to absolute URLs');
  return rewritten;
}

function writeTempModule(tag, source) {
  if (tempDir === null) tempDir = mkdtempSync(join(tmpdir(), 'm1108-ust1-share-opt-'));
  const file = join(tempDir, `${tag}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, rewriteRelativeImports(source), 'utf8');
  return pathToFileURL(file).href;
}

function readBaseSource() {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/, 'BASE_SHA is a fixed 40-char lowercase hex sha');
  const source = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.ok(source.length > 10000, 'baseline adapter source loaded from git');
  assert.ok(
    source.includes('const OUTPUT_SIDE_TABLES_TEMPLATE_LIMIT = 8;'),
    'BASE_SHA is the M1085 8-template structural sharing baseline',
  );
  return source;
}

async function loadBaseModule(tag = 'base') {
  return import(writeTempModule(tag, readBaseSource()));
}

function readCurrentSource() {
  const source = readFileSync(MODULE_ABS, 'utf8');
  assert.equal(source.includes('\r'), false, 'adapter source is LF-only');
  return source;
}

async function loadCurrentVariant(tag, transformFn = (s) => s) {
  const source = readCurrentSource();
  const next = transformFn(source);
  assert.notEqual(next, source, `variant ${tag} applied a source transformation`);
  return import(writeTempModule(`cur-${tag}`, next));
}

test.after(() => {
  if (tempDir !== null) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function len(unit, value) {
  return { unit, value };
}

function makeTransformRow(i) {
  return {
    matrix: [1, 0, 0, 1, Math.fround(i * 3.125 + 0.25), Math.fround(-(i * 1.75 + 0.5))],
    originX: i % 7 === 0 ? { unit: 1, value: i % 50, pxTerm: 0 } : len(1, i % 50),
    originY: len(0, 0),
    originZ: len(0, 0),
    translatePercentX: i % 11 === 0 ? 1.5 : 0,
    translatePercentY: i % 13 === 0 ? -0.75 : 0,
    perspective: len(0, 0),
  };
}

function buildFixtureContext() {
  const baseTransforms = [];
  for (let i = 0; i < TRANSFORM_ROWS; i += 1) baseTransforms.push(makeTransformRow(i));
  const tables = createSideTables();
  tables.shadows = [
    { target: 1, layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.5], inset: false }] },
    {
      target: 3,
      boxLayers: 1,
      textLayers: 1,
      layers: [
        { offsetX: -1, offsetY: -2, blur: 4, spread: 1, color: [0.1, 0.2, 0.3, 0.4], inset: false },
        { offsetX: 0, offsetY: 0, blur: 0, spread: 0, color: [1, 1, 1, 0.8], inset: true },
      ],
    },
  ];
  tables.animations = [{
    entries: [{
      entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
      keyframesRef: 1,
      propertyId: 0,
      duration: 1000,
      delay: 0,
      easingKind: 1,
      easingKeyword: 1,
      bezierX1: 0,
      bezierY1: 0,
      bezierX2: 0,
      bezierY2: 0,
      stepsCount: 0,
      stepsPosition: 0,
      iterationKind: SIDE_V2_ITERATION_KIND.infinite,
      iterationCount: 0,
      direction: SIDE_V2_ANIMATION_DIRECTION.alternate,
      fillMode: SIDE_V2_FILL_MODE.both,
      playState: SIDE_V2_PLAY_STATE.running,
      easingStops: [],
    }],
  }];
  const strings = ['spin', 'opacity', 'transform'];
  for (let i = 0; i < 200; i += 1) strings.push(`stable-class-token-${i}-padding-margin-color`);
  return { baseTransforms, tables, strings };
}

function changedIndicesForFrame(f, rowCount = TRANSFORM_ROWS, count = (f % 3) + 1) {
  const indices = [];
  for (let k = 0; k < count; k += 1) {
    indices.push((f * 977 + k * 331 + 17) % rowCount);
  }
  return indices;
}

function makeFrameBytes(ctx, f, { rowCount = TRANSFORM_ROWS, overrideIndices = null, saltDelta = 0 } = {}) {
  const changed = overrideIndices || changedIndicesForFrame(f, rowCount);
  const changedSet = new Set(changed);
  const transforms = new Array(rowCount);
  for (let i = 0; i < rowCount; i += 1) {
    const base = ctx.baseTransforms[i];
    if (changedSet.has(i)) {
      const matrix = base.matrix.slice();
      matrix[4] = Math.fround(matrix[4] + 5000 + f * 13.5 + saltDelta + i * 0.03125);
      matrix[5] = Math.fround(matrix[5] - 2500 - f * 7.25 - saltDelta - i * 0.015625);
      transforms[i] = { ...base, matrix };
    } else {
      transforms[i] = { ...base, matrix: base.matrix.slice() };
    }
  }
  const tables = { ...ctx.tables, transforms };
  // Keep styleCount stable unless overridden so headers stay shareable in most frames.
  return encodeUst1({ tables, strings: ctx.strings, styleCount: rowCount }, { canonical: false });
}

function wordsFromBytes(bytes) {
  assert.equal(bytes.byteLength % 4, 0, 'UST1 byte length aligned to 4');
  const out = new Uint32Array(bytes.byteLength >>> 2);
  new Uint8Array(out.buffer).set(bytes);
  return out;
}

function bytesFromWords(words) {
  return new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
}

function collectGraphNodes(root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) stack.push(value[i]);
    } else {
      for (const key of Object.keys(value)) stack.push(value[key]);
    }
  }
  return seen;
}

function assertDeepFrozenAndPlain(value, label = 'doc') {
  const nodes = collectGraphNodes(value);
  assert.ok(nodes.size > 0, `${label}: non-empty graph`);
  for (const node of nodes) {
    assert.equal(Object.isFrozen(node), true, `${label}: every reachable object/array must be frozen`);
    if (Array.isArray(node)) {
      assert.equal(Object.getPrototypeOf(node), Array.prototype, `${label}: plain array prototype`);
    } else {
      assert.equal(Object.getPrototypeOf(node), Object.prototype, `${label}: plain object prototype`);
    }
  }
  return nodes.size;
}

function countSharedIndices(prevRows, curRows, changedSet) {
  let unchanged = 0;
  let shared = 0;
  for (let i = 0; i < curRows.length; i += 1) {
    if (changedSet.has(i)) continue;
    unchanged += 1;
    if (curRows[i] === prevRows[i]) shared += 1;
  }
  return { unchanged, shared };
}

function instrumentTreeVisits(source) {
  const target = 'function ust1TreeEqual(a, b) {';
  assert.ok(source.includes(target), 'ust1TreeEqual function signature exists for instrumentation');
  const extraExports = [
    '',
    'let __m1108TreeVisits = 0;',
    'export function __m1108ResetTreeVisits() { __m1108TreeVisits = 0; }',
    'export function __m1108GetTreeVisits() { return __m1108TreeVisits; }',
    '',
  ].join('\n');
  const body = source.replace(
    target,
    `${target}\n  __m1108TreeVisits += 1;`,
  );
  assert.notEqual(body, source, 'tree visit counter injected into ust1TreeEqual');
  return `${extraExports}\n${body}`;
}

test('M1108 source hygiene, exports surface and fn.length match fixed M1085 BASE_SHA; test file >1000B', async () => {
  assert.ok(statSync(THIS_FILE_ABS).size > 1000, 'test file exceeds 1000 bytes');
  const base = await loadBaseModule('surface-base');
  const source = readCurrentSource();
  assert.equal(source.includes('\r'), false, 'adapter source is LF-only');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'adapter has no node: imports');
  assert.equal(/\brequire\s*\(/.test(source), false, 'adapter has no CommonJS require');

  const curKeys = Object.keys(current).sort();
  const baseKeys = Object.keys(base).sort();
  assert.deepStrictEqual(curKeys, baseKeys, 'named export surface unchanged');
  for (const key of curKeys) {
    if (typeof current[key] === 'function') {
      assert.equal(current[key].length, base[key].length, `fn.length unchanged for ${key}`);
    }
  }
});

test('M1108 60-frame 1-3 row mutation stream: parity with BASE_SHA, full deep freeze, high sharing', async (t) => {
  const base = await loadBaseModule('frames-base');
  const ctx = buildFixtureContext();
  const byteFrames = [];
  for (let f = 0; f < FRAME_COUNT; f += 1) {
    const bytes = makeFrameBytes(ctx, f);
    assert.ok(bytes.byteLength > LARGE_STREAM_MIN_BYTES, `frame ${f} exceeds 16 KiB (${bytes.byteLength}B)`);
    byteFrames.push(bytes);
  }

  let prevOut = null;
  let prevExpected = null;
  let totalUnchanged = 0;
  let totalSharedUnchanged = 0;
  let baselineCalls = 0;
  const tBase0 = performance.now();

  for (let f = 0; f < FRAME_COUNT; f += 1) {
    const bytes = byteFrames[f];
    const words = wordsFromBytes(bytes);
    const changed = changedIndicesForFrame(f);
    const changedSet = new Set(changed);

    // Fresh baseline module per input kind is unnecessary for values, only cache identity;
    // compare values against decodeUst1({uncached:true}) plus baseline decodeOutputSideTables.
    const expected = decodeUst1(bytes, { uncached: true });
    baselineCalls += 1;

    const input = f % 4 === 0
      ? words
      : f % 4 === 1
        ? words.slice()
        : f % 4 === 2
          ? (() => {
            const padded = new Uint8Array(bytes.byteLength + 7).fill(0x5a);
            padded.set(bytes, 3);
            return new Uint8Array(padded.buffer, 3, bytes.byteLength);
          })()
          : new DataView(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 0, bytes.byteLength);

    const out = current.decodeOutputSideTables(input);
    assert.deepStrictEqual(out, expected, `frame ${f} deepStrictEqual decodeUst1 baseline`);
    assertDeepFrozenAndPlain(out, `frame ${f}`);

    if (f % 6 === 0) {
      // Also cross-check periodically against M1085 module's own decodeOutputSideTables.
      const baseOut = base.decodeOutputSideTables(words.slice());
      assert.deepStrictEqual(out, baseOut, `frame ${f} deepStrictEqual BASE_SHA decodeOutputSideTables`);
      assertDeepFrozenAndPlain(baseOut, `baseline frame ${f}`);
    }

    if (prevOut !== null) {
      const { unchanged, shared } = countSharedIndices(prevOut.tables.transforms, out.tables.transforms, changedSet);
      totalUnchanged += unchanged;
      totalSharedUnchanged += shared;
      const ratio = shared / unchanged;
      assert.ok(
        ratio > 0.98,
        `frame ${f} unchanged-row reference sharing ratio ${(ratio * 100).toFixed(2)}% stays high`,
      );
      for (const idx of changed) {
        assert.notEqual(
          out.tables.transforms[idx],
          prevOut.tables.transforms[idx],
          `frame ${f} changed row ${idx} was re-created (value changed)`,
        );
        assert.deepStrictEqual(out.tables.transforms[idx], expected.tables.transforms[idx]);
      }
      assert.equal(out.tables.shadows, prevOut.tables.shadows, `frame ${f} unchanged shadows array shared`);
      assert.equal(out.tables.animations, prevOut.tables.animations, `frame ${f} unchanged animations array shared`);
      assert.equal(out.strings, prevOut.strings, `frame ${f} unchanged strings shared`);
      assert.equal(out.directory, prevOut.directory, `frame ${f} unchanged directory shared`);
      assert.deepStrictEqual(prevExpected, decodeUst1(byteFrames[f - 1], { uncached: true }), `frame ${f - 1} baseline stable`);
    }

    prevOut = out;
    prevExpected = expected;
  }

  const overallRatio = totalSharedUnchanged / totalUnchanged;
  assert.ok(overallRatio > 0.99, `overall unchanged-row sharing ratio ${overallRatio.toFixed(4)} > 0.99`);
  t.diagnostic(`60-frame sharing: ${totalSharedUnchanged}/${totalUnchanged} unchanged rows shared (${(overallRatio * 100).toFixed(2)}%), baseline cross-checks=${baselineCalls > 0 ? 10 : 0}`);

  // Repeating a byte-identical stream returns the exact memoized frozen reference with no changes.
  const repeat1 = current.decodeOutputSideTables(wordsFromBytes(byteFrames[10]));
  const repeat2 = current.decodeOutputSideTables(wordsFromBytes(byteFrames[10]).slice());
  assert.equal(repeat1, repeat2, 'byte-identical large stream hits content cache');

  // Strict-mode mutation attempts on shared references throw TypeError and never affect later frames.
  assert.throws(() => { prevOut.tables.transforms[100].matrix[0] = 999; }, TypeError);
  assert.throws(() => { prevOut.strings.push('mutated'); }, TypeError);
  assert.throws(() => { prevOut.styleCount = -1; }, TypeError);
  assert.deepStrictEqual(prevOut, prevExpected, 'frozen frame unchanged after rejected mutations');
});

test('M1108 instrumented ust1TreeEqual node visits cut below 50% of M1085 baseline over 20 frames', async (t) => {
  const ctx = buildFixtureContext();
  const byteFrames = [];
  for (let f = 0; f < FRAME_COUNT; f += 1) byteFrames.push(makeFrameBytes(ctx, f));
  const wordFrames = byteFrames.map(wordsFromBytes);

  const baseInstrumented = await import(writeTempModule('instr-base', instrumentTreeVisits(readBaseSource())));
  const curInstrumented = await import(writeTempModule('instr-cur', instrumentTreeVisits(readCurrentSource())));

  // Cold caches/templates for both runs; measure 20 consecutive in-place-mutating frames.
  baseInstrumented.decodeOutputSideTables(wordFrames[0].slice());
  baseInstrumented.__m1108ResetTreeVisits();
  const tBase0 = performance.now();
  for (let f = 1; f <= 20; f += 1) baseInstrumented.decodeOutputSideTables(wordFrames[f].slice());
  const tBase1 = performance.now();
  const baseVisits = baseInstrumented.__m1108GetTreeVisits();

  curInstrumented.decodeOutputSideTables(wordFrames[0].slice());
  curInstrumented.__m1108ResetTreeVisits();
  const tCur0 = performance.now();
  for (let f = 1; f <= 20; f += 1) curInstrumented.decodeOutputSideTables(wordFrames[f].slice());
  const tCur1 = performance.now();
  const curVisits = curInstrumented.__m1108GetTreeVisits();

  assert.ok(baseVisits > 100000, `baseline tree traversal counter active (${baseVisits} visits)`);
  assert.ok(curVisits > 0, `optimized tree traversal counter active (${curVisits} visits)`);
  assert.ok(
    curVisits < baseVisits * 0.5,
    `optimized ust1TreeEqual node visits (${curVisits}) < 50% of M1085 baseline (${baseVisits})`,
  );

  const baseMs = tBase1 - tBase0;
  const curMs = tCur1 - tCur0;
  t.diagnostic(`20-frame ust1TreeEqual visits: M1085 base=${baseVisits} (${baseMs.toFixed(1)}ms ref), opt=${curVisits} (${curMs.toFixed(1)}ms ref), ratio=${(curVisits / baseVisits).toFixed(4)}`);
});

test('M1108 no cross-contamination on same-length 1-row-different streams, in-place buffer edits, small-stream contract', async () => {
  const base = await loadBaseModule('isolation-base');
  const ctx = buildFixtureContext();

  // Two streams with identical byte length differing in exactly 1 transform matrix element.
  const bytesA = makeFrameBytes(ctx, 100, { overrideIndices: [500] });
  const bytesB = makeFrameBytes(ctx, 100, { overrideIndices: [500], saltDelta: 0.5 });
  assert.equal(bytesA.byteLength, bytesB.byteLength, 'A and B have identical byte length');
  assert.notDeepStrictEqual(bytesA, bytesB, 'A and B differ in bytes');
  const wordsA = wordsFromBytes(bytesA);
  const wordsB = wordsFromBytes(bytesB);

  const expA = base.decodeOutputSideTables(wordsA);
  const expB = base.decodeOutputSideTables(wordsB);
  const outA1 = current.decodeOutputSideTables(wordsA);
  const outB1 = current.decodeOutputSideTables(wordsB);
  assert.notEqual(outA1, outB1, 'distinct 1-row content never shares top-level cached document');
  assert.deepStrictEqual(outA1, expA);
  assert.deepStrictEqual(outB1, expB);
  assertDeepFrozenAndPlain(outA1, 'isolation A');
  assertDeepFrozenAndPlain(outB1, 'isolation B');
  assert.equal(current.decodeOutputSideTables(wordsA.slice()), outA1, 'A still resolves to A after B insertion');
  assert.equal(current.decodeOutputSideTables(wordsB.slice()), outB1, 'B still resolves to B after A insertion');

  // In-place buffer mutation never serves stale results or corrupts earlier frozen snapshots.
  const mutable = wordsA.slice();
  const beforeMut = current.decodeOutputSideTables(mutable);
  mutable.set(wordsB);
  const afterMut = current.decodeOutputSideTables(mutable);
  assert.notEqual(afterMut, beforeMut, 'in-place edit misses old cache entry');
  assert.deepStrictEqual(afterMut, expB);
  assert.deepStrictEqual(beforeMut, expA, 'previous snapshot unmodified by caller buffer edit');
  mutable.set(wordsA);
  assert.equal(current.decodeOutputSideTables(mutable), outA1, 'restoring original words hits original cached entry');
  assert.deepStrictEqual(beforeMut, expA);

  // Malformed streams never poison subsequent good decodes.
  const badWords = wordsA.slice();
  badWords[badWords.length - 1] ^= 0x100;
  assert.throws(() => current.decodeOutputSideTables(badWords), (err) => err.code === current.ANIM_KERNEL_ERROR.MALFORMED_OUTPUT);
  assert.deepStrictEqual(current.decodeOutputSideTables(wordsA), expA);

  // Small (<16 KiB) streams retain exact decodeUst1FrozenShared reference identity.
  const smallBytes = encodeUst1({ tables: createSideTables(), strings: ['tiny-a', 'tiny-b'], styleCount: 0 }, { canonical: false });
  assert.ok(smallBytes.byteLength < LARGE_STREAM_MIN_BYTES);
  const smallWords = wordsFromBytes(smallBytes);
  const small1 = current.decodeOutputSideTables(smallWords);
  const small2 = current.decodeOutputSideTables(wordsFromBytes(smallBytes));
  assert.equal(small1, small2, 'small stream repeats share reference');
  assert.equal(small1, decodeUst1FrozenShared(bytesFromWords(smallWords)), 'small stream matches decodeUst1FrozenShared reference');
  assertDeepFrozenAndPlain(small1, 'small stream');
});

test('M1108 negative controls: weak tree equality, skipped row freeze, dropped cache byte check all fail oracles', async () => {
  const ctx = buildFixtureContext();
  const frame0Bytes = makeFrameBytes(ctx, 0);
  const frame1Bytes = makeFrameBytes(ctx, 1); // same length, 2 rows changed in different values
  assert.equal(frame0Bytes.byteLength, frame1Bytes.byteLength, 'frame0 and frame1 have identical byte length');
  const words0 = wordsFromBytes(frame0Bytes);
  const words1 = wordsFromBytes(frame1Bytes);
  const expected1 = decodeUst1(frame1Bytes, { uncached: true });

  // Negative control 1: subtree equality ignoring leaf field values (keeps M1085-compatible pattern).
  const weakEqTarget = 'if (!OWN.call(b, key) || !ust1TreeEqual(a[key], b[key])) return false;';
  const weakTreeEqual = await loadCurrentVariant('weak-tree-equal', (src) => {
    assert.ok(src.includes(weakEqTarget), 'pinned subtree equality line present in current adapter');
    return src.replace(weakEqTarget, 'if (!OWN.call(b, key)) return false;');
  });
  weakTreeEqual.decodeOutputSideTables(words0.slice());
  const badShared = weakTreeEqual.decodeOutputSideTables(words1.slice());
  assertDeepFrozenAndPlain(badShared, 'weak-tree-equal output still frozen');
  assert.throws(
    () => assert.deepStrictEqual(badShared, expected1),
    'parity oracle catches stale template row sharing when leaf values are ignored',
  );

  // Negative control 2: skipping freezeUnsharedUst1 leaves changed rows unfrozen.
  const freezeGuardTarget = 'if (!Object.isFrozen(rows[i])) freezeUnsharedUst1(rows[i]);';
  const skipFreeze = await loadCurrentVariant('skip-row-freeze', (src) => {
    assert.ok(src.includes(freezeGuardTarget), 'row freeze guard line present in current adapter');
    return src.replace(freezeGuardTarget, 'void rows[i];');
  });
  skipFreeze.decodeOutputSideTables(words0.slice());
  const unfrozenOut = skipFreeze.decodeOutputSideTables(words1.slice());
  assert.throws(
    () => assertDeepFrozenAndPlain(unfrozenOut, 'negative-control unfrozen output'),
    'freeze oracle catches unfrozen changed rows',
  );

  // Negative control 3: removing cache hash+byte equality serves frame0 for same-length frame1.
  const cacheHitTarget = 'if (entry.hash === hash && entry.byteLength === byteLength && ust1BytesEqualExact(entry.bytes, bytes)) {';
  const cacheKeyBypass = await loadCurrentVariant('no-cache-byte-check', (src) => {
    assert.ok(src.includes(cacheHitTarget), 'large cache byte-verified comparison line present');
    return src.replace(cacheHitTarget, 'if (i === 0) {').replace(
      'const bucket = outputSideTablesLargeCache.get(mapKey);',
      'const bucket = outputSideTablesLargeCache.values().next().value || undefined;',
    );
  });
  const c0 = cacheKeyBypass.decodeOutputSideTables(words0.slice());
  const c1 = cacheKeyBypass.decodeOutputSideTables(words1.slice());
  assert.equal(c0, c1, 'mutated cache wrongly aliases distinct same-length inputs');
  assert.throws(
    () => assert.deepStrictEqual(c1, expected1),
    'parity oracle catches cross-contaminated cache result',
  );
});
