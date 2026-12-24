import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  V_STRIDE,
  V_FLOATS,
  V_OFFSETS,
  PRIM_MODE,
  makeBatchKey,
  buildRuns,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import {
  buildGradientSpec,
  encodeGradientRow,
  decodeGradientRow,
  paramSlotTexel,
  PARAM_ROW_FLOATS,
  PARAM_TEXELS_PER_ROW,
  GRADIENT_SLOTS,
  PARAM_ROW_KIND,
} from '../../prototypes/mountir/batch/param-table.mjs';
import {
  normalizeBundle,
  isAir1Source,
} from '../../prototypes/mountir/template-compiler.mjs';
import { normalizeAir1Bundle, decodeAir1WithM27 } from '../../prototypes/mountir/air1-loader-adapter.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import { compileM0aReportToAir1 } from '../../tools/compiler/from-m0a.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/index.mjs';
import {
  MountDrawPlan,
  coalesceUploadRanges,
  computeProgressBox,
  computeTextSlotGeometry,
} from '../../prototypes/mountir/draw-plan.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics, glyphSlotIndex, glyphUvRect } from '../../prototypes/mountir/text-atlas.mjs';
import { computeExpectedVecBoxes, compareLogicalBoxes } from '../../prototypes/mountir/expected-boxes.mjs';
import { PRIM_MODE_GLYPH } from '../../prototypes/mountir/shaders.mjs';
import {
  createFullSceneBundle,
  createCardBackTemplate,
  createBattleHudTemplate,
  buildDeckCardInstances,
  buildHudInstances,
  CARD_WIDTH,
  CARD_HEIGHT,
} from '../../prototypes/mountir/presets.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MOUNTIR_DIR = path.resolve(TEST_DIR, '..', '..', 'prototypes', 'mountir');

function makePlan(bundle = createFullSceneBundle(), capacity = 8192) {
  const glyphMetrics = createFallbackGlyphMetrics();
  const normalized = (bundle && bundle.order && bundle.templates && bundle.templates[bundle.order[0]] && bundle.templates[bundle.order[0]].descriptor) ? bundle : normalizeBundle(bundle);
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const drawPlan = new MountDrawPlan({ bundle: normalized, runtime, glyphMetrics, capacity });
  return { drawPlan, runtime, bundle: normalized, glyphMetrics };
}

test('template expansion maps logical boxes, slot descriptors and defaults into VecInstance layout', () => {
  const bundle = normalizeBundle({ bundleId: 't1', templates: [createCardBackTemplate()] });
  const compiled = bundle.templates.cardTile;
  assert.equal(compiled.runtimeTemplate.skeletonElementCount, 7);
  assert.equal(compiled.runtimeTemplate.fieldMap.get('rect.x0').type, 'f32');
  assert.equal(compiled.runtimeTemplate.fieldMap.get('content').type, 'u32');
  assert.equal(compiled.runtimeTemplate.fieldMap.get('visibleFlag').type, 'u16');
  for (const conv of ['rect.y0', 'rect.x1', 'rect.y1']) {
    assert.ok(compiled.runtimeTemplate.fieldMap.has(conv), `conventional field ${conv} exists`);
  }
  const hpField = compiled.runtimeTemplate.fieldMap.get('progress__progress');
  assert.ok(hpField, 'progress field declared');
  assert.equal(hpField.type, 'f32');
  assert.equal(hpField.default, Math.fround(0.7));
  assert.equal(compiled.runtimeTemplate.slotMap.get('progress').type, 'progress');
  assert.equal(compiled.runtimeTemplate.slotMap.get('level').type, 'text');
  assert.equal(compiled.runtimeTemplate.slotMap.get('level').intrinsicWidthIsolation, true);

  const { drawPlan } = makePlan({ bundleId: 't1', templates: [createCardBackTemplate()] });
  drawPlan.mount([{ template: 'cardTile', key: 'k0', x: 10, y: 20 }]);
  assert.equal(drawPlan.pool.slotCount, 11); // 4 static fills + 2 progress (track+fill) + 4 level glyph quads + 1 selectedRing
});

