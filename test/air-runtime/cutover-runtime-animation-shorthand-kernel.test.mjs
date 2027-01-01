// M567: runtime.mjs animation pause/origin record resolution
// (resolveRecordsForAnimState inside createAirRuntime) parses `style.animation`
// exclusively through the bound value core adapter
// (`resolveValueCoreAdapter().parseAnimationShorthand`). There is no JS value
// parser oracle fallback:
//   - bound: kernel shorthand parse produces the animation records (verified by
//     matching the UST1 records and ANC1 per-record elapsed values staged into
//     `air_anim_sample` against `adapter.parseAnimationShorthand`); invalid CSS
//     returning adapter `null` keeps returning an empty animation list;
//   - unbound: typed `ValueCoreAdapterError` (MISSING_EXPORTS) throws out of the
//     exported `runtime.renderFrame` / `runtime.scheduler.tick` entries;
//   - kernel fault (status 11 OUT_OF_BOUNDS + `air_style_value_error_code` 11):
//     typed `ValueCoreAdapterError` (OOB, status 11) is never swallowed by
//     host-animation-sampler pause callbacks or the renderFrame frame guard.
//
// Self-contained pure Node on the committed `crates/audit-core/dist/audit_core.wasm`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_FUNCTION_EXPORTS,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import { decodeOutputSideTables } from '../../src/air-runtime/anim-kernel-adapter.mjs';

// `air_style_value_error_code` is in VALUE_CORE_FUNCTION_EXPORTS; the shorthand
// parser is a values-parse-ext export resolved per call by name in
// value-core-adapter.mjs (`runExtParse('air_style_value_parse_animation_shorthand', ...)`).
const SHORTHAND_EXPORT = 'air_style_value_parse_animation_shorthand';
const ERROR_CODE_EXPORT = 'air_style_value_error_code';

assert.ok(VALUE_CORE_FUNCTION_EXPORTS.includes(ERROR_CODE_EXPORT), `${ERROR_CODE_EXPORT} in VALUE_CORE_FUNCTION_EXPORTS`);
assert.equal(VALUE_CORE_FUNCTION_EXPORTS.includes(SHORTHAND_EXPORT), false, 'shorthand is a values-parse-ext export');

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const RUNTIME_SOURCE_URL = new URL('../../src/air-runtime/runtime.mjs', import.meta.url);
const wasmBytes = readFileSync(WASM_URL);
const wasmModule = new WebAssembly.Module(wasmBytes);

assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'dist wasm has zero imports');

const referenceInstance = new WebAssembly.Instance(wasmModule, {});
assert.equal(
  typeof referenceInstance.exports[SHORTHAND_EXPORT],
  'function',
  `dist exports ${SHORTHAND_EXPORT}`,
);
const referenceAdapter = createValueCoreAdapter({
  exports: referenceInstance.exports,
  memory: referenceInstance.exports.memory,
});

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const FRAME_TIME_MS = 500;
const ANIMATIONS_REF_WORD = 116;
const ANC1_MAGIC = 0x31434e41;
const UST1_PLAY_STATE_RUNNING = 1;
const UST1_PLAY_STATE_PAUSED = 2;

const KEYFRAMES = Object.freeze({
  spin: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
  ]),
});

function wrapExports(instance, overrides = {}) {
  const out = { memory: instance.exports.memory };
  for (const key of Object.keys(instance.exports)) {
    if (key === 'memory') continue;
    const value = instance.exports[key];
    out[key] = typeof value === 'function' ? (...args) => value(...args) : value;
  }
  for (const [key, value] of Object.entries(overrides)) out[key] = value;
  return out;
}

