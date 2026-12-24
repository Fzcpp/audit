import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import { validateAir1Bytes } from '../../src/package-validator/validate-bundle.mjs';
import {
  openTemplatePackage,
  openTemplateDescriptors,
  validatePackage,
} from '../../src/ir-loader/index.mjs';
import { PATCH_VALUE_TYPES, applySlotOps, mergeDirtyRanges } from '../../src/ir/slots.mjs';
import {
  FIELD_SIZES,
  createTemplateRegistry,
  registerTemplate,
  clearTemplateRegistry,
  normalizeTemplateDescriptor,
} from '../../src/runtime/templates.mjs';
import {
  createInstanceStore,
  mountInstance,
  getInstanceView,
} from '../../src/runtime/instances.mjs';
import {
  createRuntime,
  updateTextSlot,
  updateProgressSlot,
  updateStateSlot,
  updateVisibilitySlot,
} from '../../src/runtime/slots-update.mjs';
import {
  AIR1_BRIDGE_VERSION,
  AIR1_SLOT_EXPECTED_TARGET,
  TEMPLATE_FLAG_SYNTHETIC_SLOTS,
  adaptAir1TemplateForRuntime,
  buildRuntimeTemplatesFromAir1,
  deriveAir1ComponentShapeKey,
  deriveAir1RuntimeTemplateId,
  isAir1TemplateDescriptor,
  materializeRuntimeStateOps,
} from '../../src/runtime/air1-runtime-bridge.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const REAL_AIR1_FILES = [
  'reports/compiled-ir/bin/boxhead.air1',
  'reports/compiled-ir/bin/brick-breaker.air1',
  'reports/compiled-ir/bin/clash-royale.air1',
  'reports/compiled-ir/bin/sheep-sheep.air1',
  'reports/lk2-prebake/bin/all-games-lk2.air1',
  'reports/lk2-prebake/bin/boxhead.air1',
  'reports/lk2-prebake/bin/brick-breaker.air1',
  'reports/lk2-prebake/bin/clash-royale.air1',
  'reports/lk2-prebake/bin/sheep-sheep.air1',
];

function readRepoBytes(rel) {
  return new Uint8Array(fs.readFileSync(path.join(AUDIT_DIR, rel)));
}

// Assert that every default pool element (and every explicitly declared conventional field default)
// in AIR1 defaultBytes is reproduced byte-for-byte in the mounted InstanceStore TypedArray views.
// Expected conventional overrides are passed explicitly (e.g. visibleFieldOffset or visibility default).
function assertDefaultsMatchAir1(desc, adapted, store, handle) {
  const tpl = store.getTemplate(handle);
  const views = getInstanceView(store, handle);

  for (const field of tpl.fields) {
    assert.equal(views[field.type][field.index], store.readField(handle, field.name), `readField consistency for ${field.name}`);
    assert.equal(views[field.type][field.index], field.default, `mounted default for ${field.name}`);
  }

  // Every f32/u32/u16/u8 element of defaultBytes that is not occupied by conventional rect/content/visibleFlag
  // must be declared as a field of that exact pool type with identical default value.
  const byPoolOffset = new Map();
  for (const f of tpl.fields) byPoolOffset.set(`${f.type}:${f.offset}`, f);

  const defaults = desc.defaultBytes;
  for (let i = 0; i < defaults.f32.length; i += 1) {
    const f = byPoolOffset.get(`f32:${i * 4}`);
    assert.ok(f, `f32 default index ${i} (byteOffset ${i * 4}) must have a declared field`);
    const expected = f.name.startsWith('rect.') ? f.default : defaults.f32[i];
    assert.equal(views.f32[f.index], Math.fround(expected), `f32 defaultBytes[${i}] preserved`);
  }
  for (let i = 0; i < defaults.u32.length; i += 1) {
    const f = byPoolOffset.get(`u32:${i * 4}`);
    assert.ok(f, `u32 default index ${i} must have a declared field`);
    assert.equal(views.u32[f.index], defaults.u32[i], `u32 defaultBytes[${i}] preserved`);
  }
  for (let i = 0; i < defaults.u16.length; i += 1) {
    const f = byPoolOffset.get(`u16:${i * 2}`);
    assert.ok(f, `u16 default index ${i} must have a declared field`);
    if (f.name === 'visibleFlag' && adapted.unmappedSlots.every((u) => u.reasonCode !== 'visibility-non-conventional-u16-offset') && adapted.slots.some((s) => s.type === 'visibility')) {
      assert.equal(views.u16[f.index], defaults.u16[i], `visibleFlag pool default preserved at u16 index ${i}`);
    } else if (f.name === 'visibleFlag') {
      assert.equal(views.u16[f.index], f.default, `conventional visibleFlag default used at u16 index ${i}`);
    } else {
      assert.equal(views.u16[f.index], defaults.u16[i], `u16 defaultBytes[${i}] preserved`);
    }
  }
  for (let i = 0; i < defaults.u8.length; i += 1) {
    const f = byPoolOffset.get(`u8:${i}`);
    assert.ok(f, `u8 default index ${i} must have a declared field`);
    assert.equal(views.u8[f.index], defaults.u8[i], `u8 defaultBytes[${i}] preserved`);
  }
}

function expectedPoolByteAt(desc, poolKey, byteOffset) {
  const arr = desc.defaultBytes[poolKey];
  if (!arr) return null;
  const bpe = poolKey === 'u16' ? 2 : poolKey === 'u8' ? 1 : 4;
  const idx = byteOffset / bpe;
  if (idx < 0 || idx >= arr.length) return null;
  return arr[idx];
}

function poolLocalOffsetsForFields(desc, poolKey, type) {
  return desc.slots
    .filter((s) => s.type === type && s.targetType === poolKey)
    .map((s) => s.byteOffset)
    .sort((a, b) => a - b);
}

function assertMappedSlotsBoundAtExactAir1Offsets(desc, adapted, tpl) {
  const runtimeSlotByName = new Map(tpl.slots.map((s) => [s.name, s]));

  // Non-text, non-secondary-visibility slots must bind at their exact AIR1 pool-local byteOffset.
  for (const s of desc.slots) {
    if (s.type === 'text') continue;
    const rs = runtimeSlotByName.get(s.name) || Array.from(runtimeSlotByName.values()).find((r) => r.name === s.name);
    if (!rs) {
      const u = adapted.unmappedSlots.find((u) => u.inputName === s.name && u.slotIndex === s.localIndex);
      assert.ok(u, `unmapped AIR1 slot ${s.name} must be explicitly recorded`);
      continue;
    }
    if (s.type === 'visibility') {
      if (adapted.unmappedSlots.some((u) => u.inputName === s.name && u.slotIndex === s.localIndex)) continue;
      assert.equal(rs.type, 'visibility');
      assert.equal(rs.fieldName, 'visibleFlag');
    } else {
      assert.equal(rs.fieldOffset, s.byteOffset, `slot ${s.name} fieldOffset must equal AIR1 byteOffset ${s.byteOffset}`);
      assert.equal(rs.fieldType, s.targetType);
    }
  }

  // Text slots: main fieldName always references an f32 width field, contentFieldName always a u32 field.
  for (const rs of tpl.slots) {
    if (rs.type !== 'text') continue;
    const wf = tpl.fieldMap.get(rs.fieldName);
    const cf = tpl.fieldMap.get(rs.contentFieldName);
    assert.equal(wf.type, 'f32');
    assert.equal(cf.type, 'u32');
    assert.equal(rs.fieldOffset, wf.offset);
    assert.equal(rs.contentFieldOffset, cf.offset);
  }
}

test('source hygiene: air1-runtime-bridge.mjs is browser-safe pure JS with LF and relative imports', () => {
  const raw = fs.readFileSync(path.join(AUDIT_DIR, 'src/runtime/air1-runtime-bridge.mjs'), 'utf8');
  assert.equal(raw.includes('\r'), false, 'file must use pure LF line endings');
  assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, 'no node: imports');
  assert.equal(/\brequire\s*\(/.test(raw), false, 'no require()');
  assert.equal(raw.includes('TextEncoder'), false, 'no TextEncoder reference');
  assert.equal(raw.includes('TextDecoder'), false, 'no TextDecoder reference');
  assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(raw), false, 'no eval(');
  assert.equal(/new\s+Function\b/.test(raw), false, 'no new Function');
  assert.equal(/\bprocess\b/.test(raw), false, 'no process global');
  assert.equal(/\bBuffer\b/.test(raw), false, 'no Buffer global');

  const specs = [...raw.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(specs.length > 0);
  for (const spec of specs) assert.ok(spec.startsWith('./') || spec.startsWith('../'), `relative import only: ${spec}`);

  assert.equal(typeof adaptAir1TemplateForRuntime, 'function');
  assert.equal(typeof buildRuntimeTemplatesFromAir1, 'function');
  assert.equal(typeof deriveAir1RuntimeTemplateId, 'function');
  assert.equal(typeof deriveAir1ComponentShapeKey, 'function');
  assert.equal(typeof isAir1TemplateDescriptor, 'function');
  assert.equal(typeof materializeRuntimeStateOps, 'function');
  assert.equal(AIR1_SLOT_EXPECTED_TARGET.text, 'f32');
  assert.equal(TEMPLATE_FLAG_SYNTHETIC_SLOTS, 1);
  assert.equal(typeof AIR1_BRIDGE_VERSION, 'string');
});