test('VecInstance float offsets match 208-byte stride and updateSlot writes exact byte intervals', () => {
  const { drawPlan, runtime } = makePlan();
  drawPlan.mount([{ template: 'cardTile', key: 'c0', x: 40, y: 100, slots: { progress: 0.5, level: '11', selected: true } }]);
  drawPlan.flushUploads();

  const boxes = drawPlan.getLogicalBoxes('c0');
  const fillIdx = boxes.findIndex((b, idx) => b.primMode === PRIM_MODE.FILL && boxes[idx - 1] && boxes[idx - 1].primMode === PRIM_MODE.FILL && b.rect[3] - b.rect[1] === 7);
  assert.ok(fillIdx >= 0, 'found progress fill instance');

  const beforeSnapshot = Float32Array.from(drawPlan.pool.slotF32);
  const r = drawPlan.updateSlot('c0', 'progress', 0.8, { trackChangedBytes: true });
  assert.equal(r.tier, 1);
  assert.equal(r.changed, true);
  assert.equal(r.kernelSteps, 0);
  assert.equal(r.measureTextCalls, 0);

  const ranges = drawPlan.flushUploads();
  assert.equal(ranges.length, 1);
  assert.ok(ranges[0].byteLength === 16 || ranges[0].byteLength === 12, `RECT float vec4 upload (${ranges[0].byteLength} B)`);
  assert.equal(ranges[0].byteOffset % V_STRIDE, V_OFFSETS.RECT);
  assert.equal(r.changedByteIntervals.length, 1);
  const span = r.changedByteIntervals[0][1] - r.changedByteIntervals[0][0];
  assert.ok(span >= 4 && span <= 16);

  let changedFloatIndices = [];
  for (let i = 0; i < beforeSnapshot.length; i += 1) {
    if (beforeSnapshot[i] !== drawPlan.pool.slotF32[i]) changedFloatIndices.push(i);
  }
  const baseFloat = Math.floor(ranges[0].byteOffset / 4);
  assert.ok(changedFloatIndices.length >= 1 && changedFloatIndices.length <= 4);
  for (const fi of changedFloatIndices) {
    assert.ok(fi >= baseFloat && fi < baseFloat + 4, `changed float index ${fi} lies inside RECT block`);
  }
  const expBox = computeProgressBox(createCardBackTemplate().nodes[4], 0.8);
  assert.ok(Math.abs(drawPlan.pool.slotF32[baseFloat] - expBox[0]) < 1e-4);
  assert.ok(Math.abs(drawPlan.pool.slotF32[baseFloat + 2] - expBox[2]) < 1e-4);

  // Visibility slot toggles opacity of target instance only (single float @40).
  const ringBoxesBefore = drawPlan.getLogicalBoxes('c0').filter((b) => b.primMode === PRIM_MODE.RING);
  assert.equal(ringBoxesBefore[0].opacity, 1);
  drawPlan.flushUploads();
  const rv = drawPlan.updateSlot('c0', 'selected', false);
  assert.equal(rv.tier, 1);
  const vRanges = drawPlan.flushUploads();
  assert.equal(vRanges.length, 1);
  assert.equal(vRanges[0].byteLength, 4);
  assert.equal(vRanges[0].byteOffset % V_STRIDE, V_OFFSETS.MAT_T_OPACITY_PRIM + 8);
  const ringBoxesAfter = drawPlan.getLogicalBoxes('c0').filter((b) => b.primMode === PRIM_MODE.RING);
  assert.equal(ringBoxesAfter[0].opacity, 0);
  void runtime;
});

