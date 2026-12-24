import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import {
  FORMAT_VERSION,
  MAGIC,
  openContainer,
  decodeStringPool,
  getString,
  FIXED_HEADER_SIZE,
  DIRECTORY_ENTRY_SIZE,
} from '../../src/ir/container.mjs';
import {
  PATCH_VALUE_TYPES,
  SET_F32,
  SET_U32,
  SET_VISIBLE,
  APPLY_STATE_PATCH,
  applySlotOps,
} from '../../src/ir/slots.mjs';
import {
  SEC_ENV_BIND,
  SEC_STRINGS,
  SEC_TEMPLATES,
  SEC_NODES,
  SEC_SLOTS,
  SEC_DRAW_PLAN,
  SEC_STATE_PATCH_DIR,
  SEC_STATE_PATCH_OPS,
  SEC_STYLE_POOL_F32,
  SEC_STYLE_POOL_U32,
  SEC_STYLE_POOL_U16,
  SEC_STYLE_POOL_U8,
  SEC_TEMPLATE_EXT,
  SEC_SLOT_META_EXT,
  SEC_STATE_META_EXT,
  SECTION_TYPES,
  SECTION_SCHEMA,
  DEFAULT_SCHEMA_HASH,
  DEFAULT_ENGINE_HASH,
  DEFAULT_FONT_PROFILE_HASH,
  SLOT_KIND,
  compileAir1Package,
  verifyCompiledPackage,
  roundTripDescriptorFromVerified,
} from '../../tools/compiler/compile-templates.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const COMPILER_DIR = path.join(AUDIT_DIR, 'tools', 'compiler');
const OWN_TEST_DIR = path.join(AUDIT_DIR, 'test', 'compiler');

function listMjsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir).slice().sort()) {
    const full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function assertThrowsCompile(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, `expected Error, got ${typeof err}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function sampleInput() {
  return {
    stringsExtra: ['ui/shared', 'emoji-🎮-ok'],
    hashes: {
      schemaHash: DEFAULT_SCHEMA_HASH,
      engineHash: DEFAULT_ENGINE_HASH,
      fontProfileHash: DEFAULT_FONT_PROFILE_HASH,
    },
    templates: [
      {
        templateSourceId: 'src/ui/card.ts:42:5',
        variantKey: 'hand',
        componentShapeKey: 'cs_test123',
        componentShapeSignature: 'root(div.a,span.b)',
        nodes: [
          { tag: 'div', parentLocalIndex: null, staticClasses: 'a' },
          { tag: 'span', parentLocalIndex: 0, staticClasses: 'b', childStartIndex: 1, childCount: 0 },
        ],
        nodeCount: 2,
        slots: [
          { name: 'textScore', kind: 'text', byteOffset: 0, targetType: 'f32', flags: 0, min: 0, max: 999 },
          { name: 'iconTex', kind: 'image', fieldByteOffset: 0, targetType: 'u32', flags: 0 },
          { name: 'progressBar', kind: 'progress', byteOffset: 4, targetType: 'f32', min: 0, max: 1 },
          { name: 'stateRarity', kind: 'state', byteOffset: 4, targetType: 'u32' },
          { name: 'visRoot', kind: 'visibility', byteOffset: 0, targetType: 'u16' },
        ],
        statePatches: [
          {
            stateId: 0,
            dirtyClassMask: 4,
            entries: [
              { slotByteOffsetInPool: 0, valueType: 'f32', value: 1 },
              { slotByteOffsetInPool: 0, valueType: 'u32', value: 1 },
              { slotByteOffsetInPool: 0, valueType: 'u16', value: 1 },
            ],
          },
          {
            stateId: 1,
            dirtyClassMask: 5,
            transitionSpecId: 3,
            entries: [
              [4, 'f32', 0.5],
              [4, 'u32', 2],
            ],
          },
        ],
        defaultF32: [0, 0.25],
        defaultU32: [10, 20],
        defaultU16: [1],
        defaultU8: [0, 1],
      },
      {
        templateSourceId: 'src/ui/badge.ts:10:1',
        variantKey: 'compact',
        templateTypeOrDefaultNodeLayout: { nodeCount: 2 },
        slots: [
          { name: 'txt', kind: 'text', byteOffset: 0, targetType: 'u32' },
          { name: 'vis', kind: 'visibility', byteOffset: 2, targetType: 'u16' },
        ],
      },
    ],
    drawPlan: [
      { ownerSlotLocalIdx: 0, primOrTexMode: 1, instanceByteOffsetInDrawPool: 0, defaultParamRowOrHint: 0, localOrder: 0 },
      { ownerSlotLocalIdx: 2, primOrTexMode: 2, instanceByteOffsetInDrawPool: 208, defaultParamRowOrHint: 1, localOrder: 1 },
    ],
  };
}

test('section constants follow docs/02 §8.4 frozen numbers and never emit reserved 0x0009', () => {
  assert.equal(SEC_ENV_BIND, 0x0001);
  assert.equal(SEC_STRINGS, 0x0002);
  assert.equal(SEC_TEMPLATES, 0x0003);
  assert.equal(SEC_NODES, 0x0004);
  assert.equal(SEC_SLOTS, 0x0005);
  assert.equal(SEC_DRAW_PLAN, 0x0006);
  assert.equal(SEC_STATE_PATCH_DIR, 0x0007);
  assert.equal(SEC_STATE_PATCH_OPS, 0x0008);
  assert.equal(SECTION_TYPES.SEC_STATE_PATCH_VALUES, 0x0009);
  assert.equal(SEC_STYLE_POOL_F32, 0x000f);
  assert.equal(SEC_STYLE_POOL_U32, 0x0010);
  assert.equal(SLOT_KIND.TEXT, 1);
  assert.equal(SLOT_KIND.IMAGE, 2);
  assert.equal(SLOT_KIND.PROGRESS, 3);
  assert.equal(SLOT_KIND.STATE, 4);
  assert.equal(SLOT_KIND.VISIBILITY, 5);
  assert.equal(SECTION_SCHEMA.SEC_TEMPLATES.fields.length, 8);
  assert.equal(SECTION_SCHEMA.SEC_TEMPLATE_EXT.stride, 48);
});

test('compileAir1Package builds a valid AIR1 container readable by openContainer with correct header & views', () => {
  const input = sampleInput();
  const ab = compileAir1Package(input);
  assert.ok(ab instanceof ArrayBuffer);
  assert.equal(ab.byteLength % 4, 0);

  const container = openContainer(ab);
  assert.equal(container.magic, MAGIC);
  assert.equal(container.magic, 'AIR1');
  assert.equal(container.formatVersion, FORMAT_VERSION);
  assert.equal(container.schemaHash, input.hashes.schemaHash);
  assert.equal(container.engineHash, input.hashes.engineHash);
  assert.equal(container.fontProfileHash, input.hashes.fontProfileHash);
  assert.equal(container.headerSize, align4Check(FIXED_HEADER_SIZE + container.sectionCount * DIRECTORY_ENTRY_SIZE));
  assert.equal(container.hasSection(0x0009), false);

  const sectionTypes = container.sections.map((s) => s.sectionType);
  const sorted = sectionTypes.slice().sort((a, b) => a - b);
  assert.deepEqual(sectionTypes, sorted, 'sections emitted in ascending sectionType order');

  for (const sec of container.sections) {
    assert.equal(sec.byteOffset % 4, 0, `section ${sec.sectionType} byteOffset 4-aligned`);
    assert.ok(sec.byteOffset >= container.headerSize);
    assert.ok(sec.byteOffset + sec.byteLength <= ab.byteLength);
  }

  // Zero-copy string pool format round-trip through decodeStringPool/getString.
  const stringsSec = container.sectionByType(SEC_STRINGS);
  const pool = decodeStringPool(container.viewU8(stringsSec.index), 0);
  assert.equal(pool.offsets.length - 1, stringsSec.elementCount);
  const allStrings = Array.from({ length: stringsSec.elementCount }, (_, i) => getString(pool, i));
  assert.ok(allStrings.includes('ui/shared'));
  assert.ok(allStrings.includes('emoji-🎮-ok'));
  assert.ok(allStrings.includes('src/ui/card.ts:42:5'));
  assert.ok(allStrings.includes('textScore'));

  // Zero-copy typed views: verify modifying the underlying ArrayBuffer is immediately visible.
  const slotsSec = container.sectionByType(SEC_SLOTS);
  const u32View = container.viewU32(slotsSec.index);
  const firstKind = u32View[0];
  const dv = new DataView(ab);
  dv.setUint32(slotsSec.byteOffset, 3, true);
  assert.equal(u32View[0], 3, 'viewU32 is zero-copy over container.buffer');
  dv.setUint32(slotsSec.byteOffset, firstKind, true);
});

function align4Check(n) {
  return Math.ceil(n / 4) * 4;
}

test('verifyCompiledPackage returns complete, lossless logical round-trip data', () => {
  const ab = compileAir1Package(sampleInput());
  const v = verifyCompiledPackage(ab);

  assert.equal(v.valid, true);
  assert.equal(v.magic, 'AIR1');
  assert.equal(v.formatVersion, FORMAT_VERSION);
  assert.equal(v.schemaHash, DEFAULT_SCHEMA_HASH);
  assert.equal(v.engineHash, DEFAULT_ENGINE_HASH);
  assert.equal(v.fontProfileHash, DEFAULT_FONT_PROFILE_HASH);
  assert.equal(v.templateCount, 2);
  assert.equal(v.slotCount, 7);
  assert.equal(v.stateCount, 2);

  const t0 = v.templates[0];
  assert.equal(t0.templateSourceId, 'src/ui/card.ts:42:5');
  assert.equal(t0.variantKey, 'hand');
  assert.equal(t0.slotCount, 5);
  assert.equal(t0.statePatchCount, 2);
  assert.equal(t0.nodes.length, 2);
  assert.equal(t0.nodes[0].tag, 'div');
  assert.equal(t0.nodes[0].staticClasses, 'a');
  assert.equal(t0.nodes[1].parentLocalIndex, 0);

  assert.deepEqual(t0.slots.map((s) => [s.name, s.type, s.targetType, s.byteOffset]), [
    ['textScore', 'text', 'f32', 0],
    ['iconTex', 'image', 'u32', 0],
    ['progressBar', 'progress', 'f32', 4],
    ['stateRarity', 'state', 'u32', 4],
    ['visRoot', 'visibility', 'u16', 0],
  ]);
  assert.equal(t0.slots[0].min, 0);
  assert.equal(t0.slots[0].max, 999);
  assert.deepEqual(Array.from(t0.defaultF32), [0, 0.25]); // explicit defaultF32 of 8 bytes is preserved (not grown implicitly)
  assert.deepEqual(Array.from(t0.defaultU32), [10, 20]);
  assert.deepEqual(Array.from(t0.defaultU16), [1]);
  assert.deepEqual(Array.from(t0.defaultU8), [0, 1]);

  assert.deepEqual(t0.statePatches[0].entries, [[0, PATCH_VALUE_TYPES.F32, 1], [0, PATCH_VALUE_TYPES.U32, 1], [0, PATCH_VALUE_TYPES.U16, 1]]);
  assert.equal(t0.statePatches[1].stateId, 1);
  assert.equal(t0.statePatches[1].flagsAndTransitionSpec, 3);

  // Recompiling from the verified logical round-trip yields byte-identical binary.
  const reAb = compileAir1Package(roundTripDescriptorFromVerified(v));
  assert.equal(Buffer.from(ab).equals(Buffer.from(reAb)), true, 'round-trip recompile must be byte-identical');

  // Also verify slot offsets land within [0, instance block byteLength) and patches execute via applySlotOps.
  const t0F32 = new Float32Array(t0.defaultF32.length);
  t0F32.set(t0.defaultF32);
  applySlotOps({ f32: t0F32, poolByteOffset: 0 }, [{ op: SET_F32, byteOffset: 4, value: 0.5 }], []);
  assert.equal(t0F32[1], 0.5);

  // Every decoded statePatch entry can be applied via slots.mjs applySlotOps.
  const runtimeViews = {
    f32: new Float32Array(t0.defaultF32.length),
    u32: new Uint32Array(t0.defaultU32.length),
    u16: new Uint16Array(t0.defaultU16.length),
    poolByteOffset: 0,
  };
  for (const st of t0.statePatches) {
    applySlotOps(runtimeViews, [{ op: APPLY_STATE_PATCH, patches: st.entries }], []);
  }
  assert.equal(runtimeViews.f32[1], 0.5);
  assert.equal(runtimeViews.u32[1], 2);

  // SET_VISIBLE slot byteOffset also maps into u16 visible view:
  applySlotOps(runtimeViews, [{ op: SET_VISIBLE, byteOffset: 0, value: 1 }], []);
  assert.equal(runtimeViews.u16[0], 1);
  applySlotOps(runtimeViews, [[SET_U32, 4, 99]], []);
  assert.equal(runtimeViews.u32[1], 99);
});

test('compileAir1Package is deterministic (byte-identical repeated compilation, no timestamps, order-preserving input)', () => {
  const a1 = new Uint8Array(compileAir1Package(sampleInput()));
  const a2 = new Uint8Array(compileAir1Package(sampleInput()));
  assert.deepEqual(Buffer.from(a1), Buffer.from(a2));

  // Input object graph must not be mutated by compilation.
  const input = sampleInput();
  const snapshot = JSON.stringify(input);
  compileAir1Package(input);
  assert.equal(JSON.stringify(input), snapshot, 'compileAir1Package must not mutate caller input');
});

test('compiler rejects malicious/non-pure strings and never emits JS source text into the binary', () => {
  const fnText = ['func', 'tion '].join('');
  const evalText = ['ev', 'al('].join('');
  assertThrowsCompile(() => compileAir1Package({
    stringsExtra: [`x = 1; ${fnText}injected() {}`],
    templates: [{ templateSourceId: 't', slots: [] }],
  }), /code-like text|dynamic code markers/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 'file.ts:1:1', variantKey: `x:${evalText}` }],
  }), /code-like text/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 'file.ts:1:1', nodes: [{ tag: 'div', staticClasses: `a ${fnText}b()` }] }],
  }), /code-like text/);

  const ab = compileAir1Package(sampleInput());
  const u8 = new Uint8Array(ab);
  assert.equal(Buffer.from(u8).includes(fnText), false);
  assert.equal(Buffer.from(u8).includes(evalText), false);
});

test('compiler and its tests contain zero literal dynamic-code markers (hygiene gate)', () => {
  const evalNeedle = ['ev', 'al('].join('');
  const fnNeedle = ['new ', 'Function'].join('');
  const files = [...listMjsFiles(COMPILER_DIR), ...listMjsFiles(OWN_TEST_DIR)];
  assert.ok(files.length >= 4);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(AUDIT_DIR, file).replace(/\\/g, '/');
    assert.equal(src.includes(evalNeedle), false, `${rel} must not contain dynamic eval marker`);
    assert.equal(src.includes(fnNeedle), false, `${rel} must not contain Function constructor marker`);
  }
});

test('boundary: empty template list rejected by default and allowed explicitly with allowEmpty:true', () => {
  assertThrowsCompile(() => compileAir1Package({ templates: [] }), /templates list is empty/);
  assertThrowsCompile(() => compileAir1Package({}), /templates list is empty/);

  const emptyAb = compileAir1Package({ templates: [], allowEmpty: true, stringsExtra: ['only'] });
  const c = openContainer(emptyAb);
  assert.equal(c.magic, MAGIC);
  assert.equal(c.sectionByType(SEC_TEMPLATES).elementCount, 0);
  assert.equal(c.sectionByType(SEC_SLOTS).elementCount, 0);
  const v = verifyCompiledPackage(emptyAb);
  assert.equal(v.templateCount, 0);
  assert.equal(v.slotCount, 0);
});

test('boundary: slot byteOffset out-of-bounds, unaligned, overlapping, or overlapping string pool range throws', () => {
  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'text', byteOffset: 65536 }] }],
  }), /exceeds max instance block/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'progress', byteOffset: 65534 }] }],
  }), /exceeds max instance block/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', instanceBlockByteLength: 64, slots: [{ name: 's', kind: 'progress', byteOffset: 64 }] }],
  }), /out of bounds of instanceBlockByteLength 64/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'progress', byteOffset: 2 }] }],
  }), /not 4-byte aligned/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'progress', byteOffset: -4 }] }],
  }), /non-negative integer/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{
      templateSourceId: 't',
      slots: [
        { name: 's1', kind: 'text', targetType: 'f32', byteOffset: 0 },
        { name: 's2', kind: 'progress', targetType: 'f32', byteOffset: 2 },
      ],
    }],
  }), /not 4-byte aligned|overlaps existing slot range/);

  assertThrowsCompile(() => compileAir1Package({
    stringPoolByteRange: { byteOffset: 0, byteLength: 64 },
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'text', targetType: 'u32', byteOffset: 60 }] }],
  }), /overlaps string pool range/);

  // State patch entry byteOffset out of bounds also rejected.
  assertThrowsCompile(() => compileAir1Package({
    templates: [{
      templateSourceId: 't',
      instanceBlockByteLength: 16,
      slots: [{ name: 's', kind: 'text', targetType: 'u32', byteOffset: 16 }],
      statePatches: [{ stateId: 0, entries: [[16, 'u32', 1]] }],
    }],
  }), /out of bounds/);

  // Even without slots, a statePatch write beyond an explicit default block must throw.
  assertThrowsCompile(() => compileAir1Package({
    templates: [{
      templateSourceId: 't',
      defaultU32: [1],
      statePatches: [{ stateId: 0, entries: [[4, 'u32', 2]] }],
    }],
  }), /out of bounds of explicit default block/);
});

test('boundary: invalid slot kind/type or targetType throws', () => {
  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'script', byteOffset: 0 }] }],
  }), /unsupported slot kind\/type/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', type: 'callback', byteOffset: 0 }] }],
  }), /unsupported slot kind\/type/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'text', targetType: 'function', byteOffset: 0 }] }],
  }), /unsupported type\/valueType/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'text', targetType: 'i32', byteOffset: 0 }] }],
  }), /unsupported targetType/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'visibility', targetType: 'bool', byteOffset: 0 }] }],
  }), /unsupported type\/valueType/);

  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', slots: [{ name: 's', kind: 'progress', byteOffset: 0, flags: 0x01 }] }],
  }), /INTRINSIC_WIDTH_ISOLATION flag is only valid on text slots/);
});

test('boundary: circular reference in statePatch (self ref, mutual ID ref, mutual JS object ref, deep graph cycle) throws', () => {
  assertThrowsCompile(() => compileAir1Package({
    statePatches: [{ stateId: 1, ref: 1 }],
    templates: [{ templateSourceId: 't' }],
  }), /circular reference/i);

  assertThrowsCompile(() => compileAir1Package({
    statePatches: [{ stateId: 10, entries: [], ref: 20 }, { stateId: 20, entries: [], ref: 10 }],
    templates: [{ templateSourceId: 't' }],
  }), /circular reference cycle/i);

  const a = { stateId: 1, entries: [] };
  const b = { stateId: 2, entries: [] };
  a.ref = b;
  b.ref = a;
  assertThrowsCompile(() => compileAir1Package({
    statePatches: [a, b],
    templates: [{ templateSourceId: 't' }],
  }), /circular reference/i);

  const selfTable = { stateId: 1, patches: [] };
  selfTable.patches.push(selfTable);
  assertThrowsCompile(() => compileAir1Package({
    statePatches: [selfTable],
    templates: [{ templateSourceId: 't' }],
  }), /circular reference/i);

  // Template-local cycles too.
  assertThrowsCompile(() => compileAir1Package({
    templates: [{ templateSourceId: 't', statePatches: [{ stateId: 0, refs: [1] }, { stateId: 1, refs: [0] }] }],
  }), /circular reference/i);
});

test('verifyCompiledPackage rejects tampered magic, header hashes, section stride, and out-of-range slot offsets', () => {
  const ab = compileAir1Package(sampleInput());
  const base = new Uint8Array(ab);

  const badMagic = base.slice();
  badMagic[0] = 0x42;
  assertThrowsCompile(() => verifyCompiledPackage(badMagic), /magic/);

  assertThrowsCompile(() => verifyCompiledPackage(base, { expected: { schemaHash: (DEFAULT_SCHEMA_HASH ^ 1) >>> 0 } }), /schemaHash mismatch/);
  assertThrowsCompile(() => verifyCompiledPackage(base, { expected: { engineHash: (DEFAULT_ENGINE_HASH ^ 1) >>> 0 } }), /engineHash mismatch/);
  assertThrowsCompile(() => verifyCompiledPackage(base, { expected: { fontProfileHash: (DEFAULT_FONT_PROFILE_HASH ^ 1) >>> 0 } }), /fontProfileHash mismatch/);

  const badStride = base.slice();
  const dv1 = new DataView(badStride.buffer);
  const c1 = openContainer(badStride);
  const slotsMeta = c1.sectionByType(SEC_SLOTS);
  const dirOff = FIXED_HEADER_SIZE + slotsMeta.index * DIRECTORY_ENTRY_SIZE;
  dv1.setUint32(dirOff + 4, 28, true); // corrupt stride 32 -> 28
  assertThrowsCompile(() => verifyCompiledPackage(badStride), /elementStride/);

  const badSlotOffset = base.slice();
  const dv2 = new DataView(badSlotOffset.buffer);
  const c2 = openContainer(badSlotOffset);
  const sm = c2.sectionByType(SEC_SLOTS);
  dv2.setUint32(sm.byteOffset + 8, 0xffffff00, true); // slot 0 fieldByteOffset huge
  assertThrowsCompile(() => verifyCompiledPackage(badSlotOffset), /out of bounds/);

  const nonZeroPad = base.slice();
  const c3 = openContainer(nonZeroPad);
  const nonEmpty = c3.sections.filter((s) => s.byteLength > 0).sort((a, b) => a.byteOffset - b.byteOffset);
  const prevEnd = nonEmpty[0].byteOffset + nonEmpty[0].byteLength;
  if (prevEnd < nonEmpty[1].byteOffset) {
    nonZeroPad[prevEnd] = 0x7f;
    assertThrowsCompile(() => verifyCompiledPackage(nonZeroPad), /non-zero padding/);
  }

  for (const t of [SEC_ENV_BIND, SEC_TEMPLATES, SEC_NODES, SEC_DRAW_PLAN, SEC_STATE_PATCH_DIR, SEC_STATE_PATCH_OPS, SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32, SEC_STYLE_POOL_U16, SEC_STYLE_POOL_U8, SEC_TEMPLATE_EXT, SEC_SLOT_META_EXT, SEC_STATE_META_EXT]) {
    assert.ok(typeof t === 'number');
  }
});

test('offline Editor zero-in-package principle: only pure data sections are emitted; no code-bearing section types exist', () => {
  const ab = compileAir1Package(sampleInput());
  const c = openContainer(ab);
  const allowed = new Set([
    SEC_ENV_BIND, SEC_STRINGS, SEC_TEMPLATES, SEC_NODES, SEC_SLOTS, SEC_DRAW_PLAN,
    SEC_STATE_PATCH_DIR, SEC_STATE_PATCH_OPS, SEC_STYLE_POOL_F32, SEC_STYLE_POOL_U32,
    SEC_STYLE_POOL_U16, SEC_STYLE_POOL_U8, SEC_TEMPLATE_EXT, SEC_SLOT_META_EXT, SEC_STATE_META_EXT,
  ]);
  for (const s of c.sections) {
    assert.ok(allowed.has(s.sectionType), `section type 0x${s.sectionType.toString(16)} must be a known pure-data section`);
  }
  assert.equal(SECTION_TYPES.SEC_STATE_PATCH_VALUES === 0x0009 && !c.hasSection(0x0009), true);
});

test('cross-validation with M27 src/ir-loader (openTemplatePackage / openTemplateDescriptors) when wt-27 is present on disk', async (t) => {
  // Resolve main repo root (so .tower/worktrees/wt-27 is found both from worktrees and main checkout).
  let mainRoot = path.resolve(AUDIT_DIR, '..');
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    mainRoot = path.dirname(commonDir);
  } catch {
    // git unavailable; fall back to relative candidates
  }
  const candidates = [
    path.join(AUDIT_DIR, 'src', 'ir-loader', 'index.mjs'),
    path.join(mainRoot, 'audit', 'src', 'ir-loader', 'index.mjs'),
    path.join(mainRoot, '.tower', 'worktrees', 'wt-27', 'audit', 'src', 'ir-loader', 'index.mjs'),
    path.resolve(AUDIT_DIR, '..', '.tower', 'worktrees', 'wt-27', 'audit', 'src', 'ir-loader', 'index.mjs'),
    path.resolve(AUDIT_DIR, '..', 'wt-27', 'audit', 'src', 'ir-loader', 'index.mjs'),
  ];
  const loaderPath = candidates.find((p) => fs.existsSync(p));
  if (!loaderPath) {
    t.skip('wt-27 M27 src/ir-loader not present on disk (expected before M27 merges)');
    return;
  }

  const loader = await import(pathToFileURL(loaderPath).href);
  const ab = compileAir1Package(sampleInput());
  const info = loader.validatePackage(ab);
  assert.equal(info.valid, true);
  assert.equal(info.templateCount, 2);
  assert.equal(info.slotCount, 7);
  assert.equal(info.stateCount, 2);

  const allDescs = loader.openTemplateDescriptors(ab);
  assert.equal(allDescs.length, 2);
  assert.equal(allDescs[0].templateSourceId, 'src/ui/card.ts:42:5');
  assert.equal(allDescs[0].variantKey, 'hand');
  assert.equal(allDescs[0].slots.length, 5);
  assert.equal(allDescs[0].slots[0].name, 'textScore');
  assert.equal(allDescs[0].slots[0].min, 0);
  assert.equal(allDescs[0].slots[0].max, 999);

  const single = loader.openTemplatePackage(ab, { templateIndex: 1 });
  assert.equal(single.templateSourceId, 'src/ui/badge.ts:10:1');
  assert.equal(single.slots.length, 2);

  // Verify M27 patch materialization applies cleanly through M14 applySlotOps.
  const s0 = allDescs[0].states[0];
  const mat = loader.materializeStateOps(s0, 0);
  const target = {
    f32: new Float32Array(allDescs[0].defaultBytes.f32),
    u32: new Uint32Array(allDescs[0].defaultBytes.u32),
    u16: new Uint16Array(allDescs[0].defaultBytes.u16),
    poolByteOffset: 0,
  };
  applySlotOps(target, mat, []);
  assert.equal(target.u32[0], 1);

  // Cross-verify the committed on-disk packages too when present.
  const binDir = path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'bin');
  if (fs.existsSync(binDir)) {
    for (const name of fs.readdirSync(binDir).filter((n) => n.endsWith('.air1')).sort()) {
      const buf = fs.readFileSync(path.join(binDir, name));
      const exactAb = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const v = loader.validatePackage(exactAb);
      assert.ok(v.valid, `${name} passes M27 validatePackage`);
    }
  }
});
