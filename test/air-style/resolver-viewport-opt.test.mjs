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

test('M953 pointer/hover/reducedMotion fast-path string values match uncached reference (canonical, case, whitespace, non-strings)', () => {
  const values = [
    'fine', 'coarse', 'none', 'hover', 'reduce', 'no-preference',
    'FINE', 'COARSE', 'NONE', 'HOVER', 'REDUCE', 'No-Preference',
    ' fine ', ' hover', 'none\t', '\nreduce\r\n', '  CoArSe  ', '   ',
    '', 'sometimes', 'auto', '0', '1', 'true', 'false', ' reduce x ',
    new String('fine'), new String(' HOVER '),
    0, 1, -1, NaN, Infinity, true, false, null, undefined,
    { toString() { return ' coarse '; } },
  ];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    const cases = [
      { viewport: { width: 800, height: 600, pointer: value, hover: value, anyPointer: value, anyHover: value, prefersReducedMotion: value } },
      { viewport: { width: 800, height: 600 }, media: { pointer: value, hover: value, anyPointer: value, anyHover: value, prefersReducedMotion: value } },
      { viewport: { width: 800, height: 600 }, env: { pointerCoarse: value, reducedMotion: value } },
    ];
    for (let c = 0; c < cases.length; c += 1) {
      assertParity(cases[c], `value index ${i} shape ${c} first`);
      assertParity(cases[c], `value index ${i} shape ${c} repeat`);
    }
  }
});

test('M953 media field camel/kebab resolution, single getter read per slot on warm cache hit, and throw swallowing', () => {
  assertParity({ viewport: { width: 100, height: 200, anyPointer: 'coarse', 'any-pointer': 'fine' } }, 'camel wins over kebab');
  assertParity({ viewport: { width: 100, height: 200, anyPointer: undefined, 'any-pointer': 'coarse' } }, 'undefined camel falls back to kebab');
  assertParity({ viewport: { width: 100, height: 200, anyPointer: null, 'any-pointer': 'coarse' } }, 'null camel wins over kebab');
  assertParity({ viewport: { width: 100, height: 200, pointer: undefined, 'pointer-coarse': true } }, 'pointerCoarse fallback');

  const throwingCamel = { width: 100, height: 200, 'any-pointer': 'coarse' };
  Object.defineProperty(throwingCamel, 'anyPointer', {
    get() { throw new Error('camel getter throws'); },
  });
  const outThrowingCamel = assertParity({ viewport: throwingCamel }, 'camel throw swallowed without kebab fallback');
  assert.equal(outThrowingCamel.anyPointer, 'fine');

  const throwingKebab = { width: 100, height: 200, anyPointer: undefined };
  Object.defineProperty(throwingKebab, 'any-pointer', {
    get() { throw new Error('kebab getter throws'); },
  });
  assertParity({ viewport: throwingKebab }, 'kebab throw swallowed');

  const readCounts = Object.create(null);
  const viewport = { width: 640, height: 480 };
  const keys = [
    ['pointer', 'pointer'], ['pointerCoarse', 'pointer-coarse'], ['hover', 'hover'],
    ['anyPointer', 'any-pointer'], ['anyHover', 'any-hover'], ['aspectRatio', 'aspect-ratio'],
  ];
  const valuesByKey = {
    pointer: 'fine', pointerCoarse: undefined, hover: 'hover',
    anyPointer: 'fine', anyHover: 'hover', aspectRatio: '16/9',
    'pointer-coarse': undefined, 'any-pointer': 'fine', 'any-hover': 'hover', 'aspect-ratio': '16/9',
  };
  for (const [camel, kebab] of keys) {
    const names = camel === kebab ? [camel] : [camel, kebab];
    for (const name of names) {
      Object.defineProperty(viewport, name, {
        configurable: true,
        get() {
          readCounts[name] = (readCounts[name] || 0) + 1;
          return valuesByKey[name];
        },
      });
    }
  }
  let motionReads = 0;
  Object.defineProperty(viewport, 'prefersReducedMotion', {
    get() { motionReads += 1; return 'reduce'; },
  });
  const opts = { viewport };
  const warm = normalizeResolverViewport(opts);
  assertParity(opts, 'getter viewport warm');
  for (const k of Object.keys(readCounts)) readCounts[k] = 0;
  motionReads = 0;
  normalizeResolverViewport({ viewport: { width: 641, height: 481, pointer: 'fine' } });
  const freshGetterViewport = { width: 642, height: 482 };
  for (const [camel] of keys) {
    Object.defineProperty(freshGetterViewport, camel, {
      configurable: true,
      get() {
        readCounts[camel] = (readCounts[camel] || 0) + 1;
        return valuesByKey[camel];
      },
    });
  }
  Object.defineProperty(freshGetterViewport, 'prefersReducedMotion', {
    get() { motionReads += 1; return 'reduce'; },
  });
  normalizeResolverViewport({ viewport: freshGetterViewport });
  assert.equal(readCounts.pointer, 1, 'pointer read once on cold fill');
  assert.equal(motionReads, 1, 'prefersReducedMotion read once on cold fill');

  for (const k of Object.keys(readCounts)) readCounts[k] = 0;
  motionReads = 0;
  for (let i = 0; i < 10; i += 1) {
    assert.strictEqual(normalizeResolverViewport(opts), warm, 'warm identity hit returns identical frozen result');
  }
  assert.equal(readCounts.pointer, 10, 'pointer getter read once per cache-hit call');
  assert.equal(readCounts.hover, 10, 'hover getter read once per cache-hit call');
  assert.equal(readCounts.anyPointer, 10, 'anyPointer getter read once per cache-hit call');
  assert.equal(readCounts['any-pointer'] || 0, 0, 'kebab not read when camel is defined');
  assert.equal(motionReads, 10, 'prefersReducedMotion getter read once per cache-hit call');
});

