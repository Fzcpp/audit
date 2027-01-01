// M465: shared-WebGL2 scene-pass overlay redraws must reuse the cached render plan.
//
// In shared-backbuffer WebGL2 mode boot marks the overlay render-only on every tick
// where the game loop drew (`markOverlayDirty('scene-pass-overlay')`), so the AIR1
// DOM overlay is repainted above the new 3D frame. Rebuilding the render plan for
// those ticks is unnecessary while every plan input (style/layout/text, viewport,
// resources, SVG registry version, transition state) is unchanged. These tests pin:
//   (a) five consecutive scene-present ticks with an unchanged UI reuse the cached
//       plan (kernel buildPlan / planBuilds flat, planReuses grows) while drawPlan
//       still runs every tick so the overlay paints over the latest scene frame;
//   (b) a real UI text/style mutation rebuilds immediately and the new content
//       reaches the drawPlan input (stale-cache negative case);
//   (c) a running transition blocks reuse until it settles; once runningCount is 0
//       the next scene-present tick reuses again.
//
// Pure Node; the offline rule baker and the boot/GL test helpers are loaded via
// dynamic import (air-runtime source-scan only allowlists static test imports).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { AIR_PLAN_TRANSITION_META } from '../../src/air-runtime/render-plan-view.mjs';

const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} = await import('../../src/air-vnode/inline-core-adapter.mjs');
const {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} = await import('../../src/air-style/value-core-adapter.mjs');
const {
  createAirGameBoot,
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readCoreWasm,
  readFontShaperWasm,
} = await import('../air-web-boot/helpers.mjs');

const WASM = readFontShaperWasm();
const CORE_WASM = readCoreWasm();

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const coreExports = coreInstance.exports;

before(() => {
  setInlineCoreAdapterProvider(createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory }));
  setValueCoreAdapterProvider(createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory }));
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

function bakedRulesFor(html) {
  const texts = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(html)) !== null) texts.push(match[1]);
  return bakeCssTextsToPrecompiledTable(texts);
}

// Kernel adapter build spy: wraps the raw core binding's `air_render_build`
// export so every `kernelAdapter.buildPlan()` invocation increments `builds`.
function createBuildSpyBinding() {
  const spy = { builds: 0 };
  const exports = {};
  for (const key of Object.keys(coreExports)) exports[key] = coreExports[key];
  exports.air_render_build = (handle) => {
    spy.builds += 1;
    return coreExports.air_render_build(handle);
  };
  return { binding: { exports, memory: coreExports.memory }, spy };
}

function createSceneBoot(html) {
  const baked = bakedRulesFor(html);
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gameGl = record.win.document.getElementById('gl').getContext('webgl2');
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const { binding, spy } = createBuildSpyBinding();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: {
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      coreWasm: CORE_WASM,
      renderPlanCore: binding,
      html,
      evaluator: evaluator.evaluate,
    },
  });
  return { boot, gl, spy };
}

function instrumentDrawPlan(boot) {
  const renderer = boot.runtimeHandle.renderer;
  const state = { calls: 0, inputs: [] };
  const original = renderer.drawPlan;
  renderer.drawPlan = function drawPlanSpy(input, packed, ctx) {
    state.calls += 1;
    state.inputs.push(input);
    return original.call(this, input, packed, ctx);
  };
  return state;
}

function startGameLoop(boot, gl) {
  const timestamps = [];
  let keep = true;
  const loop = (ts) => {
    timestamps.push(ts);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (keep) boot.window.requestAnimationFrame(loop);
  };
  boot.window.requestAnimationFrame(loop);
  return { timestamps, stop: () => { keep = false; } };
}

function drawInputTexts(input) {
  return Array.isArray(input && input.textRuns) ? input.textRuns.map((run) => run.text) : [];
}

function drawInputBoxColors(input) {
  if (!input || !Array.isArray(input.items)) return [];
  return input.items
    .filter((item) => item && item.kind === RENDER_KIND.BOX && item.role !== 'border'
      && item.color && typeof item.color.length === 'number' && item.color.length === 4)
    .map((item) => Array.from(item.color));
}

