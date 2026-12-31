/**
 * ABIGSLOT: `air_style_value_*` C ABI exports must write the thread-local error
 * slot (`air_style_value_error_code`) with the status they return on every
 * path, so the JS adapter `verifyErrorSlot` never observes a stale code from a
 * prior failed parse.
 *
 * Self-contained (no cargo, never skipped): instantiates the committed unified
 * core `crates/audit-core/dist-v5/audit_core.wasm` and drives both the raw
 * exports and the public `createValueCoreAdapter` surface:
 *   1. stale-error-then-sample sequence: a failing parse (invalid color /
 *      length / shadow) leaves the error slot non-zero, then a valid
 *      `sampleAnimationProgress` (and other blob exports) must clear it and
 *      return a decoded record without the adapter throwing `malformed output`;
 *   2. systematic consistency sweep across every adapter method: after each
 *      call the raw `air_style_value_error_code()` must equal the status the
 *      export returned, and invalid inputs must still fail closed;
 *   3. the raw export boundary mirrors its own status: for every
 *      `air_style_value_*` status-returning export, a direct call leaves
 *      `air_style_value_error_code()` === returned status for valid, invalid
 *      and out-of-bounds spans.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);
const ex = new WebAssembly.Instance(wasmModule, {}).exports;
const adapter = createValueCoreAdapter({ exports: ex, memory: ex.memory });

const NO_TEXT = 0xffffffff;

const STATUS_EXPORT_NAMES = Object.freeze([
  'air_style_value_parse_length',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_transform',
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
  'air_style_value_evaluate_calc',
  'air_style_value_resolve_length',
  'air_style_value_resolve_vars',
  'air_style_value_expand_shorthand',
  'air_style_value_decompose_affine_percent_calc',
  'air_style_value_parse_background_image_layers',
  'air_style_value_parse_keyframes',
  'air_style_value_resolve_clip_path',
  'air_style_value_serialize_animation_shorthand',
  'air_style_value_serialize_transition_shorthand',
  'air_style_value_evaluate_timing_function',
  'air_style_value_sample_animation_progress',
  'air_style_value_is_valid_mix_blend_mode',
  'air_style_value_is_valid_isolation',
  'air_style_value_is_valid_text_decoration',
  'air_style_value_normalize_grid_line',
  'air_style_value_parse_alignment_keyword',
  'air_style_value_parse_animation_longhands',
  'air_style_value_parse_transition_longhands',
  'air_style_value_parse_flex_basis',
  'air_style_value_parse_font_variant_numeric',
  'air_style_value_parse_css_content',
  'air_style_value_parse_grid_auto_flow',
  'air_style_value_parse_grid_track_list',
]);

const SAMPLE_SPEC = Object.freeze({
  duration: 1,
  delay: 0,
  iterationCount: 1,
  direction: 'normal',
  fillMode: 'none',
});

const LENGTH_CTX = Object.freeze({ viewport: { width: 800, height: 600 } });

function stageText(text) {
  const bytes = Buffer.from(text, 'utf8');
  const ptr = ex.air_style_input_ensure(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

function stageBlob(bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length);
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length];
}

function sampleSpecBlob() {
  const words = new Uint32Array(12);
  const view = new DataView(words.buffer);
  view.setUint32(0, NO_TEXT, true);
  view.setUint32(4, 0, true);
  view.setFloat64(8, 1, true);
  view.setFloat64(16, 0, true);
  view.setUint32(24, 0, true);
  view.setFloat64(28, 1, true);
  view.setUint32(36, 1, true);
  view.setUint32(40, 1, true);
  view.setUint32(44, 0, true);
  return new Uint8Array(words.buffer);
}

function expandShorthandBlob() {
  const prop = Buffer.from('margin', 'utf8');
  const value = Buffer.from('10px', 'utf8');
  const out = Buffer.alloc(8 + prop.length + value.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, prop.length, true);
  view.setUint32(4, value.length, true);
  prop.copy(out, 8);
  value.copy(out, 8 + prop.length);
  return new Uint8Array(out);
}

function declsBlob(entries) {
  const parts = [];
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, entries.length, true);
  parts.push(header);
  for (const [key, value] of entries) {
    const kb = Buffer.from(key, 'utf8');
    const vb = Buffer.from(value, 'utf8');
    const lens = new Uint8Array(8);
    const lv = new DataView(lens.buffer);
    lv.setUint32(0, kb.length, true);
    lv.setUint32(4, vb.length, true);
    parts.push(lens, new Uint8Array(kb), new Uint8Array(vb));
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const part of parts) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

function clipShapeBlob() {
  const shape = adapter.parseClipPath('inset(10px)');
  assert.ok(shape && shape.type === 'inset', 'inset clip-path must parse');
  return shape;
}

// Raw export call specs: name -> (textOrBytes, isBlob) so each export gets a
// valid, an invalid and an out-of-bounds invocation without touching the JS
// adapter. Argument tails mirror each export's fixed signature.
const RAW_CASES = Object.freeze({
  air_style_value_parse_length: { input: '10px', args: () => [] },
  air_style_value_parse_color: { input: 'red', args: () => [0, 0, 0, 0, 0] },
  air_style_value_parse_filter: {
    input: 'blur(2px)',
    args: () => [0, 0, 0, 1, 16, 16, 800, 600],
  },
  air_style_value_parse_transform: {
    input: 'translateX(10px)',
    args: () => [16, 16, 800, 600],
  },
  air_style_value_parse_shadow_list: {
    input: '0 0 4px red',
    args: () => [0, 0, 0, 0, 1, 16, 16, 800, 600],
  },
  air_style_value_parse_font_style: { input: 'italic', args: () => [] },
  air_style_value_parse_gradient: {
    input: 'linear-gradient(red, blue)',
    args: () => [0, 0, 0, 0, 0],
  },
  air_style_value_parse_object_position: { input: 'center', args: () => [] },
  air_style_value_parse_background_position: { input: 'left top', args: () => [] },
  air_style_value_parse_background_size: { input: 'cover', args: () => [] },
  air_style_value_parse_clip_path: { input: 'inset(10px)', args: () => [] },
  air_style_value_parse_animation_shorthand: { input: 'fade 1s linear', args: () => [] },
  air_style_value_parse_transition_shorthand: { input: 'opacity 1s', args: () => [] },
  air_style_value_evaluate_calc: {
    input: '10px + 2px',
    args: () => [16, 16, 800, 600, 0, 0, 0, 0, 0, 0],
  },
  air_style_value_resolve_length: {
    input: '',
    args: () => [1, 10, 16, 16, 800, 600, 0, 0, 0, 0, 0, 0],
  },
  air_style_value_resolve_vars: { input: new Uint8Array(8), blob: true, args: () => [4] },
  air_style_value_expand_shorthand: {
    input: expandShorthandBlob(),
    blob: true,
    args: () => [],
  },
  air_style_value_decompose_affine_percent_calc: {
    input: 'calc(10% + 2px)',
    args: () => [16, 16, 800, 600],
  },
  air_style_value_parse_background_image_layers: {
    input: 'linear-gradient(red, blue)',
    args: () => [0, 0, 0, 0, 0],
  },
  air_style_value_parse_keyframes: {
    input: '@keyframes fade { from { opacity: 0 } to { opacity: 1 } }',
    args: () => [],
  },
  air_style_value_resolve_clip_path: {
    input: new Uint8Array(0),
    blob: true,
    args: () => [100, 100, 800, 600, 16, 16],
  },
  air_style_value_serialize_animation_shorthand: {
    input: new Uint8Array(0),
    blob: true,
    args: () => [],
  },
  air_style_value_serialize_transition_shorthand: {
    input: new Uint8Array(0),
    blob: true,
    args: () => [],
  },
  air_style_value_evaluate_timing_function: { input: 'linear', args: () => [0.25] },
  air_style_value_sample_animation_progress: {
    input: sampleSpecBlob(),
    blob: true,
    args: () => [500],
  },
  air_style_value_is_valid_mix_blend_mode: { input: 'multiply', args: () => [] },
  air_style_value_is_valid_isolation: { input: 'isolate', args: () => [] },
  air_style_value_is_valid_text_decoration: { input: 'underline', args: () => [] },
  air_style_value_normalize_grid_line: { input: 'span 2', args: () => [] },
  air_style_value_parse_alignment_keyword: {
    input: declsBlob([['align-items', 'center']]),
    blob: true,
    args: () => [],
  },
  air_style_value_parse_animation_longhands: {
    input: declsBlob([['animation-name', 'fade'], ['animation-duration', '1s']]),
    blob: true,
    args: () => [],
  },
  air_style_value_parse_transition_longhands: {
    input: declsBlob([['transition-property', 'opacity'], ['transition-duration', '1s']]),
    blob: true,
    args: () => [],
  },
  air_style_value_parse_flex_basis: { input: '10px', args: () => [] },
  air_style_value_parse_font_variant_numeric: { input: 'tabular-nums', args: () => [] },
  air_style_value_parse_css_content: { input: '"x"', args: () => [] },
  air_style_value_parse_grid_auto_flow: { input: 'row', args: () => [] },
  air_style_value_parse_grid_track_list: { input: '1fr 2fr', args: () => [0] },
});

function poisonErrorSlot() {
  const [ptr, len] = stageText('not-a-color');
  const status = ex.air_style_value_parse_color(ptr, len, 0, 0, 0, 0, 0);
  assert.notEqual(status, 0, 'invalid color must fail');
  assert.equal(ex.air_style_value_error_code(), status, 'failed parse records its status');
  return status;
}

function callRaw(name, input, args, oob = false) {
  const span = oob
    ? [0x7ffff000, 64]
    : (typeof input === 'string' ? stageText(input) : stageBlob(input));
  return ex[name](span[0], span[1], ...args);
}

test('ABIGSLOT stale error slot: failing parse then sampleAnimationProgress returns without malformed-output throw', () => {
  // A prior failed parse leaves the error slot non-zero.
  const stale = poisonErrorSlot();
  assert.ok(stale !== 0, 'error slot must be non-zero after a failed parse');

  // The next successful blob export must clear the slot, not inherit it.
  const sampled = adapter.sampleAnimationProgress(SAMPLE_SPEC, 500);
  assert.deepEqual(sampled, { phase: 'active', progress: 0.5, iteration: 0 });
  assert.equal(ex.air_style_value_error_code(), 0, 'successful sample clears the error slot');

  // Same sequence through every other adapter endpoint that `verifyErrorSlot`
  // checks: none may throw `malformed output` after a poisoned slot.
  const endpoints = [
    () => adapter.parseLength('12.5px'),
    () => adapter.parseColor('red'),
    () => adapter.parseFilterList('blur(2px)', { lengthCtx: LENGTH_CTX }),
    () => adapter.parseTransform('translateX(10px)'),
    () => adapter.parseShadowList('0 0 4px red'),
    () => adapter.parseFontStyle('italic'),
    () => adapter.parseGradient('linear-gradient(red, blue)'),
    () => adapter.parseObjectPosition('10px 20px'),
    () => adapter.parseBackgroundPosition('left top'),
    () => adapter.parseBackgroundSize('50% auto'),
    () => adapter.parseClipPath('inset(10px)'),
    () => adapter.parseAnimationShorthand('fade 1s linear'),
    () => adapter.parseTransitionShorthand('opacity 1s'),
    () => adapter.evaluateCalc('10px + 2px'),
    () => adapter.resolveLength({ value: 2, unit: 'em' }, { parentFontSize: 16 }),
    () => adapter.resolveVars('var(--x)', { '--x': '10px' }),
    () => adapter.expandShorthand('margin', '10px'),
    () => adapter.decomposeAffinePercentCalc('calc(10% + 2px)'),
    () => adapter.parseBackgroundImageLayers('linear-gradient(red, blue)'),
    () => adapter.parseKeyframes('@keyframes fade { from { opacity: 0 } to { opacity: 1 } }'),
    () => adapter.serializeAnimationShorthand({
      name: 'fade', duration: 1, delay: 0, timingFunction: 'linear',
      iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running',
    }),
    () => adapter.serializeTransitionShorthand({
      property: 'opacity', duration: 1, delay: 0, timingFunction: 'ease',
    }),
    () => adapter.evaluateTimingFunction('linear', 0.25),
    () => adapter.sampleAnimationProgress(SAMPLE_SPEC, 500),
    () => adapter.isValidMixBlendMode('multiply'),
    () => adapter.isValidIsolation('isolate'),
    () => adapter.isValidTextDecoration('underline'),
    () => adapter.normalizeGridLine('span 2'),
    () => adapter.parseAlignmentKeyword('align-items', 'center'),
    () => adapter.parseAnimationLonghands({ name: 'fade', duration: '1s' }),
    () => adapter.parseTransitionLonghands({ property: 'opacity', duration: '1s' }),
    () => adapter.parseFlexBasis('10px'),
    () => adapter.parseFontVariantNumeric('tabular-nums'),
    () => adapter.parseCssContent('"x"'),
    () => adapter.parseGridAutoFlow('row'),
    () => adapter.parseGridTrackList('1fr 2fr'),
  ];
  for (const call of endpoints) {
    poisonErrorSlot();
    let outcome;
    assert.doesNotThrow(() => { outcome = call(); }, 'poisoned slot must not surface as malformed output');
    assert.notEqual(outcome, undefined, 'endpoint must produce a decoded value');
    assert.equal(ex.air_style_value_error_code(), 0, 'successful endpoint leaves the slot cleared');
  }
});

test('ABIGSLOT systematic consistency: every status-returning export writes its own status to the error slot', () => {
  for (const name of STATUS_EXPORT_NAMES) {
    const spec = RAW_CASES[name];
    assert.ok(spec, `missing raw case for ${name}`);
    assert.equal(typeof ex[name], 'function', `${name} must be exported`);

    poisonErrorSlot();
    const validStatus = callRaw(name, spec.input, spec.args(), false);
    assert.equal(
      ex.air_style_value_error_code(),
      validStatus,
      `${name}: valid call error slot must equal returned status`,
    );

    poisonErrorSlot();
    const invalidInput = spec.blob ? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) : '@@@bogus@@@';
    const invalidStatus = callRaw(name, invalidInput, spec.args(), false);
    assert.equal(
      ex.air_style_value_error_code(),
      invalidStatus,
      `${name}: invalid call error slot must equal returned status`,
    );

    poisonErrorSlot();
    const oobStatus = callRaw(name, null, spec.args(), true);
    assert.equal(
      ex.air_style_value_error_code(),
      oobStatus,
      `${name}: out-of-bounds call error slot must equal returned status`,
    );
    assert.ok(oobStatus !== 0, `${name}: out-of-bounds span must fail closed`);
  }
});

test('ABIGSLOT adapter sweep: invalid inputs still fail closed and never leave a stale slot', () => {
  const invalidCalls = [
    ['parseLength', () => adapter.parseLength('not-a-length', { strict: true })],
    ['parseColor', () => adapter.parseColor('not-a-color', { strict: true })],
    ['parseFilterList', () => adapter.parseFilterList('blur(', { strict: true, lengthCtx: LENGTH_CTX })],
    ['parseTransform', () => adapter.parseTransform('translateX(', { strict: true })],
    ['parseShadowList', () => adapter.parseShadowList('0 0 red red red', { strict: true })],
    ['parseFontStyle', () => adapter.parseFontStyle('bogus', { strict: true })],
    ['parseGradient', () => adapter.parseGradient('linear-gradient(red', { strict: true })],
    ['parseObjectPosition', () => adapter.parseObjectPosition('bogus', { strict: true })],
    ['parseBackgroundPosition', () => adapter.parseBackgroundPosition('bogus', { strict: true })],
    ['parseBackgroundSize', () => adapter.parseBackgroundSize('bogus', { strict: true })],
    ['parseClipPath', () => adapter.parseClipPath('inset(', { strict: true })],
    ['parseAnimationShorthand', () => adapter.parseAnimationShorthand('fade 1s bogus', { strict: true })],
    ['parseTransitionShorthand', () => adapter.parseTransitionShorthand('opacity 1s bogus', { strict: true })],
    ['evaluateCalc', () => adapter.evaluateCalc('calc(', { strict: true })],
    ['resolveVars', () => adapter.resolveVars('var(--missing)', {}, { strict: true })],
    ['decomposeAffinePercentCalc', () => adapter.decomposeAffinePercentCalc('bogus', { strict: true })],
    ['parseBackgroundImageLayers', () => adapter.parseBackgroundImageLayers('linear-gradient(red', { strict: true })],
    ['parseFlexBasis', () => adapter.parseFlexBasis('bogus', { strict: true })],
    ['parseGridAutoFlow', () => adapter.parseGridAutoFlow('bogus', { strict: true })],
    ['parseGridTrackList', () => adapter.parseGridTrackList('bogus', { strict: true })],
  ];

  for (const [label, call] of invalidCalls) {
    // Poison with status 1 (empty input) so a refreshed status 2 is visible.
    const [emptyPtr, emptyLen] = stageText('');
    const poison = ex.air_style_value_parse_length(emptyPtr, emptyLen);
    assert.equal(poison, 1, `${label}: empty-input poison status`);
    assert.equal(ex.air_style_value_error_code(), 1, `${label}: poison slot`);

    let caught = null;
    try {
      call();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ValueCoreAdapterError, `${label}: invalid input must throw typed error`);
    assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, `${label}: typed error code`);
    assert.equal(caught.status, 2, `${label}: kernel status`);
    assert.equal(ex.air_style_value_error_code(), 2, `${label}: slot refreshed to the failing status`);

    // A following valid sample must clear the slot and decode cleanly.
    const sampled = adapter.sampleAnimationProgress(SAMPLE_SPEC, 500);
    assert.deepEqual(sampled, { phase: 'active', progress: 0.5, iteration: 0 });
    assert.equal(ex.air_style_value_error_code(), 0, `${label}: slot cleared after valid sample`);
  }

  // Non-strict invalid inputs follow the oracle null contract and still leave
  // the slot equal to the failing status (never a stale prior code).
  for (const [label, call] of [
    ['parseLength', () => adapter.parseLength('not-a-length')],
    ['parseColor', () => adapter.parseColor('not-a-color')],
    ['parseShadowList', () => adapter.parseShadowList('0 0 red red red')],
    ['evaluateCalc', () => adapter.evaluateCalc('calc(')],
  ]) {
    const [emptyPtr, emptyLen] = stageText('');
    ex.air_style_value_parse_length(emptyPtr, emptyLen);
    assert.equal(ex.air_style_value_error_code(), 1);
    assert.equal(call(), null, `${label}: non-strict invalid returns null`);
    assert.equal(ex.air_style_value_error_code(), 2, `${label}: slot refreshed on null path`);
  }
});

test('ABIGSLOT sampleAnimationProgress boundary cases stay consistent with the error slot', () => {
  const activeCases = [
    [0, { phase: 'active', progress: 0, iteration: 0 }],
    [250, { phase: 'active', progress: 0.25, iteration: 0 }],
    [500, { phase: 'active', progress: 0.5, iteration: 0 }],
    [999, { phase: 'active', progress: 0.999, iteration: 0 }],
  ];
  for (const [elapsedMs, expected] of activeCases) {
    poisonErrorSlot();
    const out = adapter.sampleAnimationProgress(SAMPLE_SPEC, elapsedMs);
    assert.deepEqual(out, expected, `sample at ${elapsedMs}ms`);
    assert.equal(ex.air_style_value_error_code(), 0, `slot cleared at ${elapsedMs}ms`);
  }

  // Past the active interval with fill-mode none the kernel reports invalid
  // (status 2); the adapter returns null and the slot carries that status.
  poisonErrorSlot();
  assert.equal(
    adapter.sampleAnimationProgress(SAMPLE_SPEC, 1000),
    null,
    'fill-mode none at duration yields null',
  );
  assert.equal(ex.air_style_value_error_code(), 2, 'out-of-range sample records status 2');

  // fill-mode forwards reports the after phase and clears the slot.
  poisonErrorSlot();
  assert.deepEqual(
    adapter.sampleAnimationProgress({ ...SAMPLE_SPEC, fillMode: 'forwards' }, 1000),
    { phase: 'after', progress: 1, iteration: 0 },
  );
  assert.equal(ex.air_style_value_error_code(), 0, 'after-phase sample clears the slot');

  // Delay + backwards fill reports the before phase and clears the slot.
  poisonErrorSlot();
  assert.deepEqual(
    adapter.sampleAnimationProgress({ ...SAMPLE_SPEC, delay: 1, fillMode: 'backwards' }, 0),
    { phase: 'before', progress: 0, iteration: 0 },
  );
  assert.equal(ex.air_style_value_error_code(), 0, 'before-phase sample clears the slot');

  // Unsupported fill mode is rejected in JS before any kernel call: returns
  // null without touching the poisoned slot or throwing malformed output.
  poisonErrorSlot();
  assert.equal(
    adapter.sampleAnimationProgress({ ...SAMPLE_SPEC, fillMode: 'bogus' }, 500),
    null,
    'unsupported fill mode yields null',
  );
  assert.equal(ex.air_style_value_error_code(), 2, 'JS-side rejection leaves the prior slot');

  // Direct export with an invalid elapsed time fails closed and records status.
  const [ptr, len] = stageBlob(sampleSpecBlob());
  const status = ex.air_style_value_sample_animation_progress(ptr, len, Number.NaN);
  assert.notEqual(status, 0, 'non-finite elapsedMs must fail');
  assert.equal(ex.air_style_value_error_code(), status, 'failure records its status');
});