test('M953 identity cache hit identity and invalidation on scalar, safe-area, media and nested env mutations', () => {
  const viewport = {
    width: 390,
    height: 844,
    safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 },
    pointer: 'fine',
    hover: 'hover',
    media: { prefersReducedMotion: 'no-preference' },
    env: { anyHover: 'hover' },
  };
  const opts = { viewport, env: { aspectRatio: '16/9' }, media: { anyPointer: 'fine' } };
  const first = assertParity(opts, 'initial');
  for (let i = 0; i < 20; i += 1) {
    assert.strictEqual(normalizeResolverViewport(opts), first, `identity cache hit #${i}`);
  }

  viewport.width = '500';
  assertParity(opts, 'after width string mutation');
  viewport.height = 700;
  assertParity(opts, 'after height mutation');
  viewport.safeAreaInsets.top = 20;
  assertParity(opts, 'after safeAreaInsets.top mutation');
  viewport.safeAreaInsetLeft = 12;
  assertParity(opts, 'after safeAreaInsetLeft mutation');
  viewport['safe-area-inset-right'] = 9;
  assertParity(opts, 'after safe-area-inset-right mutation');
  viewport.pointer = ' coarse ';
  assertParity(opts, 'after padded pointer mutation');
  viewport.hover = 'NONE';
  assertParity(opts, 'after uppercase hover mutation');
  viewport.pointer = undefined;
  viewport.pointerCoarse = true;
  assertParity(opts, 'after pointerCoarse=true mutation');
  viewport.media.prefersReducedMotion = ' REDUCE ';
  assertParity(opts, 'after nested media prefersReducedMotion mutation');
  viewport.env.anyHover = 'none';
  assertParity(opts, 'after nested env anyHover mutation');
  opts.env.aspectRatio = '4/3';
  assertParity(opts, 'after opts.env aspectRatio mutation');
  opts.media.anyPointer = 'none';
  assertParity(opts, 'after opts.media anyPointer mutation');
  viewport.env = null;
  assertParity(opts, 'after viewport.env replaced with null');

  const hostileSafeArea = { width: 200, height: 300, safeArea: { top: -5, right: '8', bottom: NaN, left: '12' } };
  assertParity({ viewport: hostileSafeArea }, 'negative/NaN/string safeArea values');
  Object.defineProperty(hostileSafeArea, 'safeArea', {
    get() { throw new Error('safeArea getter throws'); },
  });
  assertParity({ viewport: hostileSafeArea }, 'throwing safeArea getter swallowed');
});

test('M953 non-cacheable raw fields never serve stale cached results', () => {
  let toggle = 0;
  const statefulPointer = {
    toString() {
      toggle += 1;
      return toggle % 2 === 1 ? 'fine' : 'coarse';
    },
  };
  const input = { viewport: { width: 700, height: 500, pointer: statefulPointer } };
  for (let i = 0; i < 12; i += 1) {
    toggle = 0;
    const expected = referenceNormalizeResolverViewport(input);
    toggle = 0;
    const actual = normalizeResolverViewport(input);
    assert.deepEqual(actual, expected, `stateful pointer round ${i}`);
  }
});

test('M953 null media fields keep identity cache warm hit and read null-returning getters at most once per call', () => {
  const options = {
    viewport: {
      width: 800,
      height: 600,
      pointer: null,
      aspectRatio: null,
      env: { 'prefers-reduced-motion': null },
    },
  };
  const first = normalizeResolverViewport(options);
  assertParity(options, 'null media fields first call');
  for (let i = 0; i < 5; i += 1) {
    const out = normalizeResolverViewport(options);
    assert.strictEqual(out, first, `null fields warm call #${i} returns identical identityEntry.result`);
  }

  let pointerReads = 0;
  let aspectReads = 0;
  const getterVp = { width: 810, height: 610 };
  Object.defineProperty(getterVp, 'pointer', {
    configurable: true,
    get() { pointerReads += 1; return null; },
  });
  Object.defineProperty(getterVp, 'aspectRatio', {
    configurable: true,
    get() { aspectReads += 1; return null; },
  });
  const getterOpts = { viewport: getterVp };
  const warm = normalizeResolverViewport(getterOpts);
  assertParity(getterOpts, 'null-returning getters first warm check');
  for (const expected of [warm]) {
    pointerReads = 0;
    aspectReads = 0;
    for (let i = 0; i < 5; i += 1) {
      assert.strictEqual(normalizeResolverViewport(getterOpts), expected, `getter null warm call #${i}`);
    }
  }
  assert.equal(pointerReads <= 5, true, `pointer getter read ${pointerReads} times across 5 warm calls (max 1 per call)`);
  assert.equal(aspectReads <= 5, true, `aspectRatio getter read ${aspectReads} times across 5 warm calls (max 1 per call)`);
  assert.equal(pointerReads, 5, 'pointer getter read exactly once per warm hit');
  assert.equal(aspectReads, 5, 'aspectRatio getter read exactly once per warm hit');
});
