import test from 'node:test';
import assert from 'node:assert/strict';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { AIR_ASSEMBLY_ERROR, createAssemblyFontEngine } from '../../src/air-assembly/index.mjs';
import {
  createMultiFaceResolver,
  encodeFontFamilySideTableValue,
  normalizeFontFaceOptions,
} from '../../src/air-assembly/font-faces.mjs';
import { parseFontFamilyName } from '../air-runtime/oracle/render-plan-oracle.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeDrawInstances,
  assertClose,
} from './helpers.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';

const WASM = readFontShaperWasm();
const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const LATIN_BOLD = buildTestTtf({ codePoints: [65, 86], advances: [650, 670] });
const CJK = buildTestTtf({ codePoints: [0x4e00], advances: [1000] });

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function expectAssemblyError(fn, code, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected AirAssemblyError ${code}`);
  assert.equal(caught.name, 'AirAssemblyError');
  assert.equal(caught.code, code);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

function createStubShaper(overrides = {}) {
  const calls = { openFace: [], getAdvance: [], getMetrics: [], getKern: [] };
  const shaper = {
    openFace(bytes, opts = {}) {
      calls.openFace.push({
        byteLength: bytes ? bytes.byteLength : 0,
        family: opts.family,
        weight: opts.weight,
        style: opts.style,
        faceIndex: opts.faceIndex,
        fontSizePx: opts.fontSizePx,
      });
      if (typeof overrides.openFace === 'function') return overrides.openFace(bytes, opts);
      return { family: opts.family };
    },
    getAdvance(face, cp) {
      calls.getAdvance.push({ face: { ...face }, cp });
      if (typeof overrides.getAdvance === 'function') return overrides.getAdvance(face, cp);
      return 7;
    },
    getMetrics(face) {
      calls.getMetrics.push({ face: { ...face } });
      if (typeof overrides.getMetrics === 'function') return overrides.getMetrics(face);
      return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 };
    },
    getKern(face, left, right) {
      calls.getKern.push({ face: { ...face }, left, right });
      if (typeof overrides.getKern === 'function') return overrides.getKern(face, left, right);
      return 0;
    },
  };
  return { shaper, calls };
}

test('normalizeFontFaceOptions returns null when no multi-face option is present (legacy path)', () => {
  assert.equal(normalizeFontFaceOptions({}), null);
  assert.equal(normalizeFontFaceOptions({ fontBytes: LATIN, fontFamily: 'Solo' }), null);
  assert.equal(normalizeFontFaceOptions(undefined), null);
});

test('normalizeFontFaceOptions accepts fontFaces and flattens fontFamilies fallback chains', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN, weight: 'bold', style: 'italic' },
      { family: 'CjkFace', bytes: CJK, faceIndex: 2 },
    ],
    fontFamilies: [
      '"LatinFace", "CjkFace"',
      { family: 'ExtraFace', fallback: ['CjkFace', 'sans-serif'] },
      ['Embedded', 'EmbeddedFallback'],
      { family: 'EmbeddedTwo', bytes: LATIN, weight: 500 },
    ],
    defaultFontSizePx: 18,
  });
  assert.equal(config.defaultFamily, 'LatinFace');
  assert.deepEqual(config.fallbackFamilies, ['LatinFace', 'CjkFace', 'ExtraFace', 'sans-serif', 'Embedded', 'EmbeddedFallback', 'EmbeddedTwo']);
  assert.deepEqual(config.defaultChain, ['LatinFace', 'CjkFace', 'ExtraFace', 'sans-serif', 'Embedded', 'EmbeddedFallback', 'EmbeddedTwo']);
  assert.equal(config.faces.length, 3);
  assert.equal(config.faces[0].family, 'LatinFace');
  assert.equal(config.faces[0].weight, 700);
  assert.equal(config.faces[0].style, 'italic');
  assert.equal(config.faces[0].sizePx, 18);
  assert.equal(config.faces[0].bytes, LATIN);
  assert.equal(config.faces[1].family, 'CjkFace');
  assert.equal(config.faces[1].faceIndex, 2);
  assert.equal(config.faces[2].family, 'EmbeddedTwo');
  assert.equal(config.faces[2].weight, 500);
});

test('normalizeFontFaceOptions rejects malformed descriptors with INVALID_OPTIONS', () => {
  const check = (options, pattern) => expectAssemblyError(
    () => normalizeFontFaceOptions(options),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    pattern,
  );
  check({ fontFaces: 'not-an-array' }, /fontFaces/);
  check({ fontFaces: [null] }, /fontFaces\[0\]/);
  check({ fontFaces: [{ bytes: LATIN }] }, /family/);
  check({ fontFaces: [{ family: 'X' }] }, /bytes/);
  check({ fontFaces: [{ family: 'X', bytes: new Uint8Array(0) }] }, /bytes/);
  check({ fontFaces: [{ family: 'X', bytes: LATIN, weight: 0 }] }, /weight/);
  check({ fontFaces: [{ family: 'X', bytes: LATIN, weight: 'heavy' }] }, /weight/);
  check({ fontFaces: [{ family: 'X', bytes: LATIN, style: 'slanted' }] }, /style/);
  check({ fontFaces: [{ family: 'X', bytes: LATIN, faceIndex: -1 }] }, /faceIndex/);
  check({ fontFaces: [{ family: 'X', bytes: LATIN, faceIndex: 1.5 }] }, /faceIndex/);
  check({ fontFamilies: [42] }, /fontFamilies\[0\]/);
  check({ fontFamilies: [{ fallback: ['A'] }], fontFaces: [{ family: 'A', bytes: LATIN }] }, /family/);
  check({ fontFamilies: ['A'] }, /at least one face/);
  check({ fontFamilies: ['A'], fontBytes: new Uint8Array(0) }, /fontBytes/);
  check({ fontFaces: [{ family: '   ', bytes: LATIN }] }, /family/);
});

test('multi-face engine opens every face with family, weight, style, faceIndex and exposes loadTargets', () => {
  const { shaper, calls } = createStubShaper();
  const engine = createAssemblyFontEngine({
    shaper,
    defaultFontSizePx: 18,
    faceIndex: 3,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN, weight: 'bold', style: 'italic', faceIndex: 1 },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
  });
  try {
    assert.equal(engine.multiFace, true);
    assert.equal(engine.faceOpened, true);
    assert.equal(engine.family, 'LatinFace');
    assert.equal(calls.openFace.length, 2);
    assert.deepEqual(calls.openFace[0], {
      byteLength: LATIN.byteLength,
      family: 'LatinFace',
      weight: 700,
      style: 'italic',
      faceIndex: 1,
      fontSizePx: 18,
    });
    assert.equal(calls.openFace[1].family, 'CjkFace');
    assert.equal(calls.openFace[1].weight, 400);
    assert.equal(calls.openFace[1].style, 'normal');
    assert.equal(calls.openFace[1].faceIndex, 0);
    assert.equal(engine.loadTargets.length, 2);
    assert.equal(engine.loadTargets[0].family, 'LatinFace');
    assert.equal(engine.loadTargets[0].weight, 700);
    assert.equal(engine.loadTargets[0].bytes, LATIN);
    assert.equal(engine.loadTargets[1].bytes, CJK);
    assert.equal(engine.hasRegisteredFamily('LatinFace'), true);
    assert.equal(engine.hasRegisteredFamily('CjkFace'), true);
    assert.equal(engine.hasRegisteredFamily('Missing'), false);
    assert.deepEqual(engine.fallbackFamilies, ['LatinFace', 'CjkFace']);
    const stats = engine.getStats();
    assert.equal(stats.fontStack.faceCount, 2);
    assert.equal(stats.fontStack.perCodePointFallback, true);
    assert.deepEqual(stats.fontStack.defaultChain, ['LatinFace', 'CjkFace']);
    assert.equal(stats.faces.length, 2);
    assert.equal(stats.faces[0].byteLength, LATIN.byteLength);
  } finally {
    engine.dispose();
  }
});

test('multi-face engine surfaces shaper openFace failures as FONT_OPEN_FAILED naming the face', () => {
  const { shaper } = createStubShaper({
    openFace(bytes, opts) {
      if (opts.family === 'BadFace') throw new Error('bad table directory');
      return { family: opts.family };
    },
  });
  const error = expectAssemblyError(
    () => createAssemblyFontEngine({
      shaper,
      fontFaces: [
        { family: 'GoodFace', bytes: new Uint8Array([1, 2, 3]) },
        { family: 'BadFace', bytes: new Uint8Array([4, 5, 6]) },
      ],
    }),
    AIR_ASSEMBLY_ERROR.FONT_OPEN_FAILED,
    /BadFace.*bad table directory/,
  );
  assert.ok(error.cause instanceof Error);
});

test('legacy single fontBytes engine keeps single-face shape and stats', () => {
  const { shaper, calls } = createStubShaper();
  const engine = createAssemblyFontEngine({
    shaper,
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontFamily: 'Solo',
    defaultFontSizePx: 20,
  });
  try {
    assert.equal(engine.multiFace, false);
    assert.equal(engine.faceOpened, true);
    assert.equal(calls.openFace.length, 1);
    assert.equal(calls.openFace[0].family, 'Solo');
    assert.equal(engine.loadTargets.length, 1);
    assert.equal(engine.loadTargets[0].family, 'Solo');
    assert.equal(engine.faces.length, 0);
    assert.equal(engine.fallbackFamilies.length, 0);
    const stats = engine.getStats();
    assert.equal(stats.fontStack, null);
    assert.deepEqual(stats.faces, []);
    assert.deepEqual(engine.resolveFaceSpec({ family: 'Unknown', weight: 400, style: 'normal', sizePx: 20 }), {
      family: 'Solo',
      weight: 400,
      style: 'normal',
      sizePx: 20,
    });
  } finally {
    engine.dispose();
  }
});

test('weight and style face selection follows air-font-stack matching for per-family metrics', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'TestSans', bytes: LATIN, weight: 400 },
      { family: 'TestSans', bytes: LATIN_BOLD, weight: 700 },
    ],
    fontFamilies: ['TestSans'],
  });
  try {
    const advance = (weight, style = 'normal') => engine.metricsProvider.getAdvance(
      { family: 'TestSans', weight, style, sizePx: 20 },
      65,
    );
    assert.equal(advance(400), 12, 'regular face advance 600/1000 * 20');
    assert.equal(advance(700), 13, 'bold face advance 650/1000 * 20');
    assert.equal(advance(600), 13, '600 maps to 700 per CSS fallback buckets');
    assert.equal(advance(300), 12, 'below 400 maps down to 400');
    assert.equal(advance(400, 'italic'), 12, 'missing italic style falls back to normal style group');
    assert.deepEqual(
      engine.resolveFaceSpec({ family: 'TestSans', weight: 700, style: 'normal', sizePx: 20 }),
      { family: 'TestSans', weight: 700, style: 'normal', sizePx: 20 },
    );
    assert.deepEqual(
      engine.resolveFaceSpec({ family: 'TestSans', weight: 600, style: 'normal', sizePx: 20 }),
      { family: 'TestSans', weight: 700, style: 'normal', sizePx: 20 },
      'resolved spec identifies the matched registered face weight',
    );
  } finally {
    engine.dispose();
  }
});

test('createMultiFaceResolver resolves chains, coverage fallback and descriptor shapes', () => {
  const resolver = createMultiFaceResolver(normalizeFontFaceOptions({
    fontFaces: [
      { family: 'TestSans', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'TestSans', fallback: ['CjkFace'] }],
  }));
  assert.deepEqual(resolver.chainFor('TestSans, Unknown, CjkFace', 400, 'normal').map((face) => face.family), ['TestSans', 'CjkFace']);
  assert.deepEqual(resolver.chainFor('CompletelyUnknown', 400, 'normal').map((face) => face.family), ['TestSans', 'CjkFace']);
  assert.deepEqual(resolver.defaultChainNames, ['TestSans', 'CjkFace']);
  assert.equal(resolver.chainFor('TestSans', 400, 'normal')[0], resolver.chainFor('TestSans', 400, 'normal')[0], 'chain cached');
  assert.equal(resolver.faceForCodePoint('TestSans', { weight: 400, style: 'normal' }, 65).family, 'TestSans');
  assert.equal(resolver.faceForCodePoint('TestSans', { weight: 400, style: 'normal' }, 0x4e00).family, 'CjkFace');
  assert.equal(resolver.faceForCodePoint('TestSans', { weight: 400, style: 'normal' }, 0x9fff).family, 'TestSans', 'uncovered code point falls back to chain head');
  assert.equal(resolver.coverageOf(resolver.faces[0], 65), true);
  assert.equal(resolver.coverageOf(resolver.faces[0], 0x4e00), false);
  assert.equal(resolver.coverageOf(resolver.faces[1], 0x4e00), true);
  assert.deepEqual(resolver.descriptorOf(resolver.faces[1], 24), { family: 'CjkFace', weight: 400, style: 'normal', sizePx: 24 });
});

test('unknown CSS family resolves metrics and raster face through the fallback chain per code point', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
  });
  try {
    assert.equal(engine.metricsProvider.getAdvance({ family: 'MysteryFace', sizePx: 20 }, 65), 12);
    assert.equal(engine.metricsProvider.getAdvance({ family: 'MysteryFace', sizePx: 20 }, 0x4e00), 20);
    assert.equal(engine.resolveFaceSpec({ family: 'MysteryFace', weight: 400, style: 'normal', sizePx: 20 }).family, 'LatinFace');
    assert.equal(
      engine.resolveRasterFont({ family: 'MysteryFace', weight: 400, style: 'normal', sizePx: 20 }, 65).family,
      'LatinFace',
    );
    assert.equal(
      engine.resolveRasterFont({ family: 'MysteryFace', weight: 400, style: 'normal', sizePx: 20 }, 0x4e00).family,
      'CjkFace',
      'CJK code point routes rasterization to the covering face family',
    );
    assert.equal(
      engine.resolveRasterFont({ family: 'MysteryFace', weight: 400, style: 'normal', sizePx: 20 }).family,
      'LatinFace',
      'no code point selects the primary chain face',
    );
    assert.equal(
      engine.resolveRasterFont({ family: 'LatinFace', weight: 400, style: 'normal', sizePx: 20 }, 0x4e00).family,
      'CjkFace',
    );
  } finally {
    engine.dispose();
  }
});

test('direct CSS family list arguments resolve before the configured default chain', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: ['LatinFace'],
  });
  try {
    const font = { family: 'Unknown, CjkFace', sizePx: 20 };
    assert.equal(engine.metricsProvider.getAdvance(font, 0x4e00), 20, 'listed CJK face handles U+4E00');
    assert.equal(engine.metricsProvider.getAdvance(font, 65), 12, 'falls through to configured Latin face');
    assert.equal(
      engine.resolveRasterFont({ ...font, weight: 400, style: 'normal' }, 0x4e00).family,
      'CjkFace',
    );
    assert.equal(
      engine.resolveRasterFont({ ...font, weight: 400, style: 'normal' }, 65).family,
      'LatinFace',
    );
  } finally {
    engine.dispose();
  }
});

test('getKern applies only when both code points resolve to the same face', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
  });
  try {
    assertClose(assert, engine.metricsProvider.getKern({ family: 'LatinFace', sizePx: 20 }, 65, 86), -1, 1e-6, 'A-V kern -50 units');
    assert.equal(engine.metricsProvider.getKern({ family: 'LatinFace', sizePx: 20 }, 65, 0x4e00), 0, 'cross-face pair has no kern');
    assert.equal(engine.metricsProvider.getKern({ family: 'LatinFace', sizePx: 20 }, 0x4e00, 0x4e00), 0);
  } finally {
    engine.dispose();
  }
});

test('multi-face layoutText sums per-face advances and keeps same-face kerning', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
  });
  try {
    const mixed = engine.layoutText({
      text: 'A\u4e00',
      font: { family: 'LatinFace', weight: 400, style: 'normal', sizePx: 20 },
    });
    assertClose(assert, mixed.lines[0].width, 32, 1e-6, '12px Latin A + 20px CJK U+4E00');
    assert.deepEqual(mixed.lines[0].glyphs.map((glyph) => glyph.advancePx), [12, 20]);
    const latinPair = engine.layoutText({
      text: 'AV',
      font: { family: 'LatinFace', weight: 400, style: 'normal', sizePx: 20 },
    });
    assertClose(assert, latinPair.lines[0].width, 23.4, 1e-3, '12 + 12.4 - 1 kern');
    const viaList = engine.layoutText({
      text: 'A\u4e00',
      font: { family: '"Unknown", "CjkFace"', weight: 400, style: 'normal', sizePx: 20 },
    });
    assertClose(assert, viaList.lines[0].width, 32, 1e-6, 'explicit CSS list keeps fallback for layoutText');
  } finally {
    engine.dispose();
  }
});

test('fontFaces whose default chain matches nothing fall back to matchFontFace over all faces', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [{ family: 'TestSans', bytes: LATIN }],
    fontFamily: 'UnrelatedFamily',
  });
  try {
    assert.equal(engine.family, 'UnrelatedFamily');
    assert.equal(engine.metricsProvider.getAdvance({ family: 'UnrelatedFamily', sizePx: 20 }, 65), 12);
    assert.equal(
      engine.resolveFaceSpec({ family: 'UnrelatedFamily', weight: 400, style: 'normal', sizePx: 20 }).family,
      'TestSans',
    );
    assert.equal(
      engine.resolveRasterFont({ family: 'UnrelatedFamily', weight: 400, style: 'normal', sizePx: 20 }, 65).family,
      'TestSans',
    );
  } finally {
    engine.dispose();
  }
});

test('unprobeable face bytes degrade coverage to the primary chain face without throwing', () => {
  const { shaper, calls } = createStubShaper();
  const engine = createAssemblyFontEngine({
    shaper,
    fontFaces: [
      { family: 'Alpha', bytes: new Uint8Array([1, 2, 3, 4]) },
      { family: 'Beta', bytes: new Uint8Array([5, 6, 7, 8]) },
    ],
    fontFamilies: ['Alpha', 'Beta'],
  });
  try {
    const advance = engine.metricsProvider.getAdvance({ family: 'Alpha', sizePx: 20 }, 0x4e00);
    assert.equal(advance, 7);
    const used = calls.getAdvance[calls.getAdvance.length - 1].face;
    assert.equal(used.family, 'Alpha', 'unknown coverage keeps the chain head');
    const raster = engine.resolveRasterFont({ family: 'Alpha', weight: 400, style: 'normal', sizePx: 20 }, 0x4e00);
    assert.equal(raster.family, 'Alpha');
  } finally {
    engine.dispose();
  }
});

test('assembly multi-face awaits every loadFont family and reports faces on ready', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
    html: '<div style="width:20px;height:10px;background:#ff0000"></div>',
  });
  try {
    assert.equal(handle.fontState, 'pending');
    const pending = handle.renderFrame(10);
    assert.equal(pending.rendered, false);
    assert.equal(pending.reason, 'font-pending');
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, true);
    assert.equal(ready.family, 'LatinFace');
    assert.equal(ready.error, null);
    assert.deepEqual(ready.families, ['LatinFace', 'CjkFace']);
    assert.deepEqual(ready.faces.map((face) => [face.family, face.weight, face.style]), [
      ['LatinFace', 400, 'normal'],
      ['CjkFace', 400, 'normal'],
    ]);
    const calls = platform.__state.loadFontCalls;
    assert.deepEqual(calls.map((call) => call.family), ['LatinFace', 'CjkFace']);
    assert.equal(calls[0].bytes, LATIN);
    assert.equal(calls[1].bytes, CJK);
    assert.equal(handle.fontState, 'loaded');
    assert.equal(handle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(handle);
  }
});

test('assembly renders Latin text with CJK per-code-point fallback and atlas aliases', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
    html: '<div style="font-family: LatinFace; font-size: 20px; color: #ffffff; width: 200px; height: 40px">A\u4e00</div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
    );
    assert.ok(handle.atlas.getGlyph('LatinFace|400|normal|20|65'), 'canonical Latin glyph key');
    assert.ok(handle.atlas.getGlyph('CjkFace|400|normal|20|19968'), 'canonical CJK glyph key');
    assert.ok(handle.atlas.getGlyph('LatinFace|400|normal|20|19968'), 'requested family alias resolves to CJK glyph');
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
    assert.equal(handle.diagnostics().error, null);
    const glyphInstances = decodeDrawInstances(gl).filter((instance) => instance.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphInstances.length, 2);
  } finally {
    closeHandle(handle);
  }
});

test('assembly multi-face measureText and metrics provider report per-face advances', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
    html: '<div></div>',
  });
  try {
    await handle.ready;
    const measured = handle.fontEngine.measureText('A\u4e00', { fontFamily: 'LatinFace', fontSize: 20 });
    assertClose(assert, measured.width, 32, 1e-6);
    // M273: measureText height comes from provider metrics (ascent 16 + descent 4), not 1.2em.
    assertClose(assert, measured.height, 20, 1e-6);
    assert.equal(handle.fontEngine.metricsProvider.getAdvance({ family: 'LatinFace', sizePx: 20 }, 65), 12);
    assert.equal(handle.fontEngine.metricsProvider.getAdvance({ family: 'LatinFace', sizePx: 20 }, 0x4e00), 20);
    const metrics = handle.fontEngine.metricsProvider.getMetrics({ family: 'LatinFace', sizePx: 20 });
    assertClose(assert, metrics.ascent, 16, 1e-6);
    assertClose(assert, metrics.descent, 4, 1e-6);
  } finally {
    closeHandle(handle);
  }
});

test('assembly bold text selects the 700-weight face for metrics and rasterization', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'TestSans', bytes: LATIN, weight: 400 },
      { family: 'TestSans', bytes: LATIN_BOLD, weight: 700 },
    ],
    fontFamilies: ['TestSans'],
    html: '<div style="font-family: TestSans; font-weight: 700; font-size: 20px; color: #fff; width: 200px; height: 40px">A</div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(platform.__state.loadFontCalls.map((call) => call.family), ['TestSans', 'TestSans']);
    assert.equal(platform.__state.loadFontCalls[0].bytes, LATIN);
    assert.equal(platform.__state.loadFontCalls[1].bytes, LATIN_BOLD);
    const measured = handle.fontEngine.measureText('A', { fontFamily: 'TestSans', fontWeight: 700, fontSize: 20 });
    assertClose(assert, measured.width, 13, 1e-6, 'bold face advance 650/1000 * 20');
    assert.equal(handle.fontEngine.metricsProvider.getAdvance({ family: 'TestSans', weight: 600, sizePx: 20 }, 65), 13);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 1);
    assert.equal(platform.__state.rasterizeCalls.length, 1);
    assert.equal(platform.__state.rasterizeCalls[0].font.family, 'TestSans');
    assert.equal(platform.__state.rasterizeCalls[0].font.weight, 700);
    assert.ok(handle.atlas.getGlyph('TestSans|700|normal|20|65'));
  } finally {
    closeHandle(handle);
  }
});

test('fontFamilies descriptors with embedded bytes register faces without fontFaces', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamilies: [
      { family: 'LatinFace', fallback: ['CjkFace'], bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    html: '<div style="font-family: LatinFace; font-size: 20px; color: #fff; width: 200px; height: 40px">A\u4e00</div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(ready.families, ['LatinFace', 'CjkFace']);
    assert.deepEqual(platform.__state.loadFontCalls.map((call) => call.family), ['LatinFace', 'CjkFace']);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => call.font.family),
      ['LatinFace', 'CjkFace'],
    );
  } finally {
    closeHandle(handle);
  }
});

test('fontBytes combined with fontFaces/fontFamilies participates as an extra face in the chain', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: LATIN,
    fontFamily: 'Solo',
    fontFaces: [{ family: 'CjkFace', bytes: CJK }],
    fontFamilies: ['Solo', 'CjkFace'],
    html: '<div style="font-family: Solo; font-size: 20px; color: #fff; width: 200px; height: 40px">A\u4e00</div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual([...ready.families].sort(), ['CjkFace', 'Solo']);
    const engine = handle.fontEngine;
    assert.equal(engine.resolveRasterFont({ family: 'Solo', weight: 400, style: 'normal', sizePx: 20 }, 65).family, 'Solo');
    assert.equal(engine.resolveRasterFont({ family: 'Solo', weight: 400, style: 'normal', sizePx: 20 }, 0x4e00).family, 'CjkFace');
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => call.font.family),
      ['Solo', 'CjkFace'],
    );
  } finally {
    closeHandle(handle);
  }
});

test('multi-face loadFont rejection fails closed naming the failing family', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    loadFont: (family) => (family === 'CjkFace'
      ? Promise.reject(new Error('cjk unavailable'))
      : Promise.resolve({ family })),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: [{ family: 'LatinFace', fallback: ['CjkFace'] }],
    html: '<div style="font-family: LatinFace; font-size: 20px; color: #fff; width: 200px; height: 40px">A\u4e00</div>',
  });
  try {
    assert.equal(handle.renderFrame(10).reason, 'font-pending');
    const ready = await handle.ready;
    assert.equal(ready.ok, false);
    assert.equal(ready.loaded, false);
    assert.equal(ready.error, handle.fontError);
    assert.equal(handle.fontState, 'failed');
    assert.equal(handle.fontError.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.match(handle.fontError.message, /loadFont\("CjkFace"\).*cjk unavailable/);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(result.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.equal(platform.__state.rasterizeCalls.length, 0);
    assert.equal(gl.state.draws.length, 0);
    const snapshot = handle.diagnostics();
    assert.deepEqual(validateDiagnosticsSnapshot(snapshot), { ok: true, errors: [] });
    assert.equal(snapshot.ready, false);
    assert.ok(snapshot.errorCount >= 1);
    assert.equal(handle.getStats().font.state, 'failed');
    assert.equal(handle.getStats().font.loadError.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
  } finally {
    closeHandle(handle);
  }
});

test('disposing a multi-face engine makes later text calls fail closed', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [{ family: 'LatinFace', bytes: LATIN }],
    fontFamilies: ['LatinFace'],
  });
  engine.layoutText({ text: 'A', font: { family: 'LatinFace', sizePx: 20 } });
  engine.dispose();
  expectAssemblyError(
    () => engine.layoutText({ text: 'A', font: { family: 'LatinFace', sizePx: 20 } }),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    /disposed/,
  );
  assert.equal(engine.getStats().disposed, true);
});

const CJK_CHAR = String.fromCodePoint(0x4e00);
const MIXED_TEXT = `A${CJK_CHAR}`;

test('normalizeFontFaceOptions builds the default chain from face families when fontFamilies is absent', () => {
  const config = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
  });
  assert.equal(config.defaultFamily, 'LatinFace');
  assert.deepEqual(config.fallbackFamilies, []);
  assert.deepEqual(config.defaultChain, ['LatinFace', 'CjkFace']);
  const resolver = createMultiFaceResolver(config);
  assert.deepEqual(resolver.defaultChainNames, ['LatinFace', 'CjkFace']);
  assert.deepEqual(resolver.chainFor('LatinFace', 400, 'normal').map((face) => face.family), ['LatinFace', 'CjkFace']);
  assert.equal(resolver.faceForCodePoint('LatinFace', { weight: 400, style: 'normal' }, 0x4e00).family, 'CjkFace');
  assert.equal(resolver.faceForCodePoint('LatinFace', { weight: 400, style: 'normal' }, 65).family, 'LatinFace');

  const explicit = normalizeFontFaceOptions({
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: ['LatinFace'],
  });
  assert.deepEqual(explicit.defaultChain, ['LatinFace'], 'explicit fontFamilies keeps its authoritative chain');
});

test('encodeFontFamilySideTableValue round-trips multi-family CSS lists through both runtime parse passes', () => {
  const encoded = encodeFontFamilySideTableValue('LatinFace, CjkFace');
  assert.notEqual(encoded, 'LatinFace, CjkFace');
  assert.equal(parseFontFamilyName(parseFontFamilyName(encoded)), 'LatinFace, CjkFace');
  assert.equal(parseFontFamilyName(encoded), '"LatinFace, CjkFace"');

  const quoted = encodeFontFamilySideTableValue('"Latin Face", "Cjk Face"');
  assert.equal(parseFontFamilyName(parseFontFamilyName(quoted)), 'Latin Face, Cjk Face');

  assert.equal(encodeFontFamilySideTableValue('LatinFace'), 'LatinFace');
  assert.equal(encodeFontFamilySideTableValue('"Foo, Bar"'), '"Foo, Bar"', 'single quoted family stays untouched');
  assert.equal(encodeFontFamilySideTableValue(''), '');
  assert.equal(encodeFontFamilySideTableValue(null), null);
  assert.equal(encodeFontFamilySideTableValue(42), 42);
});

test('multi-face engine without fontFamilies falls back per code point over all configured faces', () => {
  const engine = createAssemblyFontEngine({
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
  });
  try {
    assert.equal(engine.metricsProvider.getAdvance({ family: 'LatinFace', sizePx: 20 }, 0x4e00), 20);
    assert.equal(engine.metricsProvider.getAdvance({ family: 'LatinFace', sizePx: 20 }, 65), 12);
    const mixed = engine.layoutText({
      text: MIXED_TEXT,
      font: { family: 'LatinFace', weight: 400, style: 'normal', sizePx: 20 },
    });
    assertClose(assert, mixed.lines[0].width, 32, 1e-6);
    assert.equal(
      engine.resolveRasterFont({ family: 'LatinFace', weight: 400, style: 'normal', sizePx: 20 }, 0x4e00).family,
      'CjkFace',
    );
  } finally {
    engine.dispose();
  }
});

test('assembly with only fontFaces applies per-code-point CJK fallback to a single CSS family', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    html: `<div style="font-family: LatinFace; font-size: 20px; color: #fff; width: 200px; height: 40px">${MIXED_TEXT}</div>`,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
    );
    assert.ok(handle.atlas.getGlyph('LatinFace|400|normal|20|65'));
    assert.ok(handle.atlas.getGlyph('CjkFace|400|normal|20|19968'));
    assert.ok(handle.atlas.getGlyph('LatinFace|400|normal|20|19968'));
    assert.equal(handle.diagnostics().renderedRuns[0].rect[2], 32, 'text run measured with both faces');
  } finally {
    closeHandle(handle);
  }
});

test('assembly preserves a CSS font-family list without fontFamilies for measure, raster and layout width', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    html: `<div style="font-family: LatinFace, CjkFace; font-size: 20px; color: #fff; width: 200px; height: 40px">${MIXED_TEXT}</div>`,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
    );
    assert.equal(handle.diagnostics().renderedRuns[0].rect[2], 32);
  } finally {
    closeHandle(handle);
  }
});

test('assembly keeps the complete CSS family list even when fontFamilies omits listed faces', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: ['LatinFace'],
    html: `<div style="font-family: LatinFace, CjkFace; font-size: 20px; color: #fff; width: 200px; height: 40px">${MIXED_TEXT}</div>`,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const viewport = { width: 400, height: 300 };
    const el = handle.doc.querySelector('div');
    const record = handle.styleResolver.resolveNode(el, { viewport });
    const strId = record.u32[STYLE_U32.FONT_FAMILY_STR_ID];
    assert.ok(Number.isInteger(strId) && strId >= 0);
    assert.equal(
      handle.fontEngine.measureText(MIXED_TEXT, { fontFamily: 'LatinFace', fontSize: 20 }).width,
      22,
      'truncated single family without the interned list stays on the configured chain',
    );
    assert.equal(
      handle.fontEngine.measureText(MIXED_TEXT, { fontFamily: 'LatinFace', fontFamilyStrId: strId, fontSize: 20 }).width,
      32,
      'fontFamilyStrId resolves the complete CSS family list for metrics',
    );

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
      'rasterization follows the CSS family list from the runtime layout options',
    );
    assert.equal(handle.diagnostics().renderedRuns[0].rect[2], 32, 'runtime layout measured with the full CSS list');

    const resolved = handle.styleResolver.resolveTree(handle.root, { viewport });
    assert.equal(resolved.sideTables.fontFamilies[strId], 'LatinFace, CjkFace', 'raw resolver side table stays untouched');
  } finally {
    closeHandle(handle);
  }
});

test('CSS family list fallback also works for a font chain not listed in fontFamilies', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFaces: [
      { family: 'LatinFace', bytes: LATIN },
      { family: 'CjkFace', bytes: CJK },
    ],
    fontFamilies: ['LatinFace'],
    html: `<div style="font-family: CjkFace, LatinFace; font-size: 20px; color: #fff; width: 200px; height: 40px">${MIXED_TEXT}</div>`,
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
    );
  } finally {
    closeHandle(handle);
  }
});