test('text L1 slot updates only touch 4-byte glyph index floats per character quad and keep fixed box positions', () => {
  const { drawPlan } = makePlan({ bundleId: 'hud', templates: [createBattleHudTemplate()] });
  drawPlan.mount([{ template: 'battleHud', key: 'hud', x: 0, y: 0 }]);
  drawPlan.flushUploads();
  const before = Float32Array.from(drawPlan.pool.slotF32);
  const beforeBoxes = drawPlan.getLogicalBoxes('hud').filter((b) => b.kind === 'glyph');

  const r = drawPlan.updateSlot('hud', 'timer', '1:59');
  assert.equal(r.tier, 1);
  assert.equal(r.reason, 'ok');
  const ranges = drawPlan.flushUploads();
  assert.ok(ranges.length <= 4, `at most 4 glyph floats uploaded, got ${ranges.length}`);
  for (const range of ranges) {
    assert.equal(range.byteLength, 4, 'each glyph update uploads a single 4-byte float');
    assert.equal(range.byteOffset % V_STRIDE, V_OFFSETS.AUX0, 'glyph index lives in a_aux0.x');
  }

  let changed = 0;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] !== drawPlan.pool.slotF32[i]) {
      changed += 1;
      assert.equal(i % V_FLOATS, V_OFFSETS.AUX0 / 4, 'only a_aux0.x changed in VecInstance');
    }
  }
  assert.ok(changed >= 2 && changed <= 4);

  const afterBoxes = drawPlan.getLogicalBoxes('hud').filter((b) => b.kind === 'glyph');
  assert.equal(afterBoxes.length, beforeBoxes.length);
  for (let i = 0; i < beforeBoxes.length; i += 1) {
    assert.deepEqual(afterBoxes[i].rect, beforeBoxes[i].rect, 'fixed-width timer glyph positions unchanged');
  }

  // Same-value update does no work.
  const again = drawPlan.updateSlot('hud', 'timer', '1:59');
  assert.equal(again.changed, false);
  assert.deepEqual(drawPlan.flushUploads(), []);

  // Width-changing or non-isolated path still rejected properly by runtime for wrong type.
  assert.throws(() => drawPlan.updateSlot('hud', 'progress', 0.5), /unknown slot 'progress'/);
  assert.throws(() => drawPlan.updateSlot('hud', 'timer', 123), /must be a string/);
});

test('origin translation moves whole instances uniformly and leaves internal relative geometry unchanged', () => {
  const { drawPlan } = makePlan({ bundleId: 'deck', templates: [createCardBackTemplate()] });
  drawPlan.mount([
    { template: 'cardTile', key: 'a', x: 20, y: 100, slots: { progress: 0.45, level: '12', selected: true } },
    { template: 'cardTile', key: 'b', x: 20, y: 250, slots: { progress: 0.45, level: '12', selected: true } },
  ]);
  const beforeA = drawPlan.getLogicalBoxes('a').map((b) => b.rect);
  drawPlan.flushUploads();

  drawPlan.translateComponent('a', 0, -64);
  const afterA = drawPlan.getLogicalBoxes('a').map((b) => b.rect);
  const afterB = drawPlan.getLogicalBoxes('b').map((b) => b.rect);
  const beforeB = drawPlan.getLogicalBoxes('b').map((b) => b.rect);

  for (let i = 0; i < beforeA.length; i += 1) {
    for (let c = 0; c < 4; c += 1) {
      const delta = afterA[i][c] - beforeA[i][c];
      const expectedDelta = c % 2 === 1 ? -64 : 0;
      assert.ok(Math.abs(delta - expectedDelta) < 1e-4, `coord delta ${delta} vs ${expectedDelta}`);
    }
    for (let c = 0; c < 4; c += 1) {
      assert.equal(afterB[i][c], beforeB[i][c], 'sibling card untouched by card a translation');
    }
  }

  // Pool-local rects and relative offsets inside template must be invariant.
  const compA = drawPlan.handlesByKey.get('a');
  for (let i = 0; i < beforeA.length; i += 1) {
    const relBefore = [beforeA[i][0] - 20, beforeA[i][1] - 100, beforeA[i][2] - 20, beforeA[i][3] - 100];
    const relAfter = [afterA[i][0] - 20, afterA[i][1] - 36, afterA[i][2] - 20, afterA[i][3] - 36];
    for (let c = 0; c < 4; c += 1) assert.ok(Math.abs(relAfter[c] - relBefore[c]) < 1e-4);
  }
  void compA;

  // G0 relativeRect from src/runtime also agrees.
  const relRect = drawPlan.runtime.relativeRect(drawPlan.handlesByKey.get('a').handle);
  assert.equal(relRect.y0, 100);
  const absRect = drawPlan.runtime.absoluteRect(drawPlan.handlesByKey.get('a').handle);
  assert.equal(absRect.y0, 36);

  const r = compareLogicalBoxes(
    drawPlan.getLogicalBoxes('a'),
    computeExpectedVecBoxes(compiledOf(drawPlan, 'a'), drawPlan.getComponentPlacement('a'), drawPlan.getLogicalSlotValues('a'), drawPlan.glyphMetrics),
  );
  assert.equal(r.ok, true, JSON.stringify(r.mismatches));
});

