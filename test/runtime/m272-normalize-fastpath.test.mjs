// M272: normalizeTemplateDescriptor fast-path dedup (scratch round-trip
// removed, dead scratch allocation dropped, field-layout Maps replaced by
// plain objects, input copy dropped) must keep outputs and error contracts
// byte-identical. Pins canonical shas captured pre-M272 (wt-272 base
// 655051a, Node v24.15.0) and a deterministic structural tooth: one
// heavy-descriptor normalize may construct only the five default views
// (pre-M272 additionally built a per-descriptor scratch set plus one
// scratch set per state slot — 50 typed-array constructions vs 5).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { normalizeTemplateDescriptor } from '../../src/runtime/templates.mjs';

// Pre-M272 canonical sha for richDescriptor() below.
const GOLDEN_RICH = '69d26794040dfae9f17ee3d35d754c610f54d6b9c1c4a578c38d085ef931afe7';

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (ArrayBuffer.isView(value)) return { __tv: value.constructor.name, arr: Array.from(value) };
  if (Array.isArray(value)) return value.map((x) => canon(x, seen));
  if (seen.has(value)) return '__cycle__';
  seen.add(value);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canon(value[k], seen);
  seen.delete(value);
  return out;
}
function sha(value) {
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

function richDescriptor() {
  return {
    templateId: 't.rich',
    componentShapeKey: 's.rich',
    skeletonElementCount: 3,
    fields: [
      { name: 'a', type: 'f32', default: 0 },
      { name: 'b', type: 'f32', default: 1 },
      { name: 'c', type: 'f32', default: 2.5 },
      { name: 'sv', type: 'u32', default: 3 },
      { name: 'uu', type: 'u16', default: 7 },
      { name: 'bb', type: 'u8', default: 9 },
      { name: 'ii', type: 'i32', default: -2 },
    ],
    slots: [
      { name: 't1', type: 'text', fieldName: 'a', intrinsicWidthIsolation: true },
      { name: 'p', type: 'progress', fieldName: 'b' },
      {
        name: 'st', type: 'state', fieldName: 'sv',
        statePatch: { stateCount: 3, patchesPerState: [[[0, 'f32', 1], [4, 'f32', 2]], [[28, 'u32', 1]], [[8, 'f32', 3]]] },
      },
      { name: 'v', type: 'visibility' },
      { name: 'im', type: 'image' },
    ],
  };
}

// State-heavy descriptor: 8 state slots x 4 states x 7 entries exercises the
// compileStatePatch batch validation that used to round-trip through
// applySlotOps + scratch views. sv blockOffsets are probed from a baseline
// normalize so the patch offsets stay correct regardless of layout internals.
function heavyDescriptor() {
  const probeFields = [];
  for (let i = 0; i < 16; i += 1) probeFields.push({ name: `a${i}`, type: 'f32', default: 0 });
  for (let s = 0; s < 8; s += 1) probeFields.push({ name: `sv${s}`, type: 'u32', default: 0 });
  const probe = normalizeTemplateDescriptor({
    templateId: 't.probe', componentShapeKey: 's.probe', skeletonElementCount: 0,
    fields: probeFields, slots: [],
  });
  const fields = [];
  for (let i = 0; i < 16; i += 1) fields.push({ name: `a${i}`, type: 'f32', default: i * 0.5 });
  const slots = [];
  for (let s = 0; s < 8; s += 1) {
    fields.push({ name: `sv${s}`, type: 'u32', default: 0 });
    const patchesPerState = [];
    for (let st = 0; st < 4; st += 1) {
      const entries = [];
      for (let e = 0; e < 6; e += 1) entries.push([e * 4, 'f32', st + e * 0.25]);
      entries.push([probe.fieldMap.get(`sv${s}`).blockOffset, 'u32', st]);
      patchesPerState.push(entries);
    }
    slots.push({ name: `st${s}`, type: 'state', fieldName: `sv${s}`, statePatch: { stateCount: 4, patchesPerState } });
  }
  slots.push({ name: 't0', type: 'text', fieldName: 'a0', intrinsicWidthIsolation: true });
  slots.push({ name: 'p0', type: 'progress', fieldName: 'a1' });
  slots.push({ name: 'v0', type: 'visibility' });
  return { templateId: 't.heavy', componentShapeKey: 's.heavy', skeletonElementCount: 4, fields, slots };
}

test('M272: normalizeTemplateDescriptor output stays canonical-identical (rich + heavy)', () => {
  assert.equal(sha(normalizeTemplateDescriptor(richDescriptor())), GOLDEN_RICH);
  const heavy = normalizeTemplateDescriptor(heavyDescriptor());
  assert.equal(heavy.templateId, 't.heavy');
  assert.equal(heavy.slotMap.get('st0').statePatch.stateCount, 4);
  assert.equal(heavy.slotMap.get('st7').statePatch.patchesPerState[3].length, 7);
  // Determinism: same input shape normalizes identically twice (no shared
  // scratch state leaks between calls).
  assert.equal(sha(normalizeTemplateDescriptor(heavyDescriptor())), sha(heavy));
});

test('M272: normalizeTemplateDescriptor does not mutate caller fields/slots', () => {
  const desc = richDescriptor();
  const fieldsBefore = JSON.stringify(desc.fields);
  const slotsBefore = JSON.stringify(desc.slots);
  normalizeTemplateDescriptor(desc);
  assert.equal(JSON.stringify(desc.fields), fieldsBefore);
  assert.equal(JSON.stringify(desc.slots), slotsBefore);
});

test('M272: error contracts unchanged after fast-path dedup', () => {
  const bad = (mutate, pattern) => {
    const desc = richDescriptor();
    mutate(desc);
    assert.throws(() => normalizeTemplateDescriptor(desc), pattern);
  };
  bad((d) => { d.fields.push({ name: 'a', type: 'f32', default: 0 }); }, /duplicate field name 'a'/);
  bad((d) => { d.fields[0].type = 'f64'; }, /unsupported type 'f64'/);
  bad((d) => { d.slots.push({ name: 't1', type: 'progress', fieldName: 'b' }); }, /duplicate slot name 't1'/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([999, 'f32', 1]); }, /outside instance block|no declared field/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([0, 'u32', 1]); }, /does not match field 'a' of type 'f32'/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([0, 'f32', NaN]); }, /must not be NaN/);
  bad((d) => { d.slots[3].fieldName = 'uu'; }, /visibility slot must reference conventional field 'visibleFlag'/);
});

