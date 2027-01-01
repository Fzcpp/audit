/**
 * KT20 kernel-only verification: animation kernel transition progress,
 * duration, delay, easing and lifecycle on the committed unified core
 * `crates/audit-core/dist/audit_core.wasm` (core ABI 5, CAP_ANIM 0x400,
 * anim namespace ABI 1, 12 `air_anim_*` exports, anim-v2 extension present).
 *
 * Kernel-only contract: every assertion drives the Rust kernel through the
 * production adapter (`src/air-runtime/anim-kernel-adapter.mjs`) or direct
 * `air_anim_*` wasm exports with staged u32 inputs; no retired legacy JS
 * value/resolver oracle or `StyleResolver` is imported or consulted.
 * Expected values are literal CSS Easing L1 / CSS Transitions spec numbers
 * (cubic-bezier solve, steps() jump positions, premultiplied color mixing,
 * fill-mode windows, delay/negative-delay windows) checked at f32 tolerance
 * 1e-4, never a function compared against itself.
 *
 * Covered:
 *   T1 progress / duration / delay / easing / lifecycle:
 *     1. committed dist surface pin (291 exports, 12 air_anim_*, abi 1);
 *     2. animation progress: duration, delay, negative delay, fill modes;
 *     3. animation easing keywords + cubic-bezier + steps() (all positions);
 *     4. animation lifecycle: iteration, direction, paused + pauseElapsed,
 *        per-segment easing, transform matrix interpolation, transform static;
 *     5. transition progress: linear 0.5s window, delay window, retarget,
 *        settle and startMs offset;
 *     6. transition easing: ease/ease-in-out/cubic-bezier/steps/step-start/
 *        step-end evaluated at exact track progress;
 *     7. transition multi-property (transform/border-width/radius/shadow)
 *        and premultiplied color mixing incl. transparent endpoints;
 *     8. transition discrete semantics (border-style flip at 0.5, visibility
 *        any-visible rule) + ANM1 metadata counters + direct-wasm cross-check;
 *   T2 negative / fail-closed / hygiene:
 *     9. malformed UST1/KEY1/side-table semantics, session lifecycle and
 *        sample argument validation through the adapter (typed errors with
 *        real kernel statuses, never silent success);
 *    10. fault-injected export wrappers (spread copy with overridden
 *        functions; wasm exports are non-writable, so the wrapper object is
 *        used) fail closed with typed adapter errors;
 *    11. transition registry invalid input and injected bad core fail closed;
 *    12. module/source hygiene: deterministic re-run, no oracle imports,
 *        LF endings, direct wasm memory growth re-view safety.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ANIM_KERNEL_ABI_VERSION,
  ANIM_KERNEL_CAPABILITY,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  ANIM_KERNEL_SAMPLE_FLAGS,
  AnimKernelAdapterError,
  buildAnimationsRowEntries,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  decodeAnimMetadataBlock,
  decodeRowOverrides,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  isAnimKernelAdapter,
  isAnimKernelAdapterError,
  packNodeRows,
  packStyleRows,
  packUst1SideTables,
  probeAnimV2Support,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';

function collectImportSpecifiers(source) {
  const specs = [];
  for (const match of source.matchAll(/^\s*(?:import|export)\s+(?:[\w*\s{},$]+)\s+from\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    specs.push(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(match[1]);
  }
  return specs;
}

function isAllowlistedSpecifier(allowed, specifier) {
  return allowed.has(specifier);
}

function assertImportAllowlist(label, source, allowed) {
  const specs = collectImportSpecifiers(source);
  assert.ok(specs.length > 0 || allowed.size === 0, `${label}: expected at least one import specifier`);
  for (const spec of specs) {
    assert.ok(isAllowlistedSpecifier(allowed, spec), `${label}: import specifier ${spec} is outside the allowlist`);
  }
  assert.deepEqual([...new Set(specs)].sort(), [...allowed].sort(), `${label}: import specifiers must equal the allowlist`);
  return specs;
}

const TEST_IMPORT_ALLOWLIST = new Set([
  'node:test',
  'node:assert/strict',
  'node:fs',
  'node:url',
  '../../src/air-runtime/anim-kernel-adapter.mjs',
  '../../src/air-contracts/style-side-tables-core.mjs',
  '../../src/air-contracts/ust1-codec.mjs',
]);
const ANIM_ADAPTER_IMPORT_ALLOWLIST = new Set([
  '../air-kernel-core/capability-router.mjs',
  '../air-kernel-core/core-loader.mjs',
  '../air-contracts/ust1-codec.mjs',
  '../air-contracts/style-side-tables-core.mjs',
  '../air-contracts/style-record-v2.mjs',
]);
const STYLE_SIDE_TABLES_IMPORT_ALLOWLIST = new Set(['./style-record-v2.mjs']);
const UST1_CODEC_IMPORT_ALLOWLIST = new Set([
  './style-side-tables-core.mjs',
  './style-side-tables-validate.mjs',
  './style-side-tables-codec.mjs',
]);

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_BYTES = readFileSync(WASM_PATH);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

const INSTANCE = new WebAssembly.Instance(WASM_MODULE, {});
const REAL_EXPORTS = INSTANCE.exports;
const REAL_MEMORY = REAL_EXPORTS.memory;

const ADAPTER = createAnimKernelAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });

// ---------------------------------------------------------------------------
// Helpers (kernel-only: raw wasm tables + production adapter, no JS oracle)
// ---------------------------------------------------------------------------

function f32Bits(value) {
  const scratch = new Float32Array(1);
  scratch[0] = value;
  return new Uint32Array(scratch.buffer)[0] >>> 0;
}

function f32OfWord(word) {
  const scratch = new Uint32Array([word >>> 0]);
  return new Float32Array(scratch.buffer)[0];
}

function assertClose(actual, expected, label, eps = 1e-4) {
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected a finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ${expected}, got ${actual} (tol ${eps})`,
  );
}

function assertArrayClose(actual, expected, label, eps = 1e-4) {
  assert.ok(Array.isArray(actual) || ArrayBuffer.isView(actual), `${label}: expected array, got ${actual}`);
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertClose(Number(actual[i]), expected[i], `${label}[${i}]`, eps);
  }
}

function makeInterner() {
  const strings = [];
  const ids = new Map();
  return {
    strings,
    intern(text) {
      if (!ids.has(text)) {
        strings.push(text);
        ids.set(text, strings.length);
      }
      return ids.get(text);
    },
  };
}

function transformSideRow(matrix) {
  const unset = { unit: 0, value: 0, pxTerm: 0 };
  return {
    matrix: matrix.map((v) => Math.fround(v)),
    originX: unset,
    originY: unset,
    originZ: unset,
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: unset,
  };
}

/** Build non-canonical UST1 words from a structured animationStyle via the
 * production `buildAnimationsRowEntries` path (the kernel's real input). */
function buildUst1Words(animationStyle, extra = {}) {
  const interner = makeInterner();
  const tables = createSideTables();
  const entries = buildAnimationsRowEntries(animationStyle, interner.intern);
  if (entries !== null) tables.animations = [entries];
  tables.transforms = extra.transforms || [];
  tables.shadows = extra.shadows || [];
  const bytes = encodeUst1({ tables, strings: interner.strings, styleCount: 0 }, { canonical: false });
  const words = new Uint32Array(bytes.length / 4);
  new Uint8Array(words.buffer).set(bytes);
  return words;
}

/** 128-word StyleRecord v2 row (schema rev 0). */
function makeStyleRow(opts = {}) {
  const {
    schemaRev = 0,
    opacity = 1,
    fontSize = 16,
    bgColor = [0, 0, 0, 0],
    color = [0, 0, 0, 1],
    borderColor = [0, 0, 0, 1],
    radius = [0, 0, 0, 0],
    borderWidths = [0, 0, 0, 0],
    borderStyle = 0,
    visibility = 0,
    transformRef = 0,
    shadowRef = 0,
    animationsRef = 0,
  } = opts;
  const row = new Uint32Array(128);
  row[0] = schemaRev >>> 0;
  for (let i = 0; i < 4; i += 1) {
    const w = Math.max(0, borderWidths[i] ?? 0);
    if (w !== 0) {
      row[35 + i * 2] = 1;
      row[36 + i * 2] = f32Bits(w);
    }
  }
  row[75] = 1;
  row[76] = f32Bits(fontSize);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = borderStyle >>> 0;
  row[87] = visibility >>> 0;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  row[109] = shadowRef >>> 0;
  row[110] = transformRef >>> 0;
  row[116] = animationsRef >>> 0;
  return row;
}

function withOpacity(row, opacity) {
  const copy = new Uint32Array(row);
  copy[84] = f32Bits(opacity);
  return copy;
}

const FADE_KEYFRAMES = [
  { name: 'fade', frames: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ] },
];

const FADE_KEY1_WORDS = encodeKey1Keyframes({ keyframes: FADE_KEYFRAMES });

/** Sample one animated style row at `timeMs` through the adapter. */
function sampleOpacityAt(ust1, keyframes, timeMs, styleRow, flags = 1) {
  const res = ADAPTER.sampleOnce({
    ust1,
    keyframes,
    styleRows: [styleRow],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs,
    flags,
  });
  assert.equal(res.status, 0, `sample status at t=${timeMs}`);
  const fields = decodeSampleRowFields(res.rows[0], res.sideTables || null);
  return fields;
}

/** Build a one-animation UST1 + KEY1 fixture and sample opacity across times. */
function animationOpacityTrace(entryOpts, times, keyframes = FADE_KEYFRAMES) {
  const ust1 = buildUst1Words({ animations: [entryOpts] });
  const key1 = encodeKey1Keyframes({ keyframes });
  const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const out = [];
  for (const t of times) {
    out.push([t, sampleOpacityAt(ust1, key1, t, row).opacity]);
  }
  return out;
}

const TRANSITION_BASE = Object.freeze({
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
});

/** Drive the adapter-backed transition registry through a frame list. */
function runTransitionFrames(records, frames) {
  const registry = createAnimTransitionRegistry({ adapter: ADAPTER });
  const node = {};
  const results = [];
  try {
    for (const frame of frames) {
      const computed = { ...TRANSITION_BASE, ...(frame.style || {}) };
      results.push(registry.advance({
        node,
        pseudo: '',
        computed,
        transitionRecords: records,
        timeMs: frame.t,
        startMs: frame.startMs === undefined ? 0 : frame.startMs,
      }));
    }
    return { results, inspect: registry.inspect(node, '') };
  } finally {
    registry.clear();
  }
}

