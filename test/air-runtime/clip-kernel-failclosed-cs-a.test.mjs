// CSA P0-1: clip-path kernel faults must fail closed end to end through the
// runtime frame path. `attachResolvedClipPath` throws a typed
// `ClipPathKernelError` (`code: 'CLIP_PATH_KERNEL_ERROR'`) on kernel throws /
// malformed kernel shapes, but `runtime.mjs` `attachClipResolution` used to
// swallow every throw and return the extras unchanged, so a frame with a
// faulting clip kernel rendered `{ rendered: true, error: null }` and painted
// the clipped element unclipped.
//
// Coverage:
//   a) direct `attachResolvedClipPath` faults throw typed ClipPathKernelError;
//   b) full `createAirRuntime` frame with an injected faulting clip kernel
//      (throwing export / malformed shape) fails closed: `rendered: false`,
//      `code: 'CLIP_PATH_KERNEL_ERROR'`, error message carries the kernel fault
//      prefix/reason, the renderer is never asked to draw (no unclipped draw
//      items), diagnostics/stats record the failed frame;
//   c) a valid kernel clip (real dist-v5 core) and a clean no-clip element /
//      clean null kernel result still render normally in the same frame.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  attachResolvedClipPath,
  clearClipPathKernel,
  configureClipPathKernel,
  parseBasicClipPath,
} from '../../src/air-assembly/clip-path.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

// The air-runtime source-scan gate restricts static test imports to node: and
// ../../src/<module>/ specifiers, so the test-only SRH kernel harness
// (test/air-style/helpers/kernel-test-harness.mjs) is loaded through dynamic
// import().
const { createKernelTestHarness } = await import('../air-style/helpers/kernel-test-harness.mjs');

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

const valueCoreAdapter = createValueCoreAdapter({
  exports: V5_CORE.exports,
  memory: V5_CORE.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const CLIP_PATH_FLAG = 128;
const BOX = Object.freeze({ x: 10, y: 20, w: 100, h: 40 });
const CTX = Object.freeze({ fontSize: 16, rootFontSize: 16, viewport: VP });

afterEach(() => {
  clearClipPathKernel();
});

function assertKernelFault(error, label, expectedReason) {
  assert.ok(error instanceof Error, `${label}: expected an Error instance`);
  assert.equal(error.name, 'ClipPathKernelError', `${label}: error name`);
  assert.equal(error.code, 'CLIP_PATH_KERNEL_ERROR', `${label}: error code`);
  assert.match(error.message, /^CLIP_PATH_KERNEL_FAULT:/, `${label}: fault message prefix`);
  if (expectedReason !== undefined) {
    assert.equal(error.reason, expectedReason, `${label}: fault reason`);
  }
  return true;
}

// Full runtime rig: root + clipped `.card` + unclipped `.plain`, real dist-v5
// unified core, real style-kernel facade through the shared test harness. The
// clip kernel installed via `configureClipPathKernel` is the module-global
// adapter that `attachResolvedClipPath` consults while the runtime resolves
// extras.
function makeRig({ clipDeclaration = 'polygon(0 0, 100% 0, 0 100%)', kernel = null } = {}) {
  clearClipPathKernel();
  if (kernel !== null) configureClipPathKernel(kernel);
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  const plain = el('div', 'plain');
  root.childNodes.push(card, plain);
  card.parentNode = root;
  plain.parentNode = root;
  const cardDecls = {
    'background-color': 'rgb(200, 100, 50)',
    width: '100px',
    height: '40px',
  };
  if (clipDeclaration !== null) cardDecls['clip-path'] = clipDeclaration;
  const baseResolver = createKernelTestHarness([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: cardDecls },
    {
      selector: '.plain',
      declarations: { 'background-color': 'rgb(0, 200, 50)', width: '50px', height: '20px' },
    },
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: BOX.x, y: BOX.y, width: BOX.w, height: BOX.h }],
    [plain, { x: 10, y: 80, width: 50, height: 20 }],
  ]);
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.stylesV2 ? lastResult.stylesV2.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(nodes, ctx) {
      lastResult = baseResolver.resolveDirty(nodes, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
    // The kernel emits no legacy BoxExtras record; the runtime's extras
    // provider is fed the kernel computed box (it carries clipPath, the only
    // field attachClipResolution reads here).
    getBoxExtras(node, pseudo) {
      return baseResolver.getComputedBox(node, pseudo);
    },
  };
  const drawn = [];
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input, packed) {
        drawn.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount };
      },
    },
    viewport: VP,
    now: () => 1000,
    unifiedCore: V5_CORE,
  });
  runtime.init({ root });
  return { runtime, root, card, plain, drawn, styleResolver };
}

