import test, { after, before } from "node:test";
import assert from "node:assert/strict";

const { bakeCssTextsToPrecompiledTable } = await import("../../tools/air-compiler/bake-rules.mjs");
const { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } = await import("../../src/air-vnode/inline-core-adapter.mjs");
const { createValueCoreAdapter, getValueCoreAdapterProvider, setValueCoreAdapterProvider } = await import("../../src/air-style/value-core-adapter.mjs");
const { createAirGameBoot, createFakeEnv, createMockGL2, createRecordingEvaluator, readFontShaperWasm, readCoreWasm } = await import("../air-web-boot/helpers.mjs");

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
function createBuildSpyBinding() {
  const spy = { builds: 0 };
  const exports = {};
  for (const key of Object.keys(coreExports)) exports[key] = coreExports[key];
  exports.air_render_build = (handle) => { spy.builds += 1; return coreExports.air_render_build(handle); };
  return { binding: { exports, memory: coreExports.memory }, spy };
}
function createSceneBoot(html) {
  const baked = bakedRulesFor(html);
  const evaluator = createRecordingEvaluator({ run(record) { record.win.__gameGl = record.win.document.getElementById("gl").getContext("webgl2"); } });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const { binding, spy } = createBuildSpyBinding();
  const boot = createAirGameBoot({ env: envBundle.env, baseUrl: undefined, shaperWasmBytes: WASM, options: { precompiledRules: baked.bytes, keyframes: baked.keyframes, coreWasm: CORE_WASM, renderPlanCore: binding, html, evaluator: evaluator.evaluate } });
  return { boot, gl, spy };
}
function startGameLoop(boot, gl) {
  let keep = true;
  const loop = (ts) => { gl.clear(gl.COLOR_BUFFER_BIT); if (keep) boot.window.requestAnimationFrame(loop); };
  boot.window.requestAnimationFrame(loop);
  return { stop: () => { keep = false; } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildManySvgHtml(count) {
  const svgs = [];
  for (let i = 0; i < count; i += 1) {
    const color = "#" + ((0x220000 + i * 0x030507) & 0xffffff).toString(16).padStart(6, "0");
    svgs.push("<svg id=\"icon-" + i + "\" class=\"ico\" width=\"16\" height=\"16\" viewBox=\"0 0 16 16\"><circle cx=\"8\" cy=\"8\" r=\"6\" fill=\"" + color + "\"/><path d=\"M2 8h12M8 2v12\" stroke=\"#ffffff\" stroke-width=\"1\"/></svg>");
  }
  return "<html><body><canvas id=\"gl\" width=\"320\" height=\"180\"></canvas><div id=\"hud\" style=\"width:80px;height:20px;background:#00ff00\">HUD</div><div id=\"icons\" style=\"display:flex;gap:4px\">" + svgs.join("") + "</div></body></html>";
}

test("M501 clean idle frames reuse cached render plan with long SVG registry version strings", async (t) => {
  const { boot, gl, spy } = createSceneBoot(buildManySvgHtml(8));
  try {
    await boot.init();
    const runtime = boot.runtimeHandle.runtime;
    const loop = startGameLoop(boot, gl);
    try {
      let warm = 0;
      for (; warm < 90; warm += 1) {
        const r = boot.render(16 + warm * 16);
        if (r && r.rendered && r.assembly && r.assembly.renderOnly && runtime.getStats().planReuses >= 1) break;
        await sleep(15);
      }
      let svgVer = null;
      if (boot.resourceMap && typeof boot.resourceMap.svgResourceVersion === "function") svgVer = boot.resourceMap.svgResourceVersion();
      else if (boot.resourceMap && boot.resourceMap.svgResourceOf && typeof boot.resourceMap.svgResourceOf.svgResourceVersion === "function") svgVer = boot.resourceMap.svgResourceOf.svgResourceVersion();
      t.diagnostic("svgVerType=" + typeof svgVer + " len=" + (svgVer ? svgVer.length : -1) + " warm=" + warm + " planBuilds=" + runtime.getStats().planBuilds + " planReuses=" + runtime.getStats().planReuses);
      assert.ok(warm < 90, "warmup reached cached render-only reuse (warm=" + warm + ")");
      const buildsBefore = spy.builds;
      const planBuildsBefore = runtime.getStats().planBuilds;
      const reusesBefore = runtime.getStats().planReuses;
      for (let i = 1; i <= 5; i += 1) {
        const res = boot.render(4000 + i * 16);
        assert.equal(res.rendered, true, "idle tick " + i + " presented");
        assert.equal(res.assembly.renderOnly, true, "idle tick " + i + " is render-only");
        await sleep(5);
      }
      assert.equal(spy.builds, buildsBefore, "air_render_build NOT called again during clean idle frames");
      assert.equal(runtime.getStats().planBuilds, planBuildsBefore, "planBuilds flat during clean idle frames");
      assert.equal(runtime.getStats().planReuses, reusesBefore + 5, "planReuses +5 on 5 idle ticks");
    } finally {
      loop.stop();
    }
  } finally {
    boot.dispose();
  }
});
