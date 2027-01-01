/**
 * KT18: kernel-only verification of CSS timing-function evaluation
 * (`linear`, the five bezier keywords, `cubic-bezier()`, `steps()` with all
 * six positions) on the committed `crates/audit-core/dist/audit_core.wasm`
 * present in this worktree.
 *
 * Every expected value is a literal computed independently from CSS Easing
 * Functions Level 1 semantics (cubic-bezier solves Bx(u) = x then returns
 * By(u); steps() uses the jump-count/jump-at-0 rules of §2.3.1), never a
 * function compared to itself. Two kernel paths are exercised:
 *   - the public adapter (`src/air-runtime/anim-kernel-adapter.mjs`,
 *     `createAnimKernelAdapter` / `sampleOnce` / `decodeSampleRowFields`) for
 *     animation sampling and the adapter-backed transition registry;
 *   - direct `air_anim_*` wasm export calls with explicit pointer/length
 *     memory writes, refreshing typed-array views after every call that may
 *     grow memory;
 *   - the value core adapter (`parseAnimationShorthand` /
 *     `parseTransitionShorthand`) via `setValueCoreAdapterProvider` with a
 *     try/finally restore.
 *
 * The JS value/resolver oracle modules and the class-based style resolver are
 * never imported here.
 * Fail-closed cases cover invalid easing rows (unset kind, linearStops,
 * unset steps position), fault-injected export wrappers (WebAssembly exports
 * are non-writable, so wrappers are plain objects `{ ...realExports, memory }`
 * overriding specific functions) and typed errors / non-zero statuses.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  ANIM_KERNEL_ERROR,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_PATH = fileURLToPath(WASM_URL);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);

assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'dist wasm has zero imports');

const F32_TOL = 1e-4;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}
function f32OfWord(word) {
  u32Scratch[0] = word >>> 0;
  return f32Scratch[0];
}

function assertClose(actual, expected, label, tol = F32_TOL) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} (+/- ${tol}), got ${actual} (delta ${Math.abs(actual - expected)})`,
  );
}

const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();
test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
});

function withValueProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const core = loadCoreWasm({ wasmBytes, abi: 5 });
const adapter = createAnimKernelAdapter({ core });

// ---------------------------------------------------------------------------
// Fixture builders (UST1 animations row + StyleRecord v2 row + KEY1 blob)
// ---------------------------------------------------------------------------

const EASING = Object.freeze({
  keyword: 1,
  cubicBezier: 2,
  steps: 3,
});

const KEYWORD = Object.freeze({
  linear: 1,
  ease: 2,
  easeIn: 3,
  easeOut: 4,
  easeInOut: 5,
  stepStart: 6,
  stepEnd: 7,
});

const STEPS_POSITION = Object.freeze({
  jumpStart: 1,
  jumpEnd: 2,
  jumpNone: 3,
  jumpBoth: 4,
  start: 5,
  end: 6,
});

function makeStyleRow({ opacity = 1, animationsRef = 0 } = {}) {
  const row = new Uint32Array(128);
  row[75] = 1;
  row[76] = f32Bits(16);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[116] = animationsRef >>> 0;
  return row;
}

function animationEntry(strings, opts = {}) {
  const {
    name = 'k',
    duration = 1,
    delay = 0,
    easingKind = EASING.keyword,
    easingKeyword = KEYWORD.linear,
    bezier = [0, 0, 0, 0],
    stepsCount = 0,
    stepsPosition = 0,
    iterationCount = 1,
    direction = 1,
    fillMode = 4,
    playState = 1,
    easingStops = [],
  } = opts;
  strings.push(name);
  return {
    entryKind: 1,
    keyframesRef: strings.length,
    propertyId: 0,
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    easingKind,
    easingKeyword,
    bezierX1: Math.fround(bezier[0]),
    bezierY1: Math.fround(bezier[1]),
    bezierX2: Math.fround(bezier[2]),
    bezierY2: Math.fround(bezier[3]),
    stepsCount,
    stepsPosition,
    iterationKind: 1,
    iterationCount: Math.fround(iterationCount),
    direction,
    fillMode,
    playState,
    easingStops,
  };
}

function buildFixture({ entryOpts, keyframes, rowOpts = {} }) {
  const strings = [];
  const entry = animationEntry(strings, entryOpts);
  const tables = createSideTables();
  tables.animations = [{ entries: [entry] }];
  const row = makeStyleRow({ opacity: 0.25, animationsRef: 1, ...rowOpts });
  return {
    tables,
    strings,
    row,
    keyframesWords: encodeKey1Keyframes({ keyframes }),
  };
}

function sampleAt(fixture, timeMs, flags = 1) {
  const res = adapter.sampleOnce({
    ust1: { tables: fixture.tables, strings: fixture.strings },
    keyframes: fixture.keyframesWords,
    styleRows: [fixture.row],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs,
    flags,
  });
  assert.equal(res.status, 0, `sample status at t=${timeMs}`);
  assert.equal(res.lastStatus, 0, `lastStatus at t=${timeMs}`);
  const tables = res.sideTables || { tables: fixture.tables, strings: fixture.strings };
  return decodeSampleRowFields(res.rows[0], tables);
}

const FADE_KEYFRAMES = Object.freeze([{
  name: 'k',
  frames: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ],
}]);

function fadeFixture(entryOpts) {
  return buildFixture({ entryOpts, keyframes: FADE_KEYFRAMES });
}

// ---------------------------------------------------------------------------
// T1: easing evaluation on concrete animation values
// ---------------------------------------------------------------------------

test('T1 linear and the five cubic-bezier keyword curves match CSS Easing 1 reference literals', () => {
  // Reference values computed independently from the CSS cubic-bezier
  // definitions: ease (0.25,0.1,0.25,1), ease-in (0.42,0,1,1),
  // ease-out (0,0,0.58,1), ease-in-out (0.42,0,0.58,1).
  const cases = [
    {
      keyword: KEYWORD.linear,
      label: 'linear',
      expected: { 250: 0.25, 500: 0.5, 750: 0.75 },
    },
    {
      keyword: KEYWORD.ease,
      label: 'ease',
      expected: { 250: 0.4085105914, 500: 0.8024033876, 750: 0.9604589783 },
    },
    {
      keyword: KEYWORD.easeIn,
      label: 'ease-in',
      expected: { 250: 0.0934646507, 500: 0.3153568126, 750: 0.6218618692 },
    },
    {
      keyword: KEYWORD.easeOut,
      label: 'ease-out',
      expected: { 250: 0.3781381308, 500: 0.6846431874, 750: 0.9065353493 },
    },
    {
      keyword: KEYWORD.easeInOut,
      label: 'ease-in-out',
      expected: { 250: 0.1291619310, 500: 0.5, 750: 0.8708380690 },
    },
  ];

  for (const c of cases) {
    const fixture = fadeFixture({ easingKind: EASING.keyword, easingKeyword: c.keyword });
    for (const [timeMs, expected] of Object.entries(c.expected)) {
      const fields = sampleAt(fixture, Number(timeMs));
      assertClose(fields.opacity, expected, `${c.label} opacity at t=${timeMs}`);
    }
    // Exact endpoints for every curve.
    assert.equal(sampleAt(fixture, 0).opacity, 0, `${c.label} at t=0`);
    assert.equal(sampleAt(fixture, 1000).opacity, 1, `${c.label} at t=1000`);
  }
});

test('T1 cubic-bezier() solver matches independent reference values incl. mirrored half-range and identity', () => {
  // cubic-bezier(0.1, 0.7, 1, 0.1): x2 = 1, steep y2 = 0.1.
  const cb = fadeFixture({
    easingKind: EASING.cubicBezier,
    easingKeyword: 0,
    bezier: [0.1, 0.7, 1, 0.1],
  });
  assertClose(sampleAt(cb, 250).opacity, 0.3504211208, 'cb(0.1,0.7,1,0.1) t=250');
  assertClose(sampleAt(cb, 500).opacity, 0.4172767831, 'cb(0.1,0.7,1,0.1) t=500');
  assertClose(sampleAt(cb, 750).opacity, 0.4898759979, 'cb(0.1,0.7,1,0.1) t=750');

  // cubic-bezier(0.25, 0.1, 0.25, 1) must reproduce the `ease` keyword values.
  const easeCopy = fadeFixture({
    easingKind: EASING.cubicBezier,
    easingKeyword: 0,
    bezier: [0.25, 0.1, 0.25, 1],
  });
  assertClose(sampleAt(easeCopy, 250).opacity, 0.4085105914, 'cb(0.25,0.1,0.25,1) t=250');
  assertClose(sampleAt(easeCopy, 500).opacity, 0.8024033876, 'cb(0.25,0.1,0.25,1) t=500');
  assertClose(sampleAt(easeCopy, 750).opacity, 0.9604589783, 'cb(0.25,0.1,0.25,1) t=750');

  // Symmetric cubic-bezier(0, 0.5, 1, 0.5): By(0.5) = 0.5, By(0.25) = 0.3645277335.
  const flat = fadeFixture({
    easingKind: EASING.cubicBezier,
    easingKeyword: 0,
    bezier: [0, 0.5, 1, 0.5],
  });
  assertClose(sampleAt(flat, 250).opacity, 0.3645277335, 'cb(0,0.5,1,0.5) t=250');
  assertClose(sampleAt(flat, 500).opacity, 0.5, 'cb(0,0.5,1,0.5) t=500');

  // Identity curve cubic-bezier(0.25, 0.25, 0.75, 0.75): y(x) = x exactly.
  const identity = fadeFixture({
    easingKind: EASING.cubicBezier,
    easingKeyword: 0,
    bezier: [0.25, 0.25, 0.75, 0.75],
  });
  assertClose(sampleAt(identity, 400).opacity, 0.4, 'identity curve t=400');
});

test('T1 cubic-bezier overshoot (y outside [0,1]) is preserved on transform matrix translation', () => {
  // cubic-bezier(0.68, -0.55, 0.265, 1.55): By(0.25) = -0.0828071088,
  // By(0.5) = 0.6066798972, By(0.75) = 1.0891657748.
  const fixture = buildFixture({
    entryOpts: {
      easingKind: EASING.cubicBezier,
      easingKeyword: 0,
      bezier: [0.68, -0.55, 0.265, 1.55],
    },
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { transform: 'translateX(0px)' } },
        { offset: 1, declarations: { transform: 'translateX(100px)' } },
      ],
    }],
  });
  const m25 = sampleAt(fixture, 250).transform;
  const m50 = sampleAt(fixture, 500).transform;
  const m75 = sampleAt(fixture, 750).transform;
  assertClose(m25[4], -8.28071088, 'overshoot translateX at t=250');
  assertClose(m50[4], 60.66798972, 'overshoot translateX at t=500');
  assertClose(m75[4], 108.91657748, 'overshoot translateX at t=750');
  // Linear part stays identity and ty stays 0.
  for (const [label, m] of [['t=250', m25], ['t=500', m50], ['t=750', m75]]) {
    assertClose(m[0], 1, `${label} matrix a`);
    assertClose(m[1], 0, `${label} matrix b`);
    assertClose(m[2], 0, `${label} matrix c`);
    assertClose(m[3], 1, `${label} matrix d`);
    assertClose(m[5], 0, `${label} matrix ty`);
  }
});

test('T1 steps() covers all six step positions with CSS Easing 1 jump semantics', () => {
  // steps(4, end): floor(4x)/4 -> 0, .25, .5, .75.
  const end = fadeFixture({ easingKind: EASING.steps, easingKeyword: 0, stepsCount: 4, stepsPosition: STEPS_POSITION.end });
  assertClose(sampleAt(end, 125).opacity, 0.0, 'steps(4,end) t=125');
  assertClose(sampleAt(end, 250).opacity, 0.25, 'steps(4,end) t=250');
  assertClose(sampleAt(end, 500).opacity, 0.5, 'steps(4,end) t=500');
  assertClose(sampleAt(end, 750).opacity, 0.75, 'steps(4,end) t=750');

  // steps(4, jump-start): floor(4x)+1 clamped to jumps -> t=125 .25,
  // t=250 .5, t=500 .75, t=750 1.
  const start = fadeFixture({ easingKind: EASING.steps, easingKeyword: 0, stepsCount: 4, stepsPosition: STEPS_POSITION.jumpStart });
  assertClose(sampleAt(start, 125).opacity, 0.25, 'steps(4,jump-start) t=125');
  assertClose(sampleAt(start, 250).opacity, 0.5, 'steps(4,jump-start) t=250');
  assertClose(sampleAt(start, 500).opacity, 0.75, 'steps(4,jump-start) t=500');
  assertClose(sampleAt(start, 750).opacity, 1, 'steps(4,jump-start) t=750');

  // steps(4, jump-none): 3 jumps, floor(4x)/3 clamped -> t=125 0,
  // t=250 1/3, t=500 2/3, t=750 1.
  const none = fadeFixture({ easingKind: EASING.steps, easingKeyword: 0, stepsCount: 4, stepsPosition: STEPS_POSITION.jumpNone });
  assertClose(sampleAt(none, 125).opacity, 0.0, 'steps(4,jump-none) t=125');
  assertClose(sampleAt(none, 250).opacity, 1 / 3, 'steps(4,jump-none) t=250');
  assertClose(sampleAt(none, 500).opacity, 2 / 3, 'steps(4,jump-none) t=500');
  assertClose(sampleAt(none, 750).opacity, 1, 'steps(4,jump-none) t=750');

  // steps(4, jump-both): 5 jumps, (floor(4x)+1)/5 -> .2, .4, .6, .8, 1.
  const both = fadeFixture({ easingKind: EASING.steps, easingKeyword: 0, stepsCount: 4, stepsPosition: STEPS_POSITION.jumpBoth });
  assertClose(sampleAt(both, 0).opacity, 0.2, 'steps(4,jump-both) t=0');
  assertClose(sampleAt(both, 250).opacity, 0.4, 'steps(4,jump-both) t=250');
  assertClose(sampleAt(both, 500).opacity, 0.6, 'steps(4,jump-both) t=500');
  assertClose(sampleAt(both, 750).opacity, 0.8, 'steps(4,jump-both) t=750');

  // steps(3, jump-both): 4 jumps -> .25, .5, .75.
  const both3 = fadeFixture({ easingKind: EASING.steps, easingKeyword: 0, stepsCount: 3, stepsPosition: STEPS_POSITION.jumpBoth });
  assertClose(sampleAt(both3, 250).opacity, 0.25, 'steps(3,jump-both) t=250');
  assertClose(sampleAt(both3, 500).opacity, 0.5, 'steps(3,jump-both) t=500');
  assertClose(sampleAt(both3, 750).opacity, 0.75, 'steps(3,jump-both) t=750');

  // step-start == steps(1, jump-start): holds 1 from t>0; step-end == steps(1, end).
  const stepStart = fadeFixture({ easingKind: EASING.keyword, easingKeyword: KEYWORD.stepStart });
  assertClose(sampleAt(stepStart, 250).opacity, 1, 'step-start t=250');
  assertClose(sampleAt(stepStart, 750).opacity, 1, 'step-start t=750');
  const stepEnd = fadeFixture({ easingKind: EASING.keyword, easingKeyword: KEYWORD.stepEnd });
  assertClose(sampleAt(stepEnd, 250).opacity, 0, 'step-end t=250');
  assertClose(sampleAt(stepEnd, 750).opacity, 0, 'step-end t=750');
  assertClose(sampleAt(stepEnd, 1000).opacity, 1, 'step-end t=1000');
});

test('T1 per-segment animation-timing-function overrides the animation-level easing', () => {
  // Animation-level ease-in; the 0% stop overrides with steps(2, end) for
  // its segment (0..0.5) and the 50% stop overrides with steps(4, jump-start)
  // for the second segment (0.5..1). Local progress is eased from the
  // starting stop: t=125 local 0.25 -> steps(2,end)=0; t=250 local 0.5 -> 0.5;
  // t=375 local 0.75 -> 0.5; t=500 (segment boundary) -> 1;
  // t=625 local 0.25 -> steps(4,jump-start)=0.5 (interp 1 -> 0 gives 0.5);
  // t=750 local 0.5 -> 0.75 (interp gives 0.25); t=875 local 0.75 -> 1 (0).
  const fixture = buildFixture({
    entryOpts: { easingKind: EASING.keyword, easingKeyword: KEYWORD.easeIn },
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, timingFunction: 'steps(2, end)', declarations: { opacity: '0' } },
        { offset: 0.5, timingFunction: 'steps(4, jump-start)', declarations: { opacity: '1' } },
        { offset: 1, declarations: { opacity: '0' } },
      ],
    }],
  });
  const expected = {
    125: 0,
    250: 0.5,
    375: 0.5,
    500: 1,
    625: 0.5,
    750: 0.25,
    875: 0,
  };
  for (const [timeMs, value] of Object.entries(expected)) {
    assertClose(sampleAt(fixture, Number(timeMs)).opacity, value, `segment steps t=${timeMs}`);
  }

  // A stop-level `linear` overrides an animation-level ease-in: at the
  // segment midpoint the linear value 0.5 wins over ease-in(0.5)=0.3153568.
  const linearOverride = buildFixture({
    entryOpts: { easingKind: EASING.keyword, easingKeyword: KEYWORD.easeIn },
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, timingFunction: 'linear', declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
  });
  assertClose(sampleAt(linearOverride, 500).opacity, 0.5, 'stop linear override t=500');
});

test('T1 easing applies before color interpolation and respects direction/delay/iteration progress', () => {
  // ease-in at t=500 on red -> blue: eased = 0.3153568126; R = 1 - eased,
  // B = eased, A = 1.
  const colorFixture = buildFixture({
    entryOpts: { easingKind: EASING.keyword, easingKeyword: KEYWORD.easeIn },
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { color: 'rgb(255, 0, 0)' } },
        { offset: 1, declarations: { color: 'rgb(0, 0, 255)' } },
      ],
    }],
  });
  const c500 = sampleAt(colorFixture, 500).color;
  assertClose(c500[0], 1 - 0.3153568126, 'color ease-in R at t=500');
  assertClose(c500[1], 0, 'color ease-in G at t=500');
  assertClose(c500[2], 0.3153568126, 'color ease-in B at t=500');
  assertClose(c500[3], 1, 'color ease-in A at t=500');

  // steps(4, jump-none) on color: local 0.25 -> 1/3, 0.5 -> 1/3, 0.75 -> 2/3.
  const stepColor = buildFixture({
    entryOpts: { easingKind: EASING.steps, easingKeyword: 0, stepsCount: 4, stepsPosition: STEPS_POSITION.jumpNone },
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { color: 'rgb(255, 0, 0)' } },
        { offset: 1, declarations: { color: 'rgb(0, 0, 255)' } },
      ],
    }],
  });
  const c250 = sampleAt(stepColor, 250).color;
  assertClose(c250[0], 2 / 3, 'color steps(4,jump-none) R at t=250');
  assertClose(c250[2], 1 / 3, 'color steps(4,jump-none) B at t=250');
  const c750 = sampleAt(stepColor, 750).color;
  assertClose(c750[0], 0, 'color steps(4,jump-none) R at t=750');
  assertClose(c750[2], 1, 'color steps(4,jump-none) B at t=750');

  // alternate + 2 iterations + ease-in: t=250 iteration 0 local 0.25 ->
  // ease-in(0.25)=0.0934646507; t=750 iteration 0 local 0.75 ->
  // ease-in(0.75)=0.6218618692; t=1250 iteration 1 local 0.25, reversed to
  // 0.75 -> 0.6218618692; t=1750 iteration 1 local 0.75, reversed to 0.25
  // -> 0.0934646507.
  const altFixture = fadeFixture({
    easingKind: EASING.keyword,
    easingKeyword: KEYWORD.easeIn,
    iterationCount: 2,
    direction: 3,
    fillMode: 2,
  });
  assertClose(sampleAt(altFixture, 250).opacity, 0.0934646507, 'alternate ease-in t=250');
  assertClose(sampleAt(altFixture, 750).opacity, 0.6218618692, 'alternate ease-in t=750');
  assertClose(sampleAt(altFixture, 1250).opacity, 0.6218618692, 'alternate ease-in t=1250');
  assertClose(sampleAt(altFixture, 1750).opacity, 0.0934646507, 'alternate ease-in t=1750');

  // delay 0.2s + fill both + ease-out: before the delay the eased progress
  // is 0 -> opacity 0; t=300 local 0.1 -> ease-out(0.1) = 0.1605721542;
  // t=700 local 0.5 -> 0.6846431874.
  const delayFixture = fadeFixture({
    easingKind: EASING.keyword,
    easingKeyword: KEYWORD.easeOut,
    delay: 0.2,
    fillMode: 4,
  });
  assertClose(sampleAt(delayFixture, 100).opacity, 0, 'delay ease-out t=100');
  assertClose(sampleAt(delayFixture, 200).opacity, 0, 'delay ease-out t=200');
  assertClose(sampleAt(delayFixture, 300).opacity, 0.1605721542, 'delay ease-out t=300');
  assertClose(sampleAt(delayFixture, 700).opacity, 0.6846431874, 'delay ease-out t=700');
});

test('T1 adapter transition registry evaluates eased opacity/transform tracks at mid-flight times', () => {
  const baseComputed = {
    opacity: 1,
    transform: [1, 0, 0, 1, 0, 0],
    color: [0, 0, 0, 1],
    bgColor: [0, 0, 0, 1],
    borderColor: [0, 0, 0, 1],
    borderWidth: 0,
    borderStyle: 0,
    radius: [0, 0, 0, 0],
    visibility: 0,
    shadow: [],
  };
  const nextOpacity = { ...baseComputed, opacity: 0.2 };

  // ease-in, duration 0.5s, delay 0.1s, from 1 -> 0.2:
  // track starts at t=50; elapsed at t=200 is 50ms -> local 0.1 ->
  // ease-in(0.1) = 0.0170266097 -> 1 + (0.2-1)*0.0170266097 = 0.9863787122.
  // At t=350 elapsed 200ms -> local 0.4 -> ease-in(0.4)=0.2148609388 ->
  // 1 + (-0.8)*0.2148609388 = 0.8281112490.
  {
    const registry = createAnimTransitionRegistry({ adapter });
    const node = {};
    const transitionRecords = [{ property: 'opacity', duration: 0.5, delay: 0.1, timingFunction: 'ease-in' }];
    const first = registry.advance({ node, pseudo: '', computed: baseComputed, transitionRecords, timeMs: 0, startMs: 0 });
    assert.equal(first.overrides, null, 'baseline visit adopts snapshot with no overrides');
    const started = registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords, timeMs: 50, startMs: 0 });
    assert.equal(started.startedCount, 1, 'transition track started at t=50');
    assertClose(started.overrides.opacity, 1, 'delay phase holds from value');
    const mid1 = registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords, timeMs: 200, startMs: 0 });
    assertClose(mid1.overrides.opacity, 0.9863787122, 'transition ease-in t=200');
    const mid2 = registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords, timeMs: 350, startMs: 0 });
    assertClose(mid2.overrides.opacity, 0.8281112490, 'transition ease-in t=350');
    const settled = registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords, timeMs: 700, startMs: 0 });
    assert.equal(settled.overrides, null, 'settled track produces no overrides');
    assert.equal(settled.settledCount, 1, 'settled count after duration+delay');
    registry.dispose();
  }

  // cubic-bezier(0.42, 0, 0.58, 1) and steps(4, jump-both) on the same
  // 1 -> 0.2 opacity track (duration 0.5s, delay 0.1s):
  // cb at local 0.1 = 0.0197224535 -> 1 + (-0.8)*0.0197224535 = 0.9842220372;
  // cb at local 0.4 = 0.3318838701 -> 1 + (-0.8)*0.3318838701 = 0.7344929039;
  // steps(4,jump-both) local 0.1 -> (floor(0.4)+1)/5 = 0.2 -> 0.84;
  // local 0.4 -> (floor(1.6)+1)/5 = 0.4 -> 0.68.
  {
    const registry = createAnimTransitionRegistry({ adapter });
    const node = {};
    const bezierRecords = [{ property: 'opacity', duration: 0.5, delay: 0.1, timingFunction: 'cubic-bezier(0.42, 0, 0.58, 1)' }];
    registry.advance({ node, pseudo: '', computed: baseComputed, transitionRecords: bezierRecords, timeMs: 0, startMs: 0 });
    registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: bezierRecords, timeMs: 50, startMs: 0 });
    assertClose(
      registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: bezierRecords, timeMs: 200, startMs: 0 }).overrides.opacity,
      0.9842220372,
      'transition cubic-bezier t=200',
    );
    assertClose(
      registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: bezierRecords, timeMs: 350, startMs: 0 }).overrides.opacity,
      0.7344929039,
      'transition cubic-bezier t=350',
    );
    registry.dispose();
  }
  {
    const registry = createAnimTransitionRegistry({ adapter });
    const node = {};
    const stepRecords = [{ property: 'opacity', duration: 0.5, delay: 0.1, timingFunction: 'steps(4, jump-both)' }];
    registry.advance({ node, pseudo: '', computed: baseComputed, transitionRecords: stepRecords, timeMs: 0, startMs: 0 });
    registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: stepRecords, timeMs: 50, startMs: 0 });
    assertClose(
      registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: stepRecords, timeMs: 200, startMs: 0 }).overrides.opacity,
      0.84,
      'transition steps(4,jump-both) t=200',
    );
    assertClose(
      registry.advance({ node, pseudo: '', computed: nextOpacity, transitionRecords: stepRecords, timeMs: 350, startMs: 0 }).overrides.opacity,
      0.68,
      'transition steps(4,jump-both) t=350',
    );
    registry.dispose();
  }

  // Transform track: ease-in-out, duration 0.5s, no delay, tx 0 -> 100.
  // local 0.25 -> ease-in-out(0.25)=0.1291619310 -> tx 12.91619310;
  // local 0.5 -> 0.5 -> tx 50.
  {
    const registry = createAnimTransitionRegistry({ adapter });
    const node = {};
    const nextTransform = { ...baseComputed, transform: [1, 0, 0, 1, 100, 0] };
    const transitionRecords = [{ property: 'transform', duration: 0.5, delay: 0, timingFunction: 'ease-in-out' }];
    registry.advance({ node, pseudo: '', computed: baseComputed, transitionRecords, timeMs: 0, startMs: 0 });
    registry.advance({ node, pseudo: '', computed: nextTransform, transitionRecords, timeMs: 0, startMs: 0 });
    const t125 = registry.advance({ node, pseudo: '', computed: nextTransform, transitionRecords, timeMs: 125, startMs: 0 });
    const t250 = registry.advance({ node, pseudo: '', computed: nextTransform, transitionRecords, timeMs: 250, startMs: 0 });
    assertClose(t125.overrides.transform[4], 12.91619310, 'transition transform ease-in-out t=125');
    assertClose(t250.overrides.transform[4], 50, 'transition transform ease-in-out t=250');
    registry.dispose();
  }
});

test('T1 direct air_anim_* wasm calls with manual ptr/len staging reproduce the same eased value', () => {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const ex = instance.exports;

  assert.equal(ex.air_core_abi_version(), 5, 'unified core ABI version');
  assert.equal(ex.air_anim_abi_version(), 1, 'air_anim namespace ABI version');

  const strings = [];
  const tables = createSideTables();
  tables.animations = [{ entries: [animationEntry(strings, {
    easingKind: EASING.keyword,
    easingKeyword: KEYWORD.ease,
  })] }];
  const ust1Words = packUst1SideTables({ tables, strings });
  const key1Words = encodeKey1Keyframes({ keyframes: FADE_KEYFRAMES });

  const handle = ex.air_anim_session_new();
  assert.notEqual(handle, 0, 'session handle allocated');
  try {
    let ptr = ex.air_anim_input_ensure(ust1Words.length * 4);
    assert.notEqual(ptr, 0, 'ust1 staging pointer');
    // Refresh the view: air_anim_input_ensure may grow memory.
    new Uint8Array(ex.memory.buffer, ptr, ust1Words.length * 4).set(new Uint8Array(ust1Words.buffer));
    assert.equal(ex.air_anim_set_side_tables(handle, ptr, ust1Words.length), 0, 'set_side_tables status');

    ptr = ex.air_anim_input_ensure(key1Words.length * 4);
    assert.notEqual(ptr, 0, 'key1 staging pointer');
    new Uint8Array(ex.memory.buffer, ptr, key1Words.length * 4).set(new Uint8Array(key1Words.buffer));
    assert.equal(ex.air_anim_set_keyframes(handle, ptr, key1Words.length), 0, 'set_keyframes status');

    const styleRow = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
    const nodeRow = new Uint32Array(8);
    nodeRow[0] = 0xffffffff;
    nodeRow[3] = 1;
    const styleBytes = styleRow.length * 4;
    const nodeBytes = nodeRow.length * 4;
    const base = ex.air_anim_input_ensure(styleBytes + nodeBytes);
    assert.notEqual(base, 0, 'sample input staging base');
    // Refresh views after the ensure call before writing both tables.
    new Uint8Array(ex.memory.buffer, base, styleBytes).set(new Uint8Array(styleRow.buffer));
    new Uint8Array(ex.memory.buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodeRow.buffer));

    assert.equal(
      ex.air_anim_sample(handle, 500, base, styleRow.length, base + styleBytes, nodeRow.length, 1),
      0,
      'air_anim_sample status at t=500',
    );
    assert.equal(ex.air_anim_last_status(handle), 0, 'air_anim_last_status after sample');
    assert.equal(ex.air_anim_styles_count(handle), 1, 'one sampled output row');

    const stylesPtr = ex.air_anim_styles_ptr(handle);
    const outRow = new Uint32Array(ex.memory.buffer, stylesPtr, 128).slice();
    assert.equal(outRow[83] >>> 0, 1, 'opacity kind word present');
    // ease(0.5) = 0.8024033876, written as f32 at word 84.
    assertClose(f32OfWord(outRow[84]), 0.8024033876, 'direct wasm ease opacity at t=500');

    // Non-zero status on an unknown handle, never silent success.
    assert.equal(ex.air_anim_sample(999999, 0, 0, 0, 0, 0, 1), 1, 'unknown handle -> INVALID_HANDLE');
    assert.equal(ex.air_anim_last_status(999999), 1, 'unknown handle last_status');
    // Unknown flag bit rejected with INVALID_ARGUMENT (2).
    assert.equal(
      ex.air_anim_sample(handle, 0, base, styleRow.length, base + styleBytes, nodeRow.length, 0x10),
      2,
      'unknown flag bit -> INVALID_ARGUMENT',
    );
    // Empty side-table stream rejected (INVALID_SIDE_TABLES = 4).
    assert.equal(ex.air_anim_set_side_tables(handle, ptr, 0), 4, 'empty side tables -> INVALID_SIDE_TABLES');
  } finally {
    ex.air_anim_session_free(handle);
  }
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed and hygiene cases
// ---------------------------------------------------------------------------

test('T2 invalid easing rows fail closed at set_side_tables with typed error and non-zero status', () => {
  // Easing rows the kernel rejects semantically: unset easing kind (0),
  // linearStops (4, unmerged JS-only kind) and unset steps position (0).
  const variants = [
    ['easingKind 0 unset', { easingKind: 0, easingKeyword: 0 }],
    ['easingKind 4 linearStops', { easingKind: 4, easingKeyword: 0, easingStops: [0, 0, 1, 1] }],
    ['steps position 0 unset', { easingKind: EASING.steps, easingKeyword: 0, stepsCount: 2, stepsPosition: 0 }],
  ];
  for (const [label, patch] of variants) {
    const strings = [];
    const tables = createSideTables();
    tables.animations = [{ entries: [animationEntry(strings, { ...patch })] }];
    // The non-canonical UST1 codec accepts these rows; the kernel rejects.
    const words = packUst1SideTables({ tables, strings });
    const session = adapter.createSession();
    try {
      assert.throws(
        () => session.setSideTables(words),
        (error) => {
          assert.ok(error instanceof Error, `${label}: error instance`);
          assert.equal(error.name, 'AnimKernelAdapterError', `${label}: error name`);
          assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, `${label}: error code`);
          assert.equal(error.status, 4, `${label}: kernel status INVALID_SIDE_TABLES`);
          assert.equal(error.statusName, 'INVALID_SIDE_TABLES', `${label}: status name`);
          return true;
        },
        `${label}: must throw typed INVALID_SIDE_TABLES`,
      );
    } finally {
      session.dispose();
    }
  }

  // Out-of-range cubic-bezier x and steps(1, jump-none) are rejected by the
  // UST1 encoder before reaching wasm (typed error, never silent success).
  for (const [label, patch] of [
    ['bezier x1 = 1.2', { easingKind: EASING.cubicBezier, easingKeyword: 0, bezier: [1.2, 0, 0, 1] }],
    ['steps(1, jump-none)', { easingKind: EASING.steps, easingKeyword: 0, stepsCount: 1, stepsPosition: STEPS_POSITION.jumpNone }],
  ]) {
    const strings = [];
    const tables = createSideTables();
    tables.animations = [{ entries: [animationEntry(strings, { ...patch })] }];
    assert.throws(
      () => {
        const session = adapter.createSession();
        try {
          session.setSideTables({ tables, strings });
        } finally {
          session.dispose();
        }
      },
      (error) => {
        assert.equal(error.name, 'AnimKernelAdapterError', `${label}: error name`);
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, `${label}: error code`);
        return true;
      },
      `${label}: must throw typed INVALID_SIDE_TABLES`,
    );
  }
});

test('T2 fault-injected export wrappers fail closed with typed errors (never silent success)', () => {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const realExports = instance.exports;
  const capabilities = realExports.air_core_capabilities();

  // WebAssembly exports are non-writable, so build a plain wrapper object
  // `{ ...realExports, memory }` overriding specific functions.
  function wrapExports(overrides = {}) {
    const out = { memory: realExports.memory };
    for (const key of Object.keys(realExports)) {
      if (key === 'memory') continue;
      out[key] = typeof realExports[key] === 'function' ? (...args) => realExports[key](...args) : realExports[key];
    }
    for (const [key, value] of Object.entries(overrides)) out[key] = value;
    return out;
  }

  const strings = [];
  const tables = createSideTables();
  tables.animations = [{ entries: [animationEntry(strings, {
    easingKind: EASING.keyword,
    easingKeyword: KEYWORD.ease,
  })] }];
  const row = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
  const keyframesWords = encodeKey1Keyframes({ keyframes: FADE_KEYFRAMES });

  // 1) air_anim_sample forced to return INVALID_ARGUMENT (2): the anim-v2
  // probe sees status 2 (not anim-v2), and a real sample throws the typed
  // INVALID_ARGUMENT error instead of returning a static/zero row.
  {
    const faultExports = wrapExports({ air_anim_sample: () => 2 });
    const faultAdapter = createAnimKernelAdapter({
      exports: faultExports,
      memory: realExports.memory,
      capabilities,
    });
    assert.equal(faultAdapter.animV2Supported, false, 'probe sees non-anim-v2 core');
    assert.equal(faultAdapter.animV2ProbeStatus, 2, 'probe status INVALID_ARGUMENT');
    assert.throws(
      () => faultAdapter.sampleOnce({
        ust1: { tables, strings },
        keyframes: keyframesWords,
        styleRows: [row],
        nodeRows: [{ nodeId: 1, styleRow: 0 }],
        timeMs: 500,
        flags: 1,
      }),
      (error) => {
        assert.equal(error.name, 'AnimKernelAdapterError');
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_ARGUMENT);
        assert.equal(error.status, 2);
        assert.equal(error.statusName, 'INVALID_ARGUMENT');
        return true;
      },
      'faulted air_anim_sample must throw typed INVALID_ARGUMENT',
    );
  }

  // 2) air_anim_set_side_tables throwing: typed EXPORT_CALL_FAILED with cause.
  {
    const throwingExports = wrapExports({
      air_anim_set_side_tables: () => {
        throw new Error('fault-injected side tables');
      },
    });
    const throwingAdapter = createAnimKernelAdapter({
      exports: throwingExports,
      memory: realExports.memory,
      capabilities,
    });
    const session = throwingAdapter.createSession();
    try {
      assert.throws(
        () => session.setSideTables({ tables, strings }),
        (error) => {
          assert.equal(error.name, 'AnimKernelAdapterError');
          assert.equal(error.code, ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED);
          assert.ok(error.cause instanceof Error && error.cause.message === 'fault-injected side tables');
          return true;
        },
        'throwing export must surface typed EXPORT_CALL_FAILED',
      );
    } finally {
      session.dispose();
    }
  }

  // 3) air_anim_styles_count lying about the row count: malformed output.
  {
    const lyingExports = wrapExports({ air_anim_styles_count: () => 2 });
    const lyingAdapter = createAnimKernelAdapter({
      exports: lyingExports,
      memory: realExports.memory,
      capabilities,
    });
    assert.throws(
      () => lyingAdapter.sampleOnce({
        ust1: { tables, strings },
        keyframes: keyframesWords,
        styleRows: [row],
        nodeRows: [{ nodeId: 1, styleRow: 0 }],
        timeMs: 500,
        flags: 1,
      }),
      (error) => {
        assert.equal(error.name, 'AnimKernelAdapterError');
        assert.equal(error.code, ANIM_KERNEL_ERROR.MALFORMED_OUTPUT);
        return true;
      },
      'row-count mismatch must throw typed MALFORMED_OUTPUT',
    );
  }

  // 4) CAP_ANIM missing from the capability mask: adapter binding refuses.
  {
    const maskedCaps = capabilities & ~0x400;
    const maskedExports = wrapExports({ air_core_capabilities: () => maskedCaps });
    assert.throws(
      () => createAnimKernelAdapter({
        exports: maskedExports,
        memory: realExports.memory,
        capabilities: maskedCaps,
      }),
      (error) => {
        assert.equal(error.name, 'AnimKernelAdapterError');
        assert.equal(error.code, ANIM_KERNEL_ERROR.CAPABILITY_MISSING);
        return true;
      },
      'missing CAP_ANIM must fail closed',
    );
  }

  // 5) Short KEY1 blob -> typed INVALID_KEYFRAMES; disposed session -> DISPOSED.
  {
    const session = adapter.createSession();
    try {
      assert.throws(
        () => session.setKeyframes(new Uint32Array(12)),
        (error) => {
          assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
          assert.equal(error.status, 5);
          return true;
        },
        'short KEY1 blob -> INVALID_KEYFRAMES',
      );
    } finally {
      session.dispose();
    }
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [], nodeRows: [] }),
      (error) => {
        assert.equal(error.code, ANIM_KERNEL_ERROR.DISPOSED);
        return true;
      },
      'disposed session -> DISPOSED',
    );
  }
});

test('T2 value core adapter timing parses via setValueCoreAdapterProvider and faults fail closed', () => {
  // Bound through the module provider with try/finally restore; resolveValueCoreAdapter
  // must return the bound kernel adapter (no JS value parser fallback exists).
  withValueProvider({ exports: core.exports, memory: core.memory }, () => {
    const bound = resolveValueCoreAdapter();
    assert.equal(bound.name, 'value-core-adapter');
    const anim = bound.parseAnimationShorthand('fade 1s cubic-bezier(0.1, 0.7, 1, 0.1) 0.2s 2 alternate both');
    assert.equal(anim.name, 'fade');
    assert.equal(anim.duration, 1);
    assert.equal(anim.delay, Math.fround(0.2));
    assert.equal(anim.timingFunction, 'cubic-bezier(0.1, 0.7, 1, 0.1)');
    assert.equal(anim.iterationCount, 2);
    assert.equal(anim.direction, 'alternate');
    assert.equal(anim.fillMode, 'both');

    const steps = bound.parseAnimationShorthand('fade 1s steps(4, jump-both) both');
    assert.equal(steps.timingFunction, 'steps(4, jump-both)');

    const tr = bound.parseTransitionShorthand('opacity 0.5s cubic-bezier(0.42, 0, 0.58, 1) 0.1s');
    assert.equal(tr.property, 'opacity');
    assert.equal(tr.duration, 0.5);
    assert.equal(tr.delay, Math.fround(0.1));
    assert.equal(tr.timingFunction, 'cubic-bezier(0.42, 0, 0.58, 1)');

    // Invalid timing functions are rejected (null non-strict, typed error strict).
    for (const bad of [
      'fade 1s cubic-bezier(2, 0, 0, 1) both',
      'fade 1s steps(0) both',
      'fade 1s steps(1, jump-none) both',
    ]) {
      assert.equal(bound.parseAnimationShorthand(bad), null, `non-strict invalid timing: ${bad}`);
      assert.throws(
        () => bound.parseAnimationShorthand(bad, { strict: true }),
        (error) => {
          assert.ok(error instanceof ValueCoreAdapterError, `${bad}: ValueCoreAdapterError`);
          assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE);
          return true;
        },
        `strict invalid timing: ${bad}`,
      );
    }
    assert.equal(bound.parseTransitionShorthand('opacity 0.5s cubic-bezier(1.5, 0, 0, 1)'), null);
  });
  assert.equal(getValueCoreAdapterProvider(), INITIAL_VALUE_PROVIDER, 'provider restored after try/finally');

  // Fault-injected shorthand export returning OUT_OF_BOUNDS (11) must raise a
  // typed ValueCoreAdapterError (OOB), never a silent null/empty record.
  const instance = new WebAssembly.Instance(wasmModule, {});
  const realExports = instance.exports;
  const faultExports = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    faultExports[key] = typeof realExports[key] === 'function' ? (...args) => realExports[key](...args) : realExports[key];
  }
  faultExports.air_style_value_parse_animation_shorthand = () => 11;
  faultExports.air_style_value_error_code = () => 11;
  const faultAdapter = createValueCoreAdapter({ exports: faultExports, memory: realExports.memory });
  assert.throws(
    () => faultAdapter.parseAnimationShorthand('fade 1s linear'),
    (error) => {
      assert.ok(error instanceof ValueCoreAdapterError);
      assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
      assert.equal(error.status, 11);
      return true;
    },
    'status 11 must raise typed OOB error',
  );
});

test('T2 hygiene: test file and anim adapter imports match exact allowlists and module surface stays pure', () => {
  const fromSpecifiers = (text) => [...text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  const isAllowlistedImport = (spec, allowed) => allowed.has(spec);
  const testAllowedImports = new Set([
    'node:assert/strict',
    'node:fs',
    'node:test',
    'node:url',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-kernel-core/core-loader.mjs',
    '../../src/air-runtime/anim-kernel-adapter.mjs',
    '../../src/air-style/value-core-adapter.mjs',
  ]);
  const animAdapterAllowedImports = new Set([
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/style-side-tables-core.mjs',
    '../air-contracts/ust1-codec.mjs',
    '../air-kernel-core/capability-router.mjs',
    '../air-kernel-core/core-loader.mjs',
  ]);
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file uses LF only (0 CR)');
  const testSpecifiers = fromSpecifiers(source);
  assert.ok(testSpecifiers.length > 0, 'test file has imports');
  for (const spec of testSpecifiers) {
    assert.equal(isAllowlistedImport(spec, testAllowedImports), true, `test import ${spec} is allowlisted`);
  }
  assert.deepEqual(testSpecifiers.slice().sort(), [...testAllowedImports].sort(), 'test imports match the exact kernel allowlist');
  assert.equal(isAllowlistedImport('./evil-external-value-parser.mjs', testAllowedImports), false, 'test allowlist rejects an unknown parser specifier');
  assert.equal(/\bStyle\w*Resolver\b/.test(source), false, 'test file must not reference the style resolver class');
  // The adapter module the test drives imports only kernel/contract modules.
  const adapterSource = readFileSync(
    fileURLToPath(new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url)),
    'utf8',
  );
  const adapterSpecifiers = fromSpecifiers(adapterSource);
  assert.ok(adapterSpecifiers.length > 0, 'anim adapter has imports');
  for (const spec of adapterSpecifiers) {
    assert.equal(isAllowlistedImport(spec, animAdapterAllowedImports), true, `anim adapter import ${spec} is allowlisted`);
  }
  assert.deepEqual(adapterSpecifiers.slice().sort(), [...animAdapterAllowedImports].sort(), 'anim adapter imports match the exact kernel allowlist');
  assert.equal(isAllowlistedImport('./evil-external-value-parser.mjs', animAdapterAllowedImports), false, 'anim adapter allowlist rejects an unknown parser specifier');
  assert.equal(/\bStyle\w*Resolver\b/.test(adapterSource), false, 'anim adapter does not reference the style resolver class');

  // The committed wasm has the expected unified-core surface including M591 extras.
  const exportNames = WebAssembly.Module.exports(wasmModule).map((e) => e.name);
  assert.ok(exportNames.length >= 298, `dist export count ${exportNames.length}`);
  assert.equal(exportNames.filter((name) => name.startsWith('air_anim_')).length, 12, 'exactly 12 air_anim_* exports');
  assert.ok(exportNames.some((name) => name.startsWith('air_style_extras_')), 'M591 extras exports present');
  for (const name of ['air_style_value_parse_animation_shorthand', 'air_style_value_parse_transition_shorthand']) {
    assert.ok(exportNames.includes(name), `dist exports ${name}`);
  }
  // The value adapter and anim adapter are deterministic pure modules: the
  // same input sampled twice produces byte-identical output rows.
  const fixture = fadeFixture({ easingKind: EASING.keyword, easingKeyword: KEYWORD.ease });
  const run = () => {
    const res = adapter.sampleOnce({
      ust1: { tables: fixture.tables, strings: fixture.strings },
      keyframes: fixture.keyframesWords,
      styleRows: [fixture.row],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 500,
      flags: 1,
    });
    return Array.from(res.rows[0]);
  };
  assert.deepEqual(run(), run(), 'sampling is deterministic across repeated calls');
});
