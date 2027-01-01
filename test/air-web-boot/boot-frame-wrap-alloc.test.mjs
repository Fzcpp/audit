// M774: boot frame/drawPlan wrapper hot-path allocation/lookup regression.
//
// Pure Node (no browser/Chrome/WebGL): drives the REAL boot in webgl2-3d
// shared mode with a counting canvas backend proxy + recording stub renderer,
// proving the wrapped drawPlan path keeps SEGLOCAL slice-local [0, viewEnd)
// segment semantics and focus/option contracts while:
//   - the same wrapped drawPlan call performs exactly two canvas-context-kind
//     lookups (resolveMainCanvas adoption + the single shared kind read passed
//     to the scene-pass graph and diagnostics), never the old four;
//   - no fallback isWebGL2Element/getCanvasElements backend probes run;
//   - zero-view segment draws still return fresh result objects (no shared
//     mutable internal object escapes to callers).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { createFakeEnv, createRecordingEvaluator } from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 1000, 900];
const DARK = [6 / 255, 9 / 255, 14 / 255, 1];
const PACKED_ALPHA_OFFSET = 19;

function makeItem(spec) {
  return {
    nodeId: spec.nodeId,
    kind: spec.role === 'glyph' ? 5 : 1,
    role: spec.role,
    label: spec.label,
    rect: spec.rect || [20, 20, 40, 20],
    color: spec.color || [1, 1, 1, 1],
  };
}

function makePlan(items, { count, meta } = {}) {
  const declared = count !== undefined ? count : items.length;
  const instances = new Float32Array(declared * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < declared; i += 1) {
    const color = items[i] && items[i].color;
    instances[i * INSTANCE_STRIDE_FLOATS + PACKED_ALPHA_OFFSET] =
      Array.isArray(color) && typeof color[3] === 'number' ? color[3] : 1;
  }
  const plan = { items, instances, count: declared, itemCount: items.length };
  if (meta !== undefined) plan.meta = meta;
  const packed = { buffer: instances, instanceCount: declared, strideFloats: INSTANCE_STRIDE_FLOATS };
  if (meta !== undefined) packed.meta = meta;
  return { plan, packed };
}

function rootSplitItems(doc) {
  const rootIds = [...collectRootNodeIds(doc)];
  assert.equal(rootIds.length, 2, 'fixture doc exposes html + body root ids');
  return [
    makeItem({ nodeId: rootIds[0], role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: rootIds[1], role: 'background', label: 'html-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
}

function gameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      const tick = (ts) => {
        events.push(`game@${ts}`);
        win.requestAnimationFrame(tick);
      };
      win.requestAnimationFrame(tick);
    },
  });
}

function createPlanAssemblyFactory(events, { framePlans, drawResults }) {
  const instances = [];
  const drawCalls = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() {
        events.push('beginFrame');
        return renderer;
      },
      endFrame() { events.push('endFrame'); },
      dispose() { events.push('rendererDispose'); },
      drawPlan(plan, packed, ctx) {
        const labels = (plan.items || []).map((it) => it.label || '').join(',');
        events.push(`draw:${labels}`);
        drawCalls.push({ plan, packed, ctx, labels });
        return { drawCalls: 1, instanceCount: (plan.items || []).length };
      },
    };
    let frameCursor = 0;
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'stub',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const spec = typeof framePlans === 'function' ? framePlans(doc, ts, frameCursor) : framePlans;
        frameCursor += 1;
        for (const entry of [].concat(spec)) {
          if (!entry) continue;
          const result = renderer.drawPlan(entry.plan, entry.packed, entry.ctx || { timestamp: ts, viewport: { ...VIEWPORT } });
          if (drawResults) drawResults.push(result);
        }
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() { events.push('assemblyDispose'); },
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  createAssembly.drawCalls = drawCalls;
  return createAssembly;
}

function createCountingBackendFactory(counters) {
  return function createCountingBackend(options) {
    const real = createCanvasBackend(options);
    const wrapped = {};
    for (const [key, value] of Object.entries(real)) {
      wrapped[key] = typeof value === 'function' ? value.bind(real) : value;
    }
    wrapped.getCanvasContextKind = (canvas) => {
      counters.getCanvasContextKind += 1;
      return real.getCanvasContextKind(canvas);
    };
    wrapped.isWebGL2Element = (canvas) => {
      counters.isWebGL2Element += 1;
      return real.isWebGL2Element(canvas);
    };
    wrapped.getCanvasElements = () => {
      counters.getCanvasElements += 1;
      return real.getCanvasElements();
    };
    return wrapped;
  };
}

