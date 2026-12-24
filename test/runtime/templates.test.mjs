import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_STATE_PATCH,
  SET_F32,
  SET_U32,
  SET_VISIBLE,
} from '../../src/ir/slots.mjs';
import {
  MAX_BLOCK_BYTES,
  createTemplateRegistry,
  normalizeTemplateDescriptor,
} from '../../src/runtime/templates.mjs';

function basicDescriptor(overrides = {}) {
  return {
    templateId: 'tpl.basic',
    componentShapeKey: 'shape:basic',
    skeletonElementCount: 3,
    fields: [
      { name: 'textWidth', type: 'f32', default: 0 },
      { name: 'progress', type: 'f32', default: 0 },
      { name: 'stateValue', type: 'u32', default: 0 },
      { name: 'flag', type: 'u8', default: 3 },
      { name: 'signed', type: 'i32', default: -2 },
      { name: 'half', type: 'u16', default: 7 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'bar', type: 'progress', fieldName: 'progress' },
      { name: 'cardState', type: 'state', fieldName: 'stateValue', statePatch: { stateCount: 2, patchesPerState: [[], []] } },
      { name: 'vis', type: 'visibility' },
      { name: 'img', type: 'image' },
    ],
    ...overrides,
  };
}

test('normalizeTemplateDescriptor computes aligned field layout, conventional fields and slot metadata', () => {
  const template = normalizeTemplateDescriptor(basicDescriptor());

  assert.equal(template.templateId, 'tpl.basic');
  assert.equal(template.componentShapeKey, 'shape:basic');
  assert.equal(template.skeletonElementCount, 3);
  assert.equal(template.blockBytes, 44);

  assert.deepEqual(
    Object.fromEntries(Object.entries(template.regions).map(([k, v]) => [k, [v.base, v.bytes, v.count]])),
    {
      f32: [0, 24, 6],
      u32: [24, 8, 2],
      i32: [32, 4, 1],
      u16: [36, 4, 2],
      u8: [40, 1, 1],
    },
  );

  const expected = {
    textWidth: { type: 'f32', offset: 0, blockOffset: 0, index: 0, regionBase: 0, size: 4 },
    progress: { type: 'f32', offset: 4, blockOffset: 4, index: 1, regionBase: 0, size: 4 },
    'rect.x0': { type: 'f32', offset: 8, blockOffset: 8, index: 2, regionBase: 0, size: 4 },
    'rect.y0': { type: 'f32', offset: 12, blockOffset: 12, index: 3, regionBase: 0, size: 4 },
    'rect.x1': { type: 'f32', offset: 16, blockOffset: 16, index: 4, regionBase: 0, size: 4 },
    'rect.y1': { type: 'f32', offset: 20, blockOffset: 20, index: 5, regionBase: 0, size: 4 },
    stateValue: { type: 'u32', offset: 0, blockOffset: 24, index: 0, regionBase: 24, size: 4 },
    content: { type: 'u32', offset: 4, blockOffset: 28, index: 1, regionBase: 24, size: 4 },
    signed: { type: 'i32', offset: 0, blockOffset: 32, index: 0, regionBase: 32, size: 4 },
    half: { type: 'u16', offset: 0, blockOffset: 36, index: 0, regionBase: 36, size: 2 },
    visibleFlag: { type: 'u16', offset: 2, blockOffset: 38, index: 1, regionBase: 36, size: 2 },
    flag: { type: 'u8', offset: 0, blockOffset: 40, index: 0, regionBase: 40, size: 1 },
  };
  for (const [name, exp] of Object.entries(expected)) {
    const field = template.fieldMap.get(name);
    assert.ok(field, `field ${name} exists`);
    assert.equal(field.type, exp.type, `${name}.type`);
    assert.equal(field.offset, exp.offset, `${name}.offset`);
    assert.equal(field.byteOffset, exp.offset, `${name}.byteOffset`);
    assert.equal(field.blockOffset, exp.blockOffset, `${name}.blockOffset`);
    assert.equal(field.index, exp.index, `${name}.index`);
    assert.equal(field.regionBase, exp.regionBase, `${name}.regionBase`);
    assert.equal(field.size, exp.size, `${name}.size`);
  }
  assert.equal(template.fields.length, 12);
  assert.deepEqual(Array.from(template.defaults.f32), [0, 0, 0, 0, 0, 0]);
  assert.equal(template.defaults.u16[1], 1);
  assert.equal(template.defaults.u32[0], 0);
  assert.equal(template.defaults.i32[0], -2);
  assert.equal(template.defaults.u8[0], 3);

  assert.equal(template.slots.length, 5);
  const label = template.slotMap.get('label');
  assert.equal(label.type, 'text');
  assert.equal(label.fieldName, 'textWidth');
  assert.equal(label.fieldType, 'f32');
  assert.equal(label.fieldOffset, 0);
  assert.equal(label.blockOffset, 0);
  assert.equal(label.intrinsicWidthIsolation, true);
  assert.equal(label.contentFieldName, 'content');
  assert.equal(label.contentBlockOffset, 28);
  const bar = template.slotMap.get('bar');
  assert.equal(bar.fieldName, 'progress');
  assert.equal(bar.fieldType, 'f32');
  assert.equal(bar.blockOffset, 4);
  const state = template.slotMap.get('cardState');
  assert.equal(state.fieldType, 'u32');
  assert.equal(state.blockOffset, 24);
  assert.equal(state.stateCount, 2);
  assert.equal(state.statePatch.stateCount, 2);
  const vis = template.slotMap.get('vis');
  assert.equal(vis.fieldName, 'visibleFlag');
  assert.equal(vis.blockOffset, 38);
  const img = template.slotMap.get('img');
  assert.equal(img.fieldName, null);
  assert.equal(img.fieldType, null);
});