function createSpyValueAdapter({ faultStatus = null } = {}) {
  const instance = new WebAssembly.Instance(wasmModule, {});
  const real = instance.exports;
  const calls = [];
  let lastErrorCode = 0;
  const overrides = {
    [ERROR_CODE_EXPORT]: () => lastErrorCode,
    [SHORTHAND_EXPORT]: (ptr, len, ...rest) => {
      calls.push(new TextDecoder().decode(new Uint8Array(real.memory.buffer, ptr, len)));
      if (faultStatus !== null) {
        lastErrorCode = faultStatus;
        return faultStatus;
      }
      const status = real[SHORTHAND_EXPORT](ptr, len, ...rest);
      lastErrorCode = status >>> 0;
      return status;
    },
  };
  for (const key of Object.keys(real)) {
    if (typeof real[key] === 'function' && key.startsWith('air_style_value_parse_') && key !== SHORTHAND_EXPORT) {
      overrides[key] = (...args) => {
        const status = real[key](...args);
        lastErrorCode = status >>> 0;
        return status;
      };
    }
  }
  const exportsObj = wrapExports(instance, overrides);
  return { adapter: createValueCoreAdapter({ exports: exportsObj, memory: exportsObj.memory }), calls };
}

// Minimal kernel-mode runtime harness. `styleResolver` intentionally has no
// `getAnimationStyle` hook and `keyframesOf` is supplied, so `trackAnimations` is
// true and `advancePauseStateFor` resolves animation records from
// `style.animation` shorthand (structured records = null).
function createRuntimeHarness(animation, extraStyle = {}) {
  const coreInstance = new WebAssembly.Instance(wasmModule, {});
  const realCore = coreInstance.exports;
  const memory = realCore.memory;
  const captures = { animSamples: [] };
  let latestUst1Words = null;

  const coreExports = wrapExports(coreInstance, {
    air_anim_set_side_tables: (handle, ptr, wordCount) => {
      latestUst1Words = ptr && wordCount > 0
        ? new Uint32Array(memory.buffer, ptr, wordCount).slice()
        : null;
      return realCore.air_anim_set_side_tables(handle, ptr, wordCount);
    },
    air_anim_sample: (handle, timeMs, stylesPtr, stylesWords, nodesPtr, nodesWords, flags) => {
      if (stylesPtr && nodesPtr && (flags & 4) !== 0) {
        const view = new DataView(memory.buffer);
        const magic = view.getUint32(nodesPtr, true);
        assert.equal(magic, ANC1_MAGIC, 'ANC1 context table magic');
        const headerWords = view.getUint32(nodesPtr + 8, true);
        const nodeCount = view.getUint32(nodesPtr + 12, true);
        const pauseCount = view.getUint32(nodesPtr + 20, true);
        const nodeRowCount = nodesWords - (headerWords + nodeCount * 8 + pauseCount * 8);
        assert.equal(nodeRowCount, 0, 'ANC1 node table holds only context + node rows + pause entries');
        const pauseByteBase = nodesPtr + (headerWords + nodeCount * 8) * 4;
        const pauses = [];
        for (let p = 0; p < pauseCount; p += 1) {
          const base = pauseByteBase + p * 32;
          pauses.push({
            nodeRow: view.getUint32(base, true),
            recordIndex: view.getUint32(base + 4, true),
            elapsedMs: view.getFloat64(base + 8, true),
          });
        }
        const ust1 = latestUst1Words ? decodeOutputSideTables(latestUst1Words) : null;
        const animationRows = [];
        for (let i = 0; i < stylesWords / 128; i += 1) {
          const ref = view.getUint32(stylesPtr + (i * 128 + ANIMATIONS_REF_WORD) * 4, true);
          const row = ust1 && ref > 0 ? ust1.tables.animations[ref - 1] : null;
          animationRows.push(row ? row.entries.map((entry) => ({ ...entry })) : null);
        }
        captures.animSamples.push({ timeMs, pauses, animationRows });
      }
      return realCore.air_anim_sample(handle, timeMs, stylesPtr, stylesWords, nodesPtr, nodesWords, flags);
    },
  });

  const style = { display: 'block', opacity: 1, backgroundColor: 'rgba(0, 0, 255, 1)', animation, ...extraStyle };
  const root = {
    nodeType: 1,
    nodeId: 1,
    tagName: 'DIV',
    className: 'root',
    parentNode: null,
    childNodes: [],
    textContent: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  const row = encodeStyleRecordV2({ display: 'block', width: 200, height: 100 });
  const tables = createSideTables();
  const styleResolver = {
    resolveTree() {
      return {
        styles: new Map([[root, style]]),
        sideTables: tables,
        stylesV2: new Map([[root, row]]),
        sideTablesV2: tables,
      };
    },
    styleOf(node) {
      return node === root ? style : null;
    },
    getStyleRecordV2(node) {
      return node === root ? row : null;
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
  };

  const runtime = createAirRuntime({
    styleResolver,
    renderPlanCore: { exports: coreExports, memory },
    layoutEngine: {
      layoutTree: () => ({
        nodes: new Map([[root, { x: 0, y: 0, width: 200, height: 100 }]]),
        layoutOf: () => ({ x: 0, y: 0, width: 200, height: 100 }),
      }),
    },
    keyframesOf: KEYFRAMES,
    renderer: {
      drawPlan: (_plan, packed) => ({ drawCalls: 1, instanceCount: packed.instanceCount, textureUploads: 0 }),
    },
    viewport: { width: 200, height: 100, dpr: 1 },
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, root, captures };
}

function asRecordList(parsed) {
  if (parsed === null || parsed === undefined) return [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

function assertCloseNumber(actual, expected, label, eps = 1e-6) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

test('runtime.mjs source imports match the exact kernel allowlist', () => {
  const source = readFileSync(RUNTIME_SOURCE_URL, 'utf8');
  const allowedImports = new Set([
    '../air-assembly/clip-path.mjs',
    '../air-contracts/instance-layout.mjs',
    '../air-contracts/scene-validate.mjs',
    '../air-contracts/style-contract.mjs',
    '../air-contracts/style-record-v2.mjs',
    '../air-contracts/vnode-contract.mjs',
    '../air-style/value-core-adapter.mjs',
    './diagnostics.mjs',
    './host-animation-sampler.mjs',
    './render-plan-core.mjs',
    './render-plan-pack.mjs',
    './render-plan-pseudo.mjs',
    './render-plan-style.mjs',
    './render-plan-view.mjs',
    './scheduler.mjs',
    './style-record-v2-normalize.mjs',
  ]);
  const specifiers = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, 'runtime.mjs has imports');
  for (const spec of specifiers) {
    assert.equal(allowedImports.has(spec), true, `runtime.mjs import ${spec} is allowlisted`);
  }
  assert.deepEqual(specifiers.slice().sort(), [...allowedImports].sort(), 'runtime.mjs imports match the exact kernel allowlist');
  assert.equal(allowedImports.has('./evil-external-value-parser.mjs'), false, 'runtime.mjs allowlist rejects an unknown parser specifier');
});

test('bound value kernel parses animation shorthand reached from runtime.renderFrame with adapter-matching config', () => {
  const spy = createSpyValueAdapter();
  const shorthands = [
    'spin 2s ease-in-out 0.1s infinite alternate',
    'spin 2s ease-in-out 0.1s infinite alternate paused',
    'none',
    'spin 1.5s linear 0.25s 2 alternate forwards, spin 3s ease-out infinite paused',
    'spin 1s linear paused, spin 2s ease-in-out 0.2s running',
  ];

  for (const shorthand of shorthands) {
    const previous = getValueCoreAdapterProvider();
    setValueCoreAdapterProvider(spy.adapter);
    const harness = createRuntimeHarness(shorthand);
    try {
      spy.calls.length = 0;
      harness.captures.animSamples.length = 0;
      const frame = harness.runtime.renderFrame(FRAME_TIME_MS);
      assert.equal(frame.rendered, true, `frame must render for ${JSON.stringify(shorthand)}: ${frame.error || ''}`);
      assert.ok(spy.calls.length > 0, `kernel ${SHORTHAND_EXPORT} spy must be called for ${JSON.stringify(shorthand)}`);
      assert.ok(
        spy.calls.every((text) => text === shorthand),
        `kernel spy only receives the shorthand text: ${JSON.stringify(spy.calls)}`,
      );

      // Compare runtime animation config against adapter.parseAnimationShorthand output.
      const parsed = referenceAdapter.parseAnimationShorthand(shorthand);
      const expectedRecords = asRecordList(parsed);
      assert.ok(harness.captures.animSamples.length > 0, 'anim kernel sample ran with ANC1 context');
      for (const sample of harness.captures.animSamples) {
        const ust1Records = sample.animationRows.find((rows) => Array.isArray(rows) && rows.length > 0) || [];
        assert.equal(ust1Records.length, expectedRecords.length, `UST1 record count for ${shorthand}`);
        assert.equal(sample.pauses.length, expectedRecords.length, `ANC1 pause record count for ${shorthand}`);
        for (let i = 0; i < expectedRecords.length; i += 1) {
          const expected = expectedRecords[i];
          assert.equal(sample.pauses[i].recordIndex, i, `ANC1 recordIndex ${i} for ${shorthand}`);
          assertCloseNumber(
            sample.pauses[i].elapsedMs,
            expected.playState === 'paused' ? 0 : FRAME_TIME_MS,
            `record ${i} elapsedMs from parsed playState for ${shorthand}`,
          );
          assertCloseNumber(ust1Records[i].duration, expected.duration, `record ${i} duration for ${shorthand}`);
          assertCloseNumber(ust1Records[i].delay, expected.delay, `record ${i} delay for ${shorthand}`);
          assert.equal(
            ust1Records[i].playState,
            expected.playState === 'paused' ? UST1_PLAY_STATE_PAUSED : UST1_PLAY_STATE_RUNNING,
            `record ${i} playState for ${shorthand}`,
          );
        }
      }

      // Explicit style.animationPlayState override is applied on top of the
      // kernel-parsed records inside resolveRecordsForAnimState.
      const pausedHarness = createRuntimeHarness(shorthand, { animationPlayState: 'paused' });
      try {
        harness.captures.animSamples.length = 0;
        pausedHarness.captures.animSamples.length = 0;
        spy.calls.length = 0;
        const pausedFrame = pausedHarness.runtime.renderFrame(FRAME_TIME_MS);
        assert.equal(pausedFrame.rendered, true, `paused-override frame must render for ${shorthand}`);
        assert.ok(spy.calls.length > 0, 'kernel spy called for paused-override frame');
        const overrideExpected = expectedRecords.map((record) => ({ ...record, playState: 'paused' }));
        const sample = pausedHarness.captures.animSamples[0];
        assert.equal(sample.pauses.length, overrideExpected.length, `override pause count for ${shorthand}`);
        for (let i = 0; i < overrideExpected.length; i += 1) {
          assert.equal(sample.pauses[i].recordIndex, i);
          assertCloseNumber(sample.pauses[i].elapsedMs, 0, `override record ${i} frozen at 0 for ${shorthand}`);
        }
      } finally {
        pausedHarness.runtime.stop();
      }
    } finally {
      harness.runtime.stop();
      setValueCoreAdapterProvider(previous);
    }
  }
});

test('bound value kernel adapter null outcome on invalid CSS shorthand keeps empty animation records (no throw)', () => {
  const spy = createSpyValueAdapter();
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(spy.adapter);
  try {
    for (const shorthand of ['invalid!!!', 'a 1s, ', 'spin 1s ease ease']) {
      assert.equal(referenceAdapter.parseAnimationShorthand(shorthand), null, `kernel rejects ${shorthand} with null`);
      const harness = createRuntimeHarness(shorthand);
      try {
        spy.calls.length = 0;
        harness.captures.animSamples.length = 0;
        const frame = harness.runtime.renderFrame(FRAME_TIME_MS);
        assert.equal(frame.rendered, true, `invalid CSS shorthand renders without throwing: ${shorthand}`);
        assert.ok(spy.calls.includes(shorthand), 'kernel spy saw the invalid shorthand');
        for (const sample of harness.captures.animSamples) {
          assert.equal(sample.pauses.length, 0, `no pause entries for rejected shorthand ${shorthand}`);
        }
      } finally {
        harness.runtime.stop();
      }
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('(a) unbound value core provider fails closed with typed ValueCoreAdapterError out of runtime entry points', () => {
  const spy = createSpyValueAdapter();
  const unboundProviders = [null, () => null];

  for (const provider of unboundProviders) {
    for (const shorthand of ['spin 2s ease-in-out 0.1s infinite alternate', 'none']) {
      const previous = getValueCoreAdapterProvider();
      setValueCoreAdapterProvider(provider);
      const harness = createRuntimeHarness(shorthand);
      try {
        spy.calls.length = 0;
        assert.throws(
          () => harness.runtime.renderFrame(FRAME_TIME_MS),
          (error) => {
            assert.ok(error instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${error}`);
            assert.equal(error.name, 'ValueCoreAdapterError');
            assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
            assert.equal(error.details.reason, 'value-core-adapter-unbound');
            return true;
          },
        );
        assert.equal(spy.calls.length, 0, 'unbound runtime never calls the value kernel');

        assert.throws(
          () => {
            harness.runtime.handleDirty(harness.root);
            harness.runtime.scheduler.tick(FRAME_TIME_MS + 16);
          },
          ValueCoreAdapterError,
          'scheduler tick entry also propagates unbound ValueCoreAdapterError',
        );
      } finally {
        harness.runtime.stop();
        setValueCoreAdapterProvider(previous);
      }
    }
  }

  // A runtime that already rendered successfully while bound must not fall back
  // to JS or reuse stale animation output once its provider becomes unbound.
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(spy.adapter);
  const harness = createRuntimeHarness('spin 2s ease-in-out 0.1s infinite alternate');
  try {
    assert.equal(harness.runtime.renderFrame(FRAME_TIME_MS).rendered, true, 'initial bound frame renders');
    setValueCoreAdapterProvider(null);
    harness.runtime.markRenderOnlyDirty('m567-unbound-check');
    assert.throws(() => harness.runtime.renderFrame(FRAME_TIME_MS + 100), ValueCoreAdapterError);
  } finally {
    harness.runtime.stop();
    setValueCoreAdapterProvider(previous);
  }
});

test('(b) status 11 fault on air_style_value_parse_animation_shorthand throws ValueCoreAdapterError out of runtime entry', () => {
  const fault = createSpyValueAdapter({ faultStatus: 11 });
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(fault.adapter);
  try {
    const harness = createRuntimeHarness('spin 2s ease-in-out 0.1s infinite alternate');
    try {
      fault.calls.length = 0;
      assert.throws(
        () => harness.runtime.renderFrame(FRAME_TIME_MS),
        (error) => {
          assert.ok(error instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${error}`);
          assert.equal(error.name, 'ValueCoreAdapterError');
          assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
          assert.equal(error.status, 11);
          assert.equal(error.details.status, 11);
          return true;
        },
        'status-11 kernel fault must escape runtime.renderFrame, never swallowed',
      );
      assert.ok(fault.calls.length > 0, `fault-injected ${SHORTHAND_EXPORT} was invoked`);

      assert.throws(
        () => {
          harness.runtime.handleDirty(harness.root);
          harness.runtime.scheduler.tick(FRAME_TIME_MS + 32);
        },
        (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.OOB,
        'status-11 fault also escapes scheduler.tick -> renderFrame',
      );
    } finally {
      harness.runtime.stop();
    }
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});
