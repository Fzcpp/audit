import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveRadiusLength,
  expandBorderRadiusValues,
  cornerRadiusPair,
  overlapScaleFactor,
  scaleCornerRadiiForOverlap,
  pointInRoundedRect,
} from '../../src/air-contracts/border-radius-geom.mjs';

const EPS = 1e-6;

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function assertApprox(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, label);
    return;
  }
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', label);
    assert.ok(Math.abs(actual - expected) <= EPS, `${label}: ${actual} vs ${expected}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), label);
    assert.equal(actual.length, expected.length, label);
    for (let i = 0; i < expected.length; i += 1) {
      assertApprox(actual[i], expected[i], `${label}[${i}]`);
    }
    return;
  }
  assert.equal(actual, expected, label);
}

function refFiniteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function refClampCornerPair(pair) {
  if (!pair || typeof pair.length !== 'number' || pair.length < 2) return null;
  const rx = refFiniteOrNull(pair[0]);
  const ry = refFiniteOrNull(pair[1]);
  if (rx === null || ry === null) return null;
  return [rx > 0 ? rx : 0, ry > 0 ? ry : 0];
}

function refOverlapScaleFactor(radii, width, height) {
  if (!Array.isArray(radii) || radii.length !== 4) return null;
  const w = refFiniteOrNull(width);
  const h = refFiniteOrNull(height);
  if (w === null || h === null || w < 0 || h < 0) return null;
  const c = radii.map(refClampCornerPair);
  if (c.some((p) => p === null)) return null;
  let f = 1;
  const sums = [
    [w, c[0][0] + c[1][0]],
    [w, c[3][0] + c[2][0]],
    [h, c[0][1] + c[3][1]],
    [h, c[1][1] + c[2][1]],
  ];
  for (const [edge, sum] of sums) {
    if (sum > 0) {
      const ratio = edge / sum;
      if (ratio < f) f = ratio;
    }
  }
  return f;
}

function refScaleCornerRadiiForOverlap(radii, width, height) {
  const f = refOverlapScaleFactor(radii, width, height);
  if (f === null) return null;
  const out = [];
  for (const pair of radii) {
    const [rx, ry] = refClampCornerPair(pair);
    out.push([rx * f, ry * f]);
  }
  return out;
}

function refSanitizedRadius(pair) {
  if (!pair || typeof pair.length !== 'number' || pair.length < 2) return [0, 0];
  const rx = refFiniteOrNull(pair[0]);
  const ry = refFiniteOrNull(pair[1]);
  return [rx !== null && rx > 0 ? rx : 0, ry !== null && ry > 0 ? ry : 0];
}

function refPointInRoundedRect(px, py, rect, radii, options) {
  const x = refFiniteOrNull(rect && typeof rect === 'object' ? (rect.x ?? rect.left) : undefined);
  const y = refFiniteOrNull(rect && typeof rect === 'object' ? (rect.y ?? rect.top) : undefined);
  const w = refFiniteOrNull(rect && typeof rect === 'object' ? (rect.width ?? rect.w) : undefined);
  const h = refFiniteOrNull(rect && typeof rect === 'object' ? (rect.height ?? rect.h) : undefined);
  if (x === null || y === null || w === null || h === null) return false;
  if (typeof px !== 'number' || !Number.isFinite(px)) return false;
  if (typeof py !== 'number' || !Number.isFinite(py)) return false;
  if (!(w > 0) || !(h > 0)) return false;
  const inclusive = !!options && typeof options === 'object' && options.boundary === 'inclusive';
  const x1 = x + w;
  const y1 = y + h;
  if (inclusive) {
    if (px < x || px > x1 || py < y || py > y1) return false;
  } else if (px < x || px >= x1 || py < y || py >= y1) {
    return false;
  }
  if (!Array.isArray(radii) || radii.length !== 4) return true;
  const corners = [
    { r: refSanitizedRadius(radii[0]), ex: x, ey: y, right: false, bottom: false },
    { r: refSanitizedRadius(radii[1]), ex: x1, ey: y, right: true, bottom: false },
    { r: refSanitizedRadius(radii[2]), ex: x1, ey: y1, right: true, bottom: true },
    { r: refSanitizedRadius(radii[3]), ex: x, ey: y1, right: false, bottom: true },
  ];
  for (const corner of corners) {
    const rx = corner.r[0];
    const ry = corner.r[1];
    if (!(rx > 0) || !(ry > 0)) continue;
    const inX = corner.right ? px > corner.ex - rx : px < corner.ex + rx;
    const inY = corner.bottom ? py > corner.ey - ry : py < corner.ey + ry;
    if (!inX || !inY) continue;
    const dx = (px - (corner.right ? corner.ex - rx : corner.ex + rx)) / rx;
    const dy = (py - (corner.bottom ? corner.ey - ry : corner.ey + ry)) / ry;
    return dx * dx + dy * dy <= 1;
  }
  return true;
}

function refExpandTrbl(tokens) {
  if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
  if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
  if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
  return tokens.slice(0, 4);
}

function refSplitTokenList(text) {
  return text.trim().split(/\s+/).filter(Boolean);
}

function refExpand(input, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const width = refFiniteOrNull(opts.width) ?? 0;
  const height = refFiniteOrNull(opts.height) ?? 0;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return [[input, input], [input, input], [input, input], [input, input]];
  }
  let hTokens;
  let vTokens;
  if (typeof input === 'string') {
    const text = input.trim();
    if (text === '') return null;
    const slashParts = text.split('/');
    if (slashParts.length > 2) return null;
    hTokens = refSplitTokenList(slashParts[0]);
    if (hTokens.length < 1 || hTokens.length > 4) return null;
    vTokens = slashParts.length === 2 ? refSplitTokenList(slashParts[1]) : hTokens;
    if (vTokens.length < 1 || vTokens.length > 4) return null;
  } else if (Array.isArray(input)) {
    const slashAt = input.indexOf('/');
    if (slashAt >= 0) {
      if (input.indexOf('/', slashAt + 1) >= 0) return null;
      hTokens = input.slice(0, slashAt);
      vTokens = input.slice(slashAt + 1);
    } else {
      hTokens = input;
      vTokens = input;
    }
    if (hTokens.length < 1 || hTokens.length > 4) return null;
    if (vTokens === input) {
      vTokens = hTokens;
    } else if (vTokens.length < 1 || vTokens.length > 4) {
      return null;
    }
  } else {
    return null;
  }
  const hx = refExpandTrbl(hTokens);
  const vy = refExpandTrbl(vTokens);
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const rx = resolveRadiusLength(hx[i], width, opts);
    const ry = resolveRadiusLength(vy[i], height, opts);
    if (rx === null || ry === null) return null;
    out.push([rx, ry]);
  }
  return out;
}

function refCornerRadiusPair(value, width, height, options) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? [value, value] : [0, 0];
  }
  if (typeof value !== 'string') return [0, 0];
  const tokens = value.trim().split(/[\s/]+/).filter(Boolean);
  if (tokens.length === 0) return [0, 0];
  const rx = resolveRadiusLength(tokens[0], width, options);
  if (rx === null) return [0, 0];
  if (tokens.length === 1) return [rx, rx];
  const ry = resolveRadiusLength(tokens[1], height, options);
  return [rx, ry === null ? rx : ry];
}

test('overlapScaleFactor matches reference across sampled boxes and radii', () => {
  const rng = makeRng(0x714);
  const pool = [-8, 0, 2, 10, 25, 60, 150];
  for (let iter = 0; iter < 400; iter += 1) {
    const radii = [];
    for (let i = 0; i < 4; i += 1) {
      radii.push([pool[Math.floor(rng() * pool.length)], pool[Math.floor(rng() * pool.length)]]);
    }
    const width = rng() * 300;
    const height = rng() * 300;
    assertApprox(
      overlapScaleFactor(radii, width, height),
      refOverlapScaleFactor(radii, width, height),
      `overlap #${iter}`,
    );
    assertApprox(
      scaleCornerRadiiForOverlap(radii, width, height),
      refScaleCornerRadiiForOverlap(radii, width, height),
      `scale #${iter}`,
    );
  }
});