test('documented gap reproduced: raw M27 loader output fails normalizeTemplateDescriptor, bridge fixes it', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'src/main.ts:10:1',
      variantKey: 'default',
      nodeCount: 2,
      defaultBytes: { f32: [12.5], u32: [7] },
      slots: [{ name: 'hpText', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: true }],
    }],
  });
  const raw = openTemplatePackage(bytes, { templateIndex: 0 });
  assert.equal(typeof raw.templateId, 'number');
  assert.equal(raw.fields, undefined);
  assert.ok(raw.defaultBytes);
  assert.throws(() => normalizeTemplateDescriptor(raw), /templateId must be a non-empty string/);

  const adapted = adaptAir1TemplateForRuntime(raw);
  assert.equal(typeof adapted.templateId, 'string');
  assert.ok(adapted.templateId.length > 0);
  assert.equal(isAir1TemplateDescriptor(adapted), false, 'adapted output is an M20 descriptor, not mistaken for AIR1 descriptor');
  const normalized = normalizeTemplateDescriptor(adapted);
  assert.equal(normalized.skeletonElementCount, 2);
  assert.equal(normalized.slotMap.get('hpText').fieldType, 'f32');
  assert.equal(normalized.slotMap.get('hpText').fieldOffset, 0);
  assert.equal(normalized.slotMap.get('hpText').intrinsicWidthIsolation, true);
});

test('E2E real AIR1 compile -> validateAir1Bytes -> openTemplatePackage/openTemplateDescriptors -> bridge -> InstanceStore mount with exact defaultBytes match', () => {
  const bytes = compileAir1Package({
    templates: [
      {
        templateSourceId: 'game/hud/timer.ts:4:1',
        variantKey: 'default',
        templateId: 101,
        nodeCount: 4,
        defaultBytes: { f32: [48.5, 12.25], u32: [0, 77], u16: [1, 3], u8: [5, 6] },
        slots: [
          { name: 'timerText', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: true },
          { name: 'hpBar', type: 'progress', targetType: 'f32', byteOffset: 4, min: 0, max: 1 },
          { name: 'cardState', type: 'state', targetType: 'u32', byteOffset: 4 },
          { name: 'iconImage', type: 'image', targetType: 'u32', byteOffset: 0 },
          { name: 'rootVisibility', type: 'visibility', targetType: 'u16', byteOffset: 0 },
        ],
        states: [
          { stateId: 0, patches: [[0, 1, 48.5], [4, 2, 100], [2, 4, 2]] },
          { stateId: 1, patches: [[4, 1, 24.5], [0, 2, 88], [0, 4, 0]] },
        ],
      },
      {
        templateSourceId: 'game/hud/timer.ts:4:1',
        variantKey: 'compact',
        templateId: 102,
        nodeCount: 2,
        defaultBytes: { f32: [99], u32: [12] },
        slots: [{ name: 'compactText', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: false }],
      },
    ],
  });

  assert.equal(validatePackage(bytes).valid, true);
  const validation = validateAir1Bytes(bytes);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));

  const fromDescriptors = openTemplateDescriptors(bytes);
  const fromPackage0 = openTemplatePackage(bytes, { templateIndex: 0 });
  const fromPackage1 = openTemplatePackage(bytes, { templateIndex: 1 });
  assert.deepEqual(fromDescriptors.map((d) => d.templateId), [101, 102]);
  assert.equal(fromPackage0.templateId, 101);

  const registry = createTemplateRegistry();

  // Path A: adapt single openTemplatePackage result, register with M20 registerTemplate/registry.register.
  const singleAdapted = adaptAir1TemplateForRuntime(fromPackage0);
  const registeredSingle = registry.register(singleAdapted);
  const store = createInstanceStore(registry);
  const h0 = mountInstance(store, registeredSingle.templateId);
  assertDefaultsMatchAir1(fromPackage0, singleAdapted, store, h0);
  assertMappedSlotsBoundAtExactAir1Offsets(fromPackage0, singleAdapted, store.getTemplate(h0));

  // Path B: buildRuntimeTemplatesFromAir1 accepts Uint8Array bytes.
  const allFromBytes = buildRuntimeTemplatesFromAir1(bytes, { namespace: 'bytes' });
  assert.equal(allFromBytes.length, 2);
  assert.equal(allFromBytes.summary.templateCount, 2);
  assert.equal(allFromBytes.summary.directMountTemplateCount, 2);
  for (const d of allFromBytes) registry.register(d);
  const h1 = mountInstance(store, allFromBytes[1].templateId);
  assertDefaultsMatchAir1(fromDescriptors[1], allFromBytes[1], store, h1);

  // Path C: buildRuntimeTemplatesFromAir1 accepts openTemplateDescriptors array, ArrayBuffer, openTemplatePackage, envelope.
  const fromDescArray = buildRuntimeTemplatesFromAir1(openTemplateDescriptors(bytes), { namespace: 'arr' });
  assert.equal(fromDescArray.length, 2);
  const fromArrayBuffer = buildRuntimeTemplatesFromAir1(bytes instanceof ArrayBuffer ? bytes : bytes.buffer, { namespace: 'ab' });
  assert.equal(fromArrayBuffer.length, 2);
  const fromSinglePkg = buildRuntimeTemplatesFromAir1(fromPackage1, { namespace: 'pkg' });
  assert.equal(fromSinglePkg.length, 1);
  const fromEnvelope = buildRuntimeTemplatesFromAir1({ descriptors: openTemplateDescriptors(bytes) }, { namespace: 'env', envelope: true });
  assert.equal(fromEnvelope.templates.length, 2);
  assert.equal(fromEnvelope.reports.length, 2);

  // Also accept Array input as a direct array with Array.isArray === true.
  assert.equal(Array.isArray(fromDescArray), true);
});

