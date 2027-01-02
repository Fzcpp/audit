/**
 * M975: raw-field fill/compare fast-path coverage for
 * `normalizeResolverViewport` in `src/air-style/kernel-tree-encode.mjs`.
 *
 * - Differential parity against a verbatim uncached reference for nested
 *   `viewport.env` / `viewport.media`, camel/kebab aliases, throwing getters
 *   on every read slot and `opts.env` / `opts.media` sources.
 * - Raw-field comparison semantics: `null`/`null` matches, `null` vs
 *   `undefined` misses, `NaN`/`NaN` matches, `-0`/`+0` matches, objects stay
 *   non-cacheable.
 * - Identity-cache hit stability plus invalidation after in-place scalar,
 *   safe-area, media and nested source mutations.
 * - Single getter read per raw slot on a warm identity hit.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeResolverViewport } from '../../src/air-style/kernel-tree-encode.mjs';
import { getSafeAreaInsets } from '../../src/viewport-env/safe-area.mjs';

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
  try { const n = Number(viewport.width); width = Number.isFinite(n) ? n : 0; } catch { width = 0; }
  try { const n = Number(viewport.height); height = Number.isFinite(n) ? n : 0; } catch { height = 0; }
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

function assertParity(input, label) {
  const expected = referenceNormalizeResolverViewport(input);
  const actual = normalizeResolverViewport(input);
  assert.deepEqual(actual, expected, label);
  assert.equal(Object.isFrozen(actual), true, `${label}: frozen result`);
  assert.equal(Object.isFrozen(actual.safeArea), true, `${label}: frozen safeArea`);
  assert.equal(Object.isFrozen(actual.media), true, `${label}: frozen media`);
  assert.deepEqual(Object.keys(actual), [
    'width', 'height', 'safeArea', 'pointer', 'hover', 'anyPointer', 'anyHover',
    'prefersReducedMotion', 'aspectRatio', 'media',
  ]);
  assert.deepEqual(Object.keys(actual.media), [
    'pointer', 'hover', 'anyPointer', 'anyHover', 'prefersReducedMotion', 'aspectRatio',
  ]);
  return actual;
}

test('M975 nested env/media precedence and throwing getters match uncached reference', () => {
  const inputs = [
    {
      viewport: {
        width: 500, height: 500,
        env: { pointer: 'coarse', 'prefers-reduced-motion': 'reduce' },
        media: { pointer: 'none', anyPointer: 'coarse', 'any-hover': 'hover', aspectRatio: '16/9' },
      },
      env: { hover: 'none' },
      media: { pointerCoarse: true, aspectRatio: '4/3' },
    },
    {
      viewport: {
        width: 390, height: 844,
        pointer: null,
        env: { 'pointer-coarse': true, prefersReducedMotion: undefined, reducedMotion: 'reduce' },
        media: { aspectRatio: ' 3 / 2 ', hover: 'NONE' },
      },
      env: { anyPointer: 'none' },
      media: { 'any-pointer': 'coarse', 'any-hover': 'none' },
    },
    {
      viewport: {
        width: 640, height: 360,
        env: { pointer: 'bogus', hover: false, anyHover: true },
        media: { pointerCoarse: true, aspectRatio: '1/0' },
      },
      env: null,
      media: undefined,
    },
  ];
  for (let i = 0; i < inputs.length; i += 1) {
    assertParity(inputs[i], `nested shape ${i} first`);
    assertParity(inputs[i], `nested shape ${i} repeat`);
  }

  const throwingFields = ['pointer', 'pointerCoarse', 'hover', 'anyPointer', 'anyHover', 'aspectRatio', 'prefersReducedMotion'];
  for (const field of throwingFields) {
    for (let sourceIndex = 0; sourceIndex < 5; sourceIndex += 1) {
      const sources = [
        { width: 300, height: 200, pointer: 'fine', anyHover: 'hover' },
        { pointer: 'coarse' },
        { hover: 'none' },
        { anyPointer: 'none' },
        { aspectRatio: '2/1' },
      ];
      Object.defineProperty(sources[sourceIndex], field, {
        configurable: true,
        get() { throw new Error(`${field} throws on source ${sourceIndex}`); },
      });
      const opts = { viewport: sources[0], env: sources[3], media: sources[4] };
      if (sourceIndex === 1) opts.viewport.env = sources[1];
      if (sourceIndex === 2) opts.viewport.media = sources[2];
      const label = `throwing ${field} on source ${sourceIndex}`;
      assertParity(opts, `${label} first`);
      assertParity(opts, `${label} repeat`);
    }
  }

  for (const key of ['env', 'media', 'width', 'height']) {
    const viewport = { width: 320, height: 240, pointer: 'coarse', env: { hover: 'none' } };
    Object.defineProperty(viewport, key, {
      configurable: true,
      get() { throw new Error(`${key} getter throws`); },
    });
    const opts = { viewport, env: { pointer: 'fine' }, media: { aspectRatio: '8/5' } };
    assertParity(opts, `viewport.${key} throws first`);
    assertParity(opts, `viewport.${key} throws repeat`);
  }
});

test('M975 raw-field comparison keeps null/null, NaN/NaN and -0/+0 hit identity and misses null -> undefined', () => {
  const nanOptions = { viewport: { width: 800, height: 600, aspectRatio: NaN, pointer: null } };
  const nanFirst = assertParity(nanOptions, 'NaN raw field first');
  for (let i = 0; i < 5; i += 1) {
    assert.strictEqual(normalizeResolverViewport(nanOptions), nanFirst, `NaN/NaN warm hit #${i}`);
  }
  assert.equal(nanFirst.aspectRatio, 800 / 600, 'NaN aspectRatio falls back to width/height');

  const nullOpts = { viewport: { width: 800, height: 600, pointer: null, aspectRatio: null } };
  const nullFirst = assertParity(nullOpts, 'null raw fields first');
  assert.strictEqual(normalizeResolverViewport(nullOpts), nullFirst, 'null/null warm hit identity');
  nullOpts.viewport.pointer = undefined;
  const nullMiss = assertParity(nullOpts, 'null -> undefined raw field miss');
  assert.notStrictEqual(nullMiss, nullFirst, 'null vs undefined raw field must invalidate identity cache');
  assert.strictEqual(normalizeResolverViewport(nullOpts), nullMiss, 'rewarmed identity hit after null -> undefined');
  nullOpts.viewport.pointer = null;
  assert.strictEqual(normalizeResolverViewport(nullOpts), nullFirst, 'restored null reuses value-cache result');

  const zeroOpts = { viewport: { width: 640, height: 480, aspectRatio: 0, pointerCoarse: false } };
  const zeroFirst = assertParity(zeroOpts, 'zero raw fields first');
  assert.strictEqual(normalizeResolverViewport(zeroOpts), zeroFirst, '+0 warm hit');
  zeroOpts.viewport.aspectRatio = -0;
  assert.strictEqual(normalizeResolverViewport(zeroOpts), zeroFirst, '-0 compares equal to +0 via sameRawField === semantics');

  const objectPointer = { toString() { return 'coarse'; } };
  const objectOpts = { viewport: { width: 700, height: 500, pointer: objectPointer } };
  const objectFirst = assertParity(objectOpts, 'object raw field first');
  const objectSecond = assertParity(objectOpts, 'object raw field second');
  assert.notStrictEqual(objectFirst, objectSecond, 'object raw fields stay non-cacheable');
  assert.equal(objectFirst.pointer, 'coarse', 'object pointer resolves through String()');
});

test('M975 identity cache hit is stable and invalidates on in-place scalar, safeArea, media and nested mutations', () => {
  const viewport = {
    width: 390,
    height: 844,
    safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
    pointer: 'fine',
    hover: 'hover',
    env: { anyPointer: 'fine', prefersReducedMotion: 'no-preference' },
    media: { aspectRatio: '9/19', anyHover: 'hover' },
  };
  const opts = { viewport, env: { pointerCoarse: false }, media: { hover: 'hover' } };
  const first = assertParity(opts, 'identity initial');
  for (let i = 0; i < 12; i += 1) {
    assert.strictEqual(normalizeResolverViewport(opts), first, `identity warm hit #${i}`);
  }

  const mutations = [
    ['width', () => { viewport.width = 414; }],
    ['height', () => { viewport.height = 896; }],
    ['safeAreaInsets.top', () => { viewport.safeAreaInsets.top = 59; }],
    ['safeAreaInsetLeft', () => { viewport.safeAreaInsetLeft = 10; }],
    ['pointer', () => { viewport.pointer = 'coarse'; }],
    ['hover', () => { viewport.hover = 'none'; }],
    ['nested env.anyPointer', () => { viewport.env.anyPointer = 'none'; }],
    ['nested env.prefersReducedMotion', () => { viewport.env.prefersReducedMotion = 'reduce'; }],
    ['nested media.aspectRatio', () => { viewport.media.aspectRatio = '1/1'; }],
    ['nested media.anyHover', () => { viewport.media.anyHover = 'none'; }],
    ['opts.env.pointerCoarse', () => { opts.env.pointerCoarse = true; }],
    ['opts.media.hover', () => { opts.media.hover = 'none'; }],
    ['viewport.env replaced', () => { viewport.env = { anyPointer: 'coarse' }; }],
  ];
  let prev = first;
  for (const [label, mutate] of mutations) {
    mutate();
    const next = assertParity(opts, `after ${label} mutation`);
    assert.notStrictEqual(next, prev, `${label} mutation must invalidate identity cache`);
    assert.strictEqual(normalizeResolverViewport(opts), next, `${label} rewarm returns identical result`);
    prev = next;
  }
});

test('M975 warm identity hit reads each raw slot once across all five sources, including throwing getters', () => {
  const counts = Object.create(null);
  const makeGetterSource = (name, values) => {
    const source = {};
    for (const key of Object.keys(values)) {
      Object.defineProperty(source, key, {
        configurable: true,
        enumerable: true,
        get() {
          const id = `${name}.${key}`;
          counts[id] = (counts[id] || 0) + 1;
          return values[key];
        },
      });
    }
    return source;
  };
  const viewport = makeGetterSource('vp', {
    width: 600, height: 400,
    pointer: 'fine', pointerCoarse: undefined, hover: 'hover',
    anyPointer: 'fine', anyHover: 'hover', aspectRatio: '3/2',
    prefersReducedMotion: 'no-preference',
  });
  const nestedEnv = makeGetterSource('vpEnv', { pointer: 'fine' });
  const nestedMedia = makeGetterSource('vpMedia', { hover: 'hover' });
  Object.defineProperty(viewport, 'env', { configurable: true, get() { counts['vp.env'] = (counts['vp.env'] || 0) + 1; return nestedEnv; } });
  Object.defineProperty(viewport, 'media', { configurable: true, get() { counts['vp.media'] = (counts['vp.media'] || 0) + 1; return nestedMedia; } });
  const envSource = makeGetterSource('env', { 'any-pointer': 'fine' });
  const mediaSource = makeGetterSource('media', { aspectRatio: '3/2' });
  const opts = { viewport, env: envSource, media: mediaSource };
  const warm = assertParity(opts, 'getter sources warm');
  const resetCounts = () => { for (const k of Object.keys(counts)) counts[k] = 0; };
  resetCounts();
  assert.strictEqual(normalizeResolverViewport(opts), warm, 'warm getter hit identity');
  // getSafeAreaInsets reads viewport.env (4 edges) plus one raw compare read.
  const safeAreaEnvReads = 4;
  assert.equal(counts['vp.width'], 1, 'width read once');
  assert.equal(counts['vp.height'], 1, 'height read once');
  assert.equal(counts['vp.env'], 1 + safeAreaEnvReads, 'viewport.env read by safe-area probe plus one raw compare read');
  assert.equal(counts['vp.media'], 1, 'viewport.media read once');
  for (const key of ['pointer', 'pointerCoarse', 'hover', 'anyPointer', 'anyHover', 'aspectRatio', 'prefersReducedMotion']) {
    assert.equal(counts[`vp.${key}`], 1, `viewport.${key} read once on hit`);
    assert.equal(counts[`vpEnv.${key}`] || 0, key === 'pointer' ? 1 : 0, `nested env ${key} read count`);
    assert.equal(counts[`vpMedia.${key}`] || 0, key === 'hover' ? 1 : 0, `nested media ${key} read count`);
    assert.equal(counts[`env.${key}`] || 0, key === 'any-pointer' ? 1 : 0, `opts.env ${key} read count`);
    assert.equal(counts[`media.${key}`] || 0, key === 'aspectRatio' ? 1 : 0, `opts.media ${key} read count`);
  }
  assert.equal(counts['vp.pointer-coarse'], undefined, 'kebab alias not read when camel is present');

  let throwingReads = 0;
  const throwingViewport = { width: 610, height: 410, pointer: 'fine' };
  Object.defineProperty(throwingViewport, 'hover', {
    configurable: true,
    get() { throwingReads += 1; throw new Error('hover getter throws'); },
  });
  const throwingOpts = { viewport: throwingViewport };
  const throwingWarm = assertParity(throwingOpts, 'throwing getter warm');
  throwingReads = 0;
  for (let i = 0; i < 4; i += 1) {
    assert.strictEqual(normalizeResolverViewport(throwingOpts), throwingWarm, `throwing getter hit #${i}`);
  }
  assert.equal(throwingReads, 4, 'throwing getter read once per warm hit');
});
