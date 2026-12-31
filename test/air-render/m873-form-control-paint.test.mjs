import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  createInstanceFields,
  expandFormControlSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeFormControlSpec,
  writeInstanceWithFormControl,
  writeInstanceWithTextShadow,
  FORM_CONTROL_MODE,
  MAX_FORM_CONTROL_BORDER_PX,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  EXTRA_SLOTS,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
} from '../../src/air-render/shaders.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueCoreProvider = getValueCoreAdapterProvider();
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_BORDER = INSTANCE_ATTRIBS.find((a) => a.name === 'aBorderColor').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 20],
    color: [1, 1, 1, 1],
    radius: 10,
    ...extra,
  };
}

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

test('M873 normalizeFormControlSpec: kind/mode/tuple shapes, drops, clamps', () => {
  assert.deepEqual(normalizeFormControlSpec(null), { valid: false, present: false });
  assert.deepEqual(normalizeFormControlSpec(undefined), { valid: false, present: false });
  assert.deepEqual(normalizeFormControlSpec({}), { valid: false, present: true });
  assert.deepEqual(normalizeFormControlSpec({ kind: 'bogus' }), { valid: false, present: true });
  assert.deepEqual(normalizeFormControlSpec({ mode: 9 }), { valid: false, present: true });

  const range = normalizeFormControlSpec({
    kind: 'range', fraction: 0.4, accentColor: [0, 0, 1, 1],
    trackColor: [0.5, 0.5, 0.5, 1],
  });
  assert.equal(range.valid, true);
  assert.equal(range.kind, 'range');
  assert.equal(range.mode, FORM_CONTROL_MODE.RANGE_TRACK);
  assert.equal(range.fraction, 0.4);
  closeArray(range.accentColor, [0, 0, 1, 1], 0);
  closeArray(range.baseColor, [0.5, 0.5, 0.5, 1], 0);

  // Fraction / dotScale clamp01; border width clamps to the Float32 bound.
  const clamped = normalizeFormControlSpec({
    kind: 'radio', checked: true, dotScale: 2, borderWidth: 1e9,
  });
  assert.equal(clamped.valid, true);
  assert.equal(clamped.dotScale, 1);
  assert.equal(clamped.borderWidth, MAX_FORM_CONTROL_BORDER_PX);
  assert.equal(normalizeFormControlSpec({ kind: 'range', fraction: -5 }).fraction, 0);
  assert.equal(normalizeFormControlSpec({ kind: 'range', fraction: NaN }).fraction, 0);

  // Tuple [mode, slot1, slot2, slot3] mirrors the packed extra layout.
  const tuple = normalizeFormControlSpec([3, true, 0.25, 0]);
  assert.equal(tuple.valid, true);
  assert.equal(tuple.kind, 'radio');
  assert.equal(tuple.checked, true);
  assert.equal(tuple.dotScale, 0.25);

  // accent-color: auto / unparseable / transparent degrades to null.
  assert.equal(normalizeFormControlSpec({ kind: 'range', accentColor: 'auto' }).accentColor, null);
  assert.equal(normalizeFormControlSpec({ kind: 'range', accentColor: 'not-a-color' }).accentColor, null);
  assert.equal(normalizeFormControlSpec({ kind: 'range', accentColor: [1, 0, 0, 0] }).accentColor, null);
  // currentColor degrades to null here (bare spec has no computed color).
  assert.equal(normalizeFormControlSpec({ kind: 'checkbox', accentColor: 'currentColor' }).accentColor, null);

  // Mode-number and string-kind aliases agree.
  assert.equal(normalizeFormControlSpec({ mode: 1 }).kind, 'range');
  assert.equal(normalizeFormControlSpec({ mode: 1 }).mode, 1);
  assert.equal(normalizeFormControlSpec('checkbox').kind, 'checkbox');
  assert.equal(normalizeFormControlSpec({ type: 'radio' }).kind, 'radio');
});

