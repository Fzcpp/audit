/**
 * M72 (KT19) kernel-only verification: CSS animation keyframe interpolation
 * of `opacity`, `transform`/translate and numeric paint properties
 * (`border-width`, `border-radius`, plus discrete `border-style`/`visibility`)
 * sampled by the committed unified core
 * `crates/audit-core/dist-v5/audit_core.wasm` (291 exports, 0 imports, 12
 * `air_anim_*` exports).
 *
 * The expected values are CSS/Web Animations spec semantics computed
 * independently (linear mixes, premultiplied color mixes, cubic-bezier
 * bisection, steps() jump formulas) and asserted as literal numbers with a
 * tight f32 tolerance (1e-4). Every case exercises the Rust kernel either
 * through the production adapter (`src/air-runtime/anim-kernel-adapter.mjs`)
 * or through direct `air_anim_*` wasm export calls with ptr/len memory
 * writes (views are refreshed after every call that may grow memory).
 *
 * Fail-closed coverage: malformed inputs and fault-injected export wrappers
 * (WebAssembly exports are non-writable, so wrappers are plain objects
 * `{ memory, ...boundExports, overriddenExport }`) must raise typed
 * `AnimKernelAdapterError` / `ValueCoreAdapterError` or return a non-zero
 * kernel status — never a silent success.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_OVERRIDE_BITS,
  ANIM_KERNEL_STATUS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  decodeOutputSideTables,
  decodeRowOverrides,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  isAnimKernelAdapterError,
  packNodeRows,
  packStyleRows,
  packUst1SideTables,
  probeAnimV2Support,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const MANIFEST_URL = new URL('../../crates/audit-core/dist-v5/wasm-core-pack.manifest.json', import.meta.url);
const ADAPTER_URL = new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url);
const THIS_FILE_URL = import.meta.url;

const wasmBytes = new Uint8Array(readFileSync(WASM_URL));
const wasmModule = new WebAssembly.Module(wasmBytes);

const ANIM_EXPORTS = Object.freeze([
  'air_anim_abi_version',
  'air_anim_input_ensure',
  'air_anim_last_status',
  'air_anim_sample',
  'air_anim_session_free',
  'air_anim_session_new',
  'air_anim_set_keyframes',
  'air_anim_set_side_tables',
  'air_anim_side_tables_ptr',
  'air_anim_side_tables_word_count',
  'air_anim_styles_count',
  'air_anim_styles_ptr',
]);

const F32_TOLERANCE = 1e-4;
const STYLE_ROW_WORDS = 128;
const WORD_OPACITY_KIND = 83;
const WORD_OPACITY_VALUE = 84;
const WORD_BORDER_STYLE = 86;
const WORD_VISIBILITY = 87;
const WORD_TRANSFORM_REF = 110;
const WORD_ANIMATIONS_REF = 116;

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);
const f32Bits = (value) => {
  F32_SCRATCH[0] = value;
  return U32_SCRATCH[0] >>> 0;
};
const f32OfWord = (word) => {
  U32_SCRATCH[0] = word >>> 0;
  return F32_SCRATCH[0];
};

function newCoreExports() {
  return new WebAssembly.Instance(wasmModule, {}).exports;
}

const realExports = newCoreExports();
const realAdapter = createAnimKernelAdapter({ exports: realExports, memory: realExports.memory });
const INITIAL_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_CORE_PROVIDER);
});

function withValueCoreProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function assertClose(actual, expected, label, eps = F32_TOLERANCE) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected}, got ${actual} (eps=${eps})`,
  );
}

function assertMatrixClose(actual, expected, label, eps = F32_TOLERANCE) {
  assert.ok(Array.isArray(actual) && actual.length === 6, `${label}: expected 6-element matrix, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
}

function assertColorClose(actual, expected, label, eps = F32_TOLERANCE) {
  assert.ok(Array.isArray(actual) && actual.length === 4, `${label}: expected 4-element color, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 4; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
}

function assertTypedAdapterError(fn, code, label, status) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught !== null, `${label}: expected AnimKernelAdapterError, nothing thrown`);
  assert.ok(caught instanceof AnimKernelAdapterError, `${label}: expected AnimKernelAdapterError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.equal(isAnimKernelAdapterError(caught), true, `${label}: isAnimKernelAdapterError`);
  assert.equal(caught.code, code, `${label}: code ${caught.code} !== ${code} (${caught.message})`);
  if (status !== undefined) assert.equal(caught.status, status, `${label}: status ${caught.status} !== ${status}`);
  return caught;
}

function assertTypedValueError(fn, code, label, status) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught !== null, `${label}: expected ValueCoreAdapterError, nothing thrown`);
  assert.ok(caught instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${caught && caught.name}`);
  assert.equal(caught.code, code, `${label}: code ${caught.code} !== ${code}`);
  if (status !== undefined) assert.equal(caught.status, status, `${label}: status ${caught.status} !== ${status}`);
  return caught;
}

// ---------------------------------------------------------------------------
// Test-side UST1 / KEY1 / style-row builders (production codecs only)
// ---------------------------------------------------------------------------

function makePool() {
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

function easingFromToken(timing) {
  const token = String(timing === undefined ? 'ease' : timing).trim().toLowerCase();
  const keywords = {
    linear: 1, ease: 2, 'ease-in': 3, 'ease-out': 4, 'ease-in-out': 5, 'step-start': 6, 'step-end': 7,
  };
  if (Object.prototype.hasOwnProperty.call(keywords, token)) {
    return {
      easingKind: 1, easingKeyword: keywords[token],
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: 0, stepsPosition: 0,
    };
  }
  const bezier = /^cubic-bezier\(([^)]*)\)$/i.exec(token);
  if (bezier) {
    const nums = bezier[1].split(',').map((part) => Number(part.trim()));
    assert.equal(nums.length, 4, `test builder: cubic-bezier needs 4 numbers, got ${timing}`);
    return {
      easingKind: 2, easingKeyword: 0,
      bezierX1: Math.fround(nums[0]), bezierY1: Math.fround(nums[1]),
      bezierX2: Math.fround(nums[2]), bezierY2: Math.fround(nums[3]),
      stepsCount: 0, stepsPosition: 0,
    };
  }
  const steps = /^steps\(([^)]*)\)$/i.exec(token);
  if (steps) {
    const parts = steps[1].split(',').map((part) => part.trim());
    const positions = {
      'jump-start': 1, 'jump-end': 2, 'jump-none': 3, 'jump-both': 4, start: 5, end: 6,
    };
    const count = Number(parts[0]);
    const pos = positions[(parts[1] || 'end').toLowerCase()];
    assert.ok(Number.isInteger(count) && count >= 1 && pos !== undefined, `test builder: unsupported steps ${timing}`);
    return {
      easingKind: 3, easingKeyword: 0,
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: count, stepsPosition: pos,
    };
  }
  throw new Error(`test builder: unsupported timing ${timing}`);
}

function animationRecord(pool, opts = {}) {
  const {
    name, duration = 1, delay = 0, timing = 'linear',
    iterationCount = 1, direction = 1, fillMode = 1, playState = 1,
  } = opts;
  return {
    entryKind: 1,
    keyframesRef: pool.intern(name),
    propertyId: 0,
    duration: Math.fround(duration),
    delay: Math.fround(delay),
    ...easingFromToken(timing),
    iterationKind: 1,
    iterationCount: Math.fround(iterationCount),
    direction,
    fillMode,
    playState,
    easingStops: [],
  };
}

function makeStyleRow(opts = {}) {
  const {
    opacity = 1,
    fontSize = 16,
    borderWidths = [0, 0, 0, 0],
    borderStyle = 0,
    visibility = 0,
    bgColor = [0, 0, 0, 0],
    color = [0, 0, 0, 1],
    borderColor = [0, 0, 0, 1],
    radius = [0, 0, 0, 0],
    animationsRef = 0,
  } = opts;
  const row = new Uint32Array(STYLE_ROW_WORDS);
  for (let i = 0; i < 4; i += 1) {
    const width = Math.max(0, borderWidths[i] ?? 0);
    if (width !== 0) {
      row[35 + i * 2] = 1;
      row[36 + i * 2] = f32Bits(width);
    }
  }
  row[75] = 1;
  row[76] = f32Bits(fontSize);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[86] = borderStyle;
  row[87] = visibility;
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bgColor[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(borderColor[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  row[WORD_ANIMATIONS_REF] = animationsRef >>> 0;
  return row;
}

function buildUst1Bytes(records) {
  const pool = makePool();
  const tables = createSideTables();
  tables.animations = [{ entries: records.map((record) => animationRecord(pool, record)) }];
  return encodeUst1({ tables, strings: pool.strings, styleCount: 0 });
}

function linearFrames(prop, from, to) {
  return [
    { offset: 0, declarations: { [prop]: from } },
    { offset: 1, declarations: { [prop]: to } },
  ];
}

function sampleViaAdapter({
  records = [{ name: 'k', duration: 1, timing: 'linear' }],
  keyframes = [{ name: 'k', frames: linearFrames('opacity', '0', '1') }],
  rowOpts = {},
  styleRows,
  nodeRows,
  timeMs,
  flags,
  context,
  metadata,
  adapter = realAdapter,
}) {
  const ust1 = buildUst1Bytes(records);
  const keyframesWords = encodeKey1Keyframes({ keyframes });
  const rows = styleRows || [makeStyleRow({ ...rowOpts, animationsRef: 1 })];
  const nodes = nodeRows || rows.map((_, index) => ({ nodeId: index + 1, styleRow: index }));
  const input = { ust1, keyframes: keyframesWords, styleRows: rows, nodeRows: nodes, timeMs };
  if (flags !== undefined) input.flags = flags;
  if (context !== undefined) input.context = context;
  if (metadata !== undefined) input.metadata = metadata;
  const res = adapter.sampleOnce(input);
  return {
    res,
    rows,
    decoded: res.rows.map((row) => decodeSampleRowFields(row, res.sideTables)),
    overrides: res.rows.map((row, index) => decodeRowOverrides(rows[index], row, res.sideTables)),
  };
}

function sampleOpacity(opts = {}) {
  const out = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('opacity', opts.from ?? '0', opts.to ?? '1') }],
    records: [{ name: 'k', duration: 1, timing: opts.timing ?? 'linear', ...(opts.record || {}) }],
    rowOpts: { opacity: opts.staticOpacity ?? 1 },
    timeMs: opts.timeMs,
    context: opts.context,
    metadata: opts.metadata,
  });
  return { opacity: out.decoded[0].opacity, override: out.overrides[0], out };
}

function wrapExports(exportsObj, overrides = {}) {
  // WebAssembly.Instance.exports properties are non-writable/non-configurable,
  // so fault injection must wrap them in a plain mutable object.
  const wrapped = { memory: exportsObj.memory };
  for (const key of Object.keys(exportsObj)) {
    if (key === 'memory') continue;
    const value = exportsObj[key];
    wrapped[key] = typeof value === 'function' ? (...args) => value(...args) : value;
  }
  for (const [key, value] of Object.entries(overrides)) wrapped[key] = value;
  return wrapped;
}

function rawStageWords(raw, words) {
  const bytes = words.length * 4;
  const ptr = raw.air_anim_input_ensure(bytes);
  assert.notEqual(ptr, 0, `air_anim_input_ensure(${bytes}) returned 0`);
  if (bytes > 0) {
    // Refresh the view after input_ensure: the call may grow memory and
    // detach earlier views.
    new Uint8Array(raw.memory.buffer, ptr, bytes).set(new Uint8Array(words.buffer, words.byteOffset, bytes));
  }
  return ptr;
}

function rawReadU32(raw, ptr, count) {
  if (count === 0 || ptr === 0) return new Uint32Array(0);
  return new Uint32Array(raw.memory.buffer, ptr, count).slice();
}

// ---------------------------------------------------------------------------
// T1: substantive interpolation cases against committed dist-v5
// ---------------------------------------------------------------------------

test('KT19 T1.1 dist-v5 artifact surface: 0 imports, 12 air_anim_* exports, committed manifest sha matches', () => {
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'dist-v5 wasm has zero imports');
  const moduleExports = WebAssembly.Module.exports(wasmModule);
  assert.ok(moduleExports.length >= 291, `expected the full unified-core surface (~291 exports), got ${moduleExports.length}`);
  const byName = new Map(moduleExports.map((entry) => [entry.name, entry]));
  for (const name of ANIM_EXPORTS) {
    assert.ok(byName.has(name), `dist-v5 exports ${name}`);
    assert.equal(byName.get(name).kind, 'function', `${name} is a function export`);
  }
  assert.equal(typeof realExports.memory, 'object', 'exports memory');
  assert.equal(realExports.air_core_abi_version(), 5, 'core ABI version 5');
  assert.equal((realExports.air_core_capabilities() >>> 0) & 0x400, 0x400, 'CAP_ANIM 0x400 set');
  assert.equal(realExports.air_anim_abi_version(), 1, 'anim namespace ABI version 1');

  const manifest = JSON.parse(readFileSync(MANIFEST_URL, 'utf8'));
  assert.equal(manifest.pass, true, 'manifest pass');
  assert.equal(manifest.budgetsPass, true, 'manifest budgetsPass');
  assert.equal(manifest.core, 'audit_core.wasm', 'manifest core name');
  assert.equal(manifest.files.length, 1, 'manifest describes exactly the core wasm');
  const file = manifest.files[0];
  assert.equal(file.input, 'audit_core.wasm');
  assert.equal(file.originalBytes, wasmBytes.length, 'manifest originalBytes matches wasm size');
  const sha = createHash('sha256').update(wasmBytes).digest('hex');
  assert.equal(file.sha256, sha, 'manifest sha256 matches committed wasm bytes');
});

test('KT19 T1.2 opacity linear keyframes interpolate at concrete sample times (adapter + literal f32 words)', () => {
  const expectedByTime = [[0, 0], [250, 0.25], [500, 0.5], [750, 0.75]];
  for (const [timeMs, expected] of expectedByTime) {
    const { opacity, override, out } = sampleOpacity({ timeMs });
    assertClose(opacity, expected, `opacity at ${timeMs}ms`);
    assert.equal(override.opacity !== undefined, true, `opacity override emitted at ${timeMs}ms`);
    assertClose(override.opacity, expected, `opacity override at ${timeMs}ms`);
    assert.equal(out.res.status, 0);
    // Raw output row word: kind 1 + f32 bits of the literal expected value.
    assert.equal(out.res.rows[0][WORD_OPACITY_KIND] >>> 0, 1, 'opacity kind word 1');
    assert.equal(out.res.rows[0][WORD_OPACITY_VALUE] >>> 0, f32Bits(expected), `opacity f32 bits at ${timeMs}ms`);
    assertClose(f32OfWord(out.res.rows[0][WORD_OPACITY_VALUE]), expected, `opacity decoded word at ${timeMs}ms`);
  }

  // 0.2 -> 0.8 endpoints: midpoint and quarter points are exact literals.
  assertClose(sampleOpacity({ from: '0.2', to: '0.8', timeMs: 250 }).opacity, 0.35, '0.2->0.8 at 250ms');
  assertClose(sampleOpacity({ from: '0.2', to: '0.8', timeMs: 500 }).opacity, 0.5, '0.2->0.8 at 500ms');
  assertClose(sampleOpacity({ from: '0.2', to: '0.8', timeMs: 750 }).opacity, 0.65, '0.2->0.8 at 750ms');
  // Out-of-range authored endpoints clamp to [0, 1] before interpolation.
  assertClose(sampleOpacity({ from: '-1', to: '2', timeMs: 500 }).opacity, 0.5, 'clamped -1->2 at 500ms');
});

test('KT19 T1.3 opacity easing keywords and cubic-bezier() match spec bezier literals', () => {
  // Literals from the CSS Easing Level 1 cubic-bezier definition solved
  // independently by bisection (x(t)=u -> y(t)).
  const cases = [
    { timing: 'ease', timeMs: 250, expected: 0.4085106 },
    { timing: 'ease', timeMs: 500, expected: 0.8024034 },
    { timing: 'ease', timeMs: 750, expected: 0.9604590 },
    { timing: 'ease-in', timeMs: 250, expected: 0.0934647 },
    { timing: 'ease-in', timeMs: 500, expected: 0.3153568 },
    { timing: 'ease-in', timeMs: 750, expected: 0.6218619 },
    { timing: 'ease-out', timeMs: 250, expected: 0.3781381 },
    { timing: 'ease-out', timeMs: 750, expected: 0.9065353 },
    { timing: 'ease-in-out', timeMs: 250, expected: 0.1291619 },
    { timing: 'ease-in-out', timeMs: 500, expected: 0.5 },
    { timing: 'ease-in-out', timeMs: 750, expected: 0.8708380 },
    { timing: 'cubic-bezier(0.25, 0.1, 0.25, 1)', timeMs: 500, expected: 0.8024034 },
    { timing: 'cubic-bezier(0.4, 0, 0.2, 1)', timeMs: 250, expected: 0.2365873 },
    { timing: 'cubic-bezier(0.4, 0, 0.2, 1)', timeMs: 500, expected: 0.7755613 },
  ];
  for (const { timing, timeMs, expected } of cases) {
    const { opacity } = sampleOpacity({ timing, timeMs });
    assertClose(opacity, expected, `opacity ${timing} at ${timeMs}ms`);
  }
});

test('KT19 T1.4 opacity steps() easing follows CSS jump formulas at literal steps', () => {
  const cases = [
    { timing: 'steps(4, end)', timeMs: 100, expected: 0 },
    { timing: 'steps(4, end)', timeMs: 500, expected: 0.5 },
    { timing: 'steps(4, end)', timeMs: 999, expected: 0.75 },
    { timing: 'steps(4, jump-start)', timeMs: 100, expected: 0.25 },
    { timing: 'steps(4, jump-start)', timeMs: 500, expected: 0.75 },
    { timing: 'steps(4, jump-both)', timeMs: 500, expected: 0.6 },
    { timing: 'steps(4, jump-none)', timeMs: 500, expected: 2 / 3 },
    { timing: 'steps(4, jump-none)', timeMs: 125, expected: 0 },
    { timing: 'steps(4, start)', timeMs: 0, expected: 0.25 },
    { timing: 'step-start', timeMs: 500, expected: 1 },
    { timing: 'step-end', timeMs: 500, expected: 0 },
  ];
  for (const { timing, timeMs, expected } of cases) {
    const { opacity } = sampleOpacity({ timing, timeMs });
    assertClose(opacity, expected, `opacity ${timing} at ${timeMs}ms`);
  }
});

test('KT19 T1.5 transform translate keyframes interpolate matrices and emit output transform side rows', () => {
  const translateFrames = [{ name: 'k', frames: linearFrames('transform', 'translateX(0px)', 'translateX(100px)') }];
  for (const [timeMs, expectedX] of [[0, 0], [250, 25], [500, 50], [750, 75]]) {
    const out = sampleViaAdapter({ keyframes: translateFrames, timeMs });
    assert.equal(out.res.status, 0);
    assertMatrixClose(out.decoded[0].transform, [1, 0, 0, 1, expectedX, 0], `translateX at ${timeMs}ms`);
    assertMatrixClose(out.overrides[0].transform, [1, 0, 0, 1, expectedX, 0], `translateX override at ${timeMs}ms`);
    assert.notEqual(out.res.rows[0][WORD_TRANSFORM_REF] >>> 0, 0, 'transform ref repointed into output side tables');
  }
  // Output side tables carry the sampled matrix as a complete UST1 stream.
  const mid = sampleViaAdapter({ keyframes: translateFrames, timeMs: 500 });
  assert.ok(mid.res.sideTablesWords.length > 0, 'transform override emits output UST1 words');
  const decodedTables = decodeOutputSideTables(mid.res.sideTablesWords);
  assert.equal(decodedTables.tables.transforms.length, 1, 'one emitted transform row');
  const emitted = decodedTables.tables.transforms[0];
  assertMatrixClose(emitted.matrix, [1, 0, 0, 1, 50, 0], 'emitted transform matrix');
  assert.equal(emitted.translatePercentX, 0, 'kernel-emitted transform rows carry zero percent coeffs');
  assert.equal(emitted.translatePercentY, 0);
  assert.equal(emitted.translatePercentCrossX ?? 0, 0);
  assert.equal(emitted.translatePercentCrossY ?? 0, 0);

  // 2-D translate and translate3d (z ignored in the 6-float matrix).
  const translate2d = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate(10px, 20px)', 'translate(50px, 60px)') }],
    timeMs: 250,
  });
  assertMatrixClose(translate2d.decoded[0].transform, [1, 0, 0, 1, 20, 30], 'translate(10,20)->(50,60) at 250ms');
  const translate3d = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate3d(10px, 20px, 30px)', 'translate3d(30px, 40px, 50px)') }],
    timeMs: 500,
  });
  assertMatrixClose(translate3d.decoded[0].transform, [1, 0, 0, 1, 20, 30], 'translate3d at 500ms');
});

test('KT19 T1.6 transform rotate/scale/matrix/combined keyframes interpolate matrix components linearly', () => {
  const rotate = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'rotate(0deg)', 'rotate(90deg)') }],
    timeMs: 500,
  });
  assertMatrixClose(rotate.decoded[0].transform, [0.5, 0.5, -0.5, 0.5, 0, 0], 'rotate 0->90deg at 500ms');
  const rotateQuarter = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'rotate(0deg)', 'rotate(90deg)') }],
    timeMs: 250,
  });
  assertMatrixClose(rotateQuarter.decoded[0].transform, [0.75, 0.25, -0.25, 0.75, 0, 0], 'rotate 0->90deg at 250ms');

  for (const [timeMs, scale] of [[250, 1.25], [500, 1.5], [750, 1.75]]) {
    const out = sampleViaAdapter({
      keyframes: [{ name: 'k', frames: linearFrames('transform', 'scale(1)', 'scale(2)') }],
      timeMs,
    });
    assertMatrixClose(out.decoded[0].transform, [scale, 0, 0, scale, 0, 0], `scale 1->2 at ${timeMs}ms`);
  }

  const matrix = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'matrix(1, 0, 0, 1, 0, 0)', 'matrix(2, 0, 0, 2, 20, 40)') }],
    timeMs: 500,
  });
  assertMatrixClose(matrix.decoded[0].transform, [1.5, 0, 0, 1.5, 10, 20], 'matrix(1..)->matrix(2..) at 500ms');

  // Endpoint matrices: translate(10,20) rotate(45deg) = [cos45, sin45, -sin45, cos45, 10, 20];
  // midpoint against scale(2) = [1.3535534, 0.3535534, -0.3535534, 1.3535534, 5, 10].
  const combined = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate(10px, 20px) rotate(45deg)', 'scale(2)') }],
    timeMs: 500,
  });
  assertMatrixClose(
    combined.decoded[0].transform,
    [1.3535534, 0.3535534, -0.3535534, 1.3535534, 5, 10],
    'combined transform midpoint',
  );
});

test('KT19 T1.7 anim-v2 context resolves rem/em rootFontSize, startMs and pauseElapsed literals', () => {
  // fontSize 20 (em base), context rootFontSize 10:
  // translate(1rem, 2em)=[10, 40] -> translate(3rem, 4em)=[30, 80]; midpoint [20, 60].
  const rem = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate(1rem, 2em)', 'translate(3rem, 4em)') }],
    rowOpts: { fontSize: 20 },
    timeMs: 500,
    context: { rootFontSize: 10 },
  });
  assertMatrixClose(rem.decoded[0].transform, [1, 0, 0, 1, 20, 60], 'rem/em translate with context rootFontSize 10');

  // Default context rootFontSize is 16: 2rem = 32px.
  const defaultRem = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate(2rem)', 'translate(2rem)') }],
    timeMs: 0,
    context: {},
  });
  assertMatrixClose(defaultRem.decoded[0].transform, [1, 0, 0, 1, 32, 0], 'default context rootFontSize 16');

  // startMs shifts the animation clock: timeMs 500 - startMs 250 = 250 -> 0.25.
  const started = sampleOpacity({ timeMs: 500, context: { startMs: 250 } });
  assertClose(started.opacity, 0.25, 'context startMs 250 at timeMs 500');
  const unshifted = sampleOpacity({ timeMs: 500 });
  assertClose(unshifted.opacity, 0.5, 'default startMs 0 at timeMs 500');

  // pauseElapsed overrides a paused record's elapsed clock (0 -> 250ms = 0.25).
  const pausedWithContext = sampleOpacity({
    timeMs: 500,
    record: { playState: 2 },
    context: { pauseElapsed: [{ nodeRow: 0, recordIndex: 0, elapsedMs: 250 }] },
  });
  assertClose(pausedWithContext.opacity, 0.25, 'paused record sampled at pauseElapsed 250ms');

  // Percentage translate resolves against a zero box (ABI contract): identity
  // matrix in the emitted transform row with zero percentage coefficients.
  const percent = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('transform', 'translate(10%)', 'translate(10%)') }],
    timeMs: 0,
    context: { viewport: { width: 800, height: 600 } },
  });
  assertMatrixClose(percent.decoded[0].transform, [1, 0, 0, 1, 0, 0], 'percent translate resolves against zero box');
  assert.notEqual(percent.res.rows[0][WORD_TRANSFORM_REF] >>> 0, 0, 'percent transform emits a side row');
  const percentTables = decodeOutputSideTables(percent.res.sideTablesWords);
  assert.equal(percentTables.tables.transforms[0].translatePercentX, 0, 'emitted percent coeffs zero');
});

test('KT19 T1.8 numeric paint properties: border-width, border-radius, border-style and visibility', () => {
  const bw250 = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('border-width', '0px', '10px') }],
    rowOpts: { borderWidths: [0, 0, 0, 0] },
    timeMs: 250,
  });
  for (let i = 0; i < 4; i += 1) assertClose(bw250.decoded[0].borderWidths[i], 2.5, `borderWidths[${i}] at 250ms`);
  assertClose(bw250.overrides[0].borderWidth, 2.5, 'borderWidth override at 250ms');
  const bw750 = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('border-width', '0px', '10px') }],
    rowOpts: { borderWidths: [0, 0, 0, 0] },
    timeMs: 750,
  });
  assertClose(bw750.decoded[0].borderWidths[0], 7.5, 'borderWidths[0] at 750ms');

  // Mixed units resolve per endpoint: 2px -> 2em (fontSize 20 = 40px); midpoint 21px.
  const mixed = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('border-width', '2px', '2em') }],
    rowOpts: { borderWidths: [2, 2, 2, 2], fontSize: 20 },
    timeMs: 500,
  });
  assertClose(mixed.decoded[0].borderWidths[0], 21, 'border-width 2px->2em midpoint');

  for (const [timeMs, expected] of [[250, 5], [750, 15]]) {
    const radius = sampleViaAdapter({
      keyframes: [{ name: 'k', frames: linearFrames('border-radius', '0px', '20px') }],
      rowOpts: { radius: [0, 0, 0, 0] },
      timeMs,
    });
    for (let i = 0; i < 4; i += 1) assertClose(radius.decoded[0].radius[i], expected, `radius[${i}] at ${timeMs}ms`);
    assertClose(radius.overrides[0].radius[0], expected, `radius override at ${timeMs}ms`);
  }

  // Discrete properties flip at eased 0.5.
  const styleBefore = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('border-style', 'solid', 'dashed') }],
    rowOpts: { borderStyle: 1, borderWidths: [1, 1, 1, 1] },
    timeMs: 499,
  });
  assert.equal(styleBefore.decoded[0].borderStyle, 1, 'border-style stays solid at 499ms');
  assert.equal(styleBefore.overrides[0], null, 'no border-style override before the flip');
  const styleAfter = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('border-style', 'solid', 'dashed') }],
    rowOpts: { borderStyle: 1, borderWidths: [1, 1, 1, 1] },
    timeMs: 500,
  });
  assert.equal(styleAfter.decoded[0].borderStyle, 2, 'border-style flips to dashed at 500ms');
  assert.equal(styleAfter.overrides[0].borderStyle, 2, 'border-style override emitted after flip');

  // CSS visibility interpolation: visible endpoint wins strictly inside the segment.
  const visHiddenToVisible = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('visibility', 'hidden', 'visible') }],
    rowOpts: { visibility: 1 },
    timeMs: 250,
  });
  assert.equal(visHiddenToVisible.decoded[0].visibility, 0, 'hidden->visible interior is visible');
  const visVisibleToHidden = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('visibility', 'visible', 'hidden') }],
    rowOpts: { visibility: 0 },
    timeMs: 750,
  });
  assert.equal(visVisibleToHidden.decoded[0].visibility, 0, 'visible->hidden interior stays visible');
  const visHiddenHidden = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('visibility', 'hidden', 'hidden') }],
    rowOpts: { visibility: 0 },
    timeMs: 500,
  });
  assert.equal(visHiddenHidden.decoded[0].visibility, 1, 'hidden->hidden stays hidden');
  const visEnd = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('visibility', 'visible', 'hidden') }],
    records: [{ name: 'k', duration: 1, timing: 'linear', fillMode: 2 }],
    rowOpts: { visibility: 0 },
    timeMs: 1000,
  });
  assert.equal(visEnd.decoded[0].visibility, 1, 'visible->hidden at the exact 100% stop is hidden');
});

test('KT19 T1.9 colors: premultiplied RGBA mixes and two-pass currentColor literals', () => {
  for (const [timeMs, expected] of [[250, [0.75, 0, 0.25, 1]], [500, [0.5, 0, 0.5, 1]]]) {
    const out = sampleViaAdapter({
      keyframes: [{ name: 'k', frames: linearFrames('color', '#ff0000', '#0000ff') }],
      timeMs,
    });
    assertColorClose(out.decoded[0].color, expected, `color red->blue at ${timeMs}ms`);
    assertColorClose(out.overrides[0].color, expected, `color override at ${timeMs}ms`);
  }

  // Premultiplied mix: rgba(255,0,0,0) -> rgba(0,0,255,1) at 0.5 => [0, 0, 1, 0.5].
  const premult = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('color', 'rgba(255, 0, 0, 0)', 'rgba(0, 0, 255, 1)') }],
    timeMs: 500,
  });
  assertColorClose(premult.decoded[0].color, [0, 0, 1, 0.5], 'premultiplied rgba mix at 500ms');

  // bgColor: rgb(0,0,0) -> rgb(255,128,0) at 0.25 => [0.25, 128/255*0.25, 0, 1].
  const bg = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: linearFrames('background-color', 'rgb(0, 0, 0)', 'rgb(255, 128, 0)') }],
    rowOpts: { bgColor: [0, 0, 0, 0] },
    timeMs: 250,
  });
  assertColorClose(bg.decoded[0].bgColor, [0.25, 0.1254902, 0, 1], 'background-color at 250ms');

  // Two-pass currentColor: color animates red->blue; background-color: currentColor
  // resolves against the same-instant animated color.
  const currentColor = sampleViaAdapter({
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { color: '#ff0000', 'background-color': 'currentColor' } },
        { offset: 1, declarations: { color: '#0000ff', 'background-color': 'currentColor' } },
      ],
    }],
    rowOpts: { color: [0, 1, 0, 1], bgColor: [0, 1, 0, 1] },
    timeMs: 500,
  });
  assertColorClose(currentColor.decoded[0].color, [0.5, 0, 0.5, 1], 'animated color at 500ms');
  assertColorClose(currentColor.decoded[0].bgColor, [0.5, 0, 0.5, 1], 'currentColor bg follows animated color');
});

test('KT19 T1.10 multi-stop keyframes, per-segment timing and duplicate-offset cascade', () => {
  const multi = [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 0.5, declarations: { opacity: '0.8' } },
    { offset: 1, declarations: { opacity: '1' } },
  ];
  assertClose(sampleViaAdapter({ keyframes: [{ name: 'k', frames: multi }], timeMs: 250 }).decoded[0].opacity, 0.4, 'multi-stop at 250ms');
  assertClose(sampleViaAdapter({ keyframes: [{ name: 'k', frames: multi }], timeMs: 750 }).decoded[0].opacity, 0.9, 'multi-stop at 750ms');

  // Per-segment animation-timing-function on the starting stop wins over the
  // animation-level easing: stop0 ease-in at local 0.5 = 0.3153568.
  const segmentEaseIn = sampleViaAdapter({
    records: [{ name: 'k', duration: 1, timing: 'linear' }],
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'ease-in' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
    timeMs: 500,
  });
  assertClose(segmentEaseIn.decoded[0].opacity, 0.3153568, 'segment ease-in at 500ms');

  const segmentLinear = sampleViaAdapter({
    records: [{ name: 'k', duration: 1, timing: 'ease' }],
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'linear' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
    timeMs: 500,
  });
  assertClose(segmentLinear.decoded[0].opacity, 0.5, 'segment linear overrides animation ease');

  // Second segment (0.5..1) with ease-in at progress 0.75 => local 0.5:
  // 0.8 + (1 - 0.8) * 0.3153568 = 0.8630714.
  const segmentSecond = sampleViaAdapter({
    records: [{ name: 'k', duration: 1, timing: 'linear' }],
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'linear' } },
        { offset: 0.5, declarations: { opacity: '0.8', 'animation-timing-function': 'ease-in' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
    timeMs: 750,
  });
  assertClose(segmentSecond.decoded[0].opacity, 0.8630714, 'second segment ease-in at 750ms');

  // Duplicate offsets: last declaration in the block wins (0.5 -> 0.8).
  const duplicate = sampleViaAdapter({
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 0.5, declarations: { opacity: '0.2' } },
        { offset: 0.5, declarations: { opacity: '0.8' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
    timeMs: 500,
  });
  assertClose(duplicate.decoded[0].opacity, 0.8, 'duplicate offset last declaration wins');

  // Segment steps(2, end): 250ms local 0.25 -> 0, 750ms local 0.75 -> 0.5.
  const stepsSegment = (timeMs) => sampleViaAdapter({
    records: [{ name: 'k', duration: 1, timing: 'ease' }],
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'steps(2, end)' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
    timeMs,
  });
  assertClose(stepsSegment(250).decoded[0].opacity, 0, 'segment steps(2,end) at 250ms');
  assertClose(stepsSegment(750).decoded[0].opacity, 0.5, 'segment steps(2,end) at 750ms');
});

test('KT19 T1.11 fill modes, delay, direction, iteration, paused and missing-endpoint synthesis', () => {
  // Delay 0.2s: backwards fill applies the 0% value during the delay.
  const backwards = sampleOpacity({ timeMs: 100, from: '0.25', to: '1', staticOpacity: 0.9, record: { delay: 0.2, fillMode: 3 } });
  assertClose(backwards.opacity, 0.25, 'backwards fill during delay');
  const forwardsDuringDelay = sampleOpacity({ timeMs: 100, from: '0.25', to: '1', staticOpacity: 0.9, record: { delay: 0.2, fillMode: 2 } });
  assertClose(forwardsDuringDelay.opacity, 0.9, 'forwards fill keeps static during delay');
  assert.equal(forwardsDuringDelay.override, null, 'no override while delayed without backwards fill');

  // Fill forwards after the end holds the 100% keyframe; fill none keeps static.
  const forwardsEnd = sampleOpacity({ timeMs: 1500, from: '0.25', to: '1', staticOpacity: 0.9, record: { fillMode: 2 } });
  assertClose(forwardsEnd.opacity, 1, 'forwards fill at 1500ms');
  assertClose(forwardsEnd.override.opacity, 1, 'forwards fill emits override at 1500ms');
  const forwardsEndCustom = sampleOpacity({ timeMs: 1500, from: '0.25', to: '0.6', staticOpacity: 0.9, record: { fillMode: 2 } });
  assertClose(forwardsEndCustom.opacity, 0.6, 'forwards fill holds authored 100% value 0.6');
  const bothEnd = sampleOpacity({ timeMs: 1500, from: '0.25', to: '1', staticOpacity: 0.9, record: { fillMode: 4 } });
  assertClose(bothEnd.opacity, 1, 'both fill at 1500ms');
  const noneEnd = sampleOpacity({ timeMs: 1500, from: '0.25', to: '1', staticOpacity: 0.9, record: { fillMode: 1 } });
  assertClose(noneEnd.opacity, 0.9, 'fill none keeps static after end');
  assert.equal(noneEnd.override, null, 'fill none emits no override after end');

  // Direction reverse at 250ms: 1 - 0.25 = 0.75.
  const reverse = sampleOpacity({ timeMs: 250, record: { direction: 2 } });
  assertClose(reverse.opacity, 0.75, 'direction reverse at 250ms');
  // Alternate: iteration 2 is reversed (1250ms -> local 0.25 -> 0.75).
  const alternate = sampleOpacity({ timeMs: 1250, record: { direction: 3, iterationCount: 2 } });
  assertClose(alternate.opacity, 0.75, 'alternate iteration 2 at 1250ms');
  const alternate750 = sampleOpacity({ timeMs: 750, record: { direction: 3, iterationCount: 2 } });
  assertClose(alternate750.opacity, 0.75, 'alternate iteration 1 at 750ms');
  const secondIteration = sampleOpacity({ timeMs: 1250, record: { iterationCount: 2 } });
  assertClose(secondIteration.opacity, 0.25, 'second iteration at 1250ms');

  // Paused animation samples at elapsed 0.
  const paused = sampleOpacity({ timeMs: 500, from: '0.2', to: '1', record: { playState: 2 } });
  assertClose(paused.opacity, 0.2, 'paused record samples at elapsed 0');

  // Missing 0%/100% endpoints synthesize from the underlying static value.
  const missingStart = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: [{ offset: 1, declarations: { opacity: '0.2' } }] }],
    rowOpts: { opacity: 0.8 },
    timeMs: 500,
  });
  assertClose(missingStart.decoded[0].opacity, 0.5, 'missing 0% endpoint synthesized from static 0.8');
  const missingEnd = sampleViaAdapter({
    keyframes: [{ name: 'k', frames: [{ offset: 0, declarations: { opacity: '0.2' } }] }],
    rowOpts: { opacity: 0.8 },
    timeMs: 500,
  });
  assertClose(missingEnd.decoded[0].opacity, 0.5, 'missing 100% endpoint synthesized from static 0.8');
});

test('KT19 T1.12 multi-record composition, case-insensitive names, missing keyframes and metadata mask', () => {
  // Later in-effect record wins per property; earlier record still contributes
  // its other properties (opacity from record b, transform from record a).
  const composed = sampleViaAdapter({
    records: [
      { name: 'a', duration: 1, timing: 'linear' },
      { name: 'b', duration: 1, timing: 'linear' },
    ],
    keyframes: [
      {
        name: 'a',
        frames: [
          { offset: 0, declarations: { opacity: '0', transform: 'translateX(0px)' } },
          { offset: 1, declarations: { opacity: '1', transform: 'translateX(100px)' } },
        ],
      },
      { name: 'b', frames: linearFrames('opacity', '0.2', '0.6') },
    ],
    timeMs: 500,
  });
  assertClose(composed.decoded[0].opacity, 0.4, 'later record wins opacity (0.2->0.6 midpoint 0.4)');
  assertMatrixClose(composed.decoded[0].transform, [1, 0, 0, 1, 50, 0], 'earlier record transform still applies');
  assertClose(composed.overrides[0].opacity, 0.4, 'composed opacity override');
  assertMatrixClose(composed.overrides[0].transform, [1, 0, 0, 1, 50, 0], 'composed transform override');

  // Keyframe name lookup trims + lowercases.
  const caseInsensitive = sampleViaAdapter({
    records: [{ name: 'FadeIn', duration: 1, timing: 'linear' }],
    keyframes: [{ name: 'fadein', frames: linearFrames('opacity', '0', '1') }],
    timeMs: 500,
  });
  assertClose(caseInsensitive.decoded[0].opacity, 0.5, 'case-insensitive keyframe name lookup');

  // A record whose name has no keyframes leaves the static row untouched.
  const missingKeyframes = sampleViaAdapter({
    records: [{ name: 'missing', duration: 1, timing: 'linear' }],
    keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }],
    rowOpts: { opacity: 0.7 },
    timeMs: 500,
  });
  assertClose(missingKeyframes.decoded[0].opacity, 0.7, 'missing keyframes keeps static opacity');
  assert.equal(missingKeyframes.overrides[0], null, 'missing keyframes emits no override');

  // ANM1 metadata override mask for opacity + transform + border-width:
  // 1 | 2 | 32 = 35, with decoded literal values.
  const meta = sampleViaAdapter({
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0', transform: 'translateX(0px)', 'border-width': '0px' } },
        { offset: 1, declarations: { opacity: '1', transform: 'translateX(100px)', 'border-width': '10px' } },
      ],
    }],
    timeMs: 500,
    metadata: true,
  });
  assert.ok(meta.res.metadata, 'metadata block decoded');
  assert.equal(
    meta.res.metadata.nodes[0].overrideMask,
    ANIM_KERNEL_OVERRIDE_BITS.OPACITY | ANIM_KERNEL_OVERRIDE_BITS.TRANSFORM | ANIM_KERNEL_OVERRIDE_BITS.BORDER_WIDTH,
    'override mask bits for opacity/transform/border-width',
  );
  assert.equal(meta.res.metadata.nodes[0].overrideMask, 35, 'literal override mask 35');
  assertClose(meta.decoded[0].opacity, 0.5, 'metadata sample opacity');
  assertMatrixClose(meta.decoded[0].transform, [1, 0, 0, 1, 50, 0], 'metadata sample transform');
  assertClose(meta.decoded[0].borderWidths[0], 5, 'metadata sample border-width');
});

test('KT19 T1.13 direct wasm export path: ptr/len staging, refreshed views and literal f32 output words', () => {
  const raw = newCoreExports();
  assert.equal(raw.air_anim_abi_version(), 1, 'direct air_anim_abi_version()');

  const handle = raw.air_anim_session_new();
  assert.notEqual(handle, 0, 'air_anim_session_new() returns a live handle');

  // Fresh session without side tables fails closed with status 3.
  assert.equal(raw.air_anim_sample(handle, 0, 0, 0, 0, 0, 1), ANIM_KERNEL_STATUS.SIDE_TABLES_NOT_SET, 'sample without side tables status 3');
  assert.equal(raw.air_anim_last_status(handle), ANIM_KERNEL_STATUS.SIDE_TABLES_NOT_SET, 'last_status mirrors 3');

  const ust1Bytes = buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]);
  const ust1Words = new Uint32Array(ust1Bytes.length / 4);
  new Uint8Array(ust1Words.buffer).set(ust1Bytes);
  const ust1Ptr = rawStageWords(raw, ust1Words);
  assert.equal(raw.air_anim_set_side_tables(handle, ust1Ptr, ust1Words.length), ANIM_KERNEL_STATUS.OK, 'set_side_tables status 0');

  const keyframesWords = encodeKey1Keyframes({
    keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }],
  });
  const keyframesPtr = rawStageWords(raw, keyframesWords);
  assert.equal(raw.air_anim_set_keyframes(handle, keyframesPtr, keyframesWords.length), ANIM_KERNEL_STATUS.OK, 'set_keyframes status 0');

  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const nodeRow = new Uint32Array([0xffffffff, 0, 0, 1, 0, 0, 0, 0]);

  function sampleRawAt(timeMs, flags) {
    const styleBytes = row.length * 4;
    const nodeBytes = nodeRow.length * 4;
    const base = raw.air_anim_input_ensure(styleBytes + nodeBytes);
    assert.notEqual(base, 0, 'input staging pointer non-zero');
    // Refresh views after input_ensure (memory may have grown).
    new Uint8Array(raw.memory.buffer, base, styleBytes).set(new Uint8Array(row.buffer, row.byteOffset, styleBytes));
    new Uint8Array(raw.memory.buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodeRow.buffer, nodeRow.byteOffset, nodeBytes));
    const status = raw.air_anim_sample(handle, timeMs, base, row.length, base + styleBytes, nodeRow.length, flags);
    const count = raw.air_anim_styles_count(handle);
    const stylesPtr = raw.air_anim_styles_ptr(handle);
    const outputWords = rawReadU32(raw, stylesPtr, count * STYLE_ROW_WORDS);
    return { status, count, stylesPtr, outputWords };
  }

  const at500 = sampleRawAt(500, 1);
  assert.equal(at500.status, ANIM_KERNEL_STATUS.OK, 'direct sample at 500ms status 0');
  assert.equal(at500.count, 1, 'one output style row');
  assert.notEqual(at500.stylesPtr, 0, 'styles pointer non-zero');
  assert.equal(at500.outputWords.length, STYLE_ROW_WORDS, '128 output words');
  assert.equal(at500.outputWords[WORD_OPACITY_KIND] >>> 0, 1, 'opacity kind word 1');
  assert.equal(at500.outputWords[WORD_OPACITY_VALUE] >>> 0, 0x3f000000, 'opacity f32 bits 0x3f000000 (= 0.5)');
  assertClose(f32OfWord(at500.outputWords[WORD_OPACITY_VALUE]), 0.5, 'direct 500ms opacity');
  assert.equal(raw.air_anim_last_status(handle), 0, 'last_status 0 after successful sample');

  const at250 = sampleRawAt(250, 1);
  assert.equal(at250.status, 0);
  assert.equal(at250.outputWords[WORD_OPACITY_VALUE] >>> 0, 0x3e800000, 'opacity f32 bits 0x3e800000 (= 0.25)');
  assertClose(f32OfWord(at250.outputWords[WORD_OPACITY_VALUE]), 0.25, 'direct 250ms opacity');

  // flags 0 disables animations: output row is the untouched static row.
  const animationsOff = sampleRawAt(500, 0);
  assert.equal(animationsOff.status, 0, 'flags 0 sample status 0');
  assert.equal(animationsOff.outputWords[WORD_OPACITY_VALUE] >>> 0, f32Bits(1), 'flags 0 keeps static opacity 1');
  for (let i = 0; i < STYLE_ROW_WORDS; i += 1) {
    assert.equal(animationsOff.outputWords[i], row[i], `flags 0 row word ${i} unchanged`);
  }

  // Non-zero status codes for invalid sample arguments.
  const styleBytes = row.length * 4;
  const nodeBytes = nodeRow.length * 4;
  const base = raw.air_anim_input_ensure(styleBytes + nodeBytes);
  new Uint8Array(raw.memory.buffer, base, styleBytes).set(new Uint8Array(row.buffer));
  new Uint8Array(raw.memory.buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodeRow.buffer));
  assert.equal(raw.air_anim_sample(handle, 500, base, row.length, base + styleBytes, nodeRow.length, 0x100), ANIM_KERNEL_STATUS.INVALID_ARGUMENT, 'reserved flag bits status 2');
  assert.equal(raw.air_anim_last_status(handle), 2, 'last_status 2 after reserved flags');
  assert.equal(raw.air_anim_sample(handle, 500, base, 7, base + styleBytes, nodeRow.length, 1), ANIM_KERNEL_STATUS.INVALID_ARGUMENT, 'bad style word count status 2');
  assert.equal(raw.air_anim_sample(handle, 500, base, row.length, base + styleBytes, 3, 1), ANIM_KERNEL_STATUS.INVALID_ARGUMENT, 'bad node word count status 2');
  assert.equal(raw.air_anim_sample(handle, 500, 0, row.length, base + styleBytes, nodeRow.length, 1), ANIM_KERNEL_STATUS.INVALID_ARGUMENT, 'null styles pointer status 2');
  assert.equal(raw.air_anim_sample(handle, 500, base, row.length, base + styleBytes, nodeRow.length, 1), ANIM_KERNEL_STATUS.OK, 'session still usable after invalid calls');

  // Bad tree rows fail with status 7 (INVALID_TREE).
  const badTreeRow = new Uint32Array([0xffffffff, 0, 0, 1, 7, 0, 0, 0]);
  const badTreeBase = raw.air_anim_input_ensure(styleBytes + nodeBytes);
  new Uint8Array(raw.memory.buffer, badTreeBase, styleBytes).set(new Uint8Array(row.buffer));
  new Uint8Array(raw.memory.buffer, badTreeBase + styleBytes, nodeBytes).set(new Uint8Array(badTreeRow.buffer));
  assert.equal(raw.air_anim_sample(handle, 500, badTreeBase, row.length, badTreeBase + styleBytes, badTreeRow.length, 1), ANIM_KERNEL_STATUS.INVALID_TREE, 'styleRow out of range status 7');
  assert.equal(raw.air_anim_last_status(handle), 7, 'last_status 7 after invalid tree');

  // Bad side tables (status 4) and bad keyframes (status 5) on a fresh session.
  const badSession = raw.air_anim_session_new();
  const garbage = Uint32Array.from([1, 2, 3, 4]);
  const garbagePtr = rawStageWords(raw, garbage);
  assert.equal(raw.air_anim_set_side_tables(badSession, garbagePtr, garbage.length), ANIM_KERNEL_STATUS.INVALID_SIDE_TABLES, 'garbage UST1 status 4');
  assert.equal(raw.air_anim_last_status(badSession), 4, 'last_status 4 after garbage UST1');
  const badKfPtr = rawStageWords(raw, garbage);
  assert.equal(raw.air_anim_set_keyframes(badSession, badKfPtr, garbage.length), ANIM_KERNEL_STATUS.INVALID_KEYFRAMES, 'garbage KEY1 status 5');
  assert.equal(raw.air_anim_last_status(badSession), 5, 'last_status 5 after garbage KEY1');
  assert.equal(raw.air_anim_session_free(badSession), 0, 'free bad session status 0');

  // Invalid handle status 1 and double-free status 1.
  assert.equal(raw.air_anim_sample(999999, 500, 0, 0, 0, 0, 1), ANIM_KERNEL_STATUS.INVALID_HANDLE, 'unknown handle status 1');
  assert.equal(raw.air_anim_last_status(999999), 1, 'last_status 1 for unknown handle');
  assert.equal(raw.air_anim_session_free(handle), ANIM_KERNEL_STATUS.OK, 'free live session status 0');
  assert.equal(raw.air_anim_session_free(handle), ANIM_KERNEL_STATUS.INVALID_HANDLE, 'double free status 1');
  assert.equal(raw.air_anim_sample(handle, 500, 0, 0, 0, 0, 1), ANIM_KERNEL_STATUS.INVALID_HANDLE, 'sample after free status 1');
});

test('KT19 T1.14 memory growth: air_anim_input_ensure detaches old views and fresh views read back staged bytes', () => {
  const raw = newCoreExports();
  const before = raw.memory.buffer.byteLength;
  const staleView = new Uint8Array(raw.memory.buffer);
  const growBytes = 2 * 1024 * 1024;
  const ptr = raw.air_anim_input_ensure(growBytes);
  assert.notEqual(ptr, 0, 'input_ensure returns a staging pointer for 2 MiB');
  const after = raw.memory.buffer.byteLength;
  assert.ok(after > before, `memory grew from ${before} to ${after} bytes`);
  assert.equal(staleView.byteLength, 0, 'pre-growth view is detached after memory growth');
  const marker = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]);
  // Always refresh the view after a call that may grow memory.
  new Uint8Array(raw.memory.buffer, ptr, marker.length).set(marker);
  const freshView = new Uint8Array(raw.memory.buffer, ptr, marker.length);
  assert.deepEqual(Array.from(freshView), Array.from(marker), 'fresh post-growth view reads staged bytes');
});

test('KT19 T1.15 cross-check: adapter sample and bound value-core sampleAnimatedStyle agree with the same literals', () => {
  const valueCoreAdapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });
  const frames = new Map([['k', [
    { offset: 0, declarations: { opacity: '0', transform: 'translate(0px, 0px)' } },
    { offset: 1, declarations: { opacity: '1', transform: 'translate(100px, 40px)' } },
  ]]]);
  for (const [timeMs, expectedOpacity, expectedTransform] of [
    [250, 0.25, [1, 0, 0, 1, 25, 10]],
    [500, 0.5, [1, 0, 0, 1, 50, 20]],
  ]) {
    const kernel = sampleViaAdapter({
      keyframes: [{ name: 'k', frames: frames.get('k') }],
      rowOpts: { fontSize: 20 },
      timeMs,
    });
    assertClose(kernel.decoded[0].opacity, expectedOpacity, `kernel opacity at ${timeMs}ms`);
    assertMatrixClose(kernel.decoded[0].transform, expectedTransform, `kernel transform at ${timeMs}ms`);

    const jsPath = withValueCoreProvider(valueCoreAdapter, () => sampleAnimatedStyle({
      style: { animation: 'k 1s linear', fontSize: 20 },
      keyframesOf: frames,
      timeMs,
      viewport: { width: 800, height: 600 },
      rootFontSize: 10,
    }));
    assertClose(jsPath.opacity, expectedOpacity, `sampleAnimatedStyle opacity at ${timeMs}ms`);
    assertMatrixClose(jsPath.transform, expectedTransform, `sampleAnimatedStyle transform at ${timeMs}ms`);
  }
  assert.equal(getValueCoreAdapterProvider(), INITIAL_VALUE_CORE_PROVIDER, 'value core provider restored after cross-check');
});

test('KT19 T1.16 determinism: two fresh wasm instances and repeated adapter samples are byte-identical', () => {
  const ust1Bytes = buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]);
  const ust1Words = new Uint32Array(ust1Bytes.length / 4);
  new Uint8Array(ust1Words.buffer).set(ust1Bytes);
  const keyframesWords = encodeKey1Keyframes({
    keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }],
  });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const nodeRow = new Uint32Array([0xffffffff, 0, 0, 1, 0, 0, 0, 0]);

  function runRaw(exportsObj, timeMs) {
    const handle = exportsObj.air_anim_session_new();
    const ust1Ptr = rawStageWords(exportsObj, ust1Words);
    assert.equal(exportsObj.air_anim_set_side_tables(handle, ust1Ptr, ust1Words.length), 0);
    const kfPtr = rawStageWords(exportsObj, keyframesWords);
    assert.equal(exportsObj.air_anim_set_keyframes(handle, kfPtr, keyframesWords.length), 0);
    const styleBytes = row.length * 4;
    const nodeBytes = nodeRow.length * 4;
    const base = exportsObj.air_anim_input_ensure(styleBytes + nodeBytes);
    new Uint8Array(exportsObj.memory.buffer, base, styleBytes).set(new Uint8Array(row.buffer));
    new Uint8Array(exportsObj.memory.buffer, base + styleBytes, nodeBytes).set(new Uint8Array(nodeRow.buffer));
    const status = exportsObj.air_anim_sample(handle, timeMs, base, row.length, base + styleBytes, nodeRow.length, 1);
    const count = exportsObj.air_anim_styles_count(handle);
    const output = rawReadU32(exportsObj, exportsObj.air_anim_styles_ptr(handle), count * STYLE_ROW_WORDS);
    assert.equal(exportsObj.air_anim_session_free(handle), 0);
    return { status, output };
  }

  const instanceA = newCoreExports();
  const instanceB = newCoreExports();
  const a = runRaw(instanceA, 500);
  const b = runRaw(instanceB, 500);
  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  assert.deepEqual(Array.from(a.output), Array.from(b.output), 'two wasm instances produce identical rows');

  const adapterA = createAnimKernelAdapter({ exports: instanceA, memory: instanceA.memory });
  const adapterB = createAnimKernelAdapter({ exports: instanceB, memory: instanceB.memory });
  const first = sampleViaAdapter({ timeMs: 500, adapter: adapterA });
  const second = sampleViaAdapter({ timeMs: 500, adapter: adapterB });
  assert.deepEqual(Array.from(first.res.rows[0]), Array.from(second.res.rows[0]), 'adapter samples deterministic across instances');
  assert.equal(probeAnimV2Support({ exports: instanceA, memory: instanceA.memory }).supported, true, 'anim-v2 probe supported');
});

// ---------------------------------------------------------------------------
// T2: negative / fail-closed & hygiene
// ---------------------------------------------------------------------------

test('KT19 T2.1 invalid packer/encoder inputs throw typed AnimKernelAdapterError', () => {
  assertTypedAdapterError(
    () => encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: [{ offset: 1.5, declarations: { opacity: '1' } }] }] }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    'keyframe offset > 1',
  );
  assertTypedAdapterError(
    () => encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: [{ offset: -0.1, declarations: { opacity: '1' } }] }] }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    'keyframe offset < 0',
  );
  assertTypedAdapterError(
    () => encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: [{ offset: Number.NaN, declarations: { opacity: '1' } }] }] }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    'keyframe offset NaN',
  );
  assertTypedAdapterError(
    () => encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: [] }] }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    'keyframe block without frames',
  );
  assertTypedAdapterError(
    () => encodeKey1Keyframes({ keyframes: 'nope' }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    'keyframes shape invalid',
  );
  assertTypedAdapterError(
    () => packStyleRows([new Uint32Array(STYLE_ROW_WORDS), new Uint32Array(5)]),
    ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
    'style row wrong length',
  );
  assertTypedAdapterError(
    () => packNodeRows(new Uint32Array(7)),
    ANIM_KERNEL_ERROR.INVALID_TREE,
    'node row table not a multiple of 8',
  );
  assertTypedAdapterError(
    () => packNodeRows([{ nodeId: 1, styleRow: 0, pseudo: '::first-line' }]),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'unsupported pseudo selector',
  );
  assertTypedAdapterError(
    () => packUst1SideTables(42),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'side tables input wrong type',
  );
  assertTypedAdapterError(
    () => createAnimKernelAdapter(null),
    ANIM_KERNEL_ERROR.INVALID_SOURCE,
    'createAnimKernelAdapter(null)',
  );
});

test('KT19 T2.2 adapter sampleOnce fails closed on malformed sample inputs with typed codes/statuses', () => {
  const ust1 = buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]);
  const keyframes = encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  const goodNodes = [{ nodeId: 1, styleRow: 0 }];

  assertTypedAdapterError(
    () => realAdapter.sampleOnce(null),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'sampleOnce null input',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: Number.NaN }),
    ANIM_KERNEL_ERROR.INVALID_TIME,
    'sampleOnce NaN timeMs',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: Number.POSITIVE_INFINITY }),
    ANIM_KERNEL_ERROR.INVALID_TIME,
    'sampleOnce Infinity timeMs',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: 500, flags: 0x10 }),
    ANIM_KERNEL_ERROR.INVALID_FLAGS,
    'sampleOnce reserved flags',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: 500, metadata: 'yes' }),
    ANIM_KERNEL_ERROR.INVALID_INPUT,
    'sampleOnce non-boolean metadata',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: 500, context: 5 }),
    ANIM_KERNEL_ERROR.INVALID_CONTEXT,
    'sampleOnce non-object context',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ keyframes, styleRows: [row], nodeRows: goodNodes, timeMs: 500 }),
    ANIM_KERNEL_ERROR.SIDE_TABLES_NOT_SET,
    'sampleOnce without side tables',
    ANIM_KERNEL_STATUS.SIDE_TABLES_NOT_SET,
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1: new Uint32Array(0), timeMs: 500, styleRows: [row], nodeRows: goodNodes }),
    ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
    'sampleOnce empty side tables stream',
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1: Uint32Array.from([1, 2, 3, 4]), timeMs: 500, styleRows: [row], nodeRows: goodNodes }),
    ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES,
    'sampleOnce garbage UST1 stream',
    ANIM_KERNEL_STATUS.INVALID_SIDE_TABLES,
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 9 }], timeMs: 500 }),
    ANIM_KERNEL_ERROR.INVALID_TREE,
    'sampleOnce style row ref out of range',
    ANIM_KERNEL_STATUS.INVALID_TREE,
  );
  assertTypedAdapterError(
    () => realAdapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0, childStart: 5, childCount: 1 }], timeMs: 500 }),
    ANIM_KERNEL_ERROR.INVALID_TREE,
    'sampleOnce child range out of bounds',
    ANIM_KERNEL_STATUS.INVALID_TREE,
  );
});

test('KT19 T2.3 fault-injected export wrappers: wasm exports are non-writable, wrapped faults fail closed', () => {
  // WebAssembly exports cannot be patched in place.
  assert.throws(() => {
    realExports.air_anim_sample = () => 0;
  }, TypeError, 'assigning to a wasm export throws TypeError');
  assert.equal(typeof realExports.air_anim_sample, 'function', 'wasm export unchanged after failed assignment');

  const sampleCore = newCoreExports();
  const sampleFaultWrapper = wrapExports(sampleCore, {
    air_anim_sample: (...args) => {
      const flags = args[6];
      if (flags === 8) return sampleCore.air_anim_sample(...args);
      return ANIM_KERNEL_STATUS.INVALID_STYLE_ROWS;
    },
  });
  const sampleFaultAdapter = createAnimKernelAdapter({ exports: sampleFaultWrapper, memory: sampleFaultWrapper.memory });
  const caughtStatus = assertTypedAdapterError(
    () => sampleFaultAdapter.sampleOnce({
      ust1: buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]),
      keyframes: encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] }),
      styleRows: [makeStyleRow({ opacity: 1, animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 500,
    }),
    ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS,
    'injected sample status 6',
    ANIM_KERNEL_STATUS.INVALID_STYLE_ROWS,
  );
  assert.equal(caughtStatus.operation, 'sample', 'status error carries operation');

  const throwCore = newCoreExports();
  const throwWrapper = wrapExports(throwCore, {
    air_anim_sample: (...args) => {
      if (args[6] === 8) return throwCore.air_anim_sample(...args);
      throw new Error('injected sample trap');
    },
  });
  const throwAdapter = createAnimKernelAdapter({ exports: throwWrapper, memory: throwWrapper.memory });
  assertTypedAdapterError(
    () => throwAdapter.sampleOnce({
      ust1: buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]),
      keyframes: encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] }),
      styleRows: [makeStyleRow({ opacity: 1, animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 500,
    }),
    ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
    'injected sample throw',
  );

  const countCore = newCoreExports();
  const countWrapper = wrapExports(countCore, { air_anim_styles_count: () => 2 });
  const countAdapter = createAnimKernelAdapter({ exports: countWrapper, memory: countWrapper.memory });
  assertTypedAdapterError(
    () => countAdapter.sampleOnce({
      ust1: buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]),
      keyframes: encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] }),
      styleRows: [makeStyleRow({ opacity: 1, animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 500,
    }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'injected styles_count mismatch',
  );

  const zeroCountCore = newCoreExports();
  const zeroCountWrapper = wrapExports(zeroCountCore, { air_anim_styles_count: () => 0 });
  const zeroCountAdapter = createAnimKernelAdapter({ exports: zeroCountWrapper, memory: zeroCountWrapper.memory });
  assertTypedAdapterError(
    () => zeroCountAdapter.sampleOnce({
      ust1: buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]),
      keyframes: encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] }),
      styleRows: [makeStyleRow({ opacity: 1, animationsRef: 1 })],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs: 500,
    }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'injected styles_count 0 for one node row',
  );

  const allocCore = newCoreExports();
  const allocWrapper = wrapExports(allocCore, { air_anim_session_new: () => 0 });
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: allocWrapper, memory: allocWrapper.memory }),
    ANIM_KERNEL_ERROR.SESSION_ALLOC_FAILED,
    'injected session allocation failure',
  );

  const missingCore = newCoreExports();
  const missingWrapper = wrapExports(missingCore);
  delete missingWrapper.air_anim_sample;
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: missingWrapper, memory: missingWrapper.memory }),
    ANIM_KERNEL_ERROR.MISSING_EXPORTS,
    'wrapper missing air_anim_sample',
  );

  const nonIntegerCore = newCoreExports();
  const nonIntegerWrapper = wrapExports(nonIntegerCore, { air_anim_sample: () => 1.5 });
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: nonIntegerWrapper, memory: nonIntegerWrapper.memory }),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    'injected non-integer export return',
  );

  // ABI / capability / memory validation stays fail-closed on wrapped cores.
  const abiCore = newCoreExports();
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports(abiCore, { air_core_abi_version: () => 4 }), memory: abiCore.memory }),
    ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    'core ABI 4 wrapper rejected',
  );
  const capCore = newCoreExports();
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports(capCore, { air_core_capabilities: () => 0x2 }), memory: capCore.memory }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'core without CAP_ANIM rejected',
  );
  const invalidCapCore = newCoreExports();
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports(invalidCapCore, { air_core_capabilities: () => 0xffffffff }), memory: invalidCapCore.memory }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'core with out-of-mask capabilities rejected',
  );
  const animAbiCore = newCoreExports();
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: wrapExports(animAbiCore, { air_anim_abi_version: () => 2 }), memory: animAbiCore.memory }),
    ANIM_KERNEL_ERROR.ABI_VERSION_MISMATCH,
    'anim namespace ABI 2 wrapper rejected',
  );
  const memoryCore = newCoreExports();
  const otherCore = newCoreExports();
  assertTypedAdapterError(
    () => createAnimKernelAdapter({ exports: memoryCore, memory: otherCore.memory }),
    ANIM_KERNEL_ERROR.MEMORY_MISMATCH,
    'exports.memory vs core.memory mismatch rejected',
  );
});

test('KT19 T2.4 anim-v1 fake core wrapper fails closed on anim-v2 flags/context/metadata', () => {
  const baseCore = newCoreExports();
  const animV1Wrapper = wrapExports(baseCore, {
    air_anim_sample: (...args) => {
      const flags = args[6];
      if ((flags & 0xc) !== 0) return ANIM_KERNEL_STATUS.INVALID_ARGUMENT;
      return baseCore.air_anim_sample(...args);
    },
  });
  const adapter = createAnimKernelAdapter({ exports: animV1Wrapper, memory: animV1Wrapper.memory });
  assert.equal(adapter.animV2Supported, false, 'probe reports anim-v2 unsupported');
  assert.equal(adapter.animV2ProbeStatus, ANIM_KERNEL_STATUS.INVALID_ARGUMENT, 'probe status 2');
  const ust1 = buildUst1Bytes([{ name: 'k', duration: 1, timing: 'linear' }]);
  const keyframes = encodeKey1Keyframes({ keyframes: [{ name: 'k', frames: linearFrames('opacity', '0', '1') }] });
  const row = makeStyleRow({ opacity: 1, animationsRef: 1 });
  assertTypedAdapterError(
    () => adapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 500, flags: 0x8 }),
    ANIM_KERNEL_ERROR.INVALID_FLAGS,
    'anim-v1 core rejects metadata flag bit',
  );
  assertTypedAdapterError(
    () => adapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 500, metadata: true }),
    ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
    'anim-v1 core rejects metadata option',
  );
  assertTypedAdapterError(
    () => adapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 500, context: {} }),
    ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
    'anim-v1 core rejects context option',
  );
  // Base flags still work on the anim-v1 core (no silent failure).
  const ok = adapter.sampleOnce({ ust1, keyframes, styleRows: [row], nodeRows: [{ nodeId: 1, styleRow: 0 }], timeMs: 500 });
  assertClose(decodeSampleRowFields(ok.rows[0], ok.sideTables).opacity, 0.5, 'anim-v1 core still samples opacity at 500ms');
});

test('KT19 T2.5 unbound and fault-injected value core providers fail closed on the sampleAnimatedStyle path', () => {
  const frames = new Map([['k', linearFrames('transform', 'translateX(0px)', 'translateX(100px)')]]);
  const call = () => sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize: 20 },
    keyframesOf: frames,
    timeMs: 500,
    viewport: { width: 800, height: 600 },
    rootFontSize: 10,
  });

  // Unbound provider: shorthand resolution requires the value core adapter and
  // fails closed before any property parsing (no JS oracle fallback).
  withValueCoreProvider(null, () => {
    assertTypedValueError(call, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'unbound value core provider');
  });
  assert.equal(getValueCoreAdapterProvider(), INITIAL_VALUE_CORE_PROVIDER, 'provider restored after unbound check');

  // Fault-injected value core wrapper: parse_transform returns status 11
  // (OUT_OF_BOUNDS) + error_code 11 -> typed OOB error out of the entry. The
  // error-code slot override is gated on the parse_transform fault so the
  // preceding animation-shorthand parse still passes the adapter's
  // status/error-slot cross-check against the real kernel.
  const faultCore = newCoreExports();
  let transformFaulted = false;
  const faultWrapper = wrapExports(faultCore, {
    air_style_value_parse_transform: () => {
      transformFaulted = true;
      return 11;
    },
    air_style_value_error_code: () => (transformFaulted ? 11 : faultCore.air_style_value_error_code()),
  });
  const faultAdapter = createValueCoreAdapter({ exports: faultWrapper, memory: faultWrapper.memory });
  withValueCoreProvider(faultAdapter, () => {
    const caught = assertTypedValueError(call, VALUE_CORE_ADAPTER_ERROR.OOB, 'fault-injected parse_transform status 11', 11);
    assert.equal(caught.details.operation, 'parseTransform', 'fault error carries operation');
    assert.equal(transformFaulted, true, 'fault-injected parse_transform export was reached');
  });
  assert.equal(getValueCoreAdapterProvider(), INITIAL_VALUE_CORE_PROVIDER, 'provider restored after fault check');

  // Real bound adapter recovers and yields the literal transform.
  const realValueAdapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });
  const recovered = withValueCoreProvider(realValueAdapter, call);
  assertMatrixClose(recovered.transform, [1, 0, 0, 1, 50, 0], 'recovered value core transform at 500ms');
});

test('KT19 T2.6 hygiene: test source is LF, kernel-only imports, no JS oracle references', () => {
  const source = readFileSync(fileURLToPath(THIS_FILE_URL), 'utf8');
  assert.equal(source.includes('\r'), false, 'test file uses LF line endings (0 CR)');
  // Build the forbidden oracle module names without embedding them literally,
  // so this scan cannot match its own assertions.
  const forbiddenTokens = ['values' + '.mjs', 'resolver' + '.mjs', 'Style' + 'Resolver'];
  for (const token of forbiddenTokens) {
    assert.equal(source.includes(token), false, `test must not import or reference ${token}`);
  }
  assert.equal(source.includes('air_style_' + 'extras_'), false, 'test must not call unmerged M591 exports');

  const imports = [...source.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((match) => match[1]);
  assert.ok(imports.length >= 5, 'test imports its kernel/adapter dependencies');
  for (const spec of imports) {
    const allowed = spec.startsWith('node:')
      || spec.startsWith('../../src/air-runtime/')
      || spec.startsWith('../../src/air-contracts/')
      || spec.startsWith('../../src/air-style/');
    assert.ok(allowed, `test import ${spec} must stay within node:/src kernel modules`);
  }

  // Production adapter stays free of the JS oracle modules.
  const adapterSource = readFileSync(fileURLToPath(ADAPTER_URL), 'utf8');
  for (const token of forbiddenTokens) {
    assert.equal(adapterSource.includes(token), false, `anim-kernel-adapter must not reference ${token}`);
  }
  assert.equal(adapterSource.includes('\r'), false, 'anim-kernel-adapter uses LF endings');

  // Every module this test exercises is pure Node/ESM and loads synchronously.
  assert.equal(typeof createAnimKernelAdapter, 'function');
  assert.equal(typeof encodeKey1Keyframes, 'function');
  assert.equal(typeof packStyleRows, 'function');
  assert.equal(typeof packNodeRows, 'function');
  assert.equal(typeof packUst1SideTables, 'function');
  assert.equal(typeof decodeSampleRowFields, 'function');
  assert.equal(typeof decodeRowOverrides, 'function');
  assert.equal(typeof decodeOutputSideTables, 'function');
});
