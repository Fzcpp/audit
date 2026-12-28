// M907: generalized webgl2-3d present split for root-propagated backgrounds.
//
// Live-Chrome probe (audit/out/m908-crossy-split/, 2026-12-28, Chrome 159):
// the crossy-road AIR plan leads with [body bg #7ecdf2][html bg][vignette
// a=0.08][grad a=0][menu grad a=0.38]... whose background nodeIds (945/947)
// belong to the ASSEMBLY's synced document (a second buildDocumentFromHtml
// parse), while the boot's own document carries ids 2/4. The boot wrapper
// collects rootIds from `handle.doc` (the assembly doc),
// rootBackgroundPrefixCount therefore returns 2, the M840 veil sweep stops
// at the translucent vignette (a=0.08), and the split prefix is 2 — the
// drain lands before the vignette, which is correct. The M905 flat blue
// came from the OTHER failure arm: whenever the boot's fallback
// (drain-then-whole-plan) runs — e.g. a split miss because the first
// paint items carry no root ids, or the assembly retile hook replaced the
// plan between the boot wrapper's slot and the renderer — the opaque
// propagated background repaints over the 3D scene.
//
// This file pins the generalized rule: planPresentSplit derives the
// below-insert prefix from paint evidence when the id prefix is empty
// (consecutive leading full-viewport opaque/zero-alpha
// background/gradient/background-image layers — the CSS canvas
// backdrop), stopping at the first translucent full-viewport veil, at
// root `::after`/other pseudos, and at any non-fullscreen/clipped/
// role-less item. Translucent vignettes/veils stay in the suffix and
// composite over the game pass; the suffix never re-draws the root
// background. Role-less stub plans keep the legacy null / id-prefix
// behavior exactly.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  planPresentSplit,
  rootBackgroundPrefixCount,
  rootProppedBackgroundPrefixCount,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 984, 749];
const SKY = [126 / 255, 205 / 255, 242 / 255, 1]; // #7ecdf2

// spec entries: {nodeId, role, label, rect, _a (instance alpha), _clip
// (packed aClipRect override), clipRect (item hint), color, pseudo}.
// Packed clip defaults to the unclipped sentinel [0,0,-1,0].
const NO_CLIP = [0, 0, -1, 0];
function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((item, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
    const clip = item._clip || NO_CLIP;
    for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clip[k];
  });
  const items = spec.map(({ _a, _clip, ...rest }) => rest);
  return { items, instances, count: items.length, itemCount: items.length };
}