test('overlapScaleFactor null and edge cases', () => {
  const bad = [
    null,
    undefined,
    [],
    [[1, 1], [1, 1], [1, 1]],
    [[1, 1], null, [1, 1], [1, 1]],
    [[1, 1], [1], [1, 1], [1, 1]],
    [[1, NaN], [1, 1], [1, 1], [1, 1]],
    [[1, Infinity], [1, 1], [1, 1], [1, 1]],
  ];
  for (const radii of bad) assert.equal(overlapScaleFactor(radii, 100, 100), null);
  const good = [[1, 1], [1, 1], [1, 1], [1, 1]];
  assert.equal(overlapScaleFactor(good, -1, 100), null);
  assert.equal(overlapScaleFactor(good, 100, NaN), null);
  assert.equal(overlapScaleFactor(good, '100', 100), null);
  assert.equal(overlapScaleFactor(good, 100, 100), 1);
  assert.equal(overlapScaleFactor([[10, 10], [10, 10], [10, 10], [10, 10]], 15, 15), 0.75);
  assertApprox(
    overlapScaleFactor([[-5, 10], [10, 10], [10, 10], [10, 10]], 15, 30),
    0.75,
    'negative components clamp to zero',
  );
});

test('scaleCornerRadiiForOverlap returns fresh scaled pairs without mutating input', () => {
  const radii = Object.freeze([
    Object.freeze([10, 10]),
    Object.freeze([10, 10]),
    Object.freeze([10, 10]),
    Object.freeze([10, 10]),
  ]);
  const out = scaleCornerRadiiForOverlap(radii, 15, 15);
  assertApprox(out, [[7.5, 7.5], [7.5, 7.5], [7.5, 7.5], [7.5, 7.5]], 'uniform scale');
  assert.notEqual(out, radii);
  for (let i = 0; i < 4; i += 1) {
    assert.notEqual(out[i], radii[i]);
    assert.notEqual(out[i], out[(i + 1) % 4]);
  }
  out[0][0] = 999;
  assertApprox(
    scaleCornerRadiiForOverlap(radii, 15, 15),
    [[7.5, 7.5], [7.5, 7.5], [7.5, 7.5], [7.5, 7.5]],
    'fresh after mutation',
  );
  assert.equal(scaleCornerRadiiForOverlap(null, 10, 10), null);
  assert.equal(scaleCornerRadiiForOverlap(radii, -1, 10), null);
  assertApprox(
    scaleCornerRadiiForOverlap([[-5, 4], [10, 10], [10, 10], [10, 10]], 15, 30),
    [[0, 3], [7.5, 7.5], [7.5, 7.5], [7.5, 7.5]],
    'negative clamp scale',
  );
});

