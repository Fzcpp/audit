import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { browserBootstrapAir1 as realBrowserBootstrapAir1 } from '../../src/air-assembly/browser-bootstrap.mjs';
import { createAir1RuntimeAssembly as realCreateAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createFakePlatform,
  createFakeBrowserEnv,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeDrawInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;

const CORE_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function kernelCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function defaultTestFontAssetFor(html) {
  const codePoints = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.add(cp);
  for (const ch of String(html)) {
    const cp = ch.codePointAt(0);
    if (Number.isInteger(cp) && cp >= 0x20 && !(cp >= 0xd800 && cp <= 0xdfff)) codePoints.add(cp);
  }
  const sorted = Array.from(codePoints).sort((a, b) => a - b);
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints: sorted,
    advancesUnits: sorted.map(() => 500),
  });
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
  const next = { ...options };
  if (next.precompiledRules === undefined) next.precompiledRules = EMPTY_RULES;
  if (next.unifiedCore === undefined) next.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(next) && typeof next.html === 'string') {
    next.fontAsset = defaultTestFontAssetFor(next.html);
  }
  return realCreateAir1RuntimeAssembly(next);
}

function browserBootstrapAir1(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return realBrowserBootstrapAir1(options);
  }
  const next = { ...options };
  if (next.unifiedCore === undefined) next.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(next) && typeof next.html === 'string') {
    next.fontAsset = defaultTestFontAssetFor(next.html);
  }
  return realBrowserBootstrapAir1(next);
}

function bootBrowserAir1(options) {
  return browserBootstrapAir1({ precompiledRules: EMPTY_RULES, ...options });
}
const TTF = buildTestTtf();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function createStubShaper() {
  const calls = { openFace: [], getAdvance: [], getMetrics: [] };
  const shaper = {
    openFace(bytes, opts = {}) {
      calls.openFace.push({ family: opts.family, byteLength: bytes.byteLength });
      return { family: opts.family || 'font' };
    },
    getAdvance(face, cp) {
      const family = face && typeof face === 'object' ? face.family : undefined;
      calls.getAdvance.push({ family, cp });
      if (family !== 'TestSans') throw new Error('FACE_NOT_FOUND');
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return size * 0.6;
    },
    getMetrics(face) {
      const family = face && typeof face === 'object' ? face.family : undefined;
      calls.getMetrics.push({ family });
      if (family !== 'TestSans') throw new Error('FACE_NOT_FOUND');
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return { unitsPerEm: 1000, ascent: size * 0.8, descent: size * 0.2, lineGap: 0 };
    },
  };
  return { shaper, calls };
}

test('fontBytes register through platform.loadFont; frames are held while pending then render', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-family: TestSans; font-size: 20px; color: #ffffff; width: 200px; height: 40px">A</div>',
  });
  try {
    assert.equal(typeof handle.ready.then, 'function');
    assert.equal(handle.ready, handle.fontReady);
    assert.equal(handle.loadFonts(), handle.ready);
    assert.equal(handle.fontState, 'pending');
    assert.equal(platform.__state.loadFontCalls.length, 1, 'loadFont called eagerly at bootstrap');
    assert.equal(platform.__state.loadFontCalls[0].family, 'TestSans');
    assert.equal(platform.__state.loadFontCalls[0].bytes, TTF, 'fontBytes passed to platform.loadFont');

    const pendingResult = handle.renderFrame(10);
    assert.equal(pendingResult.rendered, false);
    assert.equal(pendingResult.reason, 'font-pending');
    assert.equal(pendingResult.pending, true);
    assert.equal(platform.__state.rasterizeCalls.length, 0, 'no glyph rasterization while font pending');
    assert.equal(gl.state.draws.length, 0, 'no draws while font pending');
    assert.equal(handle.diagnostics().frameCount, 0);

    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, true);
    assert.equal(ready.family, 'TestSans');
    assert.equal(ready.error, null);
    assert.equal(handle.fontState, 'loaded');
    assert.equal(handle.fontError, null);
    assert.equal(platform.__state.loadFontCalls.length, 1, 'loadFont not repeated');

    const rendered = handle.renderFrame(10);
    assert.equal(rendered.rendered, true);
    assert.equal(rendered.drawnGlyphs, 1);
    assert.equal(platform.__state.rasterizeCalls.length, 1);
    assert.equal(handle.diagnostics().ready, true);
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
  } finally {
    closeHandle(handle);
  }
});