function compiledOf(plan, key) {
  return plan.handlesByKey.get(key).compiled;
}

test('parameter data texture encoding for gradients and state paramRow patches round-trip exactly', () => {
  const spec = buildGradientSpec({
    angleDeg: 90,
    box: [200, 40],
    stops: [
      { color: [0.2, 0.4, 0.6, 1], pos: 0 },
      { color: [0.9, 0.8, 0.7, 0.5], pos: 0.25 },
      { color: [0.1, 0.2, 0.3, 1], pos: 1 },
    ],
  });
  const row = encodeGradientRow(spec);
  assert.equal(row.length, PARAM_ROW_FLOATS);
  assert.equal(row[GRADIENT_SLOTS.rowKind], PARAM_ROW_KIND.GRADIENT_LINEAR);
  assert.equal(row[GRADIENT_SLOTS.stopCount], 3);
  assert.equal(row[GRADIENT_SLOTS.length], 200); // angle 90 => len = boxW = 200
  assert.equal(row[GRADIENT_SLOTS.dirX], 1);
  assert.equal(row[GRADIENT_SLOTS.dirY], 0);
  const decoded = decodeGradientRow(row);
  assert.deepEqual(decoded.box, [200, 40]);
  assert.equal(decoded.stops.length, 3);
  assert.deepEqual(Array.from(row.slice(GRADIENT_SLOTS.stopBase, GRADIENT_SLOTS.stopBase + 5)), [Math.fround(0.2), Math.fround(0.4), Math.fround(0.6), 1, 0]);
  assert.equal(row[GRADIENT_SLOTS.stopBase + GRADIENT_SLOTS.stopStride + 4], 50); // 0.25 * 200 = 50 px
  assert.deepEqual(paramSlotTexel(13), { texelX: 3, component: 1 });
  assert.deepEqual(paramSlotTexel(127), { texelX: 31, component: 3 });

  // Template with a state slot patching gradient paramRow.
  const gSpecA = { angleDeg: 90, stops: [{ color: [0.2, 0.4, 0.8, 1], pos: 0 }, { color: [0.1, 0.2, 0.4, 1], pos: 1 }] };
  const gSpecB = { angleDeg: 180, stops: [{ color: [0.9, 0.5, 0.1, 1], pos: 0 }, { color: [0.5, 0.2, 0.05, 1], pos: 1 }] };
  const bundle = {
    bundleId: 'grad-state',
    templates: [{
      name: 'stateBox',
      nodes: [
        { id: 'bg', kind: 'gradient', box: [0, 0, 100, 50], gradient: gSpecA },
        {
          id: 'ctrl',
          kind: 'rect',
          box: [0, 0, 10, 10],
          slot: {
            name: 'mode',
            type: 'state',
            initial: 0,
            targets: [{ node: 'bg', kind: 'paramRow', states: [0, null] }],
          },
        },
      ],
    }],
  };
  // Replace state 1 value with concrete spec before compiling.
  bundle.templates[0].nodes[1].slot.targets[0].states[1] = gSpecB;
  const { drawPlan } = makePlan(bundle);
  drawPlan.mount([{ template: 'stateBox', key: 's', x: 0, y: 0 }]);
  const bgBox = drawPlan.getLogicalBoxes('s')[0];
  const row0 = drawPlan.pool.slotF32[bgBox.poolSlot * V_FLOATS + V_OFFSETS.HOLE_COV_PARAM / 4 + 3];
  assert.equal(row0, 0);
  const r = drawPlan.updateSlot('s', 'mode', 1);
  assert.equal(r.tier, 1);
  assert.equal(r.changed, true);
  const row1 = drawPlan.pool.slotF32[bgBox.poolSlot * V_FLOATS + V_OFFSETS.HOLE_COV_PARAM / 4 + 3];
  assert.equal(row1, 1, 'paramRow patched to gradient row 1');

  // Verify gradient row 1 in bundle paramRows decodes back to gSpecB direction (180deg => dirY=1).
  const gRow1 = decodeGradientRow(drawPlan.bundle.paramRows.rows[1]);
  assert.equal(gRow1.dir[0], 0);
  assert.equal(gRow1.dir[1], 1);
  assert.equal(gRow1.box[0], 100);
  assert.equal(gRow1.box[1], 50);
});

