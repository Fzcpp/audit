import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/viewport-env/safe-area.mjs';

const BASE_SHA = '28c868ea0a5f71111e519440789175639f5af8f5';
const BASELINE_SOURCE_SHA256 = 'd1ef4a94b6c88e290d09e06d30b5b0bbd003c8ecd76c9883fefe0f50908c1ecc';
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const currentSource = fs.readFileSync(path.join(repoRoot, 'src/viewport-env/safe-area.mjs'), 'utf8');
const baselineSource = execFileSync(
  'git',
  ['show', `${BASE_SHA}:src/viewport-env/safe-area.mjs`],
  { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
);

function extractFunctionSource(source, fnName) {
  const start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `function ${fnName} found`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${fnName}`);
}

function instrumentCounters(source, keys) {
  assert.equal(source.split('Number(').length > 1, true);
  let out = source.replace(/\bNumber\(/g, `globalThis[${JSON.stringify(keys.num)}](`);
  out = out.replace(/\b(value|raw)\.trim\(\)/g, (_m, ident) => `globalThis[${JSON.stringify(keys.trim)}](${ident})`);
  const nonNegNeedle = 'function nonNegative(value, label) {';
  assert.equal(out.split(nonNegNeedle).length, 2);
  out = out.replace(
    nonNegNeedle,
    `${nonNegNeedle}\n  globalThis[${JSON.stringify(keys.nonNeg)}]();`,
  );
  const normNeedle = 'export function normalizeSafeAreaInsetsInput(input, windowHint) {';
  assert.equal(out.split(normNeedle).length, 2);
  out = out.replace(
    normNeedle,
    `${normNeedle}\n  globalThis[${JSON.stringify(keys.norm)}]();`,
  );
  return out;
}

async function loadOracles() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1130-safe-area-oracle-'));
  const suffix = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const groups = {
    base: { num: `__m1130_b_num_${suffix}`, trim: `__m1130_b_trim_${suffix}`, nonNeg: `__m1130_b_nn_${suffix}`, norm: `__m1130_b_nm_${suffix}` },
    curr: { num: `__m1130_c_num_${suffix}`, trim: `__m1130_c_trim_${suffix}`, nonNeg: `__m1130_c_nn_${suffix}`, norm: `__m1130_c_nm_${suffix}` },
    mut: { num: `__m1130_m_num_${suffix}`, trim: `__m1130_m_trim_${suffix}`, nonNeg: `__m1130_m_nn_${suffix}`, norm: `__m1130_m_nm_${suffix}` },
  };
  const allKeys = Object.values(groups).flatMap((g) => Object.values(g));
  for (const k of allKeys) globalThis[k] = 0;

  const activeState = {
    base: { num: 0, trim: 0, nonNeg: 0, norm: 0 },
    curr: { num: 0, trim: 0, nonNeg: 0, norm: 0 },
    mut: { num: 0, trim: 0, nonNeg: 0, norm: 0 },
  };
  for (const [name, g] of Object.entries(groups)) {
    globalThis[g.num] = (v) => { activeState[name].num += 1; return Number(v); };
    globalThis[g.trim] = (v) => { activeState[name].trim += 1; return v.trim(); };
    globalThis[g.nonNeg] = () => { activeState[name].nonNeg += 1; };
    globalThis[g.norm] = () => { activeState[name].norm += 1; };
  }

  const mutantSource = currentSource
    .replace('  const cached = numericStringMemo.get(raw);\n', '  const cached = undefined;\n');
  assert.notEqual(mutantSource, currentSource, 'mutant string-memo bypass actually changes source');

  const writeMod = (name, src) => {
    const p = path.join(tempDir, name);
    fs.writeFileSync(p, src, 'utf8');
    return pathToFileURL(p).href;
  };

  try {
    const [baseMod, currMod, mutMod, baseTfnMod, currTfnMod] = await Promise.all([
      import(writeMod('baseline.mjs', instrumentCounters(baselineSource, groups.base))),
      import(writeMod('current.mjs', instrumentCounters(currentSource, groups.curr))),
      import(writeMod('mutant.mjs', instrumentCounters(mutantSource, groups.mut))),
      import(writeMod('baseline-tfn.mjs', `export ${extractFunctionSource(baselineSource, 'toFiniteNumber')}\n`)),
      import(writeMod('current-tfn.mjs', `export ${extractFunctionSource(currentSource, 'toFiniteNumber')}\n`)),
    ]);

    const counters = {
      read: (which) => ({ ...activeState[which] }),
      reset: (which) => {
        const s = activeState[which];
        s.num = 0; s.trim = 0; s.nonNeg = 0; s.norm = 0;
      },
    };

    return {
      baseMod,
      currMod,
      mutMod,
      baseTfn: baseTfnMod.toFiniteNumber,
      currTfn: currTfnMod.toFiniteNumber,
      counters,
      cleanup: () => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        for (const k of allKeys) delete globalThis[k];
      },
    };
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    for (const k of allKeys) delete globalThis[k];
    throw err;
  }
}

const env = await loadOracles();
test.after(() => env.cleanup());

function defineTest(name, fn) {
  return test(name, async (t) => {
    console.log(`[safe-area-num-opt] ${name}`);
    return fn(t);
  });
}

function outcome(fn) {
  try {
    const value = fn();
    return { ok: true, value, frozen: value !== null && typeof value === 'object' ? Object.isFrozen(value) : null };
  } catch (err) {
    return { ok: false, ctor: err && err.constructor, name: err && err.name, message: err && err.message };
  }
}

function assertOutcomeSame(actual, expected, label) {
  assert.equal(actual.ok, expected.ok, `${label}: ok flag`);
  if (!expected.ok) {
    assert.equal(actual.ctor, expected.ctor, `${label}: error ctor`);
    assert.equal(actual.name, expected.name, `${label}: error name`);
    assert.equal(actual.message, expected.message, `${label}: error message`);
    return;
  }
  const a = actual.value;
  const e = expected.value;
  if (typeof e === 'number') {
    assert.ok(Object.is(a, e), `${label}: Object.is number (${String(a)} vs ${String(e)})`);
    return;
  }
  assert.deepStrictEqual(a, e, `${label}: deepStrictEqual`);
  assert.equal(actual.frozen, expected.frozen, `${label}: frozen flag`);
  if (a && typeof a === 'object' && e && typeof e === 'object') {
    for (const key of Reflect.ownKeys(e)) {
      if (typeof e[key] === 'number') assert.ok(Object.is(a[key], e[key]), `${label}.${String(key)} Object.is`);
    }
  }
}

function makeEdgeValues() {
  return [
    ['num-zero', () => 0],
    ['num-neg-zero', () => -0],
    ['num-pos', () => 47],
    ['num-frac', () => 12.5],
    ['num-neg', () => -3.25],
    ['num-nan', () => NaN],
    ['num-inf', () => Infinity],
    ['num-ninf', () => -Infinity],
    ['str-zero', () => '0'],
    ['str-neg-zero', () => '-0'],
    ['str-padded-neg-zero', () => '  -0  '],
    ['str-num', () => '47'],
    ['str-frac', () => '12.5'],
    ['str-padded', () => ' 12.5 '],
    ['str-tabs', () => '\t\n34\r'],
    ['str-hex', () => '0x10'],
    ['str-exp', () => '1e2'],
    ['str-neg', () => '-12.5'],
    ['str-px', () => '12.5px'],
    ['str-empty', () => ''],
    ['str-blank', () => '   '],
    ['str-infinity', () => 'Infinity'],
    ['str-nan', () => 'NaN'],
    ['str-abc', () => 'abc'],
    ['null', () => null],
    ['undef', () => undefined],
    ['true', () => true],
    ['false', () => false],
    ['bigint', () => 10n],
    ['symbol', () => Symbol('sa')],
    ['valueOf-num', () => ({ valueOf() { return 21; }, toString() { return 'vo21'; } })],
    ['valueOf-neg-zero', () => ({ valueOf() { return -0; } })],
    ['valueOf-throw', () => ({ valueOf() { throw new Error('vo boom'); }, toString() { return 'vot'; } })],
    ['toString-num', () => ({ toString() { return '33'; } })],
    ['plain-obj', () => ({})],
    ['array-num', () => [9]],
  ];
}

defineTest('M1130 oracle integrity: fixed BASE_SHA, source pin, LF pure ESM, exports and arity unchanged', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.notEqual(BASE_SHA, 'HEAD');
  assert.equal(BASE_SHA.length, 40);
  assert.equal(crypto.createHash('sha256').update(baselineSource, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(env.baseMod).sort());
  for (const key of Object.keys(env.baseMod)) {
    if (typeof env.baseMod[key] === 'function') {
      assert.equal(currentMod[key].length, env.baseMod[key].length, `${key}.length`);
    }
  }
  assert.equal(currentSource.includes('\r'), false, 'LF only');
  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:|require\(|\beval\s*\(|new\s+Function\s*\(|TextEncoder|TextDecoder/.test(currentSource), false);
  assert.equal(fs.statSync(fileURLToPath(import.meta.url)).size > 1000, true);
});

defineTest('toFiniteNumber standalone parity: -0 signs, exact throws, Proxy trap logs across labels', () => {
  const values = makeEdgeValues();
  for (const label of ['safeAreaInsets.top', 'lbl', '']) {
    for (const [name, make] of values) {
      const runWithLog = (fn) => {
        const log = [];
        const raw = make();
        const input = raw && (typeof raw === 'object' || typeof raw === 'function')
          ? new Proxy(raw, {
            get(target, key, receiver) { log.push(`get:${String(key)}`); return Reflect.get(target, key, receiver); },
            ownKeys(target) { log.push('ownKeys'); return Reflect.ownKeys(target); },
          })
          : raw;
        const res = outcome(() => fn(input, label));
        return { res, log };
      };
      const expected = runWithLog(env.baseTfn);
      const actual = runWithLog(env.currTfn);
      assertOutcomeSame(actual.res, expected.res, `toFiniteNumber ${name} label=${JSON.stringify(label)}`);
      assert.deepStrictEqual(actual.log, expected.log, `trap log ${name}`);
    }
  }
});

defineTest('normalizeSafeAreaInsetsInput fixed-BASE_SHA parity across numeric, string, invalid, wrapper, wx rect and -0 cases', () => {
  const positions = ['top', 'right', 'bottom', 'left'];
  for (const [name, make] of makeEdgeValues()) {
    for (const pos of positions) {
      for (const wrap of ['bare', 'camel', 'kebab', 'insets', 'safeArea', 'extra-slow']) {
        const build = () => {
          const v = make();
          if (wrap === 'bare') return { top: 1, right: 2, bottom: 3, left: 4, [pos]: v };
          if (wrap === 'camel') return { safeAreaInsetTop: 1, safeAreaInsetRight: 2, safeAreaInsetBottom: 3, safeAreaInsetLeft: 4, [`safeAreaInset${pos[0].toUpperCase()}${pos.slice(1)}`]: v };
          if (wrap === 'kebab') return { 'safe-area-inset-top': 1, 'safe-area-inset-right': 2, 'safe-area-inset-bottom': 3, 'safe-area-inset-left': 4, [`safe-area-inset-${pos}`]: v };
          if (wrap === 'insets') return { insets: { top: 1, right: 2, bottom: 3, left: 4, [pos]: v } };
          if (wrap === 'safeArea') return { safeArea: { top: 1, right: 2, bottom: 3, left: 4, [pos]: v } };
          return { top: 1, right: 2, bottom: 3, left: 4, extra: 'force-slow', [pos]: v };
        };
        const expected = outcome(() => env.baseMod.normalizeSafeAreaInsetsInput(build()));
        const actual = outcome(() => currentMod.normalizeSafeAreaInsetsInput(build()));
        assertOutcomeSame(actual, expected, `normalize ${wrap} ${pos}=${name}`);
      }
    }
  }

  const wxCases = [
    { safeArea: { left: 0, top: 44, right: 390, bottom: 810 }, windowWidth: 390, windowHeight: 844 },
    { __isWxSafeAreaRect: true, left: '0', top: '44.5', right: '380.5', bottom: '834', windowWidth: '390', windowHeight: '844' },
    { __isWxSafeAreaRect: true, left: -0, top: -0, right: 390, bottom: 844, width: 390, height: 844 },
    { __isWxSafeAreaRect: true, left: 'bad', top: 0, right: 390, bottom: 844, width: 390, height: 844 },
    { __isWxSafeAreaRect: true, left: 0, top: 900, right: 390, bottom: 844, width: 390, height: 844 },
    { __isWxSafeAreaRect: true, left: 0, top: 10, right: 390, bottom: 844 },
    { insets: { safeAreaInsetTop: '47', 'safe-area-inset-bottom': '34' }, top: 99 },
    null,
    undefined,
    42,
    'top',
  ];
  for (const input of wxCases) {
    for (const hint of [undefined, { width: 390, height: 844 }, { width: 0, height: 844 }]) {
      assertOutcomeSame(
        outcome(() => currentMod.normalizeSafeAreaInsetsInput(input, hint)),
        outcome(() => env.baseMod.normalizeSafeAreaInsetsInput(input, hint)),
        `wx/input ${JSON.stringify(input)} hint=${JSON.stringify(hint)}`,
      );
    }
  }
});

defineTest('bounded string memo cuts trim()+Number conversions on cache-bypassing slow paths with exact counter teeth', () => {
  const slowStringInput = () => ({
    top: '47.5', right: '0', bottom: '34', left: '12',
    extra: 'bypass-4-number-fast-cache',
  });
  const rounds = 60;

  env.counters.reset('base');
  for (let i = 0; i < rounds; i += 1) {
    const out = env.baseMod.normalizeSafeAreaInsetsInput(slowStringInput());
    assert.deepStrictEqual(out, { top: 47.5, right: 0, bottom: 34, left: 12 });
  }
  const baseSlow = env.counters.read('base');

  env.counters.reset('curr');
  for (let i = 0; i < rounds; i += 1) {
    const out = env.currMod.normalizeSafeAreaInsetsInput(slowStringInput());
    assert.deepStrictEqual(out, { top: 47.5, right: 0, bottom: 34, left: 12 });
  }
  const currSlow = env.counters.read('curr');

  assert.equal(baseSlow.num, rounds * 4, `baseline Number() conversions = ${baseSlow.num}`);
  assert.equal(baseSlow.trim, rounds * 4, `baseline value.trim() count = ${baseSlow.trim}`);
  assert.equal(baseSlow.nonNeg, rounds * 4);
  assert.ok(currSlow.num <= baseSlow.num * 0.15, `optimized Number() conversions drop sharply: ${currSlow.num} < ${baseSlow.num}`);
  assert.ok(currSlow.trim <= baseSlow.trim * 0.15, `optimized value.trim() drops sharply: ${currSlow.trim} < ${baseSlow.trim}`);
  assert.equal(currSlow.nonNeg, baseSlow.nonNeg, 'string edges still validate per call through nonNegative (never value-cached without raw check)');

  const stableWrapperSource = { insets: { top: '47.5', right: '0', bottom: '34', left: '12' } };
  const stableList = [stableWrapperSource, { width: 390, height: 844 }];
  env.counters.reset('base');
  for (let i = 0; i < rounds; i += 1) {
    env.baseMod.resolveSafeAreaInsets(stableList, 390, 844);
  }
  const baseSrc = env.counters.read('base');

  env.counters.reset('curr');
  for (let i = 0; i < rounds; i += 1) {
    const r = env.currMod.resolveSafeAreaInsets(stableList, 390, 844);
    assert.deepStrictEqual(r, { top: 47.5, right: 0, bottom: 34, left: 12 });
  }
  const currSrc = env.counters.read('curr');
  assert.equal(baseSrc.norm, rounds, 'insets wrapper source is re-normalized on every call in BASE_SHA');
  assert.ok(currSrc.norm <= 2, `optimized source memo avoids repeated normalization for stable source identity (${currSrc.norm} vs ${baseSrc.norm})`);

  env.counters.reset('base');
  for (let i = 0; i < rounds; i += 1) {
    env.baseMod.resolveSafeAreaInsets([{ insets: { top: '47.5', right: '0', bottom: '34', left: '12' } }], 390, 844);
  }
  const baseFreshSrc = env.counters.read('base');

  env.counters.reset('curr');
  for (let i = 0; i < rounds; i += 1) {
    env.currMod.resolveSafeAreaInsets([{ insets: { top: '47.5', right: '0', bottom: '34', left: '12' } }], 390, 844);
  }
  const currFreshSrc = env.counters.read('curr');
  assert.equal(currFreshSrc.norm, baseFreshSrc.norm, 'fresh wrapper identities miss identity WeakMap and normalize every call');
  assert.ok(currFreshSrc.num <= baseFreshSrc.num * 0.15, `fresh wrappers still reuse string memo (num ${currFreshSrc.num} vs ${baseFreshSrc.num})`);
  assert.ok(currFreshSrc.trim <= baseFreshSrc.trim * 0.15, `fresh wrappers still reuse string trim memo (trim ${currFreshSrc.trim} vs ${baseFreshSrc.trim})`);

  const wxStrings = { safeArea: { left: '0', top: '44.5', right: '390', bottom: '810' }, windowWidth: '390', windowHeight: '844' };
  assert.deepStrictEqual(
    outcome(() => env.currMod.normalizeSafeAreaInsetsInput(wxStrings)),
    outcome(() => env.baseMod.normalizeSafeAreaInsetsInput(wxStrings)),
    'wx string rect inputs match baseline outcome',
  );

  const failingSource = { insets: { top: 'not-a-number', right: '0' } };
  env.counters.reset('base');
  for (let i = 0; i < rounds; i += 1) {
    assert.equal(env.baseMod.readSafeAreaInsetsFromSource(failingSource, 390, 844), null);
  }
  const baseFail = env.counters.read('base');
  env.counters.reset('curr');
  for (let i = 0; i < rounds; i += 1) {
    assert.equal(env.currMod.readSafeAreaInsetsFromSource(failingSource, 390, 844), null);
  }
  const currFail = env.counters.read('curr');
  assert.equal(baseFail.norm, rounds, 'BASE_SHA re-normalizes and throws/catches on failing candidates every read');
  assert.ok(currFail.norm <= 2, `unchanged failing candidate is memoized (${currFail.norm} normalizations vs ${baseFail.norm})`);
  failingSource.insets.top = '50';
  assert.deepStrictEqual(env.currMod.readSafeAreaInsetsFromSource(failingSource, 390, 844), { top: 50, right: 0, bottom: 0, left: 0 });
});

defineTest('bounded memo eviction, invalid-string non-caching and input mutation parity with baseline', () => {
  for (let i = 0; i < 160; i += 1) {
    const s = `${(i + 1) * 1.25}`;
    const input = { insets: { top: s, right: `${i % 5}`, bottom: `${i}`, left: '-0' } };
    assertOutcomeSame(
      outcome(() => currentMod.normalizeSafeAreaInsetsInput(input)),
      outcome(() => env.baseMod.normalizeSafeAreaInsetsInput(input)),
      `memo eviction cycle ${i}`,
    );
  }

  for (const bad of ['bad-1', 'bad-2', '', '   ', 'Infinity', '-1', '-0.001', '12px']) {
    const inp = () => ({ insets: { top: bad, right: 1, bottom: 2, left: 3 } });
    for (let k = 0; k < 5; k += 1) {
      assertOutcomeSame(
        outcome(() => currentMod.normalizeSafeAreaInsetsInput(inp())),
        outcome(() => env.baseMod.normalizeSafeAreaInsetsInput(inp())),
        `invalid repeated ${JSON.stringify(bad)} #${k}`,
      );
    }
  }

  const liveInsets = { top: '10', right: '20', bottom: '30', left: '40' };
  const holder = { insets: liveInsets };
  for (let round = 0; round < 12; round += 1) {
    const next = round % 4 === 0 ? `${round + 1.5}` : (round % 4 === 1 ? -0 : (round % 4 === 2 ? `${-round}` : round));
    liveInsets[['top', 'right', 'bottom', 'left'][round % 4]] = next;
    assertOutcomeSame(
      outcome(() => currentMod.readSafeAreaInsetsFromSource(holder, 390, 844)),
      outcome(() => env.baseMod.readSafeAreaInsetsFromSource(holder, 390, 844)),
      `live source mutation round ${round}`,
    );
    assertOutcomeSame(
      outcome(() => currentMod.resolveSafeAreaInsets([{ insets: liveInsets }], 390, 844)),
      outcome(() => env.baseMod.resolveSafeAreaInsets([{ insets: liveInsets }], 390, 844)),
      `resolve list mutation round ${round}`,
    );
  }

  for (const [raw, expectedNegZero] of [[-0, true], ['-0', true], [0, false], ['0', false]]) {
    const a = currentMod.normalizeSafeAreaInsetsInput({ insets: { top: raw, right: 0, bottom: 0, left: 0 } });
    assert.equal(Object.is(a.top, -0), expectedNegZero, `explicit -0 check for ${String(raw)}`);
  }

  const envObj = { safeAreaInsetTop: 10 };
  assert.equal(currentMod.readSafeAreaInset(envObj, 'top'), 10);
  const objVal = { valueOf() { return 55; } };
  envObj.safeAreaInsetTop = objVal;
  assert.equal(currentMod.readSafeAreaInset(envObj, 'top'), 55);
  assert.equal(currentMod.readSafeAreaInset(envObj, 'top'), 55);
  envObj.safeAreaInsetTop = 10;
  assert.equal(currentMod.readSafeAreaInset(envObj, 'top'), 10);
  envObj.safeAreaInsetTop = '10';
  assert.equal(currentMod.readSafeAreaInset(envObj, 'top'), 10);
});