test('M873 expandFormControlSpecs: range expands track then thumb, stripped copies', () => {
  const spec = boxSpec({
    formControl: {
      kind: 'range', fraction: 0.4, accentColor: [0, 0, 1, 1],
      trackColor: [0.5, 0.5, 0.5, 1], borderWidth: 2,
    },
  });
  const out = expandFormControlSpecs(spec);
  assert.equal(out.length, 2, 'track + thumb');
  assert.equal(out[0].role, 'form-control');
  assert.equal(out[1].role, 'form-control');
  assert.equal(out[0].formControl, undefined, 'declaration stripped from copies');
  assert.equal(out[1].formControl, undefined);

  const track = createInstanceFields(out[0]);
  assert.equal(track.aParams[0], RENDER_KIND.BOX);
  assert.equal(track.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  closeArray(track.aExtra, [0, 0.4, 0, 0], 0, 'track slots [mode0, fraction, 0, 0]');
  closeArray(track.aColor, [0.5, 0.5, 0.5, 1], 0, 'track base color');
  closeArray(track.aBorderColor, [0, 0, 1, 1], 0, 'track accent (filled segment)');
  closeArray(track.aPosSize, spec.rect, 0, 'track keeps control rect');

  const thumb = createInstanceFields(out[1]);
  assert.equal(thumb.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  closeArray(thumb.aExtra, [1, 0, 0, 2], 0, 'thumb slots [mode1, 0, 0, borderWidth]');
  // Thumb centre at x + fraction*w = 10 + 40 = 50, size min(w,h)=20.
  closeArray(thumb.aPosSize, [40, 10, 20, 20], 0, 'thumb centred at fraction, clamped inside');
  closeArray(thumb.aRadius, [10, 10, 10, 10], 0, 'square thumb is a circle pill');

  // Original spec is not mutated by expansion.
  assert.equal(spec.formControl.kind, 'range');
  assert.equal(spec.role, undefined);
});

test('M873 expandFormControlSpecs: thumb clamps at both ends; explicit thumbRect honoured', () => {
  const lo = boxSpec({ rect: [0, 0, 100, 20], formControl: { kind: 'range', fraction: 0 } });
  const loThumb = expandFormControlSpecs(lo)[1];
  closeArray(createInstanceFields(loThumb).aPosSize, [0, 0, 20, 20], 0, 'fraction 0: thumb flush left');

  const hi = boxSpec({ rect: [0, 0, 100, 20], formControl: { kind: 'range', fraction: 1 } });
  const hiThumb = expandFormControlSpecs(hi)[1];
  closeArray(createInstanceFields(hiThumb).aPosSize, [80, 0, 20, 20], 0, 'fraction 1: thumb flush right');

  const pill = boxSpec({
    rect: [0, 0, 120, 24],
    formControl: { kind: 'range', fraction: 0.5, thumbRect: [50, 2, 20, 20], radius: 4 },
  });
  const pillFields = createInstanceFields(expandFormControlSpecs(pill)[1]);
  closeArray(pillFields.aPosSize, [50, 2, 20, 20], 0, 'explicit thumbRect painted verbatim');
  closeArray(pillFields.aRadius, [4, 4, 4, 4], 0, 'declared thumb radius (pill, not circle)');
});

test('M873 expandFormControlSpecs: checkbox checked/unchecked/indeterminate via accent token', () => {
  const checked = boxSpec({
    rect: [10, 10, 20, 20], radius: 3,
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] },
  });
  const checkedOut = expandFormControlSpecs(checked);
  assert.equal(checkedOut.length, 1, 'checkbox is a single primitive instance');
  const cf = createInstanceFields(checkedOut[0]);
  assert.equal(cf.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  closeArray(cf.aExtra, [2, 1, 0, 0], 0, 'checked slots [mode2, 1, 0, 0]');
  closeArray(cf.aColor, [0, 1, 0, 1], 0, 'checked box base is the accent color');
  closeArray(cf.aBorderColor, [1, 1, 1, 1], 0, 'check mark defaults to white on accent');

  const unchecked = boxSpec({
    rect: [10, 10, 20, 20],
    color: [0.9, 0.9, 0.9, 1],
    formControl: { kind: 'checkbox', checked: false, accentColor: [0, 1, 0, 1] },
  });
  const uf = createInstanceFields(expandFormControlSpecs(unchecked)[0]);
  closeArray(uf.aExtra, [2, 0, 0, 0], 0, 'unchecked slots');
  closeArray(uf.aColor, [0.9, 0.9, 0.9, 1], 0, 'unchecked keeps base color (no accent paint)');

  const indet = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'checkbox', indeterminate: true, markColor: [0, 0, 0, 1] },
  });
  const inf = createInstanceFields(expandFormControlSpecs(indet)[0]);
  closeArray(inf.aExtra, [2, 0, 1, 0], 0, 'indeterminate slots [mode2, 0, 1, 0]');
  closeArray(inf.aBorderColor, [0, 0, 0, 1], 0, 'bar mark color');

  // Explicit markColor beats the white-on-accent default.
  const marked = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1], markColor: [1, 0, 0, 1] },
  });
  closeArray(createInstanceFields(expandFormControlSpecs(marked)[0]).aBorderColor, [1, 0, 0, 1], 0);
});