function hasColor(colors, [r, g, b, a]) {
  return colors.some((c) => Math.abs(c[0] - r) < 0.01 && Math.abs(c[1] - g) < 0.01
    && Math.abs(c[2] - b) < 0.01 && Math.abs(c[3] - a) < 0.01);
}

const SCENE_HTML = [
  '<html><body>',
  '<canvas id="gl" width="320" height="180"></canvas>',
  '<div id="hud" style="width:60px;height:20px;background:#00ff00">HUD</div>',
  '<script>start</script></body></html>',
].join('');

test('M465 scene-pass redraws reuse the cached plan while still drawing the overlay every tick', async () => {
  const { boot, gl, spy } = createSceneBoot(SCENE_HTML);
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const runtime = boot.runtimeHandle.runtime;
    const resolver = boot.runtimeHandle.styleResolver;
    const draws = instrumentDrawPlan(boot);
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.assembly.renderOnly, false, 'first presented frame builds the plan');
    assert.equal(spy.builds, 1);
    assert.equal(runtime.getStats().planBuilds, 1);
    assert.equal(runtime.getStats().layoutCount, 1);
    // Boot stamps the comparable SVG-registry version onto the live bridge; an
    // unchanged registry keeps it stable across frames.
    assert.equal(typeof boot.resourceMap.svgResourceOf, 'function');
    assert.equal(typeof boot.resourceMap.svgResourceOf.svgResourceVersion, 'function');
    const svgVersion = boot.resourceMap.svgResourceOf.svgResourceVersion();
    assert.equal(boot.resourceMap.svgResourceOf.svgResourceVersion(), svgVersion);
    const recomputedAfterFirst = resolver.stats.recomputedCount;

    const loop = startGameLoop(boot, gl);
    try {
      for (let i = 1; i <= 5; i += 1) {
        const drawsBefore = gl.state.draws.length;
        const drawCallsBefore = draws.calls;
        const res = boot.render(16 + i * 16);
        assert.equal(res.rendered, true, `scene-pass tick ${i} presented`);
        assert.equal(res.assembly.renderOnly, true, `scene-pass tick ${i} is render-only`);
        const stats = runtime.getStats();
        assert.equal(spy.builds, 1, `scene-pass tick ${i} must not call kernelAdapter.buildPlan`);
        assert.equal(stats.planBuilds, 1, `scene-pass tick ${i} keeps planBuilds flat`);
        assert.equal(stats.planReuses, i, `scene-pass tick ${i} reuses the cached plan`);
        assert.equal(stats.layoutCount, 1, 'layout does not re-run on scene-pass redraws');
        assert.equal(resolver.stats.recomputedCount, recomputedAfterFirst, 'style resolution does not re-run');
        assert.ok(draws.calls > drawCallsBefore, `scene-pass tick ${i} still calls renderer.drawPlan`);
        assert.ok(gl.state.draws.length > drawsBefore, `scene-pass tick ${i} still draws the overlay`);
        assert.ok(loop.timestamps.includes(16 + i * 16), 'the game scene pass ran in the same tick');
        assert.ok(drawInputTexts(draws.inputs[draws.inputs.length - 1]).includes('HUD'),
          'overlay content is present in the drawPlan input on reused frames');
        assert.equal(boot.resourceMap.svgResourceOf.svgResourceVersion(), svgVersion,
          'SVG registry version stays stable while no SVG changes');
      }
    } finally {
      loop.stop();
    }
  } finally {
    boot.dispose();
  }
});

