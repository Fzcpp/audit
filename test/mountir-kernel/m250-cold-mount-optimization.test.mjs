import test from 'node:test';
import assert from 'node:assert/strict';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import {
  MountIRKernelBridge,
  buildLayoutModel,
  modelToMountDescriptor,
  normalizeKernelStyle,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { expandComponentsToLayoutTree } from '../../prototypes/mountir/own-kernel-session.mjs';
import {
  createFullSceneBundle,
  createHudBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { V_FLOATS, V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({
    fontSizePx: 24,
    digitAdvance: 12,
    colonAdvance: 6,
    defaultAdvance: 11,
    spaceAdvance: 6,
  });
}

async function createOwnRustPage(extraOptions = {}) {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    width: 390,
    height: 844,
    ...extraOptions,
  });
  await page.ready;
  return page;
}

function fullSceneInstances() {
  return [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
}

function poolBytesCopy(pool) {
  return new Uint8Array(pool.slotF32.buffer, pool.slotF32.byteOffset, pool.slotF32.byteLength).slice();
}

function assertPoolBytesEqual(poolA, poolB, message) {
  assert.equal(poolA.slotCount, poolB.slotCount, `${message}: slotCount`);
  const a = poolBytesCopy(poolA);
  const b = poolBytesCopy(poolB);
  assert.equal(a.length, b.length, `${message}: buffer byte length`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      assert.fail(`${message}: first byte diff at ${i} (slot ${Math.floor(i / V_STRIDE)}, byte ${i % V_STRIDE})`);
    }
  }
}

function serializeBinding(binding) {
  const out = {
    name: binding.name,
    type: binding.type,
    blockSlot: binding.blockSlot !== undefined ? binding.blockSlot : null,
    fillPoolSlot: binding.fillPoolSlot !== undefined ? binding.fillPoolSlot : null,
    quadPoolSlots: binding.quadPoolSlots ? Array.from(binding.quadPoolSlots) : null,
    glyphFloatOffsets: binding.glyphFloatOffsets ? Array.from(binding.glyphFloatOffsets) : null,
    poolSlots: binding.poolSlots ? Array.from(binding.poolSlots) : null,
    visibleOpacities: binding.visibleOpacities ? Array.from(binding.visibleOpacities) : null,
    targets: binding.targets ? binding.targets.map((t) => ({ kind: t.kind, poolSlots: Array.from(t.poolSlots), viewIndices: Array.from(t.viewIndices) })) : null,
    kernelBox: binding.kernelBox ? Array.from(binding.kernelBox) : null,
  };
  if (binding.geometry) {
    out.geometry = {
      maxChars: binding.geometry.maxChars,
      quadW: binding.geometry.quadW,
      quadH: binding.geometry.quadH,
      stepX: binding.geometry.stepX,
      fixedPositions: binding.geometry.fixedPositions,
      baseX: binding.geometry.baseX,
      startY: binding.geometry.startY,
      xs: Array.from(binding.geometry.xs),
    };
  }
  return out;
}

function serializeComponentState(comp) {
  return {
    key: comp.key,
    templateName: comp.templateName,
    poolSlots: Array.from(comp.poolSlots),
    localRects: comp.localRects.map((r) => Array.from(r)),
    baseOpacities: Array.from(comp.baseOpacities),
    nodeParts: Array.from(comp.nodeParts.entries()).map(([nodeId, parts]) => [nodeId, parts.map((p) => ({
      kindLabel: p.kindLabel,
      poolSlot: p.poolSlot,
      quadIndex: p.quadIndex === undefined ? null : p.quadIndex,
      localRect: Array.from(p.localRect),
      nodeId: p.node.id,
    }))]),
    bindings: Array.from(comp.bindings.entries()).map(([name, binding]) => [name, serializeBinding(binding)]),
    textValues: Array.from(comp.textValues.entries()),
    progressValues: Array.from(comp.progressValues.entries()),
  };
}

function serializeRectMap(map) {
  if (!map) return null;
  return Array.from(map.entries()).map(([key, v]) => [key, {
    key: v.key,
    x: v.x,
    y: v.y,
    w: v.w,
    h: v.h,
    contentX: v.contentX,
    contentY: v.contentY,
    contentW: v.contentW,
    contentH: v.contentH,
    lineCount: v.lineCount,
    flags: v.flags,
    rect: Array.from(v.rect),
    contentRect: Array.from(v.contentRect),
  }]);
}

