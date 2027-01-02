// M1059 (STYLEROWEQOPT): 8-word unrolled comparison loop for module-private
// `styleRowWordsEqual128` in `src/air-runtime/render-plan-core.mjs`.
// Compares candidate against the pinned baseline commit
// 8b99aaf57266fbe8905eb563303737852ad44378 across 5,000 randomized cases
// covering Array / Uint32Array / Int32Array / Float32Array / Float64Array,
// equal rows, first/last/middle single-word mismatches, different lengths,
// NaN, -0, +0, +/-Infinity, fractional floats, strings, null, undefined,
// booleans, and objects with valueOf, plus public-path parity.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as prodModule from '../../src/air-runtime/render-plan-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/render-plan-core.mjs';
const BASE_COMMIT = '8b99aaf57266fbe8905eb563303737852ad44378';
const EXPECTED_EXPORT_COUNT = 99;
const FN_NEEDLE = 'function styleRowWordsEqual128(words, snapshot) {';
const MIRROR_DIR = path.join(WORKTREE_ROOT, 'out', `style-row-equal128-mirror-${process.pid}`);

function materializeInstrumented(source, tag) {
  assert.ok(source.includes(FN_NEEDLE), `${tag}: styleRowWordsEqual128 declaration found`);
  const exported = source.replace(FN_NEEDLE, `export ${FN_NEEDLE}`);
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = exported.replace(
    /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, exported, `${tag}: relative imports rewritten`);
  mkdirSync(MIRROR_DIR, { recursive: true });
  const file = path.join(MIRROR_DIR, `${tag}.mjs`);
  writeFileSync(file, rewritten, 'utf8');
  return pathToFileURL(file).href;
}

let baselineModule;
let candidateModule;
try {
  const baselineSource = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const currentSource = readFileSync(path.join(WORKTREE_ROOT, MODULE_REL), 'utf8');
  baselineModule = await import(materializeInstrumented(baselineSource, 'mirror-base'));
  candidateModule = await import(materializeInstrumented(currentSource, 'mirror-new'));
} finally {
  // Module namespaces stay live after source evaluation; remove temp files now.
  rmSync(MIRROR_DIR, { recursive: true, force: true });
}

test.after(() => {
  rmSync(MIRROR_DIR, { recursive: true, force: true });
});

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const SPECIAL_WORDS = [
  0, -0, 1, -1, 2, 127, 128, 255, 256, 65535, 65536, 0x7fffffff, 0x80000000, 0xffffffff,
  NaN, Infinity, -Infinity, 0.5, -0.5, 1.25, -3.75, 1e-9, 1e20, Math.PI,
  '1', '0', '4294967295', '', 'abc', null, undefined, true, false,
  { valueOf() { return 7; } },
];

function randomWord(rng, allowSpecial) {
  if (allowSpecial && rng() < 0.25) {
    return SPECIAL_WORDS[Math.floor(rng() * SPECIAL_WORDS.length)];
  }
  const r = rng();
  if (r < 0.5) return Math.floor(rng() * 16);
  if (r < 0.8) return (Math.floor(rng() * 0x100000000) >>> 0);
  return rng() * 2000 - 1000;
}

const CONTAINER_CTORS = [
  Array,
  Uint32Array,
  Int32Array,
  Float32Array,
  Float64Array,
];

function buildContainer(words, Ctor) {
  if (Ctor === Array) return words.slice();
  return new Ctor(words);
}

function randomContainer(length, rng, allowSpecial, Ctor) {
  const arr = new Array(length);
  for (let i = 0; i < length; i += 1) arr[i] = randomWord(rng, allowSpecial);
  return buildContainer(arr, Ctor);
}

function cloneLike(container, Ctor) {
  return buildContainer(Array.from(container), Ctor);
}