defineTest('mutation negative controls: unmemoized mutant and source-mutated values fail the optimization teeth', () => {
  const slowStringInput = () => ({
    top: '47.5', right: '0', bottom: '34', left: '12',
    extra: 'bypass-4-number-fast-cache',
  });
  const rounds = 40;

  env.counters.reset('curr');
  for (let i = 0; i < rounds; i += 1) env.currMod.normalizeSafeAreaInsetsInput(slowStringInput());
  const optCounts = env.counters.read('curr');

  env.counters.reset('mut');
  for (let i = 0; i < rounds; i += 1) {
    const out = env.mutMod.normalizeSafeAreaInsetsInput(slowStringInput());
    assert.deepStrictEqual(out, { top: 47.5, right: 0, bottom: 34, left: 12 }, 'mutant preserves values but not work reduction');
  }
  const mutCounts = env.counters.read('mut');

  assert.ok(optCounts.num < mutCounts.num, `counter tooth separates optimized from mutant (${optCounts.num} < ${mutCounts.num})`);
  assert.ok(optCounts.trim < mutCounts.trim, `trim tooth separates optimized from mutant (${optCounts.trim} < ${mutCounts.trim})`);
  assert.equal(mutCounts.num, rounds * 4, 'unmemoized mutant performs baseline Number(value) conversions');
  assert.equal(mutCounts.trim, rounds * 4, 'unmemoized mutant performs baseline string trim() calls');

  const failsOptimizationAssertion = mutCounts.num < optCounts.num;
  assert.equal(failsOptimizationAssertion, false, 'mutant cannot pass count reduction assertion');

  const memoPollution = currentMod.normalizeSafeAreaInsetsInput({ insets: { top: '25', right: 0, bottom: 0, left: 0 } });
  memoPollution.top = 999;
  const again = currentMod.normalizeSafeAreaInsetsInput({ insets: { top: '25', right: 0, bottom: 0, left: 0 } });
  assert.deepStrictEqual(again, { top: 25, right: 0, bottom: 0, left: 0 }, 'mutating returned object never pollutes memo');
});