test('m908 crossy-like shape: propagated backgrounds join the below-insert prefix, translucent vignette stays in suffix', () => {
  // Boot-side root ids (own document) deliberately NOT matching the plan's
  // leading nodeIds — the live crossy mismatch shape.
  const foreignRootIds = new Set([2, 4]);
  const plan = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 947, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette-top', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
    { nodeId: 1013, kind: 3, role: 'gradient', label: 'vignette-empty', rect: VP, color: [0, 0, 0, 0], _a: 0 },
    { nodeId: 1452, kind: 2, role: 'gradient', label: 'menu-grad', rect: VP, color: [0.376, 0.745, 0.91, 0.38], _a: 0.38 },
    { nodeId: 1458, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
  assert.equal(rootBackgroundPrefixCount(plan.items, foreignRootIds), 0, 'id prefix misses foreign root ids');
  assert.equal(rootProppedBackgroundPrefixCount(plan.items, plan.instances), 2, 'two propagated backdrop paints are below-canvas');
  assert.deepEqual(
    planPresentSplit(plan, foreignRootIds),
    { prefix: 2, total: 6 },
    'split fires on paint evidence: drain lands between the propagated backgrounds and the vignette',
  );
});

test('m908 crossy-like shape with matching ids: legacy prefix + sweep agree with the generalized prefix', () => {
  const rootIds = new Set([945, 947]);
  const plan = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 947, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette-top', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
    { nodeId: 1013, kind: 3, role: 'gradient', label: 'vignette-empty', rect: VP, color: [0, 0, 0, 0], _a: 0 },
    { nodeId: 1452, kind: 2, role: 'gradient', label: 'menu-grad', rect: VP, color: [0.376, 0.745, 0.91, 0.38], _a: 0.38 },
    { nodeId: 1458, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
  assert.equal(rootBackgroundPrefixCount(plan.items, rootIds), 2);
  assert.deepEqual(planPresentSplit(plan, rootIds), { prefix: 2, total: 6 }, 'id-matched path unchanged: translucent vignette stops the M840 sweep');
});

test('m908 stops: translucent veil, sub-viewport clip, non-fullscreen, role-less and ::after all end the run', () => {
  // Translucent first item: nothing below the insert, no split on evidence.
  const veilFirst = planWith([
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'veil', rect: VP, color: [0, 0, 0, 0.5], _a: 0.5 },
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(veilFirst.items, veilFirst.instances), 0);
  assert.equal(planPresentSplit(veilFirst, new Set([2, 4])), null);

  // Sub-viewport packed clip: scissored paint is not a full-viewport backdrop.
  const clipped = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 947, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: SKY, _a: 1, _clip: [0, 0, 492, 749] },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(clipped.items, clipped.instances), 1, 'clipped paint stops the run (M864 rule)');
  assert.deepEqual(planPresentSplit(clipped, new Set()), { prefix: 1, total: 3 }, 'no-ids evidence run ends at the clipped paint');
  assert.equal(planPresentSplit(clipped, new Set([2, 4])), null, 'foreign ids + clipped next item: fail closed (no veil follows)');

  // Non-fullscreen panel stops; later full-viewport opaque stays in suffix.
  const panel = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 500, kind: 1, role: 'background', label: 'panel', rect: [10, 10, 200, 100], color: [1, 0, 0, 1], _a: 1 },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(panel.items, panel.instances), 1);

  // Role-less leading items never join the evidence prefix (stub plans).
  const roleLess = planWith([
    { nodeId: 945, label: 'body-bg', rect: VP, _a: 1 },
    { nodeId: 947, label: 'html-bg', rect: VP, _a: 1 },
    { nodeId: 1013, label: 'veil', rect: VP, _a: 0.5 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(roleLess.items, roleLess.instances), 0);
  assert.equal(planPresentSplit(roleLess, new Set([2, 4])), null, 'no role evidence: legacy null preserved');

  // The same role-less items DO split via id prefix (legacy M558 path).
  assert.deepEqual(planPresentSplit(roleLess, new Set([945, 947])), { prefix: 2, total: 3 });

  // Root ::after paints above the game texture: it ends the run and the
  // suffix keeps it (M683), while a leading ::before stays below.
  const after = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1, pseudo: '::before' },
    { nodeId: 947, kind: 1, role: 'background', label: 'html-after', rect: VP, color: SKY, _a: 1, pseudo: '::after' },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(after.items, after.instances), 1, '::before below, ::after stops');
  assert.deepEqual(planPresentSplit(after, new Set()), { prefix: 1, total: 3 }, 'no-ids evidence run ends at ::after');
  assert.equal(planPresentSplit(after, new Set([2, 4])), null, 'foreign ids + ::after next: fail closed');

  // Zero-alpha gradients join the run (boxhead shape) even on evidence.
  const zeroAlpha = planWith([
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, color: SKY, _a: 1 },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'grad0', rect: VP, color: [1, 0, 0, 0], _a: 0 },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil', rect: VP, color: [0, 0, 0, 0.85], _a: 0.85 },
  ]);
  assert.equal(rootProppedBackgroundPrefixCount(zeroAlpha.items, zeroAlpha.instances), 2);
  assert.deepEqual(planPresentSplit(zeroAlpha, new Set([2, 4])), { prefix: 2, total: 3 });
});