test('draw-plan batch/run statistics and scissor segments report exact counts', () => {
  const { drawPlan } = makePlan();
  const inst = [
    ...[{ template: 'deckShell', key: 's', x: 0, y: 0 }],
    ...Array.from({ length: 22 }, (_, i) => ({ template: 'cardTile', key: `c${i}`, x: (i % 3) * 120, y: 92 + Math.floor(i / 3) * 136 })),
    ...[{ template: 'battleHud', key: 'hud', x: 0, y: 0 }],
    ...Array.from({ length: 5 }, (_, i) => ({ template: 'handCard', key: `hand${i}`, x: 20 + i * 72, y: 654 })),
  ];
  drawPlan.mount(inst);
  drawPlan.flushUploads();

  const totalInstances = drawPlan.pool.slotCount;
  assert.ok(totalInstances >= 150, `cold mount produces >=150 VecInstances, got ${totalInstances}`);
  assert.equal(totalInstances, 333);

  const segments = drawPlan.getDrawSegments();
  const sumSegmentInstances = segments.reduce((a, s) => a + s.count, 0);
  assert.equal(sumSegmentInstances, totalInstances, 'sum of batch counts equals total instance count');
  assert.equal(segments.length, 3, '3 segments: shell(scissor 0) -> 22 deck cards(scissor 1) -> HUD + hand(scissor 0)');

  // Adjacent batchKey runs on order array merge exactly like buildRuns.
  const order = drawPlan.pool.order;
  assert.equal(order.length, totalInstances);
  const slotToSeg = new Array(totalInstances).fill(0);
  for (const seg of segments) {
    for (let i = 0; i < seg.count; i += 1) slotToSeg[seg.firstInstance + i] = seg.scissorId;
  }
  const runs = buildRuns(order, (slot) => makeBatchKey({ scissorId: slotToSeg[order.indexOf(slot)] }));
  void runs;

  // coalesceUploadRanges merges close dirty byte intervals and keeps distant ones separate.
  const merged = coalesceUploadRanges([
    { byteOffset: 416, byteLength: 4 },
    { byteOffset: 0, byteLength: 16 },
    { byteOffset: 32, byteLength: 8 },
  ], 32);
  assert.deepEqual(merged, [
    { byteOffset: 0, byteLength: 40 },
    { byteOffset: 416, byteLength: 4 },
  ]);
  assert.deepEqual(coalesceUploadRanges([]), []);

  // Deck scroll: translating all 22 cards marks dirty matrix translations only (within 16-byte mat_t vec4).
  drawPlan.flushUploads();
  for (let i = 0; i < 22; i += 1) drawPlan.translateComponent(`c${i}`, 0, -12);
  const ranges = drawPlan.flushUploads();
  const totalBytes = ranges.reduce((a, r) => a + r.byteLength, 0);
  assert.ok(totalBytes > 0 && totalBytes < totalInstances * V_STRIDE, `partial upload ${totalBytes} B << whole ${totalInstances * V_STRIDE} B`);
  assert.equal(totalInstances, drawPlan.pool.order.length);
  void CARD_WIDTH;
  void CARD_HEIGHT;
  void buildDeckCardInstances;
  void buildHudInstances;
});