test('conventional fields keep caller defaults/types and reject wrong conventional types', () => {
  const template = normalizeTemplateDescriptor(basicDescriptor({
    templateId: 'tpl.conv',
    fields: [
      { name: 'rect.x0', type: 'f32', default: 5, byteOffset: 0 },
      { name: 'visibleFlag', type: 'u16', default: 0 },
    ],
    slots: [],
  }));
  assert.equal(template.fieldMap.get('rect.x0').default, 5);
  assert.equal(template.fieldMap.get('visibleFlag').default, 0);
  assert.ok(template.fieldMap.has('content'));
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.badconv',
      fields: [{ name: 'rect.x0', type: 'u32', default: 0 }],
    })),
    /conventional field must have type 'f32'/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.badconv2',
      fields: [{ name: 'visibleFlag', type: 'u32', default: 1 }],
    })),
    /conventional field must have type 'u16'/,
  );
});

test('explicit offsets are validated for alignment, overlap and bounds; auto fields follow explicit extents', () => {
  const template = normalizeTemplateDescriptor(basicDescriptor({
    templateId: 'tpl.gap',
    fields: [
      { name: 'a', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'b', type: 'u16', default: 0, offset: 4 },
    ],
    slots: [],
  }));
  assert.equal(template.fieldMap.get('a').offset, 8);
  assert.equal(template.fieldMap.get('b').offset, 4);
  assert.equal(template.fieldMap.get('rect.x0').offset, 12);
  assert.equal(template.fieldMap.get('rect.y0').offset, 16);
  assert.equal(template.fieldMap.get('rect.x1').offset, 20);
  assert.equal(template.fieldMap.get('visibleFlag').offset, 6);
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.misalign',
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: 2 }],
    })),
    /not 4-byte aligned for f32/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.misalign2',
      fields: [{ name: 'b', type: 'u16', default: 0, byteOffset: 1 }],
    })),
    /not 2-byte aligned for u16/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.overlap',
      fields: [
        { name: 'a', type: 'f32', default: 0, byteOffset: 8 },
        { name: 'b', type: 'f32', default: 0, byteOffset: 4 },
        { name: 'c', type: 'f32', default: 0, byteOffset: 8 },
      ],
    })),
    /overlaps another f32 field/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.toobig',
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: MAX_BLOCK_BYTES }],
    })),
    /exceeds max block bytes/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.disagree',
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: 4, offset: 8 }],
    })),
    /byteOffset and offset disagree/,
  );
});

