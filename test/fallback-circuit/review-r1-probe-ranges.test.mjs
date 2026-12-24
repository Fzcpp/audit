import test from 'node:test';
import assert from 'node:assert/strict';

import { createDirtyProbeLayout } from '../../src/fallback-policy/circuit/delta-probe.mjs';
import { normalizeTemplateDescriptor } from '../../src/runtime/templates.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { SET_F32, SET_U32, SET_VISIBLE, APPLY_STATE_PATCH } from '../../src/ir/slots.mjs';

test('P2-2: wide/narrow overlapping spans do not lose wide matches (sweep-line atomic interval table, non-monotonic raw end lengths)', () => {
  const layout = createDirtyProbeLayout({
    slots: [
      { slotId: 'wide', spans: [[0, 100]] },
      { slotId: 'narrow1', blockOffset: 10, size: 4 },
      { slotId: 'narrow2', blockOffset: 20, size: 4 },
      { slotId: 'narrow3', blockOffset: 30, size: 4 },
    ],
  });

  assert.deepEqual(layout.collectFromDirtyRanges([[50, 54]], []), ['wide'], '[50,54) must hit wide span [0,100) even though narrow spans have smaller end offsets');
  assert.deepEqual(layout.collectFromDirtyRanges([[10, 14]], []).sort(), ['narrow1', 'wide'].sort());
  assert.deepEqual(layout.collectFromDirtyRanges([[19, 23]], []).sort(), ['narrow2', 'wide'].sort());
  assert.deepEqual(layout.collectFromDirtyRanges([[98, 102]], []), ['wide']);
  assert.deepEqual(layout.collectFromDirtyRanges([[100, 104]], []), [], 'half-open: end of wide [0,100) is exclusive');

  // Multiple overlapping wide slots + narrow slots all hit and dedupe cleanly.
  const multi = createDirtyProbeLayout({
    slots: [
      { slotId: 'w0', spans: [[0, 200], [400, 500]] },
      { slotId: 'w1', spans: [[50, 250]] },
      { slotId: 'w2', spans: [[150, 400]] },
      { slotId: 'n0', blockOffset: 72, size: 4 },
      { slotId: 'n1', blockOffset: 160, size: 2 },
      { slotId: 'tail', blockOffset: 1000, size: 4 },
    ],
  });
  assert.deepEqual(multi.collectFromDirtyRanges([[60, 64]], []).sort(), ['w0', 'w1'].sort());
  assert.deepEqual(multi.collectFromDirtyRanges([[170, 175], [72, 76], [60, 64]], []).sort(), ['n0', 'w0', 'w1', 'w2'].sort());
  assert.deepEqual(multi.collectFromDirtyRanges([[420, 430]], []), ['w0']);
  assert.deepEqual(multi.collectFromDirtyRanges([[1000, 1004]], []), ['tail']);

  // Boundary exactness: touching boundaries do not bleed into adjacent slots.
  const adjacent = createDirtyProbeLayout({
    slots: [
      { slotId: 'a', blockOffset: 0, size: 4 },
      { slotId: 'b', blockOffset: 4, size: 4 },
    ],
  });
  assert.deepEqual(adjacent.collectFromDirtyRanges([[0, 4]], []), ['a']);
  assert.deepEqual(adjacent.collectFromDirtyRanges([[4, 8]], []), ['b']);
  assert.deepEqual(adjacent.collectFromDirtyRanges([[4, 4]], []), []);
});