test('M873 expandFormControlSpecs: radio dot slots and disabled suppression', () => {
  const radio = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'radio', checked: true, dotScale: 0.5, dotColor: [1, 0, 0, 1] },
  });
  const rf = createInstanceFields(expandFormControlSpecs(radio)[0]);
  closeArray(rf.aExtra, [3, 1, 0.5, 0], 0, 'radio slots [mode3, checked, dotScale, 0]');
  closeArray(rf.aBorderColor, [1, 0, 0, 1], 0, 'dot color');

  // Disabled: accent does not paint (track accent transparent, checkbox
  // base stays un-accented, checked slot cleared) while shapes remain.
  const disabledRange = boxSpec({
    formControl: { kind: 'range', fraction: 0.5, accentColor: [0, 0, 1, 1], disabled: true },
  });
  const drTrack = createInstanceFields(expandFormControlSpecs(disabledRange)[0]);
  closeArray(drTrack.aBorderColor, [0, 0, 0, 0], 0, 'disabled track accent transparent');

  const disabledCheck = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1], disabled: true },
  });
  const dc = createInstanceFields(expandFormControlSpecs(disabledCheck)[0]);
  closeArray(dc.aExtra, [2, 0, 0, 0], 0, 'disabled checkbox checked slot cleared');
  closeArray(dc.aColor, [1, 1, 1, 1], 0, 'disabled checkbox base is not accented');
});

test('M873 expandFormControlSpecs: flat aliases and fields-nested declaration expand', () => {
  const flat = boxSpec({
    rect: [10, 10, 20, 20],
    accentColor: [0, 0, 1, 1],
    formControlKind: 'checkbox',
    checked: true,
  });
  const flatOut = expandFormControlSpecs(flat);
  assert.equal(flatOut.length, 1, 'flat accent aliases expand');
  closeArray(createInstanceFields(flatOut[0]).aExtra, [2, 1, 0, 0], 0);

  const nested = boxSpec({
    fields: {
      color: [1, 1, 1, 1],
      formControl: { kind: 'radio', checked: true, dotColor: [0, 1, 0, 1] },
    },
  });
  const nestedOut = expandFormControlSpecs(nested);
  assert.equal(nestedOut.length, 1, 'fields.formControl expands');
  closeArray(createInstanceFields(nestedOut[0]).aExtra, [3, 1, 0.5, 0], 0);
});

test('M873 expandFormControlSpecs: non-painting / non-BOX / pure-primitive specs stay identity', () => {
  const plain = boxSpec();
  assert.equal(expandFormControlSpecs(plain)[0], plain, 'no declaration: untouched');
  const bogus = boxSpec({ formControl: { kind: 'bogus' } });
  assert.equal(expandFormControlSpecs(bogus)[0], bogus, 'unknown kind: untouched');
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], formControl: { kind: 'checkbox', checked: true } };
  assert.equal(expandFormControlSpecs(glyph)[0], glyph, 'GLYPH kind untouched');
  const pure = boxSpec({ role: 'form-control', extra: [2, 1, 0, 0] });
  assert.equal(expandFormControlSpecs(pure)[0], pure, 'role=form-control pure primitive never re-expands');
  const flagged = boxSpec({ flags: INSTANCE_FLAGS.FORM_CONTROL, formControl: { kind: 'checkbox', checked: true } });
  assert.equal(expandFormControlSpecs(flagged)[0], flagged, 'already-flagged spec untouched');
  const zeroRect = boxSpec({ rect: [0, 0, 0, 0], formControl: { kind: 'checkbox', checked: true } });
  assert.equal(expandFormControlSpecs(zeroRect)[0], zeroRect, 'zero rect: untouched');
  assert.deepEqual(expandFormControlSpecs(null), [null]);
  assert.deepEqual(expandFormControlSpecs(42), [42]);
});