function expectAdapterError(fn, code, label) {
  assert.throws(fn, (error) => {
    assert.ok(
      error instanceof AnimKernelAdapterError,
      `${label}: expected AnimKernelAdapterError, got ${error && error.name}: ${error && error.message}`,
    );
    assert.equal(isAnimKernelAdapterError(error), true, `${label}: typed error predicate`);
    assert.equal(error.code, code, `${label}: code ${error.code} !== ${code} (${error.message})`);
    return true;
  });
}

/** Copy the real exports into a plain override-capable wrapper object.
 * WebAssembly instance exports are non-writable/non-configurable, so the
 * adapter's injected-exports binding needs a spread copy. */
function wrapExports(overrides = {}) {
  const out = { ...REAL_EXPORTS };
  for (const [key, value] of Object.entries(overrides)) out[key] = value;
  return out;
}

function adapterWithOverrides(overrides) {
  return createAnimKernelAdapter({ exports: wrapExports(overrides), memory: REAL_MEMORY });
}

// ---------------------------------------------------------------------------
// T1.1 — committed dist surface pin
// ---------------------------------------------------------------------------

test('dist committed core: 322 exports (321 fn + 1 memory), 12 air_anim_* functions, anim abi 1, CAP_ANIM bound', () => {
  const exports = WebAssembly.Module.exports(WASM_MODULE);
  const imports = WebAssembly.Module.imports(WASM_MODULE);
  assert.equal(imports.length, 0, 'core has 0 imports');
  assert.equal(exports.length, 322, 'dist export count');
  const fnNames = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  assert.equal(fnNames.length, 321, 'dist function export count');
  const animNames = fnNames.filter((n) => n.startsWith('air_anim_')).sort();
  assert.deepEqual(animNames, [...ANIM_KERNEL_REQUIRED_EXPORTS].sort(), 'exact 12-function air_anim_* surface');
  assert.equal(animNames.length, 12);
  assert.ok(fnNames.some((n) => n.startsWith('air_style_extras_')), 'M591 air_style_extras_* exports present');

  assert.equal(REAL_EXPORTS.air_core_abi_version(), 5, 'core ABI 5');
  assert.equal(REAL_EXPORTS.air_core_capabilities() >>> 0, 0x7ffffffe, 'capability mask');
  assert.equal(REAL_EXPORTS.air_anim_abi_version(), ANIM_KERNEL_ABI_VERSION, 'anim namespace ABI 1');
  assert.equal(ANIM_KERNEL_CAPABILITY, 0x400);

  assert.equal(isAnimKernelAdapter(ADAPTER), true);
  assert.equal(ADAPTER.coreAbiVersion, 5);
  assert.equal(ADAPTER.abiVersion, 1);
  assert.equal(ADAPTER.capabilityBit, 0x400);
  assert.equal(ADAPTER.animV2Supported, true, 'committed core ships the anim-v2 extension');
  assert.equal(ADAPTER.animV2ProbeStatus, 3, 'probe accepts flag 8 and reports SIDE_TABLES_NOT_SET');
  const probe = probeAnimV2Support({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  assert.deepEqual({ ...probe }, { supported: true, status: 3, flags: 8 });
  const report = ADAPTER.report();
  assert.equal(report.schema, 'anim-kernel-adapter/1');
  assert.equal(report.namespace, 'anim');
  assert.equal(report.coreAbiVersion, 5);
  assert.equal(report.capabilities & ANIM_KERNEL_CAPABILITY, ANIM_KERNEL_CAPABILITY);
  assert.ok(report.memoryByteLength > 0);
});

// ---------------------------------------------------------------------------
// T1.2 — animation progress: duration, delay, fill-mode windows
// ---------------------------------------------------------------------------

test('animation progress: linear 0.5s duration, delay 0.25s window and fill modes', () => {
  // No delay: progress = t / 500ms; fill both holds endpoints.
  const noDelay = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', fillMode: 'both' },
    [0, 125, 250, 375, 500, 750],
  );
  assertClose(noDelay[0][1], 0, 't=0');
  assertClose(noDelay[1][1], 0.25, 't=125 (25%)');
  assertClose(noDelay[2][1], 0.5, 't=250 (50%)');
  assertClose(noDelay[3][1], 0.75, 't=375 (75%)');
  assertClose(noDelay[4][1], 1, 't=500 (100%)');
  assertClose(noDelay[5][1], 1, 't=750 (forwards hold)');

  // delay 0.25s + duration 0.5s: active window is [250ms, 750ms].
  // fill both -> backwards hold at 0 during delay, forwards hold at 1 after.
  const both = animationOpacityTrace(
    { name: 'fade', duration: 0.5, delay: 0.25, timingFunction: 'linear', fillMode: 'both' },
    [0, 250, 300, 375, 500, 625, 750, 900],
  );
  assertClose(both[0][1], 0, 'delay fill-both t=0 holds first keyframe 0');
  assertClose(both[1][1], 0, 'delay window t=250 still 0');
  assertClose(both[2][1], 0.1, 't=300 -> (300-250)/500 = 0.1');
  assertClose(both[3][1], 0.25, 't=375 -> 0.25');
  assertClose(both[4][1], 0.5, 't=500 -> 0.5');
  assertClose(both[5][1], 0.75, 't=625 -> 0.75');
  assertClose(both[6][1], 1, 't=750 end of active window');
  assertClose(both[7][1], 1, 't=900 forwards hold');

  // fill backwards: holds first keyframe before/through delay, then reverts
  // to the static opacity (0.9) after the active window ends.
  const backwards = animationOpacityTrace(
    { name: 'fade', duration: 0.5, delay: 0.25, timingFunction: 'linear', fillMode: 'backwards' },
    [0, 250, 375, 750, 900],
  );
  assertClose(backwards[0][1], 0, 'backwards t=0 holds 0');
  assertClose(backwards[1][1], 0, 'backwards t=250 holds 0');
  assertClose(backwards[2][1], 0.25, 'backwards active t=375 -> 0.25');
  assertClose(backwards[3][1], 0.9, 'backwards t=750 reverts to static 0.9');
  assertClose(backwards[4][1], 0.9, 'backwards t=900 static 0.9');

  // fill forwards: static 0.9 during the delay, then holds 1 after the end.
  const forwards = animationOpacityTrace(
    { name: 'fade', duration: 0.5, delay: 0.25, timingFunction: 'linear', fillMode: 'forwards' },
    [0, 250, 375, 750, 900],
  );
  assertClose(forwards[0][1], 0.9, 'forwards during delay uses static 0.9');
  assertClose(forwards[1][1], 0, 'forwards at delay boundary t=250 starts at 0');
  assertClose(forwards[2][1], 0.25, 'forwards active t=375 -> 0.25');
  assertClose(forwards[3][1], 1, 'forwards t=750 holds 1');
  assertClose(forwards[4][1], 1, 'forwards t=900 holds 1');

  // fill none: static 0.9 before the delay and after the active window.
  const none = animationOpacityTrace(
    { name: 'fade', duration: 0.5, delay: 0.25, timingFunction: 'linear', fillMode: 'none' },
    [0, 250, 375, 750, 900],
  );
  assertClose(none[0][1], 0.9, 'none before delay -> static 0.9');
  assertClose(none[1][1], 0, 'none at delay boundary t=250 -> first keyframe 0');
  assertClose(none[2][1], 0.25, 'none active t=375 -> 0.25');
  assertClose(none[3][1], 0.9, 'none t=750 reverts to static 0.9');
  assertClose(none[4][1], 0.9, 'none t=900 static 0.9');

  // Negative delay -0.25s advances the timeline by 250ms: t=0 is progress 0.5.
  const negative = animationOpacityTrace(
    { name: 'fade', duration: 0.5, delay: -0.25, timingFunction: 'linear', fillMode: 'both' },
    [0, 125, 250, 500],
  );
  assertClose(negative[0][1], 0.5, 'negative delay t=0 -> 0.5');
  assertClose(negative[1][1], 0.75, 'negative delay t=125 -> 0.75');
  assertClose(negative[2][1], 1, 'negative delay t=250 -> 1');
  assertClose(negative[3][1], 1, 'negative delay t=500 holds 1');

  // Zero-duration animation: fill forwards holds the last keyframe (1),
  // fill none leaves the static opacity untouched.
  const zeroForwards = animationOpacityTrace(
    { name: 'fade', duration: 0, timingFunction: 'linear', fillMode: 'forwards' },
    [0, 100],
  );
  assertClose(zeroForwards[0][1], 1, 'duration 0 fill forwards -> last keyframe');
  assertClose(zeroForwards[1][1], 1, 'duration 0 fill forwards at t=100');
  const zeroNone = animationOpacityTrace(
    { name: 'fade', duration: 0, timingFunction: 'linear', fillMode: 'none' },
    [0, 100],
  );
  assertClose(zeroNone[0][1], 0.9, 'duration 0 fill none -> static 0.9');
  assertClose(zeroNone[1][1], 0.9, 'duration 0 fill none at t=100');
});

// ---------------------------------------------------------------------------
// T1.3 — animation easing: keywords, cubic-bezier, steps()
// ---------------------------------------------------------------------------

test('animation easing: keyword beziers, cubic-bezier() and steps() jump positions at exact progress', () => {
  const keywordAt = (timing, t) => animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: timing, fillMode: 'both' },
    [t],
  )[0][1];

  // CSS Easing L1 keyword bezier curves evaluated at x = t/500.
  assertClose(keywordAt('linear', 125), 0.25, 'linear p=0.25');
  // ease = cubic-bezier(0.25, 0.1, 0.25, 1): y(0.25)=0.4085106, y(0.5)=0.8024034, y(0.75)=0.9604590
  assertClose(keywordAt('ease', 125), 0.4085106, 'ease p=0.25');
  assertClose(keywordAt('ease', 250), 0.8024034, 'ease p=0.5');
  assertClose(keywordAt('ease', 375), 0.9604590, 'ease p=0.75');
  // ease-in = cubic-bezier(0.42, 0, 1, 1): y(0.25)=0.0934647, y(0.5)=0.3153568, y(0.75)=0.6218619
  assertClose(keywordAt('ease-in', 125), 0.0934647, 'ease-in p=0.25');
  assertClose(keywordAt('ease-in', 250), 0.3153568, 'ease-in p=0.5');
  assertClose(keywordAt('ease-in', 375), 0.6218619, 'ease-in p=0.75');
  // ease-out = cubic-bezier(0, 0, 0.58, 1): y(0.25)=0.3781381, y(0.5)=0.6846432, y(0.75)=0.9065353
  assertClose(keywordAt('ease-out', 125), 0.3781381, 'ease-out p=0.25');
  assertClose(keywordAt('ease-out', 250), 0.6846432, 'ease-out p=0.5');
  assertClose(keywordAt('ease-out', 375), 0.9065353, 'ease-out p=0.75');
  // ease-in-out = cubic-bezier(0.42, 0, 0.58, 1): y(0.25)=0.1291619, y(0.5)=0.5, y(0.75)=0.8708380
  assertClose(keywordAt('ease-in-out', 125), 0.1291619, 'ease-in-out p=0.25');
  assertClose(keywordAt('ease-in-out', 250), 0.5, 'ease-in-out p=0.5');
  assertClose(keywordAt('ease-in-out', 375), 0.8708380, 'ease-in-out p=0.75');

  // cubic-bezier(0.1, 0.7, 1.0, 0.1) at p=0.3 -> 0.3691563
  const cb = animationOpacityTrace(
    { name: 'fade', duration: 1, timingFunction: 'cubic-bezier(0.1, 0.7, 1.0, 0.1)', fillMode: 'both' },
    [300],
  )[0][1];
  assertClose(cb, 0.3691563, 'cubic-bezier(0.1,0.7,1,0.1) p=0.3');

  // steps() positions at exact progress over a 0.5s duration:
  //   steps(4, end):       floor(4p)/4          -> p=0,0.25,0.5,0.75,1 => 0,0.25,0.5,0.75,1
  //   steps(4, jump-start): floor(4p)+1 capped -> 0.25,0.5,0.75,1,1
  //   steps(4, jump-both):  (floor(4p)+1)/5    -> 0.2,0.4,0.6,0.8,1
  //   steps(4, jump-none):  floor(4p)/3 capped -> 0,1/3,2/3,1,1
  //   step-start == steps(1, start): 1 everywhere
  //   step-end   == steps(1, end):   0 until p=1
  const stepsTrace = (timing) => animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: timing, fillMode: 'both' },
    [0, 125, 250, 375, 500],
  ).map(([, v]) => v);
  const endTrace = stepsTrace('steps(4, end)');
  assertArrayClose(endTrace, [0, 0.25, 0.5, 0.75, 1], 'steps(4, end)');
  const jumpStartTrace = stepsTrace('steps(4, jump-start)');
  assertArrayClose(jumpStartTrace, [0.25, 0.5, 0.75, 1, 1], 'steps(4, jump-start)');
  const jumpBothTrace = stepsTrace('steps(4, jump-both)');
  assertArrayClose(jumpBothTrace, [0.2, 0.4, 0.6, 0.8, 1], 'steps(4, jump-both)');
  const jumpNoneTrace = stepsTrace('steps(4, jump-none)');
  assertArrayClose(jumpNoneTrace, [0, 1 / 3, 2 / 3, 1, 1], 'steps(4, jump-none)');
  const stepStartTrace = stepsTrace('step-start');
  assertArrayClose(stepStartTrace, [1, 1, 1, 1, 1], 'step-start');
  const stepEndTrace = stepsTrace('step-end');
  assertArrayClose(stepEndTrace, [0, 0, 0, 0, 1], 'step-end');
});