test('slot field resolution accepts fieldName or matching fieldOffset and rejects unknown/mismatched targets', () => {
  const viaOffset = normalizeTemplateDescriptor(basicDescriptor({
    templateId: 'tpl.slotoffset',
    slots: [
      { name: 'label', type: 'text', fieldOffset: 0, intrinsicWidthIsolation: true },
      { name: 'bar', type: 'progress', fieldOffset: 4 },
      { name: 'state', type: 'state', fieldOffset: 0, statePatch: { stateCount: 1, patchesPerState: [[]] } },
      { name: 'vis', type: 'visibility', fieldOffset: 2 },
    ],
  }));
  assert.equal(viaOffset.slotMap.get('label').fieldName, 'textWidth');
  assert.equal(viaOffset.slotMap.get('bar').fieldName, 'progress');
  assert.equal(viaOffset.slotMap.get('state').fieldName, 'stateValue');
  assert.equal(viaOffset.slotMap.get('vis').fieldName, 'visibleFlag');

  const bad = (slots, pattern) => assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({ templateId: 'tpl.badslot', slots })),
    pattern,
  );
  bad([{ name: 'label', type: 'text', fieldName: 'nope', intrinsicWidthIsolation: true }], /unknown fieldName 'nope'/);
  bad([{ name: 'label', type: 'text', intrinsicWidthIsolation: true }], /requires fieldName or fieldOffset/);
  bad([{ name: 'bar', type: 'progress', fieldName: 'stateValue' }], /has type 'u32', expected 'f32'/);
  bad([{ name: 'bar', type: 'progress', fieldName: 'progress', fieldOffset: 0 }], /fieldOffset 0 disagrees with field 'progress' offset 4/);
  bad([{ name: 'bar', type: 'progress', fieldOffset: 2 }], /not 4-byte aligned for 'f32'/);
  bad([{ name: 'bar', type: 'progress', fieldOffset: 24 }], /out of bounds for 'f32' region/);
  bad([{ name: 'vis', type: 'visibility', fieldName: 'half' }], /visibility slot must reference conventional field 'visibleFlag'/);
  bad([{ name: 'img', type: 'image', fieldName: 'textWidth' }], /has type 'f32', expected 'u32'/);
  bad([{ name: 'label', type: 'text', fieldName: 'textWidth', contentFieldName: 'progress' }], /content field 'progress' must be u32/);
  bad([{ name: 'label', type: 'text', fieldName: 'textWidth', contentFieldName: 'missing' }], /unknown contentFieldName 'missing'/);
});

test('slot fieldOffset into an undeclared gap is rejected', () => {
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 'tpl.undeclared-offset',
      componentShapeKey: 'shape:gap',
      skeletonElementCount: 0,
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: 8 }],
      slots: [{ name: 'bar', type: 'progress', fieldOffset: 4 }],
    }),
    /no declared 'f32' field at offset 4/,
  );
});