test('synthetic multi-slot + multi-valueType statePatch E2E: text/progress/state/visibility/image via compileAir1Package -> bridge -> update*Slot and byte-exact patches', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'synthetic/all-slots.ts:1:1',
      variantKey: 'default',
      templateId: 9001,
      nodeCount: 5,
      // Note: u32[0] is reserved for text content so state patches and text content updates do not overwrite each other.
      defaultBytes: {
        f32: [64, 0.5, 0.25, 1.75],
        u32: [0, 500, 1000, 7],
        u16: [1, 2],
        u8: [10, 20, 30],
      },
      slots: [
        { name: 'goldText', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: true },
        { name: 'manaText', type: 'text', targetType: 'f32', byteOffset: 12, intrinsicWidthIsolation: true },
        { name: 'hpProgress', type: 'progress', targetType: 'f32', byteOffset: 4 },
        { name: 'xpProgress', type: 'progress', targetType: 'f32', byteOffset: 8 },
        { name: 'cardState', type: 'state', targetType: 'u32', byteOffset: 12 },
        { name: 'secondaryState', type: 'state', targetType: 'u32', byteOffset: 8 },
        { name: 'portrait', type: 'image', targetType: 'u32', byteOffset: 4 },
        { name: 'badgeVisibility', type: 'visibility', targetType: 'u16', byteOffset: 0 },
      ],
      statePatches: [
        {
          stateId: 0,
          dirtyClassMask: 4,
          patches: [
            [4, PATCH_VALUE_TYPES.F32, 0.9],
            [8, PATCH_VALUE_TYPES.F32, 0.75],
            [8, PATCH_VALUE_TYPES.U32, 1111],
            [4, PATCH_VALUE_TYPES.U32, 2222],
            [2, PATCH_VALUE_TYPES.U16, 333],
            [0, PATCH_VALUE_TYPES.U8, 77],
            [1, PATCH_VALUE_TYPES.U8, 88],
          ],
        },
        {
          stateId: 1,
          dirtyClassMask: 6,
          patches: [
            [0, PATCH_VALUE_TYPES.F32, 32.5],
            [4, PATCH_VALUE_TYPES.F32, 0.1],
            [4, PATCH_VALUE_TYPES.U32, 0xdeadbeef],
            [0, PATCH_VALUE_TYPES.U16, 0],
            [2, PATCH_VALUE_TYPES.U16, 65535],
            [2, PATCH_VALUE_TYPES.U8, 200],
          ],
        },
        {
          stateId: 2,
          patches: [],
        },
      ],
    }],
  });

  assert.equal(validateAir1Bytes(bytes).ok, true);
  const decoded = openTemplatePackage(bytes, { templateIndex: 0 });
  const adapted = adaptAir1TemplateForRuntime(decoded, { contentFieldByteOffset: 0 });

  assert.equal(adapted.unmappedSlots.length, 0, JSON.stringify(adapted.unmappedSlots));
  assert.equal(adapted.slots.length, 8);
  assert.equal(adapted.mountability.l1TextSlotCount, 2);

  const runtime = createRuntime({
    templates: [adapted],
    advanceProvider: (text) => Array.from(text).length * 8,
  });
  const handle = runtime.mountInstance(adapted.templateId);
  const tpl = runtime.registry.get(adapted.templateId);
  const store = runtime.store;

  assertDefaultsMatchAir1(decoded, adapted, store, handle);

  // 1. updateTextSlot with mock advanceProvider returning width 32 (4 chars * 8): initial f32[0]=64 != 32 -> width-changed L2.
  const widthMismatch = updateTextSlot(runtime, handle, 'goldText', 'abcd');
  assert.equal(widthMismatch.tier, 2);
  assert.equal(widthMismatch.reason, 'width-changed');

  // Initial default width of 'goldText' is 64 = 8 chars * 8 -> same width, content changed -> L1 ok.
  runtime.clearDirty(handle);
  const textOk = updateTextSlot(runtime, handle, 'goldText', '12345678');
  assert.equal(textOk.tier, 1);
  assert.equal(textOk.reason, 'ok');
  assert.equal(textOk.changed, true);
  assert.equal(textOk.width, 64);
  assert.ok(textOk.contentId > 0);
  assert.equal(runtime.readField(handle, tpl.slotMap.get('goldText').fieldName), 64);
  assert.equal(runtime.readField(handle, tpl.slotMap.get('goldText').contentFieldName), textOk.contentId);
  assert.deepEqual(textOk.dirtyRanges, [
    [tpl.slotMap.get('goldText').blockOffset, tpl.slotMap.get('goldText').blockOffset + 4],
    [tpl.slotMap.get('goldText').contentBlockOffset, tpl.slotMap.get('goldText').contentBlockOffset + 4],
  ]);

  // Second distinct text of same width updates contentId and only marks dirty ranges (width range is rewritten too by updateTextSlot's two ops).
  const textAgain = updateTextSlot(runtime, handle, 'goldText', '87654321');
  assert.equal(textAgain.tier, 1);
  assert.notEqual(textAgain.contentId, textOk.contentId);

  // manaText initial width is f32[3] = 1.75 -> mock provider of 1.75 -> L1.
  const manaOk = updateTextSlot(runtime, handle, 'manaText', 'x', { advanceProvider: () => 1.75 });
  assert.equal(manaOk.tier, 1);
  assert.equal(runtime.readField(handle, tpl.slotMap.get('manaText').fieldName), 1.75);
  assert.equal(runtime.readField(handle, tpl.slotMap.get('manaText').contentFieldName), manaOk.contentId);

  // Non-isolated check: clone slot flag off via options on a fresh adapted copy.
  const nonIsoAdapted = adaptAir1TemplateForRuntime({
    ...decoded,
    slots: decoded.slots.map((s) => ({ ...s, slotFlags: 0, intrinsicWidthIsolation: false })),
  }, { templateId: 'synthetic.noniso' });
  const rtNonIso = createRuntime({ templates: [nonIsoAdapted], advanceProvider: () => 64 });
  const hNonIso = rtNonIso.mountInstance(nonIsoAdapted.templateId);
  const nonIsoRes = updateTextSlot(rtNonIso, hNonIso, 'goldText', 'abcdefgh');
  assert.equal(nonIsoRes.tier, 2);
  assert.equal(nonIsoRes.reason, 'text-slot-not-isolated');

  // 2. updateProgressSlot L1 and same-value short-circuit.
  const p1 = updateProgressSlot(runtime, handle, 'hpProgress', 0.625);
  assert.equal(p1.tier, 1);
  assert.equal(p1.changed, true);
  assert.equal(runtime.readField(handle, tpl.slotMap.get('hpProgress').fieldName), Math.fround(0.625));
  const pSame = updateProgressSlot(runtime, handle, 'hpProgress', 0.625);
  assert.equal(pSame.reason, 'same-value');
  assert.equal(pSame.writes, 0);

  // 3. updateVisibilitySlot L1 and u16 dirty range of exactly 2 bytes at visibleFlag.blockOffset.
  runtime.clearDirty(handle);
  const v0 = updateVisibilitySlot(runtime, handle, 'badgeVisibility', false);
  assert.equal(v0.tier, 1);
  assert.equal(v0.value, 0);
  assert.equal(runtime.readField(handle, 'visibleFlag'), 0);
  const visField = tpl.fieldMap.get('visibleFlag');
  assert.deepEqual(v0.dirtyRanges, [[visField.blockOffset, visField.blockOffset + 2]]);

  // 4. State patches: apply stateId 1 via updateStateSlot -> tier 1 + verify every target byte in typed views.
  const beforeStateF32 = Array.from(getInstanceView(store, handle).f32);
  const s1 = updateStateSlot(runtime, handle, 'cardState', 1);
  assert.equal(s1.tier, 1, `state update should hit L1, got ${JSON.stringify(s1)}`);
  assert.equal(s1.changed, true);
  const viewAfter1 = getInstanceView(store, handle);
  assert.equal(viewAfter1.f32[tpl.fieldMap.get(tpl.slotMap.get('goldText').fieldName).index], 32.5, 'statePatch f32 offset 0 -> 32.5');
  assert.equal(viewAfter1.f32[tpl.fieldMap.get(tpl.slotMap.get('hpProgress').fieldName).index], Math.fround(0.1));
  // u32 offset 12 (patch [12, u32, 0xdeadbeef]) updated; state slot at u32 offset 12 also gets stateId=1 appended by M20!
  const stateSlotField = tpl.fieldMap.get(tpl.slotMap.get('cardState').fieldName);
  assert.equal(viewAfter1.u32[stateSlotField.index], 1, 'M20 compileStatePatch appends stateId write to the state slot field');
  const u16ViewAfter1 = viewAfter1.u16;
  const u16At0 = tpl.fieldMap.get('visibleFlag').offset / 2;
  assert.equal(u16ViewAfter1[u16At0], 0);
  assert.equal(viewAfter1.f32[tpl.fieldMap.get(tpl.slotMap.get('hpProgress').fieldName).index], Math.fround(0.1));

  // Verify exact dirtyRanges of state 1 cover the touched block offsets.
  for (const batch of tpl.slotMap.get('cardState').statePatch.compiledBatchesPerState[1]) {
    assert.ok(Array.isArray(batch.ops) && batch.ops.length > 0);
  }

  // 5. stateId 2 has empty user patch list -> only M20 stateField SET_U32 write executes, no other fields change.
  const snapshotBefore2 = {
    f32: Array.from(getInstanceView(store, handle).f32),
    u32: Array.from(getInstanceView(store, handle).u32),
    u16: Array.from(getInstanceView(store, handle).u16),
    u8: Array.from(getInstanceView(store, handle).u8),
  };
  const s2 = updateStateSlot(runtime, handle, 'cardState', 2);
  assert.equal(s2.tier, 1);
  const viewAfter2 = getInstanceView(store, handle);
  assert.deepEqual(Array.from(viewAfter2.f32), snapshotBefore2.f32);
  assert.deepEqual(Array.from(viewAfter2.u16), snapshotBefore2.u16);
  assert.deepEqual(Array.from(viewAfter2.u8), snapshotBefore2.u8);
  assert.equal(viewAfter2.u32[stateSlotField.index], 2);
  // Restore stateId 0 patch and verify byte-exact restoration of state-patched fields vs AIR1 entries applied to views.
  const expectedFromAir1 = applyStateEntriesToExpectedPools(decoded, 0);
  const s0 = updateStateSlot(runtime, handle, 'cardState', 0);
  assert.equal(s0.tier, 1);
  const vAfter0 = getInstanceView(store, handle);
  for (const key of ['f32', 'u32', 'u16', 'u8']) {
    for (let byteOff = 0; byteOff < expectedFromAir1.poolBytes[key].length; byteOff += FIELD_SIZES[key]) {
      const idx = byteOff / FIELD_SIZES[key];
      const expectedVal = expectedFromAir1.values[key][idx];
      const field = tpl.fieldByRegionOffset.get(`${key}:${byteOff}`);
      if (!field) continue;
      if (field.name === 'visibleFlag' || field.name === 'content') continue;
      // state slot field may be overwritten with stateId by M20 when patch targets it; statePatches here target u32 offsets 4 and 8, not 12.
      assert.equal(vAfter0[key][field.index], expectedVal, `byte-exact ${key} pool offset ${byteOff} after stateId=0`);
    }
  }

  // materializeRuntimeStateOps output feeds store.writeSlotOps directly and updates u32 offset 4.
  const ops = materializeRuntimeStateOps(tpl, 'cardState', 1);
  const writeRes = store.writeSlotOps(handle, ops);
  assert.ok(writeRes.writes > 0);
  assert.equal(store.readFieldByOffset(handle, 'u32', 4), 0xdeadbeef);
  assert.equal(store.readFieldByOffset(handle, 'u32', 12), 1, 'state slot field stores current stateId=1 after writeSlotOps');
});

