import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GRADIENT_TABLE_LAYOUT,
  MAIN_FRAGMENT_SHADER,
  MAX_CLIP_POLYGON_POINTS,
  sampleGradientStopsCpu,
} from '../../src/air-render/shaders.mjs';

const FOR_HEADER_RE = /\bfor\s*\(([^)]*)\)/g;

function extractForHeaders(source) {
  const stripped = source
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  const headers = [];
  let match = FOR_HEADER_RE.exec(stripped);
  while (match !== null) {
    headers.push(match[1]);
    match = FOR_HEADER_RE.exec(stripped);
  }
  return headers;
}

function assertBalanced(source) {
  const stripped = source
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
  let braces = 0;
  let parens = 0;
  for (const ch of stripped) {
    if (ch === '{') braces += 1;
    else if (ch === '}') {
      braces -= 1;
      assert.ok(braces >= 0, 'closing brace never precedes opening brace');
    } else if (ch === '(') parens += 1;
    else if (ch === ')') {
      parens -= 1;
      assert.ok(parens >= 0, 'closing paren never precedes opening paren');
    }
  }
  assert.equal(braces, 0, 'fragment shader braces balanced');
  assert.equal(parens, 0, 'fragment shader parens balanced');
}

function assertFinitePremul(value, label) {
  assert.ok(Array.isArray(value) && value.length === 4, `${label}: returns 4-component array`);
  for (const component of value) {
    assert.equal(typeof component, 'number', `${label}: numeric component`);
    assert.ok(Number.isFinite(component), `${label}: component ${component} is finite`);
  }
  return value;
}

