import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  assertClose,
  colorMatches,
  createBackdropCapableGL2,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
  readFontShaperWasm,
} from './helpers.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function kernelCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const DEFAULT_FONT_ASSET_CACHE = new Map();
function collectCodePoints(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else if (typeof source === 'string') {
      addString(source);
    } else if (source && typeof source === 'object') {
      try {
        addString(JSON.stringify(source));
      } catch {
        // ignore unserializable documents
      }
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function defaultTestFontAssetFor(sources) {
  const codePoints = collectCodePoints(sources);
  if (codePoints.length === 0) return null;
  const key = codePoints.join(',');
  let bytes = DEFAULT_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    DEFAULT_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function collectInlineStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function shouldInjectDefaultTestFontAsset(options) {
  const hasFontSource = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null)
    || (options.fontBytes !== undefined && options.fontBytes !== null)
    || (options.fontFaces !== undefined && options.fontFaces !== null)
    || (options.fontFamilies !== undefined && options.fontFamilies !== null)
    || (options.metricsProvider !== undefined && options.metricsProvider !== null);
  const shaperBytes = options.shaperWasmBytes;
  const hasShaperBytes = shaperBytes !== undefined && shaperBytes !== null
    && (shaperBytes.byteLength === undefined || shaperBytes.byteLength > 0);
  const hasShaperSource = hasShaperBytes
    || (options.shaper !== undefined && options.shaper !== null)
    || (options.shaperExports !== undefined && options.shaperExports !== null);
  return !hasFontSource && hasShaperSource;
}

function createAir1RuntimeAssembly(options = {}) {
  const html = typeof options.html === 'string' ? options.html : '';
  const injected = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const texts = [...collectInlineStyleTexts(html), ...injected];
  const baked = bakeCssTextsToPrecompiledTable(texts);
  const rest = {};
  for (const key of Object.keys(options)) {
    if (key === 'cssTexts' || key === 'precompiledRules') continue;
    rest[key] = options[key];
  }
  if (rest.unifiedCore === undefined) rest.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(options)) {
    const asset = defaultTestFontAssetFor([html, texts, options.doc]);
    if (asset) rest.fontAsset = asset;
  }
  return createRealAir1RuntimeAssembly({ ...rest, precompiledRules: baked.bytes });
}

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
  });
  const html = options.html === undefined
    ? '<div style="width:40px;height:20px;background:#ff0000"></div>'
    : options.html;
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    cssTexts: options.cssTexts,
    composite: options.composite,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function warpCompositeSpy(handle) {
  const calls = [];
  const original = handle.composite.composite;
  handle.composite.composite = function spyComposite(ctx) {
    const result = original.call(handle.composite, ctx);
    calls.push({ ctx, result });
    return result;
  };
  return calls;
}