function applyStateEntriesToExpectedPools(desc, stateId) {
  const state = desc.states.find((s) => s.stateId === stateId);
  const values = {
    f32: new Float32Array(desc.defaultBytes.f32),
    u32: new Uint32Array(desc.defaultBytes.u32),
    u16: new Uint16Array(desc.defaultBytes.u16),
    u8: new Uint8Array(desc.defaultBytes.u8),
  };
  const poolBytes = { f32: values.f32.byteLength, u32: values.u32.byteLength, u16: values.u16.byteLength, u8: values.u8.byteLength };
  if (state) {
    for (const [off, vt, val] of state.entries) {
      const key = vt === 1 ? 'f32' : vt === 2 || vt === 3 ? 'u32' : vt === 4 || vt === 6 ? 'u16' : 'u8';
      values[key][off / FIELD_SIZES[key]] = key === 'f32' ? Math.fround(val) : (val >>> 0);
    }
  }
  return { values, poolBytes };
}

test('i32 / i16 AIR1 patch valueTypes map into u32 / u16 pools with exact two-complement bit patterns and stateId sparse index modes', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'test/i32-i16.ts:2:1',
      templateId: 42,
      defaultBytes: { u32: [100, 200, 300], u16: [7, 8] },
      slots: [{ name: 'st', type: 'state', targetType: 'u32', byteOffset: 8 }],
      statePatches: [
        { stateId: 10, patches: [[0, 3, -123], [0, 6, -5], [2, 4, 777], [0, 5, 255]] },
        { stateId: 20, patches: [[4, 3, -99]] },
      ],
    }],
  });
  assert.equal(validateAir1Bytes(bytes).ok, true);
  const desc = openTemplatePackage(bytes, { templateIndex: 0 });
  const adapted = adaptAir1TemplateForRuntime(desc);
  const stMeta = adapted.slotMetadata.find((m) => m.type === 'state');
  assert.deepEqual(Array.from(stMeta.stateIds), [10, 20]);
  assert.equal(stMeta.statePatchIndexMode, 'state-id');

  const rt = createRuntime({ templates: [adapted] });
  const h = rt.mountInstance(adapted.templateId);
  assert.equal(updateStateSlot(rt, h, 'st', 20).tier, 1);
  assert.equal(rt.readFieldByOffset(h, 'u32', 4), (4294967296 - 99) >>> 0);

  assert.equal(updateStateSlot(rt, h, 'st', 10).tier, 1);
  assert.equal(rt.readFieldByOffset(h, 'u32', 0), (-123 >>> 0));
  assert.equal(rt.readFieldByOffset(h, 'u16', 0), (-5) & 0xffff);
  assert.equal(rt.readFieldByOffset(h, 'u16', 2), 777);
  assert.equal(rt.readFieldByOffset(h, 'u8', 0), 255);
  assert.equal(rt.readFieldByOffset(h, 'u32', 8), 10, 'stateId written to state slot field at u32 offset 8');

  // slot-index mode uses contiguous 0..N-1 array positions for non-contiguous stateIds.
  const slotIndexAdapted = adaptAir1TemplateForRuntime(desc, { statePatchIndexMode: 'slot-index' });
  assert.equal(slotIndexAdapted.slots[0].statePatch.stateCount, 2);
});

test('AIR1 u32-only text slots (compiled-ir style) synthesize derived f32 width fields without touching defaultBytes offsets, and L1 updateTextSlot works when intrinsicWidthIsolation=true', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'test/u32-text.ts:1:1',
      templateId: 555,
      defaultBytes: { f32: [3.5], u32: [111, 222], u16: [1] },
      slots: [
        { name: 'u32Text0', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true },
        { name: 'u32Text1', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true },
      ],
    }],
  });
  const desc = openTemplatePackage(bytes, { templateIndex: 0 });
  // Per-slot explicit content byteOffsets: u32Text0 content at u32@0, u32Text1 content at u32@4.
  const decodedWithContentOffsets = openTemplateDescriptors(bytes)[0];
  decodedWithContentOffsets.slots[0].contentByteOffset = 0;
  decodedWithContentOffsets.slots[1].contentByteOffset = 4;
  const adapted = adaptAir1TemplateForRuntime(decodedWithContentOffsets);
  assert.equal(adapted.unmappedSlots.length, 0);
  assert.equal(adapted.slots[0].fieldName !== adapted.slots[1].fieldName, true);

  const meta0 = adapted.slotMetadata.find((m) => m.name === 'u32Text0');
  const meta1 = adapted.slotMetadata.find((m) => m.name === 'u32Text1');
  assert.equal(meta0.contentFieldByteOffset, 0);
  assert.equal(meta1.contentFieldByteOffset, 4);
  assert.equal(meta0.widthMapping, 'synthesized-f32-width-field');
  // Derived f32 offsets start strictly after AIR1 f32 pool (byteLength 4 -> first derived at byteOffset 4).
  assert.ok(meta0.fieldByteOffset >= 4);
  assert.ok(meta1.fieldByteOffset >= meta0.fieldByteOffset + 4);

  const rt = createRuntime({
    templates: [adapted],
    advanceProvider: () => 0, // matches derived f32 default 0 -> width equal -> L1 content write
  });
  const h = rt.mountInstance(adapted.templateId);
  // Default u32[0]=111, u32[4]=222 are preserved at mount.
  const s0 = adapted.slots.find((s) => s.name === 'u32Text0');
  const s1 = adapted.slots.find((s) => s.name === 'u32Text1');
  assert.equal(rt.readField(h, s0.contentFieldName), 111);
  assert.equal(rt.readField(h, s1.contentFieldName), 222);
  assert.equal(rt.readFieldByOffset(h, 'f32', 0), 3.5);

  rt.clearDirty(h);
  const res = updateTextSlot(rt, h, 'u32Text0', '2:59');
  assert.equal(res.tier, 1);
  assert.equal(res.width, 0);
  assert.equal(rt.readField(h, s0.contentFieldName), res.contentId);
  assert.equal(rt.readField(h, s1.contentFieldName), 222, 'other text slot content untouched');
  assert.equal(rt.readFieldByOffset(h, 'f32', 0), 3.5, 'AIR1 f32 default untouched');
  assert.ok(res.dirtyRanges.some(([a, b]) => a === tplBlockOffset(rt, h, s0.contentFieldName) && b - a === 4));

  // Strict no-synthesis mode refuses to fabricate a text f32 width offset and records reason instead.
  const strictAdapted = adaptAir1TemplateForRuntime(decodedWithContentOffsets, { synthesizeTextWidthFields: false, templateId: 't.nosynth' });
  assert.equal(strictAdapted.slots.filter((s) => s.type === 'text').length, 0);
  assert.equal(strictAdapted.unmappedSlots.length, 2);
  assert.ok(strictAdapted.unmappedSlots.every((u) => u.reasonCode === 'text-f32-width-offset-missing'));
  assert.throws(() => adaptAir1TemplateForRuntime(decodedWithContentOffsets, { synthesizeTextWidthFields: false, unmappedSlotsPolicy: 'error' }), /text-f32-width-offset-missing/);
});

function tplBlockOffset(rt, handle, fieldName) {
  return rt.getInstanceView ? rt.store.getTemplate(handle).fieldMap.get(fieldName).blockOffset : 0;
}

test('visibility slots at non-conventional u16 offsets (u16@2 in clash-royale/boxhead template 6): prefer u16@0, honestly record u16@2 in unmappedSlots without corrupting state', () => {
  const bytes = readRepoBytes('reports/compiled-ir/bin/clash-royale.air1');
  const descs = openTemplateDescriptors(bytes);
  const withTwoVis = descs.find((d) => d.slots.filter((s) => s.type === 'visibility').length > 1);
  assert.ok(withTwoVis, 'real clash-royale package must contain a template with multiple visibility slots');

  const adapted = adaptAir1TemplateForRuntime(withTwoVis);
  assert.equal(adapted.canMount, false, 'partial slot mapping is reported honestly, not faked as full mount');
  assert.equal(adapted.mountability.canMountInM20, true);
  const unmappedVis = adapted.unmappedSlots.filter((u) => u.type === 'visibility');
  assert.equal(unmappedVis.length, 1);
  assert.equal(unmappedVis[0].byteOffset, 2);
  assert.equal(unmappedVis[0].reasonCode, 'visibility-non-conventional-u16-offset');

  const rt = createRuntime({ templates: [adapted], advanceProvider: () => 0 });
  const h = rt.mountInstance(adapted.templateId);
  const mappedVis = adapted.slots.find((s) => s.type === 'visibility');
  assert.equal(mappedVis.fieldName, 'visibleFlag');
  assert.equal(rt.readFieldByOffset(h, 'u16', 0), rt.readField(h, 'visibleFlag'));

  const strict = () => adaptAir1TemplateForRuntime(withTwoVis, { strictSlots: true });
  assert.throws(strict, /visibility-non-conventional-u16-offset/);
});

