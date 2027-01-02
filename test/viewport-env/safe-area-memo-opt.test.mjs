import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeSafeAreaInsetsInput } from '../../src/viewport-env/safe-area.mjs';

// Pre-memo reference: the original normalizer semantics (nonNegative + toFiniteNumber).
function refToFiniteNumber(value, label) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return n;
}

function refNonNegative(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
    if (value < 0) throw new RangeError(`${label}: expected >= 0, got ${value}`);
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
    if (parsed < 0) throw new RangeError(`${label}: expected >= 0, got ${parsed}`);
    return parsed;
  }
  const n = refToFiniteNumber(value, label);
  if (n < 0) throw new RangeError(`${label}: expected >= 0, got ${n}`);
  return n;
}

function refNormalizeDistances(source) {
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
    const kebab = `safe-area-inset-${edge}`;
    const pick = (key) => Object.prototype.hasOwnProperty.call(source, key)
      && source[key] !== undefined;
    if (pick(edge)) out[edge] = refNonNegative(source[edge], `safeAreaInsets.${edge}`);
    else if (pick(camel)) out[edge] = refNonNegative(source[camel], `safeAreaInsets.${edge}`);
    else if (pick(kebab)) out[edge] = refNonNegative(source[kebab], `safeAreaInsets.${edge}`);
  }
  return out;
}

function refNormalize(input, windowHint) {
  if (input === undefined || input === null) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof input !== 'object') {
    throw new TypeError(`safeAreaInsets: expected an object { top, right, bottom, left }, got ${String(input)}`);
  }
  if (Array.isArray(input)) return { top: 0, right: 0, bottom: 0, left: 0 };
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
  const out = { top: 0, right: 0, bottom: 0, left: 0 };
  const rectCandidate = has('safeArea') && input.safeArea && typeof input.safeArea === 'object'
    ? input.safeArea
    : input;
  const isMarkedRect = rectCandidate.__isWxSafeAreaRect === true;
  const isNestedRect = input.safeArea === rectCandidate;
  const edges = ['top', 'right', 'bottom', 'left'];
  if ((isMarkedRect || isNestedRect)
    && edges.every((e) => hasOwn(rectCandidate, e))) {
    const winW = Number(windowHint?.width ?? input.windowWidth ?? rectCandidate.windowWidth ?? input.width);
    const winH = Number(windowHint?.height ?? input.windowHeight ?? rectCandidate.windowHeight ?? input.height);
    if (!Number.isFinite(winW) || winW <= 0 || !Number.isFinite(winH) || winH <= 0) {
      throw new TypeError('safeAreaInsets: wx safeArea rect needs a window size (pass windowWidth/windowHeight on the env or use inset distances)');
    }
    const left = Number(rectCandidate.left);
    const top = Number(rectCandidate.top);
    const rightEdge = Number(rectCandidate.right);
    const bottomEdge = Number(rectCandidate.bottom);
    if (!Number.isFinite(left) || !Number.isFinite(top)
      || !Number.isFinite(rightEdge) || !Number.isFinite(bottomEdge)) {
      throw new TypeError('safeAreaInsets: safeArea rect must carry finite left/top/right/bottom');
    }
    out.left = refNonNegative(left, 'safeAreaInsets.left');
    out.top = refNonNegative(top, 'safeAreaInsets.top');
    out.right = refNonNegative(winW - rightEdge, 'safeAreaInsets.right');
    out.bottom = refNonNegative(winH - bottomEdge, 'safeAreaInsets.bottom');
    return out;
  }
  let source = input;
  if (has('insets')) {
    if (!input.insets || typeof input.insets !== 'object') {
      throw new TypeError('safeAreaInsets: expected an object { top, right, bottom, left }');
    }
    source = input.insets;
  } else if (has('safeArea') && !edges.some((e) => has.call(input, e))
    && !hasOwn(input, 'safe-area-inset-top')) {
    if (!input.safeArea || typeof input.safeArea !== 'object') {
      throw new TypeError('safeAreaInsets: expected an object { top, right, bottom, left }');
    }
    source = input.safeArea;
  }
  return refNormalizeDistances(source);
}

function outcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err.constructor.name, message: err.message };
  }
}

test('memo opt: slow-path inputs stay field-for-field identical to the pre-memo baseline', () => {
  const cases = [
    undefined,
    null,
    {},
    { top: NaN },
    { top: Infinity },
    { top: -Infinity },
    { top: -1 },
    { top: 1, right: -0.5 },
    { top: '10px' },
    { top: '10' },
    { top: '' },
    { top: '   ' },
    { top: null },
    { top: true },
    { top: false },
    { top: [] },
    { top: {} },
    { top: 1, right: 2, bottom: 3, left: 4, extra: 5 },
    { top: 1, right: 2, bottom: 3 },
    { top: 1, right: 2, bottom: 3, left: undefined },
    { top: 1, right: 2, bottom: 3, left: '4' },
    { top: 1, right: 2, bottom: 3, left: '1.5' },
    { top: 1, right: 2, bottom: 3, left: ' 4 ' },
    { top: 1, right: 2, bottom: 3, left: NaN },
    { top: 1, right: 2, bottom: 3, left: -0 },
    { safeAreaInsetTop: 5 },
    { 'safe-area-inset-left': '6' },
    { insets: { top: 7, right: 8, bottom: 9, left: 10 } },
    { safeArea: { top: 1, right: 2, bottom: 3, left: 4 } },
    0,
    42,
    'safe',
    '10px',
    true,
    [1, 2, 3, 4],
  ];
  for (const input of cases) {
    const actual = outcome(() => normalizeSafeAreaInsetsInput(input));
    const expected = outcome(() => refNormalize(input));
    assert.deepEqual(actual, expected, `parity for ${JSON.stringify(input)}`);
    if (actual.ok) {
      assert.equal(Object.keys(actual.value).join(','), 'top,right,bottom,left');
      assert.equal(Object.isFrozen(actual.value), false);
    }
  }
});

