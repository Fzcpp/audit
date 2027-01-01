// M50 runtime hot-path round 2: frame text-content scan/commit, diagnostics
// counts view and plan-reuse diagnostics persistence must preserve the M25/M1275
// contracts (document-ordered dirty promotion, cycle-safe bounded scan, snapshot
// isolation, per-frame counters). Pure Node; helpers are self-contained here.
//
// Kernel-only runtime: the fixture binds the committed unified core
// `crates/audit-core/dist/audit_core.wasm` (ABI 5) as `renderPlanCore` and
// supplies 128-word StyleRecord v2 rows through the resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createDiagnosticsCollector } from '../../src/air-runtime/diagnostics.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const CORE_WASM = new Uint8Array(readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const CORE_BINDING = { exports: CORE_INSTANCE.exports, memory: CORE_INSTANCE.exports.memory };

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function paintRow(fields, { bgColor, color, radius } = {}) {
  const row = encodeStyleRecordV2(fields);
  if (bgColor) {
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(bgColor[0]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(bgColor[1]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(bgColor[2]);
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(bgColor[3]);
  }
  if (color) {
    row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(color[0]);
    row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(color[1]);
    row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(color[2]);
    row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(color[3]);
  }
  if (radius !== undefined) {
    const r = Array.isArray(radius) ? radius : [radius, radius, radius, radius];
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(r[0]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT] = f32Word(r[1]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT] = f32Word(r[2]);
    row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT] = f32Word(r[3]);
  }
  return row;
}

function textNode(nodeId, text) {
  return { nodeType: 3, nodeId, textContent: text };
}

function elementNode(nodeId, tagName, childNodes) {
  const el = { nodeType: 1, nodeId, tagName, childNodes };
  for (const child of childNodes) child.parentNode = el;
  return el;
}

function createRig() {
  const textA = textNode(21, 'Score 10');
  const textB = textNode(22, 'Time 5');
  const textC = textNode(23, 'Best 3');
  const elA = elementNode(11, 'DIV', [textA]);
  const elC = elementNode(12, 'DIV', [textC]);
  const root = elementNode(1, 'DIV', [elA, textB, elC]);

  const rows = new Map([
    [root, paintRow({ display: 'block', width: 200, height: 120 }, { bgColor: [0.1, 0.1, 0.2, 1], radius: 4 })],
    [elA, paintRow({ display: 'block', width: 80, height: 24 }, { bgColor: [0.8, 0.2, 0.2, 1], color: [1, 1, 1, 1] })],
    [elC, paintRow({ display: 'block', width: 80, height: 24 }, { bgColor: [0.2, 0.8, 0.2, 1], color: [1, 1, 1, 1] })],
  ]);
  const tables = createSideTables();
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [elA, { x: 10, y: 10, width: 80, height: 24 }],
    [elC, { x: 10, y: 60, width: 80, height: 24 }],
    [textA, { x: 12, y: 14, width: 60, height: 16 }],
    [textB, { x: 100, y: 14, width: 40, height: 16 }],
    [textC, { x: 12, y: 64, width: 60, height: 16 }],
  ]);

  const counts = {
    resolveTree: 0,
    resolveDirty: 0,
    layoutTree: 0,
    textLayout: 0,
    layoutText: 0,
    drawPlan: 0,
  };
  const layoutDirtyOrders = [];
  const drawStats = { drawCalls: 1, drawMs: 0.5, textureUploads: 0, instanceCount: null };
  let clock = 1000;
  const now = () => {
    clock += 1;
    return clock;
  };

  const styleResolver = {
    styleOf: (node) => rows.get(node) || null,
    resolveTree() {
      counts.resolveTree += 1;
      return { styles: null, stylesV2: rows, sideTables: tables, sideTablesV2: tables };
    },
    resolveDirty(nodes) {
      counts.resolveDirty += 1;
      return {
        styles: null,
        stylesV2: rows,
        sideTables: tables,
        sideTablesV2: tables,
        recomputedNodes: Array.isArray(nodes) ? nodes : [...rows.keys()],
        recomputedCount: rows.size,
      };
    },
    getStyleRecordV2(node, pseudo) {
      if (pseudo !== undefined && pseudo !== null) return null;
      return rows.get(node) || null;
    },
    getStyleRecordV2SideTables() {
      return tables;
    },
  };

  const layoutEngine = {
    layoutTree(_root, options) {
      counts.layoutTree += 1;
      if (options && Array.isArray(options.dirtyNodes)) {
        layoutDirtyOrders.push(options.dirtyNodes.slice());
      }
      return { layoutOf: (node) => boxes.get(node) || null, nodes: boxes };
    },
  };

  const fontEngine = {
    layoutTree() {
      counts.textLayout += 1;
    },
    layoutText(node) {
      counts.layoutText += 1;
      if (!node || node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [12, 14, 60, 16],
          glyphs: [
            { rect: [12, 14, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 },
            { rect: [20, 14, 8, 16], uvs: [0.1, 0, 0.2, 1], textureRef: 1 },
          ],
        }],
      };
    },
  };

  const renderer = {
    beginFrame() {},
    drawPlan(input) {
      counts.drawPlan += 1;
      return {
        drawCalls: drawStats.drawCalls,
        instanceCount: input.count,
        drawMs: drawStats.drawMs,
        textureUploads: drawStats.textureUploads,
      };
    },
    endFrame() {},
  };

  const runtime = createAirRuntime({
    renderPlanCore: CORE_BINDING,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    viewport: { width: 320, height: 240, dpr: 2 },
    now,
  });
  runtime.init({ root });

  return {
    runtime,
    root,
    elA,
    elC,
    textA,
    textB,
    textC,
    counts,
    drawStats,
    layoutDirtyOrders,
  };
}