// Deterministic structural tooth (M272-R3, replaces the R1/R2 timing tooth):
// wrapping globalThis typed-array constructors around one normalize call
// counts every typed-array construction deterministically. Post-M272 a
// normalize constructs exactly the five default views (f32/u32/i32/u16/u8);
// pre-M272 it additionally built one descriptor-level scratch set plus one
// scratch set per state slot. Measured 2026-12-25 (Node v24.15.0, same
// host, base 655051a templates.mjs against this file's descriptors):
// pre-M272 heavy=50 / rich=15 constructions, post-M272 heavy=rich=5.
// A regression to the scratch-validated path therefore fails this test
// deterministically, independent of host timer noise or load (the R2
// timing tooth passed 10/10 against pre-M272 code and was removed).
const TYPED_ARRAY_CTORS = ['Float32Array', 'Uint32Array', 'Int32Array', 'Uint16Array', 'Uint8Array', 'Float64Array', 'BigUint64Array', 'BigInt64Array', 'Uint8ClampedArray'];

function countTypedArrayConstructions(run) {
  const originals = new Map();
  for (const name of TYPED_ARRAY_CTORS) {
    if (typeof globalThis[name] === 'function') originals.set(name, globalThis[name]);
  }
  let count = 0;
  for (const [name, Original] of originals) {
    const Wrapped = function (...args) {
      count += 1;
      return Reflect.construct(Original, args, Original);
    };
    Object.setPrototypeOf(Wrapped, Original);
    Wrapped.prototype = Original.prototype;
    globalThis[name] = Wrapped;
  }
  try {
    const result = run();
    return { count, result };
  } finally {
    for (const [name, Original] of originals) globalThis[name] = Original;
  }
}

test('M272 (R3): normalize constructs only the default views (no scratch round-trip)', () => {
  // Warm the exact shapes once (also proves the descriptors are reusable
  // inputs); counting starts from a clean slate for the measured calls.
  const heavyObj = heavyDescriptor();
  const heavyCanon = sha(normalizeTemplateDescriptor(heavyObj));
  assert.equal(sha(normalizeTemplateDescriptor(heavyObj)), heavyCanon);
  normalizeTemplateDescriptor(richDescriptor());

  const heavy = countTypedArrayConstructions(() => normalizeTemplateDescriptor(heavyObj));
  assert.ok(heavy.count <= 6,
    `one heavy normalize constructed ${heavy.count} typed arrays; post-M272 builds only the 5 default views (pre-M272 scratch path builds 50)`);
  assert.equal(sha(heavy.result), heavyCanon);

  const rich = countTypedArrayConstructions(() => normalizeTemplateDescriptor(richDescriptor()));
  assert.ok(rich.count <= 6,
    `one rich normalize constructed ${rich.count} typed arrays; post-M272 builds only the 5 default views (pre-M272 scratch path builds 15)`);
  assert.equal(sha(rich.result), GOLDEN_RICH);

  // The wrappers must be gone even if a wrapped call throws: constructors
  // restored, and a fresh normalize still works (and still canonical).
  const probeCtor = globalThis.Float32Array;
  assert.throws(() => countTypedArrayConstructions(() => { throw new Error('probe'); }), /probe/);
  assert.equal(globalThis.Float32Array, probeCtor);
  assert.equal(sha(normalizeTemplateDescriptor(richDescriptor())), GOLDEN_RICH);
});