test('M873 pack-time reconciliation: bare FORM_CONTROL bit without payload is cleared, slots untouched', () => {
  const bare = boxSpec({ flags: INSTANCE_FLAGS.FORM_CONTROL, color: [1, 0, 0, 1] });
  const bareFields = createInstanceFields(bare);
  assert.equal(bareFields.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, 0, 'bare bit cleared (bad mode slot)');
  closeArray(bareFields.aExtra, [0, 0, 0, 0], 0, 'BOX border-width slot byte-identical');

  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], flags: INSTANCE_FLAGS.FORM_CONTROL };
  assert.equal(createInstanceFields(glyph).aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, 0, 'GLYPH bit cleared');

  const shadowed = boxSpec({
    flags: INSTANCE_FLAGS.OUTER_SHADOW,
    formControl: { kind: 'checkbox', checked: true },
  });
  const shadowFields = createInstanceFields(shadowed);
  assert.equal(shadowFields.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(shadowFields.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, 0, 'shadow wins over FORM_CONTROL bit');
});

test('M873 createInstanceFields: pure role=form-control item packs a primitive verbatim', () => {
  const item = boxSpec({
    role: 'form-control',
    color: [0.9, 0.9, 0.9, 1],
    borderColor: [1, 0, 0, 1],
    extra: [3, 1, 0.5, 0],
  });
  const fields = createInstanceFields(item);
  assert.equal(fields.aParams[0], RENDER_KIND.BOX);
  assert.equal(fields.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  closeArray(fields.aExtra, [3, 1, 0.5, 0], 0, 'plan extra becomes control slots');
  closeArray(fields.aColor, [0.9, 0.9, 0.9, 1], 0);
  closeArray(fields.aBorderColor, [1, 0, 0, 1], 0, 'item borderColor is the mark/accent color');

  // Out-of-range carried slots normalize (fraction clamps, mode kept).
  const wild = boxSpec({ role: 'form-control', extra: [0, 5, 0, 0] });
  closeArray(createInstanceFields(wild).aExtra, [0, 1, 0, 0], 0, 'fraction clamped');
});

test('M873 expandShadowSpecs composes form-control with outline (focus ring) and box-shadow', () => {
  const withRing = boxSpec({
    rect: [10, 10, 20, 20],
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] },
    outline: { width: 2, offset: 3, color: [0, 0, 1, 1] },
  });
  const ringOut = expandShadowSpecs(withRing);
  assert.equal(ringOut.length, 2, 'focus-ring band + control primitive');
  assert.equal(ringOut[0].role, 'outline');
  assert.equal(ringOut[1].role, 'form-control');
  const band = createInstanceFields(ringOut[0]);
  assert.equal(band.aParams[3] & INSTANCE_FLAGS.OUTLINE, INSTANCE_FLAGS.OUTLINE, 'band is the focus ring');
  closeArray(band.aExtra, [2, 3, 0, 0], 0);
  const ctrl = createInstanceFields(ringOut[1]);
  assert.equal(ctrl.aParams[3] & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  closeArray(ctrl.aColor, [0, 1, 0, 1], 0, 'control keeps accent-checked paint');

  const shadowed = boxSpec({
    formControl: { kind: 'range', fraction: 0.5, accentColor: [0, 0, 1, 1] },
    boxShadow: [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] }],
  });
  const shadowOut = expandShadowSpecs(shadowed);
  assert.equal(shadowOut.length, 3, 'shadow copy + track + thumb');
  const sh = createInstanceFields(shadowOut[0]);
  assert.equal(sh.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW, 'first is shadow');
  closeArray(sh.aExtra, [12, 4, 0, 6], 0);
  assert.equal(createInstanceFields(shadowOut[1]).aExtra[0], 0, 'second is track');
  assert.equal(createInstanceFields(shadowOut[2]).aExtra[0], 1, 'third is thumb');
});

test('M873 expandFormControlSpecs: hostile enumerable getter degrades to identity, never throws', () => {
  const boom = () => { throw new Error('hostile getter'); };
  const spec = boxSpec({ formControl: { kind: 'checkbox', checked: true } });
  Object.defineProperty(spec, 'customUnrelatedKey', { enumerable: true, configurable: true, get: boom });
  let out;
  assert.doesNotThrow(() => { out = expandFormControlSpecs(spec); });
  assert.ok(out.length >= 1, 'hostile spec degrades without throwing');
  const batcher = new RenderBatcher();
  assert.doesNotThrow(() => batcher.push(spec));
});

