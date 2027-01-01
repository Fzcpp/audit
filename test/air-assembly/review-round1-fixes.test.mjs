import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createAssemblyFontEngine,
  firstFontFamilyName,
  fontDescriptorFromStyle,
  normalizeFontFamily,
  parseFamilyListInput,
} from '../../src/air-assembly/font-engine.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import {
  buildTestTtf,
  createBackdropCapableGL2,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
  makeFakeGlyph,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};
const EMPTY_RULES_BYTES = bakeCssTextsToPrecompiledTable([]).bytes;

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function buildWithBackdropPass(html, setup) {
  const gl = createBackdropCapableGL2();
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const pass = createBackdropBlurPass({ gl });
  const compositeCtxs = [];
  const originalComposite = pass.composite;
  pass.composite = function spyComposite(ctx) {
    compositeCtxs.push(ctx);
    return originalComposite.call(pass, ctx);
  };
  // Backdrop frames draw in segments (pre-backdrop / backdrop composite / post-backdrop)
  // and every segment re-uploads its instances at instance-buffer offset 0, so the live
  // buffer seen after the frame only holds the last segment. Snapshot the bound attrib
  // buffers at each instanced draw so decodeDrawInstances reads what that draw submitted.
  const originalDrawInstanced = gl.drawArraysInstanced;
  gl.drawArraysInstanced = function drawWithBufferSnapshot(...args) {
    const result = originalDrawInstanced.apply(this, args);
    const record = gl.state.draws[gl.state.draws.length - 1];
    if (record && record.type === 'drawArraysInstanced' && Array.isArray(record.vaoAttribs)) {
      const snapshots = new Map();
      record.vaoAttribs = record.vaoAttribs.map((attrib) => {
        const buffer = attrib.buffer;
        if (!buffer || !buffer.bytes) return attrib;
        let snapshot = snapshots.get(buffer);
        if (!snapshot) {
          snapshot = { ...buffer, bytes: buffer.bytes.slice() };
          snapshots.set(buffer, snapshot);
        }
        return { ...attrib, buffer: snapshot };
      });
    }
    return result;
  };
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    composite: pass,
    precompiledRules: EMPTY_RULES_BYTES,
    unifiedCore: UNIFIED_CORE_V5,
  });
  if (typeof setup === 'function') setup({ gl, platform, pass, handle });
  return { gl, platform, pass, handle, compositeCtxs };
}

test('real assembly backdrop-filter blur + createBackdropBlurPass({ gl }) renders with text elsewhere and no externalTextures shim', async () => {
  const { gl, handle, pass, compositeCtxs } = buildWithBackdropPass(
    '<div style="background:#102030;width:60px;height:40px"></div>'
    + '<div style="backdrop-filter:blur(4px);width:80px;height:30px"></div>'
    + '<div style="color:#ffffff;font-size:20px">Hi</div>',
  );
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(result.code, undefined);
    const drawn = decodeDrawInstances(gl);
    assert.ok(drawn.length > 0);
    assert.equal(
      drawn.some((instance) => instance.params[0] === RENDER_KIND.BACKDROP_BLUR),
      false,
      'air-render must not draw a textured BACKDROP_BLUR quad even when glyph page 0 exists',
    );
    assert.ok(drawn.some((instance) => instance.params[0] === RENDER_KIND.GLYPH), 'page-0 glyphs draw without externalTextures');
    assert.ok(drawn.some((instance) => instance.params[0] === RENDER_KIND.BOX), 'UI boxes still draw');

    assert.equal(compositeCtxs.length, 1);
    const plan = compositeCtxs[0].plan;
    const backdropItems = plan.items.filter((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.equal(backdropItems.length, 1);
    assert.equal(backdropItems[0].extra[0], 4, 'kernel backdrop item carries blur(4px) in extra[0]');
    assert.equal(plan.backdropBlurs.length, 1);
    assert.equal(plan.backdropBlurs[0].blur, 4);
    assert.equal(compositeCtxs[0].packed.instanceCount, plan.items.length);

    const stats = pass.getStats();
    assert.equal(stats.runs, 1);
    assert.equal(stats.itemsSeen, 1, 'M548 pass received the BACKDROP_BLUR item');
    assert.equal(stats.applied, 1);
    assert.equal(stats.failures, 0);
    assert.ok(gl.__backdropState.passDraws.length > 0, 'M548 blur pass executed real snapshot/blur draw passes');
  } finally {
    closeHandle(handle);
  }
});

test('real assembly backdrop-only page renders with zero renderer draws and full pass handoff', async () => {
  const { gl, handle, pass, compositeCtxs } = buildWithBackdropPass(
    '<div style="backdrop-filter:blur(5px);width:50px;height:25px"></div>',
  );
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(result.instanceCount, 0);
    assert.equal(decodeDrawInstances(gl).length, 0);
    assert.equal(compositeCtxs[0].plan.items.length, 1);
    assert.equal(compositeCtxs[0].plan.items[0].kind, RENDER_KIND.BACKDROP_BLUR);
    assert.equal(compositeCtxs[0].plan.items[0].extra[0], 5, 'kernel backdrop item carries blur(5px) in extra[0]');
    assert.equal(compositeCtxs[0].packed.instanceCount, 1);
    assert.equal(pass.getStats().itemsSeen, 1);
    assert.equal(pass.getStats().applied, 1);
    assert.equal(pass.getStats().failures, 0);
  } finally {
    closeHandle(handle);
  }
});