function closeArray(actual, expected, eps = 1e-12) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `index ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

test('M818 MAIN_FRAGMENT_SHADER uses non-constant loop bounds for clip points and gradient stops', () => {
  const headers = extractForHeaders(MAIN_FRAGMENT_SHADER);
  assert.ok(headers.length > 0, 'fragment shader contains for loops');
  for (const header of headers) {
    assert.ok(!header.includes('MAX_CLIP_POINTS'), `loop header must not bound by MAX_CLIP_POINTS: for (${header})`);
    assert.ok(!header.includes('MAX_GRADIENT_STOPS'), `loop header must not bound by MAX_GRADIENT_STOPS: for (${header})`);
  }

  assert.ok(MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < loopN; i++) {'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < MAX_CLIP_POINTS; i++)'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('for (int i = 0; i < n; i++)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int loopN = n;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int n = min(pointCount, MAX_CLIP_POINTS);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('const int MAX_CLIP_POINTS = 4096;'));
  assert.equal(MAX_CLIP_POLYGON_POINTS, 4096);

  assert.ok(MAIN_FRAGMENT_SHADER.includes('for (int i = 1; i < count; i++) {'));
  assert.ok(!MAIN_FRAGMENT_SHADER.includes('for (int i = 1; i < MAX_GRADIENT_STOPS; i++)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('int count = clamp(stopCount, 1, MAX_GRADIENT_STOPS);'));

  assertBalanced(MAIN_FRAGMENT_SHADER);
});

test('M818 loop-header scanner and brace/paren checker have mutation teeth', () => {
  assert.throws(
    () => assertBalanced('void main() { for (int i = 0; i < loopN; i++) { int x = (1 + 2; } }'),
    /balanced|never precedes/,
  );
  const constantLoopHeaders = extractForHeaders(
    'void main() { for (int i = 0; i < MAX_CLIP_POINTS; i++) {} for (int i = 1; i < MAX_GRADIENT_STOPS; i++) {} }',
  );
  assert.equal(constantLoopHeaders.length, 2);
  assert.ok(constantLoopHeaders[0].includes('MAX_CLIP_POINTS'));
  assert.ok(constantLoopHeaders[1].includes('MAX_GRADIENT_STOPS'));
});

test('M818 sampleGradientStopsCpu: typical linear-gradient parameter inputs', () => {
  const RED = [1, 0, 0, 1];
  const BLUE = [0, 0, 1, 1];
  const linear = [
    { pos: 0, color: RED },
    { pos: 1, color: BLUE },
  ];
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, 0), 'linear t=0'), RED);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, 0.25), 'linear t=0.25'), [0.75, 0, 0.25, 1]);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, 0.5), 'linear t=0.5'), [0.5, 0, 0.5, 1]);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, 1), 'linear t=1'), BLUE);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, -0.5), 'linear t=-0.5'), RED);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(linear, 2.5), 'linear t=2.5'), BLUE);
  for (const badT of [NaN, Infinity, -Infinity]) {
    assertFinitePremul(sampleGradientStopsCpu(linear, badT), `linear t=${String(badT)}`);
  }

  const transparentRedToBlue = [
    { pos: 0, color: [1, 0, 0, 0] },
    { pos: 1, color: BLUE },
  ];
  closeArray(
    assertFinitePremul(sampleGradientStopsCpu(transparentRedToBlue, 0.5), 'premul alpha fade t=0.5'),
    [0, 0, 0.5, 0.5],
  );
});

test('M818 sampleGradientStopsCpu: typical radial-gradient parameter inputs (t beyond unit radius)', () => {
  const YELLOW = [1, 1, 0, 1];
  const GREEN = [0, 1, 0, 1];
  const radial = [
    { pos: 0.2, color: YELLOW },
    { pos: 0.8, color: GREEN },
  ];
  closeArray(assertFinitePremul(sampleGradientStopsCpu(radial, 0), 'radial center t=0'), YELLOW);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(radial, 0.2), 'radial first stop t=0.2'), YELLOW);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(radial, 0.5), 'radial midpoint t=0.5'), [0.5, 1, 0, 1]);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(radial, 0.8), 'radial last stop t=0.8'), GREEN);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(radial, 1.4142), 'radial corner t=1.4142'), GREEN);

  const singleStop = [{ pos: 0.5, color: [0.25, 0.5, 0.75, 0.5] }];
  closeArray(
    assertFinitePremul(sampleGradientStopsCpu(singleStop, 0.9), 'single stop'),
    [0.125, 0.25, 0.375, 0.5],
  );
});

test('M818 sampleGradientStopsCpu: hard-stop boundaries, stop-count ceiling, and degenerate inputs', () => {
  const RED = [1, 0, 0, 1];
  const BLUE = [0, 0, 1, 1];
  const GREEN = [0, 1, 0, 1];
  const WHITE = [1, 1, 1, 1];

  const hardMid = [
    { pos: 0, color: RED },
    { pos: 0.5, color: BLUE },
    { pos: 0.5, color: GREEN },
    { pos: 1, color: WHITE },
  ];
  closeArray(assertFinitePremul(sampleGradientStopsCpu(hardMid, 0.4999), 'hardMid below'), [
    0.0002, 0, 0.9998, 1,
  ], 1e-12);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(hardMid, 0.5), 'hardMid exact edge'), BLUE);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(hardMid, 0.51), 'hardMid above edge'), [0.02, 1, 0.02, 1]);

  const hardEnd = [
    { pos: 0, color: RED },
    { pos: 1, color: BLUE },
    { pos: 1, color: WHITE },
  ];
  closeArray(assertFinitePremul(sampleGradientStopsCpu(hardEnd, 1), 'hardEnd exact t=1'), BLUE);
  closeArray(assertFinitePremul(sampleGradientStopsCpu(hardEnd, 1.5), 'hardEnd past t=1'), WHITE);

  const subEpsilonSpan = [
    { pos: 0.5, color: RED },
    { pos: 0.5 + 1e-8, color: BLUE },
  ];
  assertFinitePremul(sampleGradientStopsCpu(subEpsilonSpan, 0.5 + 1e-9), 'sub-epsilon span');

  closeArray(sampleGradientStopsCpu([], 0.5), [0, 0, 0, 0]);

  const manyStops = Array.from({ length: GRADIENT_TABLE_LAYOUT.MAX_STOPS + 10 }, (_, i) => ({
    pos: i / GRADIENT_TABLE_LAYOUT.MAX_STOPS,
    color: [1, 0.5, 0.25, 1],
  }));
  closeArray(
    assertFinitePremul(sampleGradientStopsCpu(manyStops, 0.5), 'over-ceiling stop count'),
    [1, 0.5, 0.25, 1],
  );

  const nonFiniteStops = [
    { pos: 0, color: [NaN, 1, Infinity, 1] },
    { pos: NaN, color: [0, Infinity, 1, NaN] },
  ];
  assertFinitePremul(sampleGradientStopsCpu(nonFiniteStops, 0.5), 'non-finite stop fields');
});
