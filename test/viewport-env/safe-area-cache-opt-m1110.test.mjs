import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/viewport-env/safe-area.mjs';

const BASE_SHA = 'aecedc930bae19c572168f5ec4737968a42d8243';
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const currentSource = fs.readFileSync(path.join(repoRoot, 'src/viewport-env/safe-area.mjs'), 'utf8');
const baselineSource = execFileSync(
  'git',
  ['show', `${BASE_SHA}:src/viewport-env/safe-area.mjs`],
  { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
);

function instrumentSource(source, label) {
  const needle = 'export function normalizeSafeAreaInsetsInput(input, windowHint) {';
  assert.equal(source.split(needle).length, 2, `${label}: normalization entry point unique`);
  const patched = source.replace(
    needle,
    `${needle}\n  globalThis[${JSON.stringify(label)}] = (globalThis[${JSON.stringify(label)}] || 0) + 1;`,
  );
  return patched;
}

async function loadModules() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-area-m1110-oracle-'));
  const keyBase = `__m1110_base_${process.pid}_${Date.now()}__`;
  const keyCurr = `__m1110_curr_${process.pid}_${Date.now()}__`;
  globalThis[keyBase] = 0;
  globalThis[keyCurr] = 0;
  try {
    const basePath = path.join(tempDir, 'baseline-safe-area.mjs');
    const currPath = path.join(tempDir, 'current-safe-area.mjs');
    fs.writeFileSync(basePath, instrumentSource(baselineSource, keyBase), 'utf8');
    fs.writeFileSync(currPath, instrumentSource(currentSource, keyCurr), 'utf8');
    const [baselineMod, optimizedMod] = await Promise.all([
      import(pathToFileURL(basePath).href),
      import(pathToFileURL(currPath).href),
    ]);
    return {
      baselineMod,
      optimizedMod,
      readCounts: () => ({ base: globalThis[keyBase], curr: globalThis[keyCurr] }),
      resetCounts: () => {
        globalThis[keyBase] = 0;
        globalThis[keyCurr] = 0;
      },
      cleanup: () => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        delete globalThis[keyBase];
        delete globalThis[keyCurr];
      },
    };
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    delete globalThis[keyBase];
    delete globalThis[keyCurr];
    throw err;
  }
}

const { baselineMod, optimizedMod, readCounts, resetCounts } = await loadModules();

function snapshotOutcome(fn) {
  try {
    const value = fn();
    return {
      ok: true,
      value,
      frozen: value !== null && typeof value === 'object' ? Object.isFrozen(value) : null,
    };
  } catch (err) {
    return { ok: false, name: err.name, message: err.message };
  }
}

function makeSpySource() {
  const state = { top: 47, right: 0, bottom: 34, left: 0, throwKey: null };
  const stats = { gets: 0, byKey: Object.create(null) };
  const target = {};
  for (const key of ['top', 'right', 'bottom', 'left']) {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get() {
        stats.gets += 1;
        stats.byKey[key] = (stats.byKey[key] || 0) + 1;
        if (state.throwKey === key) throw new Error(`getter boom on ${key}`);
        return state[key];
      },
    });
  }
  const source = new Proxy(target, {
    get(obj, key, receiver) {
      if (typeof key === 'string') {
        stats.gets += 1;
        stats.byKey[key] = (stats.byKey[key] || 0) + 1;
      }
      return Reflect.get(obj, key, receiver);
    },
  });
  return { source, state, stats };
}

test('module hygiene, export surface and fn.length match pinned BASE_SHA baseline', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  for (const name of Object.keys(baselineMod)) {
    if (typeof baselineMod[name] === 'function') {
      assert.equal(currentMod[name].length, baselineMod[name].length, `${name}.length`);
    }
  }
  assert.equal(currentSource.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:|require\(/.test(currentSource), false, 'zero node: imports');
});

test('20 identical source/width/height calls match baseline, stay frozen and cut normalization count', () => {
  resetCounts();
  const baseSpy = makeSpySource();
  const baseResults = [];
  for (let i = 0; i < 20; i += 1) {
    baseResults.push(baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844));
  }
  const baseCounts = readCounts();

  resetCounts();
  const optSpy = makeSpySource();
  const optResults = [];
  for (let i = 0; i < 20; i += 1) {
    const out = optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844);
    assert.equal(Object.isFrozen(out), true, `call ${i} frozen`);
    assert.deepStrictEqual(out, baseResults[i], `call ${i} deepStrictEqual baseline`);
    optResults.push(out);
  }
  const currCounts = readCounts();

  assert.equal(baseCounts.base, 20);
  assert.ok(currCounts.curr < baseCounts.base, `normalization count drops: curr=${currCounts.curr} < base=${baseCounts.base}`);
  assert.ok(currCounts.curr <= 4, `cached steady state avoids repeated normalization (got ${currCounts.curr})`);
  assert.ok(optResults.every((r) => Object.is(r, optResults[0])), 'immutable frozen result shared');
  assert.ok(optSpy.stats.gets < baseSpy.stats.gets, `property reads drop (${optSpy.stats.gets} < ${baseSpy.stats.gets})`);

  resetCounts();
  const resolveOpt = optimizedMod.resolveSafeAreaInsets(optSpy.source, 390, 844);
  const resolveBase = baselineMod.resolveSafeAreaInsets(baseSpy.source, 390, 844);
  assert.deepStrictEqual(resolveOpt, resolveBase);
  assert.equal(Object.isFrozen(resolveOpt), true);
});