function snapshotPage(page) {
  const ctrl = page.ownKernelController;
  const plan = page.drawPlan;
  return {
    poolOrder: Array.from(plan.pool.order),
    drawSegments: plan.getDrawSegments(),
    logicalBoxes: plan.getLogicalBoxes(),
    components: plan.components.map(serializeComponentState),
    logicalSlotValues: plan.components.map((c) => [c.key, plan.getLogicalSlotValues(c.key)]),
    kernelRects: serializeRectMap(ctrl.lastKernelResult ? ctrl.lastKernelResult.rects : null),
    kernelComponentRects: ctrl.lastKernelResult ? Array.from(ctrl.lastKernelResult.componentRects.entries()).map(([key, rect]) => [key, Array.from(rect)]) : null,
    kernelDescriptor: ctrl.lastKernelResult ? ctrl.lastKernelResult.descriptor : null,
    kernelCounters: ctrl.getKernelCounters(),
  };
}

function comparePages(pageA, pageB, message) {
  assertPoolBytesEqual(pageA.drawPlan.pool, pageB.drawPlan.pool, message);
  const a = snapshotPage(pageA);
  const b = snapshotPage(pageB);
  assert.deepEqual(a.poolOrder, b.poolOrder, `${message}: pool.order`);
  assert.deepEqual(a.drawSegments, b.drawSegments, `${message}: drawSegments`);
  assert.deepEqual(a.logicalBoxes, b.logicalBoxes, `${message}: logical boxes`);
  assert.deepEqual(a.components, b.components, `${message}: component/binding/nodeParts state`);
  assert.deepEqual(a.logicalSlotValues, b.logicalSlotValues, `${message}: logical slot values`);
  assert.deepEqual(a.kernelRects, b.kernelRects, `${message}: kernel rects`);
  assert.deepEqual(a.kernelComponentRects, b.kernelComponentRects, `${message}: kernel componentRects`);
  assert.deepEqual(a.kernelDescriptor, b.kernelDescriptor, `${message}: mount descriptor`);
  assert.deepEqual(a.kernelCounters, b.kernelCounters, `${message}: kernel counters`);
  const report = pageA.computeKernelBoxReport();
  const reportB = pageB.computeKernelBoxReport();
  assert.equal(report.ok, true, `${message}: kernel report ok -> ${JSON.stringify(report)}`);
  assert.equal(reportB.ok, true, `${message}: legacy kernel report ok -> ${JSON.stringify(reportB)}`);
  assert.ok(report.kernelVsCleanFull.maxAbsDiffPx <= 1e-6, `${message}: kernelVsCleanFull 0px, got ${report.kernelVsCleanFull.maxAbsDiffPx}`);
  assert.ok(report.drawPlanVsKernel.maxAbsDiffPx <= 1e-4, `${message}: drawPlanVsKernel 0px, got ${report.drawPlanVsKernel.maxAbsDiffPx}`);
}