test('fallback raster path without fontBytes rasterizes under the first family of a CSS family list', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="font-family: \'Arial\', \'Helvetica\', sans-serif; font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
    precompiledRules: EMPTY_RULES_BYTES,
    unifiedCore: UNIFIED_CORE_V5,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.fontEngine.faceOpened, false);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const calls = platform.__state.rasterizeCalls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].font.family, 'Arial', 'host rasterizer receives one valid family, not the quoted CSS list');
    assert.equal(calls[0].font.family.includes(','), false);
  } finally {
    closeHandle(handle);
  }
});

test('rasterizeGlyph option receives the first family when the engine has no opened face', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 800, height: 600, dpr: 1 } });
  const seen = [];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="font-family: \'Mystery Sans\', serif; font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
    rasterizeGlyph(codePoint, font) {
      seen.push({ codePoint, family: font.family });
      return makeFakeGlyph(codePoint, font);
    },
    precompiledRules: EMPTY_RULES_BYTES,
    unifiedCore: UNIFIED_CORE_V5,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].family, 'Mystery Sans');
    assert.equal(seen[0].family.includes(','), false);
  } finally {
    closeHandle(handle);
  }
});

test('font-engine helpers keep quoted commas and array literal family names intact', () => {
  assert.equal(firstFontFamilyName('"Foo, Bar", serif'), 'Foo, Bar');
  assert.equal(firstFontFamilyName("'Foo, Bar', serif"), 'Foo, Bar');
  assert.equal(firstFontFamilyName(['Foo, Bar', 'serif']), 'Foo, Bar');
  assert.equal(firstFontFamilyName(['"Foo, Bar"', 'serif']), 'Foo, Bar');
  assert.equal(firstFontFamilyName([]), '');
  assert.equal(firstFontFamilyName(''), '');
  assert.equal(firstFontFamilyName(null), '');

  assert.deepEqual(parseFamilyListInput(['Foo, Bar', 'serif']), {
    names: ['Foo, Bar', 'serif'],
    css: '"Foo, Bar", serif',
  });
  assert.deepEqual(parseFamilyListInput(['LatinFace', 'CjkFace']), {
    names: ['LatinFace', 'CjkFace'],
    css: 'LatinFace, CjkFace',
  });
  assert.deepEqual(parseFamilyListInput('"Foo, Bar", OtherMissing'), {
    names: ['Foo, Bar', 'OtherMissing'],
    css: '"Foo, Bar", OtherMissing',
  });
  assert.equal(parseFamilyListInput(['', 7, null]), null);
  assert.equal(fontDescriptorFromStyle({ fontFamilyList: ['Foo, Bar', 'serif'] }, 'font', 16).family, 'Foo, Bar');
  assert.equal(fontDescriptorFromStyle({ fontFamilyCss: '"Foo, Bar", OtherMissing' }, 'font', 16).family, 'Foo, Bar');
  assert.deepEqual(
    fontDescriptorFromStyle({ fontFamilyList: ['Foo, Bar', 'serif'] }, 'font', 16).familyList,
    ['Foo, Bar', 'serif'],
  );
  assert.equal(normalizeFontFamily(['Foo, Bar', 'serif'], 'fallback'), 'Foo, Bar');
});

test('single-face engine resolves quoted-comma family names by their real first name', () => {
  const engine = createAssemblyFontEngine({
    shaperExports: UNIFIED_CORE_V5.exports,
    fontBytes: LATIN,
    fontFamily: 'Foo',
    passThroughUnknownFamily: true,
  });
  try {
    const specList = engine.resolveFaceSpec({ fontFamilyList: ['Foo, Bar'], weight: 400, style: 'normal', sizePx: 20 });
    assert.equal(specList.family, 'Foo, Bar', 'literal array name "Foo, Bar" is not split into registered "Foo"');
    const specCss = engine.resolveFaceSpec({ fontFamilyCss: '"Foo, Bar", OtherMissing', weight: 400, style: 'normal', sizePx: 20 });
    assert.equal(specCss.family, 'Foo, Bar');

    const rasterList = engine.resolveRasterFont(
      { fontFamilyList: ['Foo, Bar'], family: 'Foo, Bar', weight: 400, style: 'normal', sizePx: 20 },
      65,
    );
    assert.equal(rasterList.family, 'Foo, Bar');
    const rasterCss = engine.resolveRasterFont(
      { family: '"Foo, Bar", OtherMissing', weight: 400, style: 'normal', sizePx: 20 },
      65,
    );
    assert.equal(rasterCss.family, 'Foo, Bar', 'quoted comma family is not truncated to registered "Foo"');
    const known = engine.resolveRasterFont({ family: 'Foo', weight: 400, style: 'normal', sizePx: 20 }, 65);
    assert.equal(known.family, 'Foo');
  } finally {
    engine.dispose();
  }
});

test('single-face engine still prefers the registered face for real unknown CSS chains', () => {
  const engine = createAssemblyFontEngine({
    shaperExports: UNIFIED_CORE_V5.exports,
    fontBytes: LATIN,
    fontFamily: 'Foo',
  });
  try {
    const spec = engine.resolveFaceSpec({ fontFamilyCss: '"Mystery Sans", serif', weight: 400, style: 'normal', sizePx: 20 });
    assert.equal(spec.family, 'Foo', 'unknown chain falls back to the registered default family');
    const raster = engine.resolveRasterFont({ family: '"Mystery Sans", serif', weight: 400, style: 'normal', sizePx: 20 }, 65);
    assert.equal(raster.family, 'Foo');
  } finally {
    engine.dispose();
  }
});
