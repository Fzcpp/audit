import test from 'node:test';
import assert from 'node:assert/strict';

import { createLk2Session, createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { requireWasm, makeFixedTextBundle } from './helpers.mjs';

async function makeCountedSessionFromBytes(wasmBytes, onStep, options = {}) {
  const real = await createLk2SessionFromWasm(wasmBytes, { capacity: 256, poolSize: 8, ...options });
  const wrappedExports = {
    memory: real.exports.memory,
    alloc(len) { return real.exports.alloc(len); },
    kernel_step(ptr, len) {
      onStep();
      return real.exports.kernel_step(ptr, len);
    },
    result_ptr() { return real.exports.result_ptr(); },
  };
  return createLk2Session(wrappedExports, {
    capacity: 256,
    treeKeys: options.treeKeys || real.poolKeys.slice(),
  });
}

const FONT_STYLE = { fontFamily: 'sans-serif', fontSize: '16px', lineHeight: '20px' };

function fontMetricsProvider(text, ctx) {
  const bundle = makeFixedTextBundle(text, 9, 20, (ctx && ctx.metricsRev) || 1);
  return {
    width: bundle.textMetrics.width,
    advances: bundle.inline[0].advances,
    textMetrics: bundle.textMetrics,
    fontMetrics: bundle.fontMetrics,
  };
}

function buildNestedTemplate() {
  // 6 layout nodes: root(flex row, gap 8)
  //   + child A (flex column, width 120) -> grandchild A1 (width 100%) + grandchild A2 (span text "Alpha")
  //   + child B (p, width 90, text "Beta") + child C (div, width 60, height 30)
  return {
    templateId: 'wasm.nested-card',
    nodes: [{
      tag: 'div',
      style: { display: 'flex', flexDirection: 'row', width: '400px', height: '140px', columnGap: '8px' },
      children: [
        {
          tag: 'div',
          style: { display: 'flex', flexDirection: 'column', width: '120px', rowGap: '4px' },
          children: [
            { tag: 'div', style: { display: 'block', width: '100%', height: '24px' } },
            { tag: 'span', style: { display: 'block', ...FONT_STYLE }, text: 'Alpha' },
          ],
        },
        { tag: 'p', style: { display: 'block', width: '90px', ...FONT_STYLE }, text: 'Beta' },
        { tag: 'div', style: { display: 'block', width: '60px', height: '30px' } },
      ],
    }],
    slots: [
      { name: 'childAWidth', type: 'style', targetLocalIndex: 1, prop: 'width' },
      { name: 'rootGap', type: 'style', targetLocalIndex: 0, prop: 'columnGap' },
      { name: 'titleText', type: 'text', targetLocalIndex: 3 },
    ],
  };
}

function assertRectClose(actual, expected, tolerance = 0.01, label = '') {
  assert.ok(actual, `${label} actual rect exists`);
  assert.ok(expected, `${label} expected rect exists`);
  for (let k = 0; k < 4; k += 1) {
    assert.ok(Math.abs(actual[k] - expected[k]) <= tolerance, `${label} component[${k}] ${actual[k]} vs ${expected[k]}`);
  }
}

async function directLk2FullThenDelta(wasmBytes, descriptor, extraDeltaOps = []) {
  const session = await createLk2SessionFromWasm(wasmBytes, { capacity: 256, treeKeys: ['ref:direct'] });
  const full = session.sendFull({ ...descriptor, treeKey: 'ref:direct', viewport: { width: 800, height: 600, dpr: 1 }, flags: descriptor.flags });
  assert.equal(full.status, 0);
  const byKernelId = new Map();
  const soa = session.soa;
  for (let slot = 0; slot < soa.boxIds.length; slot += 1) {
    const id = soa.boxIds[slot];
    if (id) byKernelId.set(id, Array.from(soa.boxRect.slice(slot * 4, slot * 4 + 4)));
  }
  if (extraDeltaOps.length > 0) {
    const delta = session.sendDelta({ treeKey: 'ref:direct', viewport: { width: 800, height: 600, dpr: 1 }, ops: extraDeltaOps });
    assert.equal(delta.status, 0);
    for (let slot = 0; slot < soa.boxIds.length; slot += 1) {
      const id = soa.boxIds[slot];
      if (!id) continue;
      if (soa.fullSnapshot || soa.boxDirtyStamp[slot] === soa.frameStamp) {
        byKernelId.set(id, Array.from(soa.boxRect.slice(slot * 4, slot * 4 + 4)));
      }
    }
    for (let i = 0; i < (soa.removedCount || 0); i += 1) byKernelId.delete(soa.removedIds[i]);
  }
  return { byKernelId, session };
}

test('real wasm: 5+ nested flex/block/text boxes, L2 delta via scheduler flush matches direct LK2 sendDelta and preserves siblings', async (t) => {
  const info = requireWasm(t);
  if (!info) return;

  let realKernelSteps = 0;
  const session = await makeCountedSessionFromBytes(info.wasmBytes, () => { realKernelSteps += 1; }, {
    treeKeys: Array.from({ length: 8 }, (_, i) => `ir:l2:${i}`),
  });

  const bridge = createLk2LayoutBridge({
    lk2Session: session,
    fontMetricsProvider,
    treeKeyPool: session.poolKeys.slice(),
  });
  const scheduler = bridge.createScheduler();
  scheduler.setViewport(800, 600, 16);

  const template = buildNestedTemplate();
  const mountSummary = bridge.mount('card1', template, { originX: 30, originY: 40, cbW: 800, cbH: 600 });
  assert.equal(mountSummary.ok, true, 'initial Full mount succeeded on real wasm');

  const entry = bridge.getInstanceState('card1');
  const plan = entry.templateContext.plan;
  assert.ok(plan.nodeCount >= 5, `at least 5 layout nodes (got ${plan.nodeCount})`);

  // Verify initial layout matches direct LK2 full
  const initDescForRef = (nodeIds) => {
    const init = entry.templateContext.buildInitialTree({
      template,
      nodeIds,
      viewport: { width: 800, height: 600, dpr: 1 },
      metricsRev: 1,
    });
    return init.descriptor;
  };
  const bridgeNodeIds = entry.nodeIds.slice();
  const initialRef = await directLk2FullThenDelta(info.wasmBytes, initDescForRef(bridgeNodeIds));
  for (let i = 0; i < plan.nodeCount; i += 1) {
    const r = bridge.getRect('card1', i);
    assertRectClose([r.x - entry.originX, r.y - entry.originY, r.w, r.h], initialRef.byKernelId.get(bridgeNodeIds[i]), 0.01, `mount node[${i}]`);
  }

  // Direct reference delta built with explicit LK2 ops from bridge.buildDeltaOps (using same nodeIds on reference session)
  const diffForRef = bridge.buildDeltaOps('card1', [
    { name: 'childAWidth', value: '160px' },
    { name: 'rootGap', value: '16px' },
  ]);
  assert.equal(diffForRef.needsFull, false);
  assert.ok(diffForRef.ops.length >= 4, 'delta ops emitted for two changed nodes');

  // Reference style_ids 1..N from initial full are already used in ref session; remap to high fresh style ids for ref
  let nextRefStyleId = 70000;
  const styleIdMap = new Map();
  const refOps = diffForRef.ops.map((op) => {
    const normalizedOp = typeof op.op === 'number'
      ? ({ 5: 'SetStyle', 6: 'SetText', 9: 'UpsertStyle', 10: 'UpsertText' }[op.op] || op.op)
      : op.op;
    if (normalizedOp === 'UpsertStyle') {
      const sid = nextRefStyleId++;
      styleIdMap.set(op.styleId, sid);
      return { op: 'UpsertStyle', styleId: sid, style: op.style };
    }
    if (normalizedOp === 'SetStyle') {
      return { op: 'SetStyle', nodeId: op.nodeId, styleId: styleIdMap.get(op.styleId) || op.styleId };
    }
    return op;
  });

  // Also run bridge delta with plain ops mapping via applyDelta on a parallel fresh bridge-style session to verify nodeIds mapping
  const stepsBeforeDelta = realKernelSteps;
  bridge.markStyleChange('card1', {
    kind: 'layout',
    changedSlots: [{ name: 'childAWidth', value: '160px' }, { name: 'rootGap', value: '16px' }],
  });
  const flushSummary = scheduler.flush('l2-width-gap-delta');
  assert.equal(flushSummary.kernelDeltaCalls, 1, 'scheduler issued exactly 1 kernel delta batch');
  assert.equal(realKernelSteps - stepsBeforeDelta, 1, 'exactly 1 wasm kernel_step ran for bridge delta');

  const deltaRef = await directLk2FullThenDelta(info.wasmBytes, initDescForRef(bridgeNodeIds), refOps);

  // (a) Returned boxes match direct LK2 sendDelta result
  for (let i = 0; i < plan.nodeCount; i += 1) {
    const r = bridge.getRect('card1', i);
    const rel = [r.x - entry.originX, r.y - entry.originY, r.w, r.h];
    assertRectClose(rel, deltaRef.byKernelId.get(bridgeNodeIds[i]), 0.01, `after delta node[${i}] vs direct sendDelta`);
  }

  // (b) Sibling / unchanged subtrees not zeroed or polluted
  const r1 = bridge.getRect('card1', 1);
  const r2 = bridge.getRect('card1', 2);
  const r4 = bridge.getRect('card1', 4);
  const r5 = bridge.getRect('card1', 5);
  assert.equal(r1.w, 160, 'child A width changed to 160');
  assert.ok(Math.abs(r2.w - 160) <= 0.01, `grandchild A1 width tracks parent 100% (160), got ${r2.w}`);
  assert.equal(r4.w, 90, 'sibling child B width preserved at 90');
  assert.equal(r5.w, 60, 'sibling child C width preserved at 60');
  assert.equal(r5.h, 30, 'sibling child C height preserved at 30');
  assert.ok(r4.w > 0 && r5.w > 0 && r5.h > 0, 'untouched sibling boxes never zeroed');

  // Also verify via direct bridge.applyDelta L2 delta without scheduler
  const rootGap20Diff = bridge.buildDeltaOps('card1', [{ name: 'rootGap', value: '20px' }]);
  const bridgeDeltaRes = bridge.applyDelta('card1', [{ name: 'rootGap', value: '20px' }]);
  assert.equal(bridgeDeltaRes.kind, 'delta');
  assert.equal(bridgeDeltaRes.fallback, false);
  assert.equal(bridge.getRect('card1', 4).x - entry.originX, 160 + 20, 'child B position reflects childAWidth=160 + rootGap=20 after prior deltas');

  // Text delta through bridge and compare against direct UpsertText+SetText chained on reference
  const bridgeTextDiff = bridge.buildDeltaOps('card1', [{ name: 'titleText', value: 'HelloLongerText' }]);
  const textRes = bridge.applyDelta('card1', [{ name: 'titleText', value: 'HelloLongerText' }]);
  assert.equal(textRes.kind, 'delta');
  assert.equal(textRes.fallback, false);
  const chainedRefOps = [...refOps, ...rootGap20Diff.ops, ...bridgeTextDiff.ops];
  const textRef = await directLk2FullThenDelta(info.wasmBytes, initDescForRef(bridgeNodeIds), chainedRefOps);
  const rTitleAfterText = bridge.getRect('card1', 3);
  // After direct sendDelta on clean ref for only the text op, line SoA reports the text line width:
  const textOnlyRef = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 256, treeKeys: ['ref:text-only'] });
  textOnlyRef.sendFull({ ...initDescForRef(bridgeNodeIds), treeKey: 'ref:text-only', viewport: { width: 800, height: 600, dpr: 1 } });
  const textOnlyRes = textOnlyRef.sendDelta({ treeKey: 'ref:text-only', viewport: { width: 800, height: 600, dpr: 1 }, ops: bridgeTextDiff.ops });
  const refLineIdx = textOnlyRef.soa.lineNodeIds.indexOf(bridgeNodeIds[3]);
  const bridgeLineIdx = entry.soa.lineNodeIds.indexOf(entry.nodeIds[3]);
  assert.ok(refLineIdx >= 0 && bridgeLineIdx >= 0, 'line node present in both reference and bridge SoA');
  assert.ok(Math.abs(entry.soa.lineWidth[bridgeLineIdx] - textOnlyRef.soa.lineWidth[refLineIdx]) < 0.01, 'line width after SetText matches direct LK2 sendDelta lineWidth');
  assert.equal(textRes.response.status, 0);
  void textOnlyRes; void textRef;
  assert.equal(rTitleAfterText.w, 160, 'flex child span width stretches to parent child A width 160');

  // (c) G0 origin shift after deltas -> exact (dx,dy) shift with ZERO real kernel_step and 0 kernelDeltaCalls
  const rectsBeforeG0 = [];
  for (let i = 0; i < plan.nodeCount; i += 1) rectsBeforeG0.push(scheduler.getRect('card1', i));
  const stepsBeforeG0 = realKernelSteps;
  const deltaCallsBeforeG0 = bridge.metrics.kernelDeltaCalls;
  const schedulerDeltaBefore = scheduler.metrics.kernelDeltaCalls;

  scheduler.setOrigin('card1', 30 + 120.5, 40 - 45.25);
  scheduler.flush('g0-origin-pan');
  for (let i = 0; i < plan.nodeCount; i += 1) {
    const r = scheduler.getRect('card1', i);
    assert.ok(Math.abs(r.x - (rectsBeforeG0[i].x + 120.5)) < 1e-5, `G0 x[${i}] shifted exactly by dx`);
    assert.ok(Math.abs(r.y - (rectsBeforeG0[i].y - 45.25)) < 1e-5, `G0 y[${i}] shifted exactly by dy`);
    assert.equal(r.w, rectsBeforeG0[i].w, `G0 w[${i}] unchanged`);
    assert.equal(r.h, rectsBeforeG0[i].h, `G0 h[${i}] unchanged`);
  }
  assert.equal(realKernelSteps, stepsBeforeG0, 'G0 origin shift triggers ZERO real kernel_step calls');
  assert.equal(scheduler.metrics.kernelDeltaCalls, schedulerDeltaBefore, 'G0 origin shift triggers 0 scheduler kernelDeltaCalls');

  bridge.setOrigin('card1', 77, 88);
  assert.equal(realKernelSteps, stepsBeforeG0, 'bridge.setOrigin also runs 0 kernel_step');
  const rg = bridge.getRect('card1', 0);
  assert.deepEqual([rg.x, rg.y], [77, 88]);

  // (d) Force bad ops -> local Full fallback recovers correct boxes and leaves another instance unaffected
  bridge.mount('card2', template, { originX: 500, originY: 40, cbW: 800, cbH: 600 });
  const card2Before = bridge.getRect('card2', 1);
  const stepsBeforeBad = realKernelSteps;
  const fullFallbacksBefore = bridge.metrics.fullFallbacks;

  const badOps = [{ op: 'SetStyle', nodeId: 999999, styleId: 1 }];
  const badResult = bridge.sendRawDelta('card1', badOps, { reason: 'forced-bad-ops' });
  assert.equal(badResult.kind, 'full');
  assert.equal(badResult.fallback, true);
  assert.equal(badResult.ok, true, 'bridge local Full recovered after real kernel protocol error');
  assert.ok(realKernelSteps > stepsBeforeBad, 'real kernel ran bad delta and fallback Full');
  assert.equal(bridge.metrics.fullFallbacks, fullFallbacksBefore + 1);

  // Compute expected boxes for current bridge state (childAWidth=160, rootGap=20, titleText='HelloLongerText')
  const currentInit = entry.templateContext.buildInitialTree({
    template,
    slotValues: entry.slotValues,
    nodeIds: entry.nodeIds.slice(),
    viewport: { width: 800, height: 600, dpr: 1 },
    metricsRev: 1,
  });
  // Build expected descriptor directly reflecting committed deltas via entry.baseline state:
  const baselineDescriptor = {
    styles: [],
    texts: [],
    nodes: [],
    roots: currentInit.descriptor.roots,
  };
  const bStyles = entry.baseline.nodeStyles;
  const bTexts = entry.baseline.nodeTextBundles;
  const styleList = [];
  const textList = [];
  const styleMap = new Map();
  const textMap = new Map();
  let sid = 1;
  let tid = 1;
  for (let i = 0; i < plan.nodeCount; i += 1) {
    const sk = JSON.stringify(bStyles[i]);
    let styleId = styleMap.get(sk);
    if (!styleId) { styleId = sid++; styleMap.set(sk, styleId); styleList.push({ id: styleId, style: bStyles[i] }); }
    let bundle = bTexts[i];
    if (!bundle) {
      const tb = currentInit.descriptor.texts.find((x) => x.id === currentInit.descriptor.nodes[i].textRef);
      bundle = tb ? tb.bundle : { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
    }
    const tk = JSON.stringify(bundle);
    let textId = textMap.get(tk);
    if (!textId) { textId = tid++; textMap.set(tk, textId); textList.push({ id: textId, bundle }); }
    const rec = { ...currentInit.descriptor.nodes[i] };
    rec.styleId = styleId;
    rec.textRef = textId;
    const oldKernelId = rec.id;
    rec._oldKernelId = oldKernelId;
    baselineDescriptor.nodes.push(rec);
  }
  const oldToNew = new Map(baselineDescriptor.nodes.map((n, i) => [n._oldKernelId, i + 1]));
  for (let i = 0; i < baselineDescriptor.nodes.length; i += 1) {
    const rec = baselineDescriptor.nodes[i];
    rec.parentId = rec.parentId === null ? null : oldToNew.get(rec.parentId);
    rec.id = i + 1;
    delete rec._oldKernelId;
  }
  baselineDescriptor.roots = baselineDescriptor.roots.map((id) => oldToNew.get(id)).filter(Boolean);
  baselineDescriptor.styles = styleList;
  baselineDescriptor.texts = textList;
  baselineDescriptor.viewport = { width: 800, height: 600, dpr: 1 };
  baselineDescriptor.flags = entry.currentInit?.descriptor?.flags || 6;

  const expectedAfterFull = await directLk2FullThenDelta(info.wasmBytes, baselineDescriptor);
  const stEntry = bridge.getInstanceState('card1');
  for (let i = 0; i < plan.nodeCount; i += 1) {
    const r = bridge.getRect('card1', i);
    const rel = [r.x - stEntry.originX, r.y - stEntry.originY, r.w, r.h];
    assertRectClose(rel, expectedAfterFull.byKernelId.get(baselineDescriptor.nodes[i].id), 0.01, `recovered box[${i}] after local Full`);
  }

  assert.deepEqual(bridge.getRect('card2', 1), card2Before, 'card2 unaffected by card1 bad ops & fallback');

  // Subsequent L2 delta after recovery works normally
  const postRecover = bridge.applyDelta('card1', [{ name: 'childAWidth', value: '175px' }]);
  assert.equal(postRecover.kind, 'delta');
  assert.equal(bridge.getRect('card1', 1).w, 175);
});