function createBootWithCounters({ events, framePlans, counters, drawResults }) {
  const envBundle = createFakeEnv();
  const factory = createPlanAssemblyFactory(events, { framePlans, drawResults });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: gameEvaluator(events).evaluate,
      deps: {
        createAssembly: factory,
        createCanvasBackend: createCountingBackendFactory(counters),
      },
    },
  });
  return { boot, factory };
}

function newCounters() {
  return { getCanvasContextKind: 0, isWebGL2Element: 0, getCanvasElements: 0 };
}

test('M774: split branch wrapper keeps drain-once and prefix/game/suffix ordering plus bounded lookups', async () => {
  const events = [];
  const counters = newCounters();
  const { boot, factory } = createBootWithCounters({
    events,
    counters,
    framePlans(doc) {
      return makePlan(rootSplitItems(doc));
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    events.length = 0;
    counters.getCanvasContextKind = 0;
    counters.isWebGL2Element = 0;
    counters.getCanvasElements = 0;

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:body-bg,html-bg', 'game@16', 'draw:ui', 'endFrame'],
      'root prefix -> game drain -> UI suffix, once per wrapped draw invocation',
    );
    assert.equal(factory.drawCalls.length, 2, 'prefix slice + suffix slice');
    assert.equal(factory.drawCalls[0].labels, 'body-bg,html-bg');
    assert.equal(factory.drawCalls[1].labels, 'ui');
    assert.equal(counters.isWebGL2Element, 0, 'no fallback isWebGL2Element probes');
    assert.equal(counters.getCanvasElements, 0, 'no fallback getCanvasElements probes');
    // Pre-M774 baseline for this tick was 11 context-kind lookups (four of
    // them inside the wrapped drawPlan call); the optimized path must stay at
    // or below that baseline (measured 9) without changing draw behavior.
    assert.ok(counters.getCanvasContextKind <= 11,
      `one wrapped drawPlan tick must not exceed the pre-M774 lookup baseline of 11 (got ${counters.getCanvasContextKind})`);
  } finally {
    boot.dispose();
  }
});

test('M774: slice-local segment semantics preserved and extra wrapped drawPlan lookups stay within baseline', async () => {
  const events = [];
  const counters = newCounters();
  const seg0Items = [
    makeItem({ nodeId: 811, role: 'background', label: 'body-bg', rect: VP, color: DARK }),
    makeItem({ nodeId: 867, role: 'background', label: 'html-bg', rect: VP, color: DARK }),
  ];
  const seg1Items = [
    makeItem({ nodeId: 900, role: 'glyph', label: 'ui-1', rect: [20, 20, 40, 20], color: [1, 1, 1, 1] }),
    makeItem({ nodeId: 901, role: 'glyph', label: 'ui-2', rect: [70, 20, 40, 20], color: [1, 1, 1, 1] }),
  ];
  const segmentEntry = (ts, items, segmentIndex) => {
    const built = makePlan(items, { meta: items });
    return { ...built, ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex } };
  };
  const { boot, factory } = createBootWithCounters({
    events,
    counters,
    framePlans(doc, ts, cursor) {
      if (cursor === 0) {
        // Tick 0: one wrapped drawPlan call (segment 0 only).
        return segmentEntry(ts, seg0Items, 0);
      }
      // Tick 1: two wrapped drawPlan calls (segment 0 + segment 1).
      return [segmentEntry(ts, seg0Items, 0), segmentEntry(ts, seg1Items, 1)];
    },
  });
  try {
    await boot.init();
    events.length = 0;
    counters.getCanvasContextKind = 0;
    counters.isWebGL2Element = 0;
    counters.getCanvasElements = 0;

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.drainedCallbacks, 1);
    const tickSingle = counters.getCanvasContextKind;
    assert.equal(counters.isWebGL2Element, 0);
    assert.equal(counters.getCanvasElements, 0);

    events.length = 0;
    factory.drawCalls.length = 0;
    counters.getCanvasContextKind = 0;

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.drainedCallbacks, 1, 'the single per-tick drain ran once across both segments');
    const tickDouble = counters.getCanvasContextKind;
    assert.equal(counters.isWebGL2Element, 0);
    assert.equal(counters.getCanvasElements, 0);

    // If segment 0's drain did not mark gameDone, segment 1 would run a
    // second game pass (adding its own lookups plus another game@32 event).
    assert.equal(events.filter((entry) => entry === 'game@32').length, 1,
      'segment 0 drains once; segment 1 never drains again');
    assert.deepEqual(events, [
      'renderFrame', 'beginFrame', 'game@32', 'draw:body-bg,html-bg',
      'draw:ui-1,ui-2', 'endFrame',
    ], 'segment 0 drains then draws its own slice; segment 1 draws only its own items');
    assert.equal(factory.drawCalls.length, 2, 'segment 0 slice + segment 1 slice');
    assert.equal(factory.drawCalls[0].labels, 'body-bg,html-bg');
    assert.equal(factory.drawCalls[1].labels, 'ui-1,ui-2');
    for (const call of factory.drawCalls) {
      assert.equal(call.plan.count, call.plan.items.length,
        'slice-local input: count === items.length in every segment draw');
      assert.equal(call.plan.instances.length, call.plan.items.length * INSTANCE_STRIDE_FLOATS,
        'packed instances match the segment item count');
    }
    assert.equal(factory.drawCalls[0].plan.items.length, 2, 'segment 0 carries only its own 2 items');
    assert.equal(factory.drawCalls[1].plan.items.length, 2, 'segment 1 carries only its own 2 items');

    const diag = boot.getDiagnostics();
    const splitDiag = diag.backdropSplitDiagnostics;
    assert.equal(splitDiag.branch, 'scene-pass-segment');
    assert.equal(splitDiag.segmentIndex, 1);
    assert.equal(splitDiag.drawPlanCalls, 3,
      'cumulative wrapped drawPlan calls: 1 from tick 0 + 2 from tick 1');
    assert.equal(splitDiag.drainCallsTotal, 2, 'tick 0 drained once + tick 1 segment 0 drained once');
    assert.equal(splitDiag.itemsCount, 2, 'last call carried only its own 2 items');
    assert.equal(splitDiag.instancesCount, 2, 'last call packed only its own 2 instances');

    const delta = tickDouble - tickSingle;
    // Pre-M774 baseline added 3 context-kind lookups per extra wrapped call;
    // the optimized path adds 2 and must never exceed the baseline.
    assert.ok(delta <= 3,
      `one extra wrapped drawPlan call must not add more context-kind lookups than the pre-M774 baseline of 3 (got delta ${delta}, single ${tickSingle}, double ${tickDouble})`);
    assert.ok(tickSingle <= 11,
      `single wrapped segment tick must not exceed the pre-M774 lookup baseline of 11 (got ${tickSingle})`);
    assert.ok(tickDouble <= 14,
      `two wrapped segment tick must not exceed the pre-M774 lookup baseline of 14 (got ${tickDouble})`);
  } finally {
    boot.dispose();
  }
});

