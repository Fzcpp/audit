import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCssTransformList,
  computeCssTransformMatrix,
  composeCssTransformMatrix,
  parseCssTransformOrigin,
  readCssStyleTransform,
} from '../../src/air-contracts/transform-parse.mjs';

// Inline uncached reference mirroring transform-parse.mjs's origin parsing so the
// memoized export can be diffed against a cold recomputation on every call.

function cleanZero(value) {
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

const LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i;

function finiteNumberValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function refBoxDims(box) {
  let width = 0;
  let height = 0;
  if (box && typeof box === 'object') {
    const rawW = finiteNumberValue(box.width);
    const fallbackW = rawW !== null ? rawW : finiteNumberValue(box.w);
    const rawH = finiteNumberValue(box.height);
    const fallbackH = rawH !== null ? rawH : finiteNumberValue(box.h);
    if (fallbackW !== null && fallbackW >= 0) width = fallbackW;
    if (fallbackH !== null && fallbackH >= 0) height = fallbackH;
  }
  return { width, height };
}

function refOriginToken(token, axis, width, height) {
  if (typeof token === 'number') return Number.isFinite(token) ? token : null;
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (t === '') return null;
  if (t === 'center') return axis === 'x' ? width / 2 : height / 2;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return width;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return height;
  }
  const m = LENGTH_TOKEN_RE.exec(t);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit === 'px') return value;
  if (unit === '%') return axis === 'x' ? (value * width) / 100 : (value * height) / 100;
  return null;
}

function refOriginInner(raw, width, height) {
  const centerResult = () => ({ x: cleanZero(width / 2), y: cleanZero(height / 2) });
  if (raw === null || raw === undefined) return centerResult();
  let xRaw;
  let yRaw;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 0) return centerResult();
    xRaw = raw[0];
    yRaw = raw.length > 1 ? raw[1] : undefined;
  } else if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return centerResult();
    if (tokens.length === 1) {
      xRaw = tokens[0];
      yRaw = undefined;
    } else {
      const first = tokens[0].toLowerCase();
      const second = tokens[1].toLowerCase();
      const isH = (t) => t === 'left' || t === 'right';
      const isV = (t) => t === 'top' || t === 'bottom';
      if ((isV(first) && !isV(second)) || (isH(second) && !isH(first))) {
        xRaw = tokens[1];
        yRaw = tokens[0];
      } else {
        xRaw = tokens[0];
        yRaw = tokens[1];
      }
    }
  } else if (typeof raw === 'object') {
    const rx = raw.x;
    const ry = raw.y;
    if (rx === undefined && ry === undefined) return centerResult();
    xRaw = rx;
    yRaw = ry;
  } else {
    return centerResult();
  }
  if (yRaw === undefined && typeof xRaw === 'string') {
    const t = xRaw.trim().toLowerCase();
    if (t === 'top' || t === 'bottom') {
      yRaw = xRaw;
      xRaw = undefined;
    }
  }
  const rx = xRaw === undefined ? null : refOriginToken(xRaw, 'x', width, height);
  const ry = yRaw === undefined ? null : refOriginToken(yRaw, 'y', width, height);
  return {
    x: cleanZero(rx === null ? width / 2 : rx),
    y: cleanZero(ry === null ? height / 2 : ry),
  };
}