test('m908 guards: evidence prefix still requires packed instances and a matching declared count', () => {
  const plan = planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'veil', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
  ]);
  assert.equal(planPresentSplit({ ...plan, instances: new Float32Array(4) }, new Set([2, 4])), null, 'short instances: no split');
  assert.equal(planPresentSplit({ ...plan, count: 99 }, new Set([2, 4])), null, 'declared count mismatch: no split');
  assert.equal(planPresentSplit({ items: plan.items }, new Set([2, 4])), null, 'no instances at all: no split');
  assert.deepEqual(planPresentSplit(plan, new Set()), { prefix: 1, total: 2 }, 'empty rootIds still split on evidence');
  assert.deepEqual(planPresentSplit(plan, null), { prefix: 1, total: 2 }, 'null rootIds still split on evidence');
});

// --- boot-level: drain lands after propagated backgrounds, suffix never
// re-draws them (crossy-like foreign-id plan through the real boot) ---

function makeCrossyLikePlan() {
  return planWith([
    { nodeId: 945, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 947, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 1013, kind: 2, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
    { nodeId: 1452, kind: 2, role: 'gradient', label: 'menu-grad', rect: VP, color: [0.376, 0.745, 0.91, 0.38], _a: 0.38 },
    { nodeId: 1458, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
}

function glGameEvaluator(events) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
        win.requestAnimationFrame((ts2) => events.push(`game2@${ts2}`));
      });
    },
  });
}

function createCrossyLikeAssembly(events) {
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() {
        events.push('beginFrame');
        return renderer;
      },
      drawPlan(plan) {
        events.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() {
        events.push('endFrame');
      },
      dispose() {},
    };
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 984, h: 749 }],
              [doc.body, { x: 0, y: 0, w: 984, h: 749 }],
            ]),
            source: 'm908',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const plan = makeCrossyLikePlan();
        renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() {
        return {};
      },
      diagnostics() {
        return {};
      },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    return handle;
  }
  return createAssembly;
}

test('m908 boot split: foreign-id crossy plan drains after propagated backgrounds, vignette composites in suffix', async () => {
  const events = [];
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      deps: { createAssembly: createCrossyLikeAssembly(events) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2-3d');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:body-bg,html-bg', 'game@16', 'draw:vignette,menu-grad,text', 'endFrame'],
      'propagated #7ecdf2 backgrounds paint below the drain; the translucent vignette + menu gradient composite over the stage in the suffix',
    );
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.drainedCallbacks, 1);
    assert.equal(frames.drainedFrames, 1);
    assert.equal(frames.emptyDrainFrames, 0);
  } finally {
    boot.dispose();
  }
});

test('m908 boot split: id-matched crossy plan keeps the legacy prefix (no double sweep)', async () => {
  const events = [];
  const envBundle = createFakeEnv();
  // Assembly doc roots ARE the plan roots here (945/947-style): build the
  // plan from the handle's own doc ids inside renderFrame.
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const [htmlId, bodyId] = [...collectRootNodeIds(doc)];
    const renderer = {
      beginFrame() {
        events.push('beginFrame');
        return renderer;
      },
      drawPlan(plan) {
        events.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() {
        events.push('endFrame');
      },
      dispose() {},
    };
    return {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 984, h: 749 }],
              [doc.body, { x: 0, y: 0, w: 984, h: 749 }],
            ]),
            source: 'm908',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const plan = makeCrossyLikePlan();
        plan.items[0].nodeId = bodyId;
        plan.items[1].nodeId = htmlId;
        renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() {
        return {};
      },
      diagnostics() {
        return {};
      },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
  }
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: glGameEvaluator(events).evaluate,
      deps: { createAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2-3d');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:body-bg,html-bg', 'game@16', 'draw:vignette,menu-grad,text', 'endFrame'],
      'id-matched path: same split point as the evidence path',
    );
    assert.equal(result.drainedCallbacks, 1);
  } finally {
    boot.dispose();
  }
});