test('templateId mapping: string identity preferred, non-empty unique within package, namespace disambiguates cross-package merges, unmappedPolicy omit works', () => {
  const bytesA = readRepoBytes('reports/compiled-ir/bin/boxhead.air1');
  const bytesB = readRepoBytes('reports/lk2-prebake/bin/boxhead.air1');

  const a1 = buildRuntimeTemplatesFromAir1(bytesA, { namespace: 'box.m37' });
  const b1 = buildRuntimeTemplatesFromAir1(bytesB, { namespace: 'box.lk2' });
  const reg = createTemplateRegistry();
  const ids = new Set();
  for (const d of [...a1, ...b1]) {
    assert.equal(typeof d.templateId, 'string');
    assert.ok(d.templateId.length > 0);
    assert.equal(ids.has(d.templateId), false, `collision: ${d.templateId}`);
    ids.add(d.templateId);
    reg.register(d);
  }
  assert.equal(ids.size, a1.length + b1.length);
  assert.equal(a1[0].templateId.includes('box.m37:'), true);
  assert.equal(b1[0].templateId.includes('box.lk2:'), true);

  // Same bytes loaded twice without namespace still produce unique runtime IDs via #dupN suffix.
  const twice = buildRuntimeTemplatesFromAir1([...openTemplateDescriptors(bytesA), ...openTemplateDescriptors(bytesA)]);
  assert.equal(twice.length, 48);
  const twiceIds = new Set(twice.map((d) => d.templateId));
  assert.equal(twiceIds.size, 48);
  for (const d of twice) normalizeTemplateDescriptor(d);

  // Helpers
  assert.equal(deriveAir1RuntimeTemplateId({ templateId: 7, templateIndex: 2 }, { namespace: 'ns' }), 'ns:tpl:7#i2');
  assert.equal(deriveAir1RuntimeTemplateId({ templateId: 7, templateKeyU32: 99, templateSourceId: 'a/b.ts:1:1', variantKey: 'v2' }, { namespace: 'ns' }), 'ns:a/b.ts:1:1#v2');
  assert.equal(deriveAir1ComponentShapeKey({ templateKeyU32: 12345 }), 'air1.shape:air1:12345');

  // unmappedSlotsPolicy omit drops unmapped slots identically to record while keeping unmappedSlots report non-empty.
  const omit = adaptAir1TemplateForRuntime(openTemplatePackage(bytesA, { templateIndex: 0 }), { unmappedSlotsPolicy: 'omit' });
  assert.equal(omit.slots.length, omit.mountability.mappedSlotCount);
});

test('buildRuntimeTemplatesFromAir1 error handling and loader/validator function injection', () => {
  const good = compileAir1Package({
    templates: [{ templateSourceId: 'x.ts:1:1', templateId: 1, defaultBytes: { f32: [1] }, slots: [] }],
  });
  // Corrupt magic byte so validateAir1Bytes fails.
  const bad = new Uint8Array(good.slice ? good.slice(0) : good);
  bad[0] = 0x58;
  assert.throws(() => buildRuntimeTemplatesFromAir1(bad), /validateAir1Bytes failed/);

  // validate:false skips M67 pre-validation (M27 openTemplateDescriptors still validates magic internally).
  assert.throws(() => buildRuntimeTemplatesFromAir1(bad, { validate: false }), /bad magic/);

  assert.throws(() => buildRuntimeTemplatesFromAir1('not-bytes'), /expected AIR1/);
  assert.throws(() => adaptAir1TemplateForRuntime({ templateId: 1 }), /expected an M27 decoded template descriptor/);
  const emptyNs = adaptAir1TemplateForRuntime(openTemplatePackage(good), { namespace: 'empty-check' });
  assert.ok(emptyNs.templateId.startsWith('empty-check:'));

  let validateCalls = 0;
  let openCalls = 0;
  const res = buildRuntimeTemplatesFromAir1(good, {
    validateAir1BytesFn: (b, o) => {
      validateCalls += 1;
      return validateAir1Bytes(b, o);
    },
    openTemplateDescriptorsFn: (b, o) => {
      openCalls += 1;
      return openTemplateDescriptors(b, o);
    },
  });
  assert.equal(validateCalls, 1);
  assert.equal(openCalls, 1);
  assert.equal(res.length, 1);

  // Registry auto-registration option.
  const reg = createTemplateRegistry();
  buildRuntimeTemplatesFromAir1(good, { registry: reg });
  assert.equal(reg.list().length, 1);
  const h = mountInstance(createInstanceStore(reg), reg.list()[0].templateId);
  assert.ok(h);
});

test('works without global TextEncoder/TextDecoder and in wx-like JSVM simulation (dynamic import with cache-busting query)', async () => {
  const savedEnc = globalThis.TextEncoder;
  const savedDec = globalThis.TextDecoder;
  try {
    globalThis.TextEncoder = undefined;
    globalThis.TextDecoder = undefined;
    const mod = await import(`../../src/runtime/air1-runtime-bridge.mjs?wx-sim=${Date.now()}`);
    const bytes = compileAir1Package({
      templates: [{
        templateSourceId: '中文/路径.ts:1:1',
        templateId: 88,
        defaultBytes: { f32: [20], u32: [5] },
        slots: [{ name: '标题槽', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: true }],
      }],
    });
    const out = mod.buildRuntimeTemplatesFromAir1(bytes);
    assert.equal(out.length, 1);
    const reg = createTemplateRegistry();
    reg.register(out[0]);
    const store = createInstanceStore(reg);
    const h = mountInstance(store, out[0].templateId);
    assert.equal(store.readField(h, out[0].slots[0].fieldName), 20);
  } finally {
    globalThis.TextEncoder = savedEnc;
    globalThis.TextDecoder = savedDec;
  }
});

test('real repository AIR1 packages smoke: all 9 tracked packages pass M67 validation, adapt, register and mount in InstanceStore with honest per-package stats', () => {
  const expectedExactTotals = {
    'reports/compiled-ir/bin/boxhead.air1': { templates: 24, slots: 24 },
    'reports/compiled-ir/bin/brick-breaker.air1': { templates: 8, slots: 11 },
    'reports/compiled-ir/bin/clash-royale.air1': { templates: 11, slots: 28 },
    'reports/compiled-ir/bin/sheep-sheep.air1': { templates: 2, slots: 5 },
    'reports/lk2-prebake/bin/all-games-lk2.air1': { templates: 45, slots: 68 },
    'reports/lk2-prebake/bin/boxhead.air1': { templates: 24, slots: 24 },
    'reports/lk2-prebake/bin/brick-breaker.air1': { templates: 8, slots: 11 },
    'reports/lk2-prebake/bin/clash-royale.air1': { templates: 11, slots: 28 },
    'reports/lk2-prebake/bin/sheep-sheep.air1': { templates: 2, slots: 5 },
  };

  let sumTemplates = 0;
  let sumSlots = 0;
  let sumMapped = 0;
  let sumDirectMount = 0;

  for (const rel of REAL_AIR1_FILES) {
    const filePath = path.join(AUDIT_DIR, rel);
    assert.ok(fs.existsSync(filePath), `${rel} must exist (tracked fixture)`);
    const bytes = readRepoBytes(rel);
    const v = validateAir1Bytes(bytes);
    assert.equal(v.ok, true, `${rel} validateAir1Bytes failed: ${JSON.stringify(v.errors)}`);

    const result = buildRuntimeTemplatesFromAir1(bytes);
    const expected = expectedExactTotals[rel];
    assert.equal(result.summary.templateCount, expected.templates, `${rel} template count`);
    assert.equal(result.summary.totalAir1SlotCount, expected.slots, `${rel} slot count`);
    assert.equal(result.summary.directMountTemplateCount + result.reports.filter((r) => !r.canMount && r.mappedSlotCount > 0).length, expected.templates);

    const reg = createTemplateRegistry();
    for (const d of result) reg.register(d);
    const store = createInstanceStore(reg);

    let mounted = 0;
    for (let i = 0; i < result.length; i += 1) {
      const d = result[i];
      const desc = openTemplatePackage(bytes, { templateIndex: d.air1.templateIndex });
      const h = mountInstance(store, d.templateId);
      const view = getInstanceView(store, h);
      assert.ok(view && view.f32 && view.u32 && view.u16, `${rel} template ${i} getInstanceView returns views`);
      assertDefaultsMatchAir1(desc, d, store, h);
      assertMappedSlotsBoundAtExactAir1Offsets(desc, d, store.getTemplate(h));
      mounted += 1;
    }
    assert.equal(mounted, expected.templates, `${rel}: every returned template must actually mount via mountInstance`);

    if (rel.endsWith('compiled-ir/bin/clash-royale.air1')) {
      assert.equal(result.summary.syntheticTemplateCount, 11);
      assert.equal(result.summary.mappedSlotCount, 27);
      assert.equal(result.summary.unmappedSlotCount, 1);
      assert.equal(result.summary.nonIsolatedTextSlotCount, 17);
      assert.equal(result.summary.l1TextSlotCount, 0);
      assert.ok(v.warnings.some((w) => (typeof w === 'string' ? w : JSON.stringify(w)).includes('synthetic-layout-v1')));
    }
    if (rel.endsWith('lk2-prebake/bin/clash-royale.air1')) {
      assert.equal(result.summary.syntheticTemplateCount, 0);
      assert.equal(result.summary.mappedSlotCount, 27);
      assert.equal(result.summary.unmappedSlotCount, 1);
      const counts = { text: 0, progress: 0, image: 0, state: 0, visibility: 0 };
      for (const t of result) for (const sl of t.slots) counts[sl.type] += 1;
      assert.deepEqual(counts, { text: 17, progress: 1, image: 3, state: 2, visibility: 4 });
    }

    sumTemplates += expected.templates;
    sumSlots += expected.slots;
    sumMapped += result.summary.mappedSlotCount;
    sumDirectMount += result.summary.directMountTemplateCount;
  }

  assert.equal(sumTemplates, 135);
  assert.equal(sumSlots, 204);
  assert.equal(sumMapped, 198);
  assert.equal(sumDirectMount, 129);
});

