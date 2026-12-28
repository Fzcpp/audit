import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTemplatePackage, isValidPackage, openTemplateDescriptors, openTemplatePackage, validatePackage } from '../../src/ir-loader/index.mjs';
import {
  SEC_DRAW_PLAN,
  SEC_ENV_BIND,
  SEC_NODES,
  SEC_SLOTS,
  SEC_STATE_META_EXT,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STRINGS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATES,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
} from '../../src/ir-loader/format.mjs';
import { buildContainer, openContainer } from '../../src/ir/container.mjs';

// Minimal valid payload built with the real builder helper (same shape as
// roundtrip.test.mjs samplePackageInput, reduced): pre-seeded strings,
// two slots with distinct names/targets, one state patch, all four
// default pools. Slot 0 and slot 1 names must resolve to different strings.
function minimalPackage() {
  return buildTemplatePackage({
    strings: ['slotAlpha', 'slotBeta', 'template/src.ts:1:1'],
    templates: [
      {
        templateKeyU32: 0x5eed0001,
        templateId: 42,
        templateSourceId: 'template/src.ts:1:1',
        variantKey: 'main',
        defaultBytes: {
          f32: [1.25, 2.5],
          u32: [101, 202, 303],
          u16: [7, 8, 9],
          u8: [10, 20, 30, 40],
        },
        slots: [
          { name: 'slotAlpha', type: 'progress', targetType: 'f32', byteOffset: 0, min: 0, max: 1 },
          { name: 'slotBeta', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true },
        ],
        states: [
          { stateId: 77, patches: [[0, 'f32', 3.5], [4, 'u32', 555]] },
        ],
      },
    ],
  });
}

function sectionsOf(bytes) {
  const c = openContainer(bytes);
  return {
    container: c,
    list: c.sections.map((s) => ({
      sectionType: s.sectionType,
      flags: s.flags,
      elementStride: s.elementStride,
      elementCount: s.elementCount,
      bytes: c.viewU8(s.index).slice(),
    })),
  };
}

function rebuild(bytes, mutate) {
  const { container, list } = sectionsOf(bytes);
  const secs = list.map((s) => ({ ...s, bytes: new Uint8Array(s.bytes) }));
  mutate(secs);
  return new Uint8Array(buildContainer({
    schemaHash: container.schemaHash,
    engineHash: container.engineHash,
    fontProfileHash: container.fontProfileHash,
    sections: secs,
  }));
}

test('minimal valid template: all slots/strings/styles present, indices resolve to correct strings', () => {
  const bytes = minimalPackage();
  const summary = validatePackage(bytes);
  assert.equal(summary.valid, true);
  assert.equal(summary.templateCount, 1);
  assert.equal(summary.slotCount, 2);
  assert.equal(summary.stateCount, 1);
  assert.equal(summary.stringCount >= 3, true);

  const t = openTemplatePackage(bytes);
  assert.equal(t.templateId, 42);
  assert.equal(t.templateKeyU32, 0x5eed0001);
  assert.equal(t.templateSourceId, 'template/src.ts:1:1');
  assert.equal(t.variantKey, 'main');

  assert.equal(t.slots.length, 2);
  assert.equal(t.slots[0].name, 'slotAlpha');
  assert.equal(t.slots[1].name, 'slotBeta');
  assert.notEqual(t.slots[0].name, t.slots[1].name, 'slot 0 string != slot 1 string');
  assert.equal(t.slots[0].nameStrIdx, 0);
  assert.equal(t.slots[1].nameStrIdx, 1);
  assert.equal(t.slots[0].type, 'progress');
  assert.equal(t.slots[1].type, 'text');
  assert.equal(t.slots[0].targetType, 'f32');
  assert.equal(t.slots[1].targetType, 'u32');
  assert.equal(t.slots[0].byteOffset, 0);
  assert.equal(t.slots[1].byteOffset, 4);
  assert.equal(t.slots[0].min, 0);
  assert.equal(t.slots[0].max, 1);
  assert.equal(t.slots[1].intrinsicWidthIsolation, true);

  assert.deepEqual(Array.from(t.defaultBytes.f32), [1.25, 2.5]);
  assert.deepEqual(Array.from(t.defaultBytes.u32), [101, 202, 303]);
  assert.deepEqual(Array.from(t.defaultBytes.u16), [7, 8, 9]);
  assert.deepEqual(Array.from(t.defaultBytes.u8), [10, 20, 30, 40]);
  assert.equal(t.defaultByteLengths.f32, 8);
  assert.equal(t.defaultByteLengths.u32, 12);
  assert.equal(t.defaultByteLengths.u16, 6);
  assert.equal(t.defaultByteLengths.u8, 4);

  assert.equal(t.states.length, 1);
  assert.equal(t.states[0].stateId, 77);
  assert.deepEqual(t.states[0].entries.map((e) => [e[0], e[1], e[2]]), [[0, 1, 3.5], [4, 2, 555]]);

  // string pool itself resolves by index, independent of slot decoding
  assert.equal(t.stringPool.offsets.length - 1 >= 3, true);
});