test('M873 writeInstanceWithFormControl / RenderBatcher.push / groupInstances emit track before thumb', () => {
  const spec = boxSpec({
    formControl: { kind: 'range', fraction: 0.4, accentColor: [0, 0, 1, 1] },
  });

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  const next = writeInstanceWithFormControl(target, 0, spec);
  assert.equal(next, 2);
  assert.equal(Math.round(target[OFF_PARAMS + 3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'instance 0 is FORM_CONTROL');
  closeArray(Array.from(target.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [0, 0.4, 0, 0], 1e-6, 'track slots');
  closeArray(Array.from(target.subarray(OFF_EXTRA + INSTANCE_STRIDE_FLOATS, OFF_EXTRA + INSTANCE_STRIDE_FLOATS + 4)), [1, 0, 0, 0], 1e-6, 'thumb slots');

  const batcher = new RenderBatcher();
  const thumbIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2);
  assert.equal(thumbIndex, 1, 'returned index is the thumb (track precedes it)');
  assert.equal(batcher.build().count, 2);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, 2, 'track + thumb');
  closeArray(Array.from(grouped.instances.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [0, 0.4, 0, 0], 1e-6, 'track grouped slots');
  closeArray(Array.from(grouped.instances.subarray(OFF_BORDER, OFF_BORDER + 4)), [0, 0, 1, 1], 0, 'track accent grouped');

  // The expanding writer used by the renderer is the same combined path.
  const target2 = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  assert.equal(writeInstanceWithTextShadow(target2, 0, spec), 2);
});

test('M873 shader: FORM_CONTROL flag/bit10 wiring, branch before BOX fill, mode dispatch', () => {
  assert.equal(INSTANCE_FLAGS.FORM_CONTROL, 1024);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL);
  assert.equal(EXTRA_SLOTS.formControlMode, 0);
  assert.equal(EXTRA_SLOTS.formControlFraction, 1);
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_FORM_CONTROL = ${INSTANCE_FLAGS.FORM_CONTROL};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if ((flags & FLAG_FORM_CONTROL) != 0)'), 'control branch keyed on the flag');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('fcMode == 0'), 'range-track mode present');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('fcMode == 1'), 'range-thumb mode present');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('fcMode == 2'), 'checkbox mode present');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('fcMode == 3'), 'radio mode present');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox'), 'control uses rounded-box SDF');
  // The control branch must precede the BOX fill branch (pure control
  // instances are BOX kind, so kind dispatch alone would fill them).
  const fcIdx = MAIN_FRAGMENT_SHADER.indexOf('if ((flags & FLAG_FORM_CONTROL) != 0)');
  const boxIdx = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_SOLID || kind == KIND_BOX)');
  assert.ok(fcIdx >= 0 && boxIdx >= 0 && fcIdx < boxIdx, 'FORM_CONTROL branch precedes BOX fill branch');
  // Shadow branches still precede the control branch (shadow wins).
  const shadowIdx = MAIN_FRAGMENT_SHADER.indexOf('if ((flags & FLAG_OUTER_SHADOW) != 0)');
  assert.ok(shadowIdx >= 0 && shadowIdx < fcIdx, 'shadow branch precedes FORM_CONTROL branch');
  // Focus ring reuses the OUTLINE band; the vertex shader must not need a
  // control-specific expansion (track/thumb rects are the paint rects).
  assert.ok(MAIN_VERTEX_SHADER.includes('FLAG_OUTLINE') || MAIN_VERTEX_SHADER.includes(String(INSTANCE_FLAGS.OUTLINE)));
});

function packItemsLike(items) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  items.forEach((item, i) => {
    writeInstance(buffer, i, {
      aPosSize: item.rect,
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: item.radius || [0, 0, 0, 0],
      aColor: item.color || [1, 1, 1, 1],
      aParams: [item.kind, item.texOrAtlasPage || 0, -1, item.flags || 0],
      aExtra: item.extra || [0, 0, 0, 0],
      aBorderColor: item.borderColor || [0, 0, 0, 0],
      aClipRect: [0, 0, -1, 0],
      aUVRect: item.uvRect || [0, 0, 1, 1],
    });
  });
  return {
    buffer,
    instanceCount: items.length,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: buffer.byteLength,
    floatLength: buffer.length,
  };
}