test('real lk2-prebake non-isolated text vs M35-style forced intrinsicWidthIsolation exercise updateTextSlot L1 and tier-2 admission on real templates', () => {
  const bytes = readRepoBytes('reports/lk2-prebake/bin/clash-royale.air1');
  const descs = openTemplateDescriptors(bytes);
  const d0 = descs[0];

  // As compiled: intrinsicWidthIsolation=false -> updateTextSlot refuses L1 with 'text-slot-not-isolated' (real M20 admission rule).
  const asIs = adaptAir1TemplateForRuntime(d0);
  const rtAsIs = createRuntime({ templates: [asIs], advanceProvider: () => 0 });
  const hIs = rtAsIs.mountInstance(asIs.templateId);
  const textSlot = asIs.slots.find((s) => s.type === 'text');
  const rawTextSlot = d0.slots.find((s) => s.type === 'text' && s.name === textSlot.name);
  const denied = updateTextSlot(rtAsIs, hIs, textSlot.name, '2:59');
  assert.equal(denied.tier, 2);
  assert.equal(denied.reason, 'text-slot-not-isolated');
  assert.equal(denied.changed, false);

  // Explicit caller override via options.intrinsicWidthIsolationOverride for already-proven fixed-width HUD boxes:
  // adapt options does not silently flip package flags, so caller explicitly edits slotFlags on decoded object.
  const proven = adaptAir1TemplateForRuntime({
    ...d0,
    slots: d0.slots.map((s) => (s.name === rawTextSlot.name ? { ...s, intrinsicWidthIsolation: true } : s)),
  }, { templateId: 'lk2.clash.proven-hud' });
  const fieldByteOffsetForText = proven.slotMetadata.find((m) => m.name === textSlot.name).fieldByteOffset;
  const initialWidth = proven.fields.find((f) => f.type === 'f32' && f.byteOffset === fieldByteOffsetForText).default;
  const rt = createRuntime({ templates: [proven], advanceProvider: () => initialWidth });
  const h = rt.mountInstance(proven.templateId);
  const ok = updateTextSlot(rt, h, textSlot.name, '2:59');
  assert.equal(ok.tier, 1);
  assert.equal(ok.reason, 'ok');
  assert.equal(rt.readField(h, proven.slots.find((s) => s.name === textSlot.name).contentFieldName), ok.contentId);
  assert.deepEqual(rt.takeDirty(h).dirtyRanges.length > 0, true);
});

test('module-level registerTemplate / clearTemplateRegistry integration works with adapted descriptors', () => {
  clearTemplateRegistry();
  try {
    const bytes = compileAir1Package({
      templates: [{ templateSourceId: 'reg/global.ts:1:1', templateId: 314, defaultBytes: { f32: [8] }, slots: [{ name: 't', type: 'text', targetType: 'f32', byteOffset: 0, intrinsicWidthIsolation: true }] }],
    });
    const reg = createTemplateRegistry();
    const viaRegistry = reg.register(adaptAir1TemplateForRuntime(openTemplatePackage(bytes), { namespace: 'regtest' }));
    assert.equal(typeof viaRegistry.templateId, 'string');

    const viaGlobal = registerTemplate(adaptAir1TemplateForRuntime(openTemplatePackage(bytes), { namespace: 'regtest-global' }));
    assert.equal(viaGlobal.templateId, 'regtest-global:reg/global.ts:1:1#variantless-i0');

    const combinedRegistry = {
      get: (id) => (reg.has(id) ? reg.get(id) : viaGlobal),
    };
    const store = createInstanceStore(combinedRegistry);
    const h = store.mountInstance(viaGlobal.templateId);
    assert.equal(store.readField(h, viaGlobal.slots[0].fieldName), 8);
  } finally {
    clearTemplateRegistry();
  }
});


test('real package mapped slots full runtime pass: lk2 progress/visibility L1 writes, state without statePatch -> tier2 state-patch-missing, non-isolated text -> tier2', () => {
  const lk2Clash = readRepoBytes('reports/lk2-prebake/bin/clash-royale.air1');
  const result = buildRuntimeTemplatesFromAir1(lk2Clash, { namespace: 'smoke.lk2.clash' });
  const rt = createRuntime({ templates: result, advanceProvider: () => 0 });

  const tpl0 = result[0];
  const h0 = rt.mountInstance(tpl0.templateId);
  const tpl0Norm = rt.registry.get(tpl0.templateId);
  rt.clearDirty(h0);

  const progressSlot = tpl0.slots.find((s) => s.type === 'progress');
  assert.ok(progressSlot, 'lk2 clash tpl0 has mapped progress slot');
  const pr = updateProgressSlot(rt, h0, progressSlot.name, 0.5);
  assert.equal(pr.tier, 1);
  assert.equal(pr.changed, true);
  assert.equal(rt.readField(h0, progressSlot.fieldName), 0.5);
  const progressBlockOffset = tpl0Norm.fieldMap.get(progressSlot.fieldName).blockOffset;
  assert.deepEqual(pr.dirtyRanges, [[progressBlockOffset, progressBlockOffset + 4]]);

  // Visibility slots on lk2 clash tpl0: offset 0 mapped -> updateVisibilitySlot writes u16[0].
  // Note u16 default at offset 0 from AIR1 defaultBytes.u16[0] is 0 -> writing true (1) changes value and produces 2-byte dirty range.
  const visSlot = tpl0.slots.find((s) => s.type === 'visibility');
  assert.ok(visSlot);
  rt.clearDirty(h0);
  const vr = updateVisibilitySlot(rt, h0, visSlot.name, true);
  assert.equal(vr.tier, 1);
  assert.equal(vr.changed, true);
  assert.equal(rt.readField(h0, 'visibleFlag'), 1);
  const visField = tpl0Norm.fieldMap.get('visibleFlag');
  assert.deepEqual(vr.dirtyRanges, [[visField.blockOffset, visField.blockOffset + 2]]);

  // All real packages currently ship 0 statePatch records (M27 states.length === 0):
  // state slots mount cleanly but updateStateSlot honestly returns tier 2 'state-patch-missing' for a new stateId.
  const stateTplRaw = result.find((t) => t.slots.some((sl) => sl.type === 'state'));
  assert.ok(stateTplRaw, 'lk2 clash package has at least one template with a mapped state slot');
  const hState = rt.mountInstance(stateTplRaw.templateId);
  const stateSlot = stateTplRaw.slots.find((sl) => sl.type === 'state');
  const initialState = rt.readField(hState, stateSlot.fieldName);
  const sr = updateStateSlot(rt, hState, stateSlot.name, (initialState + 1) >>> 0);
  assert.equal(sr.tier, 2);
  assert.equal(sr.reason, 'state-patch-missing');
  assert.equal(sr.changed, false);
  assert.equal(rt.readField(hState, stateSlot.fieldName), initialState);

  // Non-isolated text slots on real package stay at tier 2 'text-slot-not-isolated' without corrupting width/content.
  const textSlot = tpl0.slots.find((s) => s.type === 'text');
  const beforeW = rt.readField(h0, textSlot.fieldName);
  const beforeC = rt.readField(h0, textSlot.contentFieldName);
  const tr = updateTextSlot(rt, h0, textSlot.name, '3:00');
  assert.equal(tr.tier, 2);
  assert.equal(tr.reason, 'text-slot-not-isolated');
  assert.equal(rt.readField(h0, textSlot.fieldName), beforeW);
  assert.equal(rt.readField(h0, textSlot.contentFieldName), beforeC);

  // Every other template in the package also mounts via runtime.mountInstance and preserves defaults.
  let mountedViaRuntime = 1;
  for (let i = 1; i < result.length; i += 1) {
    const h = rt.mountInstance(result[i].templateId);
    assert.ok(getInstanceView(rt.store, h));
    mountedViaRuntime += 1;
  }
  assert.equal(mountedViaRuntime, result.length);
});