test('default composite pipeline is created, exposed as handle.composite, and no-ops plain plans', async () => {
  const { handle } = build();
  try {
    await handle.ready;
    assert.ok(handle.composite && typeof handle.composite === 'object');
    assert.equal(typeof handle.composite.composite, 'function');
    assert.equal(typeof handle.composite.present, 'function');
    assert.equal(handle.composite.present, handle.composite.composite);
    const before = handle.composite.getStats();
    assert.equal(before.runs, 0);
    assert.equal(before.disposed, false);
    assert.equal(before.layerCount, 0);
    const calls = warpCompositeSpy(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(calls.length, 1, 'runtime invokes composite once per rendered frame');
    assert.equal(calls[0].result.ok, true);
    assert.equal(calls[0].result.noop, true, 'plan without backdrop-blur items takes the no-op path');
    assert.equal(calls[0].result.applied, false);
    assert.ok(calls[0].ctx.plan && Array.isArray(calls[0].ctx.plan.items));
    assert.ok(calls[0].ctx.plan.items.length >= 1);
    assert.ok(calls[0].ctx.packed && calls[0].ctx.packed.instanceCount >= 1);
    assert.equal(calls[0].ctx.viewport.width, 800);
    assert.equal(calls[0].ctx.viewport.height, 600);
    assert.equal(calls[0].ctx.timestamp, 10);
    const stats = handle.composite.getStats();
    assert.equal(stats.runs, 1);
    assert.equal(stats.noopRuns, 1);
    assert.equal(stats.failures, 0);
    assert.equal(stats.backdropRuns, 0);

    const clean = handle.renderFrame(20);
    assert.equal(clean.rendered, false);
    assert.equal(clean.reason, 'clean');
    assert.equal(calls.length, 1, 'clean frame does not call composite');
    assert.equal(handle.composite.getStats().runs, 1);
  } finally {
    closeHandle(handle);
  }
});

test('default composite no-op path leaves GL call log identical to an explicit no-op composite', async () => {
  async function run(composite) {
    const { gl, handle } = build({
      html: '<div style="width:40px;height:20px;background:#ff0000"></div>'
        + '<div style="width:20px;height:10px;background:#0000ff"></div>',
      composite,
    });
    try {
      await handle.ready;
      const result = handle.renderFrame(10);
      return {
        rendered: result.rendered,
        error: result.error,
        glCalls: gl.calls.length,
        draws: gl.state.draws.length,
        instances: decodeDrawInstances(gl).length,
      };
    } finally {
      closeHandle(handle);
    }
  }
  const defaultRun = await run(undefined);
  const explicitCalls = [];
  const explicitRun = await run({ composite(ctx) { explicitCalls.push(ctx); } });
  assert.equal(defaultRun.rendered, true, defaultRun.error);
  assert.equal(explicitRun.rendered, true, explicitRun.error);
  assert.equal(defaultRun.glCalls, explicitRun.glCalls, 'noop composite issues zero extra GL calls');
  assert.equal(defaultRun.draws, explicitRun.draws);
  assert.equal(defaultRun.instances, explicitRun.instances);
  assert.equal(explicitCalls.length, 1, 'explicit composite still invoked for plain plans');
});

test('explicit options.composite takes precedence and stays caller-owned across dispose', async () => {
  const calls = [];
  let disposeCalls = 0;
  const explicit = {
    composite(ctx) {
      calls.push(ctx);
      return { ok: true, custom: true };
    },
    dispose() {
      disposeCalls += 1;
    },
  };
  const { handle } = build({ composite: explicit });
  try {
    await handle.ready;
    assert.equal(handle.composite, explicit, 'handle exposes the explicit composite object');
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].plan && Array.isArray(calls[0].plan.items));
    assert.ok(calls[0].packed.instanceCount >= 1);
    assert.equal(calls[0].viewport.width, 800);
    assert.equal(handle.dispose().disposed, true);
    assert.equal(disposeCalls, 0, 'assembly never disposes a caller-supplied composite');
  } finally {
    closeHandle(handle);
  }
});

test('explicit options.composite accepts the present(ctx) alias', async () => {
  const calls = [];
  const explicit = {
    present(ctx) {
      calls.push(ctx);
    },
  };
  const { handle } = build({ html: '<div></div>', composite: explicit });
  try {
    await handle.ready;
    assert.equal(handle.composite, explicit);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].viewport.width, 800);
  } finally {
    closeHandle(handle);
  }
});

test('default composite runs the backdrop-blur pass for plans carrying BACKDROP_BLUR items', async () => {
  const gl = createBackdropCapableGL2();
  const { handle } = build({
    gl,
    viewport: { width: 300, height: 200, dpr: 1 },
    html: '<div style="backdrop-filter:blur(4px);width:80px;height:30px"></div>',
  });
  try {
    await handle.ready;
    const calls = warpCompositeSpy(handle);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(result.instanceCount, 0, 'backdrop-blur-only page has no renderer instances');
    assert.equal(decodeDrawInstances(gl).length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].result.ok, true);
    assert.equal(calls[0].result.noop, false);
    assert.equal(calls[0].result.applied, true);
    assert.equal(calls[0].result.appliedCount, 1);
    const blurItem = calls[0].ctx.plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'full logical plan passed to composite carries the backdrop item');
    assert.equal(blurItem.extra[0], 4);
    assert.equal(calls[0].ctx.plan.backdropBlurs[0].blur, 4);
    assert.equal(blurItem.rect[2], 80);
    assert.equal(plans[0].items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false, 'renderer draw view excludes backdrop items');
    const stats = handle.composite.getStats();
    assert.equal(stats.runs, 1);
    assert.equal(stats.noopRuns, 0);
    assert.equal(stats.backdropRuns, 1);
    assert.equal(stats.backdropApplied, 1);
    assert.equal(stats.failures, 0);
    assert.ok(gl.__backdropState.passDraws.length > 0, 'default pipeline executed real blur GL passes');
  } finally {
    closeHandle(handle);
  }
});