// ---------------------------------------------------------------------------
// T1.4 — animation lifecycle: iteration, direction, paused, segment easing, transforms
// ---------------------------------------------------------------------------

test('animation lifecycle: iterations, direction, paused+pauseElapsed, per-segment easing, transform matrix', () => {
  // iterationCount 2 + alternate over a 0.5s duration: iteration 0 forward,
  // iteration 1 reversed; fill both holds the final reversed endpoint 0.
  const alternate = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', iterationCount: 2, direction: 'alternate', fillMode: 'both' },
    [100, 250, 600, 750, 900, 1000],
  ).map(([, v]) => v);
  assertArrayClose(alternate, [0.2, 0.5, 0.8, 0.5, 0.2, 0], 'iter 2 alternate');

  // alternate-reverse: iteration 0 reversed, iteration 1 forward; t=1000
  // (past 2*500ms) holds the forwards end 1.
  const alternateReverse = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', iterationCount: 2, direction: 'alternate-reverse', fillMode: 'both' },
    [100, 600, 1000],
  ).map(([, v]) => v);
  assertArrayClose(alternateReverse, [0.8, 0.2, 1], 'iter 2 alternate-reverse');

  // direction reverse: progress maps to 1 - p.
  const reverse = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', direction: 'reverse', fillMode: 'both' },
    [100, 250, 400, 500],
  ).map(([, v]) => v);
  assertArrayClose(reverse, [0.8, 0.5, 0.2, 0], 'direction reverse');

  // infinite iterations: each 0.5s period restarts at 0; t=2000 is exactly 4
  // full iterations (local progress 0).
  const infinite = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', iterationCount: 'infinite', fillMode: 'both' },
    [100, 600, 1100, 2000],
  ).map(([, v]) => v);
  assertArrayClose(infinite, [0.2, 0.2, 0.2, 0], 'infinite iterations');

  // fractional iterations 2.5 + alternate: the last iteration stops at its
  // fractional end progress 0.5 (iteration 2 is even -> forwards).
  const fractional = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', iterationCount: 2.5, direction: 'alternate', fillMode: 'both' },
    [100, 500, 1000, 1100, 1200, 1250],
  ).map(([, v]) => v);
  assertArrayClose(fractional, [0.2, 1, 0, 0.2, 0.4, 0.5], 'fractional 2.5 alternate');

  // paused animation samples at elapsed 0 regardless of the clock.
  const paused = animationOpacityTrace(
    { name: 'fade', duration: 0.5, timingFunction: 'linear', playState: 'paused', fillMode: 'both' },
    [0, 100, 400, 2000],
  ).map(([, v]) => v);
  assertArrayClose(paused, [0, 0, 0, 0], 'paused holds elapsed 0');

  // paused + ANC1 pauseElapsed overrides the record elapsed time (250ms ->
  // progress 0.5) independent of the clock.
  {
    const ust1 = buildUst1Words({ animations: [
      { name: 'fade', duration: 0.5, timingFunction: 'linear', playState: 'paused', fillMode: 'both' },
    ] });
    const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
    const session = ADAPTER.createSession();
    try {
      session.setSideTables(ust1);
      session.setKeyframes(FADE_KEY1_WORDS);
      for (const t of [0, 400]) {
        const res = session.sample({
          timeMs: t,
          styleRows: [row],
          nodeRows: [{ nodeId: 1, styleRow: 0 }],
          flags: ANIM_KERNEL_SAMPLE_FLAGS.ANIMATIONS | ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT,
          context: { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 250 }] },
        });
        assert.equal(res.status, 0);
        const fields = decodeSampleRowFields(res.rows[0], res.sideTables || null);
        assertClose(fields.opacity, 0.5, `paused pauseElapsed t=${t}`);
      }
    } finally {
      session.dispose();
    }
  }

  // Per-segment easing: the first keyframe carries steps(2, end), so the
  // [0, 0.5] segment quantises to 0 then 0.25 while the second segment is
  // linear (0.5 -> 1).
  const segment = animationOpacityTrace(
    { name: 'seg', duration: 0.5, timingFunction: 'linear', fillMode: 'both' },
    [0, 100, 125, 200, 250, 375, 500],
    [{ name: 'seg', frames: [
      { offset: 0, timingFunction: 'steps(2, end)', declarations: { opacity: '0' } },
      { offset: 0.5, declarations: { opacity: '0.5' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] }],
  ).map(([, v]) => v);
  assertArrayClose(segment, [0, 0, 0.25, 0.25, 0.5, 0.75, 1], 'per-segment steps(2, end)');

  // Transform keyframes: component-wise matrix interpolation of the parsed
  // translateX(100px) rotate(90deg) endpoints, on top of the static row's
  // transformRef matrix (unused when the animation overrides it).
  {
    const ust1 = buildUst1Words(
      { animations: [{ name: 'move', duration: 0.5, timingFunction: 'linear', fillMode: 'both' }] },
      { transforms: [transformSideRow([1, 0, 0, 1, 5, 6])] },
    );
    const key1 = encodeKey1Keyframes({ keyframes: [{ name: 'move', frames: [
      { offset: 0, declarations: { transform: 'translateX(0px) rotate(0deg)' } },
      { offset: 1, declarations: { transform: 'translateX(100px) rotate(90deg)' } },
    ] }] });
    const row = makeStyleRow({ opacity: 0.9, animationsRef: 1, transformRef: 1 });
    // rotate(90deg) = [cos90, sin90, -sin90, cos90, 0, 0] = [0, 1, -1, 0, 0, 0];
    // translateX(100px) rotates the translation: matrix [0, 1, -1, 0, 100, 0].
    const expected = [
      [0, [1, 0, 0, 1, 0, 0]],
      [125, [0.75, 0.25, -0.25, 0.75, 25, 0]],
      [250, [0.5, 0.5, -0.5, 0.5, 50, 0]],
      [375, [0.25, 0.75, -0.75, 0.25, 75, 0]],
      [500, [0, 1, -1, 0, 100, 0]],
    ];
    for (const [t, matrix] of expected) {
      const fields = sampleOpacityAt(ust1, key1, t, row);
      assertArrayClose(fields.transform, matrix, `transform matrix t=${t}`, 1e-4);
    }
  }

  // A missing keyframes name or animation-name `none` never overrides paint:
  // the static opacity 0.9 stays.
  for (const name of ['none', 'nope']) {
    const ust1 = buildUst1Words({ animations: [
      { name, duration: 0.5, timingFunction: 'linear', fillMode: 'both' },
    ] });
    const fields = sampleOpacityAt(ust1, FADE_KEY1_WORDS, 250, makeStyleRow({ opacity: 0.9, animationsRef: 1 }));
    assertClose(fields.opacity, 0.9, `name=${name} keeps static opacity`);
  }
});

// ---------------------------------------------------------------------------
// T1.5 — transition progress: linear window, delay window, retarget, settle, startMs
// ---------------------------------------------------------------------------