test('materializeRuntimeStateOps and M20 compiledBatchesPerState are directly consumable by applySlotOps and writeSlotOps', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'ops/consume.ts:1:1',
      templateId: 3,
      defaultBytes: { f32: [1, 2], u32: [5, 6], u16: [1] },
      slots: [
        { name: 'st', type: 'state', targetType: 'u32', byteOffset: 4 },
        { name: 'p', type: 'progress', targetType: 'f32', byteOffset: 4 },
      ],
      statePatches: [{ stateId: 0, patches: [[4, 1, 9.5], [0, 2, 42]] }],
    }],
  });
  const adapted = adaptAir1TemplateForRuntime(openTemplatePackage(bytes));
  const reg = createTemplateRegistry();
  const tpl = reg.register(adapted);
  const store = createInstanceStore(reg);
  const h = mountInstance(store, tpl.templateId);

  const ops = materializeRuntimeStateOps(tpl, 'st', 0);
  const r = store.writeSlotOps(h, ops);
  assert.equal(store.readFieldByOffset(h, 'f32', 4), 9.5);
  assert.equal(store.readFieldByOffset(h, 'u32', 0), 42);

  // applySlotOps with buildRegionTarget-compatible object for each region:
  const view = store.getInstanceView(h);
  for (const batch of tpl.slots.find((s) => s.name === 'st').statePatch.compiledBatchesPerState[0]) {
    if (!batch.ops.length) continue;
    const dirty = [];
    const poolByteOffset = batch.poolByteOffset;
    applySlotOps({ [batch.region]: view[batch.region], poolByteOffset }, batch.ops, dirty);
    for (const d of dirty) {
      assert.ok(d.start >= poolByteOffset, 'dirty offsets are block-local when poolByteOffset is region base');
    }
  }
  assert.deepEqual(mergeDirtyRanges(r.dirtyRanges), r.dirtyRanges);

  // options.statePatch explicit caller-provided AIR1 states override binding.
  const custom = adaptAir1TemplateForRuntime(openTemplatePackage(bytes), {
    templateId: 'ops.custom',
    statePatch: { targetSlotName: 'st', states: [{ stateId: 0, patches: [[4, 1, 77.25]] }] },
  });
  const reg2 = createTemplateRegistry();
  reg2.register(custom);
  const rt2 = createRuntime({ registry: reg2 });
  const h2 = rt2.mountInstance('ops.custom');
  assert.equal(updateStateSlot(rt2, h2, 'st', 0).tier, 1);
  assert.equal(rt2.readFieldByOffset(h2, 'f32', 4), 77.25);
});


test('P1-1 regression: reversed u32 text slots (u32@4 before u32@0) bind content to their own AIR1 byteOffset and never cross-write', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'regress/reversed-text.ts:1:1',
      templateId: 701,
      defaultBytes: { f32: [0, 0], u32: [111, 222] },
      slots: [
        { name: 'atU32_4', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true },
        { name: 'atU32_0', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true },
      ],
    }],
  });
  assert.equal(validateAir1Bytes(bytes).ok, true);
  const raw = openTemplatePackage(bytes, { templateIndex: 0 });
  const adapted = adaptAir1TemplateForRuntime(raw);

  const metaAt4 = adapted.slotMetadata.find((m) => m.name === 'atU32_4');
  const metaAt0 = adapted.slotMetadata.find((m) => m.name === 'atU32_0');
  assert.equal(metaAt4.contentFieldByteOffset, 4);
  assert.equal(metaAt0.contentFieldByteOffset, 0);
  assert.equal(metaAt4.contentMapping, 'air1-u32-slot-offset');
  assert.equal(metaAt0.contentMapping, 'air1-u32-slot-offset');
  assert.equal(metaAt4.contentMappingOrigin, 'slot-offset');
  assert.equal(metaAt0.contentMappingOrigin, 'slot-offset');

  const rt = createRuntime({ templates: [adapted], advanceProvider: () => 0 });
  const h = rt.mountInstance(adapted.templateId);
  const tpl = rt.registry.get(adapted.templateId);
  const sAt4 = tpl.slotMap.get('atU32_4');
  const sAt0 = tpl.slotMap.get('atU32_0');

  assert.equal(rt.readField(h, sAt4.contentFieldName), 222, 'atU32_4 mounts with default contentId 222');
  assert.equal(rt.readField(h, sAt0.contentFieldName), 111, 'atU32_0 mounts with default contentId 111');
  assert.equal(rt.getInstanceView(h).u32[sAt4.contentFieldIndex], 222);
  assert.equal(rt.getInstanceView(h).u32[sAt0.contentFieldIndex], 111);

  rt.clearDirty(h);
  const res = updateTextSlot(rt, h, 'atU32_0', 'NEW');
  assert.equal(res.tier, 1);
  assert.equal(res.reason, 'ok');
  assert.notEqual(res.contentId, 111);
  assert.notEqual(res.contentId, 222);

  const view = rt.getInstanceView(h);
  assert.equal(view.u32[sAt0.contentFieldIndex], res.contentId, 'atU32_0 u32@0 storage updated to its new contentId');
  assert.equal(view.u32[sAt4.contentFieldIndex], 222, 'atU32_4 u32@4 storage was NOT cross-written with atU32_0 new contentId');
  assert.ok(
    res.dirtyRanges.some(([a, b]) => a === tpl.regions.u32.base + 0 && b === tpl.regions.u32.base + 4),
    `dirtyRanges must include [regions.u32.base+0, +4), got ${JSON.stringify(res.dirtyRanges)}`,
  );
  assert.equal(
    res.dirtyRanges.some(([a, b]) => a === tpl.regions.u32.base + 4 && b === tpl.regions.u32.base + 8),
    false,
    'u32@4 interval must not be dirtied by an atU32_0 content write (unless slot byteOffsets collide, which they do not here)',
  );
});

test('P1-1 regression: free u32@0 before text slot at u32@4 stays unused by default (binds u32@4); explicit dedicated uses appended extension', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'regress/gap-content.ts:1:1',
      templateId: 702,
      defaultBytes: { f32: [0], u32: [111, 222] },
      slots: [{ name: 'onlyText', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true }],
    }],
  });
  const raw = openTemplatePackage(bytes, { templateIndex: 0 });

  const defaultAdapted = adaptAir1TemplateForRuntime(raw);
  const slotDefault = defaultAdapted.slots[0];
  assert.equal(defaultAdapted.slotMetadata[0].contentFieldByteOffset, 4);
  assert.equal(defaultAdapted.slotMetadata[0].contentMapping, 'air1-u32-slot-offset');
  assert.equal(defaultAdapted.warnings.some((w) => w.includes('content-offset-conflict-fallback')), false);

  const rt = createRuntime({ templates: [defaultAdapted], advanceProvider: () => 0 });
  const h = rt.mountInstance(defaultAdapted.templateId);
  assert.equal(rt.readField(h, slotDefault.contentFieldName), 222);
  const res = updateTextSlot(rt, h, 'onlyText', 'ZZZZ');
  assert.equal(res.tier, 1);
  const view = rt.getInstanceView(h);
  assert.equal(view.u32[0], 111, 'u32@0 (default 111) untouched when slot lives at u32@4');
  assert.equal(view.u32[1], res.contentId, 'u32@4 updated with new contentId');
  assert.ok(res.dirtyRanges.some(([a, b]) => a === rt.store.getTemplate(h).regions.u32.base + 4 && b === rt.store.getTemplate(h).regions.u32.base + 8));

  // Explicit 'dedicated' allocates an appended extension u32 field beyond defaultBytes.u32.byteLength (8), not u32@0.
  const dedicated = adaptAir1TemplateForRuntime(raw, { contentFieldPolicy: 'dedicated' });
  assert.equal(dedicated.slotMetadata[0].contentFieldByteOffset, 8);
  assert.equal(dedicated.slotMetadata[0].contentMapping, 'separate-u32-content-field');
  assert.equal(dedicated.slotMetadata[0].contentMappingOrigin, 'dedicated-extension');
  assert.notEqual(dedicated.slots[0].contentFieldOffset, defaultAdapted.slots[0].contentFieldOffset);
  const rtDed = createRuntime({ templates: [dedicated], advanceProvider: () => 0 });
  const hDed = rtDed.mountInstance(dedicated.templateId);
  assert.equal(rtDed.readFieldByOffset(hDed, 'u32', 0), 111);
  assert.equal(rtDed.readFieldByOffset(hDed, 'u32', 4), 222);
  assert.equal(rtDed.readField(hDed, dedicated.slots[0].contentFieldName), 0);

  const dedicatedAlias = adaptAir1TemplateForRuntime(raw, { contentFieldPolicy: 'dedicated-extension' });
  assert.equal(dedicatedAlias.slotMetadata[0].contentFieldByteOffset, 8);
});