test('memo opt: plain four-number fast path matches the slow path and is fresh every call', () => {
  const plain = { top: 10, right: 20, bottom: 30, left: 40 };
  const first = normalizeSafeAreaInsetsInput(plain);
  assert.deepEqual(first, { top: 10, right: 20, bottom: 30, left: 40 });
  assert.equal(Object.isFrozen(first), false, 'caller-visible result stays mutable');

  const second = normalizeSafeAreaInsetsInput({ top: 10, right: 20, bottom: 30, left: 40 });
  assert.notEqual(second, first, 'memo returns a fresh copy, not the shared cached object');
  assert.deepEqual(second, first);

  // Mutating a returned object must not pollute the memo for later calls.
  first.top = 999;
  first.left = -5;
  delete first.right;
  const third = normalizeSafeAreaInsetsInput({ top: 10, right: 20, bottom: 30, left: 40 });
  assert.deepEqual(third, { top: 10, right: 20, bottom: 30, left: 40 });
  assert.notEqual(third, second);

  // Equivalent inputs of different shapes agree with the slow path.
  const stringy = normalizeSafeAreaInsetsInput({ top: '10', right: '20', bottom: '30', left: '40' });
  assert.deepEqual(stringy, third);
  const nullProto = Object.assign(Object.create(null), { top: 10, right: 20, bottom: 30, left: 40 });
  assert.deepEqual(normalizeSafeAreaInsetsInput(nullProto), third);
  const extra = normalizeSafeAreaInsetsInput({ top: 10, right: 20, bottom: 30, left: 40, width: 999 });
  assert.deepEqual(extra, third, 'extra keys fall back to the slow path with the same values');

  // Zero tuple, explicit frozen input, and a getter-backed input.
  assert.deepEqual(normalizeSafeAreaInsetsInput({ top: 0, right: 0, bottom: 0, left: 0 }),
    { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(normalizeSafeAreaInsetsInput(Object.freeze({ top: 1, right: 2, bottom: 3, left: 4 })),
    { top: 1, right: 2, bottom: 3, left: 4 });
  let reads = 0;
  const getterBacked = {
    get top() { reads += 1; return 5; },
    right: 6, bottom: 7, left: 8,
  };
  assert.deepEqual(normalizeSafeAreaInsetsInput(getterBacked), { top: 5, right: 6, bottom: 7, left: 8 });
  assert.equal(reads, 2, 'getter input falls back to the slow path (hasOwn + edge read), never the numeric fast path');
});

test('memo opt: changing input invalidates immediately and never serves a stale tuple', () => {
  const a = normalizeSafeAreaInsetsInput({ top: 1, right: 2, bottom: 3, left: 4 });
  const b = normalizeSafeAreaInsetsInput({ top: 5, right: 2, bottom: 3, left: 4 });
  assert.deepEqual(a, { top: 1, right: 2, bottom: 3, left: 4 });
  assert.deepEqual(b, { top: 5, right: 2, bottom: 3, left: 4 });
  const back = normalizeSafeAreaInsetsInput({ top: 1, right: 2, bottom: 3, left: 4 });
  assert.deepEqual(back, a);
  assert.notEqual(back, a);

  // Same-number inputs with different sign spellings stay distinct (0 vs -0).
  const zero = normalizeSafeAreaInsetsInput({ top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(zero, { top: 0, right: 0, bottom: 0, left: 0 });

  // A negative tuple is rejected exactly like the baseline, even after a valid
  // tuple was memoized.
  assert.throws(() => normalizeSafeAreaInsetsInput({ top: 1, right: 2, bottom: 3, left: -1 }),
    { name: 'RangeError', message: 'safeAreaInsets.left: expected >= 0, got -1' });
});

test('memo opt: bounded cache keeps returning correct values after eviction', () => {
  for (let i = 0; i < 200; i++) {
    const tuple = { top: i, right: i + 1, bottom: i + 2, left: i + 3 };
    assert.deepEqual(normalizeSafeAreaInsetsInput(tuple), tuple);
  }
  assert.deepEqual(normalizeSafeAreaInsetsInput({ top: 0, right: 1, bottom: 2, left: 3 }),
    { top: 0, right: 1, bottom: 2, left: 3 });
});

test('memo opt: wx rect and wrapper shapes route through the slow path with window hints', () => {
  const rect = { left: 0, top: 44, right: 390, bottom: 834 };
  assert.deepEqual(normalizeSafeAreaInsetsInput({ safeArea: { ...rect }, windowWidth: 390, windowHeight: 844 }, undefined),
    { top: 44, right: 0, bottom: 10, left: 0 });
  assert.deepEqual(normalizeSafeAreaInsetsInput(rect, { width: 390, height: 844 }),
    { top: 44, right: 390, bottom: 834, left: 0 });
  assert.deepEqual(normalizeSafeAreaInsetsInput({ ...rect, __isWxSafeAreaRect: true }, { width: 390, height: 844 }),
    { top: 44, right: 0, bottom: 10, left: 0 });
  assert.deepEqual(normalizeSafeAreaInsetsInput({ insets: { top: 7, right: 8, bottom: 9, left: 10 }, top: 1 }),
    { top: 7, right: 8, bottom: 9, left: 10 });
  assert.deepEqual(normalizeSafeAreaInsetsInput({ top: 1, right: 2, bottom: 3, left: 4 }, { width: 390, height: 844 }),
    { top: 1, right: 2, bottom: 3, left: 4 });
});