test('CSA P0-1 (a): direct attachResolvedClipPath kernel faults throw typed ClipPathKernelError', () => {
  const extras = { clipPath: parseBasicClipPath('polygon(0 0, 100% 0, 0 100%)') };

  // Throwing clip kernel -> kernel-threw fault.
  clearClipPathKernel();
  configureClipPathKernel({
    resolveClipPath() {
      throw new Error('injected clip kernel throw');
    },
  });
  assert.throws(
    () => attachResolvedClipPath(extras, BOX, CTX),
    (error) => assertKernelFault(error, 'throwing kernel', 'kernel-threw'),
  );

  // Malformed non-null kernel shape -> malformed-kernel-shape fault.
  clearClipPathKernel();
  configureClipPathKernel({
    resolveClipPath: () => ({ type: 'polygon', fillRule: 'nonzero', points: [] }),
  });
  assert.throws(
    () => attachResolvedClipPath(extras, BOX, CTX),
    (error) => assertKernelFault(error, 'malformed shape kernel', 'malformed-kernel-shape'),
  );

  // Clean null kernel return is the normal "no clip geometry" path: no throw.
  clearClipPathKernel();
  configureClipPathKernel({ resolveClipPath: () => null });
  assert.equal(attachResolvedClipPath(extras, BOX, CTX), extras);
});

test('CSA P0-1 (b): runtime frame with a throwing clip kernel fails closed (no unclipped draw)', () => {
  const rig = makeRig({
    kernel: {
      resolveClipPath() {
        throw new Error('injected clip kernel throw');
      },
    },
  });
  const res = rig.runtime.renderFrame(1);
  assert.equal(res.rendered, false, 'faulting clip kernel must never report rendered:true');
  assert.equal(res.code, 'CLIP_PATH_KERNEL_ERROR', 'frame failure carries the clip kernel error code');
  assert.equal(res.reason, 'kernel-threw', 'frame failure carries the kernel fault reason');
  assert.match(String(res.error), /^CLIP_PATH_KERNEL_FAULT:kernel-threw/, 'frame error names the kernel fault');
  assert.equal(res.phase, 'build', 'clip resolution fault fails the build phase');
  assert.equal(rig.drawn.length, 0, 'renderer.drawPlan is never called on the faulted frame');
  const stats = rig.runtime.getStats();
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderedFrames, 0);
  assert.match(String(stats.lastError), /^CLIP_PATH_KERNEL_FAULT:kernel-threw/);
});

test('CSA P0-1 (b): runtime frame with a malformed clip kernel shape fails closed (no unclipped draw)', () => {
  const rig = makeRig({
    kernel: {
      resolveClipPath: () => ({ type: 'polygon', fillRule: 'nonzero', points: [] }),
    },
  });
  const res = rig.runtime.renderFrame(1);
  assert.equal(res.rendered, false, 'malformed kernel shape must never report rendered:true');
  assert.equal(res.code, 'CLIP_PATH_KERNEL_ERROR');
  assert.equal(res.reason, 'malformed-kernel-shape');
  assert.match(String(res.error), /^CLIP_PATH_KERNEL_FAULT:malformed-kernel-shape/);
  assert.equal(rig.drawn.length, 0, 'no unclipped draw items are emitted for a malformed kernel shape');
  assert.equal(rig.runtime.getStats().failedFrames, 1);
});