test('statePatch normalizes APPLY_STATE_PATCH table and slotOps shapes into compiled per-region batches', () => {
  const descriptor = {
    templateId: 'tpl.state',
    componentShapeKey: 'shape:state',
    skeletonElementCount: 1,
    fields: [
      { name: 'colorR', type: 'f32', default: 0.1 },
      { name: 'colorG', type: 'f32', default: 0.2 },
      { name: 'colorB', type: 'f32', default: 0.3 },
      { name: 'colorA', type: 'f32', default: 1 },
      { name: 'stateValue', type: 'u32', default: 0 },
      { name: 'orderKey', type: 'u32', default: 0 },
    ],
    slots: [{
      name: 'cardState',
      type: 'state',
      fieldName: 'stateValue',
      statePatch: {
        stateCount: 3,
        patchesPerState: [
          [
            [0, 'f32', 0.1],
            [4, 'f32', 0.2],
            [8, 'f32', 0.3],
            [12, 'f32', 1],
            [32, 'u32', 0],
          ],
          {
            ops: [
              [SET_F32, 0, 1],
              { op: SET_F32, byteOffset: 4, value: 0.5 },
              [SET_U32, 4, 2],
              { op: APPLY_STATE_PATCH, baseByteOffset: 0, table: [[8, 'f32', 0.25]] },
            ],
          },
          { ops: [[SET_VISIBLE, 0, 1]] },
        ],
      },
    }],
  };
  const template = normalizeTemplateDescriptor(descriptor);
  assert.equal(template.regions.f32.base, 0);
  assert.equal(template.regions.f32.bytes, 32);
  assert.equal(template.regions.u32.base, 32);
  assert.equal(template.fieldMap.get('stateValue').blockOffset, 32);
  assert.equal(template.fieldMap.get('orderKey').blockOffset, 36);
  assert.equal(template.fieldMap.get('visibleFlag').blockOffset, 44);

  const state = template.slotMap.get('cardState');
  assert.equal(state.stateCount, 3);
  assert.equal(state.statePatch.patchesPerState[0].length, 5);
  assert.deepEqual(state.statePatch.patchesPerState[0][0], { blockOffset: 0, valueType: 'f32', value: Math.fround(0.1) });
  assert.deepEqual(state.statePatch.patchesPerState[0][4], { blockOffset: 32, valueType: 'u32', value: 0 });

  const batches0 = state.statePatch.compiledBatchesPerState[0];
  assert.equal(batches0.length, 3);
  assert.equal(batches0[0].region, 'f32');
  assert.equal(batches0[0].writeCount, 4);
  assert.equal(batches0[0].ops[0][0], APPLY_STATE_PATCH);
  assert.deepEqual(batches0[0].ops[0][1].map((row) => Array.from(row)), [
    [0, 'f32', Math.fround(0.1)],
    [4, 'f32', Math.fround(0.2)],
    [8, 'f32', Math.fround(0.3)],
    [12, 'f32', 1],
  ]);
  assert.equal(batches0[1].region, 'u32');
  assert.equal(batches0[1].writeCount, 1);
  assert.equal(batches0[2].region, 'u32');
  assert.deepEqual(batches0[2].ops[0], [SET_U32, 0, 0]);

  const batches1 = state.statePatch.compiledBatchesPerState[1];
  assert.equal(batches1[0].region, 'f32');
  assert.equal(batches1[0].writeCount, 3);
  assert.equal(batches1[1].region, 'u32');
  assert.equal(batches1[1].writeCount, 1);
  assert.deepEqual(Array.from(batches1[1].ops[0][1][0]), [36, 'u32', 2]);
  assert.deepEqual(batches1[2].ops[0], [SET_U32, 0, 1]);
  assert.deepEqual(Object.keys(state.statePatch).sort(), ['compiledBatchesPerState', 'patchesPerState', 'stateCount']);
});