test('pointInRoundedRect matches reference on sampled points and radii', () => {
  const rng = makeRng(71407);
  const rects = [
    { x: 0, y: 0, width: 100, height: 60 },
    { x: -10, y: 5, width: 40, height: 40 },
    { left: 2, top: 3, width: 30, height: 80 },
  ];
  const radiiSets = [
    null,
    [[20, 10], [15, 5], [0, 0], [30, 30]],
    [[-4, 5], [2, -1], [8, 8], [6, 3]],
    [[20, 20], [20, 20], [20, 20], [20, 20]],
  ];
  const boundaries = [undefined, { boundary: 'inclusive' }, { boundary: 'half-open' }, {}];
  for (const rect of rects) {
    const rx = rect.x ?? rect.left;
    const ry = rect.y ?? rect.top;
    for (const radii of radiiSets) {
      for (const options of boundaries) {
        for (let iter = 0; iter < 120; iter += 1) {
          const px = rx - 5 + rng() * (rect.width + 10);
          const py = ry - 5 + rng() * (rect.height + 10);
          assert.equal(
            pointInRoundedRect(px, py, rect, radii, options),
            refPointInRoundedRect(px, py, rect, radii, options),
            `point (${px}, ${py})`,
          );
        }
      }
    }
  }
});

test('pointInRoundedRect boundary and ellipse corner behavior', () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 };
  const radii = Object.freeze([
    Object.freeze([20, 20]),
    Object.freeze([20, 20]),
    Object.freeze([20, 20]),
    Object.freeze([20, 20]),
  ]);
  assert.equal(pointInRoundedRect(20, 0, rect, radii), true);
  assert.equal(pointInRoundedRect(20, -0.0001, rect, radii), false);
  assert.equal(pointInRoundedRect(0, 0, rect, radii), false);
  assert.equal(pointInRoundedRect(0, 0, rect, radii, { boundary: 'inclusive' }), false);
  assert.equal(pointInRoundedRect(10, 10, rect, radii), true);
  assert.equal(pointInRoundedRect(1, 1, rect, radii), false);
  assert.equal(pointInRoundedRect(50, 50, rect, radii), true);
  assert.equal(pointInRoundedRect(100, 50, rect, radii), false);
  assert.equal(pointInRoundedRect(100, 50, rect, radii, { boundary: 'inclusive' }), true);
  assert.equal(pointInRoundedRect(100, 0, rect, radii, { boundary: 'inclusive' }), false);
  assert.equal(pointInRoundedRect(0, 0, rect, null), true);
  assert.equal(pointInRoundedRect(100, 50, rect, null, { boundary: 'inclusive' }), true);
  assert.equal(pointInRoundedRect(50, 50, { x: 0, y: 0, width: 0, height: 100 }, radii), false);
  assert.equal(pointInRoundedRect(NaN, 50, rect, radii), false);
  assert.equal(pointInRoundedRect(50, 50, null, radii), false);
  const sharp = Object.freeze([
    Object.freeze([0, 0]),
    Object.freeze([-5, 10]),
    Object.freeze([0, 0]),
    Object.freeze([0, 0]),
  ]);
  assert.equal(pointInRoundedRect(0, 0, rect, sharp), true);
  assert.equal(pointInRoundedRect(0, 50, rect, sharp), true);
  assert.equal(pointInRoundedRect(99.999, 0.001, rect, sharp), true);
});