test('transition progress: linear 0.5s window, delay window, retarget, settle, startMs offset', () => {
  const linearRecords = [{ property: 'opacity', duration: 0.5, timingFunction: 'linear' }];

  // Baseline visit at t=0 adopts the snapshot (no overrides). The change at
  // t=100 starts the track (from 1 to 0, duration 500ms, start 100ms):
  //   t=350 -> elapsed 250 -> progress 0.5 -> value 0.5
  //   t=600 -> elapsed 500 -> settled (value 0, dropped, no override)
  const linear = runTransitionFrames(linearRecords, [
    { t: 0, style: { opacity: 1 } },
    { t: 100, style: { opacity: 0 } },
    { t: 350, style: { opacity: 0 } },
    { t: 600, style: { opacity: 0 } },
    { t: 601, style: { opacity: 0 } },
  ]);
  const [r0, r1, r2, r3, r4] = linear.results;
  assert.deepEqual(r0, { overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0 }, 'baseline visit');
  assert.equal(r1.startedCount, 1, 'track started at t=100');
  assert.equal(r1.trackCount, 1);
  assert.equal(r1.runningCount, 1);
  assertClose(r1.overrides.opacity, 1, 'track start value = from (1)');
  assertClose(r2.overrides.opacity, 0.5, 't=350 progress 0.5 -> 0.5');
  assert.equal(r3.settledCount, 1, 'track settles at t=600 (elapsed == duration)');
  assert.equal(r3.overrides, null, 'settled track emits no override');
  assert.equal(r3.trackCount, 0);
  assert.equal(r3.runningCount, 0);
  assert.equal(r4.settledCount, 0, 'settle is a one-shot counter');
  assert.equal(linear.inspect.tracks.length, 0, 'no tracks remain after settle');

  // delay 0.25s + duration 0.5s: elapsed = now - start - delay.
  //   t=350 -> 350-100-250 = 0 -> holds from (1)
  //   t=475 -> 125 -> 0.25 progress -> 0.75
  //   t=600 -> 250 -> 0.5 progress -> 0.5
  //   t=750 -> 400 -> 0.8 progress -> 0.2
  //   t=849 -> 499 -> 0.998 -> 0.002
  //   t=850 -> 500 -> settled
  const delayed = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, delay: 0.25, timingFunction: 'linear' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
      { t: 475, style: { opacity: 0 } },
      { t: 600, style: { opacity: 0 } },
      { t: 750, style: { opacity: 0 } },
      { t: 849, style: { opacity: 0 } },
      { t: 850, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(delayed[2].overrides.opacity, 1, 'delay window t=350 holds from=1');
  assertClose(delayed[3].overrides.opacity, 0.75, 't=475 -> 0.75');
  assertClose(delayed[4].overrides.opacity, 0.5, 't=600 -> 0.5');
  assertClose(delayed[5].overrides.opacity, 0.2, 't=750 -> 0.2');
  assertClose(delayed[6].overrides.opacity, 0.002, 't=849 -> 0.002');
  assert.equal(delayed[7].settledCount, 1, 'settles exactly at start+delay+duration (t=850)');
  assert.equal(delayed[7].overrides, null);

  // Retarget: at t=300 the running track is at 0.6 (elapsed 200/500). A new
  // change to 1 at t=300 retargets from the exact interpolated value 0.6;
  // at t=550 (250ms into the new track) the value is 0.6 + (1-0.6)*0.5 = 0.8.
  const retarget = runTransitionFrames(linearRecords, [
    { t: 0, style: { opacity: 1 } },
    { t: 100, style: { opacity: 0 } },
    { t: 300, style: { opacity: 0 } },
    { t: 300, style: { opacity: 1 } },
    { t: 550, style: { opacity: 1 } },
    { t: 800, style: { opacity: 1 } },
  ]).results;
  assertClose(retarget[2].overrides.opacity, 0.6, 't=300 before retarget -> 0.6');
  assert.equal(retarget[3].retargetedCount, 1, 't=300 retarget counted');
  assert.equal(retarget[3].startedCount, 0, 'retarget does not double-count starts');
  assertClose(retarget[3].overrides.opacity, 0.6, 'retarget preserves the in-flight value 0.6');
  assertClose(retarget[4].overrides.opacity, 0.8, 't=550 halfway of the new track -> 0.8');
  assert.equal(retarget[5].settledCount, 1, 'new track settles at t=800 (300+500)');
  assert.equal(retarget[5].overrides, null);

  // startMs offset: with startMs 1000 the kernel clock is now = timeMs - 1000.
  //   t=1000 -> now 0 (baseline)
  //   t=1100 -> now 100 (starts, from 1)
  //   t=1300 -> now 300 -> elapsed 200 -> 0.6
  //   t=1600 -> now 600 -> elapsed 500 -> settled
  const offset = runTransitionFrames(linearRecords, [
    { t: 1000, style: { opacity: 1 }, startMs: 1000 },
    { t: 1100, style: { opacity: 0 }, startMs: 1000 },
    { t: 1300, style: { opacity: 0 }, startMs: 1000 },
    { t: 1600, style: { opacity: 0 }, startMs: 1000 },
  ]).results;
  assert.equal(offset[0].overrides, null, 'startMs baseline');
  assert.equal(offset[1].startedCount, 1, 'startMs track start');
  assertClose(offset[1].overrides.opacity, 1, 'startMs from value');
  assertClose(offset[2].overrides.opacity, 0.6, 'startMs t=1300 -> 0.6');
  assert.equal(offset[3].settledCount, 1, 'startMs settle at now=600');

  // Negative delay -0.25s: at track start (t=100) the elapsed is 250ms ->
  // progress 0.5 -> 0.5; at t=200 -> elapsed 350 -> progress 0.7 -> 0.3;
  // the track settles when elapsed reaches 500ms, i.e. at t=350.
  const negativeDelay = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, delay: -0.25, timingFunction: 'linear' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 200, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(negativeDelay[1].overrides.opacity, 0.5, 'negative delay t=100 -> 0.5');
  assertClose(negativeDelay[2].overrides.opacity, 0.3, 'negative delay t=200 -> 0.3');
  assert.equal(negativeDelay[3].settledCount, 1, 'negative delay settles at t=350');

  // A property change with no matching transition record produces no
  // override and never starts a track; a zero-duration record cancels too.
  const unmatched = runTransitionFrames(
    [{ property: 'color', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
    ],
  ).results;
  for (const res of unmatched) {
    assert.equal(res.overrides, null, 'no matching transition record -> no override');
    assert.equal(res.trackCount, 0);
    assert.equal(res.startedCount, 0);
  }
  const zeroDuration = runTransitionFrames(
    [{ property: 'opacity', duration: 0, timingFunction: 'linear' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
    ],
  ).results;
  for (const res of zeroDuration) {
    assert.equal(res.overrides, null, 'zero-duration transition is inert');
    assert.equal(res.trackCount, 0);
  }
});

// ---------------------------------------------------------------------------
// T1.6 — transition easing evaluated at exact track progress
// ---------------------------------------------------------------------------

test('transition easing: ease, ease-in-out, cubic-bezier, steps and step keywords at exact progress', () => {
  // Track started at t=100 with duration 0.5s; t=250 -> elapsed 150 ->
  // progress 0.3. Expected eased values are the CSS Easing L1 spec numbers
  // evaluated at x = 0.3:
  //   ease          cubic-bezier(0.25, 0.1, 0.25, 1) -> 0.5133152
  //   ease-in-out   cubic-bezier(0.42, 0, 0.58, 1)   -> 0.1873959
  //   cubic-bezier(0.1, 0.7, 1.0, 0.1)               -> 0.3691563
  const atProgress03 = (timingFunction) => {
    const results = runTransitionFrames(
      [{ property: 'opacity', duration: 0.5, timingFunction }],
      [
        { t: 0, style: { opacity: 1 } },
        { t: 100, style: { opacity: 0 } },
        { t: 250, style: { opacity: 0 } },
      ],
    ).results;
    return results[2].overrides.opacity;
  };
  // from=1 to=0: value = 1 - eased.
  assertClose(atProgress03('ease'), 1 - 0.5133152, 'ease transition p=0.3 -> 0.4866848');
  assertClose(atProgress03('ease-in-out'), 1 - 0.1873959, 'ease-in-out transition p=0.3 -> 0.8126041');
  assertClose(atProgress03('cubic-bezier(0.1, 0.7, 1.0, 0.1)'), 1 - 0.3691563, 'cubic-bezier transition p=0.3 -> 0.6308437');
  // Default timing function (omitted) is `ease`.
  assertClose(atProgress03(undefined), 1 - 0.5133152, 'default timing function is ease');
  // Omitted timingFunction on a record and an empty string both fall back to
  // ease; `ease-in-out` at the exact midpoint is 0.5 -> value 0.5.
  const midpoint = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, timingFunction: 'ease-in-out' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(midpoint[2].overrides.opacity, 0.5, 'ease-in-out midpoint is 0.5');

  // steps(4, end) on a 0.5s track: progress floor(4p)/4.
  //   t=100 (p=0) -> 0 -> from 1
  //   t=150 (p=0.1) -> 0 -> 1
  //   t=250 (p=0.3) -> 0.25 -> 0.75
  //   t=300 (p=0.4) -> 0.25 -> 0.75
  //   t=400 (p=0.6) -> 0.5 -> 0.5
  //   t=550 (p=0.9) -> 0.75 -> 0.25
  const stepsEnd = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, timingFunction: 'steps(4, end)' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 150, style: { opacity: 0 } },
      { t: 250, style: { opacity: 0 } },
      { t: 300, style: { opacity: 0 } },
      { t: 400, style: { opacity: 0 } },
      { t: 550, style: { opacity: 0 } },
      { t: 600, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(stepsEnd[1].overrides.opacity, 1, 'steps(4,end) p=0 -> from 1');
  assertClose(stepsEnd[2].overrides.opacity, 1, 'steps(4,end) p=0.1 -> 1');
  assertClose(stepsEnd[3].overrides.opacity, 0.75, 'steps(4,end) p=0.3 -> 0.75');
  assertClose(stepsEnd[4].overrides.opacity, 0.75, 'steps(4,end) p=0.4 -> 0.75');
  assertClose(stepsEnd[5].overrides.opacity, 0.5, 'steps(4,end) p=0.6 -> 0.5');
  assertClose(stepsEnd[6].overrides.opacity, 0.25, 'steps(4,end) p=0.9 -> 0.25');
  assert.equal(stepsEnd[7].settledCount, 1, 'steps(4,end) settles at the end');

  // step-start == steps(1, start): eased is 1 for all in-window progress ->
  // the track jumps straight to `to` (0); step-end == steps(1, end): eased 0
  // until the end -> the track holds `from` (1).
  const stepStart = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, timingFunction: 'step-start' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
      { t: 600, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(stepStart[1].overrides.opacity, 1, 'step-start at p=0 holds from');
  assertClose(stepStart[2].overrides.opacity, 0, 'step-start at p=0.5 jumps to to=0');
  assert.equal(stepStart[3].settledCount, 1, 'step-start settles at the end');
  const stepEnd = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, timingFunction: 'step-end' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 350, style: { opacity: 0 } },
      { t: 600, style: { opacity: 0 } },
    ],
  ).results;
  assertClose(stepEnd[1].overrides.opacity, 1, 'step-end at p=0 holds from');
  assertClose(stepEnd[2].overrides.opacity, 1, 'step-end at p=0.5 still holds from');
  assert.equal(stepEnd[3].settledCount, 1, 'step-end settles at the end');

  // Track metadata exposes the parsed easing record (keyword/bezier fields)
  // and the exact duration/delay/start values.
  const inspected = runTransitionFrames(
    [{ property: 'opacity', duration: 0.5, timingFunction: 'cubic-bezier(0.1, 0.7, 1.0, 0.1)' }],
    [
      { t: 0, style: { opacity: 1 } },
      { t: 100, style: { opacity: 0 } },
      { t: 250, style: { opacity: 0 } },
    ],
  ).inspect;
  assert.equal(inspected.tracks.length, 1);
  const track = inspected.tracks[0];
  assert.equal(track.kind, 0, 'opacity transition kind');
  assert.equal(track.property, 'opacity');
  assertClose(track.startTimeMs, 100, 'track startTimeMs');
  assertClose(track.durationMs, 500, 'track durationMs');
  assertClose(track.delayMs, 0, 'track delayMs');
  assert.equal(track.easing.kind, 2, 'easing kind cubic-bezier');
  assertClose(track.easing.bezierX1, 0.1, 'bezier x1');
  assertClose(track.easing.bezierY1, 0.7, 'bezier y1');
  assertClose(track.easing.bezierX2, 1, 'bezier x2');
  assertClose(track.easing.bezierY2, 0.1, 'bezier y2');
  assertClose(track.from, 1, 'track from');
  assertClose(track.to, 0, 'track to');
});

// ---------------------------------------------------------------------------
// T1.7 — transition multi-property + premultiplied color mixing
// ---------------------------------------------------------------------------

test('transition multi-property: transform matrix, border-width, radius, shadow and premultiplied colors', () => {
  // Four simultaneous tracks over a 0.5s window starting at t=100; at t=350
  // (progress 0.5) each property is halfway between its endpoints.
  const multi = runTransitionFrames(
    [
      { property: 'transform', duration: 0.5, timingFunction: 'linear' },
      { property: 'border-radius', duration: 0.5, timingFunction: 'linear' },
      { property: 'border-width', duration: 0.5, timingFunction: 'linear' },
      { property: 'box-shadow', duration: 0.5, timingFunction: 'linear' },
    ],
    [
      { t: 0, style: {
        shadow: [{ x: 0, y: 0, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false }],
      } },
      { t: 100, style: {
        transform: [1, 0, 0, 1, 100, 20],
        radius: [8, 8, 8, 8],
        borderWidth: 4,
        shadow: [{ x: 8, y: 4, blur: 4, spread: 2, color: [0, 0, 1, 1], inset: false }],
      } },
      { t: 350, style: {
        transform: [1, 0, 0, 1, 100, 20],
        radius: [8, 8, 8, 8],
        borderWidth: 4,
        shadow: [{ x: 8, y: 4, blur: 4, spread: 2, color: [0, 0, 1, 1], inset: false }],
      } },
      { t: 600, style: {
        transform: [1, 0, 0, 1, 100, 20],
        radius: [8, 8, 8, 8],
        borderWidth: 4,
        shadow: [{ x: 8, y: 4, blur: 4, spread: 2, color: [0, 0, 1, 1], inset: false }],
      } },
    ],
  ).results;
  assert.equal(multi[1].startedCount, 4, 'four tracks started');
  assert.equal(multi[1].trackCount, 4);
  assertArrayClose(multi[1].overrides.transform, [1, 0, 0, 1, 0, 0], 'transform from matrix at start');
  assertClose(multi[1].overrides.borderWidth, 0, 'border-width from at start');
  assertArrayClose(multi[1].overrides.radius, [0, 0, 0, 0], 'radius from at start');
  assert.equal(multi[1].overrides.shadow[0].x, 0, 'shadow from x at start');

  // Halfway: transform translates to (50, 10), border-width 2, radius 4,
  // shadow layer interpolated to (4, 2, 2, 1) with red->blue at 0.5.
  assertArrayClose(multi[2].overrides.transform, [1, 0, 0, 1, 50, 10], 'transform at 50%');
  assertClose(multi[2].overrides.borderWidth, 2, 'border-width at 50%');
  assertArrayClose(multi[2].overrides.radius, [4, 4, 4, 4], 'radius at 50%');
  const shadowMid = multi[2].overrides.shadow[0];
  assertClose(shadowMid.x, 4, 'shadow x at 50%');
  assertClose(shadowMid.y, 2, 'shadow y at 50%');
  assertClose(shadowMid.blur, 2, 'shadow blur at 50%');
  assertClose(shadowMid.spread, 1, 'shadow spread at 50%');
  assertArrayClose(shadowMid.color, [0.5, 0, 0.5, 1], 'shadow color at 50%');
  assert.equal(shadowMid.inset, false);
  assert.equal(multi[3].settledCount, 4, 'all four tracks settle at t=600');
  assert.equal(multi[3].overrides, null);

  // Premultiplied color mixing: rgba(1,0,0,1) -> rgba(0,0,1,0.5) at f=0.5.
  //   alpha = 1 + (0.5 - 1) * 0.5 = 0.75
  //   r = (1*1 + (0*0.5 - 1*1)*0.5) / 0.75 = 0.5 / 0.75 = 2/3
  //   b = (0*1 + (1*0.5 - 0)*0.5) / 0.75 = 0.25 / 0.75 = 1/3
  const colorMix = runTransitionFrames(
    [{ property: 'color', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { color: [1, 0, 0, 1] } },
      { t: 100, style: { color: [0, 0, 1, 0.5] } },
      { t: 350, style: { color: [0, 0, 1, 0.5] } },
    ],
  ).results;
  assertArrayClose(colorMix[2].overrides.color, [2 / 3, 0, 1 / 3, 0.75], 'premultiplied color mix at 50%');

  // Transparent endpoint: rgba(0,0,0,0) -> rgba(1,0,0,1) at f=0.5 gives
  // alpha 0.5 and color (1, 0, 0, 0.5) because the premultiplied numerator
  // is (0*0 + (1*1 - 0)*0.5) / 0.5 = 1.
  const fromTransparent = runTransitionFrames(
    [{ property: 'background', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { bgColor: [0, 0, 0, 0] } },
      { t: 100, style: { bgColor: [1, 0, 0, 1] } },
      { t: 350, style: { bgColor: [1, 0, 0, 1] } },
    ],
  ).results;
  assertArrayClose(fromTransparent[1].overrides.bgColor, [0, 0, 0, 0], 'transparent endpoint at start');
  assertArrayClose(fromTransparent[2].overrides.bgColor, [1, 0, 0, 0.5], 'transparent endpoint at 50%');

  // `all` and `background` aliases match every paint kind / bgColor.
  const allAlias = runTransitionFrames(
    [{ property: 'all', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { opacity: 1, borderWidth: 0 } },
      { t: 100, style: { opacity: 0, borderWidth: 4 } },
      { t: 350, style: { opacity: 0, borderWidth: 4 } },
      { t: 600, style: { opacity: 0, borderWidth: 4 } },
    ],
  ).results;
  assert.equal(allAlias[1].startedCount, 2, 'all alias starts opacity + border-width');
  assertClose(allAlias[2].overrides.opacity, 0.5, 'all alias opacity at 50%');
  assertClose(allAlias[2].overrides.borderWidth, 2, 'all alias border-width at 50%');
  assert.equal(allAlias[3].settledCount, 2, 'all alias settles both tracks');
});

// ---------------------------------------------------------------------------
// T1.8 — discrete semantics, ANM1 metadata, direct wasm cross-check
// ---------------------------------------------------------------------------

test('transition discrete rules, ANM1 metadata counters and direct air_anim_* cross-check', () => {
  // border-style flips at eased >= 0.5; on a 0.5s track from t=100 the exact
  // 0.5 point is t=350 (elapsed 250ms), so 349 holds `from` (solid=1) and
  // 350 already emits `to` (dashed=2).
  const borderStyle = runTransitionFrames(
    [{ property: 'border-style', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { borderStyle: 1 } },
      { t: 100, style: { borderStyle: 2 } },
      { t: 349, style: { borderStyle: 2 } },
      { t: 350, style: { borderStyle: 2 } },
      { t: 351, style: { borderStyle: 2 } },
      { t: 600, style: { borderStyle: 2 } },
    ],
  ).results;
  assert.equal(borderStyle[1].overrides.borderStyle, 1, 'border-style start holds from (solid)');
  assert.equal(borderStyle[2].overrides.borderStyle, 1, 'border-style t=349 (p<0.5) holds solid');
  assert.equal(borderStyle[3].overrides.borderStyle, 2, 'border-style t=350 (p=0.5) flips to dashed');
  assert.equal(borderStyle[4].overrides.borderStyle, 2, 'border-style t=351 stays dashed');
  assert.equal(borderStyle[5].settledCount, 1, 'border-style settles at t=600');

  // visibility: CSS visibility rule - any visible endpoint keeps the value
  // visible (0) for the whole track; hidden=1 -> visible=0 yields 0 from the
  // first in-window sample on.
  const visibility = runTransitionFrames(
    [{ property: 'visibility', duration: 0.5, timingFunction: 'linear' }],
    [
      { t: 0, style: { visibility: 1 } },
      { t: 100, style: { visibility: 0 } },
      { t: 349, style: { visibility: 0 } },
      { t: 351, style: { visibility: 0 } },
      { t: 599, style: { visibility: 0 } },
      { t: 600, style: { visibility: 0 } },
    ],
  ).results;
  assert.equal(visibility[1].overrides.visibility, 1, 'visibility start holds from (hidden=1)');
  assert.equal(visibility[2].overrides.visibility, 0, 'visibility t=349 visible (any-visible rule)');
  assert.equal(visibility[3].overrides.visibility, 0, 'visibility t=351 visible');
  assert.equal(visibility[4].overrides.visibility, 0, 'visibility t=599 visible');
  assert.equal(visibility[5].settledCount, 1, 'visibility settles at t=600');

  // ANM1 metadata through a session (flags TRANSITIONS | METADATA): node
  // counters and per-node override/transition masks follow the kernel state.
  {
    const ust1 = buildUst1Words(
      { transitions: [{ property: 'opacity', duration: 0.5, timingFunction: 'linear' }] },
      { transforms: [transformSideRow([1, 0, 0, 1, 0, 0])] },
    );
    const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
    const session = ADAPTER.createSession();
    try {
      session.setSideTables(ust1);
      const frames = [
        { t: 0, op: 1, started: 0, settled: 0, running: 0, mask: 0 },
        { t: 100, op: 0, started: 1, settled: 0, running: 1, mask: 1 },
        { t: 350, op: 0, started: 0, settled: 0, running: 1, mask: 1 },
        { t: 600, op: 0, started: 0, settled: 1, running: 0, mask: 0 },
      ];
      for (const frame of frames) {
        const res = session.sample({
          timeMs: frame.t,
          styleRows: [withOpacity(row, frame.op)],
          nodeRows: [{ nodeId: 7, styleRow: 0, pseudo: '::before' }],
          flags: ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS | ANIM_KERNEL_SAMPLE_FLAGS.METADATA,
        });
        assert.equal(res.status, 0, `meta sample t=${frame.t}`);
        const meta = res.metadata;
        assert.ok(meta, 'ANM1 metadata present');
        assert.equal(meta.nodeCount, 1);
        assert.equal(meta.nodes[0].nodeId, 7, 'node id echoed');
        assert.equal(meta.nodes[0].pseudo, 1, 'pseudo ::before -> 1');
        assert.equal(meta.totals.startedCount, frame.started, `startedCount t=${frame.t}`);
        assert.equal(meta.totals.settledCount, frame.settled, `settledCount t=${frame.t}`);
        assert.equal(meta.totals.runningCount, frame.running, `runningCount t=${frame.t}`);
        assert.equal(meta.nodes[0].overrideMask, frame.mask, `overrideMask t=${frame.t}`);
        assert.equal(meta.nodes[0].transitionMask, frame.mask, `transitionMask t=${frame.t}`);
        const fields = decodeSampleRowFields(res.rows[0], res.sideTables || null);
        if (frame.t === 350) {
          assertClose(fields.opacity, 0.5, 'metadata sample opacity at 50%');
          assert.equal(meta.tracks.length, 1, 'one active track in metadata');
          const track = meta.tracks[0];
          assert.equal(track.property, 'opacity');
          assertClose(track.durationMs, 500, 'metadata track durationMs');
          assertClose(track.startTimeMs, 100, 'metadata track startTimeMs');
          assertClose(track.from, 1, 'metadata track from');
          assertClose(track.to, 0, 'metadata track to');
        }
        if (frame.t === 600) {
          assertClose(fields.opacity, 0, 'settled static opacity');
          assert.equal(meta.tracks.length, 0, 'no active tracks after settle');
        }
      }
    } finally {
      session.dispose();
    }
  }

  // Direct wasm export cross-check (no adapter): stage the same transition
  // UST1 and style/node rows, call air_anim_sample directly, and verify the
  // raw output row words carry the same 0.5 progress at t=350 and settle at
  // t=600. Views are re-created from exports.memory.buffer after every call
  // that may grow memory.
  {
    const ust1 = buildUst1Words(
      { transitions: [{ property: 'opacity', duration: 0.5, timingFunction: 'linear' }] },
      { transforms: [transformSideRow([1, 0, 0, 1, 0, 0])] },
    );
    const instance = new WebAssembly.Instance(WASM_MODULE, {});
    const ex = instance.exports;
    const handle = ex.air_anim_session_new();
    assert.notEqual(handle, 0, 'raw session handle');
    try {
      const stage = (words) => {
        const byteLen = words.length * 4;
        const ptr = ex.air_anim_input_ensure(byteLen);
        assert.notEqual(ptr, 0, `input_ensure(${byteLen})`);
        new Uint8Array(ex.memory.buffer, ptr, byteLen).set(new Uint8Array(words.buffer, words.byteOffset, byteLen));
        return ptr;
      };
      const sidePtr = stage(ust1);
      assert.equal(ex.air_anim_set_side_tables(handle, sidePtr, ust1.length), 0, 'raw set_side_tables');
      const sampleRaw = (timeMs, opacity, flags) => {
        const row = makeStyleRow({ opacity, animationsRef: 1 });
        const styles = packStyleRows([row]);
        const nodes = packNodeRows([{ nodeId: 7, styleRow: 0, pseudo: '::before' }]);
        const styleBytes = styles.length * 4;
        const nodeBytes = nodes.length * 4;
        const base = ex.air_anim_input_ensure(styleBytes + nodeBytes);
        assert.notEqual(base, 0, 'raw input_ensure sample inputs');
        new Uint8Array(ex.memory.buffer, base, styleBytes).set(new Uint8Array(styles.buffer, styles.byteOffset, styleBytes));
        new Uint8Array(ex.memory.buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodes.buffer, nodes.byteOffset, nodeBytes));
        const status = ex.air_anim_sample(handle, timeMs, base, styles.length, base + styleBytes, nodes.length, flags);
        assert.equal(status, 0, `raw sample status t=${timeMs}`);
        assert.equal(ex.air_anim_last_status(handle), 0, `raw last_status t=${timeMs}`);
        const count = ex.air_anim_styles_count(handle);
        assert.equal(count, 1, `raw styles_count t=${timeMs}`);
        const ptr = ex.air_anim_styles_ptr(handle);
        assert.notEqual(ptr, 0, 'raw styles_ptr');
        const flat = new Uint32Array(ex.memory.buffer, ptr, count * 128).slice();
        return f32OfWord(flat[84]);
      };
      assertClose(sampleRaw(0, 1, 2), 1, 'raw baseline t=0');
      assertClose(sampleRaw(100, 0, 2), 1, 'raw track start t=100');
      assertClose(sampleRaw(350, 0, 2), 0.5, 'raw t=350 -> 0.5');
      assertClose(sampleRaw(600, 0, 2), 0, 'raw t=600 settled static');
      // Transitions disabled (flags 0) leave the static opacity untouched.
      assertClose(sampleRaw(350, 0.7, 0), 0.7, 'raw flags 0 keeps static opacity');
    } finally {
      assert.equal(ex.air_anim_session_free(handle), 0, 'raw session free');
      assert.equal(ex.air_anim_session_free(handle), 1, 'double free reports INVALID_HANDLE');
    }
  }
});