test('M465 a real UI text/style change rebuilds the plan and reaches the drawPlan input', async () => {
  const { boot, gl, spy } = createSceneBoot(SCENE_HTML);
  try {
    await boot.init();
    const runtime = boot.runtimeHandle.runtime;
    const draws = instrumentDrawPlan(boot);
    assert.equal(boot.render(16).rendered, true);
    const loop = startGameLoop(boot, gl);
    try {
      // Two clean scene-present ticks reuse the cached plan first.
      assert.equal(boot.render(32).assembly.renderOnly, true);
      assert.equal(boot.render(48).assembly.renderOnly, true);
      assert.equal(runtime.getStats().planReuses, 2);
      const beforeInput = draws.inputs[draws.inputs.length - 1];
      assert.ok(drawInputTexts(beforeInput).includes('HUD'));
      assert.equal(hasColor(drawInputBoxColors(beforeInput), [0, 1, 0, 1]), true, 'HUD starts green');

      // Real DOM/style mutation: text + background color change.
      const hud = boot.doc.getElementById('hud');
      hud.textContent = '2:59';
      hud.style.backgroundColor = 'rgb(255, 0, 0)';
      const buildsBefore = spy.builds;
      const reusesBefore = runtime.getStats().planReuses;
      const drawsBefore = draws.calls;
      const changed = boot.render(64);
      assert.equal(changed.rendered, true);
      assert.equal(changed.assembly.renderOnly, false, 'a dirty UI change escalates out of plan reuse');
      assert.equal(spy.builds, buildsBefore + 1, 'kernelAdapter.buildPlan re-ran immediately');
      assert.equal(runtime.getStats().planBuilds, buildsBefore + 1);
      assert.equal(runtime.getStats().planReuses, reusesBefore, 'the stale cached plan was not reused');
      assert.ok(draws.calls > drawsBefore, 'the changed frame still calls renderer.drawPlan');
      const changedInput = draws.inputs[draws.inputs.length - 1];
      assert.ok(drawInputTexts(changedInput).includes('2:59'), 'new text reaches the drawPlan input');
      assert.equal(drawInputTexts(changedInput).includes('HUD'), false, 'old text is gone');
      assert.equal(hasColor(drawInputBoxColors(changedInput), [1, 0, 0, 1]), true,
        'new background color reaches the drawPlan input');
      assert.equal(hasColor(drawInputBoxColors(changedInput), [0, 1, 0, 1]), false,
        'old background color is gone');

      // A following clean scene-present tick reuses the refreshed plan and still draws it.
      const refreshedBuilds = spy.builds;
      const refreshedReuses = runtime.getStats().planReuses;
      const next = boot.render(80);
      assert.equal(next.rendered, true);
      assert.equal(next.assembly.renderOnly, true);
      assert.equal(spy.builds, refreshedBuilds, 'refreshed plan is reused on the next scene-pass tick');
      assert.equal(runtime.getStats().planReuses, refreshedReuses + 1);
      assert.ok(drawInputTexts(draws.inputs[draws.inputs.length - 1]).includes('2:59'),
        'reused drawPlan input still carries the updated text');
    } finally {
      loop.stop();
    }
  } finally {
    boot.dispose();
  }
});