test('M1059 export surface unchanged and styleRowWordsEqual128 stays private', () => {
  const prodExports = Object.keys(prodModule).sort();
  const baseExports = Object.keys(baselineModule).filter((k) => k !== 'styleRowWordsEqual128').sort();
  assert.deepEqual(prodExports, baseExports, 'public export names identical to baseline');
  assert.equal(prodExports.length, EXPECTED_EXPORT_COUNT, 'public export count remains 99');
  assert.equal(typeof prodModule.styleRowWordsEqual128, 'undefined', 'styleRowWordsEqual128 not publicly exported');
  assert.equal(typeof prodModule.hashStyleWords32, 'undefined', 'hashStyleWords32 not publicly exported');
  assert.equal(typeof baselineModule.styleRowWordsEqual128, 'function');
  assert.equal(typeof candidateModule.styleRowWordsEqual128, 'function');
});

test('M1059 directed edge cases match baseline 100% strictly', () => {
  const baseEq = baselineModule.styleRowWordsEqual128;
  const newEq = candidateModule.styleRowWordsEqual128;
  const directed = [
    [new Uint32Array(128), new Uint32Array(128)],
    [new Uint32Array(127), new Uint32Array(127)],
    [new Uint32Array(129), new Uint32Array(129)],
    [new Uint32Array(128), new Uint32Array(129)],
    [new Array(128).fill(1), new Array(128).fill('1')],
    [new Array(128).fill(null), new Array(128).fill(undefined)],
    [new Array(128).fill(0), new Array(128).fill(-0)],
    [new Array(128).fill(NaN), new Array(128).fill(NaN)],
    [new Array(128).fill(Infinity), new Array(128).fill(Infinity)],
    [new Array(128).fill(true), new Array(128).fill(1)],
  ];
  for (const [a, b] of directed) {
    const expected = baseEq(a, b);
    const actual = newEq(a, b);
    assert.equal(typeof actual, 'boolean');
    assert.equal(actual, expected, `directed result mismatch (len ${a.length}/${b.length})`);
  }

  for (const Ctor of CONTAINER_CTORS) {
    const base = buildContainer(Array.from({ length: 128 }, (_, i) => (i * 37) >>> 0), Ctor);
    for (let pos = 0; pos < 128; pos += 1) {
      const other = cloneLike(base, Ctor);
      other[pos] = (Number(other[pos]) + 1) >>> 0;
      assert.equal(newEq(base, other), baseEq(base, other), `${Ctor.name} diff at ${pos}`);
      assert.equal(newEq(other, base), baseEq(other, base), `${Ctor.name} reverse diff at ${pos}`);
    }
    for (const special of [NaN, -0, 0, Infinity, -Infinity, '1', null, undefined, true, false]) {
      for (const pos of [0, 1, 7, 8, 63, 64, 120, 127]) {
        const a = cloneLike(base, Ctor);
        const b = cloneLike(base, Ctor);
        a[pos] = special;
        b[pos] = special;
        assert.equal(newEq(a, b), baseEq(a, b), `${Ctor.name} shared special ${String(special)} at ${pos}`);
        const c = cloneLike(base, Ctor);
        c[pos] = typeof special === 'number' ? 123 : 0;
        assert.equal(newEq(a, c), baseEq(a, c), `${Ctor.name} mixed special ${String(special)} at ${pos}`);
      }
    }
  }
});