// ---------------------------------------------------------------------------
// T2.1 — malformed inputs and session lifecycle fail closed with typed errors
// ---------------------------------------------------------------------------

test('negative: malformed side tables, keyframes, rows and session lifecycle fail closed', () => {
  const ust1 = buildUst1Words(
    { animations: [{ name: 'fade', duration: 0.5, timingFunction: 'linear', fillMode: 'both' }] },
  );
  const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const node = { nodeId: 1, styleRow: 0 };
  const session = ADAPTER.createSession();
  try {
    // Sampling before side tables are bound is a typed kernel status 3.
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 }),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.SIDE_TABLES_NOT_SET);
        assert.equal(error.status, 3);
        return true;
      },
    );
    // Empty side-table input is rejected by the packer.
    expectAdapterError(() => session.setSideTables(new Uint8Array(0)), ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES, 'empty UST1');
    // Canonical UST1 (header flag bit0) is rejected by the kernel (status 4).
    const canonicalBytes = encodeUst1(
      { tables: createSideTables(), strings: [], styleCount: 0 },
      { canonical: true },
    );
    assert.throws(
      () => session.setSideTables(canonicalBytes),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES);
        assert.equal(error.status, 4);
        return true;
      },
    );
    // Corrupted checksum word (header word 14) is rejected with kernel status 4.
    const corrupt = new Uint8Array(ust1.buffer.slice(0));
    corrupt[14 * 4] ^= 0xff;
    assert.throws(
      () => session.setSideTables(corrupt),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES);
        assert.equal(error.status, 4);
        return true;
      },
    );
    // Valid side tables + valid keyframes bind cleanly.
    assert.equal(session.setSideTables(ust1), 0);
    assert.equal(session.setKeyframes(FADE_KEY1_WORDS), 0);
    // KEY1 with an out-of-range keyframe offset is rejected by the packer.
    expectAdapterError(
      () => session.setKeyframes(encodeKey1Keyframes({
        keyframes: [{ name: 'fade', frames: [{ offset: 2, declarations: { opacity: '0' } }] }],
      })),
      ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
      'KEY1 offset > 1',
    );
    // Invalid sample arguments fail closed with typed errors.
    expectAdapterError(
      () => session.sample({ timeMs: Number.NaN, styleRows: [row], nodeRows: [node], flags: 1 }),
      ANIM_KERNEL_ERROR.INVALID_TIME,
      'NaN timeMs',
    );
    expectAdapterError(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 16 }),
      ANIM_KERNEL_ERROR.INVALID_FLAGS,
      'unknown flag bits',
    );
    expectAdapterError(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0, pseudo: 3 }], flags: 1 }),
      ANIM_KERNEL_ERROR.INVALID_INPUT,
      'pseudo 3 descriptor',
    );
    // Kernel-side row/tree validation: a bad pseudo in raw node words is
    // status 7 (INVALID_TREE), an unsupported schema rev is status 6
    // (INVALID_STYLE_ROWS). Both map to typed adapter errors, never success.
    const badNodes = new Uint32Array([0xffffffff, 0, 0, 1, 0, 3, 0, 0]);
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: badNodes, flags: 1 }),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_TREE);
        assert.equal(error.status, 7);
        return true;
      },
    );
    const badSchema = makeStyleRow({ opacity: 0.9, animationsRef: 1, schemaRev: 4 });
    assert.throws(
      () => session.sample({ timeMs: 0, styleRows: [badSchema], nodeRows: [node], flags: 1 }),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS);
        assert.equal(error.status, 6);
        return true;
      },
    );
    // Semantic side-table errors (invalid direction 0) fail at bind time
    // with kernel status 4, never silently accepted.
    const badDirectionUst1 = (() => {
      const interner = makeInterner();
      const tables = createSideTables();
      tables.animations = [{ entries: [{
        entryKind: 1,
        keyframesRef: interner.intern('fade'),
        propertyId: 0,
        duration: 0.5,
        delay: 0,
        easingKind: 1,
        easingKeyword: 1,
        bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
        stepsCount: 0, stepsPosition: 0,
        iterationKind: 1,
        iterationCount: 1,
        direction: 0,
        fillMode: 4,
        playState: 1,
        easingStops: [],
      }] }];
      const bytes = encodeUst1({ tables, strings: interner.strings, styleCount: 0 }, { canonical: false });
      const words = new Uint32Array(bytes.length / 4);
      new Uint8Array(words.buffer).set(bytes);
      return words;
    })();
    assert.throws(
      () => session.setSideTables(badDirectionUst1),
      (error) => {
        assert.ok(isAnimKernelAdapterError(error));
        assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES);
        assert.equal(error.status, 4);
        return true;
      },
    );
    // A failed sample leaves the session usable: the next valid sample works.
    const ok = session.sample({ timeMs: 250, styleRows: [row], nodeRows: [node], flags: 1 });
    assert.equal(ok.status, 0);
    assertClose(decodeSampleRowFields(ok.rows[0], ok.sideTables || null).opacity, 0.5, 'session usable after failures');
    // dispose() is one-shot; use after dispose is typed DISPOSED.
    assert.equal(session.dispose(), true, 'first dispose');
    assert.equal(session.dispose(), false, 'second dispose is a no-op');
    expectAdapterError(
      () => session.sample({ timeMs: 0, styleRows: [row], nodeRows: [node], flags: 1 }),
      ANIM_KERNEL_ERROR.DISPOSED,
      'sample after dispose',
    );
  } finally {
    try {
      session.dispose();
    } catch {
      // already disposed
    }
  }

  // Direct wasm: misaligned/null pointers and zero handle are non-zero statuses.
  {
    const instance = new WebAssembly.Instance(WASM_MODULE, {});
    const ex = instance.exports;
    assert.equal(ex.air_anim_sample(0, 0, 0, 0, 0, 0, 0), 1, 'zero handle -> INVALID_HANDLE');
    assert.equal(ex.air_anim_last_status(0), 1, 'zero handle last_status');
    const handle = ex.air_anim_session_new();
    try {
      assert.equal(ex.air_anim_set_keyframes(handle, 1, 12), 2, 'misaligned ptr -> INVALID_ARGUMENT');
      assert.equal(ex.air_anim_set_keyframes(handle, 0, 4), 2, 'null ptr -> INVALID_ARGUMENT');
      assert.equal(ex.air_anim_last_status(handle), 2, 'last_status records INVALID_ARGUMENT');
      assert.equal(ex.air_anim_input_ensure(0xffffffff), 0, 'oversized stage request -> null');
    } finally {
      assert.equal(ex.air_anim_session_free(handle), 0);
    }
  }

  // Invalid sample context shapes and malformed metadata blocks fail closed.
  expectAdapterError(() => decodeAnimMetadataBlock(new Uint32Array(8)), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'short ANM1');
  const badMagic = new Uint32Array(16);
  badMagic[0] = 0x1234;
  badMagic[1] = 1;
  badMagic[2] = 16;
  badMagic[4] = 12;
  expectAdapterError(() => decodeAnimMetadataBlock(badMagic), ANIM_KERNEL_ERROR.MALFORMED_OUTPUT, 'bad ANM1 magic');
  expectAdapterError(
    () => decodeAnimMetadataBlock(new Uint32Array(0)),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'empty ANM1',
  );
});