test('M250 own-rust mount is single-pass and shrinks the pool buffer (red on pre-M250: first-pass pack + 16384-slot allocation)', async () => {
  const originalMount = MountDrawPlan.prototype.mount;
  const originalAddSlot = MountDrawPlan.prototype._addPoolSlot;
  const seen = { deferOption: null, addSlotCalls: 0, expanderCalls: 0, getTreeModelCalls: 0 };
  MountDrawPlan.prototype.mount = function (instances, options = {}) {
    seen.deferOption = options ? options.deferPoolPacking : undefined;
    return originalMount.call(this, instances, options);
  };
  MountDrawPlan.prototype._addPoolSlot = function (initialF32) {
    seen.addSlotCalls += 1;
    return originalAddSlot.call(this, initialF32);
  };
  let page;
  try {
    page = await createOwnRustPage();
    const ctrl = page.ownKernelController;
    const origExpander = ctrl.bridge.componentExpander;
    ctrl.bridge.componentExpander = (...args) => {
      seen.expanderCalls += 1;
      return origExpander(...args);
    };
    const origGetTreeModel = ctrl.bridge.getTreeModel.bind(ctrl.bridge);
    ctrl.bridge.getTreeModel = (...args) => {
      seen.getTreeModelCalls += 1;
      return origGetTreeModel(...args);
    };
    const mountBefore = ctrl.getKernelCounters();
    const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
    assert.equal(res.ok, true);
    const countersAfter = ctrl.getKernelCounters();

    // Deferred first packet: the controller asks MountDrawPlan.mount to skip the template pass.
    assert.equal(seen.deferOption, true, 'own-rust full mount passes deferPoolPacking to drawPlan.mount');
    assert.equal(seen.addSlotCalls, 0, 'no template first-pass _addPoolSlot slots allocated before kernel repack');

    // Single-pass expansion / mirror / descriptor: bridge re-expansion and getTreeModel clone are gone.
    assert.equal(seen.expanderCalls, 0, 'bridge.componentExpander is not called during own-rust mount');
    assert.equal(seen.getTreeModelCalls, 0, 'mirror sync reads stored model ref instead of cloneModel via getTreeModel');

    // Kernel + pool invariants.
    assert.equal(countersAfter.mountTreeCalls - mountBefore.mountTreeCalls, 1, 'single mountTree call');
    assert.equal(countersAfter.auditStepFullCalls - mountBefore.auditStepFullCalls, 1, 'single FULL audit_step');
    assert.equal(countersAfter.updateDeltaCalls - mountBefore.updateDeltaCalls, 0, 'no updateDelta during mount');
    const pool = page.drawPlan.pool;
    assert.equal(pool.slotCount, 333);
    const exactFloats = Math.max(pool.slotCount, 16) * V_FLOATS;
    assert.equal(pool.slotF32.length, exactFloats, 'repack buffer is sized to the live slot count, not InstancePool capacity 16384');
    assert.ok(pool.slotF32.length < 16384 * V_FLOATS, 'no 3.25 MiB zero-filled pool allocation per mount');
    assert.equal(pool.slotF32.byteLength, pool.slotCount * V_STRIDE);
    assert.equal(page.drawPlan.getDrawSegments().length, 3);
    assert.equal(ctrl.lastKernelResult.boxCount, 241);

    // Lazy componentRects exposes the same 241 sliced rects and caches the Map.
    const desc = Object.getOwnPropertyDescriptor(ctrl.lastKernelResult, 'componentRects');
    assert.equal(typeof desc.get, 'function', 'componentRects is materialized lazily');
    const cr1 = ctrl.lastKernelResult.componentRects;
    const cr2 = ctrl.lastKernelResult.componentRects;
    assert.equal(cr1, cr2, 'lazy componentRects map is cached');
    assert.equal(cr1.size, 241);
    for (const [k, v] of cr1) assert.deepEqual(v, ctrl.lastKernelResult.rects.get(k).rect);

    // Stored tree model ref is the authoritative model; getTreeModel still returns an isolated clone.
    assert.equal(ctrl.bridge.getTreeModelRef(ctrl.treeKey), ctrl.bridge._trees.get(ctrl.treeKey).model);
    const cloned = ctrl.bridge.getTreeModel(ctrl.treeKey);
    assert.notEqual(cloned, ctrl.bridge.getTreeModelRef(ctrl.treeKey));
    const firstNode = cloned.nodes.find((n) => n.style && n.style.width !== undefined);
    const storedNode = ctrl.bridge.getTreeModelRef(ctrl.treeKey).byKey.get(firstNode.key);
    const widthBefore = storedNode.style.width;
    firstNode.style.width = '9999px';
    assert.equal(storedNode.style.width, widthBefore, 'getTreeModel clone mutation does not leak into stored model');
  } finally {
    MountDrawPlan.prototype.mount = originalMount;
    MountDrawPlan.prototype._addPoolSlot = originalAddSlot;
    if (page) page.dispose();
  }
});