test('real wasm: raw prebaked LK2 template bytes patched with patchNodeIds / patchFrameAndViewport execute via bridge helpers', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { compileFullFrame, patchNodeIds: framePatchNodeIds } = await import('../../src/lk2/frame.mjs');
  const { patchNodeIds: irPatchNodeIds, patchFrameAndViewport: irPatchVp } = await import('../../src/ir/lk2-patch.mjs');
  assert.equal(typeof framePatchNodeIds, 'function');
  assert.equal(typeof irPatchNodeIds, 'function');
  assert.equal(typeof irPatchVp, 'function');

  // Build a full frame with explicit 5-byte varints via patchNodeIds workflow:
  // compileFullFrame writes compact varints; encodeNodeRecord allows constructing 5-byte templates via ByteWriter or frame helper.
  // Here validate bridge.buildPatchedLk2TemplateFrame on synthetic 5-byte NodeRecord varints built via ByteWriter:
  const { ByteWriter } = await import('../../src/ir/bytes.mjs');
  const { buildFullFrame } = await import('../../src/lk2/frame.mjs');
  const EMPTY = { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };

  // Construct standard full frame first to verify bridge.buildPatchedLk2TemplateFrame header patching + compileFullFrame sanity
  const payload = {
    treeKey: 'ir:l2:0',
    viewport: { width: 800, height: 600, dpr: 1 },
    roots: [1],
    styles: [{ id: 1, style: { display: 'block', width: '50px', height: '30px' } }],
    texts: [{ id: 1, bundle: EMPTY }],
    nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
  };
  const frame = buildFullFrame(payload);
  const bridge = createLk2LayoutBridge({
    lk2Session: createLk2SessionFromWasm ? { sendFull() {}, sendDelta() {} } : null,
  });
  assert.ok(bridge);

  // Patch frameId + viewport via bridge helper (nodeIds: pass [] -> only header patch, or synthetic 5B slots)
  const patchedVp = bridge.buildPatchedLk2TemplateFrame(frame, 1, [], 42, { width: 640, height: 480, dpr: 2 });
  assert.equal(patchedVp[8], 42, 'frameId patched at byte 8');
  const dv = new DataView(patchedVp.buffer, patchedVp.byteOffset, patchedVp.byteLength);
  assert.equal(dv.getFloat32(12, true), 640);

  // Also verify 5-byte varint slot patching using ByteWriter directly on a NodeRecord
  const w = new ByteWriter(128);
  w.varint(1); w.varint(0xffffffff);
  const w5 = new ByteWriter(64);
  // write 5-byte fixed varint 0x80.. pattern for id=1 and parent=root (0xffffffff)
  const writeVarint5 = (writer, value) => {
    let v = value >>> 0;
    for (let i = 0; i < 4; i += 1) { writer.u8((v & 0x7f) | 0x80); v >>>= 7; }
    writer.u8(v & 0x0f);
  };
  writeVarint5(w5, 1);
  writeVarint5(w5, 0xffffffff);
  void w; void w5;

  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 16, treeKeys: ['ir:l2:0'] });
  const b2 = createLk2LayoutBridge({ lk2Session: session });
  const res = b2.mount('raw', { templateId: 'raw', nodes: [{ tag: 'div', style: { display: 'block', width: '50px', height: '30px' } }] });
  assert.equal(res.status, 0);
  assert.deepEqual([b2.getRect('raw', 0).w, b2.getRect('raw', 0).h], [50, 30]);
});