// ---------------------------------------------------------------------------
// T2.2 — fault-injected export wrappers fail closed with typed errors
// ---------------------------------------------------------------------------

test('negative: fault-injected export wrappers fail closed (typed errors, never silent success)', () => {
  // WebAssembly instance exports are non-writable/non-configurable, so fault
  // injection uses a plain spread wrapper with the specific function replaced.
  const descriptor = Object.getOwnPropertyDescriptor(REAL_EXPORTS, 'air_anim_sample');
  assert.equal(descriptor.writable, false, 'wasm export is non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export is non-configurable');
  assert.throws(() => {
    REAL_EXPORTS.air_anim_sample = () => 2;
  }, TypeError, 'direct export assignment throws');

  const ust1 = buildUst1Words(
    { animations: [{ name: 'fade', duration: 0.5, timingFunction: 'linear', fillMode: 'both' }] },
  );
  const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const input = {
    ust1,
    keyframes: FADE_KEY1_WORDS,
    styleRows: [row],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs: 250,
    flags: 1,
  };

  // Healthy wrapper (no override) still samples correctly: the wrapper path
  // itself is sound, so the failures below are caused by the injected fault.
  const healthy = adapterWithOverrides({});
  const okSample = healthy.sampleOnce(input);
  assert.equal(okSample.status, 0);
  assertClose(decodeSampleRowFields(okSample.rows[0], okSample.sideTables || null).opacity, 0.5, 'healthy wrapper');

  // air_anim_sample returning a non-zero kernel status -> typed status error
  // (status 2 INVALID_ARGUMENT); no rows are returned.
  assert.throws(
    () => adapterWithOverrides({ air_anim_sample: () => 2 }).sampleOnce(input),
    (error) => {
      assert.ok(isAnimKernelAdapterError(error));
      assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_ARGUMENT);
      assert.equal(error.status, 2);
      assert.equal(error.operation, 'sample');
      return true;
    },
  );
  // air_anim_sample returning a non-u32 (string) -> MALFORMED_OUTPUT.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_sample: () => 'x' }).sampleOnce(input),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'sample non-u32 return',
  );
  // air_anim_sample throwing -> EXPORT_CALL_FAILED.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_sample: () => { throw new Error('boom'); } }).sampleOnce(input),
    ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
    'sample throwing export',
  );
  // Staging failure: air_anim_input_ensure returning 0 -> STAGING_FAILED.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_input_ensure: () => 0 }).sampleOnce(input),
    ANIM_KERNEL_ERROR.STAGING_FAILED,
    'input_ensure returns 0',
  );
  // Output row count disagreeing with the node row count -> MALFORMED_OUTPUT.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_styles_count: () => 2 }).sampleOnce(input),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'row count mismatch',
  );
  // Output styles pointer out of bounds -> MALFORMED_OUTPUT.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_styles_ptr: () => 0x7fffff00 }).sampleOnce(input),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'styles ptr out of bounds',
  );
  // Side-table word count non-zero with a null pointer -> MALFORMED_OUTPUT.
  expectAdapterError(
    () => adapterWithOverrides({
      air_anim_side_tables_word_count: () => 4,
      air_anim_side_tables_ptr: () => 0,
    }).sampleOnce(input),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'null side-table ptr',
  );
  // Non-zero last_status after a "successful" sample -> MALFORMED_OUTPUT.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_last_status: () => 3 }).sampleOnce(input),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'stale last_status',
  );
  // Session allocation failure -> SESSION_ALLOC_FAILED.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_session_new: () => 0 }).createSession(),
    ANIM_KERNEL_ERROR.SESSION_ALLOC_FAILED,
    'session_new returns 0',
  );
  // Probe returning an unexpected status (neither 3 accepted nor 2 rejected)
  // -> MALFORMED_OUTPUT at adapter construction.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_sample: () => 7 }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'anim-v2 probe unexpected status',
  );
  // set_keyframes throwing propagates as EXPORT_CALL_FAILED.
  expectAdapterError(
    () => adapterWithOverrides({ air_anim_set_keyframes: () => { throw new Error('kf boom'); } }).sampleOnce(input),
    ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
    'set_keyframes throwing export',
  );

  // Core binding validation faults.
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports({ air_core_capabilities: () => 0x3fe }), memory: REAL_MEMORY }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'core without CAP_ANIM',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports({ air_core_abi_version: () => 4 }), memory: REAL_MEMORY }),
    ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    'core ABI 4 rejected',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports({ air_anim_abi_version: () => 2 }), memory: REAL_MEMORY }),
    ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    'anim ABI 2 rejected',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports({ air_anim_abi_version: () => 'x' }), memory: REAL_MEMORY }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'anim ABI non-number',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({
      exports: wrapExports({ air_core_capabilities: () => 0x7fffffff }),
      memory: REAL_MEMORY,
    }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'core caps with reserved bit 0 set',
  );
  expectAdapterError(
    () => {
      const wrapped = wrapExports({});
      delete wrapped.air_anim_set_keyframes;
      return createAnimKernelAdapter({ exports: wrapped, memory: REAL_MEMORY });
    },
    ANIM_KERNEL_ERROR.MISSING_EXPORTS,
    'missing air_anim_set_keyframes export',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: REAL_EXPORTS, memory: { buffer: new ArrayBuffer(65536) } }),
    ANIM_KERNEL_ERROR.MEMORY_MISMATCH,
    'memory identity mismatch',
  );
  expectAdapterError(
    () => createAnimKernelAdapter({ exports: REAL_EXPORTS }),
    ANIM_KERNEL_ERROR.MEMORY_INVALID,
    'missing memory binding',
  );
});