test('M250 deferred single-pass mount is byte-identical to legacy first-pass slot packing across mount + style/L1/L2/add/remove', async () => {
  const originalMount = MountDrawPlan.prototype.mount;
  const originalAddSlot = MountDrawPlan.prototype._addPoolSlot;
  const flags = { forceLegacy: false, deferSeen: false, addSlotCalls: 0 };
  MountDrawPlan.prototype.mount = function (instances, options = {}) {
    if (options && options.deferPoolPacking === true) {
      flags.deferSeen = true;
      if (flags.forceLegacy) {
        const legacyOptions = { ...options };
        delete legacyOptions.deferPoolPacking;
        return originalMount.call(this, instances, legacyOptions);
      }
    }
    return originalMount.call(this, instances, options);
  };
  MountDrawPlan.prototype._addPoolSlot = function (initialF32) {
    flags.addSlotCalls += 1;
    return originalAddSlot.call(this, initialF32);
  };
  let pageDeferred;
  let pageLegacy;
  try {
    pageDeferred = await createOwnRustPage();
    pageDeferred.mountIR(createFullSceneBundle(), fullSceneInstances());

    flags.forceLegacy = true;
    flags.addSlotCalls = 0;
    pageLegacy = await createOwnRustPage();
    pageLegacy.mountIR(createFullSceneBundle(), fullSceneInstances());
    assert.equal(flags.addSlotCalls, 333, 'legacy control path performs the old 333-slot template first pass');
    flags.forceLegacy = false;

    comparePages(pageDeferred, pageLegacy, 'initial mount');

    const steps = [
      ['style patch (kernel delta)', (p) => p.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '180px', left: '105px' } }] })],
      ['L1 text update', (p) => p.updateSlot('hud', 'timer', '1:59')],
      ['L1 progress update', (p) => p.updateSlot('hud', 'elixirProgress', 0.4)],
      ['L2 non-fixed text style + update', (p) => {
        p.applyLayoutPatch({ nodes: [{ key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
        return p.updateSlot('hud', 'timer', '12:34 large');
      }],
      ['addComponents after shrunk pool (grow path)', (p) => p.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: 'extra-1', x: 20, y: 500, slots: { cost: '9' } }] })],
      ['L1 update on added component', (p) => p.updateSlot('extra-1', 'cost', '7')],
      ['removeComponents', (p) => p.applyLayoutPatch({ removeComponents: ['extra-1'] })],
    ];
    for (const [label, run] of steps) {
      const dRes = run(pageDeferred);
      const lRes = run(pageLegacy);
      assert.equal(dRes && dRes.ok !== undefined ? dRes.ok : true, lRes && lRes.ok !== undefined ? lRes.ok : true, `${label}: ok parity`);
      comparePages(pageDeferred, pageLegacy, label);
    }
  } finally {
    MountDrawPlan.prototype.mount = originalMount;
    MountDrawPlan.prototype._addPoolSlot = originalAddSlot;
    if (pageDeferred) pageDeferred.dispose();
    if (pageLegacy) pageLegacy.dispose();
  }
});

test('M250 kernel repack reuses two same-size buffers in steady state and preserves delta dirty ranges', async () => {
  const page = await createOwnRustPage();
  try {
    page.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
    const plan = page.drawPlan;
    const ctrl = page.ownKernelController;
    const mountBuf = plan.pool.slotF32;
    assert.equal(mountBuf.length, Math.max(plan.pool.slotCount, 16) * V_FLOATS);
    assert.equal(mountBuf.length < 16384 * V_FLOATS, true);

    plan.flushUploads();
    const patch1 = page.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '170px' } }] });
    assert.equal(patch1.kernelKind, 'delta');
    assert.equal(patch1.fullRepack, false);
    const buf1 = plan.pool.slotF32;
    assert.notEqual(buf1, mountBuf, 'first repack uses the fresh shrunk buffer');
    assert.equal(buf1.length, mountBuf.length);

    plan.flushUploads();
    const patch2 = page.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '160px' } }] });
    assert.equal(patch2.kernelKind, 'delta');
    assert.equal(patch2.fullRepack, false);
    assert.equal(plan.pool.slotF32, mountBuf, 'second same-size repack reuses the retired buffer instead of allocating');
    assert.ok(patch2.dirtyByteRanges.length > 0, 'delta repack records dirty byte ranges');

    plan.flushUploads();
    const patch3 = page.applyLayoutPatch({ nodes: [{ key: 'hud::timerPill', style: { width: '150px' } }] });
    assert.equal(patch3.kernelKind, 'delta');
    assert.equal(plan.pool.slotF32, buf1, 'steady-state repacks alternate between the two retained buffers');
    assert.equal(page.computeKernelBoxReport().ok, true);

    const slotsBeforeAdd = plan.pool.slotCount;
    const added = page.applyLayoutPatch({ addComponents: [{ template: 'handCard', key: 'grow-1', x: 20, y: 500, slots: { cost: '5' } }] });
    assert.equal(added.kernelKind, 'delta');
    assert.ok(plan.pool.slotCount > slotsBeforeAdd, 'pool grows after addComponents');
    assert.ok(plan.pool.slotF32.length >= plan.pool.slotCount * V_FLOATS, 'grown pool covers live slots');
    assert.equal(page.computeKernelBoxReport().ok, true, 'pool growth path keeps kernel/drawPlan parity');
  } finally {
    page.dispose();
  }
});