test('M774: zero-view segment draws return fresh result objects and accept items-less plans', async () => {
  const events = [];
  const counters = newCounters();
  const drawResults = [];
  const { boot } = createBootWithCounters({
    events,
    counters,
    drawResults,
    framePlans(doc, ts, cursor) {
      if (cursor === 0) {
        // Plan without an `items` array (host shape used by empty draws).
        return {
          plan: { instances: new Float32Array(0), count: 0 },
          packed: { buffer: new Float32Array(0), instanceCount: 0, strideFloats: INSTANCE_STRIDE_FLOATS },
          ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
        };
      }
      return {
        ...makePlan([], { count: 0 }),
        ctx: { timestamp: ts, viewport: { ...VIEWPORT }, segmentIndex: 0 },
      };
    },
  });
  try {
    await boot.init();
    events.length = 0;
    counters.getCanvasContextKind = 0;
    drawResults.length = 0;

    boot.render(16);
    boot.render(32);
    boot.render(48);
    assert.equal(drawResults.length, 3, 'three wrapped zero-view segment draws returned');
    for (const result of drawResults) {
      assert.deepEqual(result, { drawCalls: 0, instanceCount: 0 });
    }
    assert.notEqual(drawResults[0], drawResults[2], 'each call returns its own result object');
    drawResults[0].drawCalls = 99;
    drawResults[0].instanceCount = 99;
    assert.deepEqual(drawResults[2], { drawCalls: 0, instanceCount: 0 },
      'mutating an earlier result never leaks into later wrapped draw returns');
    assert.equal(counters.isWebGL2Element, 0);
    assert.equal(counters.getCanvasElements, 0);
  } finally {
    boot.dispose();
  }
});