test('default composite forwards frame viewport/dpr to backdrop blur for pseudo-elements', async () => {
  const gl = createBackdropCapableGL2();
  const { handle } = build({
    gl,
    viewport: { width: 640, height: 480, dpr: 2 },
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 80px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 40px; height: 20px; background: #ff0000; backdrop-filter: blur(3px); }',
    ],
  });
  try {
    await handle.ready;
    const calls = warpCompositeSpy(handle);
    const result = handle.renderFrame(12);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].result.ok, true);
    assert.equal(calls[0].result.applied, true);
    assert.equal(calls[0].ctx.viewport.width, 640);
    assert.equal(calls[0].ctx.viewport.height, 480);
    assert.equal(calls[0].ctx.viewport.dpr, 2);
    const blurItem = calls[0].ctx.plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'pseudo backdrop-blur item reaches the default composite pass');
    assert.equal(blurItem.pseudo, '::before');
    assert.equal(blurItem.extra[0], 3);
    assert.equal(calls[0].ctx.plan.backdropBlurs[0].blur, 3);
    assert.ok(gl.__backdropState.passDraws.length > 0);
    assert.equal(handle.composite.getStats().backdropApplied, 1);
  } finally {
    closeHandle(handle);
  }
});

test('default composite fails closed for backdrop blur without GL framebuffer support and recovers next frame', async () => {
  const { gl, handle } = build({
    html: '<div class="blur"></div>',
    cssTexts: ['.blur { width: 80px; height: 30px; backdrop-filter: blur(4px); }'],
  });
  try {
    await handle.ready;
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, false);
    assert.equal(first.phase, 'composite');
    assert.equal(first.code, 'ERR_AIR_COMPOSITE_PIPELINE_BACKDROP_BLUR_FAILED');
    assert.match(first.error, /backdrop blur|fboPool|framebuffer/i);
    let stats = handle.composite.getStats();
    assert.equal(stats.runs, 1);
    assert.equal(stats.backdropRuns, 1);
    assert.equal(stats.failures, 1);
    assert.equal(handle.getStats().failedFrames, 1);

    const blurNode = handle.doc.querySelector('.blur');
    blurNode.style.background = '#ff0000';
    blurNode.style.backdropFilter = 'none';
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'second frame failed after removing blur');
    const red = decodeDrawInstances(gl).find((instance) => instance.params[0] === RENDER_KIND.BOX && colorMatches(instance.color, [1, 0, 0, 1], 0.02));
    assert.ok(red, 'recovered frame paints the plain box');
    assertClose(assert, red.posSize[2], 80);
    assertClose(assert, red.posSize[3], 30);
    stats = handle.composite.getStats();
    assert.equal(stats.runs, 2);
    assert.equal(stats.noopRuns, 1, 'recovered plan uses the noop path');
    assert.equal(stats.failures, 1);
  } finally {
    closeHandle(handle);
  }
});

test('missing or throwing WebGL2 context still fails WEBGL2_UNAVAILABLE before composite creation', () => {
  for (const getWebGL2Context of [() => null, () => { throw new Error('gl boom'); }]) {
    for (const compositeOption of [undefined, { composite() {} }]) {
      const platform = createFakePlatform({ getWebGL2Context });
      let caught = null;
      try {
        createAir1RuntimeAssembly({
          platform,
          shaperWasmBytes: WASM,
          html: '<div></div>',
          composite: compositeOption,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'assembly must fail without WebGL2');
      assert.equal(caught.name, 'AirAssemblyError');
      assert.equal(caught.code, AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE);
      assert.match(caught.message, /WebGL2/);
    }
  }
});

test('undefined and null options.composite both create the default pipeline', async () => {
  for (const compositeOption of [undefined, null]) {
    const { handle } = build({ composite: compositeOption });
    try {
      await handle.ready;
      assert.ok(handle.composite && typeof handle.composite.composite === 'function');
      const result = handle.renderFrame(10);
      assert.equal(result.rendered, true, result.error || 'frame failed');
      const stats = handle.composite.getStats();
      assert.equal(stats.runs, 1);
      assert.equal(stats.noopRuns, 1);
    } finally {
      closeHandle(handle);
    }
  }
});

test('dispose disposes the default composite pipeline exactly once and is idempotent', async () => {
  const { handle } = build();
  await handle.ready;
  let disposeCalls = 0;
  const originalDispose = handle.composite.dispose.bind(handle.composite);
  handle.composite.dispose = () => {
    disposeCalls += 1;
    return originalDispose();
  };
  assert.equal(handle.composite.disposed, false);
  const first = handle.dispose();
  assert.deepEqual(first, { disposed: true, alreadyDisposed: false });
  assert.equal(disposeCalls, 1);
  assert.equal(handle.composite.disposed, true);
  assert.equal(handle.composite.getStats().disposed, true);
  assert.throws(
    () => handle.composite.composite({ plan: { items: [] } }),
    (err) => err && err.code === 'ERR_AIR_COMPOSITE_PIPELINE_DISPOSED',
  );
  const second = handle.dispose();
  assert.deepEqual(second, { disposed: true, alreadyDisposed: true });
  assert.equal(disposeCalls, 1, 'second dispose does not call pipeline dispose again');
  assert.equal(handle.renderFrame(1).reason, 'disposed');
});