test('invalid templates, fields, slots and statePatch shapes produce clear errors', () => {
  assert.throws(() => normalizeTemplateDescriptor(null), /descriptor must be an object/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ templateId: '' })), /templateId must be a non-empty string/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ componentShapeKey: '' })), /componentShapeKey must be a non-empty string/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ skeletonElementCount: -1 })), /skeletonElementCount must be a non-negative integer/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ skeletonElementCount: 1.5 })), /skeletonElementCount must be a non-negative integer/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ slots: 'nope' })), /slots must be an array/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: {} })), /fields must be an array/);
  assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      fields: [{ name: 'a', type: 'f32', default: 0 }, { name: 'a', type: 'f32', default: 1 }],
    })),
    /duplicate field name 'a'/,
  );
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'f64', default: 0 }] })), /unsupported type 'f64'/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'f32' }] })), /missing default value/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'f32', default: 'x' }] })), /expected f32 number/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'f32', default: NaN }] })), /must not be NaN/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'u32', default: -1 }] })), /expected u32 integer/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'i32', default: 0x80000000 }] })), /expected i32 integer/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'u16', default: 70000 }] })), /expected u16 integer/);
  assert.throws(() => normalizeTemplateDescriptor(basicDescriptor({ fields: [{ name: 'a', type: 'u8', default: 256 }] })), /expected u8 integer/);

  const slotsBad = (slots, pattern) => assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({ templateId: 'tpl.badslot2', slots })),
    pattern,
  );
  slotsBad(['x'], /expected object/);
  slotsBad([{ name: '', type: 'text', fieldName: 'textWidth' }], /name must be a non-empty string/);
  slotsBad([{ name: 's', type: 'text', fieldName: 'textWidth' }, { name: 's', type: 'progress', fieldName: 'progress' }], /duplicate slot name 's'/);
  slotsBad([{ name: 's', type: 'wat' }], /unsupported slot type 'wat'/);
  slotsBad([{ name: 's', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: 'yes' }], /intrinsicWidthIsolation must be boolean/);
  slotsBad([{ name: 's', type: 'progress', fieldName: 'progress', intrinsicWidthIsolation: true }], /only valid on text slots/);

  const stateBad = (statePatch, pattern, extraFields = []) => assert.throws(
    () => normalizeTemplateDescriptor(basicDescriptor({
      templateId: 'tpl.badstate',
      fields: [...basicDescriptor().fields, ...extraFields],
      slots: [{ name: 'st', type: 'state', fieldName: 'stateValue', statePatch }],
    })),
    pattern,
  );
  stateBad('x', /statePatch must be an object/);
  stateBad({ stateCount: 0, patchesPerState: [] }, /stateCount must be an integer >= 1/);
  stateBad({ stateCount: 2, patchesPerState: [[]] }, /patchesPerState length 1 does not match stateCount 2/);
  stateBad({ stateCount: 1, patchesPerState: 'nope' }, /patchesPerState must be an array/);
});

test('statePatch rejects unknown offsets, type mismatches, bad values and malformed ops', () => {
  const base = basicDescriptor();
  const withPatch = (patchesPerState) => ({
    ...base,
    templateId: 'tpl.badpatch',
    fields: [
      { name: 'textWidth', type: 'f32', default: 0 },
      { name: 'stateValue', type: 'u32', default: 0 },
    ],
    slots: [{
      name: 'st',
      type: 'state',
      fieldName: 'stateValue',
      statePatch: { stateCount: patchesPerState.length, patchesPerState },
    }],
  });
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([[[3, 'f32', 1]]])),
    /no declared field at blockOffset 3/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([[[0, 'u32', 1]]])),
    /valueType 'u32' does not match field 'textWidth' of type 'f32'/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([[[0, 'f32', NaN]]])),
    /must not be NaN/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{ ops: [[SET_VISIBLE, 0]] }])),
    /requires all three elements/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{ ops: [[99, 0, 1]] }])),
    /unknown slot opcode 99/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{ ops: [{ op: APPLY_STATE_PATCH, table: 'not-iterable' }] }])),
    /requires an iterable patch table/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{ ops: [[SET_F32, 1, 0.5]] }])),
    /not 4-byte aligned|no declared/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{ table: [1, 2, 3] }])),
    /patch entry must be an array or object/,
  );
  assert.throws(
    () => normalizeTemplateDescriptor(withPatch([{}])),
    /state patch object requires/,
  );
});

test('template registry enforces unique templateId and provides lookup helpers', () => {
  const registry = createTemplateRegistry();
  assert.equal(registry.size, 0);
  assert.equal(registry.has('tpl.basic'), false);
  assert.throws(() => registry.get('tpl.basic'), /unknown template 'tpl.basic'/);

  const registered = registry.register(basicDescriptor());
  assert.equal(registry.size, 1);
  assert.equal(registry.has('tpl.basic'), true);
  assert.equal(registry.get('tpl.basic'), registered);
  assert.deepEqual(registry.list(), [registered]);
  assert.throws(() => registry.register(basicDescriptor()), /duplicate templateId 'tpl.basic'/);

  registry.register(basicDescriptor({ templateId: 'tpl.second', componentShapeKey: 'shape:second' }));
  assert.equal(registry.size, 2);
  registry.clear();
  assert.equal(registry.size, 0);
  assert.equal(registry.list().length, 0);
});