test('loadFont override is forwarded by createAir1RuntimeAssembly and browserBootstrapAir1', async () => {
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 300, height: 200, dpr: 1 } });
  const calls = [];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    loadFont: (family, bytes) => {
      calls.push({ family, bytes });
      return Promise.resolve({ family });
    },
    html: '<div style="width:20px;height:10px;background:#ff0000"></div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].family, 'TestSans');
    assert.equal(calls[0].bytes, TTF);
    assert.equal(platform.__state.loadFontCalls.length, 0, 'override used instead of platform.loadFont');
    assert.equal(handle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(handle);
  }

  const fake = createFakeBrowserEnv({ width: 320, height: 240, dpr: 1 });
  const browserCalls = [];
  const browserHandle = bootBrowserAir1({
    env: fake.env,
    viewport: { width: 320, height: 240, dpr: 1 },
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    loadFont: (family, bytes) => {
      browserCalls.push({ family, bytes });
      return Promise.resolve({ family });
    },
    html: '<div style="width:50px;height:20px;background:#ff0000"></div>',
  });
  try {
    const ready = await browserHandle.ready;
    assert.equal(ready.ok, true);
    assert.equal(browserCalls.length, 1);
    assert.equal(browserCalls[0].family, 'TestSans');
    assert.equal(browserCalls[0].bytes, TTF);
    assert.equal(fake.state.fontFacesAdded.length, 0, 'override bypasses browser FontFace registration');
    assert.equal(browserHandle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(browserHandle);
  }
});

test('browserBootstrapAir1 registers fontBytes as an env FontFace and rasterizes via 2D canvas with the loaded family', async () => {
  const fake = createFakeBrowserEnv({ width: 640, height: 480, dpr: 1 });
  const handle = bootBrowserAir1({
    env: fake.env,
    viewport: { width: 320, height: 240, dpr: 1 },
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-size: 20px; color: #ffffff; width: 200px; height: 40px">AV</div>',
  });
  try {
    assert.equal(handle.fontState, 'pending');
    assert.equal(fake.state.fontFaces.length, 1, 'FontFace constructed for fontBytes');
    assert.equal(fake.state.fontFaces[0].family, 'TestSans');
    assert.equal(fake.state.fontFacesAdded.length, 0, 'FontFace added only after load() resolves');
    const earlyDrain = fake.drainBrowserFrames();
    assert.equal(earlyDrain.steps, 0, 'no browser frame runs while font registration is pending');
    assert.equal(fake.state.fillTexts.length, 0);
    assert.equal(fake.gl.state.draws.length, 0);

    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, true);
    assert.equal(ready.family, 'TestSans');
    assert.equal(fake.state.fontFacesAdded.length, 1, 'FontFace added to env.realDocument.fonts');
    assert.equal(fake.state.fontFacesAdded[0], fake.state.fontFaces[0]);
    assert.equal(fake.state.fontFacesAdded[0].family, 'TestSans');
    assert.equal(fake.state.fontFacesAdded[0].source, TTF);
    assert.equal(handle.fontState, 'loaded');

    const drained = fake.drainBrowserFrames();
    assert.ok(drained.steps >= 1, 'released frame renders after font load');
    assert.equal(fake.state.fillTexts.length, 2, 'glyphs rasterized through 2D canvas');
    for (const call of fake.state.fillTexts) {
      assert.match(call.font, /"TestSans"/, `canvas font resolves loaded family, got ${call.font}`);
    }
    assert.deepEqual(fake.state.fillTexts.map((c) => c.text), ['A', 'V']);
    const audit = fake.env.globalThis.__audit;
    assert.ok(audit);
    assert.deepEqual(validateDiagnosticsSnapshot(audit), { ok: true, errors: [] });
    assert.equal(audit.ready, true);
    assert.equal(audit.drawnGlyphs, 2);
    assert.equal(audit.error, null);
    const glyphs = decodeDrawInstances(fake.gl).filter((i) => i.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphs.length, 2);
  } finally {
    closeHandle(handle);
  }
});