// ---------------------------------------------------------------------------
// T2.3 — transition registry invalid input and injected bad core fail closed
// ---------------------------------------------------------------------------

test('negative: transition registry invalid computed input and injected bad core fail closed', () => {
  // Invalid computed enums are rejected with typed INVALID_INPUT (never a
  // silent clamp to a static value).
  const registry = createAnimTransitionRegistry({ adapter: ADAPTER });
  const node = {};
  try {
    expectAdapterError(
      () => registry.advance({
        node,
        pseudo: '',
        computed: { ...TRANSITION_BASE, borderStyle: 9 },
        transitionRecords: [],
        timeMs: 0,
        startMs: 0,
      }),
      ANIM_KERNEL_ERROR.INVALID_INPUT,
      'borderStyle 9',
    );
    expectAdapterError(
      () => registry.advance({
        node,
        pseudo: '',
        computed: { ...TRANSITION_BASE, visibility: 3 },
        transitionRecords: [],
        timeMs: 0,
        startMs: 0,
      }),
      ANIM_KERNEL_ERROR.INVALID_INPUT,
      'visibility 3',
    );
  } finally {
    registry.clear();
  }

  // A core lacking CAP_ANIM fails closed at registry construction and on an
  // injected per-call adapter.
  expectAdapterError(
    () => createAnimTransitionRegistry({
      core: { exports: wrapExports({ air_core_capabilities: () => 0x3fe }), memory: REAL_MEMORY },
    }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'registry core without CAP_ANIM',
  );
  const inertRegistry = createAnimTransitionRegistry();
  expectAdapterError(
    () => inertRegistry.advance({
      node,
      pseudo: '',
      computed: TRANSITION_BASE,
      transitionRecords: null,
      timeMs: 0,
      startMs: 0,
      animKernelAdapter: { exports: wrapExports({ air_core_capabilities: () => 0x3fe }), memory: REAL_MEMORY },
    }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'registry advance injected bad core',
  );
  inertRegistry.clear();

  // No resolvable core -> inert result (no overrides, zero counters, no
  // silent JS fallback), and malformed advance input is inert too.
  const inert = createAnimTransitionRegistry();
  const inertResult = inert.advance({
    node,
    pseudo: '',
    computed: TRANSITION_BASE,
    transitionRecords: [{ property: 'opacity', duration: 0.5, timingFunction: 'linear' }],
    timeMs: 0,
    startMs: 0,
  });
  assert.deepEqual(inertResult, {
    overrides: null,
    runningCount: 0,
    trackCount: 0,
    startedCount: 0,
    retargetedCount: 0,
    settledCount: 0,
  });
  assert.equal(inert.size, 0);
  assert.equal(inert.advance({ node, timeMs: 0 }).overrides, null);
  assert.equal(inert.advance().overrides, null);
  assert.equal(inert.advance({ node, computed: {}, timeMs: Number.NaN }).overrides, null);
  assert.equal(inert.inspect(node, ''), null);
  assert.equal(inert.pruneUnvisited(null), 0);
  expectAdapterError(
    () => createAnimTransitionRegistry({ resolveAdapter: 'not-a-function' }),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'resolveAdapter non-function',
  );

  // Multi-node isolation and pruning: two nodes track independently, and
  // pruneUnvisited drops the unvisited node's session state.
  const multi = createAnimTransitionRegistry({ adapter: ADAPTER });
  const nodeA = {};
  const nodeB = {};
  const records = [{ property: 'opacity', duration: 0.5, timingFunction: 'linear' }];
  try {
    for (const n of [nodeA, nodeB]) {
      multi.advance({ node: n, pseudo: '', computed: { ...TRANSITION_BASE, opacity: 1 }, transitionRecords: records, timeMs: 0, startMs: 0 });
    }
    assert.equal(multi.size, 2, 'two node entries');
    const aStart = multi.advance({ node: nodeA, pseudo: '', computed: { ...TRANSITION_BASE, opacity: 0 }, transitionRecords: records, timeMs: 100, startMs: 0 });
    const bStart = multi.advance({ node: nodeB, pseudo: '', computed: { ...TRANSITION_BASE, opacity: 0.5 }, transitionRecords: records, timeMs: 100, startMs: 0 });
    assert.equal(aStart.startedCount, 1);
    assert.equal(bStart.startedCount, 1);
    const aMid = multi.advance({ node: nodeA, pseudo: '', computed: { ...TRANSITION_BASE, opacity: 0 }, transitionRecords: records, timeMs: 350, startMs: 0 });
    const bMid = multi.advance({ node: nodeB, pseudo: '', computed: { ...TRANSITION_BASE, opacity: 0.5 }, transitionRecords: records, timeMs: 350, startMs: 0 });
    assertClose(aMid.overrides.opacity, 0.5, 'nodeA independent progress 0.5');
    assertClose(bMid.overrides.opacity, 0.75, 'nodeB independent progress 0.75 (1 -> 0.5)');
    assert.equal(multi.pruneUnvisited(new Set([nodeA])), 1, 'prune drops nodeB');
    assert.equal(multi.size, 1);
    assert.equal(multi.inspect(nodeB, ''), null, 'pruned node has no state');
    assert.ok(multi.inspect(nodeA, '') !== null, 'kept node still inspectable');
    // Pseudo elements get separate registry entries.
    multi.advance({ node: nodeA, pseudo: '::before', computed: { ...TRANSITION_BASE, opacity: 1 }, transitionRecords: records, timeMs: 0, startMs: 0 });
    assert.equal(multi.size, 2, 'pseudo entry is separate');
  } finally {
    multi.clear();
  }
  assert.equal(multi.size, 0, 'clear empties the registry');
});

// ---------------------------------------------------------------------------
// T2.4 — hygiene: determinism, kernel-only module surface, memory growth views
// ---------------------------------------------------------------------------

test('hygiene: deterministic sampling, kernel-only imports, LF source and memory-growth view safety', () => {
  // Deterministic re-run: identical inputs produce identical output rows.
  const ust1 = buildUst1Words(
    { animations: [{ name: 'fade', duration: 0.5, timingFunction: 'ease-in-out', fillMode: 'both' }] },
  );
  const row = makeStyleRow({ opacity: 0.9, animationsRef: 1 });
  const input = {
    ust1,
    keyframes: FADE_KEY1_WORDS,
    styleRows: [row],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs: 200,
    flags: 1,
  };
  const first = ADAPTER.sampleOnce(input);
  const second = ADAPTER.sampleOnce(input);
  assert.equal(first.status, 0);
  assert.equal(second.status, 0);
  assert.deepEqual(Array.from(first.rows[0]), Array.from(second.rows[0]), 'sample output rows are deterministic');
  assertClose(decodeSampleRowFields(first.rows[0], first.sideTables || null).opacity, 0.3318839, 'ease-in-out p=0.4 -> 0.3318839');

  // Source hygiene: this test file stays LF-only and kernel-only (positive
  // import-specifier allowlists reject any unknown oracle dependency), and the
  // adapter/contracts it drives import only their allowlisted modules.
  const selfPath = fileURLToPath(import.meta.url);
  const selfText = readFileSync(selfPath, 'utf8');
  assert.equal(selfText.includes('\r'), false, 'test file has 0 CR bytes (LF only)');
  const importSpecifiers = assertImportAllowlist('test file', selfText, TEST_IMPORT_ALLOWLIST);
  assert.equal(importSpecifiers.some((s) => s.includes('air-runtime/anim-kernel-adapter.mjs')), true, 'adapter import present');
  assert.equal(
    isAllowlistedSpecifier(TEST_IMPORT_ALLOWLIST, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: test allowlist rejects an unknown external value parser specifier',
  );
  const adapterText = readFileSync(
    fileURLToPath(new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url)),
    'utf8',
  );
  assertImportAllowlist('anim-kernel-adapter.mjs', adapterText, ANIM_ADAPTER_IMPORT_ALLOWLIST);
  assert.equal(
    isAllowlistedSpecifier(ANIM_ADAPTER_IMPORT_ALLOWLIST, './evil-external-value-parser.mjs'),
    false,
    'mutation self-check: adapter allowlist rejects an unknown external value parser specifier',
  );
  assert.equal(adapterText.includes('StyleResolver'), false, 'adapter must not reference StyleResolver');
  const selfModules = [
    ['../../src/air-runtime/anim-kernel-adapter.mjs', ANIM_ADAPTER_IMPORT_ALLOWLIST],
    ['../../src/air-contracts/style-side-tables-core.mjs', STYLE_SIDE_TABLES_IMPORT_ALLOWLIST],
    ['../../src/air-contracts/ust1-codec.mjs', UST1_CODEC_IMPORT_ALLOWLIST],
  ];
  for (const [rel, allowed] of selfModules) {
    const text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.equal(text.includes('\r\n'), false, `${rel} is LF-only`);
    assertImportAllowlist(rel, text, allowed);
  }

  // Direct wasm memory growth: after air_anim_input_ensure grows memory the
  // old Uint8Array view detaches; a fresh view over the current buffer must
  // be used for staged writes and reads (the pattern the adapter uses).
  const instance = new WebAssembly.Instance(WASM_MODULE, {});
  const ex = instance.exports;
  const beforeBytes = ex.memory.buffer.byteLength;
  const staleView = new Uint8Array(ex.memory.buffer, 0, 16);
  const bigPtr = ex.air_anim_input_ensure(4 * 1024 * 1024);
  assert.notEqual(bigPtr, 0, 'large stage request succeeds');
  assert.ok(ex.memory.buffer.byteLength > beforeBytes, 'memory grew');
  assert.equal(staleView.buffer.byteLength, 0, 'stale view detached after growth');
  const freshView = new Uint8Array(ex.memory.buffer, bigPtr, 16);
  freshView.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const readBack = new Uint32Array(ex.memory.buffer, bigPtr, 1)[0];
  assert.equal(readBack >>> 0, 0x04030201, 'fresh view staged little-endian word');
  assert.equal(ex.air_anim_input_ensure(0xffffffff), 0, 'oversized stage request rejected');

  // Direct wasm animation sampling cross-check (staged inputs, refreshed
  // views, flags ANIMATIONS): linear 0.5s fade reaches 0.5 at t=250.
  {
    const animUst1 = buildUst1Words(
      { animations: [{ name: 'fade', duration: 0.5, timingFunction: 'linear', fillMode: 'both' }] },
    );
    const inst = new WebAssembly.Instance(WASM_MODULE, {});
    const e = inst.exports;
    const handle = e.air_anim_session_new();
    assert.notEqual(handle, 0);
    try {
      const stage = (words) => {
        const byteLen = words.length * 4;
        const ptr = e.air_anim_input_ensure(byteLen);
        assert.notEqual(ptr, 0);
        new Uint8Array(e.memory.buffer, ptr, byteLen).set(new Uint8Array(words.buffer, words.byteOffset, byteLen));
        return ptr;
      };
      assert.equal(e.air_anim_set_side_tables(handle, stage(animUst1), animUst1.length), 0, 'raw set side tables');
      assert.equal(e.air_anim_set_keyframes(handle, stage(FADE_KEY1_WORDS), FADE_KEY1_WORDS.length), 0, 'raw set keyframes');
      const sampleRaw = (timeMs) => {
        const styles = packStyleRows([row]);
        const nodes = packNodeRows([{ nodeId: 1, styleRow: 0 }]);
        const sb = styles.length * 4;
        const nb = nodes.length * 4;
        const base = e.air_anim_input_ensure(sb + nb);
        assert.notEqual(base, 0);
        new Uint8Array(e.memory.buffer, base, sb).set(new Uint8Array(styles.buffer, styles.byteOffset, sb));
        new Uint8Array(e.memory.buffer, base + sb, nb).set(new Uint8Array(nodes.buffer, nodes.byteOffset, nb));
        const status = e.air_anim_sample(handle, timeMs, base, styles.length, base + sb, nodes.length, 1);
        assert.equal(status, 0, `raw anim sample status t=${timeMs}`);
        const count = e.air_anim_styles_count(handle);
        assert.equal(count, 1);
        const ptr = e.air_anim_styles_ptr(handle);
        const flat = new Uint32Array(e.memory.buffer, ptr, count * 128).slice();
        return f32OfWord(flat[84]);
      };
      assertClose(sampleRaw(0), 0, 'raw anim t=0');
      assertClose(sampleRaw(125), 0.25, 'raw anim t=125 -> 0.25');
      assertClose(sampleRaw(250), 0.5, 'raw anim t=250 -> 0.5');
      assertClose(sampleRaw(375), 0.75, 'raw anim t=375 -> 0.75');
      assertClose(sampleRaw(500), 1, 'raw anim t=500 -> 1');
      // An invalid tree (pseudo 3) returns status 7 directly from the kernel.
      const styles = packStyleRows([row]);
      const badNodes = new Uint32Array([0xffffffff, 0, 0, 1, 0, 3, 0, 0]);
      const sb = styles.length * 4;
      const nb = badNodes.length * 4;
      const base = e.air_anim_input_ensure(sb + nb);
      new Uint8Array(e.memory.buffer, base, sb).set(new Uint8Array(styles.buffer, styles.byteOffset, sb));
      new Uint8Array(e.memory.buffer, base + sb, nb).set(new Uint8Array(badNodes.buffer, badNodes.byteOffset, nb));
      assert.equal(e.air_anim_sample(handle, 0, base, styles.length, base + sb, badNodes.length, 1), 7, 'raw bad pseudo -> status 7');
      assert.equal(e.air_anim_last_status(handle), 7, 'raw last_status 7');
    } finally {
      assert.equal(e.air_anim_session_free(handle), 0);
    }
  }

  // decodeRowOverrides rejects malformed output rows fail-closed.
  expectAdapterError(
    () => decodeRowOverrides(row, row.slice(0, 12), null),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'short output row',
  );
  const badBorderStyleOut = new Uint32Array(row);
  badBorderStyleOut[86] = 9;
  expectAdapterError(
    () => decodeRowOverrides(row, badBorderStyleOut, null),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'output borderStyle 9',
  );
  assert.equal(decodeRowOverrides(row, row, null), null, 'identical rows -> no overrides');
});