test('mutating safe-area fields or width/height invalidates cache and never serves stale values', () => {
  const baseSpy = makeSpySource();
  const optSpy = makeSpySource();
  const pairs = [
    [390, 844],
    [390, 844],
    [390, 844],
    [375, 812],
    [375, 812],
  ];
  for (const [w, h] of pairs) {
    const expected = baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, w, h);
    const actual = optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, w, h);
    assert.deepStrictEqual(actual, expected);
    assert.equal(Object.isFrozen(actual), true);
  }

  for (const field of ['top', 'right', 'bottom', 'left']) {
    optSpy.state[field] = 11;
    baseSpy.state[field] = 11;
    const expected = baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844);
    const actual = optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844);
    assert.deepStrictEqual(actual, expected, `field ${field} mutation visible immediately`);
    assert.notDeepStrictEqual(actual, { top: 47, right: 0, bottom: 34, left: 0 }, 'stale snapshot never returned');
    assert.equal(Object.isFrozen(actual), true);
    optSpy.state[field] = field === 'top' ? 47 : (field === 'bottom' ? 34 : 0);
    baseSpy.state[field] = optSpy.state[field];
  }

  // NaN / negative edge transitions never poison cache or serve cached good tuple.
  for (const bad of [NaN, -5, Infinity, 'bad']) {
    optSpy.state.bottom = bad;
    baseSpy.state.bottom = bad;
    assert.deepStrictEqual(
      snapshotOutcome(() => optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844)),
      snapshotOutcome(() => baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844)),
    );
  }
  optSpy.state.bottom = 34;
  baseSpy.state.bottom = 34;
  assert.deepStrictEqual(
    optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844),
    { top: 47, right: 0, bottom: 34, left: 0 },
  );
});

test('throwing getters are never memoized into stale failures and recover identically to baseline', () => {
  const baseSpy = makeSpySource();
  const optSpy = makeSpySource();

  // Prime valid cache first, then throw twice, then recover, then throw again.
  assert.deepStrictEqual(
    optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844),
    baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844),
  );
  optSpy.state.throwKey = 'right';
  baseSpy.state.throwKey = 'right';
  for (let round = 0; round < 2; round += 1) {
    assert.deepStrictEqual(
      snapshotOutcome(() => optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844)),
      snapshotOutcome(() => baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844)),
      `throwing round ${round} matches baseline null (fail-closed catch)`,
    );
  }
  optSpy.state.throwKey = null;
  baseSpy.state.throwKey = null;
  assert.deepStrictEqual(
    optimizedMod.readSafeAreaInsetsFromSource(optSpy.source, 390, 844),
    baselineMod.readSafeAreaInsetsFromSource(baseSpy.source, 390, 844),
  );

  // A source that always throws on first call and only later succeeds must not cache null.
  let shouldThrow = true;
  const recoverable = {
    get top() { if (shouldThrow) throw new Error('transient'); return 9; },
    right: 2,
    bottom: 3,
    left: 4,
  };
  assert.equal(optimizedMod.readSafeAreaInsetsFromSource(recoverable, 390, 844), null);
  assert.equal(baselineMod.readSafeAreaInsetsFromSource(recoverable, 390, 844), null);
  shouldThrow = false;
  assert.deepStrictEqual(optimizedMod.readSafeAreaInsetsFromSource(recoverable, 390, 844),
    baselineMod.readSafeAreaInsetsFromSource(recoverable, 390, 844));
  assert.deepStrictEqual(optimizedMod.readSafeAreaInsetsFromSource(recoverable, 390, 844), { top: 9, right: 2, bottom: 3, left: 4 });
});