test('loading twice returns independent descriptors; mutating one slot copy cannot corrupt the next mount default', () => {
  const bytes = minimalPackage();
  const a = openTemplatePackage(bytes);
  const b = openTemplatePackage(bytes);
  assert.notEqual(a, b);
  assert.notEqual(a.slots, b.slots);
  assert.notEqual(a.slots[0], b.slots[0]);
  assert.equal(a.slots[0].name, b.slots[0].name);

  // Template metadata and state entries are frozen (pre-existing contract);
  // slot descriptors stay mutable plain objects so callers such as
  // air1-runtime-bridge can attach per-mount overlays (contentByteOffset) or
  // override byteOffset on their own opened copy.
  assert.equal(Object.isFrozen(a), true);
  assert.equal(Object.isFrozen(a.slots[0]), false);
  assert.equal(Object.isFrozen(a.states[0]), true);
  assert.equal(Object.isFrozen(a.states[0].ops), true);

  // Mutating one instance's slot copy only affects that instance...
  a.slots[0].name = 'hacked';
  a.slots[0].contentByteOffset = 0;
  a.slots[0].byteOffset = 16;
  assert.equal(a.slots[0].name, 'hacked');
  assert.equal(a.slots[0].contentByteOffset, 0);
  assert.equal(a.slots[0].byteOffset, 16);

  // ...and cannot corrupt the sibling open or the template default for the
  // next mount: every open rebuilds slot descriptors from source bytes.
  assert.equal(b.slots[0].name, 'slotAlpha');
  assert.equal(b.slots[0].byteOffset, 0);
  assert.equal(b.slots[0].contentByteOffset, undefined);
  const fresh = openTemplatePackage(bytes);
  assert.equal(fresh.slots[0].name, 'slotAlpha');
  assert.equal(fresh.slots[0].byteOffset, 0);
  assert.equal(fresh.slots[0].contentByteOffset, undefined);
  assert.equal(fresh.slots[1].name, 'slotBeta');

  // Frozen template metadata still rejects stray writes.
  assert.throws(() => { a.templateId = 999; }, TypeError);
  assert.equal(a.templateId, 42);
  assert.equal(b.templateId, 42);
});

test('zero-copy defaultBytes aliasing is shared-by-contract; copy mode isolates mutations', () => {
  const bytes = minimalPackage();
  const a = openTemplatePackage(bytes);
  const b = openTemplatePackage(bytes);
  // Default open is zero-copy: both descriptors view the same source buffer.
  assert.equal(a.defaultBytes.f32.buffer, b.defaultBytes.f32.buffer);
  assert.equal(a.defaultBytes.f32.buffer, bytes.buffer);
  a.defaultBytes.f32[0] = 999;
  assert.equal(b.defaultBytes.f32[0], 999, 'zero-copy views share the source by contract');
  a.defaultBytes.f32[0] = 1.25;

  // copy mode: mutating the copy leaves the template default (and a fresh
  // zero-copy open) untouched.
  const copied = openTemplatePackage(bytes, { copy: true });
  assert.notEqual(copied.defaultBytes.f32.buffer, bytes.buffer);
  copied.defaultBytes.f32[0] = -42;
  copied.defaultBytes.u32[0] = 424242;
  const fresh = openTemplatePackage(bytes);
  assert.equal(fresh.defaultBytes.f32[0], 1.25);
  assert.equal(fresh.defaultBytes.u32[0], 101);
  assert.equal(openTemplatePackage(bytes, { copy: true }).defaultBytes.f32[0], 1.25);
});

test('unknown extra section is tolerated; known optional sections stay stride-strict', () => {
  const bytes = minimalPackage();
  const withUnknown = rebuild(bytes, (secs) => {
    secs.push({ sectionType: 0x0100, flags: 0, elementStride: 4, elementCount: 1, bytes: Uint8Array.of(9, 8, 7, 6) });
  });
  assert.equal(validatePackage(withUnknown).valid, true);
  assert.equal(isValidPackage(withUnknown), true);
  const t = openTemplatePackage(withUnknown);
  assert.equal(t.slots[0].name, 'slotAlpha');
  assert.equal(t.slots[1].name, 'slotBeta');
  assert.deepEqual(Array.from(t.defaultBytes.f32), [1.25, 2.5]);

  // A known layout-checked optional section (SEC_DRAW_PLAN) with a wrong
  // stride is rejected even though the section itself is optional.
  const badDraw = rebuild(bytes, (secs) => {
    secs.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 99, elementCount: 1, bytes: new Uint8Array(99) });
  });
  assert.equal(isValidPackage(badDraw), false);
  assert.throws(() => validatePackage(badDraw), /SEC_DRAW_PLAN.*elementStride/i);

  // Duplicating a known layout section is also rejected.
  const dupDraw = rebuild(bytes, (secs) => {
    secs.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 16, elementCount: 0, bytes: new Uint8Array(0) });
    secs.push({ sectionType: SEC_DRAW_PLAN, flags: 0, elementStride: 16, elementCount: 0, bytes: new Uint8Array(0) });
  });
  assert.equal(isValidPackage(dupDraw), false);
});