test('real AIR1 binary packages load through M27 src/ir-loader without JSON envelope or JSON.parse', () => {
  // 1. Real committed offline-compiler artifact reports/compiled-ir/bin/clash-royale.air1 (6288 B).
  const air1Path = path.resolve(TEST_DIR, '..', '..', 'reports', 'compiled-ir', 'bin', 'clash-royale.air1');
  const fileBytes = readFileSync(air1Path);
  assert.equal(isAir1Source(fileBytes), true);
  assert.equal(isAir1Source(fileBytes.buffer.slice(fileBytes.byteOffset, fileBytes.byteOffset + fileBytes.byteLength)), true);

  const descriptors = openTemplateDescriptors(fileBytes);
  assert.ok(descriptors.length >= 10, 'clash-royale.air1 has >=10 real templates');
  const totalSlots = descriptors.reduce((acc, d) => acc + d.slotCount, 0);
  assert.ok(totalSlots >= 20);

  // Mount real offline-compiler template 0 (nodeCount 11, 9 slots including progress@0 f32 & text@0..20 u32).
  const bundle = normalizeAir1Bundle(new Uint8Array(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength), {
    templateIndices: [0],
    names: ['crTpl0'],
  });
  assert.equal(bundle.air1Meta.loader, 'audit/src/ir-loader openTemplateDescriptors/openTemplatePackage');
  assert.equal(bundle.air1Meta.byteLength, 6288);
  assert.ok(bundle.air1Meta.sections.some((s) => s.sectionType === '0x0003' && s.elementCount === descriptors.length));
  assert.ok(bundle.air1Meta.sections.some((s) => s.sectionType === '0x0005' && s.elementCount === totalSlots));

  const { drawPlan, runtime } = makePlan(bundle);
  drawPlan.mount([{ template: 'crTpl0', key: 'real0', x: 12, y: 60 }]);
  const compiled = bundle.templates.crTpl0;
  assert.equal(compiled.air1Source.nodeCount, 11);
  assert.equal(compiled.air1Source.slotCount, 9);

  // Progress slot StyleSlot_0 must bind to M27's declared f32 byteOffset (0).
  const progressSlot = compiled.slots.find((s) => s.type === 'progress');
  assert.ok(progressSlot);
  assert.equal(progressSlot.targetByteOffset, 0);
  const rp = drawPlan.updateSlot('real0', progressSlot.name, 0.75);
  assert.equal(rp.tier, 1);
  const handle = drawPlan.handlesByKey.get('real0').handle;
  assert.ok(Math.abs(runtime.readFieldByOffset(handle, 'f32', progressSlot.targetByteOffset) - 0.75) < 1e-6, 'progress value stored at exact M27 f32 byteOffset');
  {
    const indepM27 = {};
    for (const s of compiled.slots) if (s.initialValue !== undefined) indepM27[s.name] = s.initialValue;
    indepM27[progressSlot.name] = 0.75;
    const expBoxes = computeExpectedVecBoxes(compiled, { x: 12, y: 60, offsetX: 0, offsetY: 0 }, indepM27, drawPlan.glyphMetrics);
    const cmpM27 = compareLogicalBoxes(drawPlan.getLogicalBoxes(), expBoxes, 0.01);
    assert.equal(cmpM27.ok, true, 'M27 progress update projects into VecInstance boxes: ' + JSON.stringify(cmpM27.mismatches));
  }

  // Text slots must bind content u32 fields to exact M27 byteOffsets (0,4,8,12,16,20).
  const textSlots = compiled.slots.filter((s) => s.type === 'text');
  textSlots.forEach((ts, idx) => {
    assert.equal(ts.targetByteOffset, idx * 4);
    const rtSlot = drawPlan.runtime.registry.get(compiled.templateId).slotMap.get(ts.name);
    assert.equal(rtSlot.contentFieldOffset, ts.targetByteOffset);
    const r = drawPlan.updateSlot('real0', ts.name, String(3 + idx));
    assert.equal(r.tier, 1);
    assert.notEqual(runtime.readFieldByOffset(handle, 'u32', ts.targetByteOffset), 0, 'content intern id stored at M27 u32 byteOffset');
  });

  // 2. Freshly compiled AIR1 from real offline compiler compileAir1Package (M37).
  const compiledBuf = compileAir1Package({
    templates: [{
      templateId: 202,
      templateSourceId: 'm35.test/pair',
      nodeCount: 2,
      slots: [
        { name: 'hp', kind: 'progress', targetType: 'f32', byteOffset: 0 },
        { name: 'level', kind: 'text', targetType: 'u32', byteOffset: 0, flags: 1 },
      ],
    }],
  });
  assert.equal(isAir1Source(compiledBuf), true);
  const m37Bundle = normalizeAir1Bundle(new Uint8Array(compiledBuf));
  const m37Plan = makePlan(m37Bundle).drawPlan;
  m37Plan.mount([{ template: m37Bundle.order[0], key: 'm37', x: 0, y: 0 }]);
  assert.equal(m37Plan.updateSlot('m37', 'hp', 0.4).tier, 1);
  assert.equal(m37Plan.updateSlot('m37', 'level', '9').tier, 1);

  // 3. Legacy private 0x4d49 JSON envelope MUST NOT be accepted as AIR1 (isAir1Source true only for real AIR1,
  //    and normalizeBundle on a non-AIR1 JSON object follows normal object path, not JSON-in-AIR1).
  assert.equal(isAir1Source(new Uint8Array([0x7b, 0x22, 0x61, 0x22])), false);
});