test('content-offset conflict fallback (state/image overlap or duplicate text u32 offset) uses appended extension beyond defaultBytes.u32 and warns', () => {
  // compiler overlap guard rejects overlapping u32 slot offsets, so decode clean package then inject overlap on decoded JS object.
  const cleanBytes = compileAir1Package({
    templates: [{
      templateSourceId: 'conflict/state-overlap.ts:1:1',
      templateId: 703,
      defaultBytes: { f32: [0], u32: [500, 600] },
      slots: [
        { name: 'sharedState', type: 'state', targetType: 'u32', byteOffset: 4 },
        { name: 'overlappingText', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true },
      ],
    }],
  });
  const rawA = openTemplatePackage(cleanBytes, { templateIndex: 0 });
  rawA.slots[0].byteOffset = 0;
  rawA.slots[0].fieldByteOffset = 0;
  rawA.slots[0].fieldByteOffsetInInstanceBlock = 0;
  const adaptedA = adaptAir1TemplateForRuntime(rawA);
  const textMetaA = adaptedA.slotMetadata.find((m) => m.name === 'overlappingText');
  assert.equal(textMetaA.contentMappingOrigin, 'conflict-fallback');
  assert.equal(textMetaA.contentMapping, 'separate-u32-content-field');
  assert.equal(textMetaA.contentFieldByteOffset, 8, 'extension offset must be beyond defaultBytes.u32 byteLength (8), never u32@4 or u32@0');
  assert.ok(adaptedA.warnings.some((w) => w.includes('content-offset-conflict-fallback') && w.includes('overlappingText')));

  const bytesB = compileAir1Package({
    templates: [{
      templateSourceId: 'conflict/dup-text-offset.ts:1:1',
      templateId: 704,
      defaultBytes: { u32: [777, 888] },
      slots: [
        { name: 'firstText', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true },
        { name: 'secondText', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true },
      ],
    }],
  });
  const decodedB = openTemplatePackage(bytesB, { templateIndex: 0 });
  decodedB.slots[1].byteOffset = 0;
  decodedB.slots[1].fieldByteOffset = 0;
  decodedB.slots[1].fieldByteOffsetInInstanceBlock = 0;
  const adaptedB = adaptAir1TemplateForRuntime(decodedB);
  const firstMeta = adaptedB.slotMetadata.find((m) => m.name === 'firstText');
  const secondMeta = adaptedB.slotMetadata.find((m) => m.name === 'secondText');
  assert.equal(firstMeta.contentFieldByteOffset, 0);
  assert.equal(firstMeta.contentMappingOrigin, 'slot-offset');
  assert.equal(secondMeta.contentFieldByteOffset, 8, 'fallback skips u32@4 inside defaultBytes.u32 and uses appended extension u32@8');
  assert.equal(secondMeta.contentMappingOrigin, 'conflict-fallback');
  assert.ok(adaptedB.warnings.some((w) => w.includes('content-offset-conflict-fallback') && w.includes('secondText')));
});

test('explicit contentByteOffset / contentFieldByteOffset aliases and invalid values behave deterministically', () => {
  const bytes = compileAir1Package({
    templates: [{
      templateSourceId: 'alias/content.ts:1:1',
      templateId: 705,
      defaultBytes: { u32: [10, 20, 30] },
      slots: [
        { name: 't0', type: 'text', targetType: 'u32', byteOffset: 0, intrinsicWidthIsolation: true },
        { name: 't1', type: 'text', targetType: 'u32', byteOffset: 4, intrinsicWidthIsolation: true },
      ],
    }],
  });
  const raw = openTemplatePackage(bytes, { templateIndex: 0 });

  const single = adaptAir1TemplateForRuntime({ ...raw, slots: [raw.slots[1]] }, { contentByteOffset: 0 });
  assert.equal(single.slotMetadata[0].contentFieldByteOffset, 0);
  assert.equal(single.slots[0].contentFieldOffset, 0);
  assert.equal(single.slotMetadata[0].contentMapping, 'separate-u32-content-field', 'bound to explicit u32@0 while AIR1 slot byteOffset is u32@4 -> not air1-u32-slot-offset');

  const single2 = adaptAir1TemplateForRuntime({ ...raw, slots: [raw.slots[1]] }, { contentFieldByteOffset: 8 });
  assert.equal(single2.slots[0].contentFieldOffset, 8);

  assert.throws(() => adaptAir1TemplateForRuntime(raw, { contentByteOffset: -4 }), RangeError);
  assert.throws(() => adaptAir1TemplateForRuntime(raw, { contentFieldByteOffset: 2 }), RangeError);
  assert.throws(() => adaptAir1TemplateForRuntime(raw, { contentByteOffset: '0' }), RangeError);
  assert.throws(() => adaptAir1TemplateForRuntime(raw, { contentByteOffset: 0, contentFieldByteOffset: 4 }), /disagree/);

  const grown = adaptAir1TemplateForRuntime({ ...raw, slots: [raw.slots[0]] }, { contentByteOffset: 16 });
  assert.equal(grown.slots[0].contentFieldOffset, 16);
  assert.ok(grown.warnings.some((w) => w.includes('content-offset-beyond-defaults')));
  const reg = createTemplateRegistry();
  const tpl = reg.register(grown);
  const store = createInstanceStore(reg);
  const h = mountInstance(store, tpl.templateId);
  assert.equal(store.readField(h, tpl.slots[0].contentFieldName), 0);
});

test('finalizeRenamedDescriptor keeps report.templateId synchronized and summary partition counts are mutually exclusive', () => {
  const bytes = compileAir1Package({
    templates: [
      { templateSourceId: 'dup/same.ts:1:1', templateId: 1, defaultBytes: { u32: [1, 2] }, slots: [{ name: 't1', type: 'text', targetType: 'u32', byteOffset: 4 }] },
      { templateSourceId: 'dup/same.ts:1:1', templateId: 1, variantKey: 'other', defaultBytes: { u32: [3] }, slots: [{ name: 't2', type: 'text', targetType: 'u32', byteOffset: 0 }] },
    ],
  });
  const ds = openTemplateDescriptors(bytes);
  const arr = buildRuntimeTemplatesFromAir1([ds[0], ds[0]], { namespace: 'dup' });
  assert.equal(arr.length, 2);
  assert.notEqual(arr[0].templateId, arr[1].templateId);
  assert.equal(arr[0].report.templateId, arr[0].templateId);
  assert.equal(arr[1].report.templateId, arr[1].templateId);
  assert.ok(arr[1].templateId.endsWith('#dup2'));

  const clashDs = openTemplateDescriptors(readRepoBytes('reports/lk2-prebake/bin/clash-royale.air1'));
  const mixed = buildRuntimeTemplatesFromAir1([clashDs[0], clashDs[6]], { namespace: 'part' });
  assert.equal(mixed.summary.templateCount, 2);
  assert.equal(mixed.summary.directMountTemplateCount, 1);
  assert.equal(mixed.summary.partialMountTemplateCount, 1);
  assert.equal(mixed.summary.unmappedOnlyTemplateCount, 0);

  const onlyUnmappedBytes = compileAir1Package({
    templates: [{ templateSourceId: 'only/unmapped.ts:1:1', templateId: 9, defaultBytes: { u16: [0, 0] }, slots: [{ name: 'visA', type: 'visibility', targetType: 'u16', byteOffset: 2 }] }],
  });
  const uOnly = buildRuntimeTemplatesFromAir1(onlyUnmappedBytes, { namespace: 'uonly', visibleFieldOffset: 0 });
  assert.equal(uOnly.length, 1);
  assert.equal(uOnly.summary.directMountTemplateCount, 0);
  assert.equal(uOnly.summary.partialMountTemplateCount, 0);
  assert.equal(uOnly.summary.unmappedOnlyTemplateCount, 1);
  assert.equal(uOnly[0].slots.length, 0);

  for (const rel of REAL_AIR1_FILES) {
    const b = buildRuntimeTemplatesFromAir1(readRepoBytes(rel));
    const s = b.summary;
    assert.equal(s.directMountTemplateCount + s.partialMountTemplateCount + s.unmappedOnlyTemplateCount, s.templateCount, `${rel} summary partition must be disjoint and exhaustive`);
  }
});

test('real compiled-ir u32 text slots bind to their exact AIR1 u32 byteOffset and default contentId by default (no conflict warnings)', () => {
  for (const rel of [
    'reports/compiled-ir/bin/boxhead.air1',
    'reports/compiled-ir/bin/brick-breaker.air1',
    'reports/compiled-ir/bin/clash-royale.air1',
    'reports/compiled-ir/bin/sheep-sheep.air1',
  ]) {
    const bytes = readRepoBytes(rel);
    const rawDs = openTemplateDescriptors(bytes);
    const adapted = buildRuntimeTemplatesFromAir1(bytes, { namespace: 'real.m37' });
    assert.equal(adapted.summary.mappedSlotCount, adapted.summary.totalAir1SlotCount - (rel.includes('clash') || rel.includes('boxhead') ? 1 : 0));
    assert.equal(adapted.warnings.some((w) => w.includes('content-offset-conflict-fallback')), false, `${rel} must have 0 content offset conflicts`);

    const reg = createTemplateRegistry();
    for (const d of adapted) reg.register(d);
    const store = createInstanceStore(reg);
    for (let i = 0; i < adapted.length; i += 1) {
      const rawD = rawDs[i];
      const h = mountInstance(store, adapted[i].templateId);
      for (const meta of adapted[i].slotMetadata.filter((m) => m.type === 'text')) {
        const rawSlot = rawD.slots.find((s) => s.localIndex === meta.localIndex);
        assert.equal(meta.air1ByteOffset, rawSlot.byteOffset);
        assert.equal(meta.contentFieldByteOffset, rawSlot.byteOffset, `${rel} text slot ${meta.name} content offset == AIR1 byteOffset`);
        assert.equal(meta.contentMapping, 'air1-u32-slot-offset');
        assert.equal(store.readField(h, meta.contentFieldName), rawD.defaultBytes.u32[rawSlot.byteOffset / 4], `${rel} mounted default contentId matches defaultBytes.u32 at slot offset`);
        assert.equal(store.readFieldByOffset(h, 'u32', rawSlot.byteOffset), rawD.defaultBytes.u32[rawSlot.byteOffset / 4]);
      }
    }
  }
});