test('CSA P0-1 (b): frame recovers and renders once the clip kernel is healthy again', () => {
  const rig = makeRig({
    kernel: {
      resolveClipPath() {
        throw new Error('injected clip kernel throw');
      },
    },
  });
  const failed = rig.runtime.renderFrame(1);
  assert.equal(failed.rendered, false);
  assert.equal(rig.drawn.length, 0);

  configureClipPathKernel(V5_CORE.exports);
  const recovered = rig.runtime.renderFrame(2);
  assert.equal(recovered.rendered, true, recovered.error || 'recovered frame must render');
  assert.equal(rig.drawn.length, 1, 'recovered frame draws exactly once');
});

test('CSA P0-1 (c): valid kernel clip and unclipped elements render normally in the same frame', () => {
  const rig = makeRig({ kernel: V5_CORE.exports });
  const res = rig.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'valid clip frame must render');
  assert.equal(rig.drawn.length, 1);
  const draw = rig.drawn[0];
  const items = draw.input.items;
  const cardItem = items.find((item) => item.nodeId === rig.card.nodeId);
  const plainItem = items.find((item) => item.nodeId === rig.plain.nodeId);
  assert.ok(cardItem, 'clipped card item is drawn');
  assert.ok(plainItem, 'unclipped sibling is drawn');
  assert.equal((cardItem.flags & CLIP_PATH_FLAG) !== 0, true, 'clipped card carries the CLIP_PATH flag');
  assert.equal((plainItem.flags & CLIP_PATH_FLAG) !== 0, false, 'unclipped sibling has no CLIP_PATH flag');

  const table = draw.packed.clipTable;
  assert.ok(table, 'kernel clip table is packed for the clipped element');
  const base = Math.round(cardItem.auxHandle) * table.width * 4;
  const kind = Math.round(table.data[base]);
  assert.equal(kind, 1, 'clip table row is a polygon');
  const count = Math.round(table.data[base + 2]);
  assert.equal(count, 3, 'polygon keeps its 3 points');
  assert.deepEqual(
    [table.data[base + 4], table.data[base + 5]],
    [BOX.x, BOX.y],
    'first polygon point resolves to the card border box origin',
  );
  assert.deepEqual(
    [table.data[base + 12], table.data[base + 13]],
    [BOX.x + BOX.w, BOX.y],
    'second polygon point resolves to 100% 0 of the card border box',
  );
  assert.deepEqual(
    [table.data[base + 20], table.data[base + 21]],
    [BOX.x, BOX.y + BOX.h],
    'third polygon point resolves to 0 100% of the card border box',
  );
});

test('CSA P0-1 (c): inset clip resolves through the kernel and a no-clip element stays clean', () => {
  const rig = makeRig({
    clipDeclaration: 'inset(4px 8px 12px 16px)',
    kernel: V5_CORE.exports,
  });
  const res = rig.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'inset clip frame must render');
  const draw = rig.drawn[0];
  const cardItem = draw.input.items.find((item) => item.nodeId === rig.card.nodeId);
  assert.ok(cardItem && (cardItem.flags & CLIP_PATH_FLAG) !== 0, 'inset-clipped card carries the CLIP_PATH flag');
  const table = draw.packed.clipTable;
  assert.ok(table, 'clip table present for inset clip');
  const base = Math.round(cardItem.auxHandle) * table.width * 4;
  assert.equal(Math.round(table.data[base]), 2, 'clip table row is an inset shape');
  assert.deepEqual(
    [table.data[base + 4], table.data[base + 5], table.data[base + 6], table.data[base + 7]],
    [BOX.x + 16, BOX.y + 4, BOX.w - 24, BOX.h - 16],
    'inset resolves to the expected absolute-px rect',
  );

  // A frame with no clip-path at all stays a normal render with no clip table.
  clearClipPathKernel();
  const plainRig = makeRig({ clipDeclaration: null, kernel: V5_CORE.exports });
  const plainRes = plainRig.runtime.renderFrame(1);
  assert.equal(plainRes.rendered, true, plainRes.error || 'no-clip frame must render');
  assert.equal(plainRig.drawn.length, 1);
  assert.ok(!plainRig.drawn[0].packed.clipTable, 'no clip table without any clip-path');
});