test('P2-3: collectFromSlotOps coordinateSpace (instance-block vs region) and multi-region compiled statePatch batches map precisely', () => {
  const baseTemplate = normalizeTemplateDescriptor({
    templateId: 'pb0', componentShapeKey: 'pb0', skeletonElementCount: 1,
    fields: [
      { name: 'mode', type: 'u32', offset: 0, default: 0 },
      { name: 'alpha', type: 'f32', offset: 0, default: 0 },
      { name: 'beta', type: 'f32', offset: 4, default: 0 },
      { name: 'count', type: 'u32', offset: 4, default: 0 },
      { name: 'border', type: 'u16', offset: 0, default: 0 },
      { name: 'visibleFlag', type: 'u16', offset: 2, default: 1 },
    ],
    slots: [],
  });
  const boAlpha = baseTemplate.fieldMap.get('alpha').blockOffset;
  const boBeta = baseTemplate.fieldMap.get('beta').blockOffset;
  const boCount = baseTemplate.fieldMap.get('count').blockOffset;
  const boBorder = baseTemplate.fieldMap.get('border').blockOffset;

  const BO_ALPHA = boAlpha, BO_BETA = boBeta, BO_COUNT = boCount, BO_BORDER = boBorder;
  const richDesc = {
    templateId: 'patch-probe',
    componentShapeKey: 'patch-probe',
    skeletonElementCount: 1,
    fields: [
      { name: 'mode', type: 'u32', offset: 0, default: 0 },
      { name: 'alpha', type: 'f32', offset: 0, default: 0 },
      { name: 'beta', type: 'f32', offset: 4, default: 0 },
      { name: 'count', type: 'u32', offset: 4, default: 0 },
      { name: 'border', type: 'u16', offset: 0, default: 0 },
      { name: 'visibleFlag', type: 'u16', offset: 2, default: 1 },
    ],
    slots: [
      {
        name: 'sp',
        type: 'state',
        fieldName: 'mode',
        statePatch: {
          stateCount: 2,
          patchesPerState: [
            [
              { byteOffset: BO_ALPHA, valueType: 'f32', value: 1.5 },
              { byteOffset: BO_COUNT, valueType: 'u32', value: 77 },
              { byteOffset: BO_BORDER, valueType: 'u16', value: 3 },
            ],
            [
              { byteOffset: BO_BETA, valueType: 'f32', value: 2.5 },
              { byteOffset: BO_COUNT, valueType: 'u32', value: 88 },
            ],
          ],
        },
      },
      { name: 'alphaSlot', type: 'progress', fieldName: 'alpha' },
      { name: 'betaSlot', type: 'progress', fieldName: 'beta' },
    ],
  };

  const t = normalizeTemplateDescriptor(richDesc);
  const f32Base = t.regions.f32.base;
  const u32Base = t.regions.u32.base;
  const u16Base = t.regions.u16.base;

  const layout2 = createDirtyProbeLayout({
    coordinateSpace: 'region',
    regions: t.regions,
    slots: [
      { slotId: 'alphaSlot', blockOffset: f32Base + 0, size: 4 },
      { slotId: 'betaSlot', blockOffset: f32Base + 4, size: 4 },
      { slotId: 'countSlot', blockOffset: u32Base + 4, size: 4 },
      { slotId: 'borderSlot', blockOffset: u16Base + 0, size: 2 },
      { slotId: 'modeSlot', blockOffset: u32Base + 0, size: 4 },
    ],
  });

  const runtime = createRuntime({ templates: [richDesc] });
  const handle = runtime.mountInstance('patch-probe');

  // State 0 touches f32@0 (alphaSlot), u32@4 (countSlot), u16@0 (borderSlot), and stateId on u32@0 (modeSlot).
  runtime.updateStateSlot(handle, 'sp', 1);
  runtime.takeDirty(handle);
  runtime.updateStateSlot(handle, 'sp', 0);
  const dirty0 = runtime.getDirty(handle).dirtyRanges;
  assert.deepEqual(layout2.collectFromDirtyRanges(dirty0, []).sort(), ['alphaSlot', 'borderSlot', 'countSlot', 'modeSlot'].sort());

  // State 1 touches f32@4 (betaSlot), u32@4 (countSlot), mode (modeSlot).
  runtime.takeDirty(handle);
  runtime.updateStateSlot(handle, 'sp', 1);
  const dirty1 = runtime.getDirty(handle).dirtyRanges;
  assert.deepEqual(layout2.collectFromDirtyRanges(dirty1, []).sort(), ['betaSlot', 'countSlot', 'modeSlot'].sort());

  // M20 writeSlotOps raw input form: scalar ops use region-relative byteOffset, APPLY_STATE_PATCH entries use blockOffset:
  const rawOps = [
    [SET_F32, 4, 3.25], // region-relative f32 offset 4 -> block f32Base + 4 -> betaSlot
    [SET_U32, 4, 7], // region-relative u32 offset 4 -> block u32Base + 4 -> countSlot
    [SET_VISIBLE, 0, 0], // region-relative u16 offset 0 -> block u16Base + 0 -> borderSlot
    [APPLY_STATE_PATCH, [[f32Base + 0, 'f32', 9.5], [u32Base, 'u32', 42]]], // block offsets -> alphaSlot + modeSlot
  ];
  // Raw writeSlotOps ops: scalar ops are region-relative (default 'region'), APPLY_STATE_PATCH entries are block offsets:
  const mapped = layout2.collectFromSlotOps(rawOps, [], { coordinateSpace: 'region' }).sort();
  assert.deepEqual(mapped, ['alphaSlot', 'betaSlot', 'borderSlot', 'countSlot', 'modeSlot'].sort());

  // Explicit coordinateSpace: 'region' mode with region-local range tables:
  const regionLayout = createDirtyProbeLayout({
    coordinateSpace: 'region',
    regions: { f32: { base: 0 }, u32: { base: 0 }, u16: { base: 0 } },
    slots: [
      { slotId: 'rF32a', byteOffset: 0, fieldType: 'f32' },
      { slotId: 'rF32b', byteOffset: 4, fieldType: 'f32' },
      { slotId: 'rU32c', byteOffset: 4, fieldType: 'u32' },
    ],
  });
  const regMapped = regionLayout.collectFromSlotOps([
    [SET_F32, 4, 1.0],
    [SET_U32, 4, 2],
  ], [], { coordinateSpace: 'region' }).sort();
  assert.deepEqual(regMapped, ['rF32b', 'rU32c'].sort());

  // Real M20 compiled statePatch batches (both direct batches array and { region, poolByteOffset, ops } envelope):
  const batches = t.slots[0].statePatch.compiledBatchesPerState[0];
  assert.ok(batches.length >= 4, 'multi-region patch compiled into f32/u32/u16 + state field batches');

  const rtFresh = createRuntime({ templates: [richDesc] });
  const hFresh = rtFresh.mountInstance('patch-probe');
  rtFresh.store.applyCompiledBatches(hFresh, batches);
  const expectedFresh = layout2.collectFromDirtyRanges(rtFresh.getDirty(hFresh).dirtyRanges, []).sort();
  const fromBatches = layout2.collectFromSlotOps(batches, [], { coordinateSpace: 'instance-block' }).sort();
  assert.deepEqual(fromBatches, expectedFresh, 'collectFromSlotOps on compiled multi-region batches matches store dirtyRanges mapping');
  assert.deepEqual(fromBatches, ['alphaSlot', 'borderSlot', 'countSlot', 'modeSlot'].sort());

  const fromBatchListEnvelope = layout2.collectFromSlotOps({ batches }, [], { coordinateSpace: 'instance-block' }).sort();
  assert.deepEqual(fromBatchListEnvelope, expectedFresh, '{ batches } envelope maps identically');
});