test('M50 clean-frame text scan promotes direct mutations in DFS document order', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.deepEqual(rig.runtime.renderFrame(32), { rendered: false, reason: 'clean' });

  rig.textA.textContent = 'Score 11';
  rig.textB.textContent = 'Time 6';
  rig.textC.textContent = 'Best 4';
  const changed = rig.runtime.renderFrame(48);
  assert.equal(changed.rendered, true, changed.error || 'changed-text frame failed');
  assert.equal(changed.renderOnly, false, 'text change promotes style+layout dirty');
  assert.deepEqual(
    rig.layoutDirtyOrders.at(-1),
    [rig.textA, rig.textB, rig.textC],
    'promoted text nodes reach layout in DFS document order (interleaved direct text child included)',
  );

  const diag = rig.runtime.getDiagnostics();
  const texts = diag.renderedRuns.filter((run) => run.kind === 'text').map((run) => run.text);
  assert.deepEqual(texts, ['Score 11', 'Time 6', 'Best 4']);
  assert.equal(rig.runtime.renderFrame(64).reason, 'clean', 'unchanged tree settles clean again');
});

test('M50 text scan stays bounded and clean on a cyclic tree, then still detects mutations', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);

  rig.elA.childNodes.push(rig.elA);
  rig.root.childNodes.unshift(rig.root);
  try {
    assert.deepEqual(
      rig.runtime.renderFrame(32),
      { rendered: false, reason: 'clean' },
      'element cycles terminate via the visited set and the clean frame is preserved',
    );
  } finally {
    rig.elA.childNodes.pop();
    rig.root.childNodes.shift();
  }

  rig.textA.textContent = 'Score 99';
  const changed = rig.runtime.renderFrame(48);
  assert.equal(changed.rendered, true, changed.error || 'changed-text frame failed');
  assert.equal(changed.renderOnly, false);
  const diag = rig.runtime.getDiagnostics();
  assert.ok(diag.renderedRuns.some((run) => run.kind === 'text' && run.text === 'Score 99'));
});

test('M50 duplicate text-node references promote the node once and keep frames clean', () => {
  const rig = createRig();
  rig.elA.childNodes.push(rig.textA);
  assert.equal(rig.runtime.renderFrame(16).rendered, true);
  assert.deepEqual(rig.runtime.renderFrame(32), { rendered: false, reason: 'clean' });

  rig.textA.textContent = 'Score 77';
  const changed = rig.runtime.renderFrame(48);
  assert.equal(changed.rendered, true, changed.error || 'changed-text frame failed');
  assert.deepEqual(rig.layoutDirtyOrders.at(-1), [rig.textA], 'duplicate reference is promoted exactly once');
  assert.deepEqual(rig.runtime.renderFrame(64), { rendered: false, reason: 'clean' });
});