test('missing optional sections are tolerated; missing required sections are rejected', () => {
  const bytes = minimalPackage();
  const { list } = sectionsOf(bytes);
  const types = new Set(list.map((s) => s.sectionType));
  // The builder emits no SEC_NODES / SEC_DRAW_PLAN / SEC_ENV_BIND here.
  assert.equal(types.has(SEC_NODES), false);
  assert.equal(types.has(SEC_DRAW_PLAN), false);
  assert.equal(types.has(SEC_ENV_BIND), false);
  // … yet the package loads fully (optional sections absent is fine).
  const t = openTemplatePackage(bytes);
  assert.equal(t.nodeCount, 0);
  assert.equal(t.slots.length, 2);

  // Explicitly adding a well-formed optional SEC_NODES section also loads.
  const withNodes = buildTemplatePackage({
    strings: ['slotAlpha', 'slotBeta', 'template/src.ts:1:1', 'div'],
    templates: [
      {
        templateKeyU32: 0x5eed0002,
        templateId: 43,
        templateSourceId: 'template/src.ts:1:1',
        nodeCount: 1,
        defaultBytes: { f32: [1.25, 2.5], u32: [101, 202, 303] },
        slots: [
          { name: 'slotAlpha', type: 'progress', targetType: 'f32', byteOffset: 0 },
          { name: 'slotBeta', type: 'text', targetType: 'u32', byteOffset: 4 },
        ],
        states: [{ stateId: 78, patches: [[0, 'f32', 3.5]] }],
      },
    ],
    nodes: [[0xffffffff, 3, 0, 0xffffffff, 0, 0, 2, 0]],
  });
  const tn = openTemplatePackage(withNodes);
  assert.equal(tn.nodeCount, 1);
  assert.equal(tn.slots[0].name, 'slotAlpha');
  assert.equal(tn.slots[1].name, 'slotBeta');

  // Dropping any required section must be rejected, not defaulted.
  const required = [
    SEC_STRINGS, SEC_TEMPLATES, SEC_SLOTS, SEC_STATE_PATCH_DIR,
    SEC_STATE_PATCH_OPS, SEC_TEMPLATE_EXT, SEC_SLOT_META_EXT, SEC_STATE_META_EXT,
  ];
  for (const sectionType of required) {
    const dropped = rebuild(bytes, (secs) => {
      const i = secs.findIndex((s) => s.sectionType === sectionType);
      assert.ok(i >= 0, `fixture must contain section 0x${sectionType.toString(16)}`);
      secs.splice(i, 1);
    });
    assert.equal(isValidPackage(dropped), false, `missing 0x${sectionType.toString(16)} must be rejected`);
    assert.throws(() => validatePackage(dropped), /missing required section/i);
  }

  // Style pools are optional at the section level but not free-standing:
  // a template whose default block references bytes in a dropped pool must
  // be rejected instead of silently loading wrong defaults.
  for (const poolType of [SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32]) {
    const dropped = rebuild(bytes, (secs) => {
      const i = secs.findIndex((s) => s.sectionType === poolType);
      secs.splice(i, 1);
    });
    assert.equal(isValidPackage(dropped), false, `dropping pool 0x${poolType.toString(16)} with live defaults must be rejected`);
  }

  // Sanity: the full required set is present in the fixture.
  for (const sectionType of required) assert.equal(types.has(sectionType), true);
});

test('openTemplateDescriptors returns every template with correctly resolved slot strings', () => {
  const bytes = buildTemplatePackage({
    strings: ['firstSlot', 'secondSlot', 'srcA', 'srcB'],
    templates: [
      {
        templateKeyU32: 1001,
        templateId: 1,
        templateSourceId: 'srcA',
        defaultBytes: { f32: [10] },
        slots: [{ name: 'firstSlot', type: 'progress', targetType: 'f32', byteOffset: 0 }],
        states: [],
      },
      {
        templateKeyU32: 1002,
        templateId: 2,
        templateSourceId: 'srcB',
        defaultBytes: { f32: [20] },
        slots: [{ name: 'secondSlot', type: 'progress', targetType: 'f32', byteOffset: 0 }],
        states: [],
      },
    ],
  });
  const all = openTemplateDescriptors(bytes);
  assert.equal(all.length, 2);
  assert.equal(all[0].templateSourceId, 'srcA');
  assert.equal(all[1].templateSourceId, 'srcB');
  assert.equal(all[0].slots[0].name, 'firstSlot');
  assert.equal(all[1].slots[0].name, 'secondSlot');
  assert.notEqual(all[0].slots[0].name, all[1].slots[0].name);
  assert.deepEqual(Array.from(all[0].defaultBytes.f32), [10]);
  assert.deepEqual(Array.from(all[1].defaultBytes.f32), [20]);
});

test('non-4-aligned sub-view source stays rejected (alignment contract preserved)', () => {
  const bytes = minimalPackage();
  const padded = new Uint8Array(bytes.byteLength + 16).fill(0x5a);
  padded.set(bytes, 2);
  const misaligned = padded.subarray(2, 2 + bytes.byteLength);
  assert.equal(isValidPackage(misaligned), false);
  assert.throws(() => openTemplatePackage(misaligned), /aligned/i);
});
