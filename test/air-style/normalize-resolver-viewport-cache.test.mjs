/**
 * M851: normalizeResolverViewport bounded cache correctness and parity.
 *
 * Compares the cached production normalizer against a verbatim uncached
 * reference across repeated, equal-fresh, alternating, in-place-mutated and
 * hostile-getter inputs, plus the 5 kernel-resolver call option shapes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeTreeV2,
  normalizeResolverViewport,
} from '../../src/air-style/kernel-tree-encode.mjs';
import { getSafeAreaInsets } from '../../src/viewport-env/safe-area.mjs';
import { doc, el } from './helpers.mjs';

const POINTER_KEYWORDS = new Set(['coarse', 'fine', 'none']);
const HOVER_KEYWORDS = new Set(['hover', 'none']);

function refReadMediaField(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    if (camelKey !== kebabKey && source[camelKey] !== undefined) return source[camelKey];
    return source[kebabKey];
  } catch {
    return undefined;
  }
}

function refMediaFieldValue(sources, camelKey, kebabKey) {
  for (const source of sources) {
    const v = refReadMediaField(source, camelKey, kebabKey);
    if (v !== undefined) return v;
  }
  return undefined;
}

function refNormalizePointerValue(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  const v = String(raw).trim().toLowerCase();
  return POINTER_KEYWORDS.has(v) ? v : null;
}

function refNormalizeHoverValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw ? 'hover' : 'none';
  const v = String(raw).trim().toLowerCase();
  return HOVER_KEYWORDS.has(v) ? v : null;
}

function refNormalizeReducedMotionValue(raw) {
  if (raw === undefined || raw === null) return 'no-preference';
  if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
  const v = String(raw).trim().toLowerCase();
  return v === 'reduce' ? 'reduce' : 'no-preference';
}

function refParseAspectRatioValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const numText = parts[0].trim();
    const denText = parts[1].trim();
    if (!numText || !denText) return null;
    const num = Number(numText);
    const den = Number(denText);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function referenceNormalizeResolverViewport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const viewport = opts.viewport;
  if (!viewport || typeof viewport !== 'object') {
    const media = {
      pointer: 'fine',
      hover: 'hover',
      anyPointer: 'fine',
      anyHover: 'hover',
      prefersReducedMotion: 'no-preference',
      aspectRatio: 0,
    };
    return {
      width: 0,
      height: 0,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
      ...media,
      aspectRatio: null,
      media,
    };
  }
  let width = 0;
  let height = 0;
  try { width = Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : 0; } catch { width = 0; }
  try { height = Number.isFinite(Number(viewport.height)) ? Number(viewport.height) : 0; } catch { height = 0; }
  const insets = getSafeAreaInsets(viewport);
  const safeArea = {
    top: insets && Number.isFinite(insets.top) ? insets.top : 0,
    right: insets && Number.isFinite(insets.right) ? insets.right : 0,
    bottom: insets && Number.isFinite(insets.bottom) ? insets.bottom : 0,
    left: insets && Number.isFinite(insets.left) ? insets.left : 0,
  };
  let nestedEnv;
  let nestedMedia;
  try {
    nestedEnv = viewport.env;
    nestedMedia = viewport.media;
  } catch {
    nestedEnv = undefined;
    nestedMedia = undefined;
  }
  const sources = [viewport, nestedEnv, nestedMedia, opts.env, opts.media]
    .filter((source) => source && typeof source === 'object');
  const direct = refNormalizePointerValue(refMediaFieldValue(sources, 'pointer', 'pointer'));
  let pointer = direct;
  if (pointer === null) {
    const coarse = refMediaFieldValue(sources, 'pointerCoarse', 'pointer-coarse');
    pointer = coarse === true ? 'coarse' : 'fine';
  }
  const hoverV = refNormalizeHoverValue(refMediaFieldValue(sources, 'hover', 'hover'));
  const hover = hoverV !== null ? hoverV : 'hover';
  const anyPointerRaw = refNormalizePointerValue(refMediaFieldValue(sources, 'anyPointer', 'any-pointer'));
  const anyHoverRaw = refNormalizeHoverValue(refMediaFieldValue(sources, 'anyHover', 'any-hover'));
  const aspectRaw = refParseAspectRatioValue(refMediaFieldValue(sources, 'aspectRatio', 'aspect-ratio'));
  const anyPointer = anyPointerRaw !== null ? anyPointerRaw : pointer;
  const anyHover = anyHoverRaw !== null ? anyHoverRaw : hover;
  let prefersReducedMotion = 'no-preference';
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    let raw;
    try {
      raw = source.prefersReducedMotion;
      if (raw === undefined) raw = source['prefers-reduced-motion'];
      if (raw === undefined) raw = source.reducedMotion;
    } catch {
      continue;
    }
    if (raw !== undefined) {
      prefersReducedMotion = refNormalizeReducedMotionValue(raw);
      break;
    }
  }
  const aspectRatio = aspectRaw !== null && aspectRaw > 0 ? aspectRaw : (height > 0 ? width / height : null);
  const media = {
    pointer,
    hover,
    anyPointer,
    anyHover,
    prefersReducedMotion,
    aspectRatio: aspectRatio !== null && aspectRatio > 0 ? aspectRatio : 0,
  };
  return { width, height, safeArea, pointer, hover, anyPointer, anyHover, prefersReducedMotion, aspectRatio, media };
}

function assertCallParity(input, label) {
  let expected;
  let expectedThrew = false;
  let expectedError;
  try {
    expected = referenceNormalizeResolverViewport(input);
  } catch (err) {
    expectedThrew = true;
    expectedError = err;
  }
  let actual;
  let actualThrew = false;
  let actualError;
  try {
    actual = normalizeResolverViewport(input);
  } catch (err) {
    actualThrew = true;
    actualError = err;
  }
  assert.equal(actualThrew, expectedThrew, `${label}: throw parity (actualError=${actualError?.message}, expectedError=${expectedError?.message})`);
  if (expectedThrew) return undefined;
  assert.deepEqual(actual, expected, label);
  return actual;
}

function assertMatchesReference(input, label) {
  return assertCallParity(input, label);
}

const CALLER_5_SHAPES = [
  { name: ':2206 resolveSnapshot(opts)', make: (viewport, env, media) => ({ viewport, env, media, pseudoStates: ['hover'] }) },
  { name: ':2433 ensureSnapshotForNode(options)', make: (viewport, env, media) => ({ viewport, env, media }) },
  { name: ':2449 snapshotReusableFor(options)', make: (viewport, env, media) => ({ viewport, media, env }) },
  { name: ':2884 getFlexBasis(opts)', make: (viewport, env, media) => ({ viewport, media, env, uaDefaults: true }) },
  { name: ':3259 getMathLengthDecomps(args.resolveOpts || {})', make: (viewport, env, media) => ({ viewport, env, media }) },
];

test('M851 default / missing / non-object viewport keeps exact shape quirk (outer null vs media 0)', () => {
  for (const input of [undefined, {}, { viewport: null }, { viewport: 0 }, { viewport: 'x' }, null, 42]) {
    const out = assertMatchesReference(input, `missing viewport ${String(input)}`);
    assert.equal(out.aspectRatio, null);
    assert.equal(out.media.aspectRatio, 0);
    assert.deepEqual(Object.keys(out), [
      'width', 'height', 'safeArea', 'pointer', 'hover', 'anyPointer', 'anyHover',
      'prefersReducedMotion', 'aspectRatio', 'media',
    ]);
  }
});

test('M851 repeated identical options object and fresh equal-shape objects produce equal cached output', () => {
  const shared = {
    viewport: { width: 390, height: 844, safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 } },
    env: { pointer: 'fine', hover: 'hover' },
    media: { prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
  };
  const first = assertMatchesReference(shared, 'first call');
  for (let i = 0; i < 50; i += 1) {
    assert.strictEqual(normalizeResolverViewport(shared), first, 'warm repeated same object reuses cached result');
  }
  for (let i = 0; i < 20; i += 1) {
    const fresh = {
      viewport: { width: 390, height: 844, safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 } },
      env: { pointer: 'fine', hover: 'hover' },
      media: { prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
    };
    const out = assertMatchesReference(fresh, `fresh equal-shape #${i}`);
    assert.deepEqual(out, first, 'fresh equal-shape matches first deepStrictEqual');
  }
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.safeArea), true);
  assert.equal(Object.isFrozen(first.media), true);
});

test('M851 alternating two viewport configs and >capacity distinct configs stay correct (cache thrash + bound)', () => {
  const a = { viewport: { width: 1000, height: 500, pointer: 'fine' }, media: { prefersReducedMotion: 'reduce' } };
  const b = { viewport: { width: 390, height: 844, pointerCoarse: true }, env: { hover: 'none' } };
  for (let i = 0; i < 100; i += 1) {
    assertMatchesReference(i % 2 === 0 ? a : b, `alternating #${i}`);
  }
  for (let i = 0; i < 200; i += 1) {
    assertMatchesReference({ viewport: { width: 300 + i, height: 600, aspectRatio: `${i + 1}/3` } }, `overflow #${i}`);
  }
  assertMatchesReference(a, 'after overflow a');
  assertMatchesReference(b, 'after overflow b');
});

test('M851 in-place mutation of viewport.width / safeArea.top / media.pointer / nested fields never serves stale cache', () => {
  const viewport = {
    width: 800,
    height: 600,
    safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 },
    media: { pointer: 'fine' },
    env: { hover: 'hover' },
  };
  const opts = { viewport, media: { anyHover: 'hover' } };
  const warm = assertMatchesReference(opts, 'warm before mutation');
  for (let i = 0; i < 5; i += 1) assert.strictEqual(normalizeResolverViewport(opts), warm);

  viewport.width = '1024';
  assertMatchesReference(opts, 'after viewport.width mutation');
  viewport.safeAreaInsets.top = 55;
  assertMatchesReference(opts, 'after safeArea.top mutation');
  viewport.media.pointer = 'coarse';
  const changed = assertMatchesReference(opts, 'after media.pointer mutation');
  assert.equal(changed.pointer, 'coarse');
  assert.notStrictEqual(changed, warm);

  viewport.pointer = 'none';
  assertMatchesReference(opts, 'viewport own pointer overrides viewport.media');
  viewport.pointer = undefined;
  opts.env = { pointer: 'coarse' };
  assertMatchesReference(opts, 'opts.env pointer applied after viewport fields cleared');
  opts.viewport = { width: 320, height: 0, aspectRatio: '16/9' };
  assertMatchesReference(opts, 'swapped viewport object reference');
});

test('M851 partial fields, string/negative/zero sizes, aspectRatio strings, nested and opts precedence, reduced motion', () => {
  const cases = [
    { viewport: { width: '1280', height: '720' } },
    { viewport: { width: '-800', height: '600' } },
    { viewport: { width: -800, height: -600 } },
    { viewport: { width: 0, height: 0 } },
    { viewport: { width: 'abc', height: NaN } },
    { viewport: { width: 1000, height: 500, aspectRatio: '16/9' } },
    { viewport: { width: 1000, height: 500, aspectRatio: ' 4 / 3 ' } },
    { viewport: { width: 1000, height: 500, aspectRatio: '16/0' } },
    { viewport: { width: 1000, height: 500, aspectRatio: 0 } },
    { viewport: { width: 1000, height: 500, aspectRatio: -2 } },
    { viewport: { width: 1000, height: 500, aspectRatio: 'auto' } },
    {
      viewport: { width: 800, height: 600 },
      env: { pointer: 'coarse', hover: 'none', prefersReducedMotion: true },
      media: { anyPointer: 'none', anyHover: 'none', aspectRatio: '21/9' },
    },
    {
      viewport: { width: 800, height: 600, env: { pointer: 'fine', hover: 'hover' }, media: { pointer: 'coarse' } },
      env: { pointer: 'coarse', hover: 'none' },
      media: { pointer: 'none' },
    },
    {
      viewport: { pointerCoarse: false, hover: true, anyPointer: true, anyHover: false },
    },
    { viewport: { prefersReducedMotion: 'REDUCE' } },
    { viewport: { 'prefers-reduced-motion': 'reduce' } },
    { viewport: { reducedMotion: true } },
    { viewport: { prefersReducedMotion: false, reducedMotion: true } },
    { viewport: { prefersReducedMotion: 'sometimes' } },
    { viewport: { width: 500, height: 500, safeAreaInsets: { top: '12', right: 3, bottom: -4, left: 'bad' } } },
    { viewport: { width: 500, height: 500, 'safe-area-inset-top': 20, safeAreaInsetLeft: 8 } },
    { viewport: { width: 500, height: 500, safeArea: { top: 6, bottom: 7 } } },
    { viewport: { width: 500, height: 500, env: { safeAreaInsets: { top: 15, left: 5 } } } },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    assertMatchesReference(cases[i], `matrix case ${i} (first)`);
    assertMatchesReference(cases[i], `matrix case ${i} (cached)`);
  }
});

test('M851 hostile throwing getters on width/height/env/media/safeArea and media keys match uncached reference', () => {
  const throwingKeys = ['width', 'height', 'env', 'media', 'safeAreaInsets', 'safeArea', 'pointer', 'aspectRatio', 'prefersReducedMotion'];
  for (const key of throwingKeys) {
    const viewport = { width: 900, height: 600, pointer: 'coarse', safeAreaInsets: { top: 11 } };
    Object.defineProperty(viewport, key, {
      configurable: true,
      get() { throw new Error(`hostile ${key}`); },
    });
    const input = { viewport, env: { hover: 'none' }, media: { aspectRatio: '4/3' } };
    for (let i = 0; i < 4; i += 1) {
      assert.doesNotThrow(() => assertMatchesReference(input, `hostile viewport.${key} round ${i}`));
    }
  }

  const allThrowing = new Proxy({}, {
    get() { throw new Error('proxy get trap'); },
    getOwnPropertyDescriptor() { throw new Error('proxy gopd trap'); },
    ownKeys() { throw new Error('proxy ownKeys trap'); },
  });
  for (let i = 0; i < 4; i += 1) {
    assert.doesNotThrow(() => assertMatchesReference({ viewport: allThrowing, env: allThrowing, media: allThrowing }, `allThrowing fields ${i}`));
    assert.throws(() => normalizeResolverViewport(allThrowing), /proxy get trap/, 'options.viewport proxy throw matches original uncaught opts.viewport read');
    assertCallParity(allThrowing, `allThrowing options ${i}`);
  }

  let pointerReads = 0;
  const flakyPointerSource = {
    get pointer() {
      pointerReads += 1;
      if (pointerReads <= 2) throw new Error('first reads throw');
      return 'coarse';
    },
  };
  const flakyInput = {
    viewport: { width: 400, height: 300, media: flakyPointerSource },
    env: { pointer: 'fine' },
  };
  for (let i = 0; i < 6; i += 1) {
    pointerReads = 0;
    const expected = referenceNormalizeResolverViewport(flakyInput);
    pointerReads = 0;
    const actual = normalizeResolverViewport(flakyInput);
    assert.deepEqual(actual, expected, `partial-throw pointer parity #${i}`);
  }

  let motionReads = 0;
  const flakyMotionSource = {
    get prefersReducedMotion() {
      motionReads += 1;
      throw new Error('motion getter throws');
    },
    reducedMotion: 'reduce',
  };
  const motionInput = { viewport: { width: 400, height: 300, media: flakyMotionSource } };
  for (let i = 0; i < 4; i += 1) {
    motionReads = 0;
    const expected = referenceNormalizeResolverViewport(motionInput);
    motionReads = 0;
    const actual = normalizeResolverViewport(motionInput);
    assert.deepEqual(actual, expected, `motion catch-continue skips reducedMotion on same source #${i}`);
    assert.equal(actual.prefersReducedMotion, 'no-preference');
  }

  let envReads = 0;
  const sharedVp = { width: 500, height: 500 };
  Object.defineProperty(sharedVp, 'env', {
    get() {
      envReads += 1;
      return envReads === 1 ? { pointer: 'coarse' } : { pointer: 'none' };
    },
  });
  const envInput = { viewport: sharedVp };
  for (let i = 0; i < 4; i += 1) {
    envReads = 0;
    const expected = referenceNormalizeResolverViewport(envInput);
    envReads = 0;
    const actual = normalizeResolverViewport(envInput);
    assert.deepEqual(actual, expected, `env getter changing value across calls #${i}`);
  }

  const nestedEnvThrow = { width: 700, height: 350 };
  Object.defineProperty(nestedEnvThrow, 'env', { get() { throw new Error('env only'); } });
  for (let i = 0; i < 4; i += 1) assertMatchesReference({ viewport: nestedEnvThrow }, 'env-only throwing getter');
});

test('M851 all 5 kernel-resolver call option shapes produce identical normalized values to uncached reference', () => {
  const viewports = [
    { width: 1000, height: 800, safeAreaInsets: { top: 47, right: 5, bottom: 34, left: 2 } },
    { width: 390, height: 844, pointerCoarse: true, hover: false },
    { width: '1366', height: '768', env: { pointer: 'coarse' }, media: { aspectRatio: '16/9' } },
    undefined,
  ];
  for (const shape of CALLER_5_SHAPES) {
    for (const viewport of viewports) {
      const input = shape.make(viewport, { prefersReducedMotion: 'no-preference' }, { hover: 'none' });
      for (let round = 0; round < 4; round += 1) {
        const out = assertMatchesReference(input, `${shape.name} viewport=${JSON.stringify(viewport ?? null)} round=${round}`);
        const opts = input && typeof input === 'object' ? input : {};
        const contextKey = `${out.width}x${out.height}|${out.safeArea.top},${out.safeArea.right},${out.safeArea.bottom},${out.safeArea.left}|${out.pointer}|${out.hover}|${out.anyPointer}|${out.anyHover}|${out.prefersReducedMotion}|${out.aspectRatio}`;
        assert.equal(typeof contextKey, 'string');
        const root = doc([el('div', { className: 'box', style: { width: '10px' } })]);
        const bytes = encodeTreeV2(root, {
          viewport: { width: out.width, height: out.height },
          schemaRev: 1,
          safeAreaInsets: out.safeArea,
          media: out.media,
          pseudoStates: opts.pseudoStates,
        });
        assert.ok(bytes.length > 40, `${shape.name} encodeTreeV2 consumes cached safeArea/media`);
      }
    }
  }
  const bare = CALLER_5_SHAPES[4].make(undefined, undefined, undefined);
  delete bare.viewport;
  assertMatchesReference({}, ':3259 args.resolveOpts || {} empty object');
});

test('M851 concurrent reentrant getter calling normalizeResolverViewport does not corrupt outer probe state', () => {
  let reentered = null;
  const viewport = { width: 1200, height: 800, hover: 'hover' };
  Object.defineProperty(viewport, 'pointer', {
    get() {
      reentered = normalizeResolverViewport({ viewport: { width: 11, height: 7, pointer: 'none' } });
      return 'coarse';
    },
  });
  const out = assertMatchesReference({ viewport }, 'outer after reentrant call');
  assert.equal(out.pointer, 'coarse');
  assert.equal(reentered.pointer, 'none');
  assert.equal(reentered.width, 11);
});

