/**
 * M164 (VALCUT VC5): render-plan-anim-records.mjs, render-plan-style.mjs and
 * style-record-v2-normalize.mjs are cut off the retired JS value parser and
 * route every remaining value operation (resolveLength, expandShorthand,
 * evaluateTimingFunction, sampleAnimationProgress, resolveClipPath,
 * serializeAnimationShorthand, serializeTransitionShorthand) through the bound
 * value-core adapter only.
 *
 * Loads the committed unified core `crates/audit-core/dist/audit_core.wasm`
 * with node:fs + WebAssembly and binds it via `setValueCoreAdapterProvider`,
 * saving/restoring the previous provider so global state never leaks. Expected
 * values are derived independently from the CSS spec (cubic-bezier math, TRBL
 * shorthand rules, length unit math, shorthand serialization elision rules),
 * never from the retired JS parser.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  normalizeTextDecoration,
  resolveBoxRadii,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  createTransitionRegistryOracle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  StyleRecordV2NormalizeError,
  normalizeStyleRecordV2Only,
  v2ClipPathsAgree,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the test-only SRH kernel harness
// (test/air-style/helpers/kernel-test-harness.mjs) is loaded through dynamic
// import(). Every style resolve below runs in the committed dist wasm.
const { createKernelTestHarness } = await import('../air-style/helpers/kernel-test-harness.mjs');

// Minimal inline DOM (the air-runtime source-scan forbids importing
// test/air-style/helpers.mjs from this directory).
let nextNodeId = 1;

function makeElement(tagName, className) {
  return {
    nodeId: nextNodeId++,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: className === undefined ? '' : className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function makeDocument(children) {
  const root = {
    nodeId: nextNodeId++,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;
const realAdapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(realAdapter);
});

test.afterEach(() => {
  setValueCoreAdapterProvider(realAdapter);
});

test.after(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

const SCOPE_SRC_FILES = Object.freeze([
  '../../src/air-runtime/render-plan-anim-records.mjs',
  '../../src/air-runtime/render-plan-style.mjs',
  '../../src/air-runtime/style-record-v2-normalize.mjs',
]);

function wrapExports(overrides = {}) {
  let lastErrorCode = 0;
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const value = realExports[key](...args);
      if (key.startsWith('air_style_value_') && typeof value === 'number') lastErrorCode = value >>> 0;
      return value;
    };
  }
  for (const [key, impl] of Object.entries(overrides)) {
    if (key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const value = impl(...args);
      if (key.startsWith('air_style_value_') && typeof value === 'number') lastErrorCode = value >>> 0;
      return value;
    };
  }
  out.air_style_value_error_code = () => lastErrorCode;
  return out;
}

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function assertClose(actual, expected, label, eps = 1e-6) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected}, got ${actual}`,
  );
}

// The kernel stores durations/delays in f32, so a serialized `0.3s` comes back
// as `0.30000001192092896s`; compare time tokens numerically, keywords exactly.
function assertCssTimeClose(actual, expected, label) {
  assert.equal(typeof actual, 'string', `${label}: expected a serialized string, got ${JSON.stringify(actual)}`);
  const a = actual.split(/\s+/).filter(Boolean);
  const e = expected.split(/\s+/).filter(Boolean);
  assert.equal(a.length, e.length, `${label}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
  for (let i = 0; i < e.length; i += 1) {
    const em = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(e[i]);
    if (em) {
      const am = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(a[i]);
      assert.ok(am, `${label}: token ${i} expected numeric ${e[i]}, got ${a[i]}`);
      assert.equal(am[2], em[2], `${label}: unit at token ${i}`);
      assertClose(Number(am[1]), Number(em[1]), `${label}: token ${i} value`);
    } else {
      assert.equal(a[i], e[i], `${label}: token ${i}`);
    }
  }
}

// Independent cubic-bezier evaluator (CSS Easing 1 §2.2): solve x(u) = t by
// bisection, then return y(u). Used to derive expected timing literals.
function cubicBezierAt(x1, y1, x2, y2, t) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  let lo = 0;
  let hi = 1;
  let u = t;
  for (let i = 0; i < 64; i += 1) {
    const x = ((ax * u + bx) * u + cx) * u;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) / 2;
  }
  return ((ay * u + by) * u + cy) * u;
}

function framesOf(prop, value0, value1) {
  return new Map([['k', [
    { offset: 0, declarations: { [prop]: value0 } },
    { offset: 1, declarations: { [prop]: value1 } },
  ]]]);
}

function assertTypedAdapterError(fn, code, label) {
  let caught = null;
  assert.throws(fn, (error) => {
    caught = error;
    return error instanceof ValueCoreAdapterError;
  }, `${label}: must throw ValueCoreAdapterError`);
  assert.equal(caught.code, code, `${label}: code`);
  return caught;
}

function assertClipCompareAdapterCauseError(fn, code, label) {
  let caught = null;
  assert.throws(fn, (error) => {
    caught = error;
    return error instanceof StyleRecordV2NormalizeError;
  }, `${label}: must throw StyleRecordV2NormalizeError`);
  assert.equal(caught.code, 'INVALID_CLIP_ROW', `${label}: outer code`);
  assert.equal(caught.causeCode, code, `${label}: causeCode`);
  assert.ok(caught.cause instanceof ValueCoreAdapterError, `${label}: cause is ValueCoreAdapterError`);
  assert.equal(caught.cause.code, code, `${label}: cause.code`);
  return caught.cause;
}

const VC5_IMPORT_ALLOWLISTS = Object.freeze({
  '../../src/air-runtime/render-plan-anim-records.mjs': Object.freeze([
    '../air-contracts/style-contract.mjs',
    '../air-style/value-core-adapter.mjs',
    '../air-style/value-tokenize.mjs',
    './anim-kernel-adapter.mjs',
    './render-plan-base.mjs',
    './render-plan-style.mjs',
    './style-record-v2-normalize.mjs',
  ]),
  '../../src/air-runtime/render-plan-style.mjs': Object.freeze([
    '../air-composite/filters.mjs',
    '../air-composite/group-layer.mjs',
    '../air-contracts/scene-validate.mjs',
    '../air-contracts/style-contract.mjs',
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/style-side-tables-core.mjs',
    '../air-style/value-core-adapter.mjs',
    '../air-style/value-tokenize.mjs',
    './render-plan-base.mjs',
    './render-plan-view.mjs',
    './style-record-v2-normalize.mjs',
  ]),
  '../../src/air-runtime/style-record-v2-normalize.mjs': Object.freeze([
    '../air-contracts/style-contract.mjs',
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/style-side-tables-core.mjs',
    '../air-font-stack/index.mjs',
    '../air-style/value-core-adapter.mjs',
  ]),
});

test('VC5 source: positive import allowlists in the three cut modules, LF only, zero node: imports', () => {
  for (const rel of SCOPE_SRC_FILES) {
    const allowlist = VC5_IMPORT_ALLOWLISTS[rel];
    assert.ok(Array.isArray(allowlist), `${rel}: positive allowlist is declared`);
    const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(source.includes('\r'), false, `${rel}: LF only`);
    const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)]
      .map((match) => match[1] || match[2]);
    assert.ok(specifiers.length > 0, `${rel}: has at least one import specifier`);
    for (const specifier of specifiers) {
      assert.equal(
        allowlist.includes(specifier),
        true,
        `${rel}: import specifier must be on the positive allowlist (got ${specifier})`,
      );
    }
    assert.deepEqual(
      [...new Set(specifiers)].sort(),
      [...allowlist].sort(),
      `${rel}: import specifier set equals the positive allowlist`,
    );
    assert.equal(
      allowlist.includes('./evil-external-value-parser.mjs'),
      false,
      `${rel}: allowlist predicate rejects a forged specifier outside the allowlist`,
    );
    assert.doesNotMatch(source, /\bfrom\s*['"]node:/, `${rel}: must not import node:*`);
    assert.doesNotMatch(source, /import\s*\(\s*['"]node:/, `${rel}: must not dynamic import node:*`);
  }
});

test('VC5 render-plan-style: resolveBoxRadii resolves lengths through the bound adapter', () => {
  const rect = { w: 200, h: 100 };
  assert.deepEqual(
    resolveBoxRadii({ radiusRaw: '10px' }, rect, {}),
    { radius: [10, 10, 10, 10], radiusY: [10, 10, 10, 10] },
  );
  assert.deepEqual(
    resolveBoxRadii({ radiusRaw: '1em 2rem' }, rect, { parentFontSize: 20, rootFontSize: 10 }),
    { radius: [20, 20, 20, 20], radiusY: [20, 20, 20, 20] },
  );
  assert.deepEqual(
    resolveBoxRadii({ radiusRaw: 'calc(10px + 5px)' }, rect, {}),
    { radius: [15, 15, 15, 15], radiusY: [15, 15, 15, 15] },
  );
  // 25% of width 200 = 50px; 50% of height 100 = 50px (elliptical slash form).
  assert.deepEqual(
    resolveBoxRadii({ radiusRaw: '25% / 50%' }, rect, {}),
    { radius: [50, 50, 50, 50], radiusY: [50, 50, 50, 50] },
  );
  // Horizontal percentages resolve against width 200 (20/40/60/80 px);
  // vertical percentages resolve against height 100 (10/20/30/40 px).
  assert.deepEqual(
    resolveBoxRadii({ radiusRaw: '10% 20% 30% 40%' }, rect, {}),
    { radius: [20, 40, 60, 80], radiusY: [10, 20, 30, 40] },
  );
});

test('VC5 render-plan-style: decoration lengths resolve through the bound adapter', () => {
  const deco = normalizeTextDecoration(
    { lines: ['underline'], textDecorationThickness: 'calc(1px + 3px)', textUnderlineOffset: '0.5em' },
    { fontSize: 20, rootFontSize: 10 },
  );
  assert.ok(deco, 'decoration record');
  assert.equal(deco.thickness, 4, 'calc(1px + 3px) = 4px');
  assert.equal(deco.offset, 10, '0.5em of 20px = 10px');
});

test('VC5 render-plan-anim-records: length, shorthand, timing and sampling route through the adapter', () => {
  const linearStyle = (extra = {}) => ({ animation: 'k 1s linear', fontSize: 20, ...extra });

  const borderWidth = sampleAnimatedStyle({
    style: linearStyle(),
    keyframesOf: framesOf('border-width', '10px', '20px'),
    timeMs: 500,
  });
  assert.equal(borderWidth.borderWidth, 15, '10px -> 20px at 50% linear = 15px');
  assert.deepEqual(borderWidth.borderWidths, [15, 15, 15, 15]);

  // `border` shorthand expands via the adapter: 2px->4px width, red->blue color, solid style.
  const border = sampleAnimatedStyle({
    style: linearStyle(),
    keyframesOf: framesOf('border', '2px solid red', '4px solid blue'),
    timeMs: 500,
  });
  assert.equal(border.borderWidth, 3, 'border shorthand width midpoint 3px');
  assert.deepEqual(border.borderColor, [0.5, 0, 0.5, 1], 'red -> blue premultiplied midpoint');
  assert.equal(border.borderStyle, 1, 'solid border style code');

  // `background` shorthand expands via the adapter: red -> blue at 25% = (0.75, 0, 0.25, 1).
  const background = sampleAnimatedStyle({
    style: linearStyle(),
    keyframesOf: framesOf('background', 'red', 'blue'),
    timeMs: 250,
  });
  assert.deepEqual(background.bgColor, [0.75, 0, 0.25, 1]);

  // ease-in = cubic-bezier(0.42, 0, 1, 1) at 0.5, derived independently.
  const easeIn = cubicBezierAt(0.42, 0, 1, 1, 0.5);
  const eased = sampleAnimatedStyle({
    style: { animation: 'k 1s ease-in', fontSize: 20 },
    keyframesOf: framesOf('opacity', '0', '1'),
    timeMs: 500,
  });
  assertClose(eased.opacity, easeIn, 'ease-in opacity at 50%');

  // steps(4, jump-start) at 0.3 = ceil(0.3 * 4) / 4 = 0.5.
  const stepped = sampleAnimatedStyle({
    style: { animation: 'k 1s steps(4, jump-start)', fontSize: 20 },
    keyframesOf: framesOf('opacity', '0', '1'),
    timeMs: 300,
  });
  assertClose(stepped.opacity, 0.5, 'steps(4, jump-start) opacity at 30%');
});

test('VC5 render-plan-anim-records: transition oracle samples timing functions through the adapter', () => {
  const base = {
    opacity: 1,
    transform: [1, 0, 0, 1, 0, 0],
    color: [0, 0, 0, 1],
    bgColor: [0, 0, 0, 0],
    borderColor: [0, 0, 0, 1],
    borderWidth: 0,
    borderStyle: 1,
    radius: [0, 0, 0, 0],
    visibility: 0,
    shadow: [],
  };

  const linear = createTransitionRegistryOracle();
  const node = {};
  const records = [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }];
  linear.advance({ node, computed: base, transitionRecords: records, timeMs: 0 });
  const started = linear.advance({ node, computed: { ...base, opacity: 0.2 }, transitionRecords: records, timeMs: 100 });
  assert.equal(started.overrides.opacity, 1, 'change frame paints before-change value');
  const mid = linear.advance({ node, computed: { ...base, opacity: 0.2 }, transitionRecords: records, timeMs: 200 });
  assertClose(mid.overrides.opacity, 0.8, 'linear transition midpoint (100ms of 400ms)');
  const settled = linear.advance({ node, computed: { ...base, opacity: 0.2 }, transitionRecords: records, timeMs: 600 });
  assert.equal(settled.overrides, null, 'settled transition drops the track');
  assert.equal(settled.settledCount, 1);

  // ease-in transition 1 -> 0 at 500ms of 1000ms: 1 - bezier(0.42,0,1,1,0.5).
  const easedReg = createTransitionRegistryOracle();
  const easedNode = {};
  const easedRecords = [{ property: 'opacity', duration: 1, delay: 0, timingFunction: 'ease-in' }];
  easedReg.advance({ node: easedNode, computed: base, transitionRecords: easedRecords, timeMs: 0 });
  easedReg.advance({ node: easedNode, computed: { ...base, opacity: 0 }, transitionRecords: easedRecords, timeMs: 100 });
  const easedMid = easedReg.advance({ node: easedNode, computed: { ...base, opacity: 0 }, transitionRecords: easedRecords, timeMs: 600 });
  assertClose(
    easedMid.overrides.opacity,
    1 - cubicBezierAt(0.42, 0, 1, 1, 0.5),
    'ease-in transition midpoint',
  );
});

test('VC5 style-record-v2-normalize: animation/transition shorthand serialization routes through the adapter', () => {
  const resolver = createKernelTestHarness([
    { selector: '.a', declarations: { animation: 'spin 1s linear infinite', transition: 'opacity 300ms ease' } },
    { selector: '.b', declarations: { animation: 'fade 2s ease-in-out 500ms 3 alternate both paused', transition: 'transform 1s linear 200ms' } },
  ]);
  try {
    const a = makeElement('div', 'a');
    const b = makeElement('div', 'b');
    const root = makeDocument([a, b]);
    const res = resolver.resolveTree(root, { viewport: { width: 1000, height: 800 } });
    const tables = resolver.getStyleRecordV2SideTables();

    const styleA = normalizeStyleRecordV2Only({ words: res.stylesV2.get(a), tables });
    // ease is the initial transition timing so it is elided; linear is kept.
    assert.equal(styleA.animation, 'spin 1s linear infinite');
    assertCssTimeClose(styleA.transition, 'opacity 0.3s', 'a transition');

    const styleB = normalizeStyleRecordV2Only({ words: res.stylesV2.get(b), tables });
    assert.equal(styleB.animation, 'fade 2s 0.5s ease-in-out 3 alternate both paused');
    assertCssTimeClose(styleB.transition, 'transform 1s 0.2s linear', 'b transition');
  } finally {
    resolver.dispose();
  }
});

test('VC5 style-record-v2-normalize: v2ClipPathsAgree resolves clip geometry through the adapter', () => {
  const centerKeyword = {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: 'px' },
    position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
  };
  // Same geometry written with 50%/50% lengths: JSON differs, resolved geometry agrees.
  const centerPercent = {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: 'px' },
    position: { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
  };
  assert.notEqual(JSON.stringify(centerKeyword), JSON.stringify(centerPercent));
  assert.equal(v2ClipPathsAgree(centerKeyword, centerPercent), true, 'center == 50% 50% geometry');

  const smaller = {
    type: 'circle',
    radius: { type: 'length', value: 10, unit: 'px' },
    position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
  };
  assert.equal(v2ClipPathsAgree(centerKeyword, smaller), false, 'different radius disagrees');
  assert.equal(v2ClipPathsAgree(null, null), true, 'both absent agree');
  assert.equal(v2ClipPathsAgree(null, centerKeyword), false, 'one absent disagrees');
});

test('VC5 fail-closed: unbound provider throws typed MISSING_EXPORTS with adapter-unbound reason on every cut entry point', () => {
  const resolver = createKernelTestHarness([
    { selector: '.a', declarations: { animation: 'spin 1s linear infinite' } },
  ]);
  const a = makeElement('div', 'a');
  const root = makeDocument([a]);
  const res = resolver.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  const tables = resolver.getStyleRecordV2SideTables();
  const row = res.stylesV2.get(a);
  resolver.dispose();

  const structuredStyle = {
    animations: [{
      name: 'k', duration: 1, timingFunction: 'linear', iterationCount: 1,
      direction: 'normal', fillMode: 'both', playState: 'running',
    }],
  };
  const shapeKeyword = {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: 'px' },
    position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
  };
  const shapePercent = {
    type: 'circle',
    radius: { type: 'length', value: 50, unit: 'px' },
    position: { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
  };

  const cases = [
    ['parseLength via resolveBoxRadii', 'parseLength', () => resolveBoxRadii({ radiusRaw: '12px' }, { w: 100, h: 50 }, {})],
    ['sampleAnimationProgress via sampleAnimatedStyle', 'sampleAnimationProgress', () => sampleAnimatedStyle({
      style: structuredStyle,
      keyframesOf: framesOf('opacity', '0', '1'),
      timeMs: 500,
    })],
    ['serializeAnimationShorthand via normalizeStyleRecordV2Only', 'serializeAnimationShorthand', () => normalizeStyleRecordV2Only({ words: row, tables })],
    ['resolveClipPath via v2ClipPathsAgree', 'resolveClipPath', () => v2ClipPathsAgree(shapeKeyword, shapePercent)],
  ];

  for (const provider of [null, () => null]) {
    withProvider(provider, () => {
      for (const [label, operation, fn] of cases) {
        const isClipCompare = operation === 'resolveClipPath';
        const caught = isClipCompare
          ? assertClipCompareAdapterCauseError(fn, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, label)
          : assertTypedAdapterError(fn, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, label);
        assert.equal(caught.details.operation, operation, `${label}: operation`);
        assert.equal(caught.details.reason, 'value-core-adapter-unbound', `${label}: reason`);
      }
    });
  }
});

test('VC5 fail-closed: missing kernel export and status 11 kernel faults propagate as typed ValueCoreAdapterError', () => {
  // Missing export: resolveLength never falls back to JS math.
  const noLength = wrapExports();
  delete noLength.air_style_value_resolve_length;
  const noLengthAdapter = createValueCoreAdapter({ exports: noLength, memory: realMemory });
  withProvider(noLengthAdapter, () => {
    const caught = assertTypedAdapterError(
      () => resolveBoxRadii({ radiusRaw: '12px' }, { w: 100, h: 50 }, {}),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      'missing resolve_length export',
    );
    assert.equal(caught.details.operation, 'resolveLength');
  });

  // Status 11 (OOB) on the target export must propagate, never be swallowed into null.
  const resolver = createKernelTestHarness([{ selector: '.a', declarations: { animation: 'spin 1s linear infinite' } }]);
  const a = makeElement('div', 'a');
  const res = resolver.resolveTree(makeDocument([a]), { viewport: { width: 1000, height: 800 } });
  const tables = resolver.getStyleRecordV2SideTables();
  const row = res.stylesV2.get(a);
  resolver.dispose();

  const faultAdapters = [
    {
      name: 'air_style_value_resolve_length',
      operation: 'resolveLength',
      fn: () => resolveBoxRadii({ radiusRaw: '12px' }, { w: 100, h: 50 }, {}),
    },
    {
      name: 'air_style_value_expand_shorthand',
      operation: 'expandShorthand',
      fn: () => sampleAnimatedStyle({
        style: { animation: 'k 1s linear', fontSize: 20 },
        keyframesOf: framesOf('background', 'red', 'blue'),
        timeMs: 500,
      }),
    },
    {
      name: 'air_style_value_evaluate_timing_function',
      operation: 'evaluateTimingFunction',
      fn: () => sampleAnimatedStyle({
        style: { animation: 'k 1s linear', fontSize: 20 },
        keyframesOf: framesOf('opacity', '0', '1'),
        timeMs: 500,
      }),
    },
    {
      name: 'air_style_value_sample_animation_progress',
      operation: 'sampleAnimationProgress',
      fn: () => sampleAnimatedStyle({
        style: {
          animations: [{
            name: 'k', duration: 1, timingFunction: 'linear', iterationCount: 1,
            direction: 'normal', fillMode: 'both', playState: 'running',
          }],
        },
        keyframesOf: framesOf('opacity', '0', '1'),
        timeMs: 500,
      }),
    },
    {
      name: 'air_style_value_serialize_animation_shorthand',
      operation: 'serializeAnimationShorthand',
      fn: () => normalizeStyleRecordV2Only({ words: row, tables }),
    },
    {
      name: 'air_style_value_resolve_clip_path',
      operation: 'resolveClipPath',
      fn: () => {
        // Distinct JSON but identical geometry forces the adapter resolve path
        // (v2ClipPathsAgree short-circuits identical JSON).
        const keyword = {
          type: 'circle',
          radius: { type: 'length', value: 50, unit: 'px' },
          position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
        };
        const percent = {
          type: 'circle',
          radius: { type: 'length', value: 50, unit: 'px' },
          position: { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
        };
        return v2ClipPathsAgree(keyword, percent);
      },
    },
  ];

  for (const { name, operation, fn } of faultAdapters) {
    const faultAdapter = createValueCoreAdapter({
      exports: wrapExports({ [name]: () => 11 }),
      memory: realMemory,
    });
    withProvider(faultAdapter, () => {
      const caught = operation === 'resolveClipPath'
        ? assertClipCompareAdapterCauseError(fn, VALUE_CORE_ADAPTER_ERROR.OOB, `status 11 on ${name}`)
        : assertTypedAdapterError(fn, VALUE_CORE_ADAPTER_ERROR.OOB, `status 11 on ${name}`);
      assert.equal(caught.status, 11, `${name}: status`);
      assert.equal(caught.details.operation, operation, `${name}: operation`);
    });
  }
});