test('M873 drawPlan repack: BOX plan item carrying formControl emits track+thumb primitives', () => {
  // Documented render-plan hook: a control-box item carrying
  // `formControl` expands through the renderer repack into pure
  // track/thumb instances (render-plan does not yet emit them — that
  // hook lives outside air-render scope).
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 8730,
    rect: [10, 10, 100, 20],
    color: [1, 1, 1, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    formControl: { kind: 'range', fraction: 0.4, accentColor: [0, 0, 1, 1] },
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 2, 'one range item yields track + thumb');
  assert.equal(stats.drawCalls, 1, 'primitives merge into one draw');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 2, 'draw issues 2 instances');
  const trackParams = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(trackParams[3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'first instance is the track');
  closeArray(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [0, 0.4, 0, 0], 1e-6, 'track slots');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aBorderColor, 0), [0, 0, 1, 1], 'track accent');
  const thumbParams = fetchInstancedAttribute(draws[0], LOC.aParams, 1);
  assert.equal(Math.round(thumbParams[3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'second instance is the thumb');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 1), [1, 0, 0, 0], 'thumb slots');
});

test('M873 drawPlan repack: pure role=form-control plan item packs as a primitive (render-plan hook)', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'form-control',
    nodeId: 8731,
    rect: [10, 10, 20, 20],
    color: [1, 1, 1, 1],
    borderColor: [1, 0, 0, 1],
    radius: [10, 10, 10, 10],
    extra: [3, 1, 0.5, 0],
    flags: 0,
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 1, 'pure radio primitive is one instance');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  const params = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(params[3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'repacked primitive carries FORM_CONTROL');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [3, 1, 0.5, 0]);
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aBorderColor, 0), [1, 0, 0, 1], 'dot color preserved');
});

test('M873 drawPlan repack: checkbox declaration (single instance) emits one primitive', () => {
  // P2-1 (rev-m873-1r9l): a checkbox declaration expands to exactly 1
  // instance, so the repack trigger must fire on the identity change,
  // not only on length > 1 (range-style expansions).
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 8734,
    rect: [10, 10, 20, 20],
    color: [1, 1, 1, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    formControl: { kind: 'checkbox', checked: true, accentColor: [0, 1, 0, 1] },
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 1, 'one checkbox item yields one primitive');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 1, 'draw issues 1 instance');
  const params = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(params[3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'repacked checkbox carries FORM_CONTROL');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [2, 1, 0, 0], 'checkbox slots [mode2, checked, 0, 0]');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aColor, 0), [0, 1, 0, 1], 'checked box base is the accent color');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aBorderColor, 0), [1, 1, 1, 1], 'check mark defaults to white on accent');
});

test('M873 drawPlan repack: radio declaration (single instance) emits one primitive', () => {
  // P2-1 (rev-m873-1r9l): same single-instance trigger as checkbox.
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 8735,
    rect: [10, 10, 20, 20],
    color: [1, 1, 1, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    formControl: { kind: 'radio', checked: true, dotScale: 0.5, dotColor: [1, 0, 0, 1] },
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.instanceCount, 1, 'one radio item yields one primitive');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 1, 'draw issues 1 instance');
  const params = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(params[3]) & INSTANCE_FLAGS.FORM_CONTROL, INSTANCE_FLAGS.FORM_CONTROL, 'repacked radio carries FORM_CONTROL');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [3, 1, 0.5, 0], 'radio slots [mode3, checked, dotScale, 0]');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aBorderColor, 0), [1, 0, 0, 1], 'dot color');
});

test('M873 drawPlan without formControl keeps one-to-one packing (no needless repack)', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 8732,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
  };
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  assert.equal(stats.instanceCount, 1, 'no formControl: packed buffer drawn as-is');
  assert.equal(stats.drawCalls, 1);

  // A declared-but-non-painting control (unknown kind) also keeps one-to-one.
  const bogusItem = { ...item, nodeId: 8733, formControl: { kind: 'bogus' } };
  const bogusItems = [bogusItem];
  const bogusPacked = packItemsLike(bogusItems);
  const bogusPlan = {
    items: bogusItems,
    count: 1,
    instances: bogusPacked.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl2 = createMockGL2();
  const tex2 = gl2.createTexture();
  const r2 = createWebGL2Renderer({ gl: gl2, width: 800, height: 600, textures: [tex2] });
  r2.beginFrame({ plan: bogusPlan, packed: bogusPacked, viewport: bogusPlan.viewport });
  const stats2 = r2.drawPlan(bogusPlan, bogusPacked, { viewport: bogusPlan.viewport });
  r2.endFrame();
  assert.equal(stats2.instanceCount, 1, 'bogus control does not paint and does not repack');
});