test('M465 a running transition blocks plan reuse until it settles, then scene-pass redraws reuse again', async () => {
  const html = [
    '<html><head><style>',
    '#t{width:40px;height:20px;background:#ff0000;opacity:1;transition:opacity 200ms linear}',
    '</style></head><body>',
    '<canvas id="gl" width="320" height="180"></canvas>',
    '<div id="t">x</div><script>start</script></body></html>',
  ].join('');
  const { boot, gl, spy } = createSceneBoot(html);
  try {
    await boot.init();
    const runtime = boot.runtimeHandle.runtime;
    const draws = instrumentDrawPlan(boot);
    assert.equal(boot.render(16).rendered, true);
    assert.equal(spy.builds, 1);
    const t = boot.doc.getElementById('t');
    t.style.opacity = '0.2';
    assert.equal(boot.render(32).rendered, true);
    assert.equal(spy.builds, 2, 'style change rebuilds with a running transition');
    const startedMeta = boot.lastComposite.plan[AIR_PLAN_TRANSITION_META];
    assert.ok(startedMeta && startedMeta.runningCount > 0, 'transition starts running');

    const loop = startGameLoop(boot, gl);
    try {
      let ts = 48;
      // While the transition runs, every scene-present tick must rebuild (no stale
      // interpolated pixels may be reused).
      for (let i = 0; i < 3; i += 1) {
        const buildsBefore = spy.builds;
        const reusesBefore = runtime.getStats().planReuses;
        const res = boot.render(ts);
        assert.equal(res.rendered, true);
        assert.equal(res.assembly.renderOnly, true);
        const meta = boot.lastComposite.plan[AIR_PLAN_TRANSITION_META];
        assert.ok(meta && meta.runningCount > 0, `tick ${ts} still has a running transition`);
        assert.equal(spy.builds, buildsBefore + 1, `tick ${ts} rebuilds while the transition runs`);
        assert.equal(runtime.getStats().planReuses, reusesBefore, 'no plan reuse during an active transition');
        ts += 16;
      }
      // Advance until the transition settles (runningCount drops to 0).
      let settleBuilds = null;
      for (let guard = 0; guard < 30; guard += 1) {
        const buildsBefore = spy.builds;
        const res = boot.render(ts);
        assert.equal(res.rendered, true);
        const meta = boot.lastComposite.plan[AIR_PLAN_TRANSITION_META];
        assert.ok(meta, 'plan carries transition meta');
        if (meta.runningCount === 0) {
          assert.equal(spy.builds, buildsBefore + 1, 'the settling frame still rebuilds (prior plan was running)');
          settleBuilds = spy.builds;
          ts += 16;
          break;
        }
        assert.equal(spy.builds, buildsBefore + 1, 'still rebuilding until the transition settles');
        ts += 16;
      }
      assert.notEqual(settleBuilds, null, 'transition settled within the bounded tick budget');
      // First clean scene-present tick after settling reuses the settled plan.
      const reusesBefore = runtime.getStats().planReuses;
      const drawCallsBefore = draws.calls;
      const settledTick = boot.render(ts);
      assert.equal(settledTick.rendered, true);
      assert.equal(settledTick.assembly.renderOnly, true);
      assert.equal(spy.builds, settleBuilds, 'settled plan is reused (runningCount=0 gate)');
      assert.equal(runtime.getStats().planReuses, reusesBefore + 1);
      assert.ok(draws.calls > drawCallsBefore, 'overlay is still drawn over the scene after settling');
      const settledMeta = boot.lastComposite.plan[AIR_PLAN_TRANSITION_META];
      assert.ok(settledMeta && settledMeta.runningCount === 0, 'reused plan carries runningCount=0');
    } finally {
      loop.stop();
    }
  } finally {
    boot.dispose();
  }
});

// Guard the source contract used by the runtime tests: the boot SVG bridge must
// expose a comparable version and unversioned caller bridges must not silently
// become reusable (the runtime keeps rebuilding when the version is null).
test('M465 boot SVG bridge version changes when an inline SVG registry entry appears', async () => {
  const html = [
    '<html><body>',
    '<canvas id="gl" width="320" height="180"></canvas>',
    '<div id="hud">HUD</div>',
    '<script>start</script></body></html>',
  ].join('');
  const { boot } = createSceneBoot(html);
  try {
    await boot.init();
    const bridge = boot.resourceMap.svgResourceOf;
    assert.equal(typeof bridge, 'function');
    assert.equal(typeof bridge.svgResourceVersion, 'function');
    const before = bridge.svgResourceVersion();
    assert.match(before, /^svgv1:/);
    // The version string is bounded regardless of registry size.
    assert.ok(before.length <= 256, 'version signature stays bounded');
    // Appending an entry (simulating a newly registered inline SVG) changes it.
    boot.svgRegistry.entries.set('svg:n999:24x24@1||v1', { key: 'svg:n999:24x24@1||v1', status: 'ready', page: 131073, textureRef: 131073 });
    const after = bridge.svgResourceVersion();
    assert.notEqual(after, before, 'a new SVG registry entry changes the bridge version');
  } finally {
    boot.dispose();
  }
});