// M50-r1 (review P2-1): the WeakMap snapshot collapses duplicate text-node refs,
// so an equal entry count alone must never skip the commit — [A, B] -> [A, A]
// (dirty frame) -> [A, B] (silent frame) must still promote the re-added B.
test('M50-r1 duplicate text refs never leave a stale snapshot key behind an equal entry count', () => {
  const rig = createRig();
  rig.root.childNodes = [rig.textA, rig.textB];
  rig.textA.parentNode = rig.root;
  rig.textB.parentNode = rig.root;
  assert.equal(rig.runtime.renderFrame(16).rendered, true);

  rig.root.childNodes = [rig.textA, rig.textA];
  rig.runtime.handleDirty([{ node: rig.root }]);
  assert.equal(rig.runtime.renderFrame(32).rendered, true, 'dirty duplicate frame renders');

  rig.root.childNodes = [rig.textA, rig.textB];
  const restored = rig.runtime.renderFrame(48);
  assert.equal(restored.rendered, true, restored.error || 're-added text node frame failed');
  assert.equal(restored.renderOnly, false, 're-added text node promotes a full layout frame');
  assert.deepEqual(
    rig.layoutDirtyOrders.at(-1),
    [rig.textB],
    'the re-added node is promoted even though its text matches the pre-duplicate snapshot',
  );
  const texts = rig.runtime.getDiagnostics().renderedRuns
    .filter((run) => run.kind === 'text')
    .map((run) => run.text);
  assert.ok(texts.includes('Time 5'), 'restored frame renders the re-added text run');
  assert.deepEqual(rig.runtime.renderFrame(64), { rendered: false, reason: 'clean' });
});

test('M50 ensureLayoutCurrent detects a text edit, commits, and detects the next edit too', () => {
  const rig = createRig();
  assert.equal(rig.runtime.renderFrame(16).rendered, true);

  const clean = rig.runtime.ensureLayoutCurrent(32);
  assert.equal(clean.updated, false);
  assert.equal(clean.reason, 'clean');

  rig.textB.textContent = 'Time 7';
  const first = rig.runtime.ensureLayoutCurrent(48);
  assert.equal(first.updated, true, first.error || 'first text edit not detected');
  assert.equal(first.layoutRan, true);

  rig.textB.textContent = 'Time 8';
  const second = rig.runtime.ensureLayoutCurrent(64);
  assert.equal(second.updated, true, second.error || 'second text edit after commit was not detected');
  assert.equal(second.layoutRan, true);

  assert.equal(rig.runtime.ensureLayoutCurrent(80).reason, 'clean', 'no further edit settles clean');
});

test('M50 render-only reuse frames keep persisted plan counts and refresh per-frame drawCalls', () => {
  const rig = createRig();
  const first = rig.runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  const buildDiag = rig.runtime.getDiagnostics();
  assert.ok(buildDiag.drawnBoxes > 0);
  assert.ok(buildDiag.drawnGlyphs > 0);
  assert.ok(buildDiag.renderedRuns.some((run) => run.kind === 'text'));

  rig.drawStats.drawCalls = 3;
  rig.runtime.markRenderOnlyDirty('overlay');
  const reuse = rig.runtime.renderFrame(32);
  assert.equal(reuse.rendered, true, reuse.error || 'reuse frame failed');
  assert.equal(reuse.renderOnly, true);
  assert.equal(rig.runtime.getStats().planReuses, 1);
  assert.equal(reuse.drawCalls, 3, 'per-frame drawCalls comes from the renderer result');

  const reuseDiag = rig.runtime.getDiagnostics();
  assertEqualsDeep(reuseDiag, buildDiag, ['drawnBoxes', 'drawnTextRuns', 'drawnGlyphs', 'renderedRuns']);
  assert.equal(reuseDiag.drawCalls, 3, 'per-frame drawCalls refreshed on the reuse frame');
  assert.equal(reuseDiag.lastFrame.drawCalls, 3);
  assert.equal(validateDiagnosticsSnapshot(reuseDiag).ok, true);

  // A caller mutating a diagnostics snapshot can never poison the persisted counts.
  const snapshotCopy = rig.runtime.getDiagnostics();
  snapshotCopy.renderedRuns[0].rect[0] = 12345;
  snapshotCopy.renderedRuns.length = 0;
  const afterMutation = rig.runtime.getDiagnostics();
  assert.deepEqual(afterMutation.renderedRuns, buildDiag.renderedRuns);
  assert.equal(afterMutation.drawnBoxes, buildDiag.drawnBoxes);

  // A rebuild refreshes the persisted counts from the new plan.
  rig.textB.textContent = 'Time 9';
  const rebuild = rig.runtime.renderFrame(48);
  assert.equal(rebuild.rendered, true, rebuild.error || 'rebuild frame failed');
  assert.equal(rebuild.renderOnly, false);
  const rebuildDiag = rig.runtime.getDiagnostics();
  assert.ok(rebuildDiag.renderedRuns.some((run) => run.kind === 'text' && run.text === 'Time 9'));
  assert.equal(validateDiagnosticsSnapshot(rebuildDiag).ok, true);

  rig.runtime.handleDirty([{ node: rig.elA, mask: DIRTY.STYLE }]);
  const secondRebuild = rig.runtime.renderFrame(64);
  assert.equal(secondRebuild.rendered, true, secondRebuild.error || 'dirty frame failed');
  const secondRebuildDiag = rig.runtime.getDiagnostics();
  rig.runtime.markRenderOnlyDirty('overlay');
  const secondReuse = rig.runtime.renderFrame(80);
  assert.equal(secondReuse.rendered, true, secondReuse.error || 'second reuse frame failed');
  assert.equal(secondReuse.renderOnly, true);
  const secondReuseDiag = rig.runtime.getDiagnostics();
  assert.deepEqual(secondReuseDiag.renderedRuns, secondRebuildDiag.renderedRuns);
  assert.equal(secondReuseDiag.drawnBoxes, secondRebuildDiag.drawnBoxes);
  assert.equal(secondReuseDiag.drawnTextRuns, secondRebuildDiag.drawnTextRuns);
  assert.equal(secondReuseDiag.drawnGlyphs, secondRebuildDiag.drawnGlyphs);
  assert.equal(validateDiagnosticsSnapshot(secondReuseDiag).ok, true);
});