function referenceParseOrigin(raw, box) {
  try {
    const dims = refBoxDims(box);
    return refOriginInner(raw, dims.width, dims.height);
  } catch {
    return { x: 0, y: 0 };
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LENGTH_UNITS = ['px', '%', 'em', 'rem', 'pt', 'vw'];
const KEYWORDS_X = ['left', 'center', 'right', '50%', '-10%', '0', '12px', '1.5em', 'bogus'];
const KEYWORDS_Y = ['top', 'center', 'bottom', '25%', '-30%', '10px', '2em', 'auto'];
const SEPARATORS = [' ', '  ', '\t', ',', ', ', ' , ', ' ,'];

function randomOrigin(rand) {
  const kind = rand();
  if (kind < 0.05) return '';
  if (kind < 0.1) return '   ';
  if (kind < 0.15) return null;
  if (kind < 0.18) return undefined;
  const tokens = [];
  const n = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < n; i += 1) {
    if (rand() < 0.6) {
      const pool = i === 0 ? KEYWORDS_X : KEYWORDS_Y;
      tokens.push(pool[Math.floor(rand() * pool.length)]);
    } else {
      const v = (rand() * 200 - 50).toFixed(2);
      const u = LENGTH_UNITS[Math.floor(rand() * LENGTH_UNITS.length)];
      tokens.push(`${v}${u}`);
    }
  }
  const sep = SEPARATORS[Math.floor(rand() * SEPARATORS.length)];
  const lead = rand() < 0.3 ? ' ' : '';
  const trail = rand() < 0.3 ? '  ' : '';
  return `${lead}${tokens.join(sep)}${trail}`;
}

const BOXES = [
  null,
  undefined,
  { width: 200, height: 100 },
  { width: 137.5, height: 63.25, x: 10, y: 20 },
  { width: 0, height: 0 },
  { width: -10, height: 50 },
  { w: 80, h: 40 },
  { width: 300 },
];

test('parseCssTransformOrigin memo matches uncached reference across edge and random inputs', () => {
  const rand = mulberry32(916001);
  const edgeInputs = [
    'left top', 'top left', 'right bottom', 'bottom right', 'center', 'center center',
    'top', 'bottom', 'left', 'right', '50% 50%', '50%', '10px 20px', '10px 20px 30px',
    'left 20% top 30px', '10em 2rem', 'calc(10px + 5%) 20px', '1px, 2px', '  RIGHT   BOTTOM  ',
    [10, 20], [10], { x: 5, y: 7 }, { x: 5 }, {}, 42, true,
  ];
  for (const raw of edgeInputs) {
    for (const box of BOXES) {
      assert.deepEqual(
        parseCssTransformOrigin(raw, box),
        referenceParseOrigin(raw, box),
        `${JSON.stringify(raw)} ${JSON.stringify(box)}`,
      );
    }
  }
  for (let i = 0; i < 3000; i += 1) {
    const raw = randomOrigin(rand);
    const box = BOXES[Math.floor(rand() * BOXES.length)];
    assert.deepEqual(
      parseCssTransformOrigin(raw, box),
      referenceParseOrigin(raw, box),
      `${JSON.stringify(raw)} ${JSON.stringify(box)}`,
    );
  }
});

test('parseCssTransformOrigin memo is immune to caller mutation and bounded', () => {
  const expected = referenceParseOrigin('25% 75%', { width: 200, height: 80 });
  const first = parseCssTransformOrigin('25% 75%', { width: 200, height: 80 });
  assert.deepEqual(first, expected);
  first.x = 99999;
  first.y = -99999;
  first.z = 123;
  const second = parseCssTransformOrigin('25% 75%', { width: 200, height: 80 });
  assert.deepEqual(second, expected);
  assert.notEqual(second, first);

  for (let i = 0; i < 600; i += 1) {
    const raw = `${i}px ${i + 1}px`;
    const got = parseCssTransformOrigin(raw, { width: 100, height: 50 });
    got.x = -1;
    assert.deepEqual(parseCssTransformOrigin(raw, { width: 100, height: 50 }), { x: i, y: i + 1 });
  }
  assert.deepEqual(parseCssTransformOrigin('25% 75%', { width: 200, height: 80 }), expected);
  assert.deepEqual(parseCssTransformOrigin([10, 20], { width: 200, height: 80 }), referenceParseOrigin([10, 20], { width: 200, height: 80 }));
});

test('parseCssTransformList and computeCssTransformMatrix match expected canonical values', () => {
  const cases = [
    ['translate(10px, 20px)', undefined, [1, 0, 0, 1, 10, 20]],
    ['translate(50%, 25%) rotate(90deg)', undefined, [0, 1, -1, 0, 0, 0]],
    ['translate(50%, 25%) rotate(90deg)', { percentBaseWidth: 200, percentBaseHeight: 100 }, [0, 1, -1, 0, 100, 25]],
    ['scale(2, 3) translate(5px, 10px)', undefined, [2, 0, 0, 3, 10, 30]],
    ['scale(2, 3) skewX(10deg) translate(1em, 2em)', { fontSize: 16, rootFontSize: 16 }, [2, 0, 0.35265396141692995, 3, 43.28492676534176, 96]],
    ['matrix(1, 2, 3, 4, 5, 6)', undefined, [1, 2, 3, 4, 5, 6]],
    ['perspective(500px)', undefined, null],
    ['rotateX(30deg)', undefined, null],
    ['matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)', undefined, [1, 0, 0, 1, 0, 0]],
    ['var(--t)', undefined, null],
    ['none', undefined, null],
    ['', undefined, null],
    ['   ', undefined, null],
    ['rotate(10deg', undefined, null],
  ];
  for (const [text, options, expected] of cases) {
    assert.deepEqual(computeCssTransformMatrix(text, options), expected, `${text} ${JSON.stringify(options)}`);
  }

  const listed = parseCssTransformList('translate(50%, 25%) scale(2)', { percentBaseWidth: 200, percentBaseHeight: 100 });
  assert.equal(listed.hasPercent, true);
  assert.deepEqual(listed.matrix, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(listed.pctW, [50, 0]);
  assert.deepEqual(listed.pctH, [0, 25]);
  assert.equal(listed.functions.length, 2);
  assert.deepEqual(listed.functions[0], { name: 'translate', args: ['50%', '25%'], matrix: [1, 0, 0, 1, 0, 0] });
  assert.deepEqual(parseCssTransformList('none'), null);
  assert.deepEqual(parseCssTransformList('rotate(10deg'), null);
});

test('computeCssTransformMatrix, composeCssTransformMatrix and readCssStyleTransform stay isolated after mutation', () => {
  const text = 'translate(12%, 8px) rotate(15deg) scale(1.25)';
  const opts = { percentBaseWidth: 200, percentBaseHeight: 100 };
  const expectedMatrix = computeCssTransformMatrix(text, opts);
  assert.ok(Array.isArray(expectedMatrix));
  const m1 = computeCssTransformMatrix(text, opts);
  m1[0] = 777;
  m1.push(99);
  assert.deepEqual(computeCssTransformMatrix(text, opts), expectedMatrix);

  const l1 = parseCssTransformList(text, opts);
  const listSnapshot = JSON.parse(JSON.stringify(l1));
  l1.matrix[4] = -1;
  l1.functions[0].args.push('junk');
  l1.pctW[0] = 55;
  const l2 = parseCssTransformList(text, opts);
  assert.deepEqual(JSON.parse(JSON.stringify(l2)), listSnapshot);
  assert.notEqual(l2.matrix, l1.matrix);
  assert.notEqual(l2.functions[0], l1.functions[0]);
  assert.notEqual(l2.functions[0].args, l1.functions[0].args);

  const originRaw = '30% 70%';
  const originExpected = referenceParseOrigin(originRaw, { width: 200, height: 100 });
  const o1 = parseCssTransformOrigin(originRaw, { width: 200, height: 100 });
  assert.deepEqual(o1, originExpected);
  o1.x = -3;
  assert.deepEqual(parseCssTransformOrigin(originRaw, { width: 200, height: 100 }), originExpected);

  const composed = composeCssTransformMatrix(expectedMatrix, originRaw, { width: 200, height: 100, x: 5, y: 6 });
  const composedAgain = composeCssTransformMatrix(expectedMatrix, originRaw, { width: 200, height: 100, x: 5, y: 6 });
  assert.deepEqual(composedAgain, composed);
  composedAgain[4] = -1234;
  assert.deepEqual(composeCssTransformMatrix(expectedMatrix, originRaw, { width: 200, height: 100, x: 5, y: 6 }), composed);

  const style = { transform: text, transformOrigin: originRaw };
  const s1 = readCssStyleTransform(style);
  const s1Snapshot = JSON.parse(JSON.stringify(s1));
  s1.matrix[0] = -555;
  s1.origin = 'changed';
  assert.deepEqual(JSON.parse(JSON.stringify(readCssStyleTransform(style))), s1Snapshot);
});