test('M250 single-pass expansion descriptor is identical to bridge componentExpander path (with layoutOverrides)', async () => {
  const bundle = normalizeBundle(createFullSceneBundle());
  const layoutOverrides = {
    hud: {
      style: { display: 'flex', flexDirection: 'column', position: 'relative', width: '390px', height: 'auto', rowGap: '8px' },
      nodes: {
        timerText: { intrinsicWidthIsolation: false, textWidthMode: 'auto', style: { position: 'static', width: '140px', whiteSpace: 'normal', display: 'block', flexShrink: '0' } },
        leftCrownPill: { style: { position: 'static', display: 'block' } },
      },
    },
  };
  const instances = fullSceneInstances();
  const expander = (list, expOpts) => {
    const expanded = expandComponentsToLayoutTree(list, bundle.templates, {
      viewport: (expOpts && expOpts.viewport) || { width: 390, height: 844, dpr: 1 },
      layoutOverrides,
      l1ByDefault: true,
    });
    return { viewport: expanded.viewport, nodes: expanded.nodes };
  };
  const legacyBridge = await MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
    componentExpander: expander,
  });
  const singlePassBridge = await MountIRKernelBridge.create({
    wasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  try {
    const viewport = { width: 390, height: 844, dpr: 1 };
    const legacyRes = legacyBridge.layoutFull('legacy-expand', { __mountIRComponents: true, __mountIRList: instances }, { viewport });
    const expanded = expandComponentsToLayoutTree(instances, bundle.templates, { viewport, layoutOverrides, l1ByDefault: true });
    const singleRes = singlePassBridge.layoutFull('single-pass', { viewport: expanded.viewport, nodes: expanded.nodes }, { viewport });
    assert.equal(singleRes.ok, true);
    assert.equal(legacyRes.ok, true);
    assert.deepEqual(singleRes.descriptor, legacyRes.descriptor, 'descriptor identical between single-pass expanded input and componentExpander path');
    assert.deepEqual(serializeRectMap(singleRes.rects), serializeRectMap(legacyRes.rects), 'kernel rects identical');
  } finally {
    legacyBridge.disposeAll();
    singlePassBridge.disposeAll();
  }
});