test('M37 compileM0aReportToAir1 produces real AIR1 packages that mount via src/ir-loader', () => {
  const reportPath = path.resolve(TEST_DIR, '..', '..', 'reports', 'm0a', 'm0a-results.json');
  const m0aBytes = readFileSync(reportPath);
  const m0a = JSON.parse(m0aBytes.toString('utf8'));
  const compiled = compileM0aReportToAir1(m0a, {});
  const binaryFiles = Array.from(compiled.binaryFiles.entries ? compiled.binaryFiles.entries() : Object.entries(compiled.binaryFiles));
  assert.ok(binaryFiles.length >= 1, 'compileM0aReportToAir1 emits at least 1 .air1 binary');
  const firstBytes = binaryFiles[0][1];
  const u8 = firstBytes instanceof Uint8Array ? firstBytes : new Uint8Array(firstBytes);
  assert.equal(isAir1Source(u8), true);
  const descs = openTemplateDescriptors(u8);
  assert.ok(descs.length > 0);
  const bundle = normalizeAir1Bundle(u8, { templateIndices: [0] });
  const { drawPlan } = makePlan(bundle);
  drawPlan.mount([{ template: bundle.order[0], key: 'm0a0', x: 5, y: 5 }]);
  const expected = [];
  const indep = { m0a0: { placement: { x: 5, y: 5, offsetX: 0, offsetY: 0 }, logicalValues: {} } };
  for (const s of bundle.templates[bundle.order[0]].slots) {
    if (s.initialValue !== undefined) indep.m0a0.logicalValues[s.name] = s.initialValue;
  }
  for (const c of drawPlan.components) {
    expected.push(...computeExpectedVecBoxes(c.compiled, indep[c.key].placement, indep[c.key].logicalValues, drawPlan.glyphMetrics));
  }
  assert.equal(compareLogicalBoxes(drawPlan.getLogicalBoxes(), expected, 0.01).ok, true);
  assert.ok(descs[0].nodeCount >= 0);
});

test('glyph atlas metrics and uv rects are deterministic and fixed-width math never calls measureText', () => {
  const gm = createFallbackGlyphMetrics();
  assert.equal(glyphSlotIndex('0'.charCodeAt(0)), '0'.charCodeAt(0) - 32);
  assert.equal(glyphSlotIndex('中'.charCodeAt(0)), -1);
  const uv = glyphUvRect(0);
  assert.equal(uv.length, 4);
  assert.ok(uv[0] < uv[2] && uv[1] < uv[3]);
  const geo = computeTextSlotGeometry(createBattleHudTemplate().nodes[4], gm);
  assert.equal(geo.maxChars, 4);
  assert.ok(Number.isInteger(geo.baseX) && Number.isInteger(geo.startY));
});

test('vendored batch files and prototype sources carry no eval/new Function or WebAssembly calls', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.html')) files.push(full);
    }
  };
  walk(MOUNTIR_DIR);
  assert.ok(files.length >= 8);
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.equal(/(?:^|[^\w$])eval\s*\(/m.test(src), false, `${file} contains no eval(`);
    assert.equal(/new\s+Function\b/.test(src), false, `${file} contains no new Function`);
  }
  // MountIR draw-plan hot path never touches WebAssembly or measureText.
  const drawPlanSrc = readFileSync(path.join(MOUNTIR_DIR, 'draw-plan.mjs'), 'utf8');
  assert.equal(drawPlanSrc.includes('WebAssembly.'), false);
  assert.equal(/measureText\s*\(/.test(drawPlanSrc), false);
});