test('shapes, wrappers, wx rects, hostile proxies and resolveSafeAreaInsets match BASE_SHA oracle', () => {
  const shapes = [
    undefined,
    null,
    0,
    'x',
    [],
    {},
    { width: 390, height: 844 },
    { top: 1, right: 2, bottom: 3, left: 4 },
    { safeAreaInsetTop: 5, safeAreaInsetBottom: 6 },
    { 'safe-area-inset-top': 7, 'safe-area-inset-left': '8' },
    { safeAreaInsets: { top: 10, right: 11, bottom: 12, left: 13 } },
    { insets: { top: 14, right: 15, bottom: 16, left: 17 } },
    { safeArea: { top: 18, right: 19, bottom: 20, left: 21 } },
    { 'safe-area': { top: 22, right: 23, bottom: 24, left: 25 } },
    { env: { safeAreaInsets: { bottom: 34 } } },
    { env: { env: { safeAreaInsetTop: 41 } } },
    { safeArea: { left: 0, top: 47, right: 390, bottom: 810 } },
    { safeArea: { left: 0, top: 47, right: 390, bottom: 810 }, windowWidth: 390, windowHeight: 844 },
    { left: 0, top: 47, right: 390, bottom: 810, __isWxSafeAreaRect: true, windowWidth: 390, windowHeight: 844 },
    { top: -0, right: 0, bottom: 0, left: 0 },
    { top: -1, right: 0 },
    { top: 'bad' },
    Object.freeze({ top: 1, right: 2, bottom: 3, left: 4 }),
  ];
  for (const w of [undefined, 390, 375, NaN, 0]) {
    for (const h of [undefined, 844, 812]) {
      for (const input of shapes) {
        const baseOut = baselineMod.readSafeAreaInsetsFromSource(input, w, h);
        const optOut = optimizedMod.readSafeAreaInsetsFromSource(input, w, h);
        if (baseOut && optOut) {
          assert.deepStrictEqual(optOut, baseOut);
          assert.equal(Object.isFrozen(optOut), true);
        } else {
          assert.equal(optOut, baseOut);
        }
      }
      const sourcesList = [null, { width: w, height: h }, () => ({ top: 5, bottom: 6 }), shapes[10], shapes[8]];
      assert.deepStrictEqual(
        optimizedMod.resolveSafeAreaInsets(sourcesList, w, h),
        baselineMod.resolveSafeAreaInsets(sourcesList, w, h),
      );
    }
  }

  // Non-array resolveSafeAreaInsets paths: thunk, direct object, throwing thunk, invalid.
  const nonArrayCases = [
    () => ({ top: 3, right: 4, bottom: 5, left: 6 }),
    () => { throw new Error('thunk failed'); },
    { top: 1, bottom: 2 },
    null,
    undefined,
    123,
    'str',
    () => null,
    () => ({ width: 100, height: 200 }),
  ];
  for (const input of nonArrayCases) {
    const expected = baselineMod.resolveSafeAreaInsets(input, 390, 844);
    const actual = optimizedMod.resolveSafeAreaInsets(input, 390, 844);
    assert.deepStrictEqual(actual, expected);
    assert.equal(Object.isFrozen(actual), true);
  }

  // Proxy whose getOwnPropertyDescriptor trap hides a key from hasOwn stays exact.
  const target = { top: 10, right: 20, bottom: 30, left: 40 };
  const weird = new Proxy(target, {
    getOwnPropertyDescriptor(obj, key) {
      if (key === 'left') return undefined;
      return Reflect.getOwnPropertyDescriptor(obj, key);
    },
  });
  assert.deepStrictEqual(
    optimizedMod.readSafeAreaInsetsFromSource(weird, 390, 844),
    baselineMod.readSafeAreaInsetsFromSource(weird, 390, 844),
  );

  // Proxy with traps that throw intermittently never serves a cached stale tuple.
  let trapThrow = false;
  const makeTrapProxy = () => new Proxy({ ...target }, {
    get(obj, key, receiver) {
      if (key === 'right' && trapThrow) throw new Error('trap throw');
      return Reflect.get(obj, key, receiver);
    },
    getOwnPropertyDescriptor(obj, key) {
      if (key === 'bottom' && trapThrow) throw new Error('desc throw');
      return Reflect.getOwnPropertyDescriptor(obj, key);
    },
  });
  const baseProxy = makeTrapProxy();
  const optProxy = makeTrapProxy();
  for (const shouldThrow of [false, true, true, false, true, false]) {
    trapThrow = shouldThrow;
    const baseOut = baselineMod.readSafeAreaInsetsFromSource(baseProxy, 390, 844);
    const optOut = optimizedMod.readSafeAreaInsetsFromSource(optProxy, 390, 844);
    if (baseOut && optOut) assert.deepStrictEqual(optOut, baseOut);
    else assert.equal(optOut, baseOut);
  }
});

test('negative control: a deliberately cache-bypassed baseline module fails the optimization tooth', () => {
  resetCounts();
  const spyA = makeSpySource();
  const spyB = makeSpySource();
  for (let i = 0; i < 20; i += 1) {
    baselineMod.readSafeAreaInsetsFromSource(spyA.source, 390, 844);
  }
  const baseCounts = readCounts();
  resetCounts();
  // Simulate the mutant / unoptimized variant by always using baselineMod.
  for (let i = 0; i < 20; i += 1) {
    baselineMod.readSafeAreaInsetsFromSource(spyB.source, 390, 844);
  }
  const mutantCounts = readCounts();
  assert.equal(baseCounts.base, 20);
  assert.equal(mutantCounts.base, 20);
  assert.equal(mutantCounts.base < baseCounts.base, false, 'unoptimized mutant cannot pass countOpt < countBase');
  assert.ok(spyB.stats.gets >= spyA.stats.gets * 0.99, 'mutant does not reduce underlying reads either');
});