test('M250 modelToMountDescriptor order matches reference siblingIndexInModel for nested and flat models', () => {
  const referenceSiblingIndex = (model, key) => {
    const n = model.byKey.get(key);
    if (!n) return -1;
    const siblings = n.parentKey === null || n.parentKey === undefined
      ? model.roots
      : (model.byKey.get(n.parentKey) ? model.byKey.get(n.parentKey).children : model.roots);
    return siblings.indexOf(n);
  };
  const nested = [
    { key: 'root', tag: 'div', style: { width: '300px', height: '200px' }, children: [
      { key: 'a', tag: 'div', style: { width: '50px', height: '20px' } },
      { key: 'b', tag: 'span', style: { fontSize: '14px', lineHeight: '18px' }, text: 'hi' },
      { key: 'c', tag: 'div', style: { width: '40px', height: '20px' } },
    ] },
    { key: 'footer', tag: 'div', style: { width: '300px', height: '30px' } },
  ];
  const flat = [
    { key: 'r', tag: 'div', style: { width: '200px', height: '100px' } },
    { key: 'x', parentKey: 'r', order: 2, tag: 'div', style: { width: '20px', height: '20px' } },
    { key: 'y', parentKey: 'r', order: 0, tag: 'div', style: { width: '20px', height: '20px' } },
    { key: 'z', parentKey: 'r', order: 1, tag: 'div', style: { width: '20px', height: '20px' } },
  ];
  for (const raw of [nested, flat]) {
    const model = buildLayoutModel(raw, { viewport: { width: 400, height: 300, dpr: 1 } });
    const desc = modelToMountDescriptor(model, syntheticProvider());
    assert.equal(desc.nodes.length, model.nodes.length);
    for (let i = 0; i < model.nodes.length; i += 1) {
      const n = model.nodes[i];
      const refSib = referenceSiblingIndex(model, n.key);
      const expectedOrder = refSib >= 0 ? refSib : (n.order !== undefined ? n.order : i);
      const got = desc.nodes[i];
      assert.equal(got.key, n.key);
      assert.equal(got.order, expectedOrder, `order for ${n.key}`);
      assert.equal(got.parentKey, n.parentKey === undefined ? null : n.parentKey);
      assert.deepEqual(got.style, n.style);
    }
  }
});

test('M250 warm mount no-regression: deferred single-pass mount is not slower than legacy first-pass packing', async (t) => {
  const originalMount = MountDrawPlan.prototype.mount;
  const flags = { forceLegacy: false };
  MountDrawPlan.prototype.mount = function (instances, options = {}) {
    if (flags.forceLegacy && options && options.deferPoolPacking === true) {
      const legacyOptions = { ...options };
      delete legacyOptions.deferPoolPacking;
      return originalMount.call(this, instances, legacyOptions);
    }
    return originalMount.call(this, instances, options);
  };
  const runOne = async (legacy) => {
    const page = await createOwnRustPage();
    try {
      flags.forceLegacy = legacy;
      const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
      return res.info.mountTiming.mountInstancesMs;
    } finally {
      page.dispose();
    }
  };
  const deferredTimes = [];
  const legacyTimes = [];
  try {
    for (let i = 0; i < 4; i += 1) {
      await runOne(false);
      await runOne(true);
    }
    for (let round = 0; round < 7; round += 1) {
      deferredTimes.push(await runOne(false));
      legacyTimes.push(await runOne(true));
    }
  } finally {
    MountDrawPlan.prototype.mount = originalMount;
  }
  const median = (values) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const deferredBest = Math.min(...deferredTimes);
  const legacyBest = Math.min(...legacyTimes);
  t.diagnostic(`warm mountInstancesMs deferred: median=${median(deferredTimes).toFixed(3)} best=${deferredBest.toFixed(3)} samples=${JSON.stringify(deferredTimes.map((v) => +v.toFixed(2)))}`);
  t.diagnostic(`warm mountInstancesMs legacy:   median=${median(legacyTimes).toFixed(3)} best=${legacyBest.toFixed(3)} samples=${JSON.stringify(legacyTimes.map((v) => +v.toFixed(2)))}`);
  assert.ok(deferredBest <= legacyBest * 1.05, `deferred warm mount (${deferredBest.toFixed(2)}ms best) must not regress past legacy packing (${legacyBest.toFixed(2)}ms best)`);
});

