// M1132 review round 1 (rev-m1132-l00) regressions:
// - P1-1: receiver-losing safeCall broke Map-like vars (.get) and this-bound
//   resolveVar/resolveCalc methods that worked on tower-base. These tests pin
//   the restored receiver semantics alongside the kept hostile containment.
// - P2-1: residual hostile-getter leaks at spread/length sites in
//   parseLengthPx/parseColor.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseColor,
  resolveCssVars,
  parseLengthPx,
  parseOpacity,
} from '../../src/field-mapper/values.mjs';

test('resolveCssVars resolves a real Map vars container (receiver preserved for .get)', () => {
  assert.equal(resolveCssVars('var(--x)', { vars: new Map([['--x', 'red']]) }), 'red');
  assert.equal(resolveCssVars('var(--x) var(--y)', { vars: new Map([['--x', '1'], ['--y', '2']]) }), '1 2');
  assert.equal(resolveCssVars('var(--missing, fb)', { vars: new Map() }), 'fb', 'Map miss uses fallback');
  assert.throws(
    () => resolveCssVars('var(--missing)', { vars: new Map() }),
    /without fallback/,
    'Map miss without fallback throws the unresolved error',
  );
  // Nested var() inside a color-mix side also goes through the Map receiver.
  assert.deepEqual(
    parseColor('color-mix(in srgb, var(--a), blue)', { vars: new Map([['--a', 'red']]) }),
    [0.5, 0, 0.5, 1],
  );
});

test('resolveCssVars keeps this-bound resolveVar methods working and contains throwing ones', () => {
  const ctxThis = {
    vars: { '--x': 'blue' },
    resolveVar(name) {
      return this.vars[name];
    },
  };
  assert.equal(resolveCssVars('var(--x)', ctxThis), 'blue', 'this-bound resolveVar reads this.vars');

  const ctxThrow = {
    vars: { '--x': 'blue' },
    resolveVar() {
      throw new Error('boom');
    },
  };
  assert.throws(() => resolveCssVars('var(--x)', ctxThrow), /without fallback/, 'throwing this-bound resolveVar is contained as unresolved');
  assert.equal(resolveCssVars('var(--x, fb)', ctxThrow), 'fb', 'throwing resolveVar falls back');

  // A Map-like vars object whose .get reads this.map and throws on demand:
  // working reads resolve, throwing reads are contained.
  const mapLike = {
    map: new Map([['--y', 'green']]),
    get(name) {
      if (name === '--bad') throw new Error('boom');
      return this.map.get(name);
    },
  };
  assert.equal(resolveCssVars('var(--y)', { vars: mapLike }), 'green', 'this-bound Map-like get resolves');
  assert.equal(resolveCssVars('var(--bad, fb)', { vars: mapLike }), 'fb', 'throwing Map-like get falls back');
  assert.throws(() => resolveCssVars('var(--bad)', { vars: mapLike }), /without fallback/);
});

test('parseLengthPx/parseOpacity keep this-bound resolveCalc working and contain throwing ones', () => {
  const ctxThis = {
    n: '42px',
    resolveCalc() {
      return this.n;
    },
  };
  assert.equal(parseLengthPx('calc(1px + 1px)', ctxThis), 42, 'this-bound resolveCalc feeds parseLengthPx');
  assert.equal(parseOpacity('calc(0.5)', {
    n: '0.75',
    resolveCalc() {
      return this.n;
    },
  }), 0.75, 'this-bound resolveCalc feeds parseOpacity');

  const ctxThrow = {
    resolveCalc() {
      throw new Error('boom');
    },
  };
  assert.throws(() => parseLengthPx('calc(1px)', ctxThrow), /unresolved calc\(\)/, 'throwing this-bound resolveCalc stays contained (length)');
  assert.throws(() => parseOpacity('calc(0.5)', ctxThrow), RangeError, 'throwing this-bound resolveCalc stays contained (opacity)');

  // color-mix percentage tokens go through ctx.resolveCalc with the same receiver.
  assert.deepEqual(
    parseColor('color-mix(in srgb, red calc(50%), blue)', {
      pct: '50%',
      resolveCalc() {
        return this.pct;
      },
    }),
    [0.5, 0, 0.5, 1],
    'this-bound resolveCalc feeds color-mix percentage tokens',
  );
});

test('parseLengthPx merged-ctx copy no longer leaks hostile getters', () => {
  const hostileCtx = { get junk() { throw new Error('boom'); } };
  assert.equal(parseLengthPx('calc(2px + 3px)', hostileCtx), 5, 'throwing ctx getter is copied as absent, px-only calc still evaluates');

  const hostileOpts = { get junkOpt() { throw new Error('boom'); } };
  assert.equal(parseLengthPx('calc(2px + 3px)', {}, hostileOpts), 5, 'throwing opts getter is copied as absent');

  // A Proxy whose ownKeys trap throws must also be contained.
  const hostileProxy = new Proxy({}, {
    ownKeys() { throw new Error('boom'); },
    getOwnPropertyDescriptor() { throw new Error('boom'); },
    get() { throw new Error('boom'); },
  });
  assert.equal(parseLengthPx('calc(2px + 3px)', hostileProxy), 5, 'hostile Proxy ctx reads as empty for calc evaluation');
});

test('parseColor currentColor recursion no longer leaks hostile ctx getters', () => {
  const ctx = { currentColor: 'red', get junk() { throw new Error('boom'); } };
  assert.deepEqual(parseColor('currentColor', ctx), [1, 0, 0, 1], 'throwing unrelated ctx getter does not leak through the recursion copy');

  const hostileProxy = new Proxy({ currentColor: 'red' }, {
    get(target, key, receiver) {
      if (key === 'junk') throw new Error('boom');
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual(parseColor('currentColor', hostileProxy), [1, 0, 0, 1]);
});

test('parseColor contains a throwing length accessor as RangeError, not a raw leak', () => {
  const throwingLength = new Proxy([1, 0, 0, 1], {
    get(target, key, receiver) {
      if (key === 'length') throw new Error('boom');
      return Reflect.get(target, key, receiver);
    },
  });
  assert.throws(() => parseColor(throwingLength), RangeError, 'throwing length getter becomes the RangeError channel');

  // Valid array-like inputs keep working through the guarded check.
  assert.deepEqual(parseColor([1, 0, 0, 1]), [1, 0, 0, 1]);
  assert.deepEqual(parseColor(new Float32Array([1, 0, 0, 1])), [1, 0, 0, 1]);
  assert.throws(() => parseColor([1, 0, 0]), TypeError, '3-channel array still rejects as TypeError');
});