test('cornerRadiusPair preserves semantics and fresh return', () => {
  const values = [
    0, 5, 12.5, -1, NaN, Infinity, null, undefined, '', '   ', '8px', ' 8px ',
    '8px 4px', '8px/4px', '8px / 4px', '/', '8px /', '/ 4px', '8px bad', 'bad',
    '50%', '50% 25%', '2em', '2rem', '2em 3rem', { length: 2 },
  ];
  const opts = { fontSize: 20, rootFontSize: 40 };
  for (const value of values) {
    const actual = cornerRadiusPair(value, 200, 100, opts);
    const expected = refCornerRadiusPair(value, 200, 100, opts);
    assertApprox(actual, expected, `corner ${String(value)}`);
  }
  const a = cornerRadiusPair(4, 10, 10);
  const b = cornerRadiusPair(4, 10, 10);
  assert.notEqual(a, b);
  a[0] = 99;
  assert.deepEqual(b, [4, 4]);
  assert.notEqual(cornerRadiusPair('8px', 10, 10), cornerRadiusPair('8px', 10, 10));
  assert.deepEqual(cornerRadiusPair('8px', 10, 10), [8, 8]);
  assert.deepEqual(cornerRadiusPair(' 8px ', 10, 10), [8, 8]);
  assert.deepEqual(cornerRadiusPair('8px 4px', 10, 10), [8, 4]);
  assert.deepEqual(cornerRadiusPair('8px/4px', 10, 10), [8, 4]);
  assert.deepEqual(cornerRadiusPair('8px bad', 10, 10), [8, 8]);
  assert.deepEqual(cornerRadiusPair('50% 25%', 200, 100), [100, 25]);
  assert.deepEqual(cornerRadiusPair('', 10, 10), [0, 0]);
  assert.deepEqual(cornerRadiusPair('/', 10, 10), [0, 0]);
  assert.deepEqual(cornerRadiusPair(-1, 10, 10), [0, 0]);
});