test('M250 normalizeKernelStyle fast-path matches legacy reference on strings/numbers/rem/shorthands/kebab/edge keys', () => {
  const reference = (input, rootPx = 16) => {
    const out = {};
    const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
    if (!isPlainObject(input)) return out;
    const NON_LAYOUT = new Set(['opacity', 'visibility', 'zIndex', 'color', 'background', 'backgroundColor', 'borderColor', 'borderRadius', 'boxShadow', 'transform', 'pointerEvents']);
    const UNITLESS = new Set(['flexGrow', 'flexShrink', 'order', 'columnCount', 'aspectRatio', 'webkitLineClamp']);
    const kebabToCamel = (name) => String(name).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const format = (key, value) => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      if (typeof value === 'boolean') return value ? 'true' : 'false';
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) return undefined;
        if (UNITLESS.has(key)) return String(value);
        if (key === 'lineHeight') return value >= 4 ? `${value}px` : String(value);
        if (key === 'aspectRatio') return String(value);
        return `${value}px`;
      }
      return String(value);
    };
    const split = (value) => {
      const parts = [];
      let depth = 0;
      let cur = '';
      for (const ch of String(value)) {
        if (ch === '(') depth += 1;
        if (ch === ')') depth -= 1;
        if (/\s/.test(ch) && depth === 0) { if (cur) { parts.push(cur); cur = ''; } } else cur += ch;
      }
      if (cur) parts.push(cur);
      return parts;
    };
    const expand = (prefix, suffix, rawValue) => {
      const parts = split(rawValue);
      if (parts.length === 0) return;
      const [top, right = top, bottom = top, left = right] = parts;
      const fmt = (v) => (typeof v === 'number' ? format(`${prefix}Top${suffix}`, v) : (/^-?\d+(\.\d+)?$/.test(String(v)) ? `${v}px` : String(v)));
      out[`${prefix}Top${suffix}`] = fmt(top);
      out[`${prefix}Right${suffix}`] = fmt(right);
      out[`${prefix}Bottom${suffix}`] = fmt(bottom);
      out[`${prefix}Left${suffix}`] = fmt(left);
    };
    for (const rawKey of Object.keys(input)) {
      const rawVal = input[rawKey];
      if (rawVal === undefined) continue;
      const key = rawKey.startsWith('--') ? rawKey : (rawKey.includes('-') ? kebabToCamel(rawKey) : rawKey);
      if (key.startsWith('--') || NON_LAYOUT.has(key)) continue;
      if (key === 'padding' || key === 'paddingBlock') { expand('padding', '', rawVal); continue; }
      if (key === 'margin') { expand('margin', '', rawVal); continue; }
      if (key === 'borderWidth') { expand('border', 'Width', rawVal); continue; }
      if (key === 'gap') {
        const parts = split(rawVal);
        const row = parts[0] !== undefined ? parts[0] : 0;
        const col = parts[1] !== undefined ? parts[1] : row;
        out.rowGap = format('rowGap', row);
        out.columnGap = format('columnGap', col);
        continue;
      }
      if (key === 'flex') {
        const parts = split(rawVal);
        if (parts.length >= 1) out.flexGrow = parts[0];
        if (parts.length >= 2) out.flexShrink = parts[1];
        if (parts.length >= 3) out.flexBasis = parts[2];
        continue;
      }
      let formatted = format(key, rawVal);
      if (typeof formatted === 'string') {
        const lower = formatted.toLowerCase();
        if (lower.endsWith('rem')) {
          const n = Number.parseFloat(lower.slice(0, -3));
          if (Number.isFinite(n)) formatted = `${n * rootPx}px`;
        }
      }
      if (formatted !== undefined) out[key] = formatted;
    }
    return out;
  };
  const cases = [
    {},
    { position: 'absolute', left: '12px', top: '4.5px', width: '116px', height: '42px', boxSizing: 'border-box' },
    { padding: '10px 20px', margin: 8, gap: '12px 4px', width: 300, borderWidth: '2px' },
    { flex: '1 0 auto', 'font-size': '14px', 'line-height': '1.5rem', '--custom': '3px', opacity: 0.5, 'background-color': 'red', zIndex: 2 },
    { letterSpacing: '2rem', top: '0.5REM', bottom: '1Rem', unknownRem: 'notarem', zero: null, flag: true, undefinedKey: undefined, flexGrow: 2, aspectRatio: 1.5, lineHeight: 1.2, lineHeight2: 1.2 },
    { '-x': '4px', '-': '2px', 'a-b-c': '3px', paddingBlock: '4px 6px', marginTop: 0, opacity: '1', height: 0, width: -2 },
  ];
  for (const input of cases) {
    assert.deepEqual(normalizeKernelStyle(input), reference(input, 16), `rootPx=16 ${JSON.stringify(input)}`);
    assert.deepEqual(normalizeKernelStyle(input, 20), reference(input, 20), `rootPx=20 ${JSON.stringify(input)}`);
  }
});