function assertEqualsDeep(actual, expected, keys) {
  for (const key of keys) {
    assert.deepEqual(actual[key], expected[key], `${key} must match`);
  }
}

test('M50 diagnostics counts view clones renderedRuns per read and keeps snapshots isolated', () => {
  const collector = createDiagnosticsCollector();
  const returned = collector.setCounts({
    drawnBoxes: 2,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 4,
    nonBlankAlphaRatio: 0.5,
    renderedRuns: [{ kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 0 }],
  });
  const expectedRuns = [{ kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 0 }];

  for (const view of [returned, collector.getCounts()]) {
    assert.equal(view.drawnBoxes, 2);
    assert.equal(view.drawnTextRuns, 1);
    assert.equal(view.drawnGlyphs, 3);
    assert.equal(view.drawCalls, 4);
    assert.deepEqual(view.nonBlankSample, { alphaPixelRatio: 0.5 });
    assert.deepEqual(view.renderedRuns, expectedRuns);
  }

  // Each read returns a fresh clone; mutating one read never reaches stored state.
  const counts = collector.getCounts();
  const readA = counts.renderedRuns;
  const readB = counts.renderedRuns;
  assert.notEqual(readA, readB, 'renderedRuns is cloned per read');
  readA[0].rect[0] = 999;
  readA[0].index = 7;
  readA.push({ kind: 'box', rect: [0, 0, 1, 1], instanceIndex: 9 });
  assert.deepEqual(counts.renderedRuns, expectedRuns, 'later reads see the committed run list');

  // Partial setCounts keeps the persisted run list and returns it through the view.
  const partial = collector.setCounts({ drawnBoxes: 5 });
  assert.equal(partial.drawnBoxes, 5);
  assert.deepEqual(partial.renderedRuns, expectedRuns);

  // snapshot() remains a plain JSON-serialisable object carrying the runs inline.
  const snap = collector.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snap)).renderedRuns, expectedRuns);
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  // The counts view serialises identically (toJSON keeps the previous JSON shape).
  assert.deepEqual(JSON.parse(JSON.stringify(collector.getCounts())), {
    drawnBoxes: 5,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 4,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: expectedRuns,
  });
});

// M50-r1 (review P2-2): the counts value must keep plain-object semantics —
// renderedRuns is an own enumerable accessor, so keys/spread/assign/clone and
// deep-strict equality all include it while reads still clone lazily.
test('M50-r1 counts value keeps plain-object semantics for renderedRuns (keys/spread/assign/clone/deepEqual)', () => {
  const collector = createDiagnosticsCollector();
  collector.setCounts({
    drawnBoxes: 2,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 4,
    nonBlankAlphaRatio: 0.5,
    renderedRuns: [{ kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 0 }],
  });
  const expectedRuns = [{ kind: 'text', rect: [1, 2, 3, 4], text: 'hi', instanceIndex: 0 }];
  const expected = {
    drawnBoxes: 2,
    drawnTextRuns: 1,
    drawnGlyphs: 3,
    drawCalls: 4,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: expectedRuns,
  };

  for (const view of [collector.getCounts(), collector.setCounts({})]) {
    assert.equal(Object.getPrototypeOf(view), Object.prototype, 'counts value is a plain object');
    assert.ok(Object.keys(view).includes('renderedRuns'), 'Object.keys includes renderedRuns');
    assert.deepEqual({ ...view }, expected, 'spread includes renderedRuns');
    const assigned = Object.assign({}, view);
    assert.deepEqual(assigned, expected, 'Object.assign includes renderedRuns');
    assert.deepEqual(structuredClone(view), expected, 'structuredClone includes renderedRuns');
    assert.deepEqual(view, expected, 'deep-strict equality against a plain object holds');
  }
});