test('expandBorderRadiusValues matches reference across token and option matrices', () => {
  const optionsList = [
    undefined,
    {},
    { width: 200, height: 100, fontSize: 20, rootFontSize: 40 },
    { width: 80, height: 60, fontSize: 0, rootFontSize: -1 },
    { width: 'bad', height: NaN, fontSize: 'bad' },
  ];
  const inputs = [
    0, 5, 12.5, -1, NaN, Infinity,
    '5px', ' 10px 20px ', '1px 2px 3px 4px', '10px 20px / 5px 6px', '10% 20% / 30% 40%',
    '1em 2rem', '10px / 20px 30px 40px 50px', '10px / 20px / 30px', '', '   ', 'calc(10px)',
    '-5px', '10px / ', '/ 10px', 'not-a-length', '.5px', '5.px', '/', '10px/5px/2px',
    '10px / 20%', '2em / 1rem', 16,
    [], ['1px'], ['1px', '2px', '3px', '4px'], ['1px', '2px', '/', '3px', '4px'],
    ['1px', '2px', '3px', '4px', '5px'], ['1px', '/', '2px', '3px', '4px', '5px'],
    ['1px', '/', '2px', '/', '3px'], ['1px', 2, '3px'], ['/'], ['1px', '/'],
    null, undefined, {}, true, { length: 4 },
  ];
  for (const options of optionsList) {
    for (const input of inputs) {
      const expected = refExpand(input, options);
      const actual = expandBorderRadiusValues(input, options);
      assertApprox(actual, expected, `expand ${JSON.stringify(input)}`);
    }
  }
});

test('expandBorderRadiusValues returns fresh arrays and handles TRBL expansion', () => {
  assertApprox(expandBorderRadiusValues(5), [[5, 5], [5, 5], [5, 5], [5, 5]], 'number');
  assertApprox(
    expandBorderRadiusValues('10px 20px 30px 40px'),
    [[10, 10], [20, 20], [30, 30], [40, 40]],
    'four tokens',
  );
  assertApprox(expandBorderRadiusValues('1px 2px 3px'), [[1, 1], [2, 2], [3, 3], [2, 2]], 'three tokens');
  assertApprox(
    expandBorderRadiusValues('10px 20px / 5px'),
    [[10, 5], [20, 5], [10, 5], [20, 5]],
    'slash',
  );
  assertApprox(
    expandBorderRadiusValues('10% 20% / 5% 10%', { width: 200, height: 100 }),
    [[20, 5], [40, 10], [20, 5], [40, 10]],
    'percent',
  );
  assertApprox(
    expandBorderRadiusValues('1em 2rem', { fontSize: 10, rootFontSize: 20 }),
    [[10, 10], [40, 40], [10, 10], [40, 40]],
    'em/rem',
  );
  assertApprox(
    expandBorderRadiusValues(['1px', '2px', '/', '3px', '4px']),
    [[1, 3], [2, 4], [1, 3], [2, 4]],
    'array slash',
  );
  assert.equal(expandBorderRadiusValues('10px 20px 30px 40px 50px'), null);
  assert.equal(expandBorderRadiusValues('10px / 20px / 30px'), null);
  assert.equal(expandBorderRadiusValues('-5px'), null);
  assert.equal(expandBorderRadiusValues('calc(10px)'), null);
  const a = expandBorderRadiusValues(7);
  const b = expandBorderRadiusValues(7);
  assert.notEqual(a, b);
  for (let i = 0; i < 4; i += 1) {
    assert.notEqual(a[i], b[i]);
    assert.notEqual(a[i], a[(i + 1) % 4]);
  }
  a[0][0] = 123;
  assertApprox(b, [[7, 7], [7, 7], [7, 7], [7, 7]], 'fresh after mutation');
  const c = expandBorderRadiusValues('8px');
  c[0][0] = 1;
  assertApprox(expandBorderRadiusValues('8px'), [[8, 8], [8, 8], [8, 8], [8, 8]], 'fresh string result');
});