test('unknown CSS font family rasterizes under the registered browser family', async () => {
  const fake = createFakeBrowserEnv({ width: 640, height: 480, dpr: 1 });
  const handle = bootBrowserAir1({
    env: fake.env,
    viewport: { width: 320, height: 240, dpr: 1 },
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-family: MysteryFace; font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(fake.state.fontFacesAdded.length, 1);
    assert.equal(fake.state.fontFacesAdded[0].family, 'TestSans');
    fake.drainBrowserFrames();
    assert.equal(fake.state.fillTexts.length, 1);
    assert.match(fake.state.fillTexts[0].font, /"TestSans"/);
    assert.doesNotMatch(fake.state.fillTexts[0].font, /MysteryFace/);
    assert.ok(handle.atlas.getGlyph('TestSans|400|normal|20|65'), 'canonical glyph key is the registered family');
    assert.ok(handle.atlas.getGlyph('MysteryFace|400|normal|20|65'), 'CSS family key resolves via alias');
    assert.deepEqual(validateDiagnosticsSnapshot(fake.env.globalThis.__audit), { ok: true, errors: [] });
    assert.equal(fake.env.globalThis.__audit.drawnGlyphs, 1);
  } finally {
    closeHandle(handle);
  }
});

test('loadFont rejection fails frames closed with FONT_LOAD_FAILED diagnostics and no glyph rasterization', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    loadFont: () => Promise.reject(new Error('bad font bytes')),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    assert.equal(handle.renderFrame(10).reason, 'font-pending');
    await assert.rejects(handle.ready, (err) => {
      assert.equal(err, handle.fontError);
      assert.equal(err.cause instanceof Error, true);
      assert.match(err.cause.message, /bad font bytes/);
      return true;
    });
    assert.equal(handle.fontState, 'failed');
    assert.equal(handle.fontError.name, 'AirAssemblyError');
    assert.equal(handle.fontError.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.match(handle.fontError.message, /bad font bytes/);
    assert.ok(handle.fontError.cause instanceof Error);

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(result.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.match(result.error, /loadFont|bad font bytes/);
    assert.equal(platform.__state.rasterizeCalls.length, 0, 'no glyph rasterization on failed font load');
    assert.equal(gl.state.draws.length, 0, 'no draws on failed font load');
    const snapshot = handle.diagnostics();
    assert.deepEqual(validateDiagnosticsSnapshot(snapshot), { ok: true, errors: [] });
    assert.equal(snapshot.ready, false);
    assert.equal(snapshot.error, result.error);
    assert.ok(snapshot.errorCount >= 1);
    const stats = handle.getStats();
    assert.equal(stats.font.state, 'failed');
    assert.equal(stats.font.loadError.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);

    const again = handle.renderFrame(20);
    assert.equal(again.rendered, false);
    assert.equal(again.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.equal(platform.__state.rasterizeCalls.length, 0);
    assert.equal(gl.state.draws.length, 0);
  } finally {
    closeHandle(handle);
  }
});

test('browserBootstrapAir1 surfaces host loadFont rejection as a closed failure without substituted glyphs', async () => {
  const fake = createFakeBrowserEnv({ FontFace: null, width: 640, height: 480, dpr: 1 });
  const handle = bootBrowserAir1({
    env: fake.env,
    viewport: { width: 320, height: 240, dpr: 1 },
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.equal(err, handle.fontError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
      assert.ok(err.cause);
      return true;
    });
    assert.equal(handle.fontState, 'failed');
    assert.equal(handle.fontError.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.match(handle.fontError.message, /env\.FontFace is required/);
    const drained = fake.drainBrowserFrames();
    assert.ok(drained.steps >= 1, 'released browser frame attempts and fails closed');
    assert.equal(fake.state.fillTexts.length, 0, 'no fallback-font canvas fillText');
    assert.equal(fake.state.fontFacesAdded.length, 0);
    assert.equal(fake.gl.state.draws.length, 0);
    const audit = fake.env.globalThis.__audit;
    assert.ok(audit, 'failure diagnostics published');
    assert.deepEqual(validateDiagnosticsSnapshot(audit), { ok: true, errors: [] });
    assert.equal(audit.ready, false);
    assert.match(audit.error, /loadFont|env\.FontFace/);
    assert.ok(audit.errorCount >= 1);
  } finally {
    closeHandle(handle);
  }
});

test('font engine tracks opened families for shapers without hasFamily and aligns raster face with metrics face', async () => {
  const { shaper, calls } = createStubShaper();
  const engine = createAssemblyFontEngine({
    shaper,
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
  });
  try {
    assert.equal(engine.faceOpened, true);
    assert.equal(calls.openFace.length, 1);
    assert.equal(calls.openFace[0].family, 'TestSans');
    assert.equal(engine.hasRegisteredFamily('TestSans'), true);
    assert.equal(engine.hasRegisteredFamily('UnknownFamily'), false, 'unopened family not reported registered without hasFamily');

    const advance = engine.metricsProvider.getAdvance({ family: 'UnknownFamily', sizePx: 20 }, 65);
    assert.equal(advance, 12, 'metrics fall back to opened TestSans face');
    assert.equal(calls.getAdvance[calls.getAdvance.length - 1].family, 'TestSans');
    const metrics = engine.metricsProvider.getMetrics({ family: 'UnknownFamily', sizePx: 20 });
    assert.equal(metrics.unitsPerEm, 1000);
    assert.equal(calls.getMetrics[calls.getMetrics.length - 1].family, 'TestSans');

    const resolved = engine.resolveRasterFont({ family: 'UnknownFamily', weight: 700, style: 'italic', sizePx: 20 });
    assert.deepEqual(resolved, { family: 'TestSans', weight: 700, style: 'italic', sizePx: 20 });
    const known = { family: 'TestSans', weight: 400, style: 'normal', sizePx: 20 };
    assert.equal(engine.resolveRasterFont(known), known);
  } finally {
    engine.dispose();
  }

  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const assembly = createAir1RuntimeAssembly({
    platform,
    shaper,
    fontBytes: new Uint8Array([5, 6, 7, 8]),
    fontFamily: 'TestSans',
    html: '<div style="font-family: MysteryFace; font-size: 20px; color: #fff; width: 120px; height: 40px">A</div>',
  });
  try {
    const ready = await assembly.ready;
    assert.equal(ready.ok, true);
    const result = assembly.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 1);
    assert.equal(platform.__state.rasterizeCalls.length, 1);
    assert.equal(platform.__state.rasterizeCalls[0].font.family, 'TestSans', 'glyph rasterized under resolved metrics face');
    assert.ok(assembly.atlas.getGlyph('TestSans|400|normal|20|65'));
    assert.ok(assembly.atlas.getGlyph('MysteryFace|400|normal|20|65'));
    assert.equal(assembly.diagnostics().error, null);
  } finally {
    closeHandle(assembly);
  }
});

test('fallback raster path without fontBytes keeps caller-supplied CSS family', () => {
  const { shaper } = createStubShaper();
  const engine = createAssemblyFontEngine({
    shaper: {
      openFace: shaper.openFace,
      getAdvance: shaper.getAdvance,
      getMetrics: shaper.getMetrics,
    },
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(engine.faceOpened, false);
    const font = { family: 'MysteryFace', weight: 400, style: 'normal', sizePx: 16 };
    assert.equal(engine.resolveRasterFont(font), font);
  } finally {
    engine.dispose();
  }
});

test('legacy ready result keeps its exact key shape without faces/families', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="width:20px;height:10px;background:#ff0000"></div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, true);
    assert.equal(ready.family, 'TestSans');
    assert.equal(ready.face, 'TestSans');
    assert.equal(ready.error, null);
    assert.deepEqual(Object.keys(ready).sort(), ['error', 'face', 'family', 'loaded', 'ok']);
    assert.equal('faces' in ready, false);
    assert.equal('families' in ready, false);
  } finally {
    closeHandle(handle);
  }

  const noFontGl = createMockGL2({});
  const noFontPlatform = createFakePlatform({ gl: noFontGl, viewport: { width: 400, height: 300, dpr: 1 } });
  const noFont = createAir1RuntimeAssembly({
    platform: noFontPlatform,
    shaperWasmBytes: WASM,
    html: '<div style="width:20px;height:10px;background:#00ff00"></div>',
  });
  try {
    const ready = await noFont.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, false);
    assert.equal(ready.error, null);
    assert.deepEqual(Object.keys(ready).sort(), ['error', 'family', 'loaded', 'ok']);
    assert.equal('faces' in ready, false);
    assert.equal('families' in ready, false);
    assert.equal('face' in ready, false);
  } finally {
    closeHandle(noFont);
  }

  const failGl = createMockGL2({});
  const failPlatform = createFakePlatform({
    gl: failGl,
    viewport: { width: 400, height: 300, dpr: 1 },
    loadFont: () => Promise.reject(new Error('load rejected')),
  });
  const failHandle = createAir1RuntimeAssembly({
    platform: failPlatform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    html: '<div style="width:20px;height:10px;background:#0000ff"></div>',
  });
  try {
    await assert.rejects(failHandle.ready, (err) => {
      assert.equal(err, failHandle.fontError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
      assert.match(err.cause.message, /load rejected/);
      return true;
    });
    assert.equal(failHandle.fontState, 'failed');
  } finally {
    closeHandle(failHandle);
  }
});

test('multi-face ready result carries faces and families alongside legacy fields', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [{ family: 'TestSans', bytes: TTF }],
    html: '<div style="width:20px;height:10px;background:#ff0000"></div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal('faces' in ready, true);
    assert.equal('families' in ready, true);
    assert.deepEqual(ready.families, ['TestSans']);
    assert.equal(ready.faces.length, 1);
    assert.equal(ready.face, 'TestSans');
  } finally {
    closeHandle(handle);
  }
});