test('M1059 5000 randomized container/value parity cases match baseline', () => {
  const baseEq = baselineModule.styleRowWordsEqual128;
  const newEq = candidateModule.styleRowWordsEqual128;
  const rng = makeRng(0x51e128);
  let equalTrueCount = 0;
  let falseCount = 0;

  for (let iter = 0; iter < 5000; iter += 1) {
    const CtorA = CONTAINER_CTORS[iter % CONTAINER_CTORS.length];
    const CtorB = CONTAINER_CTORS[Math.floor(rng() * CONTAINER_CTORS.length)];
    const allowSpecial = iter % 3 !== 0;
    const lenChoice = rng();
    const lenA = lenChoice < 0.85 ? 128 : lenChoice < 0.925 ? 127 : 129;
    const a = randomContainer(lenA, rng, allowSpecial, CtorA);
    let b;
    const mode = iter % 7;
    if (mode === 0 || mode === 1) {
      b = cloneLike(a, CtorB);
      if (mode === 1 && b.length > 0) {
        const pos = iter % 2 === 0 ? 0 : b.length - 1;
        b[pos] = specialMutationValue(rng(), b[pos]);
      }
    } else if (mode === 2) {
      b = cloneLike(a, CtorB);
      const pos = Math.floor(rng() * Math.min(a.length, b.length));
      b[pos] = specialMutationValue(rng(), b[pos]);
    } else if (mode === 3) {
      const otherLen = lenA === 128 ? (rng() < 0.5 ? 127 : 129) : 128;
      b = randomContainer(otherLen, rng, allowSpecial, CtorB);
    } else {
      b = randomContainer(lenA, rng, allowSpecial, CtorB);
      if (mode === 4) {
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i += 1) {
          if (rng() < 0.8) b[i] = a[i];
        }
      }
    }

    const expected = baseEq(a, b);
    const actual = newEq(a, b);
    assert.equal(typeof actual, 'boolean', `iter ${iter}: returns boolean`);
    assert.equal(actual, expected, `iter ${iter}: candidate !== baseline (${CtorA.name}/${CtorB.name}, mode ${mode})`);
    if (actual === true) equalTrueCount += 1;
    else falseCount += 1;
  }

  assert.ok(equalTrueCount > 200, `exercised true results (${equalTrueCount})`);
  assert.ok(falseCount > 2000, `exercised false results (${falseCount})`);
});

function specialMutationValue(r, current) {
  if (r < 0.3) return SPECIAL_WORDS[Math.floor((r / 0.3) * SPECIAL_WORDS.length)];
  if (r < 0.5) return current;
  if (r < 0.7) return NaN;
  return (Number(current) + 1) >>> 0;
}

function makeBaseRow(rev = 2) {
  const row = new Uint32Array(128);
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
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = 0x41800000;
  row[77] = 2;
  row[78] = 0x4199999a;
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = 0x3f800000;
  row[89] = 0x3e4ccccd;
  row[90] = 0x3e99999a;
  row[91] = 0x3f4ccccd;
  row[92] = 0x3f800000;
  row[100] = 0x3f800000;
  row[106] = 0x43c80000;
  return row;
}

test('M1059 public normalizeStyleRowForKernel cache path parity with baseline', () => {
  const prodFn = prodModule.normalizeStyleRowForKernel;
  const baseFn = baselineModule.normalizeStyleRowForKernel;

  const assertOutcome = (row, label) => {
    const b = baseFn(row, 5, 1);
    const c = prodFn(row, 5, 1);
    assert.deepEqual(Array.from(c.row), Array.from(b.row), `${label}: row words`);
    assert.deepEqual(Array.from(c.original), Array.from(b.original), `${label}: original words`);
    assert.equal(c.stripped, b.stripped, `${label}: stripped`);
    assert.equal(c.revDowngraded, b.revDowngraded, `${label}: revDowngraded`);
  };

  for (let i = 0; i < 300; i += 1) {
    const row = makeBaseRow(2);
    row[115] = i % 5;
    row[116] = (i * 3) % 7;
    assertOutcome(row, `fresh-${i}`);
    assertOutcome(row, `identity-hit-${i}`);
    if (i % 3 === 0) {
      const twin = row.slice();
      assertOutcome(twin, `content-hit-${i}`);
    }
    if (i % 7 === 0) {
      const bad = new Uint32Array(128);
      bad[0] = 3;
      bad[127] = 3;
      bad[115] = i;
      let bThrew = null;
      let cThrew = null;
      try { baseFn(bad, 5, i); } catch (e) { bThrew = e; }
      try { prodFn(bad, 5, i); } catch (e) { cThrew = e; }
      assert.equal(cThrew && cThrew.code, bThrew && bThrew.code, `error code parity at ${i}`);
      assert.equal(cThrew && cThrew.reason, bThrew && bThrew.reason, `error reason parity at ${i}`);
    }
  }
});
